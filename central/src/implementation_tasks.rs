use std::collections::BTreeMap;

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::post,
};
use pika_pi_queue::Queue;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{PgPool, Postgres, Transaction, types::Json as DbJson};
use subtle::ConstantTimeEq;

use crate::{
    ApiError, Central, Reply, StartupError, WorkspaceAccess, bearer, check_identifier, digest,
};

pub(crate) const ID_PREFIX: &str = "implementation-";
const MAX_INSTRUCTIONS: usize = 16_384;

#[derive(Clone, Default)]
pub(crate) struct Executors(BTreeMap<String, Executor>);

#[derive(Clone)]
struct Executor {
    id: String,
    credential: [u8; 32],
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConfiguredExecutor {
    executor_id: String,
    token: String,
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
                },
            );
        }
        Ok(Self(executors))
    }

    fn authorize(&self, project: &str, id: &str, headers: &HeaderMap) -> Result<(), ApiError> {
        let credential = bearer(headers)?;
        if self
            .0
            .get(project)
            .is_some_and(|entry| entry.id == id && bool::from(entry.credential.ct_eq(&credential)))
        {
            Ok(())
        } else {
            Err(ApiError::Unauthorized)
        }
    }
}

pub(crate) struct ImplementationRequest {
    pub request_id: String,
    pub project: String,
    pub issue_id: Option<String>,
    pub outcome: String,
    pub constraints: Vec<String>,
    pub criteria: Vec<String>,
}

fn local_identifier(text: &str, limit: usize) -> bool {
    !text.is_empty()
        && text.len() <= limit
        && text
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == b'-')
}

fn terminal(state: &str) -> bool {
    matches!(state, "succeeded" | "failed" | "cancelled")
}

fn state_for(phase: &str) -> Option<&'static str> {
    match phase {
        "queued" => Some("queued"),
        "delegated" | "reviewed" => Some("running"),
        "waiting" => Some("waiting"),
        "completed" => Some("succeeded"),
        "failed" | "error" => Some("failed"),
        "cancelled" => Some("cancelled"),
        _ => None,
    }
}

fn validate_instructions(
    outcome: &str,
    constraints: &[String],
    criteria: &[String],
) -> Result<(), ApiError> {
    if outcome.trim().is_empty()
        || constraints
            .iter()
            .chain(criteria)
            .any(|entry| entry.trim().is_empty())
    {
        return Err(ApiError::Invalid("task instructions must be nonempty"));
    }
    if outcome.len()
        + constraints
            .iter()
            .chain(criteria)
            .map(String::len)
            .sum::<usize>()
        > MAX_INSTRUCTIONS
    {
        return Err(ApiError::Invalid(
            "task instructions must fit within 16 KiB",
        ));
    }
    Ok(())
}

pub(crate) async fn exists<Q>(central: &Central<Q>, id: &str) -> Result<bool, ApiError> {
    Ok(
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pika_implementation_tasks WHERE id = $1)")
            .bind(id)
            .fetch_one(central.reviews.pool())
            .await?,
    )
}

