use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::{get, post, put},
};
use lapspan_domain::external_agent::{
    CLEANUP_NOTICE_MS, MAX_FOLLOW_UP_BYTES, MAX_FOLLOW_UPS, SessionReport, Step,
};
use lapspan_queue::Queue;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, types::Json as DbJson};

use super::{ID_PREFIX, append_event, load, local_identifier, lock_task, next_action_id, reply};
use crate::{
    ApiError, Central, Reply, WorkspaceAccess,
    budget::{ExecutorScope, lock_project_in},
    check_identifier,
    workspace::require_project,
};

pub(crate) fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new()
        .route(
            "/v1/project-executor/{project}/external-sessions/{id}/reservation",
            put(reserve::<Q>),
        )
        .route(
            "/v1/project-executor/{project}/external-sessions/{id}/report",
            put(report::<Q>),
        )
        .route("/v1/projects/{project}/external-sessions", get(list::<Q>))
        .route("/v1/tasks/{id}/follow-up", post(follow_up::<Q>))
}

#[derive(Deserialize)]
struct Reservation {
    #[serde(flatten)]
    scope: ExecutorScope,
    session: SessionReport,
}

#[derive(Deserialize)]
struct Report {
    #[serde(flatten)]
    scope: ExecutorScope,
    revision: i64,
    session: SessionReport,
}

fn check_session(id: &str, session: &SessionReport) -> Result<(), ApiError> {
    if local_identifier(id, 64) && session.valid() {
        Ok(())
    } else {
        Err(ApiError::Invalid("invalid external session report"))
    }
}

async fn reserve<Q>(
    State(central): State<Central<Q>>,
    Path((project, id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<Reservation>,
) -> Reply {
    body.scope.authorize(&central, &project, &headers).await?;
    check_session(&id, &body.session)?;
    let cap = body.session.plan.reservation().0;
    let mut tx = central.reviews.pool().begin().await?;
    let (task, live) = body.scope.lock_task(&mut tx, &project).await?;
    lock_project_in(&mut tx, &project).await?;
    let same = sqlx::query_scalar::<_, bool>(
        "SELECT (task_id,cap_nano_usd)=($3,$4) FROM pika_external_sessions WHERE project=$1 AND id=$2",
    )
    .bind(&project)
    .bind(&id)
    .bind(&task)
    .bind(cap)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(same) = same {
        return if same {
            Ok(StatusCode::NO_CONTENT.into_response())
        } else {
            Err(ApiError::Conflict)
        };
    }
    let requested = sqlx::query_scalar::<_, bool>(
        "SELECT local_request ? 'externalAgent' FROM pika_implementation_tasks WHERE id=$1",
    )
    .bind(&task)
    .fetch_one(&mut *tx)
    .await?;
    if !live || !requested {
        return Err(ApiError::Conflict);
    }
    let reserved = sqlx::query(
        "INSERT INTO pika_external_sessions(project,id,task_id,cap_nano_usd,report)
         SELECT project,$2,$3,$4,$5 FROM pika_project_model_budget
         WHERE project=$1 AND (budget_nano_usd IS NULL OR budget_nano_usd >= spent + reserved + $4::bigint)",
    )
    .bind(&project)
    .bind(&id)
    .bind(&task)
    .bind(cap)
    .bind(DbJson(&body.session))
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if reserved == 0 {
        return Err(ApiError::BudgetExceeded(cap));
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn report<Q>(
    State(central): State<Central<Q>>,
    Path((project, id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<Report>,
) -> Reply {
    body.scope.authorize(&central, &project, &headers).await?;
    check_session(&id, &body.session)?;
    let mut tx = central.reviews.pool().begin().await?;
    let (task, _) = body.scope.lock_task(&mut tx, &project).await?;
    lock_project_in(&mut tx, &project).await?;
    let current = sqlx::query_as::<_, (i64, bool)>(
        "SELECT revision,cap_nano_usd=$4 FROM pika_external_sessions
         WHERE project=$1 AND id=$2 AND task_id=$3",
    )
    .bind(&project)
    .bind(&id)
    .bind(&task)
    .bind(body.session.plan.reservation().0)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(ApiError::NotFound)?;
    if !current.1 {
        return Err(ApiError::Conflict);
    }
    if body.revision > current.0 {
        sqlx::query(
            "UPDATE pika_external_sessions SET revision=$3,report=$4,released=released OR $5,
                 cost_nano_usd=COALESCE(cost_nano_usd,$6),reported_at=clock_timestamp()
             WHERE project=$1 AND id=$2",
        )
        .bind(&project)
        .bind(&id)
        .bind(body.revision)
        .bind(DbJson(&body.session))
        .bind(body.session.released())
        .bind(body.session.cost().map(|cost| cost.0))
        .execute(&mut *tx)
        .await?;
        for sent in &body.session.follow_ups {
            sqlx::query(
                "UPDATE pika_external_follow_ups SET state=$3 WHERE task_id=$1 AND request_id=$2",
            )
            .bind(&task)
            .bind(&sent.request_id)
            .bind(json!(sent.state).as_str())
            .execute(&mut *tx)
            .await?;
        }
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

pub(super) async fn refuse_follow_up(
    db: &mut PgConnection,
    task: &str,
    request: &str,
) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE pika_external_follow_ups SET state='not_delivered'
         WHERE task_id=$1 AND request_id=$2 AND state='pending'",
    )
    .bind(task)
    .bind(request)
    .execute(db)
    .await?;
    Ok(())
}

pub(super) async fn attach(pool: &PgPool, task: &mut Value) -> Result<(), ApiError> {
    if task["taskRequest"]["externalAgent"].is_null() {
        return Ok(());
    }
    let id = task["id"].as_str().ok_or(ApiError::Storage)?;
    let (DbJson(sessions), DbJson(follow_ups)) =
        sqlx::query_as::<_, (DbJson<Value>, DbJson<Value>)>(
            "SELECT COALESCE((
                SELECT jsonb_agg(report || jsonb_build_object('id',id,
                    'reservedNanoUsd',cap_nano_usd::text,
                    'reportedAtMs',(extract(epoch FROM reported_at)*1000)::bigint,
                    'cleanupIncomplete',pika_external_cleanup_incomplete(session,$2)) ORDER BY created_at,id)
                FROM pika_external_sessions session WHERE task_id=$1),'[]'::jsonb),
             COALESCE((
                SELECT jsonb_agg(jsonb_build_object('requestId',request_id,'message',message,
                    'state',CASE WHEN sent.state='pending' AND (task.cancel_requested
                            OR task.state IN ('succeeded','failed','cancelled'))
                        THEN 'not_delivered' ELSE sent.state END,
                    'createdAtMs',(extract(epoch FROM sent.created_at)*1000)::bigint) ORDER BY sent.created_at,request_id)
                FROM pika_external_follow_ups sent JOIN pika_implementation_tasks task ON task.id=sent.task_id
                WHERE sent.task_id=$1),'[]'::jsonb)",
        )
        .bind(id)
        .bind(CLEANUP_NOTICE_MS as i64)
        .fetch_one(pool)
        .await?;
    task["externalSessions"] = sessions;
    task["externalFollowUps"] = follow_ups;
    Ok(())
}

async fn list<Q>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let access = central.workspace_access(&headers)?;
    check_identifier(&project)?;
    let pool = central.reviews.pool();
    require_project(pool, &project).await?;
    let DbJson(sessions) = sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT COALESCE(jsonb_agg(entry ORDER BY released,created_at DESC,id),'[]'::jsonb) FROM (
            SELECT session.released,session.created_at,session.id,
                report || jsonb_build_object('id',session.id,'taskId',task.id,'issueId',task.issue_id,
                    'issueKey',issue.issue_key,'title',task.request->>'outcome',
                    'reservedNanoUsd',cap_nano_usd::text,
                    'reportedAtMs',(extract(epoch FROM reported_at)*1000)::bigint,
                    'cleanupIncomplete',pika_external_cleanup_incomplete(session,$3)) AS entry
            FROM pika_external_sessions session
            JOIN pika_implementation_tasks task ON task.id=session.task_id
            LEFT JOIN pika_issues issue ON (issue.project_id,issue.id)=(task.project,task.issue_id)
            WHERE session.project=$1 AND (NOT $2 OR task.issue_id IS NOT NULL)
            ORDER BY session.released,session.created_at DESC,session.id LIMIT 50
         ) page",
    )
    .bind(&project)
    .bind(access == WorkspaceAccess::Operator)
    .bind(CLEANUP_NOTICE_MS as i64)
    .fetch_one(pool)
    .await?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"sessions":sessions})),
    )
        .into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Instruction {
    request_id: String,
    message: String,
}

