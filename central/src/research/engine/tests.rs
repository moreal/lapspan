use super::*;
use serde_json::json;

fn fixture() -> Document {
    let mut doc = Document::default();
    let plan: Plan = serde_json::from_value(json!({
        "subject": "loop", "question": "Can the candidate improve on the baseline?",
        "evalSetId": "validation", "repetitions": 1, "criteria": "Reports the answer clearly.",
        "capNanoUsd": 100,
        "arms": [
            {"id": "baseline", "model": "provider/model-v1", "skill": "loop-v1", "revision": "revision-v1", "instructions": "Answer carefully.", "network": "none", "memoryMiB": 256, "timeoutMs": 1000},
            {"id": "candidate", "model": "provider/model-v2", "skill": "loop-v1", "revision": "revision-v1", "instructions": "Answer carefully.", "network": "none", "memoryMiB": 256, "timeoutMs": 1000}
        ]
    })).unwrap();
    let set: EvalSet = serde_json::from_value(json!({
        "id": "validation", "name": "Validation", "digest": "c".repeat(64),
        "cases": [{"id":"prompt", "input":"What is the answer?"}]
    }))
    .unwrap();
    let plan_digest = digest(&("session", 1u64, &plan, set.digest.as_str()));
    doc.expected.insert(
        set.id.clone(),
        [("prompt".into(), "The private reference answer.".into())].into(),
    );
    doc.view.eval_sets.push(set);
    doc.view.sessions.push(ResearchSession {
        id: "session".into(),
        title: "Compare Loop versions".into(),
        subject: Subject::Loop,
        turns: Vec::new(),
        plan: Some(plan),
        revision: 1,
        digest: Some(plan_digest),
        status: "draft".into(),
        reason: None,
    });
    doc
}

fn finish(doc: &mut Document, stage: &str, trial: Option<&str>, device: &str, fields: Value) {
    let index = doc
        .jobs
        .iter()
        .position(|job| !job.done && job.stage == stage && job.trial.as_deref() == trial)
        .unwrap();
    let job = &mut doc.jobs[index];
    job.device = Some(device.into());
    job.done = true;
    let mut result = json!({"stage": stage, "planDigest": job.digest});
    result
        .as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    job.result = Some(result);
    accept(doc, index).unwrap();
}

fn approve(doc: &mut Document, stage: &str, device: &str) {
    finish(
        doc,
        stage,
        None,
        device,
        json!({"approved": true, "reason": "Checked."}),
    );
}

fn register(doc: &mut Document) {
    review(doc, "session").unwrap();
    approve(doc, "review", "reviewer");
    assert!(doc.view.experiments.is_empty());
    approve(doc, "seal", "tester");
    assert_eq!(doc.view.experiments.len(), 1);
    assert_eq!(doc.view.experiments[0].trials.len(), 2);
}

fn finish_trial(doc: &mut Document, trial_id: &str, actual: Arm) {
    let fields = trial_receipt(doc, trial_id, &actual);
    finish(doc, "trial", Some(trial_id), "runner", fields);
}

fn trial_receipt(doc: &Document, trial_id: &str, actual: &Arm) -> Value {
    let exp = &doc.view.experiments[0];
    let trial = exp
        .trials
        .iter()
        .find(|trial| trial.id == trial_id)
        .unwrap();
    let case = doc.view.eval_sets[0]
        .cases
        .iter()
        .find(|case| case.id == trial.case_id)
        .unwrap();
    json!({
        "observation": {"actual": actual, "output": "The output.", "durationMs": 20,
          "costNanoUsd": 2, "events": [], "complete": true, "sandbox": {
            "network": actual.network, "workspace": "ephemeral", "cpuPercent": 100,
            "memoryBytes": actual.memory_mib * 1024 * 1024, "maxProcesses": 128, "timeoutMs": actual.timeout_ms,
            "runtimeDigest": "d".repeat(64), "modelProvider": "provider", "modelVersion": "v1",
            "inputDigest": trial_input_digest(actual, case),
            "instructionsDigest": hex::encode(Sha256::digest(actual.instructions.as_bytes()))
          }}
    })
}

