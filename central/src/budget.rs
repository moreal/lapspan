use std::collections::{HashMap, hash_map::Entry};

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, put},
};
use pika_pi_queue::{LeaseKey, Queue};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{PgPool, Postgres, Transaction, types::Json as DbJson};

use crate::{
    ApiError, Central, Reply, check_identifier, check_lease, registry::DeviceAccess, reviews,
};

fn required_for_hold(output: &Value) -> Option<i64> {
    if output["reason"] != "model_budget_exceeded" {
        return None;
    }
    let value = output["requiredNanoUsd"].as_str()?;
    let amount: i64 = value.parse().ok()?;
    (amount >= 0 && amount.to_string() == value).then_some(amount)
}

pub(crate) fn validate_hold(output: &Value) -> Result<(), ApiError> {
    required_for_hold(output)
        .map(|_| ())
        .ok_or(ApiError::Invalid(
            "blocked attempts require a valid budget quote",
        ))
}

pub(crate) async fn resume_holds<Q: Queue>(pool: &PgPool, queue: &Q) -> Result<(), ApiError> {
    let mut after = String::new();
    let mut available = HashMap::new();
    loop {
        let blocked = queue.blocked(&after, 128).await?;
        if blocked.is_empty() {
            return Ok(());
        }
        for job in blocked {
            after.clone_from(&job.key.job);
            let Some(required) = required_for_hold(&job.output) else {
                continue;
            };
            let remaining = match available.entry(job.project) {
                Entry::Occupied(entry) => entry.into_mut(),
                Entry::Vacant(entry) => {
                    let remaining = sqlx::query_scalar::<_, Option<i64>>(
                        "SELECT CASE WHEN budget_nano_usd IS NOT NULL THEN
                            GREATEST(-1, budget_nano_usd - COALESCE((
                                SELECT SUM(COALESCE(cost_nano_usd,reserved_nano_usd))
                                FROM pika_model_requests WHERE project = $1
                            ), 0))::bigint END
                         FROM pika_projects WHERE id = $1",
                    )
                    .bind(entry.key())
                    .fetch_optional(pool)
                    .await?
                    .unwrap_or(Some(-1));
                    entry.insert(remaining)
                }
            };
            if remaining.is_none_or(|amount| amount >= required)
                && queue.resume(&job.key).await?
                && let Some(amount) = remaining
            {
                *amount -= required;
            }
        }
    }
}

#[derive(Clone, Copy, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Units {
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
}

impl Units {
    fn values(self) -> [i64; 4] {
        [self.input, self.output, self.cache_read, self.cache_write]
    }

    fn validate(self) -> Result<(), ApiError> {
        if self
            .values()
            .iter()
            .all(|n| (0..=1_000_000_000).contains(n))
        {
            Ok(())
        } else {
            Err(ApiError::Invalid(
                "token counts and rates must be between zero and one billion",
            ))
        }
    }

    fn cost_at(self, rate: Self) -> i64 {
        self.values()
            .into_iter()
            .zip(rate.values())
            .map(|(count, rate)| count * rate)
            .sum()
    }
}

#[derive(Deserialize)]
struct RateKey {
    provider: String,
    model: String,
    version: String,
}

impl RateKey {
    fn validate(&self) -> Result<(), ApiError> {
        check_identifier(&self.provider)?;
        check_identifier(&self.version)?;
        if !(1..=256).contains(&self.model.len())
            || !self.model.bytes().all(|byte| {
                byte.is_ascii_alphanumeric()
                    || matches!(byte, b'/' | b':' | b'@' | b'-' | b'_' | b'.')
            })
        {
            return Err(ApiError::Invalid("invalid model identifier"));
        }
        Ok(())
    }
}

