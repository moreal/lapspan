use super::{
    Outcome, Runtime, advance, checked_json, command, initialize, literal, load, save, sql, string,
    submit, valid_id,
};
use crate::unix_ms;
use axum::body::{Bytes, to_bytes};
use axum::extract::{Request, State};
use axum::http::{HeaderValue, Method, StatusCode, Uri, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Router};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, mpsc};
use std::time::Duration;
use tokio::sync::Mutex;

const MAX_REQUEST: usize = 1024 * 1024;

struct App {
    state: PathBuf,
    database: PathBuf,
    assets: PathBuf,
    profiles: Value,
    host: String,
}

impl App {
    fn runtime(&self, id: &str, digest: &str) -> Outcome<Runtime> {
        let patch = self.state.join(format!("{id}.patch"));
        let patch = patch.to_str().ok_or("non-UTF-8 state path")?;
        let launcher = |profile: &str| -> Outcome<Vec<String>> {
            let entries = &self.profiles["profiles"][profile];
            let mut args: Vec<String> = serde_json::from_value(entries.clone())?;
            let separator = args
                .iter()
                .position(|value| value == "--")
                .ok_or("missing launcher separator")?;
            args.splice(
                separator..separator,
                ["--artifact".into(), patch.into(), digest.into()],
            );
            args.extend(["--artifact".into(), "@PIKA_SANDBOX_INPUT@".into()]);
            Ok(args)
        };
        Ok(Runtime {
            orchestrator: launcher("orchestrator")?,
            workers: json!({"correctness": launcher("correctness")?, "tests": launcher("tests")?}),
            hatchet: serde_json::from_value(self.profiles["hatchet"].clone())?,
        })
    }

    fn drain(&self) -> Outcome<()> {
        let pending = sql(
            &self.database,
            "SELECT id FROM runs WHERE json_extract(document,'$.phase') IN ('queued','delegated','reviewed') ORDER BY rowid;",
        )?;
        for id in pending.lines() {
            let mut current = load(&self.database, id)?;
            let result = if current["kind"] == "implementation" {
                super::implementation::execute(&self.database, &self.state, id).map(|_| ())
            } else {
                self.runtime(id, &string(&current, "patchSha256")?)
                    .and_then(|runtime| {
                        loop {
                            current = advance(&self.database, id, &runtime)?;
                            if current["phase"] == "completed" {
                                return Ok(());
                            }
                        }
                    })
            };
            if let Err(error) = result {
                current = load(&self.database, id)?;
                eprintln!("run {id}: {error}");
                let phase = string(&current, "phase")?;
                if current["kind"] == "implementation" && phase == "reviewed" {
                    // Leave the run replayable when saving the application result fails.
                    return Err(error);
                }
                if phase == "completed" || phase == "failed" {
                    continue;
                }
                current["phase"] = json!("failed");
                current["finishedAtMs"] = json!(unix_ms()?);
                let message = if current["kind"] == "implementation" {
                    if current["implementationReviews"]
                        .as_array()
                        .is_some_and(|reviews| {
                            reviews.iter().any(|review| review["approved"] == false)
                        })
                    {
                        "Independent review requested changes. The patch was not applied."
                            .to_owned()
                    } else {
                        format!("Implementation stopped during {phase}. See service output.")
                    }
                } else {
                    format!("Review failed during {phase}. See service output.")
                };
                current["error"] = json!(message);
                save(&self.database, id, &phase, &current)?;
            }
        }
        Ok(())
    }

    fn saved_issue(&self, id: &str) -> Outcome<Option<Value>> {
        let row = sql(
            &self.database,
            &format!("SELECT document FROM issues WHERE id={};", literal(id)),
        )?;
        if row.trim().is_empty() {
            return Ok(None);
        }
        Ok(Some(serde_json::from_str(&row)?))
    }

