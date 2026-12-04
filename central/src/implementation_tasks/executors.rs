use std::collections::{BTreeMap, BTreeSet};

use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::{PgExecutor, Postgres, Transaction};
use subtle::ConstantTimeEq;

use super::reviewer_assignment_id;
use crate::{
    ApiError, Central, Reply, StartupError, bearer, check_identifier, digest,
    workspace::require_project,
};

pub(crate) async fn presence<Q>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    let pool = central.reviews.pool();
    crate::workspace::require_project(pool, &project).await?;
    let (state, last_poll) = match central.implementation_executors.id(pool, &project).await? {
        None => ("unconfigured", None),
        Some(executor_id) => {
            let poll = sqlx::query_as::<_, (i64, bool)>(
                "SELECT (extract(epoch FROM last_poll_at)*1000)::bigint,
                        last_poll_at > clock_timestamp()-interval '120 seconds'
                 FROM pika_implementation_executor_bindings
                 WHERE project=$1 AND executor_id=$2 AND last_poll_at IS NOT NULL",
            )
            .bind(&project)
            .bind(executor_id)
            .fetch_optional(pool)
            .await?;
            match poll {
                None => ("awaiting_connection", None),
                Some((time, true)) => ("online", Some(time)),
                Some((time, false)) => ("stale", Some(time)),
            }
        }
    };
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"state":state,"lastPollAtMs":last_poll})),
    )
        .into_response())
}

#[derive(Clone, Default)]
pub(crate) struct Executors(BTreeMap<String, Executor>);

pub(crate) enum ExecutorAuthentication {
    File {
        credential: [u8; 32],
    },
    Workspace {
        billing_owner: [u8; 32],
        version: i32,
    },
}

impl ExecutorAuthentication {
    pub(crate) fn billing_owner(&self) -> &[u8; 32] {
        match self {
            Self::File { credential } => credential,
            Self::Workspace { billing_owner, .. } => billing_owner,
        }
    }

    pub(super) async fn lock_poll_grant(
        &self,
        db: &mut Transaction<'_, Postgres>,
        project: &str,
        id: &str,
    ) -> Result<(), ApiError> {
        let Self::Workspace { version, .. } = self else {
            return Ok(());
        };
        sqlx::query_scalar::<_, i32>(
            "SELECT version FROM pika_implementation_executor_grants
             WHERE project=$1 AND executor_id=$2 AND version=$3 FOR SHARE",
        )
        .bind(project)
        .bind(id)
        .bind(version)
        .fetch_optional(&mut **db)
        .await?
        .ok_or(ApiError::Unauthorized)?;
        Ok(())
    }
}

#[derive(Clone)]
struct Executor {
    id: String,
    credential: [u8; 32],
    remote_review_workflows: BTreeSet<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConfiguredExecutor {
    executor_id: String,
    token: String,
    #[serde(default)]
    remote_review_workflows: BTreeSet<String>,
}

impl Executors {
    pub(crate) fn contains(&self, credential: &[u8; 32]) -> bool {
        self.0
            .values()
            .any(|entry| bool::from(entry.credential.ct_eq(credential)))
    }
    pub(crate) fn parse<Q>(config: &str, central: &Central<Q>) -> Result<Self, StartupError> {
        let records: BTreeMap<String, ConfiguredExecutor> = serde_json::from_str(config)?;
        let mut executors = BTreeMap::<String, Executor>::new();
        for (project, record) in records {
            if check_identifier(&project).is_err() || check_identifier(&record.executor_id).is_err()
            {
                return Err("Invalid implementation executor project or executor ID".into());
            }
            let credential =
                digest(&record.token).ok_or("Invalid implementation executor token")?;
            if !record
                .remote_review_workflows
                .iter()
                .all(|name| reviewer_assignment_id(name))
            {
                return Err("Invalid implementation executor remote review workflow name".into());
            }
            if central.privileged(&credential)
                || executors
                    .values()
                    .any(|other| bool::from(other.credential.ct_eq(&credential)))
            {
                return Err("Implementation executor tokens must be unique and distinct from workspace tokens".into());
            }
            executors.insert(
                project,
                Executor {
                    id: record.executor_id,
                    credential,
                    remote_review_workflows: record.remote_review_workflows,
                },
            );
        }
        Ok(Self(executors))
    }

