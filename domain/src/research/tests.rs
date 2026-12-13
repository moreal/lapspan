use super::*;

fn arm(id: &str, model: &str) -> Arm {
    Arm {
        id: id.into(),
        model: model.into(),
        skill: "build-v1".into(),
        revision: "revision-1".into(),
        snapshot: None,
        repository_digest: None,
        document_digest: None,
        instructions: "Implement the requested change.".into(),
        network: "none".into(),
        memory_mib: 1024,
        timeout_ms: 60_000,
    }
}

fn eval_set(case_count: usize) -> EvalSet {
    EvalSet {
        id: "eval-1".into(),
        name: "Evaluation".into(),
        digest: "a".repeat(64),
        cases: (0..case_count)
            .map(|index| EvalCase {
                id: format!("case-{index}"),
                input: "Change the catalog.".into(),
                source_run: None,
                snapshot: None,
            })
            .collect(),
    }
}

fn plan(set: &EvalSet) -> Plan {
    Plan {
        question: "Does the candidate improve catalog changes?".into(),
        subject: Subject::Implementation,
        eval_set_id: set.id.clone(),
        arms: vec![arm("baseline", "model-1"), arm("candidate", "model-2")],
        repetitions: 4,
        criteria: "Catalog checks pass.".into(),
        cap_nano_usd: MAX_CAP_NANO_USD,
    }
}

#[test]
fn plans_enforce_the_eval_set_matrix_and_cost_limits() {
    let set = eval_set(64);
    let mut draft = plan(&set);
    assert!(draft.validate(&set).is_ok());
    draft.repetitions += 1;
    assert!(draft.validate(&set).is_err());
    draft.repetitions = 0;
    assert!(draft.validate(&set).is_err());
    draft.repetitions = u64::MAX;
    assert!(draft.validate(&set).is_err());
    assert!(draft.trials("experiment", &set).is_empty());
    draft.repetitions = 1;

    draft.cap_nano_usd = 0;
    assert!(draft.validate(&set).is_err());
    draft.cap_nano_usd = MAX_CAP_NANO_USD + 1;
    assert!(draft.validate(&set).is_err());
    draft.cap_nano_usd = 1;
    assert!(draft.validate(&set).is_ok());

    draft.arms[1].id = draft.arms[0].id.clone();
    assert!(draft.validate(&set).is_err());
    draft.arms.pop();
    assert!(draft.validate(&set).is_err());
    draft.arms = (0..9)
        .map(|index| arm(&format!("arm-{index}"), "model-1"))
        .collect();
    assert!(draft.validate(&set).is_err());
    draft.arms.pop();
    assert!(draft.validate(&set).is_ok());

    draft.eval_set_id = "other-eval".into();
    assert!(draft.validate(&set).is_err());
    let defaults = ResearchState::default();
    assert_eq!(defaults.cap_nano_usd, 100_000_000_000);
    assert!(!defaults.auto_register);
}

#[test]
fn eval_sets_bound_utf8_and_require_distinct_safe_ids() {
    let mut set = eval_set(1);
    set.name = "가".repeat(53);
    set.cases[0].input = "é".repeat(4096);
    set.cases[0].snapshot = Some("é".repeat(32_768));
    assert!(set.validate().is_ok());

    set.cases[0].input.push('x');
    assert!(set.validate().is_err());
    set.cases[0].input.pop();
    set.cases[0].snapshot.as_mut().unwrap().push('x');
    assert!(set.validate().is_err());
    set.cases[0].snapshot.as_mut().unwrap().pop();
    set.name.push('대');
    assert!(set.validate().is_err());

    let mut set = eval_set(2);
    set.cases[1].id = set.cases[0].id.clone();
    assert!(set.validate().is_err());
    set.cases[1].id = "../case".into();
    assert!(set.validate().is_err());
    set.cases[1].id = "a".repeat(128);
    assert!(set.validate().is_ok());
    set.cases[1].id.push('a');
    assert!(set.validate().is_err());
    assert!(eval_set(0).validate().is_err());
    assert!(eval_set(65).validate().is_err());

    let mut set = eval_set(1);
    set.digest.replace_range(..1, "g");
    assert!(set.validate().is_err());
}

