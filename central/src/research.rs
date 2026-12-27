use crate::{ApiError, Central, Reply};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::HeaderMap,
    response::IntoResponse,
    routing::get,
};
use lapspan_domain::{next_step::NextStep, research::*};
use lapspan_queue::{Job, JobState, Queue};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, PgPool, types::Json as DbJson};
use std::{
    collections::BTreeMap,
    time::{SystemTime, UNIX_EPOCH},
};

mod dispatch;
mod engine;
pub(crate) mod next_step;
mod signals;
mod spend;
#[cfg(test)]
mod tests;

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct Document {
    view: ResearchState,
    expected: BTreeMap<String, BTreeMap<String, String>>,
    jobs: Vec<Work>,
    nonces: BTreeMap<String, String>,
    policy_version: u64,
    cursor: Option<String>,
}
#[derive(Clone, Serialize, Deserialize)]
struct Work {
    id: String,
    stage: String,
    session: String,
    digest: String,
    experiment: Option<String>,
    trial: Option<String>,
    done: bool,
    result: Option<Value>,
    device: Option<String>,
    error: Option<String>,
    policy_version: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CaseInput {
    id: String,
    input: String,
    expected: String,
    source_run: Option<String>,
    snapshot: Option<String>,
}
#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Command {
    CreateSession {
        title: String,
        subject: Subject,
        text: String,
    },
    Turn {
        session_id: String,
        text: String,
        nonce: String,
        revision: u64,
    },
    Plan {
        session_id: String,
        revision: u64,
        plan: Plan,
    },
    Submit {
        session_id: String,
        revision: u64,
    },
    EvalSet {
        name: String,
        cases: Vec<CaseInput>,
    },
    Policy {
        auto_register: bool,
        cap_nano_usd: u64,
    },
    Cancel {
        experiment_id: String,
    },
    Rollback {
        experiment_id: String,
    },
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn digest(value: &impl Serialize) -> String {
    hex::encode(Sha256::digest(
        serde_json::to_vec(value).expect("serializable research record"),
    ))
}
fn turn(session: &mut ResearchSession, role: &str, text: String) {
    let id = digest(&(&session.id, session.turns.len(), role, &text));
    session.turns.push(Turn {
        id,
        role: role.into(),
        text,
        at_ms: now(),
    });
}
fn schedule(
    doc: &mut Document,
    stage: &str,
    session: &str,
    hash: &str,
    experiment: Option<&str>,
    trial: Option<&str>,
) {
    let id = format!(
        "research-{}",
        digest(&(stage, session, hash, experiment, trial, doc.policy_version))
    );
    if doc.jobs.iter().any(|job| job.id == id) {
        return;
    }
    doc.jobs.push(Work {
        id,
        stage: stage.into(),
        session: session.into(),
        digest: hash.into(),
        experiment: experiment.map(str::to_owned),
        trial: trial.map(str::to_owned),
        done: false,
        result: None,
        device: None,
        error: None,
        policy_version: doc.policy_version,
    })
}
fn live(doc: &Document, w: &Work) -> bool {
    if w.done {
        return false;
    }
    if let Some(id) = &w.experiment {
        return doc.view.experiments.iter().any(|e| {
            e.id == *id
                && e.plan_digest == w.digest
                && matches!(e.status.as_str(), "queued" | "running" | "evaluating")
        });
    }
    doc.view.sessions.iter().any(|s| {
        s.id == w.session
            && if w.stage == "propose" {
                s.status == "proposing" && digest(&s.turns) == w.digest
            } else {
                s.status == "reviewing"
                    && s.digest.as_ref() == Some(&w.digest)
                    && w.policy_version == doc.policy_version
            }
    })
}
fn review(doc: &mut Document, id: &str) -> Result<(), String> {
    let s = doc
        .view
        .sessions
        .iter_mut()
        .find(|s| s.id == id)
        .ok_or("session")?;
    let hash = s.digest.clone().ok_or("plan")?;
    if s.status == "registered" || s.status == "reviewing" {
        return Ok(());
    }
    if doc.jobs.iter().any(|j| {
        j.session == id
            && j.policy_version == doc.policy_version
            && j.digest == hash
            && j.stage == "seal"
    }) {
        s.status = "held".into();
        s.reason =
            Some("Review already finished. Save a new revision before submitting again.".into());
        return Ok(());
    }
    let plan = s.plan.as_ref().ok_or("draft")?;
    let set = doc
        .view
        .eval_sets
        .iter()
        .find(|e| e.id == plan.eval_set_id)
        .ok_or("eval set")?;
    plan.validate(set)?;
    if plan.cap_nano_usd > doc.view.cap_nano_usd {
        s.status = "held".into();
        s.reason = Some("Plan exceeds the project experiment limit".into());
        return Ok(());
    }
    let bytes = serde_json::to_vec(&(plan, set, &doc.expected.get(&set.id)))
        .map_err(|_| "invalid seal")?
        .len();
    if bytes > 950000 {
        s.status = "held".into();
        s.reason=Some("This evaluation exceeds the 950 KB worker envelope. Split the set or shrink the snapshots.".into());
        return Ok(());
    }
    s.status = "reviewing".into();
    s.reason = None;
    for stage in ["seal", "review"] {
        schedule(doc, stage, id, &hash, None, None)
    }
    Ok(())
}
fn text(t: &str, limit: usize) -> Result<(), ApiError> {
    if t.trim().is_empty() || t.len() > limit || t.contains('\0') {
        return Err(ApiError::Invalid("invalid research text"));
    }
    Ok(())
}
impl Document {
    fn start_session(
        &mut self,
        title: String,
        subject: Subject,
        message: String,
        role: &str,
    ) -> Result<(), ApiError> {
        text(&title, 160)?;
        text(&message, 8192)?;
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).map_err(|_| ApiError::Storage)?;
        let id = hex::encode(bytes);
        let mut session = ResearchSession {
            id: id.clone(),
            title,
            subject,
            turns: vec![],
            plan: None,
            revision: 0,
            digest: None,
            status: "proposing".into(),
            reason: None,
        };
        turn(&mut session, role, message);
        schedule(self, "propose", &id, &digest(&session.turns), None, None);
        self.view.sessions.push(session);
        Ok(())
    }

