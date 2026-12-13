use crate::{ApiError, Central, Reply, StartupError};
use axum::{
    Json, Router,
    extract::{ConnectInfo, Path, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Redirect, Response},
    routing::post,
};
use lapspan_queue::Queue;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    net::{Ipv4Addr, SocketAddr},
    sync::Mutex,
    time::{Duration, Instant},
};
use webauthn_rs::prelude::*;

const ACCESS: &str = "x-lapspan-internal-local-access";
const TTL: u64 = 8 * 60 * 60;

enum Pending {
    Register(PasskeyRegistration),
    Login(PasskeyAuthentication),
}

#[derive(Default)]
struct StateStore {
    pending: HashMap<String, (Instant, Pending)>,
    sessions: HashMap<String, Instant>,
}

pub struct LocalAccess {
    pub(crate) device: Option<crate::registry::local::LocalDevice>,
    origin: String,
    host: String,
    session_cookie: String,
    challenge_cookie: String,
    ip_host: String,
    auth: Webauthn,
    store: Mutex<StateStore>,
}

fn nonce() -> Result<String, ApiError> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| ApiError::Storage)?;
    Ok(hex::encode(bytes))
}

fn cookie<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get(header::COOKIE)?
        .to_str()
        .ok()?
        .split(';')
        .find_map(|item| {
            let (key, value) = item.trim().split_once('=')?;
            (key == name).then_some(value)
        })
}

fn issue(name: &str, value: &str, seconds: u64) -> Result<HeaderValue, ApiError> {
    format!("{name}={value}; Path=/v1; HttpOnly; SameSite=Strict; Max-Age={seconds}")
        .parse()
        .map_err(|_| ApiError::Storage)
}

fn json_response(value: Value) -> Response {
    ([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response()
}

fn access(headers: &HeaderMap) -> Result<&str, ApiError> {
    headers
        .get(ACCESS)
        .and_then(|v| v.to_str().ok())
        .ok_or(ApiError::Unauthorized)
}

pub fn authorized(headers: &HeaderMap) -> bool {
    matches!(access(headers), Ok("open" | "session"))
}

pub fn methods(headers: &HeaderMap) -> Reply {
    Ok(json_response(
        json!({"local":access(headers)?,"oidc":false,"token":false}),
    ))
}

impl LocalAccess {
    pub fn new(address: SocketAddr) -> Result<Self, StartupError> {
        if address.ip() != Ipv4Addr::LOCALHOST || address.port() == 0 {
            return Err("local workspace requires a 127.0.0.1 listener".into());
        }
        let origin = Url::parse(&format!("http://localhost:{}", address.port()))?;
        let auth = WebauthnBuilder::new("localhost", &origin)?
            .rp_name("Lapspan")
            .build()?;
        Ok(Self {
            device: None,
            session_cookie: format!("lapspan_local_{}", address.port()),
            challenge_cookie: format!("lapspan_challenge_{}", address.port()),
            host: origin
                .origin()
                .ascii_serialization()
                .trim_start_matches("http://")
                .to_owned(),
            ip_host: if address.port() == 80 {
                "127.0.0.1".to_string()
            } else {
                address.to_string()
            },
            origin: origin.origin().ascii_serialization(),
            auth,
            store: Mutex::default(),
        })
    }

    fn store(&self) -> Result<std::sync::MutexGuard<'_, StateStore>, ApiError> {
        let mut store = self.store.lock().map_err(|_| ApiError::Storage)?;
        let now = Instant::now();
        store.pending.retain(|_, (expires, _)| *expires > now);
        store.sessions.retain(|_, expires| *expires > now);
        Ok(store)
    }

    fn check_origin(&self, request: &Request) -> Result<Option<Response>, ApiError> {
        let headers = request.headers();
        if !request
            .extensions()
            .get::<ConnectInfo<SocketAddr>>()
            .is_some_and(|peer| peer.0.ip() == Ipv4Addr::LOCALHOST)
            || headers.keys().any(|k| {
                k == "forwarded" || k.as_str().starts_with("x-forwarded-") || k == "x-real-ip"
            })
            || request.uri().authority().is_some()
        {
            return Err(ApiError::Unauthorized);
        }
        let host = headers
            .get(header::HOST)
            .and_then(|h| h.to_str().ok())
            .ok_or(ApiError::Unauthorized)?;
        let path = request.uri().path();
        if host == self.ip_host
            && request.method() == "GET"
            && (path == "/" || path == "/workspace" || path.starts_with("/workspace/"))
        {
            return Ok(Some(
                Redirect::temporary(&format!("{}{}", self.origin, request.uri())).into_response(),
            ));
        }
        if host == self.ip_host
            && headers.contains_key(header::AUTHORIZATION)
            && path.starts_with("/v1/")
        {
            return Ok(None);
        }
        if host != self.host {
            return Err(ApiError::Unauthorized);
        }
        if path.starts_with("/v1/") && !headers.contains_key(header::AUTHORIZATION) {
            let origin = headers.get(header::ORIGIN);
            if !headers
                .get("sec-fetch-site")
                .is_some_and(|v| v == "same-origin")
                || (origin.is_some() || !request.method().is_safe())
                    && !origin.is_some_and(|v| v == self.origin.as_str())
            {
                return Err(ApiError::Unauthorized);
            }
        }
        Ok(None)
    }

    pub async fn prepare(
        &self,
        request: &mut Request,
        pool: &sqlx::PgPool,
    ) -> Result<Option<Response>, ApiError> {
        request.headers_mut().remove(ACCESS);
        if let Some(redirect) = self.check_origin(request)? {
            return Ok(Some(redirect));
        }
        if !request.uri().path().starts_with("/v1/")
            || request.headers().contains_key(header::AUTHORIZATION)
        {
            return Ok(None);
        }
        let registered: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT FROM local_workspace_passkey)")
                .fetch_one(pool)
                .await?;
        let mode = if !registered {
            "open"
        } else if self
            .store()?
            .sessions
            .contains_key(cookie(request.headers(), &self.session_cookie).unwrap_or(""))
        {
            "session"
        } else {
            "locked"
        };
        request
            .headers_mut()
            .insert(ACCESS, HeaderValue::from_static(mode));
        Ok(None)
    }

    pub fn logout(&self, headers: &HeaderMap) -> Reply {
        if access(headers)? != "session" {
            return Err(ApiError::Unauthorized);
        }
        self.store()?
            .sessions
            .remove(cookie(headers, &self.session_cookie).ok_or(ApiError::Unauthorized)?);
        Ok((
            StatusCode::NO_CONTENT,
            [(header::SET_COOKIE, issue(&self.session_cookie, "", 0)?)],
        )
            .into_response())
    }
}

