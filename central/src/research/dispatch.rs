use super::*;

pub(super) fn group(stage: &str) -> u8 {
    match stage {
        "propose" | "trial" => 1,
        "seal" | "score" => 2,
        "review" | "decide" => 3,
        _ => 0,
    }
}
pub(super) fn active_arm(doc: &Document) -> Option<&Arm> {
    let (exp, arm) = doc.view.active_loop_version.as_ref()?.split_once('/')?;
    doc.view
        .experiments
        .iter()
        .find(|e| e.id == exp)?
        .plan
        .arms
        .iter()
        .find(|a| a.id == arm)
}
fn pinned_capability(kind: &str, key: &str) -> String {
    let hash = hex::encode(Sha256::digest(key.as_bytes()));
    format!("research.{kind}.{}", &hash[..48])
}

pub(super) fn build(project: &str, doc: &Document, w: &Work) -> Result<Job, ApiError> {
    let s = doc
        .view
        .sessions
        .iter()
        .find(|s| s.id == w.session)
        .ok_or(ApiError::Storage)?;
    let mut req = json!({"kind":"research","project":project,"jobId":w.id,"stage":w.stage,"subject":s.subject,"planDigest":w.digest});
    let mut capabilities = vec![format!("research.{}", w.stage)];
    for name in [
        "sandbox.bubblewrap",
        "model.broker",
        "limit.cpu",
        "limit.memory",
        "limit.processes",
    ] {
        capabilities.push(name.to_string())
    }
    let mut selected = None;
    if w.stage == "propose" {
        req["turns"] = json!(&s.turns[s.turns.len().saturating_sub(32)..]);
        req["evalSets"] = Value::Array(
            doc.view
                .eval_sets
                .iter()
                .rev()
                .take(64)
                .map(|set| json!({"id":set.id,"name":set.name}))
                .collect(),
        );
        if let Some(p) = &s.plan {
            req["plan"] = json!(p)
        } else if let Some(prior) =
            doc.view.experiments.iter().rev().find(|e| {
                e.plan.subject == s.subject && e.status == "completed" && e.finding.is_some()
            })
        {
            req["referencePlan"] = json!(prior.plan);
        }
        if let Some(arm) = active_arm(doc) {
            req["loopArm"] = json!(arm);
            selected = Some(&arm.model)
        }
    } else {
        let exp = w
            .experiment
            .as_ref()
            .and_then(|e| doc.view.experiments.iter().find(|item| item.id == *e));
        let plan = if let Some(e) = exp {
            &e.plan
        } else {
            s.plan.as_ref().ok_or(ApiError::Storage)?
        };
        let set = doc
            .view
            .eval_sets
            .iter()
            .find(|v| v.id == plan.eval_set_id)
            .ok_or(ApiError::Storage)?;
        let answers = doc.expected.get(&set.id).ok_or(ApiError::Storage)?;
        match w.stage.as_str() {
            "review" => {
                req["plan"] = json!(plan);
                req["evalSetDigest"] = json!(set.digest);
            }
            "seal" => {
                req["plan"] = json!(plan);
                req["cases"] = Value::Array(
                    set.cases
                        .iter()
                        .map(|case| {
                            let mut v = json!(case);
                            v["expected"] = json!(answers.get(&case.id));
                            v
                        })
                        .collect(),
                );
            }
            "trial" | "score" => {
                let e = exp.ok_or(ApiError::Storage)?;
                let trial = e
                    .trials
                    .iter()
                    .find(|t| Some(&t.id) == w.trial.as_ref())
                    .ok_or(ApiError::Storage)?;
                let case = set
                    .cases
                    .iter()
                    .find(|c| c.id == trial.case_id)
                    .ok_or(ApiError::Storage)?;
                req["task"] = json!(case);
                let arm = plan
                    .arms
                    .iter()
                    .find(|a| a.id == trial.arm_id)
                    .ok_or(ApiError::Storage)?;
                let task = req["task"].as_object_mut().ok_or(ApiError::Storage)?;
                task.remove("snapshot");
                if let Some(snapshot) = arm.effective_snapshot(case) {
                    task.insert("snapshot".into(), json!(snapshot));
                }
                if w.stage == "trial" {
                    req["arm"] = json!(arm);
                    req["trialId"] = json!(trial.id);
                    req["sandboxResources"] = json!({"cpuPercent":100,"memoryBytes":arm.memory_mib*1024*1024,"maxProcesses":128});
                    req["sandboxTimeoutMs"] = json!(arm.timeout_ms);
                    if let Some(repository) = &arm.repository_digest {
                        let key = format!("{project}\n{}\n{repository}", arm.revision);
                        capabilities.push(pinned_capability("repo", &key));
                    }
                    if let Some(document) = &arm.document_digest {
                        capabilities
                            .push(pinned_capability("doc", &format!("{project}\n{document}")));
                    }
                    selected = Some(&arm.model);
                    capabilities.extend([
                        "sandbox.attempt-resources".into(),
                        "sandbox.attempt-timeout".into(),
                    ]);
                } else {
                    req["expected"] = json!(answers.get(&case.id));
                    req["criteria"] = json!(plan.criteria);
                    req["output"] =
                        json!(trial.observation.as_ref().ok_or(ApiError::Storage)?.output);
                }
            }
            "decide" => {
                let e = exp.ok_or(ApiError::Storage)?;
                req["plan"] = json!(plan);
                req["evidenceDigest"] = json!(engine::evidence_digest(e));
                req["results"] = Value::Array(
                    e.trials
                        .iter()
                        .map(|t| {
                            json!({
                                "caseId":t.case_id,"armId":t.arm_id,"repetition":t.repetition,
                                "passed":t.passed,"reason":t.reason.as_deref().unwrap_or("Scored")
                            })
                        })
                        .collect(),
                );
            }
            _ => return Err(ApiError::Storage),
        }
    }
    if let Some(model) = selected {
        capabilities.push(format!(
            "model.research.{}",
            &hex::encode(Sha256::digest(model.as_bytes()))[..48]
        ))
    }
    capabilities.sort();
    Ok(Job {
        id: w.id.clone(),
        project: project.to_owned(),
        profile: format!("research-{}", w.stage),
        required_capabilities: capabilities,
        input: req,
        max_attempts: 3,
    })
}

