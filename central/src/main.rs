use std::{env, error::Error, fs, net::IpAddr, path::PathBuf, time::Duration};

use lapspan_central::Central;
use lapspan_domain::trace_viewer::TraceViewer;
use tokio::{
    net::TcpListener,
    signal::{
        self,
        unix::{SignalKind, signal},
    },
    time,
};

type Failure = Box<dyn Error + Send + Sync>;

#[tokio::main]
async fn main() -> Result<(), Failure> {
    let database = read_credential("database-url", "LAPSPAN_DATABASE_URL_FILE")?;
    let admin = read_credential("admin-token", "LAPSPAN_ADMIN_TOKEN_FILE")?;
    let address: IpAddr = env::var("LAPSPAN_LISTEN_ADDRESS")
        .unwrap_or_else(|_| "127.0.0.1".into())
        .parse()?;
    let port: u16 = env::var("LAPSPAN_PORT")
        .unwrap_or_else(|_| "8765".into())
        .parse()?;
    let lease_ms = env::var("LAPSPAN_LEASE_MS")
        .unwrap_or_else(|_| "30000".into())
        .parse()?;
    let trace_viewer = TraceViewer::from_env()?;
    let mut service = Central::connect(&database, &admin, Duration::from_millis(lease_ms))
        .await?
        .with_telemetry_from_env()
        .with_trace_viewer(trace_viewer);
    if let Some(value) = env::var_os("LAPSPAN_EXECUTION_CONCURRENCY") {
        service = service.with_execution_concurrency(
            value
                .to_str()
                .ok_or("Invalid execution concurrency")?
                .parse()?,
        )?;
    }
    if let Some(value) = env::var_os("LAPSPAN_IMPLEMENTATION_CONCURRENCY") {
        service = service.with_implementation_concurrency(
            value
                .to_str()
                .ok_or("Invalid implementation concurrency")?
                .parse()?,
        )?;
    }
    if let Some(path) = credential_path(
        "execution-resource-policy",
        "LAPSPAN_EXECUTION_RESOURCE_POLICY_FILE",
    ) && (env::var_os("LAPSPAN_EXECUTION_RESOURCE_POLICY_FILE").is_some()
        || path.try_exists()?)
    {
        service = service.with_execution_resource_policy(&fs::read_to_string(path)?)?;
    }
    if let Some(path) = credential_path("review-swarm-config", "LAPSPAN_REVIEW_SWARM_CONFIG_FILE")
        && (env::var_os("LAPSPAN_REVIEW_SWARM_CONFIG_FILE").is_some() || path.try_exists()?)
    {
        service = service.with_review_swarm(&fs::read_to_string(path)?)?;
    }
    if let Some(path) = credential_path("operator-token", "LAPSPAN_OPERATOR_TOKEN_FILE") {
        let explicit = env::var_os("LAPSPAN_OPERATOR_TOKEN_FILE").is_some();
        if explicit || path.exists() {
            let operator = fs::read_to_string(path)?;
            let web = PathBuf::from(
                env::var_os("LAPSPAN_CENTRAL_WEB_ROOT")
                    .ok_or("workspace asset directory is required")?,
            );
            service = service.with_workspace_ui(&web, operator.trim())?;
        }
    }
    if let Some(path) = credential_path("oidc-config", "LAPSPAN_OIDC_CONFIG_FILE")
        && (env::var_os("LAPSPAN_OIDC_CONFIG_FILE").is_some() || path.try_exists()?)
    {
        let settings = fs::read_to_string(path)?;
        let secret = read_credential("oidc-client-secret", "LAPSPAN_OIDC_CLIENT_SECRET_FILE")?;
        let web = PathBuf::from(
            env::var_os("LAPSPAN_CENTRAL_WEB_ROOT")
                .ok_or("workspace asset directory is required")?,
        );
        service = service.with_workspace_oidc(&web, &settings, &secret)?;
    }
    if let Some(path) = credential_path(
        "implementation-executors",
        "LAPSPAN_IMPLEMENTATION_EXECUTORS_FILE",
    ) && (env::var_os("LAPSPAN_IMPLEMENTATION_EXECUTORS_FILE").is_some() || path.try_exists()?)
    {
        service = service.with_implementation_executors(&fs::read_to_string(path)?)?;
    }
    let listener = TcpListener::bind((address, port)).await?;
    if let Some(enabled) = env::var_os("LAPSPAN_LOCAL_WORKSPACE") {
        if enabled != "1" {
            return Err("set LAPSPAN_LOCAL_WORKSPACE=1 or leave it unset".into());
        }
        let web = PathBuf::from(
            env::var_os("LAPSPAN_CENTRAL_WEB_ROOT")
                .ok_or("workspace asset directory is required")?,
        );
        let bound = listener.local_addr()?;
        let state = match env::var("LAPSPAN_LOCAL_DEVICE").as_deref() {
            Ok("0") => None,
            Ok("1") | Err(env::VarError::NotPresent) => {
                Some(match env::var_os("LAPSPAN_LOCAL_DEVICE_STATE") {
                    Some(path) => PathBuf::from(path),
                    None => env::var_os("XDG_STATE_HOME")
                        .map(PathBuf::from)
                        .or_else(|| {
                            env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/state"))
                        })
                        .ok_or("set LAPSPAN_LOCAL_DEVICE_STATE for local enrollment")?
                        .join("lapspan")
                        .join(format!("device-{}", bound.port())),
                })
            }
            _ => return Err("LAPSPAN_LOCAL_DEVICE must be 0 or 1".into()),
        };
        service = service
            .with_local_workspace(&web, bound, state.as_deref())
            .await?;
    }
    let mut terminate = signal(SignalKind::terminate())?;
    let queue = service.clone();
    let reaper = tokio::spawn(async move {
        let mut tick = time::interval(Duration::from_secs(1));
        tick.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
        let mut prune = time::interval(Duration::from_secs(60));
        prune.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = tick.tick() => {
                    if queue.reap_expired().await.is_err() {
                        eprintln!("lapspan-central could not expire leases");
                    }
                    if let Err(error) = queue.advance_research().await {
                        eprintln!("lapspan-central {error}");
                    }
                    if let Err(error) = queue.advance_reviews().await {
                        eprintln!("lapspan-central {error}");
                    }
                    if let Err(error) = queue.advance_implementation_group_plans().await {
                        eprintln!("lapspan-central {error}");
                    }
                    if let Err(error) = queue.advance_implementation_dependencies().await {
                        eprintln!("lapspan-central {error}");
                    }
                }
                _ = prune.tick() => {
                    if queue.prune_model_checkpoints().await.is_err() {
                        eprintln!("lapspan-central could not prune model checkpoints");
                    }
                    if queue.prune_runtime_checkpoints().await.is_err() {
                        eprintln!("lapspan-central could not prune runtime checkpoints");
                    }
                    if queue.prune_review_sessions().await.is_err() {
                        eprintln!("lapspan-central could not prune review sessions");
                    }
                }
            }
        }
    });
    let result = axum::serve(
        listener,
        service
            .router()
            .into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        tokio::select! {
            _ = terminate.recv() => {}
            _ = signal::ctrl_c() => {}
        }
    })
    .await;
    reaper.abort();
    result?;
    Ok(())
}

fn read_credential(name: &str, file_override: &str) -> Result<String, Failure> {
    let path = credential_path(name, file_override)
        .ok_or_else(|| format!("missing credential file for {name}"))?;
    let value = fs::read_to_string(path)?;
    Ok(value.trim().to_owned())
}

fn credential_path(name: &str, file_override: &str) -> Option<PathBuf> {
    env::var_os(file_override).map(PathBuf::from).or_else(|| {
        env::var_os("CREDENTIALS_DIRECTORY").map(|directory| PathBuf::from(directory).join(name))
    })
}