#[test]
fn arms_require_explicit_versions_and_supported_execution_bounds() {
    let set = eval_set(1);
    let mut draft = plan(&set);
    draft.arms[1].network = "allowlisted".into();
    draft.arms[1].document_digest = Some("a".repeat(64));
    draft.arms[1].memory_mib = 128;
    draft.arms[1].timeout_ms = 900_000;
    assert!(draft.validate(&set).is_ok());
    draft.arms[1].memory_mib -= 1;
    assert!(draft.validate(&set).is_err());
    draft.arms[1].memory_mib = 8193;
    assert!(draft.validate(&set).is_err());
    draft.arms[1].memory_mib = 8192;
    draft.arms[1].timeout_ms += 1;
    assert!(draft.validate(&set).is_err());
    draft.arms[1].timeout_ms = 999;
    assert!(draft.validate(&set).is_err());
    draft.arms[1].timeout_ms = 1000;
    assert!(draft.validate(&set).is_ok());
    draft.arms[1].network = "public".into();
    assert!(draft.validate(&set).is_err());
    draft.arms[1].network = "none".into();
    draft.arms[1].document_digest = None;
    draft.arms[1].revision.clear();
    assert!(draft.validate(&set).is_err());
    draft.arms[1].revision = "a".repeat(128);
    draft.arms[0].revision = draft.arms[1].revision.clone();
    draft.arms[1].instructions = "é".repeat(4096);
    assert!(draft.validate(&set).is_ok());
    draft.arms[1].instructions.push('x');
    assert!(draft.validate(&set).is_err());
}

#[test]
fn different_source_revisions_require_distinct_frozen_snapshots() {
    let mut set = eval_set(1);
    set.cases[0].snapshot = Some("Case fixture".into());
    let mut draft = plan(&set);
    assert!(draft.validate(&set).is_ok());
    draft.arms[1].revision = "revision-2".into();
    assert!(draft.validate(&set).is_err());
    draft.arms[1].snapshot = Some("Candidate source".into());
    assert!(draft.validate(&set).is_err());
    draft.arms[0].snapshot = draft.arms[1].snapshot.clone();
    assert!(draft.validate(&set).is_err());
    draft.arms[0].snapshot = Some("é".repeat(32_768));
    assert!(draft.validate(&set).is_ok());
    draft.arms[0].snapshot.as_mut().unwrap().push('x');
    assert!(draft.validate(&set).is_err());
    draft.arms[0].snapshot = Some("Baseline source".into());
    let mut third = draft.arms[0].clone();
    third.id = "third".into();
    third.revision = "revision-3".into();
    draft.arms.push(third);
    assert!(draft.validate(&set).is_err());
    draft.arms[2].snapshot = Some("Third source".into());
    assert!(draft.validate(&set).is_ok());
}

#[test]
fn pinned_repositories_require_full_revisions_and_distinct_sources() {
    let set = eval_set(1);
    let mut draft = plan(&set);
    draft.arms[0].repository_digest = Some("a".repeat(64));
    assert!(draft.validate(&set).is_err());
    draft.arms[0].revision = "1".repeat(40);
    draft.arms[1].revision = "2".repeat(64);
    draft.arms[1].snapshot = Some("frozen text source".into());
    assert!(draft.validate(&set).is_err());
    draft.arms[1].repository_digest = Some("b".repeat(64));
    assert!(draft.validate(&set).is_err());
    draft.arms[1].snapshot = None;
    assert!(draft.validate(&set).is_ok());
    draft.arms[1].repository_digest = draft.arms[0].repository_digest.clone();
    assert!(draft.validate(&set).is_err());
    draft.arms[1].repository_digest = Some("B".repeat(64));
    assert!(draft.validate(&set).is_err());
}

#[test]
fn allowlisted_network_requires_an_exact_pinned_document() {
    let set = eval_set(1);
    let mut draft = plan(&set);
    draft.arms[1].document_digest = Some("a".repeat(64));
    assert!(draft.validate(&set).is_err());
    draft.arms[1].network = "allowlisted".into();
    assert!(draft.validate(&set).is_ok());
    draft.arms[1].document_digest = Some("https://docs.example.com".into());
    assert!(draft.validate(&set).is_err());
    draft.arms[1].document_digest = None;
    assert!(draft.validate(&set).is_err());
}