pub(crate) async fn submit<Q>(
    central: &Central<Q>,
    headers: &HeaderMap,
    request: ImplementationRequest,
) -> Reply {
    let access = central.workspace_access(headers)?;
    if !local_identifier(&request.request_id, 64) {
        return Err(ApiError::Invalid("invalid project or request identifier"));
    }
    check_identifier(&request.project)?;
    if let Some(issue) = &request.issue_id {
        check_identifier(issue)?;
    } else if access == WorkspaceAccess::Operator {
        return Err(ApiError::Invalid(
            "an implementation request requires an issue",
        ));
    }
    validate_instructions(&request.outcome, &request.constraints, &request.criteria)?;
    let id = format!("{ID_PREFIX}{}", request.request_id);
    let document = json!({"requestId":request.request_id,"project":request.project,"issueId":request.issue_id,
        "outcome":request.outcome,"constraints":request.constraints,"criteria":request.criteria});
    let pool = central.reviews.pool();
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 317))")
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    if let Some(DbJson(saved)) = sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT request FROM pika_implementation_tasks WHERE id = $1",
    )
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await?
    {
        if saved != document {
            return Err(ApiError::Conflict);
        }
        tx.commit().await?;
        return detail(central, headers, &id).await;
    }
    if sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM pika_review_workflows WHERE id = $1)",
    )
    .bind(&id)
    .fetch_one(&mut *tx)
    .await?
    {
        return Err(ApiError::Conflict);
    }
    if !sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM pika_projects WHERE id = $1)")
        .bind(&request.project)
        .fetch_one(&mut *tx)
        .await?
    {
        return Err(ApiError::NotFound);
    }
    let issue = if let Some(issue) = &request.issue_id {
        Some(sqlx::query_scalar::<_, DbJson<Value>>(
            "SELECT jsonb_build_object('title',title,'description',description,'criteria',criteria,'version',version)
             FROM pika_issues WHERE project_id = $1 AND id = $2")
            .bind(&request.project).bind(issue).fetch_optional(&mut *tx).await?.ok_or(ApiError::NotFound)?.0)
    } else {
        None
    };
    let executor = central
        .implementation_executors
        .0
        .get(&request.project)
        .ok_or(ApiError::ImplementationExecutorUnavailable)?;
    let mut constraints = request.constraints;
    let mut criteria = request.criteria;
    if let Some(issue) = &issue {
        if let Some(description) = issue["description"].as_str().filter(|description| {
            !description.trim().is_empty() && description.trim() != request.outcome.trim()
        }) {
            constraints.push(description.to_owned());
        }
        if let Some(saved) = issue["criteria"]
            .as_str()
            .filter(|criteria| !criteria.trim().is_empty())
        {
            criteria.push(saved.to_owned());
        }
    }
    validate_instructions(&request.outcome, &constraints, &criteria)?;
    let local_key: String =
        sqlx::query_scalar("SELECT 'central-' || replace(gen_random_uuid()::text, '-', '')")
            .fetch_one(&mut *tx)
            .await?;
    let local = json!({"requestId":local_key,"project":request.project,"outcome":request.outcome,"constraints":constraints,"criteria":criteria});
    sqlx::query("INSERT INTO pika_implementation_tasks(id,project,issue_id,executor_id,request,local_request,issue_requirements) VALUES($1,$2,$3,$4,$5,$6,$7)")
        .bind(&id).bind(&request.project).bind(&request.issue_id).bind(&executor.id).bind(DbJson(document)).bind(DbJson(local))
        .bind(issue.map(DbJson)).execute(&mut *tx).await?;
    append_event(&mut tx, &id, json!({"phase":"queued","state":"queued"})).await?;
    tx.commit().await?;
    reply(StatusCode::ACCEPTED, load(pool, access, &id).await?)
}

fn reply(status: StatusCode, document: Value) -> Reply {
    Ok((status, Json(document)).into_response())
}

async fn load(pool: &PgPool, access: WorkspaceAccess, id: &str) -> Result<Value, ApiError> {
    Ok(sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT observation || jsonb_build_object('id',id,'project',project,'issueId',issue_id,'kind','implementation',
         'outcome',request->'outcome','prompt',request->'outcome','taskRequest',request,'state',state,'phase',phase,
         'issueRequirements',issue_requirements,'cancelRequested',cancel_requested,
         'answerPending',COALESCE(action->>'kind'='answer',false),
         'createdAtMs',(extract(epoch FROM created_at)*1000)::bigint)
         FROM pika_implementation_tasks WHERE id=$1 AND (NOT $2 OR issue_id IS NOT NULL)")
        .bind(id).bind(access == WorkspaceAccess::Operator).fetch_optional(pool).await?.ok_or(ApiError::NotFound)?.0)
}

