use std::{env, time::Duration};

use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode},
};
use http_body_util::BodyExt;
use pika_pi_central::Central;
use serde_json::{Value, json};
use tower::ServiceExt;

const ADMIN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const GRANT: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const DEVICE: &str = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
const OTHER: &str = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
const REPLACEMENT: &str = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn model_checkpoints_are_immutable_and_follow_only_a_live_replacement_lease() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    let database = sqlx::PgPool::connect(&url).await.unwrap();
    let project = "checkpoint-project";
    let original = "checkpoint-original";
    let replacement = "checkpoint-replacement";
    let original_credential = "d7".repeat(32);
    let replacement_credential = "d8".repeat(32);
    for (device_id, enrollment, credential) in [
        (original, "d5".repeat(32), &original_credential),
        (replacement, "d6".repeat(32), &replacement_credential),
    ] {
        call(
            &app,
            "PUT",
            &format!("/v1/admin/devices/{device_id}"),
            ADMIN,
            json!({"enrollment_token":enrollment,"projects":[project],"profiles":["orchestrator"],"capacity":2}),
            StatusCode::CREATED,
        )
        .await;
        call(
            &app,
            "POST",
            &format!("/v1/devices/{device_id}/enroll"),
            &enrollment,
            json!({"credential":credential}),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    call(
        &app,
        "PUT",
        &format!("/v1/projects/{project}"),
        ADMIN,
        json!({"name":"Checkpoint project"}),
        StatusCode::CREATED,
    )
    .await;
    let units = json!({"input":1,"output":1,"cacheRead":0,"cacheWrite":0});
    call(
        &app,
        "PUT",
        "/v1/admin/model-rates",
        ADMIN,
        json!({"provider":"checkpoint","model":"model","version":"v1","nanoUsdPerToken":units}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let review = |id: &str| json!({"id":id,"project":project,"revision":"a".repeat(40),"patch":"diff --git a/a b/a","prompt":"Review."});
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        review("checkpoint-one"),
        StatusCode::CREATED,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let worker = json!({"worker":"one","profiles":["orchestrator"],"capacity":2});
    let original_claim = format!("/v1/devices/{original}/claim");
    let key = call(
        &app,
        "POST",
        &original_claim,
        &original_credential,
        worker.clone(),
        StatusCode::OK,
    )
    .await["key"]
        .clone();
    let digest = "a".repeat(64);
    let endpoint = format!("/v1/devices/{original}/model-checkpoints/{digest}");
    let first_body = "ZGF0YTogW0RPTkVdCgo=";
    let submission = json!({"key":key,"modelRequestId":"settled","bodyBase64":first_body});
    call(
        &app,
        "POST",
        &endpoint,
        &original_credential,
        key.clone(),
        StatusCode::NOT_FOUND,
    )
    .await;
    call(
        &app,
        "POST",
        &endpoint,
        &replacement_credential,
        key.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let mut wrong_worker = key.clone();
    wrong_worker["worker"] = json!("another");
    call(
        &app,
        "POST",
        &endpoint,
        &original_credential,
        wrong_worker,
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &app,
        "PUT",
        &endpoint,
        &original_credential,
        submission.clone(),
        StatusCode::NOT_FOUND,
    )
    .await;
    let metering = format!("/v1/devices/{original}/projects/{project}/model-requests/settled");
    call(
        &app,
        "PUT",
        &format!("{metering}/reservation"),
        &original_credential,
        json!({"key":key,"provider":"checkpoint","model":"model","version":"v1","estimate":units}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!("{metering}/settlement"),
        &original_credential,
        json!({"key":key,"usage":null}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &endpoint,
        &original_credential,
        submission.clone(),
        StatusCode::NOT_FOUND,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!("{metering}/settlement"),
        &original_credential,
        json!({"key":key,"usage":units}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let mut malformed = submission.clone();
    malformed["bodyBase64"] = json!("YQ");
    call(
        &app,
        "PUT",
        &endpoint,
        &original_credential,
        malformed,
        StatusCode::BAD_REQUEST,
    )
    .await;
    for _ in 0..2 {
        call(
            &app,
            "PUT",
            &endpoint,
            &original_credential,
            submission.clone(),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    let mut differing = submission.clone();
    differing["bodyBase64"] = json!("YQ==");
    call(
        &app,
        "PUT",
        &endpoint,
        &original_credential,
        differing,
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!(
            "/v1/devices/{original}/model-checkpoints/{}",
            "b".repeat(64)
        ),
        &original_credential,
        submission.clone(),
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &app,
        "POST",
        &endpoint,
        &original_credential,
        key.clone(),
        StatusCode::NOT_FOUND,
    )
    .await;

    let job = key["job"].as_str().unwrap();
    sqlx::query("UPDATE pika_queue_attempts SET expires_at = clock_timestamp() WHERE job_id = $1")
        .bind(job)
        .execute(&database)
        .await
        .unwrap();
    call(
        &app,
        "POST",
        &endpoint,
        &original_credential,
        key.clone(),
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &app,
        "PUT",
        &endpoint,
        &original_credential,
        submission,
        StatusCode::CONFLICT,
    )
    .await;
    service.reap_expired().await.unwrap();
    drop(app);
    drop(service);

    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    let next = call(
        &app,
        "POST",
        &format!("/v1/devices/{replacement}/claim"),
        &replacement_credential,
        worker.clone(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(next["key"]["job"], job);
    assert_eq!(next["key"]["generation"], 2);
    let replacement_endpoint = format!("/v1/devices/{replacement}/model-checkpoints/{digest}");
    let checkpoint = call(
        &app,
        "POST",
        &replacement_endpoint,
        &replacement_credential,
        next["key"].clone(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(checkpoint, json!({"bodyBase64":first_body,"generation":1}));
    call(
        &app,
        "PUT",
        &replacement_endpoint,
        &replacement_credential,
        json!({"key":next["key"],"modelRequestId":"settled","bodyBase64":first_body}),
        StatusCode::NOT_FOUND,
    )
    .await;
    for (projects, profiles) in [
        (vec![project], vec!["tests"]),
        (vec!["other-project"], vec!["orchestrator"]),
    ] {
        sqlx::query("UPDATE pika_device_registry SET projects = $2, profiles = $3 WHERE id = $1")
            .bind(replacement)
            .bind(projects)
            .bind(profiles)
            .execute(&database)
            .await
            .unwrap();
        call(
            &app,
            "POST",
            &replacement_endpoint,
            &replacement_credential,
            next["key"].clone(),
            StatusCode::UNAUTHORIZED,
        )
        .await;
    }
    sqlx::query("UPDATE pika_device_registry SET projects = ARRAY[$2], profiles = ARRAY['orchestrator'] WHERE id = $1")
        .bind(replacement)
        .bind(project)
        .execute(&database)
        .await
        .unwrap();
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        review("checkpoint-two"),
        StatusCode::CREATED,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let other = call(
        &app,
        "POST",
        &original_claim,
        &original_credential,
        worker.clone(),
        StatusCode::OK,
    )
    .await;
    assert_ne!(other["key"]["job"], job);
    call(
        &app,
        "POST",
        &endpoint,
        &original_credential,
        other["key"].clone(),
        StatusCode::NOT_FOUND,
    )
    .await;
    call(
        &app,
        "POST",
        "/v1/jobs",
        ADMIN,
        json!({"id":"checkpoint-direct","project":project,"profile":"orchestrator","input":{},"max_attempts":1}),
        StatusCode::CREATED,
    )
    .await;
    let direct = call(
        &app,
        "POST",
        &original_claim,
        &original_credential,
        json!({"worker":"two","profiles":["orchestrator"],"capacity":2}),
        StatusCode::OK,
    )
    .await;
    assert_eq!(direct["key"]["job"], "checkpoint-direct");
    call(
        &app,
        "POST",
        &endpoint,
        &original_credential,
        direct["key"].clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;

    sqlx::query(
        "UPDATE pika_model_checkpoints SET expires_at = clock_timestamp() WHERE job_id = $1",
    )
    .bind(job)
    .execute(&database)
    .await
    .unwrap();
    call(
        &app,
        "POST",
        &replacement_endpoint,
        &replacement_credential,
        next["key"].clone(),
        StatusCode::NOT_FOUND,
    )
    .await;
    service.prune_model_checkpoints().await.unwrap();
    let remaining: i64 =
        sqlx::query_scalar("SELECT count(*) FROM pika_model_checkpoints WHERE job_id = $1")
            .bind(job)
            .fetch_one(&database)
            .await
            .unwrap();
    assert_eq!(remaining, 0);
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn budget_holds_review_until_a_reservation_settles() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    let project = "/v1/projects/hold-review";
    let claim = "/v1/devices/hold-device/claim";
    let complete = "/v1/devices/hold-device/complete";
    let review = "/v1/reviews/budget-held";
    let grant = "12".repeat(32);
    let device = "34".repeat(32);
    let rate = json!({"provider":"hold","model":"model","version":"v1",
        "nanoUsdPerToken":{"input":10,"output":20,"cacheRead":0,"cacheWrite":0}});
    let estimate = |input, output| {
        json!({"provider":"hold","model":"model","version":"v1",
        "estimate":{"input":input,"output":output,"cacheRead":0,"cacheWrite":0}})
    };
    let worker = json!({"worker":"one","profiles":["orchestrator"],"capacity":1});

    call(
        &app,
        "PUT",
        project,
        ADMIN,
        json!({"name":"Budget hold"}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!("{project}/budget"),
        ADMIN,
        json!({"limitNanoUsd":100}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/admin/model-rates",
        ADMIN,
        rate,
        StatusCode::NO_CONTENT,
    )
    .await;
    let mut competing = estimate(4, 0);
    competing["run"] = json!("existing");
    let existing = format!("{project}/model-requests/existing");
    call(
        &app,
        "PUT",
        &format!("{existing}/reservation"),
        ADMIN,
        competing,
        StatusCode::NO_CONTENT,
    )
    .await;

    call(&app, "PUT", "/v1/admin/devices/hold-device", ADMIN,
        json!({"enrollment_token":grant,"projects":["hold-review"],"profiles":["orchestrator"],"capacity":1}), StatusCode::CREATED).await;
    call(
        &app,
        "POST",
        "/v1/devices/hold-device/enroll",
        &grant,
        json!({"credential":device}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(&app, "POST", "/v1/reviews", ADMIN,
        json!({"id":"budget-held","project":"hold-review","revision":"a".repeat(40),"patch":"diff --git a/a b/a","prompt":"Review."}), StatusCode::CREATED).await;
    service.advance_reviews().await.unwrap();
    let plan = call(&app, "POST", claim, &device, worker.clone(), StatusCode::OK).await;
    let mut request = estimate(3, 2);
    request["key"] = plan["key"].clone();
    let reservation =
        "/v1/devices/hold-device/projects/hold-review/model-requests/plan/reservation";
    let denial = call(
        &app,
        "PUT",
        reservation,
        &device,
        request.clone(),
        StatusCode::PAYMENT_REQUIRED,
    )
    .await;
    assert_eq!(denial["requiredNanoUsd"], "70");
    let held = json!({"key":plan["key"],"result":{"state":"blocked","output":{
        "reason":"model_budget_exceeded","requiredNanoUsd":denial["requiredNanoUsd"]}}});
    call(
        &app,
        "POST",
        complete,
        &device,
        held.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    drop(app);
    drop(service);

    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    service.advance_reviews().await.unwrap();
    let status = call(&app, "GET", review, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(status["phase"], "planning");
    assert_eq!(status["stages"]["plan"]["state"], "blocked");
    assert_eq!(
        status["stages"]["plan"]["attempts"][0]["output"]["reason"],
        "model_budget_exceeded"
    );
    call(
        &app,
        "POST",
        claim,
        &device,
        worker.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!("{existing}/settlement"),
        ADMIN,
        json!({"usage":{"input":1,"output":0,"cacheRead":0,"cacheWrite":0}}),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    call(
        &app,
        "POST",
        complete,
        &device,
        held,
        StatusCode::NO_CONTENT,
    )
    .await;
    let resumed = call(&app, "POST", claim, &device, worker, StatusCode::OK).await;
    assert_eq!(resumed["job"]["id"], plan["job"]["id"]);
    assert_eq!(resumed["key"]["generation"], 2);
    call(
        &app,
        "PUT",
        reservation,
        &device,
        request.clone(),
        StatusCode::CONFLICT,
    )
    .await;
    request["key"] = resumed["key"].clone();
    call(
        &app,
        "PUT",
        reservation,
        &device,
        request,
        StatusCode::NO_CONTENT,
    )
    .await;
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn device_billing_is_fenced_by_the_leased_attempt() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    let project = "device-billing";
    call(
        &app,
        "PUT",
        "/v1/projects/device-billing",
        ADMIN,
        json!({"name":"Device billing"}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/projects/foreign-billing",
        ADMIN,
        json!({"name":"Foreign billing"}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/admin/model-rates",
        ADMIN,
        json!({"provider":"metered","model":"test","version":"v1",
        "nanoUsdPerToken":{"input":10,"output":20,"cacheRead":2,"cacheWrite":4}}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let enrollment = "abababababababababababababababababababababababababababababababab";
    let credential = "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd";
    call(&app, "PUT", "/v1/admin/devices/metered-device", ADMIN,
        json!({"enrollment_token":enrollment,"projects":[project,"foreign-billing"],"profiles":["metered","orchestrator"],"capacity":1}),
        StatusCode::CREATED).await;
    call(
        &app,
        "POST",
        "/v1/devices/metered-device/enroll",
        enrollment,
        json!({"credential":credential}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "POST",
        "/v1/jobs",
        ADMIN,
        json!({"id":"metered-job","project":project,"profile":"metered",
        "input":{}, "max_attempts":1}),
        StatusCode::CREATED,
    )
    .await;
    let lease = call(
        &app,
        "POST",
        "/v1/devices/metered-device/claim",
        credential,
        json!({"worker":"one","profiles":["metered"],"capacity":1}),
        StatusCode::OK,
    )
    .await;
    let key = &lease["key"];
    let mut request = json!({"key":key,"provider":"metered","model":"test","version":"v1",
        "estimate":{"input":3,"output":2,"cacheRead":0,"cacheWrite":0}});
    let path = "/v1/devices/metered-device/projects/device-billing/model-requests/model-1";
    let reserve = format!("{path}/reservation");
    let settle = format!("{path}/settlement");
    call(
        &app,
        "PUT",
        &reserve,
        ADMIN,
        request.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "PUT",
        &reserve,
        OTHER,
        request.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "PUT",
        &reserve.replace("device-billing", "foreign-billing"),
        credential,
        request.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    request["key"]["worker"] = json!("someone-else");
    call(
        &app,
        "PUT",
        &reserve,
        credential,
        request.clone(),
        StatusCode::CONFLICT,
    )
    .await;
    request["key"] = key.clone();
    request["run"] = json!("other-run");
    call(
        &app,
        "PUT",
        &reserve,
        credential,
        request.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    request.as_object_mut().unwrap().remove("run");
    call(
        &app,
        "PUT",
        &reserve,
        credential,
        request.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &reserve,
        credential,
        request.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "POST",
        "/v1/devices/metered-device/complete",
        credential,
        json!({"key":key,"result":{"state":"succeeded","output":{}}}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &reserve.replace("model-1", "model-2"),
        credential,
        request,
        StatusCode::CONFLICT,
    )
    .await;
    let usage = json!({"key":key,"usage":{"input":0,"output":1,"cacheRead":2,"cacheWrite":1}});
    let mut wrong = usage.clone();
    wrong["key"]["generation"] = json!(2);
    call(
        &app,
        "PUT",
        &settle,
        credential,
        wrong,
        StatusCode::NOT_FOUND,
    )
    .await;
    call(
        &app,
        "PUT",
        &settle,
        credential,
        usage.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &settle,
        credential,
        usage,
        StatusCode::NO_CONTENT,
    )
    .await;
    let summary = call(
        &app,
        "GET",
        "/v1/projects/device-billing/budget?run=metered-job",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(summary["usage"]["reportedRequests"], 1);
    assert_eq!(summary["usage"]["estimatedCostNanoUsd"], "28");
    assert_eq!(summary["budget"]["reservedNanoUsd"], "0");
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        json!({
            "id":"billing-review", "project":project, "revision":"a".repeat(40),
            "patch":"diff --git a/a b/a", "prompt":"Review save handling."
        }),
        StatusCode::CREATED,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let planner = call(
        &app,
        "POST",
        "/v1/devices/metered-device/claim",
        credential,
        json!({"worker":"one","profiles":["orchestrator"],"capacity":1}),
        StatusCode::OK,
    )
    .await;
    let review_reserve = reserve.replace("model-1", "review-model");
    let mut reservation = json!({"run":"other-review","key":planner["key"],"provider":"metered","model":"test","version":"v1",
        "estimate":{"input":3,"output":2,"cacheRead":0,"cacheWrite":0}});
    call(
        &app,
        "PUT",
        &review_reserve,
        credential,
        reservation.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    reservation.as_object_mut().unwrap().remove("run");
    call(
        &app,
        "PUT",
        &review_reserve,
        credential,
        reservation.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    let review_settle = settle.replace("model-1", "review-model");
    call(
        &app,
        "PUT",
        &review_settle,
        credential,
        json!({"key":planner["key"],"usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0}}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let summary = call(
        &app,
        "GET",
        "/v1/projects/device-billing/budget?run=billing-review",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(summary["usage"]["estimatedCostNanoUsd"], "30");
    let pending = review_reserve.replace("review-model", "review-pending");
    call(
        &app,
        "PUT",
        &pending,
        credential,
        reservation,
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "DELETE",
        "/v1/admin/devices/metered-device",
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    let new_enrollment = "ae".repeat(32);
    let new_credential = "df".repeat(32);
    call(&app, "PUT", "/v1/admin/devices/metered-device", ADMIN,
        json!({"enrollment_token":new_enrollment,"projects":[project],"profiles":["orchestrator"],"capacity":1}),
        StatusCode::CREATED).await;
    call(
        &app,
        "POST",
        "/v1/devices/metered-device/enroll",
        &new_enrollment,
        json!({"credential":new_credential}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let settlement = review_settle.replace("review-model", "review-pending");
    let usage = json!({"input":1,"output":0,"cacheRead":0,"cacheWrite":0});
    let report = json!({"key":planner["key"],"usage":usage});
    call(
        &app,
        "PUT",
        &settlement,
        credential,
        report.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "PUT",
        &settlement,
        &new_credential,
        report,
        StatusCode::NOT_FOUND,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/projects/device-billing/model-requests/review-pending/settlement",
        ADMIN,
        json!({"usage":usage}),
        StatusCode::NO_CONTENT,
    )
    .await;
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn budget_serializes_reservations_and_settles_usage_once() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    let project = "/v1/projects/budget-test";
    let budget = format!("{project}/budget");
    let rate = "/v1/admin/model-rates";
    let units = json!({"input":10,"output":20,"cacheRead":2,"cacheWrite":4});
    call(
        &app,
        "PUT",
        project,
        ADMIN,
        json!({"name":"Budget test"}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "PUT",
        rate,
        ADMIN,
        json!({"provider":"test","model":"family/model","version":"v1","nanoUsdPerToken":units}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let new_rates = json!({"input":100,"output":200,"cacheRead":20,"cacheWrite":40});
    call(
        &app, "PUT", rate, ADMIN,
        json!({"provider":"test","model":"family/model","version":"v1","nanoUsdPerToken":new_rates}),
        StatusCode::CONFLICT,
    ).await;
    call(
        &app, "PUT", rate, ADMIN,
        json!({"provider":"test","model":"family/model","version":"v2","nanoUsdPerToken":new_rates}),
        StatusCode::NO_CONTENT,
    ).await;
    call(
        &app,
        "PUT",
        &budget,
        ADMIN,
        json!({"limitNanoUsd":100}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &budget,
        ADMIN,
        json!({}),
        StatusCode::UNPROCESSABLE_ENTITY,
    )
    .await;
    let reservation = json!({"run":"review-1","provider":"test","model":"family/model","version":"v1",
        "estimate":{"input":3,"output":2,"cacheRead":0,"cacheWrite":0}});
    let reserve = |id: &'static str| {
        let request = Request::builder()
            .method("PUT")
            .uri(format!("{project}/model-requests/{id}/reservation"))
            .header("authorization", format!("Bearer {ADMIN}"))
            .header("content-type", "application/json")
            .body(Body::from(reservation.to_string()))
            .unwrap();
        app.clone().oneshot(request)
    };
    let (a, b) = tokio::join!(reserve("req-a"), reserve("req-b"));
    let statuses = [a.unwrap().status(), b.unwrap().status()];
    assert!(statuses.contains(&StatusCode::NO_CONTENT));
    assert!(statuses.contains(&StatusCode::PAYMENT_REQUIRED));
    let (winner, waiting) = if statuses[0] == StatusCode::NO_CONTENT {
        ("req-a", "req-b")
    } else {
        ("req-b", "req-a")
    };
    assert_eq!(
        reserve(winner).await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    let settlement = format!("{project}/model-requests/{winner}/settlement");
    call(
        &app,
        "PUT",
        &settlement,
        ADMIN,
        json!({}),
        StatusCode::UNPROCESSABLE_ENTITY,
    )
    .await;
    call(
        &app,
        "PUT",
        &settlement,
        ADMIN,
        json!({"usage":null}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let held = call(&app, "GET", &budget, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(held["budget"]["reservedNanoUsd"], "70");
    assert_eq!(held["usage"]["unknownRequests"], 1);
    let known = json!({"usage":{"input":0,"output":1,"cacheRead":2,"cacheWrite":1}});
    call(
        &app,
        "PUT",
        &settlement,
        ADMIN,
        known.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &settlement,
        ADMIN,
        known,
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &settlement,
        ADMIN,
        json!({"usage":null}),
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(
        reserve(waiting).await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    let query = format!("{budget}?run=review-1");
    let summary = call(&app, "GET", &query, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(summary["budget"]["estimatedSpentNanoUsd"], "28");
    assert_eq!(summary["budget"]["reservedNanoUsd"], "70");
    assert_eq!(summary["budget"]["availableNanoUsd"], "2");
    assert_eq!(summary["usage"]["tokens"]["cacheRead"], "2");
    assert_eq!(summary["usage"]["unknownRequests"], 0);
    let outside_run = call(
        &app,
        "GET",
        &format!("{budget}?run=other"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(outside_run["budget"], summary["budget"]);
    assert_eq!(outside_run["usage"]["estimatedCostNanoUsd"], "0");
    let resumed = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    assert_eq!(
        call(&resumed, "GET", &query, ADMIN, Value::Null, StatusCode::OK).await,
        summary
    );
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
    let json_response = response
        .headers()
        .get("content-type")
        .is_some_and(|value| value.as_bytes().starts_with(b"application/json"));
    let body = response.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(
        actual,
        status,
        "{method} {path}: {}",
        String::from_utf8_lossy(&body)
    );
    if body.is_empty() {
        Value::Null
    } else if json_response {
        serde_json::from_slice(&body).unwrap()
    } else {
        Value::String(String::from_utf8_lossy(&body).into_owned())
    }
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn review_snapshots_are_immutable_and_fenced_by_the_lease() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use sha2::{Digest, Sha256};

    async fn raw(
        app: &Router,
        method: &str,
        path: &str,
        token: &str,
        bytes: Vec<u8>,
        status: StatusCode,
    ) -> axum::body::Bytes {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(Body::from(bytes))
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
        body
    }

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    let project = "snapshot-project";
    let revision = "a".repeat(40);
    let mut manifest = json!({"version":1,"revision":revision,"files":[
        {"path":"src/readme","mode":"100644","contentBase64":"AP8="},
        {"path":"bin/test","mode":"100755","contentBase64":""},
        {"path":"link","mode":"120000","contentBase64":"c3JjL3JlYWRtZQ=="},
        {"path":"module","mode":"160000","objectId":"b".repeat(40)}
    ]});
    let mut original = serde_json::to_vec_pretty(&manifest).unwrap();
    original.resize(2 * 1024 * 1024 + 1, b' ');
    let sha = hex::encode(Sha256::digest(&original));
    let upload = format!("/v1/projects/{project}/review-snapshots/{sha}");
    for (token, expected) in [
        (DEVICE, StatusCode::UNAUTHORIZED),
        (ADMIN, StatusCode::CREATED),
        (ADMIN, StatusCode::OK),
    ] {
        raw(&app, "PUT", &upload, token, original.clone(), expected).await;
    }
    let oversized = vec![b' '; 32 * 1024 * 1024 + 1];
    raw(
        &app,
        "PUT",
        &upload,
        ADMIN,
        oversized,
        StatusCode::PAYLOAD_TOO_LARGE,
    )
    .await;
    manifest["files"][0]["contentBase64"] = json!("eQ==");
    let updated = serde_json::to_vec(&manifest).unwrap();
    raw(
        &app,
        "PUT",
        &upload,
        ADMIN,
        updated.clone(),
        StatusCode::BAD_REQUEST,
    )
    .await;
    let updated_sha = hex::encode(Sha256::digest(&updated));
    raw(
        &app,
        "PUT",
        &format!("/v1/projects/{project}/review-snapshots/{updated_sha}"),
        ADMIN,
        updated,
        StatusCode::CREATED,
    )
    .await;
    for files in [
        json!([manifest["files"][0], manifest["files"][0]]),
        json!([manifest["files"][0], {"path":"src","mode":"100644","contentBase64":""}]),
        json!([{"path":"src/../escape","mode":"100644","contentBase64":""}]),
        json!([{"path":"src/.GIT/config","mode":"100644","contentBase64":""}]),
        json!([{"path":"src/readme","mode":"100644","contentBase64":"@"}]),
        json!([{"path":"module","mode":"160000","objectId":"b".repeat(64)}]),
    ] {
        let bytes =
            serde_json::to_vec(&json!({"version":1,"revision":revision,"files":files})).unwrap();
        let digest = hex::encode(Sha256::digest(&bytes));
        raw(
            &app,
            "PUT",
            &format!("/v1/projects/{project}/review-snapshots/{digest}"),
            ADMIN,
            bytes,
            StatusCode::BAD_REQUEST,
        )
        .await;
    }

    let mut review = json!({"id":"snapshot-review","project":project,"revision":revision,
        "patch":"diff --git a/a b/a","prompt":"Check behavior.","sourceSnapshotSha256":sha});
    let mut other_review = review.clone();
    other_review["project"] = json!("other-snapshot-project");
    let review_path = "/v1/reviews";
    call(
        &app,
        "POST",
        review_path,
        ADMIN,
        other_review,
        StatusCode::NOT_FOUND,
    )
    .await;
    let mut other_revision = review.clone();
    other_revision["revision"] = json!("c".repeat(40));
    call(
        &app,
        "POST",
        review_path,
        ADMIN,
        other_revision,
        StatusCode::NOT_FOUND,
    )
    .await;
    call(
        &app,
        "POST",
        review_path,
        ADMIN,
        review.clone(),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "POST",
        review_path,
        ADMIN,
        review.clone(),
        StatusCode::OK,
    )
    .await;
    review["sourceSnapshotSha256"] = json!(updated_sha);
    call(
        &app,
        "POST",
        review_path,
        ADMIN,
        review,
        StatusCode::CONFLICT,
    )
    .await;

    let token = "c9".repeat(32);
    let other_token = "d9".repeat(32);
    for (device, grant, credential) in [
        ("snapshot-device", "a9", &token),
        ("snapshot-other", "b9", &other_token),
    ] {
        let enroll = grant.repeat(32);
        call(&app, "PUT", &format!("/v1/admin/devices/{device}"), ADMIN,
            json!({"enrollment_token":enroll,"projects":[project],"profiles":["orchestrator","correctness","tests"],"capacity":3}), StatusCode::CREATED).await;
        call(
            &app,
            "POST",
            &format!("/v1/devices/{device}/enroll"),
            &enroll,
            json!({"credential":credential}),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    let claim = "/v1/devices/snapshot-device/claim";
    let complete = "/v1/devices/snapshot-device/complete";
    let download = format!("/v1/devices/snapshot-device/review-snapshots/{sha}");
    let worker = |profile| json!({"worker":profile,"profiles":[profile],"capacity":3});
    let artifact = |job: &Value| -> Value {
        let content = job["job"]["input"]["artifact"]["content_base64"]
            .as_str()
            .unwrap();
        serde_json::from_slice(&STANDARD.decode(content).unwrap()).unwrap()
    };
    let result = |job: &Value, mut output: Value| {
        output["artifactSha256"] = job["job"]["input"]["artifact"]["sha256"].clone();
        output["revision"] = json!(revision);
        output["sessionId"] = json!("snapshot-session");
        output["span"] = json!({"spanId":"1111111111111111","traceId":artifact(job)["traceId"]});
        json!({"key":job["key"],"result":{"state":"succeeded","output":output}})
    };

    service.advance_reviews().await.unwrap();
    let plan = call(
        &app,
        "POST",
        claim,
        &token,
        worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    assert!(plan["job"]["input"].get("sourceSnapshotSha256").is_none());
    assert!(artifact(&plan).get("sourceSnapshotSha256").is_none());
    assert_eq!(artifact(&plan)["workflow"], "review");
    call(
        &app,
        "POST",
        &download,
        &token,
        plan["key"].clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "POST",
        complete,
        &token,
        result(
            &plan,
            json!({"actions":[{"type":"swarm","workflow":"review","workers":[
                {"slot":"correctness","scope":"Check source."},
                {"slot":"tests","scope":"Run tests."}
            ]}]}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let correctness = call(
        &app,
        "POST",
        claim,
        &token,
        worker("correctness"),
        StatusCode::OK,
    )
    .await;
    let tests = call(&app, "POST", claim, &token, worker("tests"), StatusCode::OK).await;
    for job in [&correctness, &tests] {
        assert_eq!(job["job"]["input"]["sourceSnapshotSha256"], sha);
        assert_eq!(artifact(job)["sourceSnapshotSha256"], sha);
        assert_eq!(
            raw(
                &app,
                "POST",
                &download,
                &token,
                serde_json::to_vec(&job["key"]).unwrap(),
                StatusCode::OK
            )
            .await,
            original
        );
    }
    call(
        &app,
        "POST",
        &download,
        ADMIN,
        correctness["key"].clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "POST",
        &download,
        &other_token,
        correctness["key"].clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let other_device = format!("/v1/devices/snapshot-other/review-snapshots/{sha}");
    call(
        &app,
        "POST",
        &other_device,
        &other_token,
        correctness["key"].clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let other_snapshot = format!("/v1/devices/snapshot-device/review-snapshots/{updated_sha}");
    call(
        &app,
        "POST",
        &other_snapshot,
        &token,
        correctness["key"].clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let mut wrong_worker = correctness["key"].clone();
    wrong_worker["worker"] = json!("other");
    call(
        &app,
        "POST",
        &download,
        &token,
        wrong_worker,
        StatusCode::CONFLICT,
    )
    .await;
    let mut wrong_generation = correctness["key"].clone();
    wrong_generation["generation"] = json!(2);
    call(
        &app,
        "POST",
        &download,
        &token,
        wrong_generation,
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &app,
        "POST",
        &download,
        &token,
        json!({"key":correctness["key"]}),
        StatusCode::UNPROCESSABLE_ENTITY,
    )
    .await;

    call(&app, "POST", complete, &token, result(&correctness, json!({
        "sourceSnapshotSha256":updated_sha,"report":{"profile":"correctness","evidence":[],"findings":[]}
    })), StatusCode::NO_CONTENT).await;
    call(
        &app,
        "POST",
        &download,
        &token,
        correctness["key"].clone(),
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &app,
        "POST",
        complete,
        &token,
        result(
            &tests,
            json!({
                "sourceSnapshotSha256":sha,"report":{"profile":"tests","evidence":[],"findings":[]}
            }),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let synthesis = call(
        &app,
        "POST",
        claim,
        &token,
        worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    assert!(
        synthesis["job"]["input"]
            .get("sourceSnapshotSha256")
            .is_none()
    );
    assert!(artifact(&synthesis).get("sourceSnapshotSha256").is_none());
    assert_eq!(
        artifact(&synthesis)["failedProfiles"],
        json!(["correctness"])
    );
    assert_eq!(artifact(&synthesis)["reports"][0]["profile"], "tests");

    call(
        &app,
        "POST",
        "/v1/jobs",
        ADMIN,
        json!({"id":"snapshot-direct-job","project":project,"profile":"orchestrator",
               "input":{"sourceSnapshotSha256":sha},"max_attempts":1}),
        StatusCode::CREATED,
    )
    .await;
    let direct = call(
        &app,
        "POST",
        claim,
        &token,
        json!({"worker":"direct","profiles":["orchestrator"],"capacity":3}),
        StatusCode::OK,
    )
    .await;
    assert_eq!(direct["job"]["id"], "snapshot-direct-job");
    assert_eq!(
        raw(
            &app,
            "POST",
            &download,
            &token,
            serde_json::to_vec(&direct["key"]).unwrap(),
            StatusCode::OK
        )
        .await,
        original
    );
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn enrolled_device_runs_only_granted_work() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    let register = "/v1/admin/devices/device-a";
    let enroll = "/v1/devices/device-a/enroll";
    let claim = "/v1/devices/device-a/claim";
    let grant =
        json!({"enrollment_token":GRANT,"projects":["pika"],"profiles":["isolated"],"capacity":1});
    let capabilities = json!({"worker":"one","profiles":["isolated","other"],"capacity":3});
    let identity = json!({"credential":DEVICE});
    call(
        &service,
        "PUT",
        register,
        OTHER,
        grant.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &service,
        "POST",
        claim,
        DEVICE,
        capabilities.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &service,
        "PUT",
        register,
        ADMIN,
        grant.clone(),
        StatusCode::CREATED,
    )
    .await;
    call(
        &service,
        "PUT",
        register,
        ADMIN,
        grant.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &service,
        "POST",
        enroll,
        GRANT,
        identity.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &service,
        "POST",
        enroll,
        GRANT,
        identity.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &service,
        "POST",
        enroll,
        GRANT,
        json!({"credential":OTHER}),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &service,
        "POST",
        claim,
        GRANT,
        capabilities.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    for (id, project, profile) in [
        ("wrong-project", "other", "isolated"),
        ("wrong-profile", "pika", "other"),
        ("work", "pika", "isolated"),
        ("work2", "pika", "isolated"),
    ] {
        let job = json!({"id":id,"project":project,"profile":profile,"input":{"revision":"abc"},"max_attempts":3});
        call(
            &service,
            "POST",
            "/v1/jobs",
            DEVICE,
            job.clone(),
            StatusCode::UNAUTHORIZED,
        )
        .await;
        call(
            &service,
            "POST",
            "/v1/jobs",
            ADMIN,
            job.clone(),
            StatusCode::CREATED,
        )
        .await;
        call(&service, "POST", "/v1/jobs", ADMIN, job, StatusCode::OK).await;
    }
    drop(service);
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    let assignment = call(
        &service,
        "POST",
        claim,
        DEVICE,
        capabilities.clone(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(assignment["job"]["id"], "work");
    assert_eq!(assignment["lease_for_ms"], 30_000);
    let key = assignment["key"].clone();
    let second_worker = json!({"worker":"two","profiles":["isolated"],"capacity":3});
    call(
        &service,
        "POST",
        claim,
        DEVICE,
        second_worker.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &service,
        "POST",
        "/v1/devices/device-a/renew",
        DEVICE,
        key.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    let report = json!({"key":key,"result":{"state":"succeeded","output":{"patch":"digest:abc"}}});
    call(
        &service,
        "POST",
        "/v1/devices/device-b/complete",
        DEVICE,
        report.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &service,
        "POST",
        "/v1/devices/device-a/complete",
        DEVICE,
        report.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &service,
        "POST",
        "/v1/devices/device-a/complete",
        DEVICE,
        report,
        StatusCode::NO_CONTENT,
    )
    .await;
    let result = call(
        &service,
        "GET",
        "/v1/jobs/work",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(result["state"], "succeeded");
    assert_eq!(result["attempts"][0]["output"]["patch"], "digest:abc");
    let events = call(
        &service,
        "GET",
        "/v1/jobs/work/events",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(events.as_array().unwrap().len(), 3);
    let cursor = events[1]["cursor"].as_i64().unwrap();
    let replay = call(
        &service,
        "GET",
        &format!("/v1/jobs/work/events?after={cursor}"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(replay, json!([events[2]]));
    let second = call(
        &service,
        "POST",
        claim,
        DEVICE,
        second_worker,
        StatusCode::OK,
    )
    .await;
    call(
        &service,
        "POST",
        "/v1/jobs/work2/cancel",
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &service,
        "POST",
        "/v1/devices/device-a/renew",
        DEVICE,
        second["key"].clone(),
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &service,
        "POST",
        "/v1/jobs",
        ADMIN,
        json!({"id":"work3","project":"pika","profile":"isolated","input":{},"max_attempts":3}),
        StatusCode::CREATED,
    )
    .await;
    let revoked_attempt = call(
        &service,
        "POST",
        claim,
        DEVICE,
        capabilities.clone(),
        StatusCode::OK,
    )
    .await;
    call(
        &service,
        "DELETE",
        register,
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &service,
        "DELETE",
        register,
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &service,
        "POST",
        claim,
        DEVICE,
        capabilities.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &service,
        "POST",
        "/v1/devices/device-a/complete",
        DEVICE,
        json!({"key":revoked_attempt["key"],"result":{"state":"failed","output":{}}}),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &service,
        "PUT",
        register,
        ADMIN,
        grant,
        StatusCode::CONFLICT,
    )
    .await;
    call(&service, "PUT", register, ADMIN,
        json!({"enrollment_token":REPLACEMENT,"projects":["pika"],"profiles":["isolated"],"capacity":1}), StatusCode::CREATED).await;
    call(
        &service,
        "POST",
        enroll,
        REPLACEMENT,
        identity,
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &service,
        "POST",
        enroll,
        REPLACEMENT,
        json!({"credential":OTHER}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &service,
        "POST",
        claim,
        DEVICE,
        capabilities.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &service,
        "POST",
        "/v1/devices/device-a/complete",
        OTHER,
        json!({"key":revoked_attempt["key"],"result":{"state":"failed","output":{}}}),
        StatusCode::CONFLICT,
    )
    .await;
    let reassigned = call(&service, "POST", claim, OTHER, capabilities, StatusCode::OK).await;
    assert_eq!(reassigned["job"]["id"], "work3");
    assert_eq!(reassigned["key"]["generation"], 2);
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn configured_review_swarm_preserves_order_and_capacity_across_restart() {
    use base64::{Engine, engine::general_purpose::STANDARD};

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let config = r#"
[workflows.review]
coordinator = "orchestrator"
workers = [{ slot = "tests", agent = "tests" }, { slot = "correctness", agent = "correctness" }]
concurrency = 1
aggregation = "review-findings"
projects = ["swarm-project"]
"#;
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_review_swarm(config)
        .unwrap();
    let app = service.router();
    let project = "/v1/projects/swarm-project";
    let review = "/v1/reviews/configured-swarm";
    let claim = "/v1/devices/swarm-device/claim";
    let complete = "/v1/devices/swarm-device/complete";
    let enrollment = "61".repeat(32);
    let credential = "62".repeat(32);
    let revision = "c".repeat(40);
    let request = json!({"id":"configured-swarm","project":"swarm-project","revision":revision,
        "patch":"diff --git a/a b/a","prompt":"Review the revision."});
    let worker = |profile| json!({"worker":profile,"profiles":[profile],"capacity":2});
    let artifact = |assignment: &Value| -> Value {
        let content = &assignment["job"]["input"]["artifact"]["content_base64"];
        serde_json::from_slice(&STANDARD.decode(content.as_str().unwrap()).unwrap()).unwrap()
    };
    let output = |assignment: &Value, mut outcome: Value| {
        outcome["revision"] = json!(revision);
        outcome["artifactSha256"] = assignment["job"]["input"]["artifact"]["sha256"].clone();
        outcome["sessionId"] = json!("swarm-pi-session");
        outcome["span"] =
            json!({"spanId":"3333333333333333","traceId":artifact(assignment)["traceId"]});
        json!({"key":assignment["key"],"result":{"state":"succeeded","output":outcome}})
    };

    call(
        &app,
        "PUT",
        project,
        ADMIN,
        json!({"name":"Swarm"}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!("{project}/budget"),
        ADMIN,
        json!({"limitNanoUsd":0}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/admin/devices/swarm-device",
        ADMIN,
        json!({"enrollment_token":enrollment,"projects":["swarm-project"],
            "profiles":["orchestrator","correctness","tests"],"capacity":2}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "POST",
        "/v1/devices/swarm-device/enroll",
        &enrollment,
        json!({"credential":credential}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let mut denied = request.clone();
    denied["id"] = json!("configured-swarm-denied");
    denied["project"] = json!("swarm-outside");
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        denied,
        StatusCode::FORBIDDEN,
    )
    .await;
    let valid_plan = json!({"type":"swarm","workflow":"review","workers":[
        {"slot":"correctness","scope":"Check correctness."},
        {"slot":"tests","scope":"Check tests."}
    ]});
    let mut wrong_workflow = valid_plan.clone();
    wrong_workflow["workflow"] = json!("other");
    let mut duplicate_slot = valid_plan.clone();
    duplicate_slot["workers"][1]["slot"] = json!("correctness");
    let mut invalid_scope = valid_plan.clone();
    invalid_scope["workers"][1]["scope"] = json!("   ");
    let mut project_override = valid_plan.clone();
    project_override["project"] = json!("swarm-outside");
    for (index, actions) in [
        json!([wrong_workflow]),
        json!([duplicate_slot]),
        json!([invalid_scope]),
        json!([project_override]),
        json!([valid_plan.clone(), {"type":"wait"}]),
        json!([
            {"type":"delegate","profile":"correctness","scope":"Check correctness."},
            {"type":"delegate","profile":"tests","scope":"Check tests."},
            {"type":"wait"}
        ]),
    ]
    .into_iter()
    .enumerate()
    {
        let id = format!("bad-swarm-plan-{index}");
        let mut invalid = request.clone();
        invalid["id"] = json!(id);
        call(
            &app,
            "POST",
            "/v1/reviews",
            ADMIN,
            invalid,
            StatusCode::CREATED,
        )
        .await;
        service.advance_reviews().await.unwrap();
        let assignment = call(
            &app,
            "POST",
            claim,
            &credential,
            worker("orchestrator"),
            StatusCode::OK,
        )
        .await;
        assert_eq!(artifact(&assignment)["workflow"], "review");
        call(
            &app,
            "POST",
            complete,
            &credential,
            output(&assignment, json!({"actions":actions})),
            StatusCode::NO_CONTENT,
        )
        .await;
        service.advance_reviews().await.unwrap();
        let status = call(
            &app,
            "GET",
            &format!("/v1/reviews/{id}"),
            ADMIN,
            Value::Null,
            StatusCode::OK,
        )
        .await;
        assert_eq!(status["phase"], "failed");
        assert_eq!(status["stages"].as_object().unwrap().len(), 1);
    }
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        request.clone(),
        StatusCode::CREATED,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let plan = call(
        &app,
        "POST",
        claim,
        &credential,
        worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(artifact(&plan)["workflow"], "review");
    let swarm_span = "4444444444444444";
    call(
        &app,
        "POST",
        complete,
        &credential,
        output(
            &plan,
            json!({"actions":[valid_plan],"toolEvents":[
                {"name":"swarm","request":{"truncated":true},"ok":true,
                 "span":{"traceId":artifact(&plan)["traceId"],"parentSpanId":"3333333333333333","spanId":swarm_span}}
            ]}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    call(
        &app,
        "POST",
        claim,
        &credential,
        worker("correctness"),
        StatusCode::NO_CONTENT,
    )
    .await;
    let first = call(
        &app,
        "POST",
        claim,
        &credential,
        worker("tests"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        artifact(&first)["prompt"],
        "Review the revision.\n\nCheck tests."
    );
    assert_eq!(artifact(&first)["parentSpanId"], swarm_span);
    call(
        &app,
        "POST",
        complete,
        &credential,
        json!({"key":first["key"],"result":{"state":"blocked","output":{
            "reason":"model_budget_exceeded","requiredNanoUsd":"1"}}}),
        StatusCode::NO_CONTENT,
    )
    .await;
    drop(app);
    drop(service);

    let updated_config = config
        .replace("concurrency = 1", "concurrency = 2")
        .replace(
            "projects = [\"swarm-project\"]",
            "projects = [\"swarm-outside\"]",
        );
    let restarted = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_review_swarm(&updated_config)
        .unwrap();
    let app = restarted.router();
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        request.clone(),
        StatusCode::OK,
    )
    .await;
    let mut conflicting = request.clone();
    conflicting["prompt"] = json!("Different review.");
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        conflicting,
        StatusCode::CONFLICT,
    )
    .await;
    let mut new_request = request;
    new_request["id"] = json!("configured-swarm-new");
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        new_request.clone(),
        StatusCode::FORBIDDEN,
    )
    .await;
    new_request["project"] = json!("swarm-outside");
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        new_request,
        StatusCode::CREATED,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    call(
        &app,
        "POST",
        claim,
        &credential,
        worker("correctness"),
        StatusCode::NO_CONTENT,
    )
    .await;
    let held = call(&app, "GET", review, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(
        held["stageOrder"],
        json!(["plan", "tests", "correctness", "synthesis"])
    );
    assert_eq!(held["stages"]["tests"]["state"], "blocked");
    assert!(held["stages"].get("correctness").is_none());

    call(
        &app,
        "PUT",
        &format!("{project}/budget"),
        ADMIN,
        json!({"limitNanoUsd":1}),
        StatusCode::NO_CONTENT,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let resumed = call(
        &app,
        "POST",
        claim,
        &credential,
        worker("tests"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(resumed["job"], first["job"]);
    assert_eq!(resumed["key"]["generation"], 2);
    call(
        &app,
        "POST",
        claim,
        &credential,
        worker("correctness"),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(&app, "POST", complete, &credential,
        json!({"key":resumed["key"],"result":{"state":"failed","output":{"reason":"runner_failed"}}}),
        StatusCode::NO_CONTENT).await;
    restarted.advance_reviews().await.unwrap();
    let second = call(
        &app,
        "POST",
        claim,
        &credential,
        worker("correctness"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        artifact(&second)["prompt"],
        "Review the revision.\n\nCheck correctness."
    );
    assert_eq!(artifact(&second)["parentSpanId"], swarm_span);
    let finding = json!({"file":"a","line":1,"evidence":"example","message":"Check failure.","severity":"warning"});
    call(
        &app,
        "POST",
        complete,
        &credential,
        output(
            &second,
            json!({"report":{"profile":"correctness","evidence":[],"findings":[finding.clone()]}}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let synthesis = call(
        &app,
        "POST",
        claim,
        &credential,
        worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(artifact(&synthesis)["failedProfiles"], json!(["tests"]));
    call(
        &app,
        "POST",
        complete,
        &credential,
        output(
            &synthesis,
            json!({"actions":[{"type":"finalize","findings":[finding.clone()]}]}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let finished = call(&app, "GET", review, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(finished["phase"], "partial");
    assert_eq!(finished["findings"], json!([finding]));
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn review_recovers_and_synthesizes_a_partial_result() {
    use base64::Engine;
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    let revision = "a".repeat(40);
    let request = json!({"id":"recover-review","project":"pika","revision":revision,"patch":"diff --git a/a b/a","prompt":"Check the patch."});
    let review = "/v1/reviews/recover-review";
    let post = "POST";
    let trace = "0123456789abcdef0123456789abcdef";
    for (trace, expected) in [
        (trace, StatusCode::CREATED),
        ("fedcba9876543210fedcba9876543210", StatusCode::OK),
    ] {
        let submission = Request::builder()
            .method(post)
            .uri("/v1/reviews")
            .header("authorization", format!("Bearer {ADMIN}"))
            .header("content-type", "application/json")
            .header("traceparent", format!("00-{trace}-1122334455667788-01"))
            .body(Body::from(request.to_string()))
            .unwrap();
        assert_eq!(
            app.clone().oneshot(submission).await.unwrap().status(),
            expected
        );
    }
    let before_migration = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query(
        "UPDATE pika_review_workflows SET swarm_schedule = swarm_schedule - 'plan_protocol'
         WHERE id = 'recover-review'",
    )
    .execute(&before_migration)
    .await
    .unwrap();
    call(&app, "PUT", "/v1/admin/devices/review-device", ADMIN,
        json!({"enrollment_token":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
               "projects":["pika"],"profiles":["orchestrator","correctness","tests"],"capacity":2}), StatusCode::CREATED).await;
    call(
        &app,
        post,
        "/v1/devices/review-device/enroll",
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        json!({"credential":"ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let token = "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";
    let claim = "/v1/devices/review-device/claim";
    let complete = "/v1/devices/review-device/complete";
    let request_worker =
        |profile: &str| json!({"worker":profile,"profiles":[profile],"capacity":2});
    let request_of = |job: &Value| -> Value {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(
                job["job"]["input"]["artifact"]["content_base64"]
                    .as_str()
                    .unwrap(),
            )
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    };
    let output = |job: &Value, mut result: Value| {
        result["revision"] = json!(revision);
        result["artifactSha256"] = job["job"]["input"]["artifact"]["sha256"].clone();
        result["sessionId"] = json!("pi-session");
        result["span"] = json!({"spanId":"1111111111111111","traceId":request_of(job)["traceId"]});
        json!({"key":job["key"],"result":{"state":"succeeded","output":result}})
    };
    service.advance_reviews().await.unwrap();
    let plan = call(
        &app,
        post,
        claim,
        token,
        request_worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(request_of(&plan)["phase"], "plan");
    assert!(request_of(&plan).get("workflow").is_none());
    assert_eq!(request_of(&plan)["traceId"], trace);
    let parent = request_of(&plan);
    assert_eq!(
        parent["traceparent"],
        format!("00-{trace}-{}-01", parent["parentSpanId"].as_str().unwrap())
    );
    let actions = json!([
        {"type":"delegate","profile":"correctness","scope":"Check behavior."},
        {"type":"delegate","profile":"tests","scope":"Check coverage."},
        {"type":"wait"}
    ]);
    call(
        &app,
        post,
        complete,
        token,
        output(&plan, json!({"actions":actions})),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let correctness = call(
        &app,
        post,
        claim,
        token,
        request_worker("correctness"),
        StatusCode::OK,
    )
    .await;
    let tests = call(
        &app,
        post,
        claim,
        token,
        request_worker("tests"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        request_of(&correctness)["prompt"],
        "Check the patch.\n\nCheck behavior."
    );
    assert_eq!(request_of(&correctness)["parentSpanId"], "1111111111111111");
    let finding = json!({"file":"a","line":1,"evidence":"example","message":"Check the error.","severity":"warning"});
    call(
        &app,
        post,
        complete,
        token,
        output(
            &correctness,
            json!({"report":{"profile":"correctness","evidence":[],"findings":[finding.clone()]}}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    sqlx::query(
        "UPDATE pika_review_workflows SET swarm_schedule = NULL WHERE id = 'recover-review'",
    )
    .execute(&before_migration)
    .await
    .unwrap();
    before_migration.close().await;
    drop(app);
    drop(service);
    let restarted = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = restarted.router();
    restarted.advance_reviews().await.unwrap();
    call(
        &app,
        post,
        claim,
        token,
        request_worker("correctness"),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        post,
        complete,
        token,
        json!({"key":tests["key"],"result":{"state":"failed","output":{"reason":"runner_failed"}}}),
        StatusCode::NO_CONTENT,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let synthesis = call(
        &app,
        post,
        claim,
        token,
        request_worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(request_of(&synthesis)["phase"], "synthesize");
    assert_eq!(request_of(&synthesis)["failedProfiles"], json!(["tests"]));
    assert_eq!(
        request_of(&synthesis)["reports"][0]["profile"],
        "correctness"
    );
    call(
        &app,
        post,
        complete,
        token,
        output(
            &synthesis,
            json!({"actions":[{"type":"finalize","findings":[finding]}]}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let status = call(&app, "GET", review, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(status["phase"], "partial");
    assert_eq!(status["traceId"], trace);
    assert_eq!(status["stages"]["correctness"]["state"], "succeeded");
    assert_eq!(status["stages"]["tests"]["state"], "failed");
    assert_eq!(status["findings"][0], finding);
    assert!(status["cancellationCleanup"].is_null());
    call(
        &app,
        post,
        claim,
        token,
        request_worker("orchestrator"),
        StatusCode::NO_CONTENT,
    )
    .await;

    let cancel = json!({"id":"cancel-review","project":"pika","revision":revision,"patch":"diff --git a/b b/b","prompt":"Cancel this."});
    call(
        &app,
        post,
        "/v1/reviews",
        ADMIN,
        cancel,
        StatusCode::CREATED,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let active = call(
        &app,
        post,
        claim,
        token,
        request_worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    let cleanup_endpoint = "/v1/devices/review-device/cleanup";
    call(
        &app,
        post,
        cleanup_endpoint,
        OTHER,
        active["key"].clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        post,
        cleanup_endpoint,
        token,
        active["key"].clone(),
        StatusCode::CONFLICT,
    )
    .await;
    for finished in [&synthesis, &tests] {
        call(
            &app,
            post,
            cleanup_endpoint,
            token,
            finished["key"].clone(),
            StatusCode::GONE,
        )
        .await;
    }
    call(
        &app,
        post,
        "/v1/reviews/cancel-review/cancel",
        ADMIN,
        Value::Null,
        StatusCode::ACCEPTED,
    )
    .await;
    call(
        &app,
        post,
        "/v1/devices/review-device/renew",
        token,
        active["key"].clone(),
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &app,
        post,
        complete,
        token,
        output(&active, json!({"actions":actions})),
        StatusCode::CONFLICT,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let status = call(
        &app,
        "GET",
        "/v1/reviews/cancel-review",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(status["phase"], "cancelling");
    assert_eq!(
        status["stages"]["plan"]["attempts"][0]["state"],
        "cancelled"
    );
    assert_eq!(status["cancellationCleanup"], Value::Null);

    let restarted = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = restarted.router();
    call(
        &app,
        post,
        "/v1/reviews/cancel-review/cancel",
        ADMIN,
        Value::Null,
        StatusCode::ACCEPTED,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let status = call(
        &app,
        "GET",
        "/v1/reviews/cancel-review",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(status["phase"], "cancelling");
    for (field, value) in [
        ("worker", json!("wrong-worker")),
        ("device", json!("wrong-device")),
        ("job", json!("missing")),
    ] {
        let mut wrong_key = active["key"].clone();
        wrong_key[field] = value;
        call(
            &app,
            post,
            cleanup_endpoint,
            token,
            wrong_key,
            StatusCode::GONE,
        )
        .await;
    }
    for _ in 0..2 {
        call(
            &app,
            post,
            cleanup_endpoint,
            token,
            active["key"].clone(),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    restarted.advance_reviews().await.unwrap();
    let status = call(
        &app,
        "GET",
        "/v1/reviews/cancel-review",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(status["phase"], "cancelled");
    assert_eq!(status["cancellationCleanup"], "confirmed");
    assert!(status["stages"]["plan"]["attempts"][0]["cleanup_confirmed_at_ms"].is_i64());

    let short_lease = Central::connect(&url, ADMIN, Duration::from_millis(1))
        .await
        .unwrap();
    let app = short_lease.router();
    for (id, expired, cleanup) in [
        ("cancel-queued-review", false, "not_required"),
        ("cancel-expired-review", true, "confirmed"),
    ] {
        call(
            &app,
            post,
            "/v1/reviews",
            ADMIN,
            json!({"id":id,"project":"pika","revision":revision,"patch":"diff --git a/b b/b","prompt":"Cancel this."}),
            StatusCode::CREATED,
        )
        .await;
        short_lease.advance_reviews().await.unwrap();
        if expired {
            let assignment = call(
                &app,
                post,
                claim,
                token,
                request_worker("orchestrator"),
                StatusCode::OK,
            )
            .await;
            tokio::time::sleep(Duration::from_millis(2)).await;
            call(
                &app,
                post,
                cleanup_endpoint,
                token,
                assignment["key"].clone(),
                StatusCode::CONFLICT,
            )
            .await;
            short_lease.reap_expired().await.unwrap();
            call(
                &app,
                post,
                cleanup_endpoint,
                token,
                assignment["key"].clone(),
                StatusCode::NO_CONTENT,
            )
            .await;
        }
        let review = format!("/v1/reviews/{id}");
        call(
            &app,
            post,
            &format!("{review}/cancel"),
            ADMIN,
            Value::Null,
            StatusCode::ACCEPTED,
        )
        .await;
        short_lease.advance_reviews().await.unwrap();
        let status = call(&app, "GET", &review, ADMIN, Value::Null, StatusCode::OK).await;
        assert_eq!(status["phase"], "cancelled");
        assert_eq!(status["stages"]["plan"]["state"], "cancelled");
        let attempts = &status["stages"]["plan"]["attempts"];
        if expired {
            assert_eq!(attempts[0]["state"], "expired");
        } else {
            assert_eq!(attempts, &json!([]));
        }
        assert_eq!(status["cancellationCleanup"], cleanup);
    }

    let review = "/v1/reviews/cancel-disconnected-review";
    call(&app, post, "/v1/reviews", ADMIN,
        json!({"id":"cancel-disconnected-review","project":"pika","revision":revision,"patch":"diff --git a/b b/b","prompt":"Cancel this."}), StatusCode::CREATED).await;
    short_lease.advance_reviews().await.unwrap();
    let disconnected = call(
        &app,
        post,
        claim,
        token,
        request_worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    call(
        &app,
        post,
        &format!("{review}/cancel"),
        ADMIN,
        Value::Null,
        StatusCode::ACCEPTED,
    )
    .await;
    short_lease.advance_reviews().await.unwrap();
    let waiting = call(&app, "GET", review, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(waiting["phase"], "cancelling");
    tokio::time::sleep(Duration::from_millis(2_010)).await;
    short_lease.advance_reviews().await.unwrap();
    let unconfirmed = call(&app, "GET", review, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(unconfirmed["phase"], "cancelled");
    assert_eq!(unconfirmed["cancellationCleanup"], "unconfirmed");
    call(
        &app,
        post,
        cleanup_endpoint,
        token,
        disconnected["key"].clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    let confirmed = call(&app, "GET", review, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(confirmed["phase"], "cancelled");
    assert_eq!(confirmed["cancellationCleanup"], "confirmed");
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn central_issues_preserve_criteria_discussion_and_project_scope() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    let project = "/v1/projects/team-a";
    let issue = "/v1/projects/team-a/issues/save-errors";
    let original = json!({"title":"Handle save errors","description":"Save can fail.","criteria":"Show the original error."});
    call(
        &service,
        "PUT",
        issue,
        ADMIN,
        original.clone(),
        StatusCode::NOT_FOUND,
    )
    .await;
    for (path, name) in [(project, "Team A"), ("/v1/projects/team-b", "Team B")] {
        let payload = json!({"name":name});
        call(
            &service,
            "PUT",
            path,
            OTHER,
            payload.clone(),
            StatusCode::UNAUTHORIZED,
        )
        .await;
        call(
            &service,
            "PUT",
            path,
            ADMIN,
            payload.clone(),
            StatusCode::CREATED,
        )
        .await;
        call(&service, "PUT", path, ADMIN, payload, StatusCode::OK).await;
    }
    let projects = call(
        &service,
        "GET",
        "/v1/projects?after=team-a",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(projects[0]["id"], "team-b");
    let created = call(
        &service,
        "PUT",
        issue,
        ADMIN,
        original.clone(),
        StatusCode::CREATED,
    )
    .await;
    assert_eq!(created["version"], 1);
    call(
        &service,
        "PUT",
        issue,
        ADMIN,
        original.clone(),
        StatusCode::OK,
    )
    .await;
    let changed = json!({"version":1,"title":"Handle save errors","description":"Save can fail.","criteria":"Show the original error and keep the form."});
    let updated = call(
        &service,
        "PATCH",
        issue,
        ADMIN,
        changed.clone(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(updated["version"], 2);
    call(
        &service,
        "PATCH",
        issue,
        ADMIN,
        changed,
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &service,
        "PUT",
        issue,
        ADMIN,
        original.clone(),
        StatusCode::CONFLICT,
    )
    .await;
    let other = "/v1/projects/team-b/issues/save-errors";
    call(&service, "PUT", other, ADMIN, original, StatusCode::CREATED).await;
    let notes = &format!("{issue}/comments");
    let first = call(
        &service,
        "POST",
        notes,
        ADMIN,
        json!({"id":"note-1","body":"The form should remain editable."}),
        StatusCode::CREATED,
    )
    .await;
    assert_eq!(
        call(
            &service,
            "POST",
            notes,
            ADMIN,
            json!({"id":"note-1","body":"The form should remain editable."}),
            StatusCode::OK
        )
        .await,
        first
    );
    call(
        &service,
        "POST",
        notes,
        ADMIN,
        json!({"id":"note-1","body":"Different text"}),
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &service,
        "POST",
        notes,
        ADMIN,
        json!({"id":"note-2","body":"Agreed."}),
        StatusCode::CREATED,
    )
    .await;
    let review = |id: &str, project: &str, issue: &str| {
        json!({
            "id":id,"project":project,"issueId":issue,"revision":"a".repeat(40),"patch":"patch","prompt":"Review the change.",
        })
    };
    call(
        &service,
        "POST",
        "/v1/reviews",
        ADMIN,
        review("unknown-issue", "team-a", "missing"),
        StatusCode::NOT_FOUND,
    )
    .await;
    call(
        &service,
        "POST",
        "/v1/reviews",
        ADMIN,
        review("first-issue-review", "team-a", "save-errors"),
        StatusCode::CREATED,
    )
    .await;
    call(
        &service,
        "POST",
        "/v1/reviews",
        ADMIN,
        review("second-issue-review", "team-a", "save-errors"),
        StatusCode::CREATED,
    )
    .await;
    drop(service);
    let restarted = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    let state = call(&restarted, "GET", issue, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(
        state["criteria"],
        "Show the original error and keep the form."
    );
    assert_eq!(state["reviews"].as_array().unwrap().len(), 2);
    let state = call(&restarted, "GET", other, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(state["reviews"], json!([]));
    let comments = call(
        &restarted,
        "GET",
        &format!("{notes}?after={}", first["cursor"]),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(comments.as_array().unwrap().len(), 1);
    assert_eq!(comments[0]["id"], "note-2");
    let issues = call(
        &restarted,
        "GET",
        "/v1/projects/team-a/issues",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(issues[0]["version"], 2);
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn workspace_operator_cannot_administer_devices_or_unlinked_reviews() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let assets = env::temp_dir().join(format!("pika-operator-web-{}", std::process::id()));
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(
        assets.join("central.html"),
        "<!doctype html><title>Workspace</title>",
    )
    .unwrap();
    let server = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    assert!(server.clone().with_workspace_ui(&assets, ADMIN).is_err());
    let app = server.with_workspace_ui(&assets, OTHER).unwrap().router();
    let page = app
        .clone()
        .oneshot(
            Request::get("/workspace/operator-project/first")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(page.status(), StatusCode::OK);
    assert_eq!(page.headers()["x-content-type-options"], "nosniff");
    assert_eq!(page.headers()["cache-control"], "no-store");
    assert!(page.headers().contains_key("content-security-policy"));
    call(
        &app,
        "GET",
        "/v1/operator/session",
        ADMIN,
        Value::Null,
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "GET",
        "/v1/operator/session",
        OTHER,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/projects/operator-project",
        OTHER,
        json!({"name":"Operations"}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/projects/operator-project/issues/first",
        OTHER,
        json!({"title":"Issue","description":"Check this","criteria":"Verify."}),
        StatusCode::CREATED,
    )
    .await;
    let request = json!({"id":"operator-unlinked","project":"operator-project","revision":"a".repeat(40),
                         "patch":"test","prompt":"Check the work"});
    call(
        &app,
        "POST",
        "/v1/reviews",
        OTHER,
        request.clone(),
        StatusCode::BAD_REQUEST,
    )
    .await;
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        request,
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "GET",
        "/v1/reviews/operator-unlinked",
        OTHER,
        Value::Null,
        StatusCode::NOT_FOUND,
    )
    .await;
    call(
        &app,
        "POST",
        "/v1/reviews/operator-unlinked/cancel",
        OTHER,
        Value::Null,
        StatusCode::NOT_FOUND,
    )
    .await;
    let unrelated_trace = "0123456789abcdef0123456789abcdef";
    let request = Request::builder()
        .method("POST")
        .uri("/v1/reviews")
        .header("authorization", format!("Bearer {OTHER}"))
        .header("content-type", "application/json")
        .header(
            "traceparent",
            format!("00-{unrelated_trace}-1122334455667788-01"),
        )
        .body(Body::from(
            json!({"id":"operator-linked","project":"operator-project",
            "issueId":"first","revision":"a".repeat(40),"patch":"test","prompt":"Check issue"})
            .to_string(),
        ))
        .unwrap();
    assert_eq!(
        app.clone().oneshot(request).await.unwrap().status(),
        StatusCode::CREATED
    );
    let review = call(
        &app,
        "GET",
        "/v1/reviews/operator-linked",
        OTHER,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_ne!(review["traceId"], unrelated_trace);
    call(&app, "PUT", "/v1/admin/devices/operator-device", OTHER,
        json!({"enrollment_token":GRANT,"projects":["operator-project"],"profiles":["orchestrator"],"capacity":1}), StatusCode::UNAUTHORIZED).await;
    call(&app, "POST", "/v1/jobs", OTHER,
        json!({"id":"operator-job","project":"operator-project","profile":"orchestrator","input":{},"max_attempts":1}), StatusCode::UNAUTHORIZED).await;
    std::fs::remove_dir_all(assets).unwrap();
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn review_tasks_share_durable_state_and_operator_permissions() {
    use base64::{Engine, engine::general_purpose::STANDARD};

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let grant = "91".repeat(32);
    let device = "92".repeat(32);
    let assets = env::temp_dir().join(format!("pika-task-web-{}", std::process::id()));
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(assets.join("central.html"), "<title>Tasks</title>").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_workspace_ui(&assets, OTHER)
        .unwrap();
    let app = service.router();
    call(
        &app,
        "PUT",
        "/v1/projects/task-project",
        ADMIN,
        json!({"name":"Tasks"}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/projects/task-project/issues/safety",
        ADMIN,
        json!({"title":"Review","description":"Check the change","criteria":"Check evidence"}),
        StatusCode::CREATED,
    )
    .await;
    let request = json!({"requestId":"review-run","project":"task-project","issueId":"safety",
        "outcome":"# Audit behavior", "constraints":["Inspect only this revision"],
        "criteria":["Cite a changed line"],"review":{"revision":"a".repeat(40),"patch":"diff --git a/x b/x"}});
    let mut unlinked = request.clone();
    unlinked.as_object_mut().unwrap().remove("issueId");
    call(
        &app,
        "POST",
        "/v1/tasks",
        OTHER,
        unlinked.clone(),
        StatusCode::BAD_REQUEST,
    )
    .await;
    unlinked["project"] = json!("task-missing-project");
    call(
        &app,
        "POST",
        "/v1/tasks",
        ADMIN,
        unlinked,
        StatusCode::NOT_FOUND,
    )
    .await;
    let created = call(
        &app,
        "POST",
        "/v1/tasks",
        OTHER,
        request.clone(),
        StatusCode::ACCEPTED,
    )
    .await;
    assert_eq!(created["id"], "task-review-run");
    assert_eq!(created["state"], "queued");
    assert_eq!(created["outcome"], "# Audit behavior");
    assert_eq!(created["constraints"], request["constraints"]);
    assert_eq!(created["criteria"], request["criteria"]);
    assert_eq!(
        call(
            &app,
            "POST",
            "/v1/tasks",
            OTHER,
            request.clone(),
            StatusCode::OK
        )
        .await,
        created
    );
    let mut different = request;
    different["constraints"] = json!(["Changed"]);
    call(
        &app,
        "POST",
        "/v1/tasks",
        OTHER,
        different,
        StatusCode::CONFLICT,
    )
    .await;

    let events = "/v1/tasks/task-review-run/events";
    let initial = call(&app, "GET", events, OTHER, Value::Null, StatusCode::OK).await;
    assert_eq!(initial["events"].as_array().unwrap().len(), 1);
    let accepted = initial["events"][0].clone();
    assert_eq!(accepted["phase"], "planning");
    assert_eq!(accepted["state"], "queued");
    assert!(accepted["createdAtMs"].as_i64().unwrap() > 0);
    let after = format!("{events}?after={}", accepted["cursor"].as_i64().unwrap());
    call(
        &app,
        "GET",
        &format!("{events}?after=-1"),
        OTHER,
        Value::Null,
        StatusCode::BAD_REQUEST,
    )
    .await;
    let listed = call(
        &app,
        "GET",
        "/v1/tasks?project=task-project&issue=safety&state=queued",
        OTHER,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(listed["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(listed["tasks"][0]["id"], created["id"]);
    assert_eq!(listed["tasks"][0]["kind"], "review");
    call(
        &app,
        "GET",
        "/v1/tasks?issue=safety",
        OTHER,
        Value::Null,
        StatusCode::BAD_REQUEST,
    )
    .await;
    call(
        &app,
        "POST",
        "/v1/tasks/task-review-run/answer",
        OTHER,
        json!({"questionId":"x","answer":"y"}),
        StatusCode::CONFLICT,
    )
    .await;

    call(&app, "PUT", "/v1/admin/devices/task-device", ADMIN,
        json!({"enrollment_token":grant,"projects":["task-project"],"profiles":["orchestrator"],"capacity":1}),
        StatusCode::CREATED).await;
    call(
        &app,
        "POST",
        "/v1/devices/task-device/enroll",
        &grant,
        json!({"credential":device}),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    service.advance_reviews().await.unwrap();
    assert_eq!(
        call(&app, "GET", &after, OTHER, Value::Null, StatusCode::OK).await["events"],
        json!([])
    );
    let job = call(
        &app,
        "POST",
        "/v1/devices/task-device/claim",
        &device,
        json!({"worker":"planner","profiles":["orchestrator"],"capacity":1}),
        StatusCode::OK,
    )
    .await;
    let artifact: Value = serde_json::from_slice(
        &STANDARD
            .decode(
                job["job"]["input"]["artifact"]["content_base64"]
                    .as_str()
                    .unwrap(),
            )
            .unwrap(),
    )
    .unwrap();
    assert_eq!(artifact["workflow"], "review");
    assert_eq!(
        artifact["prompt"],
        "# Audit behavior\n\nConstraints:\n- Inspect only this revision\n\nAcceptance criteria:\n- Cite a changed line"
    );
    let storage = sqlx::PgPool::connect(&url).await.unwrap();
    let stored: String = sqlx::query_scalar(
        "SELECT request->>'prompt' FROM pika_review_workflows WHERE id = 'task-review-run'",
    )
    .fetch_one(&storage)
    .await
    .unwrap();
    assert_eq!(artifact["prompt"], stored);
    let cancelled = call(
        &app,
        "POST",
        "/v1/tasks/task-review-run/cancel",
        OTHER,
        Value::Null,
        StatusCode::ACCEPTED,
    )
    .await;
    assert_eq!(cancelled["phase"], "cancelling");
    call(
        &app,
        "POST",
        "/v1/devices/task-device/cleanup",
        &device,
        job["key"].clone(),
        StatusCode::NO_CONTENT,
    )
    .await;

    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        json!({"id":"old-task-review","project":"task-project",
        "revision":"a".repeat(40),"patch":"diff --git a/x b/x","prompt":"Legacy admission"}),
        StatusCode::CREATED,
    )
    .await;
    for (method, suffix) in [
        ("GET", ""),
        ("GET", "/events"),
        ("POST", "/answer"),
        ("POST", "/cancel"),
    ] {
        call(
            &app,
            method,
            &format!("/v1/tasks/old-task-review{suffix}"),
            OTHER,
            Value::Null,
            StatusCode::NOT_FOUND,
        )
        .await;
    }
    assert_eq!(
        call(
            &app,
            "GET",
            "/v1/tasks/old-task-review",
            ADMIN,
            Value::Null,
            StatusCode::OK
        )
        .await["outcome"],
        "Legacy admission"
    );

    let restarted = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_workspace_ui(&assets, OTHER)
        .unwrap();
    let app = restarted.router();
    restarted.advance_reviews().await.unwrap();
    let replayed = call(&app, "GET", &after, OTHER, Value::Null, StatusCode::OK).await;
    assert_eq!(replayed["state"], "cancelled");
    let transitions = replayed["events"].as_array().unwrap();
    assert_eq!(transitions.len(), 2);
    assert_eq!(transitions[0]["phase"], "cancelling");
    assert_eq!(transitions[1]["phase"], "cancelled");
    assert!(
        transitions[1]["cursor"].as_i64().unwrap() > transitions[0]["cursor"].as_i64().unwrap()
    );
    let visible = call(
        &app,
        "GET",
        "/v1/tasks?project=task-project",
        OTHER,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(visible["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(visible["tasks"][0]["state"], "cancelled");
    std::fs::remove_dir_all(assets).unwrap();
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn task_pages_keep_scoped_cursors_across_state_transitions() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let assets = env::temp_dir().join(format!("pika-task-page-web-{}", std::process::id()));
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(assets.join("central.html"), "<title>Task pages</title>").unwrap();
    let app = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_workspace_ui(&assets, OTHER)
        .unwrap()
        .router();
    call(
        &app,
        "PUT",
        "/v1/projects/page-project",
        ADMIN,
        json!({"name":"Task pages"}),
        StatusCode::CREATED,
    )
    .await;
    for issue in ["page-issue", "alternate"] {
        call(
            &app,
            "PUT",
            &format!("/v1/projects/page-project/issues/{issue}"),
            ADMIN,
            json!({"title":"Review","description":"Check the change","criteria":"Check evidence"}),
            StatusCode::CREATED,
        )
        .await;
    }
    let revision = "a".repeat(40);
    for number in 0..52 {
        call(
            &app,
            "POST",
            "/v1/reviews",
            ADMIN,
            json!({"id":format!("page-review-{number:02}"),
            "project":"page-project", "issueId":"page-issue", "revision":revision,
            "patch":"diff --git a/x b/x", "prompt":"Read change"}),
            StatusCode::CREATED,
        )
        .await;
    }
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        json!({"id":"page-hidden-review",
        "project":"page-project", "revision":revision,
        "patch":"diff --git a/x b/x", "prompt":"Read hidden change"}),
        StatusCode::CREATED,
    )
    .await;

    let query = "/v1/tasks?project=page-project&issue=page-issue&state=queued";
    let first = call(&app, "GET", query, OTHER, Value::Null, StatusCode::OK).await;
    let page = first["tasks"].as_array().unwrap();
    assert_eq!(page.len(), 50);
    assert_eq!(page[0]["id"], "page-review-51");
    assert_eq!(page[49]["id"], "page-review-02");
    assert_eq!(first["nextCursor"], "page-review-02");

    let storage = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query("UPDATE pika_review_workflows SET phase = 'failed' WHERE id = 'page-review-02'")
        .execute(&storage)
        .await
        .unwrap();
    let second = call(
        &app,
        "GET",
        &format!("{query}&after=page-review-02"),
        OTHER,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    let page = second["tasks"].as_array().unwrap();
    assert_eq!(page.len(), 2);
    assert_eq!(page[0]["id"], "page-review-01");
    assert_eq!(page[1]["id"], "page-review-00");
    assert!(second["nextCursor"].is_null());
    for query in [
        "/v1/tasks?project=page-project&after=page-hidden-review",
        "/v1/tasks?project=foreign-project&after=page-review-02",
        "/v1/tasks?project=page-project&issue=alternate&after=page-review-02",
    ] {
        call(
            &app,
            "GET",
            query,
            OTHER,
            Value::Null,
            StatusCode::NOT_FOUND,
        )
        .await;
    }
    std::fs::remove_dir_all(assets).unwrap();
}
