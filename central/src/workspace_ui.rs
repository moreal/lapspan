use std::{
    fs,
    path::{Path as FsPath, PathBuf},
};

use axum::{
    Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Redirect},
    routing::get,
};
use pika_pi_queue::Queue;
use subtle::ConstantTimeEq;

use crate::{ApiError, Central, Reply, WorkspaceAccess};

#[derive(Clone)]
pub struct WorkspaceUi {
    root: PathBuf,
    operator: [u8; 32],
}

impl WorkspaceUi {
    pub fn open(root: &FsPath, operator: [u8; 32]) -> Result<Self, crate::StartupError> {
        let root = root.canonicalize()?;
        if !root.join("central.html").is_file() {
            return Err("workspace build is missing central.html".into());
        }
        Ok(Self { root, operator })
    }

    pub fn accepts(&self, credential: &[u8; 32]) -> bool {
        bool::from(credential.ct_eq(&self.operator))
    }
}

pub fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new()
        .route("/", get(home::<Q>))
        .route("/workspace", get(index::<Q>))
        .route("/workspace/{*path}", get(index::<Q>))
        .route("/assets/{name}", get(asset::<Q>))
        .route("/v1/operator/session", get(session::<Q>))
}

async fn home<Q: Queue + Clone>(State(central): State<Central<Q>>) -> Reply {
    central.workspace_ui.ok_or(ApiError::NotFound)?;
    Ok(Redirect::temporary("/workspace").into_response())
}

async fn index<Q: Queue + Clone>(State(central): State<Central<Q>>) -> Reply {
    let ui = central.workspace_ui.ok_or(ApiError::NotFound)?;
    serve(ui, "central.html".into(), "text/html; charset=utf-8").await
}

async fn asset<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(name): Path<String>,
) -> Reply {
    let ui = central.workspace_ui.ok_or(ApiError::NotFound)?;
    if !name
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(ApiError::NotFound);
    }
    let mime = match name.rsplit_once('.').map(|(_, ext)| ext) {
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        _ => return Err(ApiError::NotFound),
    };
    serve(ui, format!("assets/{name}"), mime).await
}

async fn serve(ui: WorkspaceUi, file: String, mime: &'static str) -> Reply {
    let bytes = tokio::task::spawn_blocking(move || {
        let file = ui.root.join(file).canonicalize()?;
        if !file.starts_with(ui.root) {
            return Err(std::io::Error::from(std::io::ErrorKind::NotFound));
        }
        fs::read(file)
    })
    .await
    .map_err(|_| ApiError::Storage)?
    .map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            ApiError::NotFound
        } else {
            ApiError::Storage
        }
    })?;
    Ok(([
        (header::CONTENT_TYPE, mime),
        (header::CACHE_CONTROL, "no-store"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::REFERRER_POLICY, "no-referrer"),
        (header::CONTENT_SECURITY_POLICY, "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"),
    ], bytes).into_response())
}

async fn session<Q: Queue + Clone>(State(central): State<Central<Q>>, headers: HeaderMap) -> Reply {
    if central.workspace_access(&headers)? != WorkspaceAccess::Operator {
        return Err(ApiError::Unauthorized);
    }
    Ok((
        StatusCode::NO_CONTENT,
        [(header::CACHE_CONTROL, "no-store")],
    )
        .into_response())
}