pub(crate) async fn detail<Q>(central: &Central<Q>, headers: &HeaderMap, id: &str) -> Reply {
    let access = central.workspace_access(headers)?;
    reply(
        StatusCode::OK,
        load(central.reviews.pool(), access, id).await?,
    )
}

async fn append_event(
    tx: &mut Transaction<'_, Postgres>,
    id: &str,
    event: Value,
) -> Result<(), ApiError> {
    sqlx::query("INSERT INTO pika_implementation_task_events(task_id,event) VALUES($1,$2)")
        .bind(id)
        .bind(DbJson(event))
        .execute(&mut **tx)
        .await?;
    Ok(())
}

pub(crate) async fn events<Q>(
    central: &Central<Q>,
    headers: &HeaderMap,
    id: &str,
    after: i64,
) -> Reply {
    let access = central.workspace_access(headers)?;
    if after < 0 {
        return Err(ApiError::Invalid("expected a non-negative event cursor"));
    }
    let DbJson(result) = sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT jsonb_build_object('phase',phase,'state',state,'events',COALESCE((
         SELECT jsonb_agg(event || jsonb_build_object('cursor',cursor,'createdAtMs',(extract(epoch FROM created_at)*1000)::bigint) ORDER BY cursor)
         FROM (SELECT event,cursor,created_at FROM pika_implementation_task_events WHERE task_id=$1 AND cursor>$2 ORDER BY cursor LIMIT 100) e
         ),'[]'::jsonb)) FROM pika_implementation_tasks WHERE id=$1 AND (NOT $3 OR issue_id IS NOT NULL)")
        .bind(id).bind(after).bind(access == WorkspaceAccess::Operator)
        .fetch_optional(central.reviews.pool()).await?.ok_or(ApiError::NotFound)?;
    reply(StatusCode::OK, result)
}

async fn lock_task(
    tx: &mut Transaction<'_, Postgres>,
    id: &str,
    restricted: bool,
) -> Result<Value, ApiError> {
    Ok(sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT jsonb_build_object('project',project,'executorId',executor_id,'state',state,'phase',phase,'action',action,
         'cancelRequested',cancel_requested,'dispatched',dispatched,'after',local_cursor,'observation',observation)
         FROM pika_implementation_tasks WHERE id=$1 AND (NOT $2 OR issue_id IS NOT NULL) FOR UPDATE")
        .bind(id).bind(restricted).fetch_optional(&mut **tx).await?.ok_or(ApiError::NotFound)?.0)
}

