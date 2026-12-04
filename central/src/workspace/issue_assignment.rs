use axum::{
    Json,
    extract::{Path, Query, State},
    http::{HeaderMap, header},
    response::IntoResponse,
};
use pika_pi_queue::Queue;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgPool, Postgres, Transaction, types::Json as DbJson};

use super::lock_issue;
use crate::{ApiError, Central, Reply, WorkspacePrincipal, check_identifier};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Assignment {
    assignee_name: Option<String>,
    assigned_to_me: bool,
    can_assign: bool,
}

impl Assignment {
    fn from_owner(owner: Option<(String, String)>, account_key: Option<&str>) -> Self {
        Self {
            assigned_to_me: owner
                .as_ref()
                .is_some_and(|(key, _)| Some(key.as_str()) == account_key),
            assignee_name: owner.map(|(_, name)| name),
            can_assign: account_key.is_some(),
        }
    }
}

pub(super) async fn read(
    pool: &PgPool,
    project: &str,
    issue: &str,
    principal: &WorkspacePrincipal,
) -> Result<Assignment, ApiError> {
    let owner = sqlx::query_as::<_, (String, String)>(
        "SELECT account_key, assignee_name FROM pika_issue_assignments WHERE project_id=$1 AND issue_id=$2",
    )
    .bind(project)
    .bind(issue)
    .fetch_optional(pool)
    .await?;
    let key = match principal {
        WorkspacePrincipal::Account(account) => Some(account.key.as_str()),
        _ => None,
    };
    Ok(Assignment::from_owner(owner, key))
}

pub(super) async fn claim<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path((project, issue)): Path<(String, String)>,
    headers: HeaderMap,
) -> Reply {
    update(central, &project, &issue, &headers, true).await
}

pub(super) async fn release<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path((project, issue)): Path<(String, String)>,
    headers: HeaderMap,
) -> Reply {
    update(central, &project, &issue, &headers, false).await
}

async fn update<Q>(
    central: Central<Q>,
    project: &str,
    issue: &str,
    headers: &HeaderMap,
    assign: bool,
) -> Reply {
    let WorkspacePrincipal::Account(account) = central.workspace_principal(headers)? else {
        return Err(ApiError::Unauthorized);
    };
    check_identifier(project)?;
    check_identifier(issue)?;
    let mut tx = central.reviews.pool().begin().await?;
    lock_issue(&mut tx, project, issue).await?;
    let owner = sqlx::query_as::<_, (String, String)>(
        "SELECT account_key, assignee_name FROM pika_issue_assignments WHERE project_id=$1 AND issue_id=$2",
    )
    .bind(project)
    .bind(issue)
    .fetch_optional(&mut *tx)
    .await?;
    if owner.as_ref().is_some_and(|(key, _)| key != &account.key) {
        return Err(ApiError::Conflict);
    }
    let owner = match (assign, owner) {
        (true, None) => {
            sqlx::query(
                "INSERT INTO pika_issue_assignments (project_id, issue_id, account_key, assignee_name) VALUES ($1,$2,$3,$4)",
            )
            .bind(project)
            .bind(issue)
            .bind(&account.key)
            .bind(&account.name)
            .execute(&mut *tx)
            .await?;
            record(&mut tx, project, issue, true, &account.name).await?;
            Some((account.key.clone(), account.name.clone()))
        }
        (false, Some(_)) => {
            sqlx::query("DELETE FROM pika_issue_assignments WHERE project_id=$1 AND issue_id=$2")
                .bind(project)
                .bind(issue)
                .execute(&mut *tx)
                .await?;
            record(&mut tx, project, issue, false, &account.name).await?;
            None
        }
        (_, owner) => owner,
    };
    tx.commit().await?;
    Ok(Json(Assignment::from_owner(owner, Some(&account.key))).into_response())
}

async fn record(
    tx: &mut Transaction<'_, Postgres>,
    project: &str,
    issue: &str,
    assigned: bool,
    name: &str,
) -> Result<(), ApiError> {
    sqlx::query(
        "INSERT INTO pika_issue_assignment_events (project_id, issue_id, assigned, assignee_name) VALUES ($1,$2,$3,$4)",
    )
    .bind(project)
    .bind(issue)
    .bind(assigned)
    .bind(name)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MyIssuesQuery {
    after: Option<String>,
    #[serde(default)]
    include_closed: bool,
    blocked: Option<bool>,
}

pub(super) async fn my_issues<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Query(query): Query<MyIssuesQuery>,
    headers: HeaderMap,
) -> Reply {
    let WorkspacePrincipal::Account(account) = central.workspace_principal(&headers)? else {
        return Err(ApiError::Unauthorized);
    };
    let mut after = None;
    if let Some(cursor) = query.after.as_deref() {
        let (project, issue) = cursor
            .split_once('/')
            .ok_or(ApiError::Invalid("invalid My issues cursor"))?;
        check_identifier(project)?;
        check_identifier(issue)?;
        after = Some((project, issue));
    }
    let mut issues: Vec<DbJson<Value>> = sqlx::query_scalar(
        "SELECT jsonb_build_object('projectId', i.project_id, 'projectName', p.name, 'id', i.id,
            'title', i.title, 'issue_key', i.issue_key, 'status', i.status, 'priority', i.priority,
            'openBlockerCount', dependencies.open_blockers)
         FROM pika_issue_assignments a
         JOIN pika_issues i ON i.project_id=a.project_id AND i.id=a.issue_id
         JOIN pika_projects p ON p.id=a.project_id
         CROSS JOIN LATERAL (SELECT pika_issue_open_blocker_count(i.project_id, i.id, i.status) AS open_blockers) dependencies
         WHERE a.account_key=$1 AND ($2 OR i.status NOT IN ('done','canceled'))
           AND i.archived_at IS NULL
           AND ($3::text IS NULL OR (a.project_id,a.issue_id) > ($3,$4))
           AND ($5::boolean IS NULL OR (dependencies.open_blockers > 0) = $5)
         ORDER BY a.project_id,a.issue_id LIMIT 51",
    )
    .bind(&account.key)
    .bind(query.include_closed)
    .bind(after.map(|(project, _)| project))
    .bind(after.map(|(_, issue)| issue))
    .bind(query.blocked)
    .fetch_all(central.reviews.pool())
    .await?;
    let next = if issues.len() > 50 {
        issues.pop();
        issues.last().and_then(|item| {
            Some(format!(
                "{}/{}",
                item.0["projectId"].as_str()?,
                item.0["id"].as_str()?
            ))
        })
    } else {
        None
    };
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({
            "issues": issues.into_iter().map(|item| item.0).collect::<Vec<_>>(),
            "nextCursor": next,
        })),
    )
        .into_response())
}
