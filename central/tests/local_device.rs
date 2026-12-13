use lapspan_central::Central;
use sqlx::PgPool;
use std::{env, fs, os::unix::fs::PermissionsExt, time::Duration};

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in LAPSPAN_CENTRAL_TEST_DATABASE"]
async fn local_device_enrolls_once_tracks_projects_and_respects_revocation() {
    let url = env::var("LAPSPAN_CENTRAL_TEST_DATABASE").unwrap();
    let pool = PgPool::connect(&url).await.unwrap();
    let root = env::temp_dir().join(format!("lapspan-local-device-{}", std::process::id()));
    fs::create_dir(&root).unwrap();
    fs::write(root.join("central.html"), "test").unwrap();
    let state = root.join("device");
    let address = "127.0.0.1:6077".parse().unwrap();
    let start = || async {
        Central::connect(&url, &"ac".repeat(32), Duration::from_secs(30))
            .await
            .unwrap()
            .with_local_workspace(&root, address, Some(&state))
            .await
            .unwrap()
    };
    let app = start().await;
    let count = || async {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM pika_device_registry")
            .fetch_one(&pool)
            .await
            .unwrap()
    };
    assert_eq!(count().await, 1);
    let path = state.join("identity.json");
    let original = fs::read(&path).unwrap();
    assert_eq!(
        fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let identity: serde_json::Value = serde_json::from_slice(&original).unwrap();
    let id = identity["device"].as_str().unwrap();
    assert!(state.join("enrolled").exists());
    use axum::{body::Body, extract::ConnectInfo, http::Request};
    use tower::ServiceExt;
    let request = |path: &str| {
        Request::builder()
            .uri(path)
            .header("host", "localhost:6077")
            .extension(ConnectInfo(
                "127.0.0.1:5032".parse::<std::net::SocketAddr>().unwrap(),
            ))
    };
    let project = app
        .router()
        .oneshot(
            request("/v1/projects/new-local")
                .method("PUT")
                .header("authorization", format!("Bearer {}", "ac".repeat(32)))
                .header("content-type", "application/json")
                .body(Body::from(r#"{"name":"New local"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(project.status(), 201);
    let projects = || async {
        sqlx::query_scalar::<_, Vec<String>>(
            "SELECT projects FROM pika_device_registry WHERE id=$1",
        )
        .bind(id)
        .fetch_one(&pool)
        .await
        .unwrap()
    };
    assert_eq!(projects().await, ["new-local"]);
    let authenticate = |app: Central| {
        app.router().oneshot(
            request(&format!("/v1/devices/{id}/setup-status"))
                .method("POST")
                .header(
                    "authorization",
                    format!("Bearer {}", identity["token"].as_str().unwrap()),
                )
                .header("content-type", "application/json")
                .body(Body::from(r#"{"kind":"runtime","mode":"enrollment_only"}"#))
                .unwrap(),
        )
    };
    assert_eq!(authenticate(app).await.unwrap().status(), 204);
    sqlx::query("INSERT INTO pika_projects(id,name) VALUES('previous','Previous')")
        .execute(&pool)
        .await
        .unwrap();
    let restarted = start().await;
    assert_eq!(count().await, 1);
    assert_eq!(projects().await, ["new-local", "previous"]);
    assert!(original == fs::read(&path).unwrap());
    let revoke = restarted
        .router()
        .oneshot(
            request(&format!("/v1/admin/devices/{id}"))
                .method("DELETE")
                .header("authorization", format!("Bearer {}", "ac".repeat(32)))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(revoke.status(), 204);
    assert_eq!(authenticate(start().await).await.unwrap().status(), 401);
    assert_eq!(count().await, 1);
    fs::remove_dir_all(root).unwrap();
}