#[test]
fn trials_are_seeded_balanced_and_distinct() {
    let set = eval_set(4);
    let draft = plan(&set);
    let trials = draft.trials("experiment-1", &set);
    assert_eq!(trials, draft.trials("experiment-1", &set));
    let other = draft.trials("experiment-2", &set);
    let ids: std::collections::BTreeSet<_> = trials.iter().map(|trial| trial.id.as_str()).collect();
    assert_eq!(ids.len(), 32);
    assert!(other.iter().all(|trial| !ids.contains(trial.id.as_str())));
    let mut first_arms = std::collections::BTreeSet::new();
    let (pairs, remainder) = trials.as_chunks::<2>();
    assert!(remainder.is_empty());
    for [first, second] in pairs {
        assert_eq!(first.case_id, second.case_id);
        assert_eq!(first.repetition, second.repetition);
        assert_ne!(first.arm_id, second.arm_id);
        first_arms.insert(first.arm_id.as_str());
    }
    assert_eq!(first_arms.len(), 2);
    for case in &set.cases {
        for arm in &draft.arms {
            let mut repetitions: Vec<_> = trials
                .iter()
                .filter(|trial| trial.case_id == case.id && trial.arm_id == arm.id)
                .map(|trial| trial.repetition)
                .collect();
            repetitions.sort_unstable();
            assert_eq!(repetitions, vec![1, 2, 3, 4]);
        }
    }
    assert!(trials.iter().all(|trial| {
        trial.id.len() == 64
            && trial.id.bytes().all(|byte| byte.is_ascii_hexdigit())
            && trial.status == "queued"
            && trial.observation.is_none()
            && trial.passed.is_none()
            && trial.reason.is_none()
    }));
}

#[test]
fn observations_require_complete_evidence_and_exact_arm_readback() {
    let planned = arm("baseline", "model-1");
    let mut observed = Observation {
        actual: planned.clone(),
        output: "Result".into(),
        duration_ms: planned.timeout_ms,
        cost_nano_usd: MAX_CAP_NANO_USD,
        events: vec![],
        complete: true,
        sandbox: None,
        repository: None,
        document_digest: None,
    };
    assert!(observed.validate(&planned).is_ok());
    observed.complete = false;
    assert!(observed.validate(&planned).is_err());
    assert!(observed.validate_readback().is_ok());
    observed.complete = true;
    observed.actual.memory_mib /= 2;
    assert!(observed.validate(&planned).is_err());
    assert!(observed.validate_readback().is_ok());
    observed.actual = planned.clone();
    observed.actual.instructions.push('x');
    assert!(observed.validate(&planned).is_err());
    observed.actual = planned.clone();
    observed.actual.snapshot = Some("Unexpected source".into());
    assert!(observed.validate(&planned).is_err());
    observed.actual = planned.clone();
    observed.duration_ms += 1;
    assert!(observed.validate(&planned).is_err());
    assert!(observed.validate_readback().is_ok());
    observed.duration_ms -= 1;
    observed.cost_nano_usd += 1;
    assert!(observed.validate(&planned).is_err());
}

#[test]
fn observations_bound_output_and_trace_evidence() {
    let planned = arm("baseline", "model-1");
    let mut observed = Observation {
        actual: planned.clone(),
        output: "é".repeat(8192),
        duration_ms: 1000,
        cost_nano_usd: 0,
        events: vec![ObservationEvent {
            name: "result".into(),
            kind: Some("decision".into()),
            started_at_ms: Some(1_700_000_000_000),
            finished_at_ms: Some(1_700_000_000_010),
            input: None,
            output: Some("x".repeat(24 * 1024 - "result".len())),
            parent: None,
        }],
        complete: true,
        sandbox: None,
        repository: None,
        document_digest: None,
    };
    assert!(observed.validate(&planned).is_err());
    observed.events[0]
        .output
        .as_mut()
        .unwrap()
        .truncate(24 * 1024 - "resultdecision".len());
    assert!(observed.validate(&planned).is_ok());
    observed.events[0].finished_at_ms = Some(0);
    assert!(observed.validate_readback().is_err());
    observed.events[0].finished_at_ms = Some(MAX_SAFE_INTEGER + 1);
    assert!(observed.validate_readback().is_err());
    observed.events[0].finished_at_ms = None;
    observed.events[0].kind = Some("other".into());
    assert!(observed.validate_readback().is_err());
    observed.events[0].kind = None;
    observed.events[0]
        .output
        .as_mut()
        .unwrap()
        .push_str("decision");
    assert!(observed.validate(&planned).is_ok());
    observed.output.push('x');
    assert!(observed.validate(&planned).is_err());
    observed.output.clear();
    observed.events[0].output.as_mut().unwrap().push('x');
    assert!(observed.validate(&planned).is_err());
    observed.events[0].output = None;
    observed.events.resize(32, observed.events[0].clone());
    assert!(observed.validate(&planned).is_ok());
    observed.events.push(observed.events[0].clone());
    assert!(observed.validate(&planned).is_err());
    observed.events.truncate(1);
    observed.events[0].name.clear();
    assert!(observed.validate(&planned).is_err());
    observed.events.clear();
    observed.output.push('\0');
    assert!(observed.validate(&planned).is_err());
}