pub fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new()
        .route("/v1/operator/passkey/{kind}/start", post(start::<Q>))
        .route("/v1/operator/passkey/{kind}/finish", post(finish::<Q>))
}

async fn start<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(kind): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let local = central
        .workspace_ui
        .and_then(|ui| ui.local)
        .ok_or(ApiError::NotFound)?;
    let (mut response, pending) = match (kind.as_str(), access(&headers)?) {
        ("register", "open") => {
            let mut bytes = [0; 16];
            getrandom::fill(&mut bytes).map_err(|_| ApiError::Storage)?;
            let (options, state) = local
                .auth
                .start_passkey_registration(Uuid::from_bytes(bytes), "local", "Lapspan Local", None)
                .map_err(|_| ApiError::Storage)?;
            let mut options = json!(options);
            options["publicKey"]["authenticatorSelection"]["residentKey"] = json!("required");
            options["publicKey"]["authenticatorSelection"]["requireResidentKey"] = json!(true);
            (json_response(options), Pending::Register(state))
        }
        ("login", "locked") => {
            let key: sqlx::types::Json<Passkey> =
                sqlx::query_scalar("SELECT credential FROM local_workspace_passkey")
                    .fetch_one(central.reviews.pool())
                    .await?;
            let (options, state) = local
                .auth
                .start_passkey_authentication(&[key.0])
                .map_err(|_| ApiError::Storage)?;
            (json_response(json!(options)), Pending::Login(state))
        }
        _ => return Err(ApiError::Conflict),
    };
    let id = nonce()?;
    let mut store = local.store()?;
    if store.pending.len() >= 64 {
        return Err(ApiError::Conflict);
    }
    store.pending.insert(
        id.clone(),
        (Instant::now() + Duration::from_secs(120), pending),
    );
    response.headers_mut().append(
        header::SET_COOKIE,
        issue(&local.challenge_cookie, &id, 120)?,
    );
    Ok(response)
}