    fn generate_issue_draft(&self, title: &Value, active: &Value, context: &str) -> Outcome<Value> {
        if context.len() > 8_192 {
            return Err("context exceeds 8 KiB".into());
        }
        let prompt = json!({"title":title,"goal":active["goal"],"criteria":active["criteria"],"context":context});
        let launcher: Vec<String> =
            serde_json::from_value(self.profiles["profiles"]["orchestrator"].clone())?;
        let turn = checked_json(
            &launcher,
            &json!({
                "version":1,"command":"review","role":"orchestrator","phase":"refine","prompt":prompt.to_string()
            }),
        )?;
        Ok(
            json!({"proposal":refinement_fields(&turn["proposal"])?,"context":context,"sessionId":turn["sessionId"],"execution":turn}),
        )
    }

    fn preview_issue(&self, body: &[u8]) -> Outcome<Value> {
        let input: Value = serde_json::from_slice(body)?;
        let issue = issue_input(&input)?;
        let context = input["context"].as_str().unwrap_or("").trim();
        let draft = self.generate_issue_draft(&issue["title"], &issue, context)?;
        let id = sql(&self.database, "SELECT lower(hex(randomblob(16)));")?;
        let id = id.trim();
        let preview = json!({"issue":issue,"draft":draft});
        let now = unix_ms()?;
        let cutoff = now.saturating_sub(24 * 60 * 60 * 1_000);
        sql(
            &self.database,
            &format!(
                "DELETE FROM issue_previews WHERE created_at_ms<{cutoff}; INSERT INTO issue_previews VALUES ({},{},{now});",
                literal(id),
                literal(&preview.to_string())
            ),
        )?;
        Ok(
            json!({"id":id,"title":issue["title"],"proposal":draft["proposal"],"sessionId":draft["sessionId"]}),
        )
    }

