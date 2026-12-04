use axum::{
    Json,
    extract::{Path, State},
    http::HeaderMap,
    response::IntoResponse,
};
use pika_pi_queue::Queue;
use serde::Deserialize;
use serde_json::json;
use sqlx::types::Json as DbJson;

use super::{IssuePriority, IssueStatus, issue_duplicates, issue_relations, require_project};
use crate::{ApiError, Central, Reply, check_identifier};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SelectedIssue {
    id: String,
    version: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Batch {
    issues: Vec<SelectedIssue>,
    status: Option<IssueStatus>,
    priority: Option<IssuePriority>,
}

pub(super) async fn edit<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
    Json(mut batch): Json<Batch>,
) -> Reply {
    let principal = central.workspace_principal(&headers)?;
    check_identifier(&project)?;
    if batch.issues.is_empty() || batch.issues.len() > 100 {
        return Err(ApiError::Invalid("select 1 to 100 issues"));
    }
    if batch.status.is_none() && batch.priority.is_none() {
        return Err(ApiError::Invalid("select a status or priority to change"));
    }
    batch
        .issues
        .sort_unstable_by(|left, right| left.id.cmp(&right.id));
    if batch.issues.windows(2).any(|pair| pair[0].id == pair[1].id) {
        return Err(ApiError::Invalid("select each issue only once"));
    }
    let mut ids = Vec::with_capacity(batch.issues.len());
    let mut versions = Vec::with_capacity(batch.issues.len());
    for issue in &batch.issues {
        check_identifier(&issue.id)?;
        if issue.version < 1 {
            return Err(ApiError::Invalid("invalid issue version"));
        }
        ids.push(issue.id.as_str());
        versions.push(issue.version);
    }

    let pool = central.reviews.pool();
    require_project(pool, &project).await?;
    let mut tx = pool.begin().await?;
    if batch.status.is_some() {
        issue_relations::lock_dependency_changes(&mut tx).await?;
    }
    sqlx::query("SELECT set_config('pika.issue_actor', $1::jsonb::text, true)")
        .bind(DbJson(principal.activity_actor()))
        .execute(&mut *tx)
        .await?;
    let (matched, has_duplicate, updated): (i64, bool, i64) = sqlx::query_as(
        "WITH selected AS MATERIALIZED (
           SELECT i.id, i.duplicate_of_issue_id IS NOT NULL AS duplicate
           FROM pika_issues i JOIN unnest($2::text[], $3::bigint[]) AS input(id,version)
             ON i.id=input.id AND i.version=input.version
           WHERE i.project_id=$1 ORDER BY i.id FOR NO KEY UPDATE OF i
         ), changed AS (
           UPDATE pika_issues i
           SET status=COALESCE($4, i.status), priority=COALESCE($5, i.priority),
               version=i.version+1, updated_at=statement_timestamp()
           FROM selected
           WHERE i.project_id=$1 AND i.id=selected.id
             AND (SELECT count(*) FROM selected)=cardinality($2::text[])
             AND ($4::text IS NULL OR $4='canceled' OR NOT EXISTS (SELECT 1 FROM selected WHERE duplicate))
             AND (i.status, i.priority) IS DISTINCT FROM (COALESCE($4, i.status), COALESCE($5, i.priority))
           RETURNING i.id
         ) SELECT (SELECT count(*) FROM selected), EXISTS(SELECT 1 FROM selected WHERE duplicate),
                  (SELECT count(*) FROM changed)",
    )
    .bind(project)
    .bind(ids)
    .bind(versions)
    .bind(batch.status.map(IssueStatus::as_str))
    .bind(batch.priority.map(IssuePriority::as_str))
    .fetch_one(&mut *tx)
    .await?;
    if matched != batch.issues.len() as i64 {
        return Err(ApiError::Conflict);
    }
    if has_duplicate && batch.status.is_some_and(|status| status != IssueStatus::Canceled) {
        return Err(ApiError::IssueDuplicateConflict(issue_duplicates::STATUS_MESSAGE));
    }
    tx.commit().await?;
    Ok(Json(json!({"updated":updated})).into_response())
}