async fn next_action_id(tx: &mut Transaction<'_, Postgres>) -> Result<String, ApiError> {
    Ok(sqlx::query_scalar("SELECT gen_random_uuid()::text")
        .fetch_one(&mut **tx)
        .await?)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Answer {
    question_id: String,
    answer: String,
}

pub(crate) async fn answer<Q>(
    central: &Central<Q>,
    headers: &HeaderMap,
    id: &str,
    body: Value,
) -> Reply {
    let access = central.workspace_access(headers)?;
    let input: Answer =
        serde_json::from_value(body).map_err(|_| ApiError::Invalid("expected a task answer"))?;
    if !local_identifier(&input.question_id, 100)
        || input.answer.trim().is_empty()
        || input.answer.len() > 4096
    {
        return Err(ApiError::Invalid(
            "expected question ID and answer up to 4 KiB",
        ));
    }
    let pool = central.reviews.pool();
    let mut tx = pool.begin().await?;
    let task = lock_task(&mut tx, id, access == WorkspaceAccess::Operator).await?;
    let previous = sqlx::query_scalar::<_, String>(
        "SELECT answer FROM pika_implementation_task_answers WHERE task_id=$1 AND question_id=$2",
    )
    .bind(id)
    .bind(&input.question_id)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(previous) = previous {
        if previous != input.answer {
            return Err(ApiError::Conflict);
        }
    } else {
        if task["state"] != "waiting"
            || task["cancelRequested"] == true
            || !task["action"].is_null()
            || task["observation"]["question"]["id"] != input.question_id
        {
            return Err(ApiError::Conflict);
        }
        let action = json!({"id":next_action_id(&mut tx).await?,"kind":"answer","questionId":input.question_id,"answer":input.answer});
        sqlx::query("INSERT INTO pika_implementation_task_answers(task_id,question_id,answer) VALUES($1,$2,$3)")
            .bind(id).bind(&input.question_id).bind(&input.answer).execute(&mut *tx).await?;
        sqlx::query(
            "UPDATE pika_implementation_tasks SET action=$2,last_polled_at=NULL WHERE id=$1",
        )
        .bind(id)
        .bind(DbJson(action))
        .execute(&mut *tx)
        .await?;
        append_event(&mut tx, id, json!({"kind":"answer_accepted","phase":"waiting","state":"waiting","questionId":input.question_id})).await?;
    }
    tx.commit().await?;
    reply(StatusCode::ACCEPTED, load(pool, access, id).await?)
}

pub(crate) async fn cancel<Q>(central: &Central<Q>, headers: &HeaderMap, id: &str) -> Reply {
    let access = central.workspace_access(headers)?;
    let pool = central.reviews.pool();
    let mut tx = pool.begin().await?;
    let task = lock_task(&mut tx, id, access == WorkspaceAccess::Operator).await?;
    if task["cancelRequested"] != true {
        if task["phase"] == "reviewed" || terminal(task["state"].as_str().ok_or(ApiError::Storage)?)
        {
            return Err(ApiError::Conflict);
        }
        if task["dispatched"] == true {
            let action = json!({"id":next_action_id(&mut tx).await?,"kind":"cancel"});
            sqlx::query("UPDATE pika_implementation_tasks SET cancel_requested=true,action=$2,last_polled_at=NULL WHERE id=$1")
                .bind(id).bind(DbJson(action)).execute(&mut *tx).await?;
            append_event(&mut tx, id, json!({"kind":"cancellation_requested","phase":task["phase"],"state":task["state"]})).await?;
        } else {
            sqlx::query("UPDATE pika_implementation_tasks SET cancel_requested=true,phase='cancelled',state='cancelled' WHERE id=$1")
                .bind(id).execute(&mut *tx).await?;
            append_event(
                &mut tx,
                id,
                json!({"phase":"cancelled","state":"cancelled"}),
            )
            .await?;
        }
    }
    tx.commit().await?;
    reply(StatusCode::ACCEPTED, load(pool, access, id).await?)
}

pub(crate) fn executor_routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new()
        .route("/v1/project-executor/{project}/poll", post(poll::<Q>))
        .route(
            "/v1/project-executor/{project}/{id}/sync",
            post(sync::<Q>).layer(DefaultBodyLimit::max(6 * 1024 * 1024)),
        )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Poll {
    executor_id: String,
    local_instance: String,
}

async fn bind_instance(
    pool: &PgPool,
    project: &str,
    executor: &str,
    instance: &str,
    create: bool,
) -> Result<(), ApiError> {
    if instance.len() != 32
        || !instance
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err(ApiError::Invalid("invalid local executor instance ID"));
    }
    if create {
        sqlx::query(
            "INSERT INTO pika_implementation_executor_bindings(project,executor_id,instance_id)
             SELECT id,$2,$3 FROM pika_projects WHERE id=$1 ON CONFLICT DO NOTHING",
        )
        .bind(project)
        .bind(executor)
        .bind(instance)
        .execute(pool)
        .await?;
    }
    let bound = sqlx::query_scalar::<_, String>("SELECT instance_id FROM pika_implementation_executor_bindings WHERE project=$1 AND executor_id=$2")
        .bind(project).bind(executor).fetch_optional(pool).await?.ok_or(ApiError::NotFound)?;
    if bound != instance {
        return Err(ApiError::Conflict);
    }
    Ok(())
}