    fn refine_issue(&self, body: &[u8], adopt: bool) -> Outcome<Value> {
        let input: Value = serde_json::from_slice(body)?;
        let id = string(&input, "issueId")?;
        if !valid_id(&id) {
            return Err("invalid issue ID".into());
        }
        let saved = self.saved_issue(&id)?;
        let mut issue = match &saved {
            Some(issue) => issue.clone(),
            None if !adopt => {
                let first = load(&self.database, &id)?;
                if first["issueId"].as_str().unwrap_or(&id) != id {
                    return Err("expected an issue ID".into());
                }
                json!({"id":id,"title":first["prompt"],"goal":first["prompt"],"criteria":"",
                    "phase":"open","runCount":0,"latestRunId":null})
            }
            None => return Err("unknown draft".into()),
        };
        let current = issue["acceptedRequirements"]["version"]
            .as_u64()
            .unwrap_or(1);
        let mut drafts = issue["refinements"].as_array().cloned().unwrap_or_default();
        if adopt {
            let draft_id = input["draftId"].as_u64().ok_or("missing draft ID")?;
            let draft = drafts
                .iter()
                .find(|draft| draft["id"] == draft_id)
                .ok_or("unknown draft")?;
            if draft["baseVersion"] != current {
                return Err(
                    "The requirements changed. Generate a new draft before adopting it.".into(),
                );
            }
            let mut accepted = refinement_fields(&input)?;
            accepted["version"] = json!(current + 1);
            accepted["draftId"] = json!(draft_id);
            let mut versions = issue["requirementVersions"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            versions.push(accepted.clone());
            issue["requirementVersions"] = json!(versions);
            issue["acceptedRequirements"] = accepted;
        } else {
            let context = input["context"].as_str().unwrap_or("").trim();
            let active = issue.get("acceptedRequirements").unwrap_or(&issue);
            let mut draft = self.generate_issue_draft(&issue["title"], active, context)?;
            draft["id"] = json!(drafts.len() + 1);
            draft["baseVersion"] = json!(current);
            drafts.push(draft);
            issue["refinements"] = json!(drafts);
        }
        let rows = match saved {
            Some(saved) => sql(
                &self.database,
                &format!(
                    "UPDATE issues SET document={} WHERE id={} AND document={}; SELECT changes();",
                    literal(&issue.to_string()),
                    literal(&id),
                    literal(&saved.to_string())
                ),
            )?,
            None => sql(
                &self.database,
                &format!(
                    "INSERT INTO issues VALUES ({}, {}) ON CONFLICT(id) DO NOTHING; SELECT changes();",
                    literal(&id),
                    literal(&issue.to_string())
                ),
            )?,
        };
        if rows.trim() != "1" {
            return Err("Issue changed while saving. Refresh and try again.".into());
        }
        Ok(issue)
    }

    fn create_issue(&self, body: &[u8]) -> Outcome<Value> {
        let input: Value = serde_json::from_slice(body)?;
        let original = issue_input(&input)?;
        let id = sql(&self.database, "SELECT lower(hex(randomblob(16)));")?;
        let id = id.trim();
        let mut issue = original.clone();
        issue["id"] = json!(id);
        issue["phase"] = json!("open");
        issue["runCount"] = json!(0);
        issue["latestRunId"] = Value::Null;
        if let Some(preview) = input.get("previewId") {
            let preview = preview
                .as_str()
                .filter(|id| valid_id(id))
                .ok_or("invalid preview ID")?;
            let cutoff = unix_ms()?.saturating_sub(24 * 60 * 60 * 1_000);
            let row = sql(
                &self.database,
                &format!(
                    "SELECT document FROM issue_previews WHERE id={} AND created_at_ms>={cutoff};",
                    literal(preview)
                ),
            )?;
            if row.trim().is_empty() {
                return Err("Draft expired or was already used. Generate a new draft.".into());
            }
            let record: Value = serde_json::from_str(&row)?;
            if record["issue"] != original {
                return Err("The original issue changed. Generate a new draft.".into());
            }
            let mut draft = record["draft"].clone();
            draft["id"] = json!(1);
            draft["baseVersion"] = json!(1);
            let mut accepted = refinement_fields(&input["requirements"])?;
            accepted["version"] = json!(2);
            accepted["draftId"] = json!(1);
            issue["refinements"] = json!([draft]);
            issue["requirementVersions"] = json!([accepted]);
            issue["acceptedRequirements"] = accepted;
            let changes = sql(
                &self.database,
                &format!(
                    "BEGIN IMMEDIATE; INSERT INTO issues SELECT {},{} FROM issue_previews WHERE id={}; SELECT changes(); DELETE FROM issue_previews WHERE id={}; COMMIT;",
                    literal(id),
                    literal(&issue.to_string()),
                    literal(preview),
                    literal(preview)
                ),
            )?;
            if changes.trim() != "1" {
                return Err("Draft was already used. Generate a new draft.".into());
            }
        } else {
            sql(
                &self.database,
                &format!(
                    "INSERT INTO issues VALUES ({},{});",
                    literal(id),
                    literal(&issue.to_string())
                ),
            )?;
        }
        Ok(issue)
    }

    fn create_implementation(&self, body: &[u8]) -> Outcome<Value> {
        let input: Value = serde_json::from_slice(body)?;
        let issue_id = string(&input, "issueId")?;
        let prompt = string(&input, "prompt")?;
        if !valid_id(&issue_id) || prompt.len() > 16_384 {
            return Err("Expected an issue ID and instructions up to 16 KiB.".into());
        }
        let issue = self.saved_issue(&issue_id)?.ok_or("Issue not found.")?;
        let (revision, project_key, target_ref) = super::implementation::baseline()?;
        let id = sql(&self.database, "SELECT lower(hex(randomblob(16)));")?;
        let id = id.trim();
        let requirements = issue.get("acceptedRequirements").cloned().unwrap_or_else(
            || json!({"version":1,"goal":issue["goal"],"criteria":issue["criteria"]}),
        );
        let run = json!({"id":id,"kind":"implementation","issueId":issue_id,"revision":revision,"projectKey":project_key,"targetRef":target_ref,
            "patchSha256":"","prompt":prompt,"phase":"queued","requirements":requirements,"submittedAtMs":unix_ms()?});
        sql(
            &self.database,
            &format!(
                "INSERT INTO runs VALUES ({}, {});",
                literal(id),
                literal(&run.to_string())
            ),
        )?;
        Ok(run)
    }

    fn create(&self, body: &[u8]) -> Outcome<Value> {
        let input: Value = serde_json::from_slice(body)?;
        let prompt = string(&input, "prompt")?;
        let (revision, patch) = if input.get("patch").is_some() {
            let revision = input
                .get("revision")
                .map(|value| value.as_str().ok_or("invalid revision"))
                .transpose()?
                .unwrap_or("")
                .trim()
                .to_owned();
            (revision, string(&input, "patch")?)
        } else {
            super::project::snapshot()?
        };
        if !patch.starts_with("diff --git ") || prompt.len() > 16_384 || revision.len() > 200 {
            return Err(
                "expected a Git unified patch, prompt up to 16 KiB, and revision up to 200 bytes"
                    .into(),
            );
        }
        let mut hashing = Command::new("/usr/bin/shasum");
        hashing.args(["-a", "256"]);
        let digest = command(hashing, patch.as_bytes())?;
        let digest = digest
            .split_whitespace()
            .next()
            .ok_or("missing patch digest")?;
        let id = sql(&self.database, "SELECT lower(hex(randomblob(16)));")?;
        let id = id.trim();
        let issue_id = match input.get("issueId") {
            None => id,
            Some(issue) => issue
                .as_str()
                .filter(|value| valid_id(value))
                .ok_or("invalid issue ID")?,
        };
        let saved_issue = self.saved_issue(issue_id)?;
        if issue_id != id && saved_issue.is_none() {
            let issue = load(&self.database, issue_id)?;
            if issue["issueId"].as_str().unwrap_or(issue_id) != issue_id {
                return Err("expected the issue ID, not a follow-up run ID".into());
            }
        }
        let requirements = saved_issue.as_ref().map(|issue| {
            issue
                .get("acceptedRequirements")
                .cloned()
                .unwrap_or_else(|| {
                    json!({
                        "version":1,"goal":issue["goal"],"criteria":issue["criteria"]
                    })
                })
        });
        let artifact = self.state.join(format!("{id}.patch"));
        fs::write(&artifact, patch.as_bytes())?;
        match submit(
            &self.database,
            id,
            issue_id,
            &revision,
            digest,
            &prompt,
            requirements.as_ref(),
        ) {
            Ok(run) => Ok(run),
            Err(error) => {
                let _ = fs::remove_file(artifact);
                Err(error)
            }
        }
    }

    fn inventory(&self) -> Outcome<Value> {
        let records = sql(
            &self.database,
            "SELECT document FROM runs ORDER BY rowid DESC;",
        )?;
        let mut runs = Vec::new();
        let mut issues = BTreeMap::new();
        let mut issue_order = Vec::new();
        let saved_issues = sql(
            &self.database,
            "SELECT document FROM issues ORDER BY rowid DESC;",
        )?;
        for record in saved_issues.lines() {
            let issue: Value = serde_json::from_str(record)?;
            let id = string(&issue, "id")?;
            issue_order.push(id.clone());
            issues.insert(id, issue);
        }
        let mut tool_calls = Vec::new();
        let mut sessions = Vec::new();
        for issue in issues.values() {
            for draft in issue["refinements"].as_array().into_iter().flatten() {
                record_refinement(draft, issue["id"].as_str(), &mut sessions, &mut tool_calls);
            }
        }
        let previews = sql(
            &self.database,
            &format!(
                "SELECT document FROM issue_previews WHERE created_at_ms>={} ORDER BY rowid DESC;",
                unix_ms()?.saturating_sub(24 * 60 * 60 * 1_000)
            ),
        )?;
        for row in previews.lines() {
            let preview: Value = serde_json::from_str(row)?;
            record_refinement(&preview["draft"], None, &mut sessions, &mut tool_calls);
        }
        let mut devices = BTreeMap::new();
        let mut workers = BTreeMap::new();
        for record in records.lines() {
            let run: Value = serde_json::from_str(record)?;
            let id = string(&run, "id")?;
            let issue_id = run["issueId"].as_str().unwrap_or(&id);
            let issue = issues.entry(issue_id.to_owned()).or_insert_with(|| {
                issue_order.push(issue_id.to_owned());
                json!({
                    "id":issue_id, "title":run["prompt"], "latestRunId":id,
                    "phase":run["phase"], "runCount":0
                })
            });
            let count = issue["runCount"].as_u64().unwrap_or(0);
            if count == 0 {
                issue["latestRunId"] = json!(id);
                issue["phase"] = run["phase"].clone();
                issue["latestRunKind"] = run["kind"].clone();
                issue["latestRunCommitSha"] = run["commitSha"].clone();
            }
            issue["runCount"] = json!(count + 1);
            if issue_id == id {
                issue["title"] = run["prompt"].clone();
            }
            runs.push(json!({
                "id":id, "issueId":issue_id, "phase":run["phase"], "prompt":run["prompt"],
                "revision":run["revision"], "kind":run["kind"], "commitSha":run["commitSha"]
            }));
            for execution in run["implementationSessions"]
                .as_array()
                .into_iter()
                .flatten()
            {
                if let Some(mut session) = session_summary(
                    execution,
                    &id,
                    execution["profile"].as_str().unwrap_or("implementation"),
                    "Implementation run",
                    None,
                ) {
                    session["issueId"] = json!(issue_id);
                    sessions.push(session);
                }
            }
            for (key, stage) in [("plan", "Planning"), ("finalTurn", "Synthesis")] {
                if let Some(mut session) =
                    session_summary(&run[key], &id, "orchestrator", stage, None)
                {
                    session["issueId"] = json!(issue_id);
                    record_tools(&run[key], &session, &mut tool_calls);
                    sessions.push(session);
                }
            }
            for result in run["results"].as_array().into_iter().flatten() {
                let device = string(result, "deviceId")?;
                let worker = string(result, "workerId")?;
                if let Some(profile) = result["result"]["report"]["profile"].as_str()
                    && let Some(mut session) = session_summary(
                        &result["result"],
                        &id,
                        profile,
                        "Review",
                        Some((&device, &worker)),
                    )
                {
                    session["issueId"] = json!(issue_id);
                    record_tools(&result["result"], &session, &mut tool_calls);
                    sessions.push(session);
                }
                devices.entry(device.clone()).or_insert_with(|| {
                    json!({
                        "id": device, "latestRunId": id
                    })
                });
                workers.entry((device.clone(), worker.clone())).or_insert_with(|| json!({
                    "id": worker, "deviceId":device, "latestRunId":id,
                    "profile":result["result"]["report"]["profile"], "attemptId":result["attemptId"]
                }));
            }
        }
        Ok(json!({
            "runs":runs, "issues":issue_order.iter().filter_map(|id| issues.get(id)).collect::<Vec<_>>(),
            "devices":devices.into_values().collect::<Vec<_>>(),
            "workers":workers.into_values().collect::<Vec<_>>(),
            "profiles":self.profiles["profileDetails"].as_array().cloned().unwrap_or_default(),
            "sessions":sessions, "toolCalls":tool_calls
        }))
    }

    fn asset(&self, name: &str) -> Response {
        match fs::read(self.assets.join(name)) {
            Ok(bytes) => {
                let mime = match name.rsplit('.').next() {
                    Some("html") => "text/html; charset=utf-8",
                    Some("js") => "text/javascript; charset=utf-8",
                    Some("css") => "text/css; charset=utf-8",
                    Some("svg") => "image/svg+xml",
                    Some("woff2") => "font/woff2",
                    _ => "application/octet-stream",
                };
                (StatusCode::OK, [(header::CONTENT_TYPE, mime)], bytes).into_response()
            }
            Err(_) => error_response(404, "Asset not found."),
        }
    }
}

fn extract_issue_title(request: &str) -> String {
    let line = request.lines().next().unwrap_or_default();
    let end = line.char_indices().find_map(|(index, character)| {
        let ends_sentence = matches!(character, '。' | '！' | '？')
            || (matches!(character, '.' | '!' | '?')
                && line[index + character.len_utf8()..].starts_with(char::is_whitespace));
        (index > 0 && ends_sentence).then_some(index)
    });
    let summary = line[..end.unwrap_or(line.len())]
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if summary.chars().count() <= 64 {
        return summary;
    }
    let prefix: String = summary.chars().take(64).collect();
    let boundary = prefix
        .rfind(' ')
        .filter(|index| prefix[..*index].chars().count() >= 32);
    format!("{}…", &prefix[..boundary.unwrap_or(prefix.len())])
}

fn issue_input(input: &Value) -> Outcome<Value> {
    if let Some(request) = input.get("request") {
        let request = request.as_str().ok_or("invalid issue request")?.trim();
        if request.is_empty() || request.len() > 8_192 {
            return Err("Describe the work in 8 KiB or less.".into());
        }
        return Ok(json!({"title":extract_issue_title(request),"goal":request,"criteria":""}));
    }

    let title = string(input, "title")?;
    let goal = string(input, "goal")?;
    let criteria = input
        .get("criteria")
        .map(|value| value.as_str().ok_or("invalid criteria"))
        .transpose()?
        .unwrap_or("")
        .trim();
    if title.len() > 200 || goal.len() > 8_192 || criteria.len() > 8_192 {
        return Err("issue title, goal, or criteria exceed the allowed length".into());
    }
    Ok(json!({"title":title.trim(),"goal":goal.trim(),"criteria":criteria}))
}

fn refinement_fields(input: &Value) -> Outcome<Value> {
    let mut result = json!({});
    for field in ["goal", "scope", "criteria", "questions"] {
        let value = input[field]
            .as_str()
            .ok_or_else(|| format!("missing {field}"))?
            .trim();
        if value.len() > 8_192 || (field != "questions" && value.is_empty()) {
            return Err(format!("invalid {field}").into());
        }
        result[field] = json!(value);
    }
    Ok(result)
}

fn record_tools(runtime: &Value, session: &Value, calls: &mut Vec<Value>) {
    for event in runtime["toolEvents"].as_array().into_iter().flatten() {
        let (Some(session_id), Some(tool_id)) = (session["id"].as_str(), event["id"].as_str())
        else {
            continue;
        };
        calls.push(json!({
            "id":format!("{session_id}:{tool_id}"), "toolId":tool_id, "sessionId":session_id,
            "runId":session["runId"], "issueId":session["issueId"], "profile":session["profile"],
            "name":event["name"], "ok":event["ok"], "durationMs":event["span"]["durationMs"]
        }));
    }
}

fn record_refinement(
    draft: &Value,
    issue: Option<&str>,
    sessions: &mut Vec<Value>,
    calls: &mut Vec<Value>,
) {
    let Some(id) = draft["sessionId"].as_str() else {
        return;
    };
    let runtime = &draft["execution"];
    let session = json!({
        "id":id, "runId":null, "issueId":issue, "profile":"orchestrator",
        "stage":"Refinement", "deviceId":null, "workerId":null,
        "messageCount":runtime["messages"].as_array().map(Vec::len), "execution":runtime
    });
    record_tools(runtime, &session, calls);
    sessions.push(session);
}

fn session_summary(
    runtime: &Value,
    run_id: &str,
    profile: &str,
    stage: &str,
    worker: Option<(&str, &str)>,
) -> Option<Value> {
    Some(json!({
        "id":runtime["sessionId"].as_str()?, "runId":run_id, "profile":profile,
        "stage":stage, "deviceId":worker.map(|(device, _)| device), "workerId":worker.map(|(_, worker)| worker),
        "messageCount":runtime["messages"].as_array().map(Vec::len)
    }))
}

struct Web {
    app: Arc<App>,
    wake: mpsc::Sender<()>,
    requests: Arc<Mutex<()>>,
}

impl Web {
    async fn blocking(
        self: Arc<Self>,
        handler: impl FnOnce(&Self) -> Response + Send + 'static,
    ) -> Response {
        let request = self.requests.clone().lock_owned().await;
        match tokio::task::spawn_blocking(move || {
            let _request = request;
            handler(&self)
        })
        .await
        {
            Ok(response) => response,
            Err(error) => {
                eprintln!("request: {error}");
                error_response(500, "Could not process request.")
            }
        }
    }
}

#[derive(Clone, Copy)]
enum Submission {
    Run,
    Implementation,
    Issue,
    Preview,
    Refinement,
    Requirements,
}

async fn submit_request(
    State(web): State<Arc<Web>>,
    Extension(submission): Extension<Submission>,
    request: Request,
) -> Response {
    let content_type = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next());
    if content_type != Some("application/json") {
        return error_response(415, "Expected application/json.");
    }
    let body = match to_bytes(request.into_body(), MAX_REQUEST).await {
        Ok(body) => body,
        Err(ref error)
            if std::error::Error::source(error)
                .is_some_and(|source| source.is::<http_body_util::LengthLimitError>()) =>
        {
            return error_response(413, "Request exceeds 1 MiB.");
        }
        Err(_) => return error_response(400, "Could not read request."),
    };
    web.blocking(move |web| submission.respond(web, body)).await
}

