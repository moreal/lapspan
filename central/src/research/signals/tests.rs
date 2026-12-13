use std::env;

use serde_json::json;
use sqlx::{Connection, PgConnection, postgres::PgPoolOptions, types::Json};

use super::{check_source, next, source};
use crate::ApiError;

async fn implementation(
    db: &mut PgConnection,
    project: &str,
    task: &str,
    state: &str,
    start: Option<u64>,
) {
    let phase = if state == "succeeded" {
        "completed"
    } else {
        state
    };
    let commit = (state == "succeeded").then(|| "a".repeat(40));
    sqlx::query(
        "INSERT INTO pika_implementation_tasks(id,project,issue_id,state,phase,observation)
         VALUES($1,$2,'issue-1',$3,$4,$5)",
    )
    .bind(task)
    .bind(project)
    .bind(state)
    .bind(phase)
    .bind(Json(json!({
        "startedAtMs":start,"finishedAtMs":200,"commitSha":commit,
        "error":"private token","resultDiff":"private patch","expected":"private oracle"
    })))
    .execute(&mut *db)
    .await
    .unwrap();
    sqlx::query("INSERT INTO pika_implementation_task_events(task_id,event) VALUES($1,$2)")
        .bind(task)
        .bind(Json(
            json!({"state":state,"phase":phase,"commitSha":commit,"error":"private event"}),
        ))
        .execute(&mut *db)
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires PostgreSQL in LAPSPAN_CENTRAL_TEST_DATABASE"]
async fn reads_project_completion_metadata_once_and_checks_source_ownership() {
    let url = env::var("LAPSPAN_CENTRAL_TEST_DATABASE").unwrap();
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&url)
        .await
        .unwrap();
    let mut db = pool.acquire().await.unwrap();
    sqlx::raw_sql(
        "CREATE TEMP TABLE pika_implementation_tasks (
             id text PRIMARY KEY, project text NOT NULL, issue_id text,
             state text NOT NULL, phase text NOT NULL, observation jsonb NOT NULL,
             request jsonb NOT NULL DEFAULT '{}', issue_requirements jsonb
         );
         CREATE TEMP TABLE pika_implementation_task_events (
             cursor bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
             task_id text NOT NULL, event jsonb NOT NULL
         );",
    )
    .execute(&mut *db)
    .await
    .unwrap();
    assert!(next(&mut db, "own", None).await.unwrap().is_none());

    implementation(&mut db, "own", "historical", "failed", Some(100)).await;
    implementation(&mut db, "own", "latest", "succeeded", Some(100)).await;
    implementation(&mut db, "own", "unstarted", "failed", None).await;
    implementation(&mut db, "other", "another-project", "failed", Some(100)).await;
    implementation(&mut db, "own", "cancelled-run", "cancelled", Some(100)).await;
    implementation(&mut db, "own", "missing-readback", "succeeded", Some(100)).await;
    sqlx::query("UPDATE pika_implementation_tasks SET observation=observation-'commitSha' WHERE id='missing-readback'")
        .execute(&mut *db)
        .await
        .unwrap();

    let mut aggregate = db.begin().await.unwrap();
    let (cursor, text) = next(&mut aggregate, "own", None).await.unwrap().unwrap();
    let retains_lock = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM pg_locks WHERE pid=pg_backend_pid() AND mode='ShareLock'
                       AND relation='pika_implementation_task_events'::regclass)",
    )
    .fetch_one(&mut *aggregate)
    .await
    .unwrap();
    assert!(!retains_lock);
    aggregate.commit().await.unwrap();
    assert_eq!(
        text,
        "Issue issue-1, implementation run latest succeeded in 100 ms."
    );
    assert!(next(&mut db, "own", Some(&cursor)).await.unwrap().is_none());

    implementation(&mut db, "own", "failed-run", "failed", Some(90)).await;
    implementation(&mut db, "own", "succeeded-run", "succeeded", Some(80)).await;
    let (cursor, text) = next(&mut db, "own", Some(&cursor)).await.unwrap().unwrap();
    assert_eq!(
        text,
        "Issue issue-1, implementation run failed-run failed in 110 ms."
    );
    let (cursor, text) = next(&mut db, "own", Some(&cursor)).await.unwrap().unwrap();
    assert_eq!(
        text,
        "Issue issue-1, implementation run succeeded-run succeeded in 120 ms."
    );
    assert!(next(&mut db, "own", Some(&cursor)).await.unwrap().is_none());

    assert!(check_source(&mut db, "own", "failed-run").await.is_ok());
    for source in ["another-project", "unknown"] {
        assert!(matches!(
            check_source(&mut db, "own", source).await,
            Err(ApiError::Invalid(_))
        ));
    }

    sqlx::query(
        "UPDATE pika_implementation_tasks SET request=$1, issue_requirements=$2,
                observation=observation || $3 WHERE id='succeeded-run'",
    )
    .bind(Json(json!({"outcome":"Add a setting","constraints":["Use plain text"],"criteria":["private oracle"]})))
    .bind(Json(json!({"title":"Settings","description":"Expose a setting","version":3,"criteria":"private oracle"})))
    .bind(Json(json!({"revision":"b".repeat(40),"resultSummary":"private answer"})))
    .execute(&mut *db)
    .await
    .unwrap();
    drop(db);
    let draft = source(&pool, "own", "succeeded-run").await.unwrap();
    assert_eq!(draft["id"], "succeeded-run");
    assert_eq!(draft["sourceRun"], "succeeded-run");
    assert_eq!(draft["input"], "Add a setting");
    let snapshot: serde_json::Value =
        serde_json::from_str(draft["snapshot"].as_str().unwrap()).unwrap();
    assert_eq!(
        snapshot,
        json!({"issue":{"id":"issue-1","title":"Settings","description":"Expose a setting","version":3},"constraints":["Use plain text"],"sourceRevision":"b".repeat(40)})
    );
    assert!(!draft.to_string().contains("private"));
    assert!(matches!(
        source(&pool, "other", "succeeded-run").await,
        Err(ApiError::NotFound)
    ));
}