fn score_both(doc: &mut Document, baseline_passed: bool, candidate_passed: bool) {
    let exp = &doc.view.experiments[0];
    let matrix: Vec<_> = exp
        .trials
        .iter()
        .map(|trial| {
            let candidate = trial.arm_id == "candidate";
            (
                trial.id.clone(),
                exp.plan.arms[usize::from(candidate)].clone(),
                if candidate {
                    candidate_passed
                } else {
                    baseline_passed
                },
            )
        })
        .collect();
    for (trial_id, arm, passed) in matrix {
        finish_trial(doc, &trial_id, arm);
        finish(
            doc,
            "score",
            Some(&trial_id),
            "tester",
            json!({
                "passed": passed, "reason": "The private reference answer."
            }),
        );
    }
}

#[test]
fn superseded_proposal_does_not_mutate_the_current_turns() {
    let mut doc = fixture();
    let session = &mut doc.view.sessions[0];
    session.status = "proposing".into();
    turn(session, "user", "Initial request".into());
    let proposal_digest = digest(&session.turns);
    turn(session, "user", "New context".into());
    schedule(&mut doc, "propose", "session", &proposal_digest, None, None);
    finish(
        &mut doc,
        "propose",
        None,
        "proposer",
        json!({"text": "Stale proposal"}),
    );
    assert_eq!(doc.view.sessions[0].turns.len(), 2);
    assert_eq!(doc.view.sessions[0].status, "proposing");
}

#[test]
fn proposal_uses_current_policy() {
    let mut doc = fixture();
    doc.view.auto_register = true;
    let session = &mut doc.view.sessions[0];
    let plan = session.plan.take().unwrap();
    session.digest = None;
    session.status = "proposing".into();
    turn(session, "user", "Consider a new model".into());
    let proposal_digest = digest(&session.turns);
    schedule(&mut doc, "propose", "session", &proposal_digest, None, None);
    finish(
        &mut doc,
        "propose",
        None,
        "proposer",
        json!({"text": "A model comparison.", "plan": plan}),
    );
    assert_eq!(doc.view.sessions[0].turns.last().unwrap().role, "loop");
    assert_eq!(doc.view.sessions[0].revision, 2);
    assert_eq!(doc.view.sessions[0].status, "reviewing");
    assert_eq!(doc.jobs.iter().filter(|job| !job.done).count(), 2);
}

#[test]
fn same_device_seal_and_review_cannot_register() {
    let mut doc = fixture();
    review(&mut doc, "session").unwrap();
    approve(&mut doc, "review", "same-device");
    approve(&mut doc, "seal", "same-device");
    assert!(doc.view.experiments.is_empty());
    assert_eq!(doc.view.sessions[0].status, "held");
}

#[test]
fn changed_policy_prevents_registration_with_old_receipts() {
    let mut doc = fixture();
    review(&mut doc, "session").unwrap();
    approve(&mut doc, "review", "reviewer");
    doc.policy_version += 1;
    doc.view.cap_nano_usd = 1;
    approve(&mut doc, "seal", "tester");
    assert!(doc.view.experiments.is_empty());
}

#[test]
fn mismatched_observation_remains_readable_without_scoring() {
    let mut doc = fixture();
    register(&mut doc);
    let exp = &doc.view.experiments[0];
    let trial = &exp.trials[0];
    let trial_id = trial.id.clone();
    let wrong_arm = exp
        .plan
        .arms
        .iter()
        .find(|arm| arm.id != trial.arm_id)
        .unwrap()
        .clone();
    finish_trial(&mut doc, &trial_id, wrong_arm.clone());
    let exp = &doc.view.experiments[0];
    assert_eq!(exp.status, "held");
    assert_eq!(
        exp.trials[0].observation.as_ref().unwrap().actual,
        wrong_arm
    );
    assert_eq!(exp.trials[0].status, "held");
    assert!(
        exp.trials[0]
            .reason
            .as_deref()
            .unwrap()
            .contains("observed arm")
    );
    assert!(doc.jobs.iter().all(|job| job.stage != "score"));
}