impl Submission {
    fn respond(self, web: &Web, body: Bytes) -> Response {
        let app = &web.app;
        let (status, result) = match self {
            Self::Run => (202, app.create(&body)),
            Self::Implementation => (202, app.create_implementation(&body)),
            Self::Issue => (201, app.create_issue(&body)),
            Self::Preview => (200, app.preview_issue(&body)),
            Self::Refinement | Self::Requirements => (
                200,
                app.refine_issue(&body, matches!(self, Self::Requirements)),
            ),
        };
        match result {
            Ok(value) => {
                if matches!(self, Self::Run | Self::Implementation) {
                    let _ = web.wake.send(());
                }
                json_response(status, value)
            }
            Err(error) => error_response(400, &error.to_string()),
        }
    }
}

async fn inventory(State(web): State<Arc<Web>>) -> Response {
    web.blocking(|web| match web.app.inventory() {
        Ok(inventory) => json_response(200, inventory),
        Err(error) => {
            eprintln!("inventory: {error}");
            error_response(500, "Could not load inventory.")
        }
    })
    .await
}

async fn run_status(State(web): State<Arc<Web>>, uri: Uri) -> Response {
    let id = uri.path()["/api/runs/".len()..].to_owned();
    web.blocking(move |web| {
        if valid_id(&id)
            && let Ok(run) = load(&web.app.database, &id)
        {
            json_response(200, run)
        } else {
            error_response(404, "Run not found.")
        }
    })
    .await
}

