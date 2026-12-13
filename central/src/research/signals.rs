use lapspan_domain::implementation_follow_up::valid_commit;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, Connection, PgConnection, PgPool, types::Json};

use crate::{ApiError, check_identifier};

#[cfg(test)]
mod tests;

pub(super) async fn next(
    db: &mut PgConnection,
    project: &str,
    cursor: Option<&str>,
) -> Result<Option<(String, String)>, ApiError> {
    let after = cursor
        .map(str::parse::<i64>)
        .transpose()
        .map_err(|_| ApiError::Storage)?;
    let order = if after.is_some() { "ASC" } else { "DESC" };
    let mut stable_read = db.begin().await?;
    sqlx::query("LOCK TABLE pika_implementation_task_events IN SHARE MODE")
        .execute(&mut *stable_read)
        .await?;
    let query = format!(
        "SELECT completion.cursor, task.issue_id, task.id, task.state,
                (task.observation->>'startedAtMs')::bigint,
                CASE WHEN jsonb_typeof(task.observation->'finishedAtMs')='number'
                     AND task.observation->>'finishedAtMs' ~ '^[0-9]{{1,16}}$'
                     THEN (task.observation->>'finishedAtMs')::bigint END
         FROM pika_implementation_task_events completion
         JOIN pika_implementation_tasks task ON task.id=completion.task_id
         WHERE task.project=$1 AND completion.cursor>$2
           AND task.issue_id IS NOT NULL
           AND task.state IN ('failed','succeeded')
           AND completion.event->>'state'=task.state
           AND completion.event->>'phase'=task.phase
           AND jsonb_typeof(task.observation->'startedAtMs')='number'
           AND task.observation->>'startedAtMs' ~ '^[1-9][0-9]{{0,15}}$'
           AND (task.state='failed' OR (
               task.observation->>'commitSha'=completion.event->>'commitSha'
               AND task.observation->>'commitSha' ~ '^([a-f0-9]{{40}}|[a-f0-9]{{64}})$'
               AND task.observation->>'commitSha' ~ '[a-f1-9]'
           ))
         ORDER BY completion.cursor {order} LIMIT 1"
    );
    let row =
        sqlx::query_as::<_, (i64, String, String, String, i64, Option<i64>)>(AssertSqlSafe(query))
            .bind(project)
            .bind(after.unwrap_or(0))
            .fetch_optional(&mut *stable_read)
            .await?;
    stable_read.rollback().await?;
    let Some((cursor, issue, task, state, started, finished)) = row else {
        return Ok(None);
    };
    check_identifier(&issue)?;
    check_identifier(&task)?;
    let duration = finished
        .filter(|finished| *finished >= started && *finished <= 9_007_199_254_740_991)
        .map(|finished| format!(" in {} ms", finished - started))
        .unwrap_or_default();
    Ok(Some((
        cursor.to_string(),
        format!("Issue {issue}, implementation run {task} {state}{duration}."),
    )))
}

pub(super) async fn check_source(
    db: &mut PgConnection,
    project: &str,
    source: &str,
) -> Result<(), ApiError> {
    check_identifier(source)?;
    let found = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM pika_implementation_tasks WHERE project=$1 AND id=$2)",
    )
    .bind(project)
    .bind(source)
    .fetch_one(db)
    .await?;
    if found {
        Ok(())
    } else {
        Err(ApiError::Invalid("unknown implementation source run"))
    }
}

pub(super) async fn source(db: &PgPool, project: &str, source: &str) -> Result<Value, ApiError> {
    check_identifier(source)?;
    let (input, revision, Json(mut context)) =
        sqlx::query_as::<_, (Option<String>, Option<String>, Json<Value>)>(
            "SELECT request->>'outcome', observation->>'revision',
                    jsonb_strip_nulls(jsonb_build_object(
                        'issue', jsonb_build_object('id',issue_id,
                            'title',issue_requirements->'title',
                            'description',issue_requirements->'description',
                            'version',issue_requirements->'version'),
                        'constraints',request->'constraints'))
             FROM pika_implementation_tasks WHERE project=$1 AND id=$2 AND issue_id IS NOT NULL",
        )
        .bind(project)
        .bind(source)
        .fetch_optional(db)
        .await?
        .ok_or(ApiError::NotFound)?;
    let mut input = input
        .filter(|input| !input.trim().is_empty() && !input.contains('\0'))
        .ok_or(ApiError::Invalid(
            "implementation source has no usable prompt",
        ))?;
    if input.len() > 8_192 {
        context["sourceOutcome"] = json!(input);
        input.truncate(input.floor_char_boundary(8_192 - '…'.len_utf8()));
        input.push('…');
    }
    if let Some(revision) = revision.filter(|revision| valid_commit(revision)) {
        context["sourceRevision"] = json!(revision);
    }
    let snapshot = serde_json::to_string_pretty(&context).map_err(|_| ApiError::Storage)?;
    let mut draft = json!({"id":source,"input":input,"sourceRun":source});
    if snapshot.len() <= 65_536 {
        draft["snapshot"] = json!(snapshot);
    }
    Ok(draft)
}
