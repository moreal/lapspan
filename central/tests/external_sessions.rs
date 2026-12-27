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
const TOKENS: [&str; 2] = [
    "1111111111111111111111111111111111111111111111111111111111111111",
    "2222222222222222222222222222222222222222222222222222222222222222",
];
const INSTANCE: &str = "33333333333333333333333333333333";
const RESERVED: i64 = 6_000_000_000;

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    token: &str,
    body: Value,
) -> (StatusCode, Value) {
    let request = Request::builder()
        .method(method)
        .uri(path)
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap_or_default())
}

fn session() -> Value {
    let native = json!({"support":"native"});
    json!({
        "attempt":1,"start":"first","backend":"boat","agent":"pi","model":"openrouter:fixture/model",
        "networkHosts":["openrouter.ai"],"runMs":3_600_000,"modelLimitNanoUsd":"5000000000",
        "sandboxLimitNanoUsd":"1000000000","baseRevision":"a".repeat(40),"step":"reserving",
        "outcome":null,"settled":false,"sandboxId":null,"createdAtMs":1,"startedAtMs":null,
        "deadlineAtMs":null,"releasedAtMs":null,"modelCostNanoUsd":null,"sandboxCostNanoUsd":null,
        "followUps":[],"artifacts":[],"cleanupSinceMs":null,"lastError":null,"retryAtMs":null,
        "capabilities":{"start":native,"list":native,"status":native,"events":native,
            "followUp":native,"stop":native,"collect":native,"release":native},
    })
}