    pub(crate) async fn id(
        &self,
        db: impl PgExecutor<'_>,
        project: &str,
    ) -> Result<Option<String>, ApiError> {
        if let Some(executor) = self.0.get(project) {
            return Ok(Some(executor.id.clone()));
        }
        Ok(sqlx::query_scalar(
            "SELECT executor_id FROM pika_implementation_executor_grants WHERE project=$1",
        )
        .bind(project)
        .fetch_optional(db)
        .await?)
    }

    pub(super) fn permits_remote_review(&self, project: &str, workflow: &str) -> bool {
        self.0
            .get(project)
            .is_some_and(|executor| executor.remote_review_workflows.contains(workflow))
    }

    pub(crate) async fn authorize(
        &self,
        db: impl PgExecutor<'_>,
        project: &str,
        id: &str,
        headers: &HeaderMap,
    ) -> Result<ExecutorAuthentication, ApiError> {
        if let Some(executor) = self.0.get(project) {
            let credential = bearer(headers)?;
            return if executor.id == id && bool::from(executor.credential.ct_eq(&credential)) {
                Ok(ExecutorAuthentication::File { credential })
            } else {
                Err(ApiError::Unauthorized)
            };
        }
        let credential = headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "))
            .and_then(unprefixed_digest)
            .map(grant_digest)
            .ok_or(ApiError::Unauthorized)?;
        let (stored, billing_owner, version) = sqlx::query_as::<_, (Vec<u8>, Vec<u8>, i32)>(
            "SELECT credential_digest, COALESCE(billing_owner_digest, credential_digest), version
             FROM pika_implementation_executor_grants
             WHERE project=$1 AND executor_id=$2 FOR SHARE",
        )
        .bind(project)
        .bind(id)
        .fetch_optional(db)
        .await?
        .ok_or(ApiError::Unauthorized)?;
        if !bool::from(stored.as_slice().ct_eq(&credential)) {
            return Err(ApiError::Unauthorized);
        }
        Ok(ExecutorAuthentication::Workspace {
            billing_owner: billing_owner.try_into().map_err(|_| ApiError::Storage)?,
            version,
        })
    }
}

const TOKEN_PREFIX: &str = "pxe_";

fn unprefixed_digest(token: &str) -> Option<[u8; 32]> {
    digest(token.strip_prefix(TOKEN_PREFIX)?)
}

fn grant_digest(unprefixed: [u8; 32]) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(TOKEN_PREFIX);
    hash.update(unprefixed);
    hash.finalize().into()
}

fn new_credential<Q>(central: &Central<Q>, token: &str) -> Result<[u8; 32], ApiError> {
    let unprefixed =
        unprefixed_digest(token).ok_or(ApiError::Invalid("invalid workspace executor token"))?;
    if central.privileged(&unprefixed) {
        return Err(ApiError::Invalid(
            "workspace executor token must differ from privileged tokens",
        ));
    }
    Ok(grant_digest(unprefixed))
}