    fn archive_plans(&mut self) {
        let saved = self
            .view
            .revisions
            .iter()
            .map(|p| p.digest.clone())
            .collect::<std::collections::BTreeSet<_>>();
        for s in &self.view.sessions {
            if let (Some(hash), Some(plan)) = (&s.digest, &s.plan)
                && !saved.contains(hash)
            {
                self.view.revisions.push(PlanRevision {
                    session_id: s.id.clone(),
                    revision: s.revision,
                    digest: hash.clone(),
                    plan: plan.clone(),
                });
            }
        }
    }

    fn session(&mut self, id: &str, rev: u64) -> Result<&mut ResearchSession, ApiError> {
        let s = self
            .view
            .sessions
            .iter_mut()
            .find(|s| s.id == id)
            .ok_or(ApiError::NotFound)?;
        if s.revision != rev {
            return Err(ApiError::Conflict);
        }
        Ok(s)
    }
    fn apply(&mut self, command: Command) -> Result<(), ApiError> {
        match command {
            Command::CreateSession {
                title,
                subject,
                text: message,
            } => {
                self.start_session(title, subject, message, "user")?;
            }
            Command::Turn {
                session_id: id,
                text: message,
                nonce,
                revision,
            } => {
                text(&message, 8192)?;
                text(&nonce, 128)?;
                let key = digest(&(&id, nonce));
                let fingerprint = digest(&(revision, &message));
                if let Some(old) = self.nonces.get(&key) {
                    return if old == &fingerprint {
                        Ok(())
                    } else {
                        Err(ApiError::Conflict)
                    };
                }
                let s = self.session(&id, revision)?;
                if s.status == "reviewing" {
                    return Err(ApiError::Conflict);
                }
                turn(s, "user", message);
                s.status = "proposing".into();
                s.reason = None;
                let hash = digest(&s.turns);
                self.nonces.insert(key, fingerprint);
                schedule(self, "propose", &id, &hash, None, None);
            }
            Command::Plan {
                session_id: id,
                revision,
                plan,
            } => {
                let set = self
                    .view
                    .eval_sets
                    .iter()
                    .find(|e| e.id == plan.eval_set_id)
                    .ok_or(ApiError::NotFound)?;
                plan.validate(set)
                    .map_err(|_| ApiError::Invalid("invalid research plan"))?;
                let hash = digest(&(
                    id.as_str(),
                    revision.checked_add(1).ok_or(ApiError::Conflict)?,
                    &plan,
                    set.digest.as_str(),
                ));
                let s = self.session(&id, revision)?;
                if s.subject != plan.subject {
                    return Err(ApiError::Invalid("subject mismatch"));
                }
                s.plan = Some(plan);
                s.revision += 1;
                s.status = "draft".into();
                s.digest = Some(hash);
                s.reason = None;
                if self.view.auto_register {
                    review(self, &id).map_err(|_| ApiError::Conflict)?
                }
            }
            Command::Submit {
                session_id: id,
                revision,
            } => {
                self.session(&id, revision)?;
                review(self, &id).map_err(|_| ApiError::Conflict)?;
            }
            Command::Policy {
                auto_register,
                cap_nano_usd,
            } => {
                if !(1..=9_000_000_000_000).contains(&cap_nano_usd) {
                    return Err(ApiError::Invalid("invalid research budget"));
                }
                if self.view.auto_register != auto_register
                    || self.view.cap_nano_usd != cap_nano_usd
                {
                    self.policy_version += 1;
                    self.view.auto_register = auto_register;
                    self.view.cap_nano_usd = cap_nano_usd;
                    for session in &mut self.view.sessions {
                        if session.status == "reviewing" {
                            session.status = "held".into();
                            session.reason = Some("Policy changed. Resubmit for review.".into())
                        }
                    }
                }
            }
            Command::EvalSet { name, cases } => {
                let mut expected = BTreeMap::new();
                let mut inputs = vec![];
                for c in cases {
                    text(&c.expected, 8192)?;
                    expected.insert(c.id.clone(), c.expected);
                    inputs.push(EvalCase {
                        id: c.id,
                        input: c.input,
                        source_run: c.source_run,
                        snapshot: c.snapshot,
                    });
                }
                let hash = digest(&(&name, &inputs, &expected));
                let set = EvalSet {
                    id: hash.clone(),
                    digest: hash.clone(),
                    name,
                    cases: inputs,
                };
                set.validate()
                    .map_err(|_| ApiError::Invalid("invalid evaluation set"))?;
                if let std::collections::btree_map::Entry::Vacant(entry) = self.expected.entry(hash)
                {
                    entry.insert(expected);
                    self.view.eval_sets.push(set)
                }
            }
            Command::Cancel { experiment_id: id } => {
                let e = self
                    .view
                    .experiments
                    .iter_mut()
                    .find(|e| e.id == id)
                    .ok_or(ApiError::NotFound)?;
                if !matches!(
                    e.status.as_str(),
                    "queued" | "running" | "evaluating" | "cancelled"
                ) {
                    return Err(ApiError::Conflict);
                }
                e.status = "cancelled".into();
                for trial in &mut e.trials {
                    if !matches!(trial.status.as_str(), "passed" | "failed") {
                        trial.status = "cancelled".into()
                    }
                }
            }
            Command::Rollback { experiment_id: id } => {
                let e = self
                    .view
                    .experiments
                    .iter_mut()
                    .find(|e| e.id == id)
                    .ok_or(ApiError::NotFound)?;
                if e.applied_version.is_none() || e.applied_version != self.view.active_loop_version
                {
                    return Err(ApiError::Conflict);
                }
                self.view.active_loop_version = e.previous_version.clone();
                e.applied_version = None;
                e.status = "rolled_back".into()
            }
        }
        Ok(())
    }
}