#[test]
fn missing_or_mismatched_sandbox_evidence_cannot_be_scored() {
    for (omit, message) in [
        (true, "missing sandbox evidence"),
        (false, "frozen trial input"),
    ] {
        let mut doc = fixture();
        register(&mut doc);
        let exp = &doc.view.experiments[0];
        let trial = &exp.trials[0];
        let trial_id = trial.id.clone();
        let arm = exp
            .plan
            .arms
            .iter()
            .find(|arm| arm.id == trial.arm_id)
            .unwrap();
        let mut receipt = trial_receipt(&doc, &trial_id, arm);
        if omit {
            receipt["observation"]
                .as_object_mut()
                .unwrap()
                .remove("sandbox");
        } else {
            receipt["observation"]["sandbox"]["inputDigest"] = json!("e".repeat(64));
        }
        finish(&mut doc, "trial", Some(&trial_id), "runner", receipt);
        let trial = &doc.view.experiments[0].trials[0];
        assert_eq!(trial.status, "held");
        assert!(trial.observation.is_some());
        assert!(trial.reason.as_deref().unwrap().contains(message));
        assert!(doc.jobs.iter().all(|job| job.stage != "score"));
    }
}

#[test]
fn loop_activation_requires_independent_decision_and_improvement() {
    for (baseline_passed, expected_status) in [(false, "completed"), (true, "held")] {
        let mut doc = fixture();
        register(&mut doc);
        score_both(&mut doc, baseline_passed, true);
        assert!(doc.view.active_loop_version.is_none());
        assert!(
            !serde_json::to_string(&doc.view)
                .unwrap()
                .contains("private reference")
        );
        finish(
            &mut doc,
            "decide",
            None,
            "reviewer",
            json!({
                "decision": "adopt", "summary": "The candidate is suitable.", "candidateArmId": "candidate"
            }),
        );
        let exp = &doc.view.experiments[0];
        assert_eq!(exp.status, expected_status);
        assert_eq!(doc.view.active_loop_version.is_some(), !baseline_passed);
        assert_eq!(doc.view.sessions[0].turns.last().unwrap().role, "system");
    }
}

#[test]
fn loop_activation_requires_the_same_incumbent_and_its_configuration() {
    for changed_after_registration in [false, true] {
        let mut doc = fixture();
        register(&mut doc);
        score_both(&mut doc, false, true);
        let mut incumbent = doc.view.experiments[0].clone();
        incumbent.id = "incumbent".into();
        incumbent.status = "completed".into();
        let previous_version = "incumbent/candidate".to_string();
        incumbent.applied_version = Some(previous_version.clone());
        doc.view.experiments.push(incumbent);
        doc.view.active_loop_version = Some(previous_version.clone());
        if !changed_after_registration {
            doc.view.experiments[0].previous_version = Some(previous_version.clone());
        }

        finish(
            &mut doc,
            "decide",
            None,
            "reviewer",
            json!({
                "decision": "adopt", "summary": "The candidate is suitable.", "candidateArmId": "candidate"
            }),
        );
        let exp = &doc.view.experiments[0];
        assert_eq!(exp.status, "held");
        assert!(exp.applied_version.is_none());
        assert_eq!(
            doc.view.active_loop_version.as_deref(),
            Some(previous_version.as_str())
        );
    }
}

#[test]
fn a_frozen_source_change_cannot_activate_a_loop_version() {
    let mut doc = fixture();
    let session = &mut doc.view.sessions[0];
    let plan = session.plan.as_mut().unwrap();
    plan.arms[0].snapshot = Some("Baseline source".into());
    plan.arms[1].snapshot = Some("New source".into());
    plan.arms[1].revision = "revision-v2".into();
    plan.arms[1].model = plan.arms[0].model.clone();
    session.digest = Some(digest(&(
        session.id.as_str(),
        session.revision,
        plan,
        doc.view.eval_sets[0].digest.as_str(),
    )));
    register(&mut doc);
    score_both(&mut doc, false, true);
    finish(
        &mut doc,
        "decide",
        None,
        "reviewer",
        json!({
            "decision": "adopt", "summary": "The candidate passed.", "candidateArmId": "candidate"
        }),
    );
    let exp = &doc.view.experiments[0];
    assert_eq!(exp.status, "held");
    assert!(doc.view.active_loop_version.is_none());
    assert!(
        exp.finding
            .as_ref()
            .unwrap()
            .summary
            .contains("same frozen source")
    );
}