async fn follow_up<Q>(
    State(central): State<Central<Q>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<Instruction>,
) -> Reply {
    let access = central.workspace_access(&headers)?;
    check_identifier(&id)?;
    if !id.starts_with(ID_PREFIX) {
        return Err(ApiError::NotFound);
    }
    if !local_identifier(&input.request_id, 64)
        || input.message.trim().is_empty()
        || input.message.len() > MAX_FOLLOW_UP_BYTES
        || input.message.contains('\0')
    {
        return Err(ApiError::Invalid(
            "expected request ID and message up to 4 KiB",
        ));
    }
    let pool = central.reviews.pool();
    let mut tx = pool.begin().await?;
    let task = lock_task(&mut tx, &id, access == WorkspaceAccess::Operator).await?;
    let previous = sqlx::query_scalar::<_, String>(
        "SELECT message FROM pika_external_follow_ups WHERE task_id=$1 AND request_id=$2",
    )
    .bind(&id)
    .bind(&input.request_id)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(previous) = previous {
        if previous != input.message {
            return Err(ApiError::Conflict);
        }
    } else {
        let (step, sent) = sqlx::query_as::<_, (Option<String>, i64)>(
            "SELECT (SELECT report->>'step' FROM pika_external_sessions
                     WHERE task_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1),
                    (SELECT count(*) FROM pika_external_follow_ups WHERE task_id=$1)",
        )
        .bind(&id)
        .fetch_one(&mut *tx)
        .await?;
        if task["state"] != "running"
            || task["cancelRequested"] == true
            || !task["action"].is_null()
            || step.as_deref() != json!(Step::Running).as_str()
            || sent >= MAX_FOLLOW_UPS as i64
        {
            return Err(ApiError::Conflict);
        }
        sqlx::query(
            "INSERT INTO pika_external_follow_ups(task_id,request_id,message) VALUES($1,$2,$3)",
        )
        .bind(&id)
        .bind(&input.request_id)
        .bind(&input.message)
        .execute(&mut *tx)
        .await?;
        let action = json!({"id":next_action_id(&mut tx).await?,"kind":"follow_up",
            "requestId":input.request_id,"message":input.message});
        sqlx::query(
            "UPDATE pika_implementation_tasks SET action=$2,last_polled_at=NULL WHERE id=$1",
        )
        .bind(&id)
        .bind(DbJson(action))
        .execute(&mut *tx)
        .await?;
        append_event(
            &mut tx,
            &id,
            json!({"kind":"follow_up_accepted","phase":task["phase"],"state":task["state"],
                "requestId":input.request_id}),
        )
        .await?;
    }
    tx.commit().await?;
    reply(StatusCode::ACCEPTED, load(pool, access, &id).await?)
}
