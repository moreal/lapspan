use super::{
    App, ResponseError, Submission, Web, answer_run, cancel_run, error_response, json_request_body,
    json_response, run_events, run_status, submit_request,
};
use crate::{Outcome, unix_ms, valid_id};
use axum::{
    Extension, Router,
    extract::{Path, Request, State},
    http::Uri,
    response::Response,
    routing::{get, post},
};
use serde_json::{Value, json};
use std::{collections::BTreeMap, env, sync::Arc};

const MAX_INSTRUCTIONS: usize = 16_384;
const FIELDS: [&str; 6] = [
    "requestId",
    "project",
    "outcome",
    "constraints",
    "criteria",
    "issueId",
];
const STATES: [&str; 6] = [
    "queued",
    "running",
    "waiting",
    "succeeded",
    "failed",
    "cancelled",
];

#[derive(Clone)]
pub(super) struct Contract;

pub(super) fn routes() -> Router<Arc<Web>> {
    Router::new()
        .route(
            "/v1/tasks",
            get(list)
                .post(submit_request)
                .layer(Extension(Submission::Task)),
        )
        .route("/v1/tasks/{id}", get(run_status))
        .route("/v1/tasks/{id}/events", get(run_events))
        .route("/v1/tasks/{id}/answer", post(answer_run))
        .route("/v1/tasks/{id}/cancel", post(cancel_run))
        .route(
            "/internal/project-executor/identity",
            get(executor_identity),
        )
        .route("/internal/project-tasks/{id}", get(project_task))
        .route(
            "/internal/project-tasks/{id}/cancel-before-start",
            post(cancel_before_start),
        )
        .layer(Extension(Contract))
}

pub(super) fn configured_project() -> Outcome<String> {
    match env::var("PIKA_PROJECT_ID") {
        Ok(project) if valid_project_id(&project) => Ok(project),
        Err(env::VarError::NotPresent) => Ok("local".to_owned()),
        _ => Err("PIKA_PROJECT_ID must be a project identifier.".into()),
    }
}

fn valid_project_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && !matches!(id, "." | "..")
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

async fn executor_identity(State(web): State<Arc<Web>>) -> Response {
    json_response(
        200,
        json!({"project":web.app.project,"instanceId":web.app.instance_id}),
    )
}

fn state(phase: &Value) -> Option<&'static str> {
    match phase.as_str()? {
        "queued" => Some("queued"),
        "delegated" | "reviewed" => Some("running"),
        "waiting" => Some("waiting"),
        "completed" => Some("succeeded"),
        "failed" | "error" => Some("failed"),
        "cancelled" => Some("cancelled"),
        _ => None,
    }
}

pub(super) fn in_project(run: &Value, project: &str) -> bool {
    run.get("project").is_none_or(|stored| stored == project)
}

pub(super) fn run_response(status: u16, mut run: Value, project: &str) -> Response {
    let Some(state) = state(&run["phase"]) else {
        return error_response(500, "Stored run has an unknown phase.");
    };
    run["project"] = json!(project);
    run["state"] = json!(state);
    run["outcome"] = run["prompt"].clone();
    json_response(status, run)
}

pub(super) fn events_response(mut result: Value) -> Response {
    let Some(current) = state(&result["phase"]) else {
        return error_response(500, "Stored run has an unknown phase.");
    };
    let Some(events) = result["events"].as_array_mut() else {
        return error_response(500, "Could not load run events.");
    };
    for event in events {
        let Some(value) = state(&event["phase"]) else {
            return error_response(500, "Stored run event has an unknown phase.");
        };
        event["state"] = json!(value);
    }
    result["state"] = json!(current);
    json_response(200, result)
}

async fn list(State(web): State<Arc<Web>>, uri: Uri) -> Response {
    let mut source = reqwest::Url::parse("http://localhost/").expect("valid filter URL");
    source.set_query(uri.query());
    let mut filters = BTreeMap::new();
    for (key, value) in source.query_pairs() {
        if !matches!(key.as_ref(), "project" | "state") || filters.insert(key, value).is_some() {
            return error_response(400, "Expected unique project or state filters.");
        }
    }
    let project_filter = filters.get("project");
    let state_filter = filters.get("state");
    if project_filter.is_some_and(|project| !valid_project_id(project)) {
        return error_response(400, "Expected a valid project ID.");
    }
    if state_filter.is_some_and(|state| !STATES.contains(&state.as_ref())) {
        return error_response(
            400,
            "Expected queued, running, waiting, succeeded, failed or cancelled.",
        );
    }
    let project = web.app.project.clone();
    if project_filter.is_some_and(|filter| filter != &project) {
        return json_response(200, json!({"project":project,"tasks":[]}));
    }
    let state_filter = state_filter.map(|state| state.as_ref().to_owned());
    web.blocking(move |web| {
        let runs = match web.app.database.runs() {
            Ok(values) => values,
            Err(error) => {
                eprintln!("list tasks: {error}");
                return error_response(500, "Could not load tasks.");
            }
        };
        let mut tasks = Vec::new();
        for run in runs.into_iter().filter(|run| in_project(run, &project)) {
            let Some(task_state) = state(&run["phase"]) else {
                return error_response(500, "Stored run has an unknown phase.");
            };
            if state_filter
                .as_deref()
                .is_none_or(|filter| filter == task_state)
            {
                tasks.push(json!({
                    "id":run["id"],"project":project,"state":task_state,"phase":run["phase"],
                    "issueId":run["issueId"],"outcome":run["prompt"],"prompt":run["prompt"],
                    "revision":run["revision"],"commitSha":run["commitSha"],
                    "submittedAtMs":run["submittedAtMs"],"finishedAtMs":run["finishedAtMs"],
                }));
            }
        }
        json_response(200, json!({"project":project,"tasks":tasks}))
    })
    .await
}

