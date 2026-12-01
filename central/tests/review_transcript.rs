use std::{env, time::Duration};

use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode, header},
    response::Response,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use http_body_util::BodyExt;
use pika_pi_central::Central;
use serde_json::{Value, json};
use tower::ServiceExt;

const ADMIN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const GRANT: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const DEVICE: &str = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
const OPERATOR: &str = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
const REVISION: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SESSION: &str = "10000000-0000-4000-8000-000000000001";
const DEVICE_URL: &str = "/v1/devices/review-transcript-device";
const REVIEW_URL: &str = "/v1/reviews/transcript-demo";
const MARKER: &str = "private worker conversation marker";

async fn request(app: &Router, method: &str, path: &str, token: &str, data: Value) -> Response {
    app.clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(data.to_string()))
                .unwrap(),
        )
        .await
        .unwrap()
}

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    token: &str,
    data: Value,
    expected: StatusCode,
) -> Value {
    let response = request(app, method, path, token, data).await;
    let actual = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(
        actual,
        expected,
        "{method} {path}: {}",
        String::from_utf8_lossy(&bytes)
    );
    if actual == StatusCode::OK {
        serde_json::from_slice(&bytes).unwrap()
    } else {
        Value::Null
    }
}

async fn device(
    app: &Router,
    method: &str,
    action: &str,
    data: Value,
    expected: StatusCode,
) -> Value {
    call(
        app,
        method,
        &format!("{DEVICE_URL}/{action}"),
        DEVICE,
        data,
        expected,
    )
    .await
}