#[derive(Deserialize)]
struct Rate {
    #[serde(flatten)]
    key: RateKey,
    #[serde(rename = "nanoUsdPerToken")]
    units: Units,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Limit {
    limit_nano_usd: Nullable<i64>,
}

#[derive(Deserialize)]
struct Reservation {
    run: String,
    #[serde(flatten)]
    terms: Terms,
}

#[derive(Deserialize)]
struct Terms {
    #[serde(flatten)]
    rate: RateKey,
    estimate: Units,
}

impl Terms {
    fn validate(&self) -> Result<(), ApiError> {
        self.rate.validate()?;
        self.estimate.validate()
    }
}

#[derive(Deserialize)]
struct DeviceReservation {
    key: LeaseKey,
    run: Option<String>,
    #[serde(flatten)]
    terms: Terms,
}

#[derive(Serialize)]
pub(super) struct LeaseOwner {
    key: LeaseKey,
    credential_digest: String,
}

impl LeaseOwner {
    pub(super) fn new(key: LeaseKey, credential: &[u8; 32]) -> Self {
        Self {
            key,
            credential_digest: hex::encode(credential),
        }
    }
}

#[derive(Deserialize)]
struct Settlement {
    usage: Nullable<Units>,
}

#[derive(Deserialize)]
struct DeviceSettlement {
    key: LeaseKey,
    usage: Nullable<Units>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Nullable<T> {
    Known(T),
    Null,
}

impl<T> Nullable<T> {
    fn value(self) -> Option<T> {
        match self {
            Self::Known(value) => Some(value),
            Self::Null => None,
        }
    }
}

#[derive(Deserialize)]
struct Scope {
    run: Option<String>,
}

pub(super) fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new()
        .route("/v1/admin/model-rates", put(put_rate::<Q>))
        .route(
            "/v1/projects/{project}/budget",
            get(summary::<Q>).put(put_limit::<Q>),
        )
        .route(
            "/v1/projects/{project}/model-requests/{id}/reservation",
            put(reserve::<Q>),
        )
        .route(
            "/v1/projects/{project}/model-requests/{id}/settlement",
            put(settle::<Q>),
        )
        .route(
            "/v1/devices/{device}/projects/{project}/model-requests/{id}/reservation",
            put(device_reserve::<Q>),
        )
        .route(
            "/v1/devices/{device}/projects/{project}/model-requests/{id}/settlement",
            put(device_settle::<Q>),
        )
}

async fn put_rate<Q>(
    State(central): State<Central<Q>>,
    headers: HeaderMap,
    Json(body): Json<Rate>,
) -> Reply {
    central.admin(&headers)?;
    body.key.validate()?;
    body.units.validate()?;
    let rate = sqlx::query_scalar::<_, bool>(
        "INSERT INTO pika_model_rates (provider,model,version,rates) VALUES ($1,$2,$3,$4)
         ON CONFLICT (provider,model,version) DO UPDATE SET rates = pika_model_rates.rates
         RETURNING rates = $4",
    )
    .bind(body.key.provider)
    .bind(body.key.model)
    .bind(body.key.version)
    .bind(DbJson(body.units))
    .fetch_one(central.reviews.pool())
    .await?;
    unchanged_or_conflict(rate)
}

fn unchanged_or_conflict(identical: bool) -> Reply {
    if identical {
        Ok(StatusCode::NO_CONTENT.into_response())
    } else {
        Err(ApiError::Conflict)
    }
}

async fn put_limit<Q>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Limit>,
) -> Reply {
    central.admin(&headers)?;
    check_identifier(&project)?;
    let limit = body.limit_nano_usd.value();
    if limit.is_some_and(|n| n < 0) {
        return Err(ApiError::Invalid("budget must be nonnegative"));
    }
    let found = sqlx::query("UPDATE pika_projects SET budget_nano_usd = $2 WHERE id = $1")
        .bind(project)
        .bind(limit)
        .execute(central.reviews.pool())
        .await?
        .rows_affected()
        == 1;
    if !found {
        return Err(ApiError::NotFound);
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn lock_project(
    pool: &PgPool,
    project: &str,
) -> Result<Transaction<'static, Postgres>, ApiError> {
    check_identifier(project)?;
    let mut tx = pool.begin().await?;
    sqlx::query_scalar::<_, String>("SELECT id FROM pika_projects WHERE id = $1 FOR UPDATE")
        .bind(project)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(ApiError::NotFound)?;
    Ok(tx)
}

async fn reserve<Q>(
    State(central): State<Central<Q>>,
    Path((project, id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<Reservation>,
) -> Reply {
    central.admin(&headers)?;
    check_identifier(&id)?;
    check_identifier(&body.run)?;
    body.terms.validate()?;
    let mut tx = lock_project(central.reviews.pool(), &project).await?;
    reserve_locked(&mut tx, &project, &id, &body.run, body.terms, None).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn lease_owner<Q>(
    central: &Central<Q>,
    headers: &HeaderMap,
    device: &str,
    project: &str,
    key: LeaseKey,
) -> Result<(DeviceAccess, LeaseOwner), ApiError> {
    check_lease(device, &key)?;
    let digest = central.device_token(headers)?;
    let access = central.registry.authorize(device, &digest).await?;
    if !access
        .grant
        .projects
        .iter()
        .any(|allowed| allowed == project)
    {
        return Err(ApiError::Unauthorized);
    }
    Ok((access, LeaseOwner::new(key, &digest)))
}

async fn device_reserve<Q: Queue>(
    State(central): State<Central<Q>>,
    Path((device, project, id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<DeviceReservation>,
) -> Reply {
    let (access, owner) = lease_owner(&central, &headers, &device, &project, body.key).await?;
    check_identifier(&id)?;
    body.terms.validate()?;
    if let Some(run) = &body.run {
        check_identifier(run)?;
    }
    let mut tx = lock_project(central.reviews.pool(), &project).await?;
    let run = if owner.key.job.starts_with(reviews::CHILD_PREFIX) {
        reviews::review_job_run(&mut tx, &project, &owner.key.job)
            .await?
            .ok_or(ApiError::Unauthorized)?
    } else {
        owner.key.job.clone()
    };
    if body.run.as_ref().is_some_and(|requested| requested != &run) {
        return Err(ApiError::Unauthorized);
    }
    let lease = central
        .queue
        .lock_live_lease(&owner.key)
        .await?
        .ok_or(ApiError::Conflict)?;
    if lease.project != project || !access.grant.profiles.contains(&lease.profile) {
        return Err(ApiError::Unauthorized);
    }
    reserve_locked(&mut tx, &project, &id, &run, body.terms, Some(&owner)).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn reserve_locked(
    tx: &mut Transaction<'_, Postgres>,
    project: &str,
    id: &str,
    run: &str,
    terms: Terms,
    owner: Option<&LeaseOwner>,
) -> Result<(), ApiError> {
    let RateKey {
        provider,
        model,
        version,
    } = terms.rate;
    let same = sqlx::query_scalar::<_, bool>(
        "SELECT (run,provider,model,version,estimate) = ($3,$4,$5,$6,$7)
            AND lease_owner IS NOT DISTINCT FROM $8
         FROM pika_model_requests WHERE project = $1 AND id = $2",
    )
    .bind(project)
    .bind(id)
    .bind(run)
    .bind(&provider)
    .bind(&model)
    .bind(&version)
    .bind(DbJson(terms.estimate))
    .bind(owner.map(DbJson))
    .fetch_optional(&mut **tx)
    .await?;
    if let Some(same) = same {
        return if same {
            Ok(())
        } else {
            Err(ApiError::Conflict)
        };
    }
    let DbJson(rate) = sqlx::query_scalar::<_, DbJson<Units>>(
        "SELECT rates FROM pika_model_rates WHERE (provider,model,version) = ($1,$2,$3)",
    )
    .bind(&provider)
    .bind(&model)
    .bind(&version)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(ApiError::NotFound)?;
    let amount = terms.estimate.cost_at(rate);
    let allowed = sqlx::query_scalar::<_, bool>(
        "SELECT budget_nano_usd IS NULL OR budget_nano_usd >= $2::bigint + (
            SELECT COALESCE(sum(COALESCE(cost_nano_usd,reserved_nano_usd)),0)
            FROM pika_model_requests WHERE project = $1
         ) FROM pika_projects WHERE id = $1",
    )
    .bind(project)
    .bind(amount)
    .fetch_one(&mut **tx)
    .await?;
    if !allowed {
        return Err(ApiError::BudgetExceeded(amount));
    }
    sqlx::query(
        "INSERT INTO pika_model_requests (project,id,run,provider,model,version,estimate,reserved_nano_usd,lease_owner)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    ).bind(project).bind(id).bind(run).bind(provider).bind(model).bind(version).bind(DbJson(terms.estimate)).bind(amount)
        .bind(owner.map(DbJson)).execute(&mut **tx).await?;
    Ok(())
}

async fn settle<Q>(
    State(central): State<Central<Q>>,
    Path((project, id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<Settlement>,
) -> Reply {
    central.admin(&headers)?;
    settle_request(
        central.reviews.pool(),
        &project,
        &id,
        body.usage.value(),
        None,
    )
    .await
}

async fn device_settle<Q>(
    State(central): State<Central<Q>>,
    Path((device, project, id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<DeviceSettlement>,
) -> Reply {
    let (_access, owner) = lease_owner(&central, &headers, &device, &project, body.key).await?;
    settle_request(
        central.reviews.pool(),
        &project,
        &id,
        body.usage.value(),
        Some(&owner),
    )
    .await
}

async fn settle_request(
    pool: &PgPool,
    project: &str,
    id: &str,
    reported: Option<Units>,
    owner: Option<&LeaseOwner>,
) -> Reply {
    check_identifier(id)?;
    if let Some(usage) = reported {
        usage.validate()?;
    }
    let mut tx = lock_project(pool, project).await?;
    let (prior, DbJson(rate)) = sqlx::query_as::<_, (Option<DbJson<Units>>, DbJson<Units>)>(
        "SELECT usage, rates FROM pika_model_requests
         JOIN pika_model_rates USING (provider,model,version) WHERE project = $1 AND id = $2
           AND ($3::jsonb IS NULL OR lease_owner = $3)",
    )
    .bind(project)
    .bind(id)
    .bind(owner.map(DbJson))
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(ApiError::NotFound)?;
    if let Some(DbJson(prior)) = prior {
        return unchanged_or_conflict(reported == Some(prior));
    }
    sqlx::query(
        "UPDATE pika_model_requests SET reported = true, usage = $3, cost_nano_usd = $4
         WHERE project = $1 AND id = $2",
    )
    .bind(project)
    .bind(id)
    .bind(reported.map(DbJson))
    .bind(reported.map(|usage| usage.cost_at(rate)))
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn summary<Q>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
    Query(scope): Query<Scope>,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    if let Some(run) = &scope.run {
        check_identifier(run)?;
    }
    let summary = sqlx::query_scalar::<_, DbJson<Value>>(include_str!("budget_summary.sql"))
        .bind(project)
        .bind(scope.run)
        .fetch_optional(central.reviews.pool())
        .await?
        .ok_or(ApiError::NotFound)?;
    Ok(Json(summary.0).into_response())
}
