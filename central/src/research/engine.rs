use super::*;
use serde::de::DeserializeOwned;

#[cfg(test)]
mod tests;

#[derive(Deserialize)]
struct Proposal {
    text: String,
    plan: Option<Plan>,
}

#[derive(Deserialize)]
struct Attestation {
    approved: bool,
    reason: String,
}

#[derive(Deserialize)]
struct Report {
    observation: Observation,
}

#[derive(Serialize)]
struct TrialInput<'a> {
    input: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    snapshot: Option<&'a str>,
}

#[derive(Deserialize)]
struct Score {
    passed: bool,
    reason: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Decision {
    decision: String,
    summary: String,
    candidate_arm_id: Option<String>,
}

pub(super) fn accept(doc: &mut Document, index: usize) -> Result<(), String> {
    let work = doc
        .jobs
        .get(index)
        .ok_or("Research work is missing.")?
        .clone();
    if !work.done {
        return Err("Research work was accepted before completion.".into());
    }
    match work.stage.as_str() {
        "propose" => proposal(doc, &work),
        "seal" | "review" => attestation(doc, &work),
        "trial" | "score" => trial(doc, &work),
        "decide" => decide(doc, &work),
        _ => return Err("Unknown research stage.".into()),
    }
    Ok(())
}

fn payload<T: DeserializeOwned>(work: &Work) -> Option<T> {
    if work.error.is_some() {
        return None;
    }
    readback(work)
}

fn readback<T: DeserializeOwned>(work: &Work) -> Option<T> {
    let value = work.result.as_ref()?;
    if work.device.as_deref().is_none_or(str::is_empty)
        || value.get("stage")?.as_str()? != work.stage
        || value.get("planDigest")?.as_str()? != work.digest
    {
        return None;
    }
    T::deserialize(value).ok()
}

fn receipt_reason<'a>(work: &'a Work, fallback: &'a str) -> &'a str {
    match work.error.as_deref() {
        Some(
            reason @ ("An independent research device is required"
            | "Experiment budget exceeded"
            | "Trial billing is incomplete"),
        ) => reason,
        _ => fallback,
    }
}

fn hold_session(session: &mut ResearchSession, reason: impl Into<String>) {
    let reason = reason.into();
    turn(session, "system", reason.clone());
    session.status = "held".into();
    session.reason = Some(reason);
}

fn proposal(doc: &mut Document, work: &Work) {
    let Some(session) = doc
        .view
        .sessions
        .iter_mut()
        .find(|session| session.id == work.session)
    else {
        return;
    };
    if session.status != "proposing" || digest(&session.turns) != work.digest {
        return;
    }
    let Some(proposal) =
        payload::<Proposal>(work).filter(|result| text(&result.text, 8192).is_ok())
    else {
        hold_session(
            session,
            receipt_reason(
                work,
                "Loop could not produce a response. Send a new turn to retry.",
            ),
        );
        return;
    };
    turn(session, "loop", proposal.text);
    session.status = "draft".into();
    session.reason = None;

    let Some(plan) = proposal
        .plan
        .filter(|plan| session.plan.as_ref() != Some(plan))
    else {
        if doc.view.experiments.iter().any(|exp| {
            exp.session_id == session.id && Some(&exp.plan_digest) == session.digest.as_ref()
        }) {
            session.status = "registered".into();
        }
        return;
    };
    let Some(set) = doc
        .view
        .eval_sets
        .iter()
        .find(|set| set.id == plan.eval_set_id)
    else {
        hold_session(
            session,
            "Loop proposed a plan for an unknown evaluation set.",
        );
        return;
    };
    if plan.subject != session.subject {
        hold_session(
            session,
            "Loop proposed a plan for a different research subject.",
        );
        return;
    }
    if let Err(reason) = plan.validate(set) {
        hold_session(session, reason);
        return;
    }
    let Some(revision) = session.revision.checked_add(1) else {
        hold_session(session, "This session has reached its plan revision limit.");
        return;
    };
    session.revision = revision;
    session.digest = Some(digest(&(
        session.id.as_str(),
        revision,
        &plan,
        set.digest.as_str(),
    )));
    session.plan = Some(plan);
    if doc.view.auto_register
        && let Err(reason) = review(doc, &work.session)
        && let Some(session) = doc
            .view
            .sessions
            .iter_mut()
            .find(|session| session.id == work.session)
    {
        hold_session(session, reason);
    }
}

fn attestation(doc: &mut Document, work: &Work) {
    let Some(session) = doc
        .view
        .sessions
        .iter_mut()
        .find(|session| session.id == work.session)
    else {
        return;
    };
    if session.status != "reviewing"
        || session.digest.as_deref() != Some(work.digest.as_str())
        || work.policy_version != doc.policy_version
    {
        return;
    }
    let Some(result) =
        payload::<Attestation>(work).filter(|result| text(&result.reason, 8192).is_ok())
    else {
        hold_session(
            session,
            receipt_reason(
                work,
                if work.stage == "seal" {
                    "The evaluation seal could not be verified."
                } else {
                    "The independent review could not be verified."
                },
            ),
        );
        return;
    };
    if !result.approved {
        if work.stage == "seal" {
            hold_session(session, "Test declined to seal this evaluation set.");
        } else {
            hold_session(session, result.reason);
        }
        return;
    }
    let sibling = if work.stage == "seal" {
        "review"
    } else {
        "seal"
    };
    let Some(other) = doc.jobs.iter().find(|other| {
        other.done
            && other.stage == sibling
            && other.session == work.session
            && other.digest == work.digest
            && other.policy_version == work.policy_version
    }) else {
        return;
    };
    if !payload::<Attestation>(other)
        .is_some_and(|result| result.approved && text(&result.reason, 8192).is_ok())
    {
        hold_session(
            session,
            "The plan requires both the evaluation seal and independent review.",
        );
        return;
    }
    if other.device == work.device {
        hold_session(
            session,
            "The evaluation seal and review require separate worker identities.",
        );
        return;
    }

    let Some(plan) = &session.plan else {
        hold_session(session, "The reviewed plan is missing.");
        return;
    };
    let Some(set) = doc
        .view
        .eval_sets
        .iter()
        .find(|set| set.id == plan.eval_set_id)
    else {
        hold_session(session, "The reviewed evaluation set is missing.");
        return;
    };
    if plan.subject != session.subject
        || digest(&(
            session.id.as_str(),
            session.revision,
            plan,
            set.digest.as_str(),
        )) != work.digest
    {
        hold_session(session, "The approved plan version is no longer current.");
        return;
    }
    if plan.cap_nano_usd > doc.view.cap_nano_usd {
        hold_session(
            session,
            "The plan exceeds the project research spending limit.",
        );
        return;
    }
    if !doc.expected.get(&set.id).is_some_and(|oracles| {
        set.cases.iter().all(|case| {
            oracles
                .get(&case.id)
                .is_some_and(|expected| text(expected, 8192).is_ok())
        })
    }) {
        hold_session(session, "The sealed evaluation references are unavailable.");
        return;
    }
    let exp_id = digest(&(session.id.as_str(), work.digest.as_str()));
    if doc.view.experiments.iter().any(|exp| exp.id == exp_id) {
        session.status = "registered".into();
        session.reason = None;
        return;
    }
    let trials = plan.trials(&exp_id, set);
    if trials.is_empty() {
        hold_session(
            session,
            "The approved plan did not produce a valid trial matrix.",
        );
        return;
    }
    let trial_ids: Vec<_> = trials.iter().map(|trial| trial.id.clone()).collect();
    doc.view.experiments.push(ResearchExperiment {
        id: exp_id.clone(),
        session_id: session.id.clone(),
        revision: session.revision,
        plan_digest: work.digest.clone(),
        plan: plan.clone(),
        status: "queued".into(),
        trials,
        finding: None,
        applied_version: None,
        previous_version: doc.view.active_loop_version.clone(),
    });
    session.status = "registered".into();
    session.reason = None;
    for id in trial_ids {
        schedule(
            doc,
            "trial",
            &work.session,
            &work.digest,
            Some(&exp_id),
            Some(&id),
        );
    }
}

fn experiment_index(doc: &Document, work: &Work) -> Option<usize> {
    let exp_id = work.experiment.as_deref()?;
    doc.view.experiments.iter().position(|exp| {
        exp.id == exp_id
            && exp.session_id == work.session
            && exp.plan_digest == work.digest
            && matches!(exp.status.as_str(), "queued" | "running" | "evaluating")
    })
}

fn trial(doc: &mut Document, work: &Work) {
    let Some(exp_index) = experiment_index(doc, work) else {
        return;
    };
    let exp = &mut doc.view.experiments[exp_index];
    let Some(trial_id) = work.trial.as_deref() else {
        return;
    };
    let Some(trial) = exp.trials.iter_mut().find(|trial| trial.id == trial_id) else {
        return;
    };
    let next = match work.stage.as_str() {
        "trial" if matches!(trial.status.as_str(), "queued" | "running") => {
            let arm = exp.plan.arms.iter().find(|arm| arm.id == trial.arm_id);
            let case = doc
                .view
                .eval_sets
                .iter()
                .find(|set| set.id == exp.plan.eval_set_id)
                .and_then(|set| set.cases.iter().find(|case| case.id == trial.case_id));
            if let Err(reason) = record_observation(trial, arm.zip(case), work) {
                let summary = format!("Trial {} was held. {reason}", trial.id);
                fail_trial(trial, &reason);
                hold_experiment(doc, exp_index, &summary);
                return;
            }
            exp.status = "running".into();
            let checks_failed = trial
                .observation
                .as_ref()
                .and_then(|o| o.repository.as_ref())
                .is_some_and(|r| !r.checks_passed());
            if checks_failed {
                trial.status = "failed".into();
                trial.passed = Some(false);
                trial.reason = Some("The pinned repository build or test failed.".into());
                queue_decision_if_ready(exp)
            } else {
                trial.status = "scoring".into();
                Some(("score", Some(trial_id)))
            }
        }
        "score" if trial.status == "scoring" && trial.observation.is_some() => {
            let Some(score) =
                payload::<Score>(work).filter(|score| text(&score.reason, 8192).is_ok())
            else {
                let reason =
                    receipt_reason(work, "The sealed evaluator did not return a valid score.");
                fail_trial(trial, reason);
                hold_experiment(doc, exp_index, reason);
                return;
            };
            trial.passed = Some(score.passed);
            let (status, reason) = if score.passed {
                ("passed", "The output met the sealed evaluation criteria.")
            } else {
                (
                    "failed",
                    "The output failed the sealed evaluation criteria.",
                )
            };
            trial.status = status.into();
            trial.reason = Some(reason.into());
            queue_decision_if_ready(exp)
        }
        _ => None,
    };
    if let Some((stage, trial_id)) = next {
        let exp_id = exp.id.clone();
        schedule(
            doc,
            stage,
            &work.session,
            &work.digest,
            Some(&exp_id),
            trial_id,
        );
    }
}

fn trial_input_digest(arm: &Arm, case: &EvalCase) -> String {
    digest(&TrialInput {
        input: &case.input,
        snapshot: arm.effective_snapshot(case),
    })
}

fn record_observation(
    trial: &mut Trial,
    assignment: Option<(&Arm, &EvalCase)>,
    work: &Work,
) -> Result<(), String> {
    let fallback = "The trial receipt did not contain a readable observation.";
    let Report { observation } =
        readback(work).ok_or_else(|| receipt_reason(work, fallback).to_owned())?;
    observation.validate_readback()?;
    let result = if work.error.is_some() {
        Err(receipt_reason(work, "The trial receipt could not be verified.").into())
    } else {
        assignment
            .ok_or_else(|| "The registered trial assignment is unavailable.".to_owned())
            .and_then(|(arm, case)| {
                observation.validate(arm)?;
                let sandbox = observation
                    .sandbox
                    .as_ref()
                    .ok_or("The trial receipt is missing sandbox evidence.")?;
                if sandbox.input_digest != trial_input_digest(arm, case) {
                    return Err(
                        "The observed input digest differs from the frozen trial input.".into(),
                    );
                }
                Ok(())
            })
    };
    trial.observation = Some(observation);
    result
}

fn fail_trial(trial: &mut Trial, reason: &str) {
    trial.status = "held".into();
    trial.reason = Some(reason.into());
}

fn matches_active_baseline(doc: &Document, exp: &ResearchExperiment) -> bool {
    if doc.view.active_loop_version.is_none() {
        return true;
    }
    let Some(baseline) = exp.plan.arms.first() else {
        return false;
    };
    let Some(mut active_arm) = super::dispatch::active_arm(doc).cloned() else {
        return false;
    };
    active_arm.id.clone_from(&baseline.id);
    active_arm == *baseline
}

fn has_applicable_loop_change(exp: &ResearchExperiment, candidate: &Arm) -> bool {
    let Some(baseline) = exp.plan.arms.first() else {
        return false;
    };
    (candidate.model != baseline.model || candidate.instructions != baseline.instructions)
        && candidate.revision == baseline.revision
        && candidate.snapshot == baseline.snapshot
        && candidate.repository_digest.is_none()
        && baseline.repository_digest.is_none()
        && candidate.document_digest.is_none()
        && baseline.document_digest.is_none()
        && candidate.network == "none"
        && candidate.network == baseline.network
        && candidate.memory_mib == baseline.memory_mib
        && candidate.timeout_ms == baseline.timeout_ms
}

fn queue_decision_if_ready(
    exp: &mut ResearchExperiment,
) -> Option<(&'static str, Option<&'static str>)> {
    if !ready_for_decision(exp) {
        return None;
    }
    exp.status = "evaluating".into();
    Some(("decide", None))
}

fn ready_for_decision(exp: &ResearchExperiment) -> bool {
    !exp.trials.is_empty()
        && exp.trials.iter().all(|trial| {
            trial.observation.is_some()
                && matches!(
                    (trial.status.as_str(), trial.passed),
                    ("passed", Some(true)) | ("failed", Some(false))
                )
        })
}

pub(super) fn evidence_digest(exp: &ResearchExperiment) -> String {
    digest(&(exp.plan_digest.as_str(), &exp.trials))
}

fn improves_on_baseline(exp: &ResearchExperiment, candidate: &str) -> bool {
    let Some(baseline) = exp.plan.arms.first() else {
        return false;
    };
    let mut cases: BTreeMap<&str, ([u64; 2], [u64; 2])> = BTreeMap::new();
    for trial in &exp.trials {
        let (counts, passes) = cases.entry(&trial.case_id).or_default();
        let index = if trial.arm_id == baseline.id {
            0
        } else if trial.arm_id == candidate {
            1
        } else {
            continue;
        };
        counts[index] += 1;
        passes[index] += u64::from(trial.passed == Some(true));
    }
    cases
        .values()
        .all(|(counts, passes)| *counts == [exp.plan.repetitions; 2] && passes[1] >= passes[0])
        && cases.values().any(|(_, passes)| passes[1] > passes[0])
}

fn decide(doc: &mut Document, work: &Work) {
    let Some(index) = experiment_index(doc, work) else {
        return;
    };
    let exp = &doc.view.experiments[index];
    if exp.status != "evaluating" || !ready_for_decision(exp) {
        return;
    }
    let Some(result) =
        payload::<Decision>(work).filter(|result| text(&result.summary, 8192).is_ok())
    else {
        hold_experiment(
            doc,
            index,
            receipt_reason(
                work,
                "The independent reviewer did not return a valid decision.",
            ),
        );
        return;
    };
    let candidate = result.candidate_arm_id.as_deref();
    let eligible_candidate =
        candidate.and_then(|id| exp.plan.arms.iter().skip(1).find(|arm| arm.id == id));
    if (candidate.is_some() && eligible_candidate.is_none())
        || !matches!(result.decision.as_str(), "adopt" | "hold" | "reject")
    {
        hold_experiment(
            doc,
            index,
            "The independent decision did not identify a valid result and candidate.",
        );
        return;
    }
    if result.decision == "adopt" {
        let Some(candidate) = eligible_candidate else {
            hold_experiment(
                doc,
                index,
                "The independent reviewer recommended adoption without naming a candidate.",
            );
            return;
        };
        if exp.plan.subject == Subject::Loop {
            if !has_applicable_loop_change(exp, candidate) {
                hold_experiment(
                    doc,
                    index,
                    "Loop activation requires a change to the model or instructions under the same frozen source and resources.",
                );
                return;
            }
            if !improves_on_baseline(exp, &candidate.id) {
                hold_experiment(
                    doc,
                    index,
                    "The Loop candidate needs an improvement and no regressions across the sealed cases.",
                );
                return;
            }
            if doc.view.active_loop_version != exp.previous_version {
                hold_experiment(
                    doc,
                    index,
                    "The active Loop version changed after this experiment registered.",
                );
                return;
            }
            if !matches_active_baseline(doc, exp) {
                hold_experiment(
                    doc,
                    index,
                    "The plan needs the current Loop configuration as its baseline before a candidate can activate.",
                );
                return;
            }
            let version = format!("{}/{}", exp.id, candidate.id);
            doc.view.active_loop_version = Some(version.clone());
            doc.view.experiments[index].applied_version = Some(version);
        }
    }
    let evidence_digest = evidence_digest(&doc.view.experiments[index]);
    finish_experiment(
        doc,
        index,
        Finding {
            summary: result.summary,
            decision: result.decision,
            candidate_arm_id: result.candidate_arm_id,
            evidence_digest,
        },
    );
}

fn hold_experiment(doc: &mut Document, index: usize, summary: &str) {
    for trial in &mut doc.view.experiments[index].trials {
        if matches!(trial.status.as_str(), "queued" | "running" | "scoring") {
            fail_trial(
                trial,
                "The experiment was held before this trial could finish.",
            );
        }
    }
    let evidence_digest = evidence_digest(&doc.view.experiments[index]);
    finish_experiment(
        doc,
        index,
        Finding {
            summary: summary.into(),
            decision: "hold".into(),
            candidate_arm_id: None,
            evidence_digest,
        },
    );
}

fn finish_experiment(doc: &mut Document, index: usize, finding: Finding) {
    let exp = &mut doc.view.experiments[index];
    exp.status = if finding.decision == "hold" {
        "held"
    } else {
        "completed"
    }
    .into();
    let summary = format!(
        "Experiment {} ended with a {} decision. {}",
        exp.id, finding.decision, finding.summary
    );
    exp.finding = Some(finding);
    let Some(session) = doc
        .view
        .sessions
        .iter_mut()
        .find(|session| session.id == exp.session_id)
    else {
        return;
    };
    let summary = if text(&summary, 8192).is_ok() {
        summary
    } else {
        format!("Experiment {} has a new finding.", exp.id)
    };
    turn(session, "system", summary);
    if session.status == "proposing" {
        let session_id = session.id.clone();
        let proposal_digest = digest(&session.turns);
        schedule(doc, "propose", &session_id, &proposal_digest, None, None);
    }
}