async fn poll<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
    Json(input): Json<Poll>,
) -> Reply {
    central
        .implementation_executors
        .authorize(&project, &input.executor_id, &headers)?;
    bind_instance(
        central.reviews.pool(),
        &project,
        &input.executor_id,
        &input.local_instance,
        true,
    )
    .await?;
    let DbJson(tasks) = sqlx::query_scalar::<_, DbJson<Vec<Value>>>(
        "WITH selected AS (
             SELECT id FROM pika_implementation_tasks WHERE project=$1 AND executor_id=$2 AND state IN ('queued','running','waiting')
             ORDER BY last_polled_at NULLS FIRST,created_at,id LIMIT 8 FOR UPDATE SKIP LOCKED
         ), claimed AS (
             UPDATE pika_implementation_tasks SET dispatched=true,last_polled_at=clock_timestamp()
             FROM selected WHERE pika_implementation_tasks.id=selected.id
             RETURNING pika_implementation_tasks.id,local_request,local_cursor,action
         ) SELECT COALESCE(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',id,'localRequest',local_request,
           'after',local_cursor,'action',action))),'[]'::jsonb) FROM claimed")
        .bind(project).bind(input.executor_id).fetch_one(central.reviews.pool()).await?;
    reply(StatusCode::OK, json!({"tasks":tasks}))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Sync {
    executor_id: String,
    local_instance: String,
    after: i64,
    events: Vec<Value>,
    observation: Value,
    action_id: Option<String>,
    #[serde(default)]
    rejected: bool,
}

fn sanitize(value: &Value, fields: &[&str]) -> Value {
    Value::Object(
        fields
            .iter()
            .filter_map(|key| {
                value
                    .get(*key)
                    .map(|entry| (key.to_string(), entry.clone()))
            })
            .collect(),
    )
}

const CHECK_FIELDS: &[&str] = &[
    "id",
    "status",
    "attempt",
    "startedAtMs",
    "durationMs",
    "revision",
    "resultTree",
    "patchSha256",
];

fn bounded_object(value: &Value, fields: &[&str]) -> Result<Value, ApiError> {
    if !value.is_object() {
        return Err(ApiError::Invalid("invalid executor evidence object"));
    }
    Ok(sanitize(value, fields))
}

fn bounded_objects(value: &Value, fields: &[&str]) -> Result<Value, ApiError> {
    value
        .as_array()
        .ok_or(ApiError::Invalid("expected an executor evidence list"))?
        .iter()
        .map(|entry| bounded_object(entry, fields))
        .collect::<Result<Vec<_>, _>>()
        .map(Value::Array)
}

fn phase_state(value: &Value) -> Result<(&str, &str), ApiError> {
    let phase = value["phase"]
        .as_str()
        .ok_or(ApiError::Invalid("expected implementation phase"))?;
    let state = state_for(phase).ok_or(ApiError::Invalid("invalid implementation phase"))?;
    if value["state"] != state {
        return Err(ApiError::Invalid(
            "implementation state does not match phase",
        ));
    }
    Ok((phase, state))
}

fn git_oid(value: &Value) -> bool {
    value.as_str().is_some_and(|id| {
        matches!(id.len(), 40 | 64)
            && id
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            && id.bytes().any(|byte| byte != b'0')
    })
}