pub(super) fn check_grant(profiles: &[String]) -> Result<(), ApiError> {
    let mut roles = std::collections::BTreeSet::new();
    for p in profiles {
        if let Some(stage) = p.strip_prefix("research-") {
            roles.insert(dispatch::group(stage));
        }
    }
    if roles.len() > 1 {
        return Err(ApiError::Invalid(
            "independent research roles require separate device grants",
        ));
    }
    Ok(())
}

pub(super) fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new()
        .route(
            "/v1/projects/{project}/research",
            get(read::<Q>).post(write::<Q>),
        )
        .route(
            "/v1/projects/{project}/research/sources/{source}",
            get(source::<Q>),
        )
        .layer(axum::extract::DefaultBodyLimit::max(6 * 1024 * 1024))
}
async fn source<Q: Queue + Clone>(
    State(c): State<Central<Q>>,
    headers: HeaderMap,
    Path((project, source)): Path<(String, String)>,
) -> Reply {
    c.workspace_access(&headers)?;
    Ok(Json(signals::source(c.reviews.pool(), &project, &source).await?).into_response())
}
async fn read<Q: Queue + Clone>(
    State(c): State<Central<Q>>,
    headers: HeaderMap,
    Path(project): Path<String>,
) -> Reply {
    c.workspace_access(&headers)?;
    let db = c.reviews.pool();
    crate::workspace::require_project(db, &project).await?;
    let view = sqlx::query_scalar::<_, DbJson<ResearchState>>(
        "SELECT document->'view' FROM lapspan_research WHERE project=$1",
    )
    .bind(&project)
    .fetch_optional(db)
    .await?
    .map(|v| v.0)
    .unwrap_or_default();
    respond(db, &project, view).await
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectView {
    #[serde(flatten)]
    state: ResearchState,
    next_steps: BTreeMap<String, NextStep>,
}
async fn respond(db: &PgPool, project: &str, state: ResearchState) -> Reply {
    let next_steps = next_step::items(db, Some(project))
        .await?
        .into_iter()
        .map(|item| (item.id, item.step))
        .collect();
    Ok(Json(ProjectView { state, next_steps }).into_response())
}
async fn load(db: &mut PgConnection, project: &str) -> Result<Document, ApiError> {
    crate::budget::lock_project_in(db, project).await?;
    let row = sqlx::query_scalar::<_, DbJson<Document>>(
        "SELECT document FROM lapspan_research WHERE project=$1 FOR UPDATE",
    )
    .bind(project)
    .fetch_optional(db)
    .await?;
    Ok(row.map(|v| v.0).unwrap_or_default())
}
async fn write<Q: Queue + Clone>(
    State(c): State<Central<Q>>,
    headers: HeaderMap,
    Path(project): Path<String>,
    Json(body): Json<Command>,
) -> Reply {
    c.workspace_access(&headers)?;
    crate::workspace::require_project(c.reviews.pool(), &project).await?;
    let mut tx = c.reviews.pool().begin().await?;
    let mut doc = load(&mut tx, &project).await?;
    if let Command::EvalSet { cases, .. } = &body {
        for source in cases.iter().filter_map(|x| x.source_run.as_deref()) {
            signals::check_source(&mut tx, &project, source).await?;
        }
    }
    let cursor = doc.jobs.len();
    doc.apply(body)?;
    persist(&mut tx, &project, &mut doc, cursor).await?;
    tx.commit().await?;
    respond(c.reviews.pool(), &project, doc.view).await
}
async fn persist(
    db: &mut PgConnection,
    project: &str,
    doc: &mut Document,
    cursor: usize,
) -> Result<(), ApiError> {
    sqlx::query(
        "INSERT INTO lapspan_research(project,document) VALUES ($1,'{}') ON CONFLICT DO NOTHING",
    )
    .bind(project)
    .execute(&mut *db)
    .await?;
    doc.archive_plans();
    let mut cancel = vec![];
    for (idx, w) in doc.jobs.iter().enumerate() {
        if !w.done && !live(doc, w) {
            cancel.push(idx)
        }
    }
    for idx in cancel {
        let w = &mut doc.jobs[idx];
        w.done = true;
        sqlx::query("UPDATE lapspan_research_dispatches SET cancelled=true WHERE id=$1")
            .bind(&w.id)
            .execute(&mut *db)
            .await?;
    }
    for job in &doc.jobs[cursor..] {
        if job.done {
            continue;
        }
        let payload = dispatch::build(project, doc, job)?;
        if let Some(id) = job.experiment.as_deref() {
            spend::bind_job(db, project, id, &job.id).await?
        }
        sqlx::query(
            "INSERT INTO lapspan_research_dispatches (id,project,payload) VALUES ($1,$2,$3)",
        )
        .bind(&job.id)
        .bind(project)
        .bind(DbJson(payload))
        .execute(&mut *db)
        .await?;
    }
    for e in &doc.view.experiments {
        if matches!(
            e.status.as_str(),
            "held" | "completed" | "cancelled" | "rolled_back"
        ) {
            spend::close(db, project, &e.id).await?;
        }
    }
    sqlx::query(
        "UPDATE lapspan_research SET document=$2,
         pending=EXISTS(SELECT 1 FROM lapspan_research_dispatches WHERE project=$1),
         next_signal_at=CASE WHEN $3 THEN COALESCE(next_signal_at,now()) END WHERE project=$1",
    )
    .bind(project)
    .bind(DbJson(&*doc))
    .bind(doc.view.auto_register)
    .execute(db)
    .await?;
    Ok(())
}
pub(super) async fn advance<Q: Queue + Clone>(c: &Central<Q>) -> Result<(), ApiError> {
    let pool = c.reviews.pool();
    let projects = sqlx::query_scalar::<_, String>(
        "SELECT project FROM lapspan_research WHERE pending OR next_signal_at <= now()",
    )
    .fetch_all(pool)
    .await?;
    let mut failures = false;
    for project in projects {
        if dispatch::advance_project(c, &project).await.is_err() {
            failures = true
        }
    }
    if failures {
        return Err(ApiError::Storage);
    }
    Ok(())
}