fn completion(assignment: &Value, mut output: Value) -> Value {
    let artifact = &assignment["job"]["input"]["artifact"];
    let input: Value = serde_json::from_slice(
        &STANDARD
            .decode(artifact["content_base64"].as_str().unwrap())
            .unwrap(),
    )
    .unwrap();
    output["span"] = json!({"spanId":"5555555555555555", "traceId":input["traceId"]});
    output["artifactSha256"] = artifact["sha256"].clone();
    output["revision"] = json!(REVISION);
    output["sessionId"] = json!(SESSION);
    json!({"key":assignment["key"], "result":{"state":"succeeded","output":output}})
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn accepted_review_conversation_is_private_and_bound_to_its_published_attempt() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_review_swarm(
            r#"
[workflows.transcript]
coordinator = "orchestrator"
workers = [{ slot = "behavior", agent = "correctness" }]
concurrency = 1
aggregation = "review-findings"
recordWorkerTranscripts = true
"#,
        )
        .unwrap();
    let app = service.router();
    call(
        &app,
        "PUT",
        "/v1/projects/transcript-project",
        ADMIN,
        json!({"name":"Transcript project"}),
        StatusCode::CREATED,
    )
    .await;
    call(&app, "PUT", "/v1/admin/devices/review-transcript-device", ADMIN,
        json!({"enrollment_token":GRANT,"projects":["transcript-project"],"profiles":["orchestrator","correctness"],"capacity":1}),
        StatusCode::CREATED).await;
    call(
        &app,
        "POST",
        &format!("{DEVICE_URL}/enroll"),
        GRANT,
        json!({"credential":DEVICE}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(&app, "POST", "/v1/reviews", ADMIN, json!({
        "id":"transcript-demo","project":"transcript-project","workflow":"transcript","revision":REVISION,"prompt":"Review change.",
        "patch":"diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n"
    }), StatusCode::CREATED).await;
    service.advance_reviews().await.unwrap();

    let lead = device(
        &app,
        "POST",
        "claim",
        json!({"worker":"lead","profiles":["orchestrator"],"capacity":1}),
        StatusCode::OK,
    )
    .await;
    let transcript = json!({"version":1,"messages":[{"role":"user","text":"Review change."},{"role":"assistant","text":MARKER}]});
    let save =
        |lease: &Value| json!({"key":lease["key"],"sessionId":SESSION,"transcript":transcript});
    device(
        &app,
        "PUT",
        "review-transcripts",
        save(&lead),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    device(
        &app,
        "POST",
        "complete",
        completion(
            &lead,
            json!({"actions":[{
                "type":"swarm","workflow":"transcript","workers":[{
                    "slot":"behavior","scope":"Check behavior.","evidence":"Return the evidence.",
                    "verification":"Check the patch."
                }]
            }]}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();

    let worker = json!({"worker":"reviewer","profiles":["correctness"],"capacity":1});
    device(
        &app,
        "POST",
        "claim",
        worker.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    let mut supported = worker;
    supported["profile_capabilities"] = json!({"correctness":["review.transcript"]});
    let expired = device(&app, "POST", "claim", supported.clone(), StatusCode::OK).await;
    assert_eq!(
        expired["job"]["required_capabilities"],
        json!(["review.transcript"])
    );
    device(
        &app,
        "PUT",
        "review-transcripts",
        save(&expired),
        StatusCode::NO_CONTENT,
    )
    .await;
    let database = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query("UPDATE pika_queue_attempts SET expires_at=clock_timestamp() WHERE job_id=$1 AND generation=1")
        .bind(expired["key"]["job"].as_str().unwrap()).execute(&database).await.unwrap();
    assert_eq!(service.reap_expired().await.unwrap(), 1);
    device(
        &app,
        "PUT",
        "review-transcripts",
        save(&expired),
        StatusCode::CONFLICT,
    )
    .await;

    let claimed = device(&app, "POST", "claim", supported, StatusCode::OK).await;
    assert_eq!(claimed["key"]["generation"], 2);
    let read = format!("{REVIEW_URL}/transcripts/behavior/2");
    let mut malformed = save(&claimed);
    malformed["transcript"]["messages"][0]["toolResult"] = json!({"raw":"private"});
    device(
        &app,
        "PUT",
        "review-transcripts",
        malformed,
        StatusCode::UNPROCESSABLE_ENTITY,
    )
    .await;
    let mut oversized = save(&claimed);
    oversized["transcript"]["messages"][0]["text"] = json!("x".repeat(24 * 1024 + 1));
    device(
        &app,
        "PUT",
        "review-transcripts",
        oversized,
        StatusCode::BAD_REQUEST,
    )
    .await;
    for _ in 0..2 {
        device(
            &app,
            "PUT",
            "review-transcripts",
            save(&claimed),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    let mut changed = save(&claimed);
    changed["transcript"]["messages"][0]["text"] = json!("changed content");
    device(
        &app,
        "PUT",
        "review-transcripts",
        changed,
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &app,
        "GET",
        &read,
        ADMIN,
        Value::Null,
        StatusCode::NOT_FOUND,
    )
    .await;

    device(&app, "POST", "complete", completion(&claimed, json!({"report":{
        "profile":"correctness","evidence":[{"file":"file","line":1,"evidence":"new"}],"findings":[]
    }})), StatusCode::NO_CONTENT).await;
    call(
        &app,
        "GET",
        &read,
        ADMIN,
        Value::Null,
        StatusCode::NOT_FOUND,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let detail = call(&app, "GET", REVIEW_URL, ADMIN, Value::Null, StatusCode::OK).await;
    let attempts = &detail["stages"]["behavior"]["attempts"];
    assert_eq!(detail["stages"]["behavior"]["reportVerdict"], "accepted");
    assert!(attempts[0].get("transcriptAvailable").is_none());
    assert_eq!(attempts[1]["transcriptAvailable"], true);
    assert!(!detail.to_string().contains(MARKER));

    let restarted = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let assets = env::temp_dir().join(format!("pika-transcript-workspace-{}", std::process::id()));
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(assets.join("central.html"), "<title>Workspace</title>").unwrap();
    let app = restarted
        .with_workspace_ui(&assets, OPERATOR)
        .unwrap()
        .router();
    call(
        &app,
        "GET",
        &format!("{REVIEW_URL}/transcripts/behavior/1"),
        ADMIN,
        Value::Null,
        StatusCode::NOT_FOUND,
    )
    .await;
    call(
        &app,
        "GET",
        &read,
        DEVICE,
        Value::Null,
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "GET",
        &read,
        OPERATOR,
        Value::Null,
        StatusCode::NOT_FOUND,
    )
    .await;
    let response = request(&app, "GET", &read, ADMIN, Value::Null).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let conversation = json!({"sessionId":SESSION,"transcript":transcript});
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap(),
        conversation
    );
    call(
        &app,
        "PUT",
        "/v1/projects/transcript-project/issues/review-issue",
        ADMIN,
        json!({"title":"Review issue","description":"Check the change.","criteria":"Review the evidence."}),
        StatusCode::CREATED,
    )
    .await;
    sqlx::query(
        "UPDATE pika_review_workflows SET request=request || '{\"issueId\":\"review-issue\"}' WHERE id='transcript-demo'",
    )
    .execute(&database)
    .await
    .unwrap();
    assert_eq!(
        call(&app, "GET", &read, OPERATOR, Value::Null, StatusCode::OK).await,
        conversation
    );
    std::fs::remove_dir_all(assets).unwrap();
}