async fn sync<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path((project, id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(input): Json<Sync>,
) -> Reply {
    central
        .implementation_executors
        .authorize(&project, &input.executor_id, &headers)?;
    bind_instance(
        central.reviews.pool(),
        &project,
        &input.executor_id,
        &input.local_instance,
        false,
    )
    .await?;
    if input.after < 0 || input.events.len() > 100 {
        return Err(ApiError::Invalid("invalid executor event page"));
    }
    let (phase, state) = phase_state(&input.observation)?;
    let mut cursor = input.after;
    let mut last = None;
    let mut page = Vec::new();
    for event in &input.events {
        cursor = event["cursor"]
            .as_i64()
            .filter(|value| *value > cursor)
            .ok_or(ApiError::Invalid("invalid executor event cursor"))?;
        if last.is_some_and(|(_, state)| terminal(state)) {
            return Err(ApiError::Invalid("event follows terminal state"));
        }
        last = Some(phase_state(event)?);
        let mut projected = sanitize(
            event,
            &[
                "phase",
                "state",
                "kind",
                "error",
                "commitSha",
                "resultsCompleted",
                "resultsFailed",
                "verification",
            ],
        );
        if let Some(verification) = event.get("verification") {
            projected["verification"] = bounded_object(verification, CHECK_FIELDS)?;
        }
        page.push(projected);
    }
    if last.is_some_and(|last| last != (phase, state))
        || (input.rejected && (!page.is_empty() || input.after != 0 || state != "failed"))
    {
        return Err(ApiError::Invalid(
            "executor event page does not match observation",
        ));
    }
    if state == "succeeded"
        && (!git_oid(&input.observation["commitSha"])
            || input
                .events
                .last()
                .is_none_or(|event| event["commitSha"] != input.observation["commitSha"]))
    {
        return Err(ApiError::Invalid(
            "successful implementation requires a matching committed revision",
        ));
    }
    let pool = central.reviews.pool();
    let mut tx = pool.begin().await?;
    let task = lock_task(&mut tx, &id, false).await?;
    if task["project"] != project
        || task["executorId"] != input.executor_id
        || task["dispatched"] != true
    {
        return Err(ApiError::NotFound);
    }
    let old_state = task["state"].as_str().ok_or(ApiError::Storage)?;
    if terminal(old_state) || task["after"] != input.after {
        return Ok(StatusCode::CONFLICT.into_response());
    }
    if page.is_empty() && !input.rejected && (task["phase"] != phase || task["state"] != state) {
        return Err(ApiError::Invalid("state change requires an executor event"));
    }
    let mut observation = sanitize(
        &input.observation,
        &[
            "question",
            "commitSha",
            "revision",
            "resultTree",
            "patchSha256",
            "resultDiff",
            "implementationReviews",
            "implementationVerification",
            "error",
            "startedAtMs",
            "finishedAtMs",
        ],
    );
    if state == "waiting" {
        if let Some(question) = input.observation.get("question") {
            observation["question"] = bounded_object(question, &["id", "question", "reason"])?;
        }
    } else {
        observation
            .as_object_mut()
            .ok_or(ApiError::Storage)?
            .remove("question");
    }
    if let Some(reviews) = input.observation.get("implementationReviews") {
        observation["implementationReviews"] =
            bounded_objects(reviews, &["focus", "approved", "reason", "patchSha256"])?;
    }
    if let Some(verification) = input.observation.get("implementationVerification") {
        let mut projected = bounded_object(verification, &["policySha256", "requiredChecks"])?;
        if !projected["requiredChecks"]
            .as_array()
            .is_some_and(|checks| checks.iter().all(|id| id.is_string()))
        {
            return Err(ApiError::Invalid("invalid required verification checks"));
        }
        projected["checks"] = bounded_objects(&verification["checks"], CHECK_FIELDS)?;
        observation["implementationVerification"] = projected;
    }
    if input.rejected {
        page.push(json!({"phase":"failed","state":"failed","error":observation["error"]}));
    }
    for event in page {
        append_event(&mut tx, &id, event).await?;
    }
    let acknowledged = input
        .action_id
        .as_deref()
        .is_some_and(|id| task["action"]["id"] == id);
    sqlx::query(
        "UPDATE pika_implementation_tasks SET phase=$2,state=$3,local_cursor=$4,
         observation=(CASE WHEN $3='waiting' THEN observation ELSE observation-'question' END) || $5,
         action=CASE WHEN $6 THEN NULL ELSE action END WHERE id=$1",
    )
    .bind(id)
    .bind(phase)
    .bind(state)
    .bind(cursor)
    .bind(DbJson(observation))
    .bind(acknowledged || terminal(state))
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}
