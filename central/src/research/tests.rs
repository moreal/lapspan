use super::*;

#[test]
fn turns_are_idempotent_and_cannot_overwrite_a_new_revision() {
    let mut doc = Document::default();
    doc.apply(Command::CreateSession {
        title: "study".into(),
        subject: Subject::Loop,
        text: "compare versions".into(),
    })
    .unwrap();
    let id = doc.view.sessions[0].id.clone();
    let send = || Command::Turn {
        session_id: id.clone(),
        revision: 0,
        nonce: "nonce1".into(),
        text: "why".into(),
    };
    doc.apply(send()).unwrap();
    doc.apply(send()).unwrap();
    assert_eq!(doc.view.sessions[0].turns.len(), 2);
    doc.view.sessions[0].revision = 1;
    assert!(
        doc.apply(Command::Turn {
            session_id: id,
            revision: 0,
            nonce: "nonce2".into(),
            text: "stale".into()
        })
        .is_err()
    );
    assert!(!live(&doc, &doc.jobs[0]));
}

#[test]
fn hidden_expectations_are_never_returned_to_the_workspace() {
    let mut doc = Document::default();
    let cmd:Command=serde_json::from_value(json!({"kind":"evalSet","name":"example","cases":[{"id":"case","input":"hello","expected":"hidden-target"}]})).unwrap();
    doc.apply(cmd).unwrap();
    assert!(
        !serde_json::to_string(&doc.view)
            .unwrap()
            .contains("hidden-target")
    );
    assert_eq!(
        doc.expected.values().next().unwrap()["case"],
        "hidden-target"
    );
}

#[test]
fn saving_a_revision_preserves_the_entire_prior_draft() {
    let mut doc = Document::default();
    doc.apply(Command::CreateSession {
        title: "research".into(),
        subject: Subject::Loop,
        text: "test".into(),
    })
    .unwrap();
    let plan: Plan = serde_json::from_value(json!({
      "subject":"loop","question":"First question","evalSetId":"fixture","repetitions":1,
      "criteria":"no regression","capNanoUsd":2000,"arms":[]
    }))
    .unwrap();
    let session = &mut doc.view.sessions[0];
    session.plan = Some(plan.clone());
    session.revision = 1;
    session.digest = Some(digest(&plan));
    doc.archive_plans();
    doc.archive_plans();
    doc.view.sessions[0].plan.as_mut().unwrap().question = "Edited question".into();
    assert_eq!(doc.view.revisions.len(), 1);
    assert_eq!(doc.view.revisions[0].plan, plan);
}