struct Receipt {
    job: String,
    device: Option<String>,
    result: Option<Value>,
    error: Option<String>,
}
async fn poll<Q: Queue>(
    pool: &sqlx::PgPool,
    queue: &Q,
    job: Job,
    cancelled: bool,
) -> Result<Option<Receipt>, ApiError> {
    let snapshot = queue.inspect(&job.id).await?;
    if cancelled {
        if snapshot.is_some() {
            queue.cancel(&job.id).await?;
        }
        return Ok(Some(Receipt {
            job: job.id,
            device: None,
            result: None,
            error: Some("Cancelled".into()),
        }));
    }
    let Some(snapshot) = snapshot else {
        let mut tx = pool.begin().await?;
        let authorized = sqlx::query_scalar::<_, bool>(
            "SELECT NOT cancelled FROM lapspan_research_dispatches
             WHERE project=$1 AND id=$2 FOR UPDATE",
        )
        .bind(&job.project)
        .bind(&job.id)
        .fetch_optional(&mut *tx)
        .await?;
        if authorized == Some(true) {
            queue.submit(&job).await?;
        }
        tx.commit().await?;
        return Ok(None);
    };
    if snapshot.job.required_capabilities != job.required_capabilities
        || snapshot.job.project != job.project
        || snapshot.job.profile != job.profile
        || snapshot.job.input != job.input
    {
        return Err(ApiError::Conflict);
    }
    if matches!(snapshot.state, JobState::Queued | JobState::Leased) {
        return Ok(None);
    }
    if snapshot.state == JobState::Blocked {
        queue.cancel(&job.id).await?;
    }
    let attempt = snapshot.attempts.iter().max_by_key(|a| a.key.generation);
    let device = attempt.map(|a| a.key.device.clone());
    let result = attempt
        .and_then(|a| a.output.as_ref())
        .filter(|v| {
            snapshot.state == JobState::Succeeded
                && v["stage"] == job.input["stage"]
                && v["planDigest"] == job.input["planDigest"]
        })
        .cloned();
    let error = if snapshot.state == JobState::Blocked
        && attempt
            .and_then(|a| a.output.as_ref())
            .is_some_and(|v| v["reason"] == "model_budget_exceeded")
    {
        Some("Experiment budget exceeded".into())
    } else {
        result
            .is_none()
            .then(|| "Worker did not produce a valid research receipt".into())
    };
    Ok(Some(Receipt {
        job: job.id,
        device,
        result,
        error,
    }))
}
async fn accept(
    db: &mut PgConnection,
    project: &str,
    doc: &mut Document,
    mut receipt: Receipt,
) -> Result<(), ApiError> {
    let Some(index) = doc.jobs.iter().position(|w| w.id == receipt.job) else {
        return Err(ApiError::Storage);
    };
    let w = &doc.jobs[index];
    if !live(doc, w) {
        return Ok(());
    }
    if receipt.device.is_some()
        && doc
            .jobs
            .iter()
            .any(|prev| prev.device == receipt.device && group(&prev.stage) != group(&w.stage))
    {
        receipt.error = Some("An independent research device is required".into());
    }
    if let Some(exp) = &w.experiment {
        if !spend::within_limit(db, project, exp).await? {
            receipt.error = Some("Experiment budget exceeded".into());
        }
        if w.stage == "trial"
            && let Some(v) = receipt.result.as_mut()
        {
            if !spend::settled(db, project, &w.id).await? {
                receipt.error = Some("Trial billing is incomplete".into())
            }
            let observation = &v["observation"];
            let matched = sqlx::query_scalar::<_, bool>(
                "SELECT COALESCE(bool_and(provider=$3 AND model=$4 AND version=$5),false)
                 FROM pika_model_requests WHERE project=$1 AND run=$2",
            )
            .bind(project)
            .bind(&w.id)
            .bind(observation["sandbox"]["modelProvider"].as_str())
            .bind(observation["actual"]["model"].as_str())
            .bind(observation["sandbox"]["modelVersion"].as_str())
            .fetch_one(&mut *db)
            .await?;
            if !matched {
                receipt.error = Some("Trial billing is incomplete".into());
            }
            if let Some(obs) = v.get_mut("observation").and_then(Value::as_object_mut) {
                obs.insert(
                    "costNanoUsd".into(),
                    json!(spend::cost(db, project, &w.id).await?),
                );
            }
        }
    }
    let w = &mut doc.jobs[index];
    w.done = true;
    w.device = receipt.device;
    w.error = receipt.error;
    w.result = receipt.result;
    let prior = doc.view.experiments.len();
    engine::accept(doc, index).map_err(|_| ApiError::Storage)?;
    if doc.view.experiments.len() > prior {
        let exp = &doc.view.experiments[prior];
        if !spend::reserve(db, project, &exp.id, exp.plan.cap_nano_usd).await? {
            let e = doc.view.experiments.pop().unwrap();
            doc.jobs.retain(|j| j.experiment.as_ref() != Some(&e.id));
            if let Some(s) = doc.view.sessions.iter_mut().find(|s| s.id == e.session_id) {
                s.status = "held".into();
                s.reason = Some(
                    "Project budget cannot reserve this plan. Revise the plan or budget.".into(),
                );
                turn(
                    s,
                    "system",
                    "Registration held because the project budget is insufficient.".into(),
                );
            }
        }
    }
    Ok(())
}
pub(super) async fn advance_project<Q: Queue + Clone>(
    c: &Central<Q>,
    project: &str,
) -> Result<(), ApiError> {
    let pool = c.reviews.pool();
    let rows = sqlx::query_as::<_, (DbJson<Job>, bool)>(
        "SELECT payload,cancelled FROM lapspan_research_dispatches
         WHERE project=$1 ORDER BY cancelled DESC, ordinal",
    )
    .bind(project)
    .fetch_all(pool)
    .await?;
    let mut completed = Vec::new();
    for (DbJson(job), cancelled) in rows {
        if let Some(receipt) = poll(pool, &c.queue, job, cancelled).await? {
            completed.push(receipt)
        }
    }
    if completed.is_empty()
        && !sqlx::query_scalar::<_, bool>(
            "SELECT COALESCE(next_signal_at<=now(),false) FROM lapspan_research WHERE project=$1",
        )
        .bind(project)
        .fetch_one(pool)
        .await?
    {
        return Ok(());
    }
    let mut tx = pool.begin().await?;
    let mut doc = load(&mut tx, project).await?;
    let cursor = doc.jobs.len();
    for receipt in completed {
        sqlx::query("DELETE FROM lapspan_research_dispatches WHERE id=$1 AND project=$2")
            .bind(&receipt.job)
            .bind(project)
            .execute(&mut *tx)
            .await?;
        accept(&mut tx, project, &mut doc, receipt).await?;
    }
    let due = doc.view.auto_register
        && sqlx::query(
            "UPDATE lapspan_research SET next_signal_at=now()+interval '60 seconds'
         WHERE project=$1 AND next_signal_at<=now()",
        )
        .bind(project)
        .execute(&mut *tx)
        .await?
        .rows_affected()
            > 0;
    if due
        && let Some((signal, message)) =
            signals::next(&mut tx, project, doc.cursor.as_deref()).await?
    {
        doc.cursor = Some(signal);
        doc.start_session(
            "Loop · execution follow-up".into(),
            Subject::Implementation,
            message,
            "system",
        )?;
    }
    persist(&mut tx, project, &mut doc, cursor).await?;
    tx.commit().await?;
    Ok(())
}
