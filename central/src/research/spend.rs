use sqlx::PgConnection;

use crate::ApiError;

pub(super) async fn reserve(
    db: &mut PgConnection,
    project: &str,
    experiment: &str,
    cap: u64,
) -> Result<bool, ApiError> {
    let cap = i64::try_from(cap).map_err(|_| ApiError::Invalid("invalid research budget"))?;
    let prior = sqlx::query_as::<_, (i64, bool)>(
        "SELECT cap_nano_usd, closed FROM pika_research_spend WHERE project=$1 AND experiment=$2",
    )
    .bind(project)
    .bind(experiment)
    .fetch_optional(&mut *db)
    .await?;
    if let Some((prior, closed)) = prior {
        if prior != cap {
            return Err(ApiError::Conflict);
        }
        return Ok(!closed);
    }
    let reserved = sqlx::query(
        "INSERT INTO pika_research_spend (project,experiment,cap_nano_usd)
         SELECT project,$2,$3 FROM pika_project_model_budget
         WHERE project=$1 AND (budget_nano_usd IS NULL OR budget_nano_usd >= spent + reserved + $3::bigint)",
    )
    .bind(project)
    .bind(experiment)
    .bind(cap)
    .execute(db)
    .await?
    .rows_affected();
    Ok(reserved == 1)
}

pub(super) async fn bind_job(
    db: &mut PgConnection,
    project: &str,
    experiment: &str,
    job: &str,
) -> Result<(), ApiError> {
    let bound = sqlx::query(
        "INSERT INTO pika_research_spend_jobs (project,experiment,job) VALUES ($1,$2,$3)
         ON CONFLICT (project,job) DO NOTHING",
    )
    .bind(project)
    .bind(experiment)
    .bind(job)
    .execute(&mut *db)
    .await?
    .rows_affected();
    if bound == 0 {
        let same = sqlx::query_scalar::<_, bool>(
            "SELECT experiment=$2 FROM pika_research_spend_jobs WHERE project=$1 AND job=$3",
        )
        .bind(project)
        .bind(experiment)
        .bind(job)
        .fetch_one(db)
        .await?;
        if !same {
            return Err(ApiError::Conflict);
        }
    }
    Ok(())
}

pub(super) async fn close(
    db: &mut PgConnection,
    project: &str,
    experiment: &str,
) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE pika_research_spend SET closed=true WHERE project=$1 AND experiment=$2 AND NOT closed",
    )
    .bind(project)
    .bind(experiment)
    .execute(db)
    .await?;
    Ok(())
}

pub(super) async fn cost(db: &mut PgConnection, project: &str, job: &str) -> Result<u64, ApiError> {
    let cost = sqlx::query_scalar::<_, i64>(
        "SELECT COALESCE(SUM(cost_nano_usd), 0)::bigint
         FROM pika_model_requests WHERE project=$1 AND run=$2",
    )
    .bind(project)
    .bind(job)
    .fetch_one(db)
    .await?;
    u64::try_from(cost).map_err(|_| ApiError::Storage)
}

pub(super) async fn settled(
    db: &mut PgConnection,
    project: &str,
    job: &str,
) -> Result<bool, ApiError> {
    Ok(sqlx::query_scalar(
        "SELECT COALESCE(bool_and(cost_nano_usd IS NOT NULL), false)
         FROM pika_model_requests WHERE project=$1 AND run=$2",
    )
    .bind(project)
    .bind(job)
    .fetch_one(db)
    .await?)
}

pub(super) async fn within_limit(
    db: &mut PgConnection,
    project: &str,
    experiment: &str,
) -> Result<bool, ApiError> {
    Ok(sqlx::query_scalar(
        "SELECT committed <= cap_nano_usd
         FROM pika_research_model_budget WHERE project=$1 AND experiment=$2",
    )
    .bind(project)
    .bind(experiment)
    .fetch_one(db)
    .await?)
}

#[cfg(test)]
mod tests {
    use axum::{
        Router,
        body::Body,
        http::{Request, StatusCode},
        response::Response,
    };
    use http_body_util::BodyExt;
    use serde_json::{Value, json};
    use tower::ServiceExt;

    use super::*;

