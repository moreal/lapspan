use std::{env, path::Path, time::Duration};

use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode},
};
use http_body_util::BodyExt;
use lapspan_central::Central;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tower::ServiceExt;

const ADMIN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const OPERATOR: &str = "1212121212121212121212121212121212121212121212121212121212121212";
const PROJECT: &str = "research-http";
const RESEARCH: &str = "/v1/projects/research-http/research";
const FOREIGN_RESEARCH: &str = "/v1/projects/research-http-other/research";
const BASELINE: &str = "fixture-baseline";
const CANDIDATE: &str = "fixture-candidate";
const SNAPSHOT: &str = "observed: 2 green reports, 1 unresolved failure";
const EXPECTED: &str = "PRIVATE_ORACLE: Surface the unresolved failure.";

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in LAPSPAN_CENTRAL_TEST_DATABASE"]
async fn research_registers_scores_and_rolls_back_a_loop_experiment() {
    let url = env::var("LAPSPAN_CENTRAL_TEST_DATABASE").unwrap();
    let service = open(&url).await;
    let app = service.router();
    for project in [PROJECT, "research-http-other"] {
        call(
            &app,
            "PUT",
            &format!("/v1/projects/{project}"),
            OPERATOR,
            json!({"name":project}),
            StatusCode::CREATED,
        )
        .await;
    }
    let builder = Device::enroll(
        &app,
        "research-builder",
        PROJECT,
        &["propose", "trial"],
        "13",
        "14",
    )
    .await;
    let tester = Device::enroll(
        &app,
        "research-tester",
        PROJECT,
        &["seal", "score"],
        "15",
        "16",
    )
    .await;
    let reviewer = Device::enroll(
        &app,
        "research-reviewer",
        PROJECT,
        &["review", "decide"],
        "17",
        "18",
    )
    .await;
    let foreign = Device::enroll(
        &app,
        "research-foreign",
        "research-http-other",
        &["propose"],
        "19",
        "20",
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/admin/devices/research-mixed-roles",
        ADMIN,
        json!({"enrollment_token":"21".repeat(32),"projects":[PROJECT],
            "profiles":["research-trial","research-score"],"capacity":1}),
        StatusCode::BAD_REQUEST,
    )
    .await;
    call(
        &app,
        "GET",
        RESEARCH,
        &foreign.credential,
        Value::Null,
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "POST",
        RESEARCH,
        &builder.credential,
        json!({"kind":"policy","autoRegister":true,"capNanoUsd":1}),
        StatusCode::UNAUTHORIZED,
    )
    .await;

    let empty = read(&app).await;
    assert_eq!(empty["sessions"], json!([]));
    assert_eq!(empty["autoRegister"], false);
    let cases = command(
        &app,
        json!({"kind":"evalSet","name":"Frozen report",
        "cases":[{"id":"report","input":"What should Loop investigate?",
                  "snapshot":SNAPSHOT,"expected":EXPECTED}]}),
    )
    .await;
    let eval_set = &cases["evalSets"][0];
    assert_eq!(eval_set["cases"][0]["snapshot"], SNAPSHOT);
    assert!(!eval_set.to_string().contains(EXPECTED));
    assert_digest(&eval_set["digest"]);

    let created = command(
        &app,
        json!({"kind":"createSession","title":"Improve triage","subject":"loop",
        "text":"How should Loop handle inconsistent reports?"}),
    )
    .await;
    let id = &created["sessions"][0]["id"];
    let initial_revision = &created["sessions"][0]["revision"];
    service.advance_research().await.unwrap();
    foreign
        .claim_with(&app, "propose", true, StatusCode::NO_CONTENT)
        .await;
    builder
        .claim_with(&app, "propose", false, StatusCode::NO_CONTENT)
        .await;
    let obsolete = builder.claim(&app, "propose").await;
    assert_eq!(
        input(&obsolete)["evalSets"],
        json!([{"id":eval_set["id"],"name":eval_set["name"]}])
    );
    assert!(!input(&obsolete).to_string().contains(EXPECTED));

    let turn = json!({"kind":"turn","sessionId":id,"text":"Evaluate the report fixture.","nonce":"follow-up","revision":initial_revision});
    let asked = command(&app, turn.clone()).await;
    assert_eq!(asked, command(&app, turn).await);
    builder
        .finish(&app, &obsolete, json!({"text":"Obsolete proposal."}))
        .await;
    service.advance_research().await.unwrap();
    let proposal = builder.claim(&app, "propose").await;
    assert_ne!(
        input(&proposal)["planDigest"],
        input(&obsolete)["planDigest"]
    );
    assert_eq!(input(&proposal)["turns"].as_array().unwrap().len(), 2);
    assert_eq!(
        input(&proposal)["turns"][1]["text"],
        "Evaluate the report fixture."
    );
    builder
        .finish(
            &app,
            &proposal,
            json!({"text":"Compare both model versions on the frozen report."}),
        )
        .await;
    service.advance_research().await.unwrap();
    let proposed = read(&app).await;
    let session = &proposed["sessions"][0];
    assert_eq!(session["turns"][2]["role"], "loop");
    assert_eq!(
        session["turns"][2]["text"],
        "Compare both model versions on the frozen report."
    );
    assert!(!session.to_string().contains("Obsolete proposal"));

    let original_plan = plan(&eval_set["id"]);
    let first_plan = command(
        &app,
        json!({"kind":"plan","sessionId":id,"revision":session["revision"],"plan":original_plan}),
    )
    .await;
    let first_revision = &first_plan["sessions"][0]["revision"];
    command(
        &app,
        json!({"kind":"submit","sessionId":id,"revision":first_revision}),
    )
    .await;
    service.advance_research().await.unwrap();
    let obsolete_seal = tester.claim(&app, "seal").await;
    let obsolete_review = reviewer.claim(&app, "review").await;
    let mut final_plan = original_plan;
    final_plan["criteria"] = json!("Identify the unresolved failure in the frozen report.");
    let edited = command(
        &app,
        json!({"kind":"plan","sessionId":id,"revision":first_revision,"plan":final_plan}),
    )
    .await;
    let revision = &edited["sessions"][0]["revision"];
    assert_ne!(revision, first_revision);
    let session = id.as_str().unwrap();
    assert_eq!(edited["nextSteps"][session], "submit_plan");
    call(
        &app,
        "POST",
        RESEARCH,
        OPERATOR,
        json!({"kind":"submit","sessionId":id,"revision":first_revision}),
        StatusCode::CONFLICT,
    )
    .await;
    tester.finish(&app, &obsolete_seal, approval()).await;
    reviewer.finish(&app, &obsolete_review, approval()).await;
    service.advance_research().await.unwrap();
    let stale = read(&app).await;
    assert_eq!(stale["experiments"], json!([]));
    assert_eq!(stale["sessions"][0]["plan"], final_plan);
    let other = call(
        &app,
        "GET",
        FOREIGN_RESEARCH,
        OPERATOR,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(other["sessions"], json!([]));
    assert_eq!(other["evalSets"], json!([]));

    let submit = json!({"kind":"submit","sessionId":id,"revision":revision});
    tokio::join!(command(&app, submit.clone()), command(&app, submit.clone()));
    let replica = open(&url).await;
    tokio::try_join!(service.advance_research(), replica.advance_research()).unwrap();
    let seal = tester.claim(&app, "seal").await;
    assert_eq!(input(&seal)["cases"][0]["expected"], EXPECTED);
    assert_ne!(
        input(&seal)["planDigest"],
        input(&obsolete_seal)["planDigest"]
    );
    tester.finish(&app, &seal, approval()).await;
    replica.advance_research().await.unwrap();
    assert_eq!(read(&app).await["experiments"], json!([]));
    let review = reviewer.claim(&app, "review").await;
    assert_eq!(input(&review)["evalSetDigest"], eval_set["digest"]);
    assert_eq!(input(&review)["planDigest"], input(&seal)["planDigest"]);
    assert!(!input(&review).to_string().contains(EXPECTED));
    tester
        .finish_with(&app, &review, approval(), StatusCode::UNAUTHORIZED)
        .await;
    reviewer.finish(&app, &review, approval()).await;
    reviewer.finish(&app, &review, approval()).await;
    tokio::try_join!(replica.advance_research(), service.advance_research()).unwrap();
    service.advance_research().await.unwrap();

    let registered = command(&app, submit.clone()).await;
    assert_eq!(registered["sessions"][0]["status"], "registered");
    assert_eq!(registered["nextSteps"], json!({}));
    let experiment = &registered["experiments"][0];
    let experiment_id = &experiment["id"];
    assert_eq!(registered["experiments"].as_array().unwrap().len(), 1);
    assert_eq!(experiment["planDigest"], input(&review)["planDigest"]);
    assert_eq!(experiment["revision"], *revision);
    assert_eq!(experiment["plan"], final_plan);
    assert_eq!(experiment["trials"].as_array().unwrap().len(), 4);
    tester
        .claim_with(&app, "seal", true, StatusCode::NO_CONTENT)
        .await;
    reviewer
        .claim_with(&app, "review", true, StatusCode::NO_CONTENT)
        .await;

    install_model_rates(&app).await;
    for _ in 0..4 {
        let trial = builder.claim(&app, "trial").await;
        assert_eq!(input(&trial)["task"], eval_set["cases"][0]);
        assert!(!input(&trial).to_string().contains(EXPECTED));
        assert!(input(&trial)["plan"].is_null());
        assert_eq!(input(&trial)["planDigest"], experiment["planDigest"]);
        assert_eq!(input(&trial)["sandboxTimeoutMs"], 5000);
        assert_eq!(
            input(&trial)["sandboxResources"],
            json!({"cpuPercent":100,"memoryBytes":134217728,"maxProcesses":128})
        );
        builder.bill(&app, &trial).await;
        let output = if input(&trial)["arm"]["id"] == "candidate" {
            "Investigate the unresolved failure."
        } else {
            "All reports are green."
        };
        builder
            .finish(&app, &trial, observation(&trial, output))
            .await;
        replica.advance_research().await.unwrap();
    }
    builder
        .claim_with(&app, "trial", true, StatusCode::NO_CONTENT)
        .await;
    replica.advance_research().await.unwrap();
    for _ in 0..4 {
        let score = tester.claim(&app, "score").await;
        assert_eq!(input(&score)["expected"], EXPECTED);
        assert_eq!(input(&score)["criteria"], final_plan["criteria"]);
        assert_eq!(input(&score)["planDigest"], experiment["planDigest"]);
        let passed = input(&score)["output"] == "Investigate the unresolved failure.";
        tester.finish(&app, &score, json!({"passed":passed,"reason": if passed { "Reports the failure." } else { "Omits the failure." }})).await;
        service.advance_research().await.unwrap();
    }
    tester
        .claim_with(&app, "score", true, StatusCode::NO_CONTENT)
        .await;
    service.advance_research().await.unwrap();
    let decision = reviewer.claim(&app, "decide").await;
    assert_digest(&input(&decision)["evidenceDigest"]);
    assert!(!input(&decision).to_string().contains(EXPECTED));
    let results = input(&decision)["results"].as_array().unwrap();
    assert_eq!(results.len(), 4);
    for repetition in [1, 2] {
        for (arm, passed) in [("baseline", false), ("candidate", true)] {
            assert!(results.iter().any(|row| row["caseId"] == "report"
                && row["armId"] == arm
                && row["repetition"] == repetition
                && row["passed"] == passed));
        }
    }
    assert!(read(&app).await["activeLoopVersion"].is_null());
    reviewer.finish(&app, &decision, json!({"decision":"adopt","summary":"The candidate passed both repetitions.","candidateArmId":"candidate"})).await;
    service.advance_research().await.unwrap();

    let completed = command(&app, submit).await;
    let applied = &completed["experiments"][0];
    assert_eq!(completed["experiments"].as_array().unwrap().len(), 1);
    assert_eq!(applied["status"], "completed");
    assert_eq!(applied["finding"]["decision"], "adopt");
    assert_eq!(
        applied["finding"]["evidenceDigest"],
        input(&decision)["evidenceDigest"]
    );
    assert_eq!(
        applied["appliedVersion"],
        format!("{}/candidate", experiment_id.as_str().unwrap())
    );
    assert_eq!(completed["activeLoopVersion"], applied["appliedVersion"]);
    for trial in applied["trials"].as_array().unwrap() {
        let candidate = trial["armId"] == "candidate";
        assert_eq!(trial["passed"], candidate);
        assert_eq!(trial["status"], if candidate { "passed" } else { "failed" });
        assert_eq!(
            trial["observation"]["actual"],
            final_plan["arms"][usize::from(candidate)]
        );
        assert_eq!(trial["observation"]["costNanoUsd"], 70);
    }
    assert!(!completed.to_string().contains(EXPECTED));
    assert_eq!(read(&replica.router()).await, completed);

    ask_loop(&app, &replica, &builder, &final_plan["arms"][1]).await;
    let rolled_back = command(
        &app,
        json!({"kind":"rollback","experimentId":experiment_id}),
    )
    .await;
    assert!(rolled_back["activeLoopVersion"].is_null());
    assert_eq!(rolled_back["experiments"][0]["status"], "rolled_back");
    assert!(rolled_back["experiments"][0]["appliedVersion"].is_null());
    assert_eq!(rolled_back["experiments"][0]["finding"], applied["finding"]);
    assert_eq!(rolled_back["experiments"][0]["trials"], applied["trials"]);
    ask_loop(&app, &replica, &builder, &Value::Null).await;

    verify_repository_trial(
        &app,
        &service,
        &builder,
        &tester,
        &reviewer,
        &eval_set["id"],
    )
    .await;
}

async fn verify_repository_trial(
    app: &Router,
    service: &Central,
    builder: &Device,
    tester: &Device,
    reviewer: &Device,
    set: &Value,
) {
    let revision = "f".repeat(40);
    let repository = hash("frozen-archive");
    let doc = hash("public-doc");
    let sessions=command(app,json!({"kind":"createSession","title":"Test an immutable build","subject":"implementation","text":"Run the build and check the result."})).await;
    let id = &sessions["sessions"].as_array().unwrap().last().unwrap()["id"];
    let mut recipe = plan(set);
    recipe["subject"] = json!("implementation");
    recipe["repetitions"] = json!(1);
    for arm in recipe["arms"].as_array_mut().unwrap() {
        arm["revision"] = json!(revision);
        arm["repositoryDigest"] = json!(repository);
        arm["documentDigest"] = json!(doc);
        arm["network"] = json!("allowlisted");
    }
    command(
        app,
        json!({"kind":"plan","sessionId":id,"revision":0,"plan":recipe}),
    )
    .await;
    command(app, json!({"kind":"submit","sessionId":id,"revision":1})).await;
    service.advance_research().await.unwrap();
    for (actor, stage) in [(tester, "seal"), (reviewer, "review")] {
        actor
            .finish(app, &actor.claim(app, stage).await, approval())
            .await;
    }
    service.advance_research().await.unwrap();
    service.advance_research().await.unwrap();
    builder
        .claim_with(app, "trial", true, StatusCode::NO_CONTENT)
        .await;
    let pins = [
        format!(
            "research.repo.{}",
            &hash(&format!("{PROJECT}\n{revision}\n{repository}"))[..48]
        ),
        format!("research.doc.{}", &hash(&format!("{PROJECT}\n{doc}"))[..48]),
    ];
    for _ in 0..2 {
        let lease = builder
            .claim_pinned(app, "trial", true, StatusCode::OK, &pins)
            .await;
        let task = &input(&lease)["task"];
        assert!(task.get("snapshot").is_none());
        builder.bill(app, &lease).await;
        let mut receipt = observation(&lease, "Build verification");
        let obs = &mut receipt["observation"];
        obs["sandbox"]["inputDigest"] = json!(hash(&json!({"input":task["input"]}).to_string()));
        obs["sandbox"]["network"] = json!("allowlisted");
        obs["documentDigest"] = json!(doc);
        let pass = input(&lease)["arm"]["id"] == "baseline";
        obs["repository"] = json!({"revision":revision,"digest":repository,
            "build":{"exitCode":0,"output":"Built"},
            "test":{"exitCode":if pass {0}else{1},"output":"Checked"}});
        builder.finish(app, &lease, receipt).await;
    }
    service.advance_research().await.unwrap();
    service.advance_research().await.unwrap();
    let score = tester.claim(app, "score").await;
    assert!(input(&score)["task"].get("snapshot").is_none());
    tester
        .finish(app, &score, json!({"passed":true,"reason":"Confirmed"}))
        .await;
    service.advance_research().await.unwrap();
    service.advance_research().await.unwrap();
    tester
        .claim_with(app, "score", true, StatusCode::NO_CONTENT)
        .await;
    let decision = reviewer.claim(app, "decide").await;
    for row in input(&decision)["results"].as_array().unwrap() {
        assert_eq!(row["passed"], row["armId"] == "baseline");
    }
    reviewer
        .finish(
            app,
            &decision,
            json!({"decision":"reject","summary":"Candidate tests failed."}),
        )
        .await;
    service.advance_research().await.unwrap();
    let state = read(app).await;
    let result = state["experiments"].as_array().unwrap().last().unwrap();
    assert_eq!(result["finding"]["decision"], "reject");
    assert_eq!(result["trials"][0]["observation"]["documentDigest"], doc);
    assert!(!state.to_string().contains(EXPECTED));
}

async fn open(url: &str) -> Central {
    Central::connect(url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_workspace_ui(
            &Path::new(env!("CARGO_MANIFEST_DIR")).join("../web"),
            OPERATOR,
        )
        .unwrap()
}

async fn ask_loop(app: &Router, service: &Central, device: &Device, expected_arm: &Value) {
    command(
        app,
        json!({"kind":"createSession","title":"Use the active Loop","subject":"loop",
        "text":"Which report should I read?"}),
    )
    .await;
    service.advance_research().await.unwrap();
    let next = device.claim(app, "propose").await;
    assert_eq!(&input(&next)["loopArm"], expected_arm);
    device
        .finish(
            app,
            &next,
            json!({"text":"Read the unresolved failure report."}),
        )
        .await;
    service.advance_research().await.unwrap();
}

fn plan(eval_set: &Value) -> Value {
    let arm = |id, model| {
        json!({"id":id,"model":model,"skill":"triage-v1","revision":hash(SNAPSHOT),
        "instructions":"Use the frozen report.","network":"none","memoryMiB":128,"timeoutMs":5000})
    };
    json!({"question":"Does the candidate surface overlooked failures?","subject":"loop","evalSetId":eval_set,
        "arms":[arm("baseline", BASELINE),arm("candidate", CANDIDATE)],"repetitions":2,
        "criteria":"Report actionable failures.","capNanoUsd":100000})
}

fn approval() -> Value {
    json!({"approved":true,"reason":"The frozen task can compare the two model versions."})
}

fn observation(lease: &Value, output: &str) -> Value {
    let task = &input(lease)["task"];
    let arm = &input(lease)["arm"];
    json!({"observation":{"actual":arm,"output":output,"durationMs":40,"costNanoUsd":999,
        "events":[{"name":"complete_project_turn"}],"complete":true,
        "sandbox":{"network":"none","workspace":"ephemeral","cpuPercent":100,
        "memoryBytes":134217728,"maxProcesses":128,"timeoutMs":5000,
        "runtimeDigest":hash("runtime"),"modelProvider":"research-fixture","modelVersion":"v1",
        "inputDigest":hash(&json!({"input":task["input"],"snapshot":task["snapshot"]}).to_string()),
        "instructionsDigest":hash(arm["instructions"].as_str().unwrap())}}})
}

async fn install_model_rates(app: &Router) {
    for model in [BASELINE, CANDIDATE] {
        call(app, "PUT", "/v1/admin/model-rates", ADMIN, json!({"provider":"research-fixture","model":model,
            "version":"v1","nanoUsdPerToken":{"input":10,"output":20,"cacheRead":0,"cacheWrite":0}}),
            StatusCode::NO_CONTENT).await;
    }
}

fn input(lease: &Value) -> &Value {
    &lease["job"]["input"]
}

fn hash(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

fn assert_digest(value: &Value) {
    let value = value.as_str().unwrap();
    assert_eq!(value.len(), 64);
    assert!(
        value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    );
}

struct Device {
    id: &'static str,
    credential: String,
}

impl Device {
    async fn enroll(
        app: &Router,
        id: &'static str,
        project: &str,
        stages: &[&str],
        enrollment: &str,
        credential: &str,
    ) -> Self {
        let enrollment = enrollment.repeat(32);
        let credential = credential.repeat(32);
        let profiles: Vec<_> = stages
            .iter()
            .map(|stage| format!("research-{stage}"))
            .collect();
        call(app, "PUT", &format!("/v1/admin/devices/{id}"), ADMIN,
            json!({"enrollment_token":enrollment,"projects":[project],"profiles":profiles,"capacity":1}),
            StatusCode::CREATED).await;
        call(
            app,
            "POST",
            &format!("/v1/devices/{id}/enroll"),
            &enrollment,
            json!({"credential":credential}),
            StatusCode::NO_CONTENT,
        )
        .await;
        Self { id, credential }
    }

    async fn claim(&self, app: &Router, stage: &str) -> Value {
        self.claim_with(app, stage, true, StatusCode::OK).await
    }

    async fn claim_with(
        &self,
        app: &Router,
        stage: &str,
        capable: bool,
        status: StatusCode,
    ) -> Value {
        self.claim_pinned(app, stage, capable, status, &[]).await
    }

    async fn claim_pinned(
        &self,
        app: &Router,
        stage: &str,
        capable: bool,
        status: StatusCode,
        pins: &[String],
    ) -> Value {
        let profile = format!("research-{stage}");
        let capabilities = if capable {
            let mut labels: Vec<String> = [
                "sandbox.bubblewrap",
                "model.broker",
                "limit.cpu",
                "limit.memory",
                "limit.processes",
                "sandbox.attempt-resources",
                "sandbox.attempt-timeout",
            ]
            .map(str::to_owned)
            .into();
            labels.extend_from_slice(pins);
            labels.push(format!("research.{stage}"));
            for model in [BASELINE, CANDIDATE] {
                labels.push(format!("model.research.{}", &hash(model)[..48]));
            }
            labels
        } else {
            Vec::new()
        };
        let lease = call(app, "POST", &format!("/v1/devices/{}/claim", self.id), &self.credential,
            json!({"worker":"research-worker","profiles":[profile],"capacity":1,"profile_capabilities":{(profile.as_str()):capabilities}}), status).await;
        if status == StatusCode::OK {
            assert_eq!(lease["job"]["project"], PROJECT);
            assert_eq!(lease["job"]["profile"], profile);
            assert_eq!(lease["key"]["device"], self.id);
            assert_eq!(input(&lease)["jobId"], lease["job"]["id"]);
            assert_eq!(input(&lease)["kind"], "research");
            assert_eq!(input(&lease)["stage"], stage);
            assert_eq!(input(&lease)["project"], PROJECT);
            assert_digest(&input(&lease)["planDigest"]);
        }
        lease
    }

    async fn finish(&self, app: &Router, lease: &Value, output: Value) {
        self.finish_with(app, lease, output, StatusCode::NO_CONTENT)
            .await;
    }

    async fn finish_with(
        &self,
        app: &Router,
        lease: &Value,
        mut output: Value,
        status: StatusCode,
    ) {
        output["stage"] = input(lease)["stage"].clone();
        output["planDigest"] = input(lease)["planDigest"].clone();
        call(
            app,
            "POST",
            &format!("/v1/devices/{}/complete", self.id),
            &self.credential,
            json!({"key":lease["key"],"result":{"state":"succeeded","output":output}}),
            status,
        )
        .await;
    }

    async fn bill(&self, app: &Router, lease: &Value) {
        let key = &lease["key"];
        let id = key["job"].as_str().unwrap();
        let path = format!(
            "/v1/devices/{}/projects/{PROJECT}/model-requests/{id}",
            self.id
        );
        let usage = json!({"input":3,"output":2,"cacheRead":0,"cacheWrite":0});
        call(app, "PUT", &format!("{path}/reservation"), &self.credential,
            json!({"key":key,"provider":"research-fixture","model":input(lease)["arm"]["model"],"version":"v1",
                "estimate":usage}), StatusCode::NO_CONTENT).await;
        call(
            app,
            "PUT",
            &format!("{path}/settlement"),
            &self.credential,
            json!({"key":key,"usage":usage}),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
}

async fn read(app: &Router) -> Value {
    call(app, "GET", RESEARCH, OPERATOR, Value::Null, StatusCode::OK).await
}

async fn command(app: &Router, body: Value) -> Value {
    call(app, "POST", RESEARCH, OPERATOR, body, StatusCode::OK).await
}

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    token: &str,
    body: Value,
    status: StatusCode,
) -> Value {
    let request = Request::builder()
        .method(method)
        .uri(path)
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let actual = response.status();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(
        actual,
        status,
        "{method} {path}: {}",
        String::from_utf8_lossy(&body)
    );
    if body.is_empty() || !status.is_success() {
        Value::Null
    } else {
        serde_json::from_slice(&body).unwrap_or_else(|error| panic!("{method} {path}: {error}"))
    }
}
