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

use crate::{ApiError, Central, Reply, check_identifier};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Archive {
    version: i64,
    archived: bool,
}

pub(super) async fn set<Q: Queue>(
    State(central): State<Central<Q>>,
    Path((project, issue)): Path<(String, String)>,
    headers: HeaderMap,
    Json(input): Json<Archive>,
) -> Reply {
    let principal = central.workspace_principal(&headers)?;
    check_identifier(&project)?;
    check_identifier(&issue)?;
    if input.version < 1 {
        return Err(ApiError::Invalid("invalid issue version"));
    }
    let mut tx = central.reviews.pool().begin().await?;
    let current = sqlx::query_as::<_, (i64, Option<DbJson<String>>)>(
        "SELECT version, to_jsonb(archived_at)
         FROM pika_issues WHERE project_id=$1 AND id=$2 FOR NO KEY UPDATE",
    )
    .bind(&project)
    .bind(&issue)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(ApiError::NotFound)?;
    let (version, archived_at) = if current.1.is_some() == input.archived {
        current
    } else {
        if current.0 != input.version {
            return Err(ApiError::Conflict);
        }
        sqlx::query("SELECT set_config('pika.issue_actor', $1::jsonb::text, true)")
            .bind(DbJson(principal.activity_actor()))
            .execute(&mut *tx)
            .await?;
        sqlx::query_as(
            "UPDATE pika_issues SET archived_at=CASE WHEN $3 THEN clock_timestamp() END,
                    version=version+1, updated_at=clock_timestamp()
             WHERE project_id=$1 AND id=$2 RETURNING version, to_jsonb(archived_at)",
        )
        .bind(&project)
        .bind(&issue)
        .bind(input.archived)
        .fetch_one(&mut *tx)
        .await?
    };
    tx.commit().await?;
    Ok(Json(json!({
        "version": version,
        "archived": archived_at.is_some(),
        "archivedAt": archived_at.map(|value| value.0),
    }))
    .into_response())
}