#[test]
fn a_gain_on_one_case_cannot_offset_a_regression_on_another() {
    let mut doc = fixture();
    register(&mut doc);
    score_both(&mut doc, false, true);
    let exp = &mut doc.view.experiments[0];
    let mut added_case = exp.trials.clone();
    for trial in &mut added_case {
        trial.case_id = "second".into();
        trial.passed = Some(trial.arm_id == "baseline");
    }
    exp.trials.extend(added_case);
    assert!(!improves_on_baseline(exp, "candidate"));
}

#[test]
fn result_for_cancelled_experiment_cannot_change_it() {
    let mut doc = fixture();
    register(&mut doc);
    let exp = &mut doc.view.experiments[0];
    exp.status = "cancelled".into();
    let trial_id = exp.trials[0].id.clone();
    let arm = exp
        .plan
        .arms
        .iter()
        .find(|arm| arm.id == exp.trials[0].arm_id)
        .unwrap()
        .clone();
    finish_trial(&mut doc, &trial_id, arm);
    let exp = &doc.view.experiments[0];
    assert_eq!(exp.status, "cancelled");
    assert!(exp.trials[0].observation.is_none());
}

#[test]
fn document_and_checkout_require_exact_project_pins_and_failed_checks_cannot_pass() {
    let mut doc = fixture();
    let s = &mut doc.view.sessions[0];
    let plan = s.plan.as_mut().unwrap();
    doc.view.eval_sets[0].cases[0].snapshot = Some("stale source".into());
    let repo = "a".repeat(64);
    let document = "b".repeat(64);
    let rev = "d".repeat(40);
    for arm in &mut plan.arms {
        arm.revision = rev.clone();
        arm.repository_digest = Some(repo.clone());
        arm.network = "allowlisted".into();
        arm.document_digest = Some(document.clone());
    }
    s.digest = Some(digest(&(
        s.id.as_str(),
        s.revision,
        &plan,
        doc.view.eval_sets[0].digest.as_str(),
    )));
    register(&mut doc);
    let trials = doc.view.experiments[0].trials.clone();
    for trial in &trials {
        let work = doc
            .jobs
            .iter()
            .find(|w| w.trial.as_ref() == Some(&trial.id))
            .unwrap();
        let job = dispatch::build("project-a", &doc, work).unwrap();
        let other = dispatch::build("project-b", &doc, work).unwrap();
        assert!(job.input["task"].get("snapshot").is_none());
        for (tag, body) in [
            ("repo", format!("project-a\n{rev}\n{repo}")),
            ("doc", format!("project-a\n{document}")),
        ] {
            let capability = format!(
                "research.{tag}.{}",
                &hex::encode(Sha256::digest(body))[..48]
            );
            assert!(job.required_capabilities.contains(&capability));
            assert!(!other.required_capabilities.contains(&capability));
        }
        let arm = doc.view.experiments[0]
            .plan
            .arms
            .iter()
            .find(|a| a.id == trial.arm_id)
            .unwrap();
        let mut fields = trial_receipt(&doc, &trial.id, arm);
        fields["observation"]["documentDigest"] = json!(document);
        fields["observation"]["repository"] = json!({"digest":repo,"revision":rev,
          "build":{"exitCode":0,"output":"ok"},"test":{"exitCode":1,"output":"assertion failed"}});
        finish(&mut doc, "trial", Some(&trial.id), "runner", fields);
    }
    let e = &doc.view.experiments[0];
    assert!(
        e.trials
            .iter()
            .all(|t| t.passed == Some(false) && t.observation.is_some())
    );
    assert!(!doc.jobs.iter().any(|w| w.stage == "score"));
    assert_eq!(e.status, "evaluating");
}

#[test]
fn a_rejected_revision_never_waits_for_consumed_receipts() {
    let mut doc = fixture();
    review(&mut doc, "session").unwrap();
    finish(
        &mut doc,
        "review",
        None,
        "reviewer",
        json!({"approved":false,"reason":"Invalid comparison."}),
    );
    review(&mut doc, "session").unwrap();
    assert_eq!(doc.view.sessions[0].status, "held");
    assert_eq!(doc.jobs.len(), 2);
}