    const ADMIN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    async fn request(app: &Router, method: &str, path: &str, body: Value) -> Response {
        app.clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    .header("authorization", format!("Bearer {ADMIN}"))
                    .header("content-type", "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap()
    }

    async fn quote(app: &Router, project: &str, id: &str, run: &str, input: i64) -> StatusCode {
        request(
            app,
            "PUT",
            &format!("/v1/projects/{project}/model-requests/{id}/reservation"),
            json!({"run":run,"provider":"research-budget-test","model":"fixture","version":"v1",
                "estimate":{"input":input,"output":0,"cacheRead":0,"cacheWrite":0}}),
        )
        .await
        .status()
    }

    async fn budget(app: &Router, project: &str) -> Value {
        let response = request(
            app,
            "GET",
            &format!("/v1/projects/{project}/budget"),
            Value::Null,
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        serde_json::from_slice::<Value>(&response.into_body().collect().await.unwrap().to_bytes())
            .unwrap()["budget"]
            .clone()
    }

    #[tokio::test]
    #[ignore = "requires LAPSPAN_CENTRAL_TEST_DATABASE"]
    async fn experiment_budget_covers_calls_once_across_stages_and_retries() {
        let url = std::env::var("LAPSPAN_CENTRAL_TEST_DATABASE").unwrap();
        let app = crate::Central::connect(&url, ADMIN, std::time::Duration::from_secs(30))
            .await
            .unwrap()
            .router();
        let pool = sqlx::PgPool::connect(&url).await.unwrap();
        let project: String = sqlx::query_scalar("SELECT gen_random_uuid()::text")
            .fetch_one(&pool)
            .await
            .unwrap();
        let mut tx = pool.begin().await.unwrap();
        sqlx::query(
            "INSERT INTO pika_projects (id,name,budget_nano_usd) VALUES ($1,'Spend fixture',100)",
        )
        .bind(&project)
        .execute(&mut *tx)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO pika_model_rates (provider,model,version,rates)
                     VALUES ('research-budget-test','fixture','v1',
                             '{\"input\":1,\"output\":1,\"cacheRead\":1,\"cacheWrite\":1}')
                     ON CONFLICT DO NOTHING",
        )
        .execute(&mut *tx)
        .await
        .unwrap();
        crate::budget::lock_project_in(&mut tx, &project)
            .await
            .unwrap();
        assert!(reserve(&mut tx, &project, "experiment", 80).await.unwrap());
        assert!(reserve(&mut tx, &project, "experiment", 80).await.unwrap());
        assert!(!reserve(&mut tx, &project, "another", 21).await.unwrap());
        for job in ["trial", "score", "decide"] {
            bind_job(&mut tx, &project, "experiment", job)
                .await
                .unwrap();
        }
        bind_job(&mut tx, &project, "experiment", "trial")
            .await
            .unwrap();
        tx.commit().await.unwrap();

        assert_eq!(
            budget(&app, &project).await,
            json!({
                "limitNanoUsd":"100","estimatedSpentNanoUsd":"0","reservedNanoUsd":"80","availableNanoUsd":"20",
            })
        );
        assert_eq!(
            quote(&app, &project, "ordinary-oversize", "ordinary", 21).await,
            StatusCode::PAYMENT_REQUIRED
        );
        assert_eq!(
            quote(&app, &project, "ordinary", "ordinary", 20).await,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            quote(&app, &project, "first", "trial", 35).await,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            quote(&app, &project, "first", "trial", 35).await,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            quote(&app, &project, "second", "score", 40).await,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            quote(&app, &project, "decision", "decide", 6).await,
            StatusCode::PAYMENT_REQUIRED
        );
        assert_eq!(budget(&app, &project).await["reservedNanoUsd"], "100");

        let settlement = format!("/v1/projects/{project}/model-requests/first/settlement");
        let usage = json!({"usage":{"input":10,"output":0,"cacheRead":0,"cacheWrite":0}});
        assert_eq!(
            request(&app, "PUT", &settlement, usage).await.status(),
            StatusCode::NO_CONTENT
        );
        let (a, b) = tokio::join!(
            quote(&app, &project, "retry-a", "trial", 25),
            quote(&app, &project, "retry-b", "trial", 25),
        );
        assert!(matches!(
            (a, b),
            (StatusCode::NO_CONTENT, StatusCode::PAYMENT_REQUIRED)
                | (StatusCode::PAYMENT_REQUIRED, StatusCode::NO_CONTENT)
        ));

        let mut tx = pool.begin().await.unwrap();
        crate::budget::lock_project_in(&mut tx, &project)
            .await
            .unwrap();
        assert_eq!(cost(&mut tx, &project, "trial").await.unwrap(), 10);
        assert!(!settled(&mut tx, &project, "trial").await.unwrap());
        close(&mut tx, &project, "experiment").await.unwrap();
        close(&mut tx, &project, "experiment").await.unwrap();
        tx.commit().await.unwrap();
        assert_eq!(
            quote(&app, &project, "first", "trial", 35).await,
            StatusCode::CONFLICT
        );
        assert_eq!(
            quote(&app, &project, "new", "decide", 1).await,
            StatusCode::CONFLICT
        );
        assert_eq!(
            budget(&app, &project).await,
            json!({
                "limitNanoUsd":"100","estimatedSpentNanoUsd":"10","reservedNanoUsd":"85","availableNanoUsd":"5",
            })
        );
        let retry_id = if a == StatusCode::NO_CONTENT {
            "retry-a"
        } else {
            "retry-b"
        };
        let settlement = format!("/v1/projects/{project}/model-requests/{retry_id}/settlement");
        let usage = json!({"usage":{"input":4,"output":0,"cacheRead":0,"cacheWrite":0}});
        assert_eq!(
            request(&app, "PUT", &settlement, usage).await.status(),
            StatusCode::NO_CONTENT
        );
        let mut db = pool.acquire().await.unwrap();
        assert_eq!(cost(&mut db, &project, "trial").await.unwrap(), 14);
        assert!(settled(&mut db, &project, "trial").await.unwrap());
    }
}