#[test]
fn sandbox_readback_preserves_safe_drift_and_rejects_malformed_attestation() {
    let planned = arm("baseline", "model-1");
    let manifest = ObservationSandbox {
        network: planned.network.clone(),
        workspace: "ephemeral".into(),
        cpu_percent: 100,
        memory_bytes: planned.memory_mib * 1024 * 1024,
        max_processes: 128,
        timeout_ms: planned.timeout_ms,
        runtime_digest: "a".repeat(64),
        model_provider: "provider-1".into(),
        model_version: "model.1".into(),
        input_digest: "b".repeat(64),
        instructions_digest: format!("{:x}", Sha256::digest(planned.instructions.as_bytes())),
    };
    let mut observed = Observation {
        actual: planned.clone(),
        output: "Result".into(),
        duration_ms: 10,
        cost_nano_usd: 0,
        events: vec![],
        complete: true,
        sandbox: Some(manifest.clone()),
        repository: None,
        document_digest: None,
    };
    assert!(observed.validate(&planned).is_ok());

    observed.sandbox.as_mut().unwrap().max_processes -= 1;
    assert!(observed.validate_readback().is_ok());
    assert!(observed.validate(&planned).is_err());
    observed.sandbox.as_mut().unwrap().max_processes = manifest.max_processes;
    observed.sandbox.as_mut().unwrap().instructions_digest = "c".repeat(64);
    assert!(observed.validate_readback().is_ok());
    assert!(observed.validate(&planned).is_err());
    observed.sandbox.as_mut().unwrap().runtime_digest = "invalid".into();
    assert!(observed.validate_readback().is_err());

    observed.sandbox = Some(manifest);
    observed.actual.timeout_ms = MAX_SAFE_INTEGER + 1;
    assert!(observed.validate_readback().is_err());
    observed.actual.timeout_ms = planned.timeout_ms;
    observed.duration_ms = MAX_SAFE_INTEGER + 1;
    assert!(observed.validate_readback().is_err());
}

#[test]
fn repository_and_document_receipts_bind_exactly_to_selected_inputs() {
    let mut planned = arm("baseline", "model-1");
    planned.revision = "1".repeat(40);
    planned.repository_digest = Some("a".repeat(64));
    planned.document_digest = Some("b".repeat(64));
    planned.network = "allowlisted".into();
    let check = RepositoryCheck {
        exit_code: 0,
        output: "é".repeat(2048),
    };
    let receipt = RepositoryReceipt {
        digest: planned.repository_digest.clone().unwrap(),
        revision: planned.revision.clone(),
        build: check.clone(),
        test: check,
    };
    let mut observed = Observation {
        actual: planned.clone(),
        output: "Result".into(),
        duration_ms: 10,
        cost_nano_usd: 0,
        events: vec![],
        complete: true,
        sandbox: None,
        repository: None,
        document_digest: None,
    };
    assert!(observed.validate(&planned).is_err());
    observed
        .document_digest
        .clone_from(&planned.document_digest);
    assert!(observed.validate(&planned).is_err());
    observed.repository = Some(receipt.clone());
    assert!(observed.validate(&planned).is_ok());
    assert!(observed.repository.as_ref().unwrap().checks_passed());

    observed.repository.as_mut().unwrap().test.exit_code = 1;
    assert!(observed.validate(&planned).is_ok());
    assert!(!observed.repository.as_ref().unwrap().checks_passed());
    observed.repository.as_mut().unwrap().test.exit_code = 0;
    observed.repository.as_mut().unwrap().build.exit_code = 255;
    assert!(observed.validate(&planned).is_ok());
    assert!(!observed.repository.as_ref().unwrap().checks_passed());
    observed.repository.as_mut().unwrap().test.exit_code = 256;
    assert!(observed.validate_readback().is_err());
    observed.repository = Some(receipt.clone());

    observed.repository.as_mut().unwrap().revision = "2".repeat(40);
    assert!(observed.validate_readback().is_ok());
    assert!(observed.validate(&planned).is_err());
    observed.repository = Some(receipt);
    observed.document_digest = Some("c".repeat(64));
    assert!(observed.validate_readback().is_ok());
    assert!(observed.validate(&planned).is_err());
    observed.document_digest = None;
    assert!(observed.validate(&planned).is_err());

    observed.repository.as_mut().unwrap().build.output.push('x');
    assert!(observed.validate_readback().is_err());
    observed.repository.as_mut().unwrap().build.output = "Unsafe\x1b".into();
    assert!(observed.validate_readback().is_err());
}
