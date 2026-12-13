use std::{env, time::Duration};

use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode},
};
use http_body_util::BodyExt;
use lapspan_central::Central;
use serde_json::{Value, json};
use tower::ServiceExt;

const ADMIN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const OPERATOR: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SESSION: &str =
    "task-central-00000000000000000000000000000000-implementation-11111111111111111111111111111111";

async fn summary(app: &Router, path: &str, token: &str, status: StatusCode) -> Value {
    let request = Request::get(path)
        .header("authorization", format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), status);
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in LAPSPAN_CENTRAL_TEST_DATABASE"]
async fn run_budget_lists_bounded_priced_calls_without_private_metadata() {
    let url = env::var("LAPSPAN_CENTRAL_TEST_DATABASE").unwrap();
    let assets = env::temp_dir().join(format!("lapspan-budget-web-{}", std::process::id()));
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(assets.join("central.html"), "<title>Budget</title>").unwrap();
    let app = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_workspace_ui(&assets, OPERATOR)
        .unwrap()
        .router();
    let db = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::raw_sql(
        "INSERT INTO pika_projects (id,name) VALUES ('call-history','Calls'), ('foreign-history','Foreign');
         INSERT INTO pika_model_rates (provider,model,version,rates)
         VALUES ('metered','model/test','v1','{\"input\":2,\"output\":3,\"cacheRead\":1,\"cacheWrite\":2}');
         INSERT INTO pika_model_requests
             (project,id,run,provider,model,version,estimate,reserved_nano_usd,reserved_at)
         SELECT project,id,run,'metered','model/test','v1','{}',10,reserved_at
         FROM (VALUES
             ('call-history','implementation-call','implementation',to_timestamp(100)),
             ('call-history','review-call','review',to_timestamp(100)),
             ('call-history','untimed-call','review',to_timestamp(101)),
             ('call-history','past-call','review',NULL),
             ('foreign-history','foreign-call','review',to_timestamp(102))
         ) calls(project,id,run,reserved_at);
         INSERT INTO pika_model_requests
             (project,id,run,provider,model,version,estimate,reserved_nano_usd,reserved_at)
         SELECT 'call-history','batch-'||n,'large','metered','model/test','v1','{}',0,to_timestamp(n)
         FROM generate_series(1,129) n;",
    )
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE pika_model_requests SET reported=true,
            usage='{\"input\":1,\"output\":2,\"cacheRead\":3,\"cacheWrite\":4}',cost_nano_usd=19,
            trace_observation='{\"startedAtMs\":105000.25,\"durationMs\":2.5,\"outcome\":\"succeeded\"}',
            lease_owner=$1
         WHERE id='implementation-call'",
    )
    .bind(sqlx::types::Json(json!({
        "kind":"project_executor", "session_id":SESSION, "credential_digest":"private-owner",
    })))
    .execute(&db)
    .await
    .unwrap();
    sqlx::raw_sql(
        "UPDATE pika_model_requests SET reported=true,
            usage='{\"input\":0,\"output\":0,\"cacheRead\":0,\"cacheWrite\":0}',cost_nano_usd=0,
            trace_observation='{\"startedAtMs\":102000,\"durationMs\":8,\"outcome\":\"succeeded\"}',
            lease_owner='{\"key\":{\"job\":\"review-planner\",\"generation\":1},\"credential_digest\":\"private-owner\"}'
         WHERE id='review-call';
         UPDATE pika_model_requests SET reported=true,
            trace_observation='{\"startedAtMs\":\"unknown\",\"durationMs\":-1}'
         WHERE id='past-call';",
    )
    .execute(&db)
    .await
    .unwrap();

    let path = "/v1/projects/call-history/budget";
    let implementation = summary(
        &app,
        &format!("{path}?run=implementation"),
        OPERATOR,
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        implementation["modelCalls"],
        json!([{
            "requestId":"implementation-call","model":"model/test","provider":"metered","sessionId":SESSION,
            "state":"succeeded","startedAtMs":105000.25,"finishedAtMs":105002.75,"inputTokens":1,"outputTokens":2,
            "cacheReadTokens":3,"cacheWriteTokens":4,"costNanoUsd":"19"
        }])
    );
    let review_path = format!("{path}?run=review");
    summary(&app, &review_path, "invalid", StatusCode::UNAUTHORIZED).await;
    let review = summary(&app, &review_path, OPERATOR, StatusCode::OK).await;
    assert_eq!(review["usage"]["unknownRequests"], 1);
    assert_eq!(
        review["modelCalls"],
        json!([
            {"requestId":"review-call","model":"model/test","provider":"metered","state":"succeeded","startedAtMs":102000,
             "finishedAtMs":102008,"inputTokens":0,"outputTokens":0,"cacheReadTokens":0,"cacheWriteTokens":0,
             "costNanoUsd":"0"},
            {"requestId":"untimed-call","model":"model/test","provider":"metered"},
            {"requestId":"past-call","model":"model/test","provider":"metered"}
        ])
    );
    let large = summary(&app, &format!("{path}?run=large"), ADMIN, StatusCode::OK).await;
    assert_eq!(large["modelCallsTruncated"], true);
    let calls = large["modelCalls"].as_array().unwrap();
    assert_eq!(calls.len(), 128);
    for (call, expected) in calls.iter().zip((2..=129).rev()) {
        assert_eq!(call["requestId"], format!("batch-{expected}"));
    }
    for query in [path.to_owned(), format!("{path}?run=empty")] {
        let response = summary(&app, &query, ADMIN, StatusCode::OK).await;
        assert!(response.get("modelCalls").is_none());
        assert!(response.get("modelCallsTruncated").is_none());
    }
    std::fs::remove_dir_all(assets).unwrap();
}