async fn index(State(web): State<Arc<Web>>) -> Response {
    web.blocking(|web| web.app.asset("index.html")).await
}

async fn static_asset(State(web): State<Arc<Web>>, uri: Uri) -> Response {
    let asset = &uri.path()["/assets/".len()..];
    if asset.is_empty()
        || !asset
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
    {
        return error_response(404, "Asset not found.");
    }
    let name = format!("assets/{asset}");
    web.blocking(move |web| web.app.asset(&name)).await
}

async fn route_not_found() -> Response {
    error_response(404, "Route not found.")
}

async fn request_policy(State(web): State<Arc<Web>>, request: Request, next: Next) -> Response {
    let host = request.headers().get(header::HOST);
    let origin = request.headers().get(header::ORIGIN);
    let allowed = host.is_some_and(|host| host == web.app.host.as_str())
        && origin.is_none_or(|origin| origin == format!("http://{}", web.app.host).as_str());
    let mut response = if !allowed {
        error_response(403, "Request origin is not allowed.")
    } else if request.method() == Method::HEAD {
        route_not_found().await
    } else {
        next.run(request).await
    };
    response.headers_mut().remove(header::ALLOW);
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn router(web: Arc<Web>) -> Router {
    Router::new()
        .route(
            "/api/runs",
            post(submit_request).layer(Extension(Submission::Run)),
        )
        .route(
            "/api/implementations",
            post(submit_request).layer(Extension(Submission::Implementation)),
        )
        .route(
            "/api/issues",
            post(submit_request).layer(Extension(Submission::Issue)),
        )
        .route(
            "/api/issue-previews",
            post(submit_request).layer(Extension(Submission::Preview)),
        )
        .route(
            "/api/issue-refinements",
            post(submit_request).layer(Extension(Submission::Refinement)),
        )
        .route(
            "/api/issue-requirements",
            post(submit_request).layer(Extension(Submission::Requirements)),
        )
        .route("/api/inventory", get(inventory))
        .route("/api/runs/", get(run_status))
        .route("/api/runs/{*id}", get(run_status))
        .route("/", get(index))
        .route("/issues", get(index))
        .route("/runs", get(index))
        .route("/sessions", get(index))
        .route("/agents", get(index))
        .route("/tool-calls", get(index))
        .route("/devices", get(index))
        .route("/workers", get(index))
        .route("/profiles", get(index))
        .route("/issues/{*record}", get(index))
        .route("/runs/{*record}", get(index))
        .route("/sessions/{*record}", get(index))
        .route("/devices/{*record}", get(index))
        .route("/profiles/{*record}", get(index))
        .route("/assets/", get(static_asset))
        .route("/assets/{*name}", get(static_asset))
        .fallback(route_not_found)
        .method_not_allowed_fallback(route_not_found)
        .layer(middleware::from_fn_with_state(web.clone(), request_policy))
        .with_state(web)
}

fn error_response(status: u16, message: &str) -> Response {
    json_response(status, json!({"error":message}))
}

fn json_response(status: u16, value: Value) -> Response {
    (
        StatusCode::from_u16(status).expect("valid response status"),
        [(header::CONTENT_TYPE, "application/json; charset=utf-8")],
        value.to_string(),
    )
        .into_response()
}

pub fn serve(address: &str, state: &Path, assets: &Path, profiles: &Path) -> Outcome<()> {
    let address: SocketAddr = address.parse()?;
    if !address.ip().is_loopback() || address.port() == 0 {
        return Err("serve requires a loopback address and a fixed port".into());
    }
    let assets = assets.canonicalize()?;
    if !assets.join("index.html").is_file() {
        return Err("build the web assets before starting the service".into());
    }
    let profiles: Value = serde_json::from_slice(&fs::read(profiles)?)?;
    fs::create_dir_all(state)?;
    let state = state.canonicalize()?;
    let database = state.join("jobs.sqlite");
    initialize(&database)?;
    let app = Arc::new(App {
        state,
        database,
        assets,
        profiles,
        host: address.to_string(),
    });
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_io()
        .build()?;
    let listener = std::net::TcpListener::bind(address)?;
    listener.set_nonblocking(true)?;
    let (wake, work) = mpsc::channel();
    let runner = app.clone();
    std::thread::spawn(move || {
        loop {
            if let Err(error) = runner.drain() {
                eprintln!("scheduler: {error}");
            }
            match work.recv_timeout(Duration::from_secs(2)) {
                Ok(()) | Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
    });
    let routes = router(Arc::new(Web {
        app,
        wake,
        requests: Arc::new(Mutex::new(())),
    }));
    runtime.block_on(async {
        let listener = tokio::net::TcpListener::from_std(listener)?;
        println!("http://{address}");
        axum::serve(listener, routes).await?;
        Ok(())
    })
}