async fn finish<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(kind): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Reply {
    let local = central
        .workspace_ui
        .and_then(|ui| ui.local)
        .ok_or(ApiError::NotFound)?;
    let id = cookie(&headers, &local.challenge_cookie).ok_or(ApiError::Unauthorized)?;
    let (_, pending) = local
        .store()?
        .pending
        .remove(id)
        .ok_or(ApiError::Unauthorized)?;
    let pool = central.reviews.pool();
    match (kind.as_str(), access(&headers)?, pending) {
        ("register", "open", Pending::Register(state)) => {
            let credential = serde_json::from_value(body).map_err(|_| ApiError::Unauthorized)?;
            let key = local
                .auth
                .finish_passkey_registration(&credential, &state)
                .map_err(|_| ApiError::Unauthorized)?;
            let result = sqlx::query(
                "INSERT INTO local_workspace_passkey (credential) VALUES ($1) ON CONFLICT DO NOTHING",
            )
                .bind(sqlx::types::Json(key)).execute(pool).await?;
            if result.rows_affected() != 1 {
                return Err(ApiError::Conflict);
            }
        }
        ("login", "locked", Pending::Login(state)) => {
            let credential = serde_json::from_value(body).map_err(|_| ApiError::Unauthorized)?;
            let result = local
                .auth
                .finish_passkey_authentication(&credential, &state)
                .map_err(|_| ApiError::Unauthorized)?;
            let mut tx = pool.begin().await?;
            let mut key: sqlx::types::Json<Passkey> =
                sqlx::query_scalar("SELECT credential FROM local_workspace_passkey FOR UPDATE")
                    .fetch_one(&mut *tx)
                    .await?;
            if key
                .update_credential(&result)
                .ok_or(ApiError::Unauthorized)?
            {
                sqlx::query("UPDATE local_workspace_passkey SET credential=$1")
                    .bind(key)
                    .execute(&mut *tx)
                    .await?;
            }
            tx.commit().await?;
        }
        _ => return Err(ApiError::Unauthorized),
    }
    let token = nonce()?;
    local
        .store()?
        .sessions
        .insert(token.clone(), Instant::now() + Duration::from_secs(TTL));
    let mut response = json_response(json!({}));
    response
        .headers_mut()
        .append(header::SET_COOKIE, issue(&local.challenge_cookie, "", 0)?);
    response.headers_mut().append(
        header::SET_COOKIE,
        issue(&local.session_cookie, &token, TTL)?,
    );
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;

    fn browser(method: &str, path: &str) -> Request {
        Request::builder()
            .method(method)
            .uri(path)
            .header(header::HOST, "localhost:6077")
            .header("sec-fetch-site", "same-origin")
            .extension(ConnectInfo(
                "127.0.0.1:43210".parse::<SocketAddr>().unwrap(),
            ))
            .body(Body::empty())
            .unwrap()
    }

    #[test]
    fn local_entry_preserves_deep_links_and_requires_a_loopback_listener() {
        assert!(LocalAccess::new("0.0.0.0:6077".parse().unwrap()).is_err());
        let local = LocalAccess::new("127.0.0.1:6077".parse().unwrap()).unwrap();
        let mut req = browser("GET", "/workspace/demo/-/research?filter=pending");
        req.headers_mut()
            .insert(header::HOST, HeaderValue::from_static("127.0.0.1:6077"));
        let response = local.check_origin(&req).ok().flatten().unwrap();
        assert_eq!(
            response.headers()[header::LOCATION],
            "http://localhost:6077/workspace/demo/-/research?filter=pending"
        );
    }

    #[test]
    fn local_access_rejects_untrusted_browser_and_proxy_requests() {
        let local = LocalAccess::new("127.0.0.1:6077".parse().unwrap()).unwrap();
        let mut req = browser("POST", "/v1/operator/passkey/register/start");
        assert!(local.check_origin(&req).is_err());
        req.headers_mut().insert(
            header::ORIGIN,
            HeaderValue::from_static("http://localhost:6077"),
        );
        assert!(matches!(local.check_origin(&req), Ok(None)));
        for (name, value) in [
            ("origin", "http://localhost:8888"),
            ("host", "other.example:6077"),
            ("sec-fetch-site", "cross-site"),
            ("sec-fetch-site", "same-site"),
            ("x-forwarded-for", "127.0.0.1"),
            ("forwarded", "for=127.0.0.1"),
            ("x-real-ip", "127.0.0.1"),
        ] {
            let mut invalid = browser("GET", "/v1/operator/session");
            invalid
                .headers_mut()
                .insert(name, HeaderValue::from_static(value));
            assert!(local.check_origin(&invalid).is_err(), "{name}");
        }
        req.extensions_mut()
            .insert(ConnectInfo("192.0.2.1:1234".parse::<SocketAddr>().unwrap()));
        assert!(local.check_origin(&req).is_err());
    }
}