struct TaskRequest<'a> {
    request_id: &'a str,
    project: &'a str,
    outcome: &'a str,
    constraints: Vec<&'a str>,
    criteria: Vec<&'a str>,
    issue_id: Option<&'a str>,
}

fn instruction(value: &Value) -> Option<&str> {
    value.as_str().filter(|value| !value.trim().is_empty())
}

fn instructions<'a>(input: &'a Value, key: &'static str) -> Result<Vec<&'a str>, &'static str> {
    let invalid = match key {
        "constraints" => "Expected constraints to be an array of nonempty strings.",
        _ => "Expected criteria to be an array of nonempty strings.",
    };
    let Some(values) = input.get(key) else {
        return Ok(Vec::new());
    };
    values
        .as_array()
        .ok_or(invalid)?
        .iter()
        .map(|value| instruction(value).ok_or(invalid))
        .collect()
}

impl<'a> TaskRequest<'a> {
    fn parse(input: &'a Value) -> Result<Self, &'static str> {
        let object = input.as_object().ok_or("Expected a task object.")?;
        if object.keys().any(|key| !FIELDS.contains(&key.as_str())) {
            return Err("Unknown task field.");
        }
        let request_id = input["requestId"]
            .as_str()
            .filter(|id| valid_id(id) && id.len() <= 64)
            .ok_or("Expected a request ID of at most 64 ASCII letters, digits or hyphens.")?;
        let project = input["project"]
            .as_str()
            .filter(|id| valid_project_id(id))
            .ok_or("Expected a project ID.")?;
        let outcome =
            instruction(&input["outcome"]).ok_or("Expected a nonempty Markdown outcome.")?;
        let constraints = instructions(input, "constraints")?;
        let criteria = instructions(input, "criteria")?;
        let description_bytes = outcome.len()
            + constraints
                .iter()
                .chain(&criteria)
                .map(|line| line.len())
                .sum::<usize>();
        if description_bytes > MAX_INSTRUCTIONS {
            return Err("Task outcome, constraints and criteria must fit within 16 KiB total.");
        }
        let issue_id = input
            .get("issueId")
            .map(|value| {
                value
                    .as_str()
                    .filter(|id| valid_id(id))
                    .ok_or("Expected a valid issue ID.")
            })
            .transpose()?;
        Ok(Self {
            request_id,
            project,
            outcome,
            constraints,
            criteria,
            issue_id,
        })
    }

    fn document(&self) -> Value {
        let mut request = json!({
            "requestId":self.request_id,"project":self.project,"outcome":self.outcome,
            "constraints":self.constraints,"criteria":self.criteria,
        });
        if let Some(issue_id) = self.issue_id {
            request["issueId"] = json!(issue_id);
        }
        request
    }

    fn requirements(&self, app: &App) -> Result<Value, ResponseError> {
        let mut requirements = json!({
            "version":1,"goal":self.outcome,"criteria":self.criteria,"constraints":self.constraints,
        });
        if let Some(issue_id) = self.issue_id {
            match app.issue_requirements(issue_id) {
                Ok(Some(issue)) => {
                    requirements["version"] = issue["version"].clone();
                    requirements["issueRequirements"] = issue;
                }
                Ok(None) => return Err((404, "Issue not found.")),
                Err(error) => {
                    eprintln!("load task issue: {error}");
                    return Err((500, "Could not load issue."));
                }
            }
        }
        Ok(requirements)
    }
}

fn replay(app: &App, id: &str, request: &Value) -> Result<Option<Value>, ResponseError> {
    match app.database.run(id) {
        Ok(Some(run)) if run["taskRequest"] == *request => Ok(Some(run)),
        Ok(Some(_)) => Err((409, "Request ID already belongs to a different task.")),
        Ok(None) => Ok(None),
        Err(error) => {
            eprintln!("load task for replay: {error}");
            Err((500, "Could not load task."))
        }
    }
}

fn hex_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn central_request_id(id: &str) -> Option<&str> {
    let request_id = id.strip_prefix("task-")?;
    hex_id(request_id.strip_prefix("central-")?).then_some(request_id)
}

fn project_task_response(app: &App, mut run: Value) -> Response {
    let Some(state) = state(&run["phase"]) else {
        return error_response(500, "Stored run has an unknown phase.");
    };
    let cleanup_pending = if state == "cancelled" {
        let Ok(active) = app.active_run.lock() else {
            return error_response(500, "Could not confirm task cleanup.");
        };
        active
            .as_ref()
            .is_some_and(|(id, _)| run["id"].as_str() == Some(id.as_str()))
    } else {
        false
    };
    let Some(fields) = run.as_object_mut() else {
        return error_response(500, "Stored run is invalid.");
    };
    fields.retain(|key, _| {
        matches!(
            key.as_str(),
            "id" | "project"
                | "taskRequest"
                | "phase"
                | "question"
                | "answers"
                | "commitSha"
                | "revision"
                | "resultTree"
                | "patchSha256"
                | "resultDiff"
                | "implementationReviews"
                | "implementationVerification"
                | "error"
                | "startedAtMs"
                | "finishedAtMs"
        )
    });
    run["state"] = json!(state);
    run["cleanupPending"] = json!(cleanup_pending);
    json_response(200, run)
}

async fn project_task(State(web): State<Arc<Web>>, Path(id): Path<String>) -> Response {
    let Some(request_id) = central_request_id(&id).map(str::to_owned) else {
        return error_response(400, "Expected a Central task ID.");
    };
    web.blocking(move |web| match web.app.database.run(&id) {
        Ok(Some(run))
            if run["project"] == web.app.project
                && run["kind"] == "implementation"
                && run["taskRequest"]["requestId"] == request_id =>
        {
            project_task_response(&web.app, run)
        }
        Ok(_) => error_response(404, "Task not found."),
        Err(error) => {
            eprintln!("load Central task: {error}");
            error_response(500, "Could not load task.")
        }
    })
    .await
}

async fn cancel_before_start(
    State(web): State<Arc<Web>>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    let Some(request_id) = central_request_id(&id).map(str::to_owned) else {
        return error_response(400, "Expected a Central task ID.");
    };
    let body = match json_request_body(request).await {
        Ok(body) => body,
        Err((status, error)) => return error_response(status, error),
    };
    web.blocking(move |web| {
        let result = record_cancellation(&web.app, &id, &request_id, &body);
        match result {
            Ok(run) => project_task_response(&web.app, run),
            Err((status, error)) => error_response(status, error),
        }
    })
    .await
}

fn record_cancellation(
    app: &App,
    id: &str,
    central_request_id: &str,
    body: &[u8],
) -> Result<Value, ResponseError> {
    let input = serde_json::from_slice::<Value>(body)
        .map_err(|_| (400, "Expected a JSON task request."))?;
    let request = TaskRequest::parse(&input).map_err(|error| (400, error))?;
    if request.request_id != central_request_id || request.issue_id.is_some() {
        return Err((
            400,
            "Expected the matching Central request without an issue ID.",
        ));
    }
    if request.project != app.project {
        return Err((404, "Project not found."));
    }
    let now = unix_ms().map_err(|_| (500, "Could not record task cancellation."))?;
    let run = json!({
        "id":id,"kind":"implementation","project":request.project,"prompt":request.outcome,
        "phase":"cancelled","submittedAtMs":now,"finishedAtMs":now,"taskRequest":request.document()
    });
    match app.database.insert_run(id, &run) {
        Ok(true) => Ok(run),
        Ok(false) => {
            replay(app, id, &run["taskRequest"])?.ok_or((500, "Could not find the persisted task."))
        }
        Err(error) => {
            eprintln!("save task cancellation: {error}");
            Err((500, "Could not record task cancellation."))
        }
    }
}

pub(super) fn submit(web: &Web, body: &[u8]) -> Response {
    let app = &web.app;
    let input = match serde_json::from_slice::<Value>(body) {
        Ok(input) => input,
        Err(_) => return error_response(400, "Expected a JSON task request."),
    };
    let request = match TaskRequest::parse(&input) {
        Ok(request) => request,
        Err(message) => return error_response(400, message),
    };
    if request.project != app.project {
        return error_response(404, "Project not found.");
    }
    let id = format!("task-{}", request.request_id);
    let document = request.document();
    match replay(app, &id, &document) {
        Ok(None) => {}
        Ok(Some(run)) => return run_response(200, run, &app.project),
        Err((status, error)) => return error_response(status, error),
    }
    let requirements = match request.requirements(app) {
        Ok(requirements) => requirements,
        Err((status, error)) => return error_response(status, error),
    };
    let mut run = match app.implementation_run(&id, request.issue_id, request.outcome, requirements)
    {
        Ok(run) => run,
        Err(error) => return error_response(400, &error.to_string()),
    };
    run["project"] = json!(request.project);
    run["taskRequest"] = document;
    match app.database.insert_run(&id, &run) {
        Ok(true) => {
            let _ = web.wake.send(());
            run_response(202, run, &app.project)
        }
        Ok(false) => match replay(app, &id, &run["taskRequest"]) {
            Ok(Some(run)) => run_response(200, run, &app.project),
            Err((status, error)) => error_response(status, error),
            Ok(None) => error_response(500, "Could not find the persisted task."),
        },
        Err(error) => {
            eprintln!("save task: {error}");
            error_response(500, "Could not save task.")
        }
    }
}