fn scoped(request: &str, mut fields: Value) -> Value {
    fields["executorId"] = json!("workbench");
    fields["localInstance"] = json!(INSTANCE);
    fields["localRequestId"] = json!(request);
    fields
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in LAPSPAN_CENTRAL_TEST_DATABASE"]
async fn external_sessions_hold_and_settle_the_project_budget_once() {
    let url = env::var("LAPSPAN_CENTRAL_TEST_DATABASE").unwrap();
    let executors = json!({
        "home":{"executorId":"workbench","token":TOKENS[0]},
        "foreign":{"executorId":"workbench","token":TOKENS[1]},
    });
    let app = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_implementation_executors(&executors.to_string())
        .unwrap()
        .router();
    let db = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::raw_sql(
        "INSERT INTO pika_projects (id,name,budget_nano_usd)
         VALUES ('home','Home',7000000000), ('foreign','Foreign',NULL);
         INSERT INTO pika_model_rates (provider,model,version,rates)
         VALUES ('fixture','fixture','v1','{\"input\":1,\"output\":1,\"cacheRead\":1,\"cacheWrite\":1}');",
    )
    .execute(&db)
    .await
    .unwrap();
    for project in ["home", "foreign"] {
        let submitted = call(
            &app,
            "POST",
            "/v1/tasks",
            ADMIN,
            json!({"requestId":project,"project":project,"outcome":"Change it.","externalAgent":"boat"}),
        )
        .await;
        assert_eq!(submitted.0, StatusCode::ACCEPTED, "{}", submitted.1);
    }
    let plan = "%7B%22backend%22:%22boat%22,%22agent%22:%22pi%22,%22model%22:%22m%22,%22networkHosts%22:%5B%22openrouter.ai%22%5D,%22runMs%22:1000,%22modelLimitNanoUsd%22:%221%22,%22sandboxLimitNanoUsd%22:%221%22%7D";
    let poll = json!({"executorId":"workbench","localInstance":INSTANCE});
    let (_, none) = call(
        &app,
        "POST",
        "/v1/project-executor/home/poll?externalAgent=true",
        TOKENS[0],
        poll.clone(),
    )
    .await;
    assert_eq!(none["tasks"], json!([]));
    let mut requests = Vec::new();
    for (project, token) in [("home", TOKENS[0]), ("foreign", TOKENS[1])] {
        let (status, polled) = call(
            &app,
            "POST",
            &format!("/v1/project-executor/{project}/poll?externalAgent={plan}"),
            token,
            poll.clone(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let request = &polled["tasks"][0]["localRequest"];
        assert_eq!(request["externalAgent"], "boat");
        requests.push(request["requestId"].as_str().unwrap().to_owned());
    }
    let request = requests[0].as_str();
    let base = "/v1/project-executor/home/external-sessions";
    let reservation = scoped(request, json!({"session":session()}));
    let reserve = async |id: &str| {
        call(
            &app,
            "PUT",
            &format!("{base}/{id}/reservation"),
            TOKENS[0],
            reservation.clone(),
        )
        .await
    };
    let (first, second) = tokio::join!(reserve("one"), reserve("two"));
    let mut statuses = [first.0, second.0];
    statuses.sort();
    assert_eq!(
        statuses,
        [StatusCode::NO_CONTENT, StatusCode::PAYMENT_REQUIRED]
    );
    let (id, denied) = if first.0 == StatusCode::NO_CONTENT {
        ("one", second.1)
    } else {
        ("two", first.1)
    };
    assert_eq!(denied["requiredNanoUsd"], RESERVED.to_string());
    assert_eq!(reserve(id).await.0, StatusCode::NO_CONTENT);
    let budget = async || {
        call(&app, "GET", "/v1/projects/home/budget", ADMIN, Value::Null)
            .await
            .1["budget"]
            .clone()
    };
    assert_eq!(budget().await["reservedNanoUsd"], RESERVED.to_string());
    let model_call = json!({"run":"other","provider":"fixture","model":"fixture","version":"v1",
        "estimate":{"input":1_000_000_000,"output":1,"cacheRead":0,"cacheWrite":0}});
    let (status, _) = call(
        &app,
        "PUT",
        "/v1/projects/home/model-requests/call/reservation",
        ADMIN,
        model_call,
    )
    .await;
    assert_eq!(status, StatusCode::PAYMENT_REQUIRED);

    let report =
        async |token: &str, project: &str, request: &str, revision: i64, session: Value| {
            call(
                &app,
                "PUT",
                &format!("/v1/project-executor/{project}/external-sessions/{id}/report"),
                token,
                scoped(request, json!({"revision":revision,"session":session})),
            )
            .await
            .0
        };
    let mut done = session();
    done["step"] = json!("released");
    done["outcome"] = json!("candidate");
    done["modelCostNanoUsd"] = json!("40");
    done["sandboxCostNanoUsd"] = json!("2");
    assert_eq!(
        report(TOKENS[1], "home", request, 9, done.clone()).await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        report(TOKENS[1], "foreign", &requests[1], 9, done.clone()).await,
        StatusCode::NOT_FOUND
    );
    let mut invalid = done.clone();
    invalid["lastError"] = json!("private\nmessage");
    assert_eq!(
        report(TOKENS[0], "home", request, 9, invalid).await,
        StatusCode::BAD_REQUEST
    );
    let mut cheaper = done.clone();
    cheaper["modelLimitNanoUsd"] = json!("1");
    assert_eq!(
        report(TOKENS[0], "home", request, 9, cheaper).await,
        StatusCode::CONFLICT
    );
    assert_eq!(
        report(TOKENS[0], "home", request, 5, done.clone()).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(budget().await["reservedNanoUsd"], RESERVED.to_string());
    done["settled"] = json!(true);
    assert_eq!(
        report(TOKENS[0], "home", request, 6, done.clone()).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        report(TOKENS[0], "home", request, 4, session()).await,
        StatusCode::NO_CONTENT
    );
    done["modelCostNanoUsd"] = json!("41");
    assert_eq!(
        report(TOKENS[0], "home", request, 7, done).await,
        StatusCode::NO_CONTENT
    );
    let settled = budget().await;
    assert_eq!(settled["estimatedSpentNanoUsd"], "42");
    assert_eq!(settled["reservedNanoUsd"], "0");

    let task = call(
        &app,
        "GET",
        "/v1/tasks/implementation-home",
        ADMIN,
        Value::Null,
    )
    .await
    .1;
    assert_eq!(task["externalSessions"][0]["step"], "released");
    let (_, listed) = call(
        &app,
        "GET",
        "/v1/projects/foreign/external-sessions",
        ADMIN,
        Value::Null,
    )
    .await;
    assert_eq!(listed["sessions"], json!([]));
    assert_eq!(reserve("three").await.0, StatusCode::NO_CONTENT);
    let (cancelled, _) = call(
        &app,
        "POST",
        "/v1/tasks/implementation-home/cancel",
        ADMIN,
        json!({}),
    )
    .await;
    assert_eq!(cancelled, StatusCode::ACCEPTED);
    assert_eq!(reserve("four").await.0, StatusCode::CONFLICT);
}