async fn reserve_token(
    tx: &mut Transaction<'_, Postgres>,
    credential: &[u8; 32],
) -> Result<(), ApiError> {
    if sqlx::query(
        "INSERT INTO pika_implementation_executor_issued_tokens (digest)
         VALUES ($1) ON CONFLICT DO NOTHING",
    )
    .bind(credential.as_slice())
    .execute(&mut **tx)
    .await?
    .rows_affected()
        != 1
    {
        return Err(ApiError::Conflict);
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RegisterGrant {
    executor_id: String,
    token: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ReplacementToken {
    token: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GrantStatus {
    executor_id: String,
    version: i32,
    can_replace_token: bool,
}

pub(crate) async fn grant_status<Q>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    let pool = central.reviews.pool();
    require_project(pool, &project).await?;
    let grant = if central.implementation_executors.0.contains_key(&project) {
        None
    } else {
        sqlx::query_as::<_, (String, i32)>(
            "SELECT executor_id, version FROM pika_implementation_executor_grants WHERE project=$1",
        )
        .bind(&project)
        .fetch_optional(pool)
        .await?
        .map(|(executor_id, version)| GrantStatus {
            executor_id,
            version,
            can_replace_token: true,
        })
    };
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(grant)).into_response())
}

pub(crate) async fn register_grant<Q>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
    Json(input): Json<RegisterGrant>,
) -> Reply {
    central.require_device_grant_manager(&headers)?;
    check_identifier(&project)?;
    check_identifier(&input.executor_id)?;
    let credential = new_credential(&central, &input.token)?;
    if central.implementation_executors.0.contains_key(&project) {
        return Err(ApiError::Conflict);
    }
    let mut tx = central.reviews.pool().begin().await?;
    sqlx::query_scalar::<_, String>("SELECT id FROM pika_projects WHERE id=$1 FOR NO KEY UPDATE")
        .bind(&project)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(ApiError::NotFound)?;
    let existing = sqlx::query_as::<_, (String, Vec<u8>)>(
        "SELECT executor_id, credential_digest FROM pika_implementation_executor_grants WHERE project=$1",
    )
    .bind(&project)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some((id, stored)) = existing {
        if id == input.executor_id && bool::from(stored.as_slice().ct_eq(&credential)) {
            return Ok(StatusCode::NO_CONTENT.into_response());
        }
        return Err(ApiError::Conflict);
    }
    reserve_token(&mut tx, &credential).await?;
    sqlx::query(
        "INSERT INTO pika_implementation_executor_grants (project, executor_id, credential_digest)
         VALUES ($1, $2, $3)",
    )
    .bind(project)
    .bind(input.executor_id)
    .bind(credential.as_slice())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(StatusCode::CREATED.into_response())
}

pub(crate) async fn replace_token<Q>(
    State(central): State<Central<Q>>,
    Path((project, expected_version)): Path<(String, i32)>,
    headers: HeaderMap,
    Json(input): Json<ReplacementToken>,
) -> Reply {
    central.require_device_grant_manager(&headers)?;
    check_identifier(&project)?;
    let replacement_version = expected_version
        .checked_add(1)
        .filter(|version| *version > 1)
        .ok_or(ApiError::Invalid("invalid executor grant version"))?;
    let credential = new_credential(&central, &input.token)?;
    if central.implementation_executors.0.contains_key(&project) {
        return Err(ApiError::Conflict);
    }
    let mut tx = central.reviews.pool().begin().await?;
    let (executor_id, version, stored) = sqlx::query_as::<_, (String, i32, Vec<u8>)>(
        "SELECT executor_id, version, credential_digest
         FROM pika_implementation_executor_grants WHERE project=$1 FOR UPDATE",
    )
    .bind(&project)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(ApiError::NotFound)?;
    if version == replacement_version && bool::from(stored.as_slice().ct_eq(&credential)) {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    if version != expected_version {
        return Err(ApiError::Conflict);
    }
    reserve_token(&mut tx, &credential).await?;
    sqlx::query(
        "UPDATE pika_implementation_executor_grants g SET
             billing_owner_digest=COALESCE(billing_owner_digest, CASE WHEN EXISTS(
                 SELECT 1 FROM pika_implementation_executor_bindings
                 WHERE project=g.project AND executor_id=g.executor_id
             ) THEN credential_digest END),
             credential_digest=$2, version=$3
         WHERE project=$1",
    )
    .bind(&project)
    .bind(credential.as_slice())
    .bind(replacement_version)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE pika_implementation_executor_bindings SET last_poll_at=NULL
         WHERE project=$1 AND executor_id=$2 AND last_poll_at IS NOT NULL",
    )
    .bind(&project)
    .bind(executor_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}
