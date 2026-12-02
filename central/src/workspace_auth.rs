use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::http::{HeaderMap, HeaderValue, header};
use openidconnect::{
    AccessTokenHash, AdditionalClaims, AuthenticationFlow, AuthorizationCode, ClientId,
    ClientSecret, CsrfToken, EndpointMaybeSet, EndpointNotSet, EndpointSet, IssuerUrl, Nonce,
    OAuth2TokenResponse, PkceCodeChallenge, PkceCodeVerifier, RedirectUrl, Scope, TokenResponse,
    UserInfoClaims,
    core::{CoreClient, CoreGenderClaim, CoreProviderMetadata, CoreResponseType},
};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;

use crate::{ApiError, StartupError};

pub const PENDING_COOKIE: &str = "__Host-pika-login";
pub const SESSION_COOKIE: &str = "__Host-pika-session";
const LOGIN_SECONDS: u64 = 300;
const SESSION_SECONDS: u64 = 8 * 60 * 60;
const MAX_ENTRIES: usize = 1024;
const CALLBACK: &str = "/v1/operator/oidc/callback";

type ProviderClient = CoreClient<
    EndpointSet,
    EndpointNotSet,
    EndpointNotSet,
    EndpointNotSet,
    EndpointMaybeSet,
    EndpointMaybeSet,
>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Settings {
    issuer: String,
    origin: String,
    client_id: String,
    operator_group: String,
}

#[derive(Clone)]
pub struct WorkspaceAuth {
    issuer: IssuerUrl,
    origin: String,
    redirect: RedirectUrl,
    client_id: ClientId,
    client_secret: ClientSecret,
    operator_group: String,
    http: reqwest::Client,
    state: Arc<Mutex<Sessions>>,
}

#[derive(Default)]
struct Sessions {
    pending: HashMap<String, Pending>,
    active: HashMap<[u8; 32], Instant>,
}

struct Pending {
    expires: Instant,
    verifier: PkceCodeVerifier,
    nonce: Nonce,
    destination: String,
}

#[derive(Debug, Deserialize, Serialize)]
struct Groups {
    #[serde(default)]
    groups: Vec<String>,
}
impl AdditionalClaims for Groups {}

impl WorkspaceAuth {
    pub fn configure(settings: &str, secret: &str) -> Result<Self, StartupError> {
        let settings: Settings = serde_json::from_str(settings)?;
        let issuer = https_url(&settings.issuer)?;
        let origin = https_url(&settings.origin)?;
        if origin.path() != "/"
            || settings.client_id.trim().is_empty()
            || settings.operator_group.trim().is_empty()
            || secret.trim().is_empty()
        {
            return Err(
                "OIDC requires an HTTPS origin, a client ID, a client secret and an operator group"
                    .into(),
            );
        }
        let redirect = RedirectUrl::from_url(origin.join(CALLBACK)?);
        Ok(Self {
            issuer: IssuerUrl::from_url(issuer),
            origin: origin.origin().ascii_serialization(),
            redirect,
            client_id: ClientId::new(settings.client_id),
            client_secret: ClientSecret::new(secret.trim().to_owned()),
            operator_group: settings.operator_group,
            http: reqwest::Client::builder()
                .https_only(true)
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(8))
                .build()?,
            state: Arc::default(),
        })
    }

    async fn provider(&self) -> Result<ProviderClient, ApiError> {
        let metadata = CoreProviderMetadata::discover_async(self.issuer.clone(), &self.http)
            .await
            .map_err(|_| ApiError::OidcUnavailable)?;
        if metadata.authorization_endpoint().url().scheme() != "https" {
            return Err(ApiError::OidcUnavailable);
        }
        Ok(CoreClient::from_provider_metadata(
            metadata,
            self.client_id.clone(),
            Some(self.client_secret.clone()),
        )
        .set_redirect_uri(self.redirect.clone()))
    }

    pub async fn begin(&self, destination: Option<&str>) -> Result<(Url, HeaderValue), ApiError> {
        let client = self.provider().await?;
        let (challenge, verifier) = PkceCodeChallenge::new_random_sha256();
        let (url, state, nonce) = client
            .authorize_url(
                AuthenticationFlow::<CoreResponseType>::AuthorizationCode,
                CsrfToken::new_random,
                Nonce::new_random,
            )
            .add_scope(Scope::new("profile".into()))
            .set_pkce_challenge(challenge)
            .url();
        let now = Instant::now();
        let mut sessions = self.state.lock().map_err(|_| ApiError::Storage)?;
        sessions.pending.retain(|_, value| value.expires > now);
        if sessions.pending.len() >= MAX_ENTRIES {
            return Err(ApiError::OidcUnavailable);
        }
        sessions.pending.insert(
            state.secret().clone(),
            Pending {
                expires: now + Duration::from_secs(LOGIN_SECONDS),
                verifier,
                nonce,
                destination: workspace_path(destination),
            },
        );
        Ok((url, cookie(PENDING_COOKIE, state.secret(), LOGIN_SECONDS)?))
    }

    pub async fn finish(
        &self,
        headers: &HeaderMap,
        state: &str,
        code: String,
    ) -> Result<(String, HeaderValue), ApiError> {
        let pending = self.consume(headers, state)?;
        let client = self.provider().await?;
        let tokens = client
            .exchange_code(AuthorizationCode::new(code))
            .map_err(|_| ApiError::Unauthorized)?
            .set_pkce_verifier(pending.verifier)
            .request_async(&self.http)
            .await
            .map_err(|_| ApiError::Unauthorized)?;
        let token = tokens.id_token().ok_or(ApiError::Unauthorized)?;
        let verifier = client.id_token_verifier();
        let claims = token
            .claims(&verifier, &pending.nonce)
            .map_err(|_| ApiError::Unauthorized)?;
        if let Some(expected) = claims.access_token_hash() {
            let algorithm = token.signing_alg().map_err(|_| ApiError::Unauthorized)?;
            let key = token
                .signing_key(&verifier)
                .map_err(|_| ApiError::Unauthorized)?;
            let hash = AccessTokenHash::from_token(tokens.access_token(), algorithm, key)
                .map_err(|_| ApiError::Unauthorized)?;
            if &hash != expected {
                return Err(ApiError::Unauthorized);
            }
        }
        let user: UserInfoClaims<Groups, CoreGenderClaim> = client
            .user_info(
                tokens.access_token().clone(),
                Some(claims.subject().clone()),
            )
            .map_err(|_| ApiError::Unauthorized)?
            .request_async(&self.http)
            .await
            .map_err(|_| ApiError::Unauthorized)?;
        if !user
            .additional_claims()
            .groups
            .iter()
            .any(|group| group == &self.operator_group)
        {
            return Err(ApiError::Unauthorized);
        }
        Ok((pending.destination, self.new_session()?))
    }

    fn consume(&self, headers: &HeaderMap, state: &str) -> Result<Pending, ApiError> {
        if !cookie_value(headers, PENDING_COOKIE)
            .is_some_and(|value| bool::from(value.as_bytes().ct_eq(state.as_bytes())))
        {
            return Err(ApiError::Unauthorized);
        }
        self.state
            .lock()
            .map_err(|_| ApiError::Storage)?
            .pending
            .remove(state)
            .filter(|value| value.expires > Instant::now())
            .ok_or(ApiError::Unauthorized)
    }

    fn new_session(&self) -> Result<HeaderValue, ApiError> {
        let mut token = [0; 32];
        getrandom::fill(&mut token).map_err(|_| ApiError::Storage)?;
        let value = hex::encode(token);
        let digest = crate::digest(&value).ok_or(ApiError::Storage)?;
        let now = Instant::now();
        let mut sessions = self.state.lock().map_err(|_| ApiError::Storage)?;
        sessions.active.retain(|_, expiry| *expiry > now);
        if sessions.active.len() >= MAX_ENTRIES {
            return Err(ApiError::OidcUnavailable);
        }
        sessions
            .active
            .insert(digest, now + Duration::from_secs(SESSION_SECONDS));
        cookie(SESSION_COOKIE, &value, SESSION_SECONDS)
    }

    pub fn accepts(&self, headers: &HeaderMap) -> bool {
        session_id(headers).is_some_and(|token| {
            self.state.lock().ok().is_some_and(|sessions| {
                sessions
                    .active
                    .get(&token)
                    .is_some_and(|expiry| *expiry > Instant::now())
            })
        })
    }

    pub fn logout(&self, headers: &HeaderMap) -> Result<HeaderValue, ApiError> {
        if !self.same_origin(headers) {
            return Err(ApiError::Unauthorized);
        }
        if let Some(token) = session_id(headers) {
            self.state
                .lock()
                .map_err(|_| ApiError::Storage)?
                .active
                .remove(&token);
        }
        expired_cookie(SESSION_COOKIE)
    }

    pub fn same_origin(&self, headers: &HeaderMap) -> bool {
        let mut origins = headers.get_all(header::ORIGIN).iter();
        origins
            .next()
            .is_some_and(|origin| origin == self.origin.as_str())
            && origins.next().is_none()
    }
}

fn https_url(value: &str) -> Result<Url, StartupError> {
    let url = Url::parse(value)?;
    if url.scheme() != "https"
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "OIDC URLs must use HTTPS and omit user information, query and fragment".into(),
        );
    }
    Ok(url)
}

fn workspace_path(path: Option<&str>) -> String {
    path.filter(|path| {
        path.len() <= 2048
            && !path.contains(['\\', '#'])
            && (*path == "/workspace" || path.starts_with("/workspace/"))
            && path.parse::<axum::http::Uri>().is_ok()
    })
    .unwrap_or("/workspace")
    .to_owned()
}

fn cookie_value<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut matches = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|part| part.trim().split_once('='))
        .filter_map(|(key, value)| (key == name).then_some(value));
    matches.next().filter(|_| matches.next().is_none())
}

fn session_id(headers: &HeaderMap) -> Option<[u8; 32]> {
    crate::digest(cookie_value(headers, SESSION_COOKIE)?)
}

fn cookie(name: &str, value: &str, seconds: u64) -> Result<HeaderValue, ApiError> {
    HeaderValue::from_str(&format!(
        "{name}={value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age={seconds}"
    ))
    .map_err(|_| ApiError::Storage)
}

pub fn expired_cookie(name: &str) -> Result<HeaderValue, ApiError> {
    cookie(name, "", 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        Json, Router,
        body::Bytes,
        routing::{get, post},
    };
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    use openidconnect::{
        PrivateSigningKey,
        core::{CoreHmacKey, CoreJwsSigningAlgorithm},
    };
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use tokio::net::TcpListener;

    const SECRET: &str = "fixture-secret-for-oidc-verification";
    const ORIGIN: &str = "https://workspace.example";

    #[tokio::test]
    async fn signed_login_binds_cookie_pkce_nonce_subject_and_group() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let issuer = format!("http://{}", listener.local_addr().unwrap());
        let metadata = json!({
            "issuer": issuer, "authorization_endpoint": "https://login.example/authorize",
            "token_endpoint": format!("{issuer}/token"), "jwks_uri": format!("{issuer}/jwks"),
            "userinfo_endpoint": format!("{issuer}/userinfo"), "response_types_supported": ["code"],
            "subject_types_supported": ["public"], "id_token_signing_alg_values_supported": ["HS256"]
        });
        let token_issuer = issuer.clone();
        let server = tokio::spawn(async move {
            axum::serve(listener, Router::new()
                .route("/.well-known/openid-configuration", get(move || async move { Json(metadata) }))
                .route("/jwks", get(|| async { Json(json!({"keys": []})) }))
                .route("/token", post(move |body: Bytes| {
                    let issuer = token_issuer.clone();
                    async move {
                        let body = std::str::from_utf8(&body).unwrap();
                        let url = Url::parse(&format!("http://fixture/?{body}")).unwrap();
                        let form: HashMap<_, _> = url.query_pairs().into_owned().collect();
                        let code: Vec<_> = form["code"].split('.').collect();
                        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(&form["code_verifier"]));
                        assert_eq!(challenge, code[0]);
                        assert_eq!(form["redirect_uri"], format!("{ORIGIN}{CALLBACK}"));
                        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
                        let claims = json!({"iss":issuer, "aud":"pika", "sub":"alice",
                            "iat":now, "exp":now+60, "nonce":code[1]});
                        let head = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256"}"#);
                        let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap());
                        let message = format!("{head}.{payload}");
                        let key = CoreHmacKey::new(if code[2] == "bad-signature" { b"wrong".as_slice() } else { SECRET.as_bytes() });
                        let signature = URL_SAFE_NO_PAD.encode(key.sign(&CoreJwsSigningAlgorithm::HmacSha256, message.as_bytes()).unwrap());
                        Json(json!({"id_token":format!("{message}.{signature}"),"access_token":code[2],"token_type":"Bearer"}))
                    }
                }))
                .route("/userinfo", get(|headers: HeaderMap| async move {
                    let token = headers[header::AUTHORIZATION].to_str().unwrap();
                    let subject = if token == "Bearer wrong-subject" { "mallory" } else { "alice" };
                    let groups = if token == "Bearer no-group" { vec!["Visitors"] } else { vec!["Pika Pi Operators"] };
                    Json(json!({"sub":subject,"groups":groups}))
                }))).await.unwrap()
        });
        let mut auth = WorkspaceAuth::configure(
            &json!({
                "issuer": "https://login.example", "origin": ORIGIN, "clientId": "pika",
                "operatorGroup": "Pika Pi Operators"
            })
            .to_string(),
            SECRET,
        )
        .unwrap();
        auth.issuer = IssuerUrl::new(issuer).unwrap();
        auth.http = reqwest::Client::new();

        for case in [
            "allowed",
            "no-group",
            "wrong-subject",
            "bad-signature",
            "wrong-nonce",
        ] {
            let (location, pending) = auth.begin(Some("/workspace/project/issue")).await.unwrap();
            let fields: HashMap<_, _> = location.query_pairs().into_owned().collect();
            assert_eq!(fields["code_challenge_method"], "S256");
            let mut headers = HeaderMap::new();
            headers.insert(
                header::COOKIE,
                pending
                    .to_str()
                    .unwrap()
                    .split(';')
                    .next()
                    .unwrap()
                    .parse()
                    .unwrap(),
            );
            let nonce = if case == "wrong-nonce" {
                "another-login"
            } else {
                &fields["nonce"]
            };
            let code = format!("{}.{}.{}", fields["code_challenge"], nonce, case);
            assert!(
                auth.finish(&headers, "different-state", code.clone())
                    .await
                    .is_err()
            );
            let result = auth.finish(&headers, &fields["state"], code.clone()).await;
            assert!(auth.finish(&headers, &fields["state"], code).await.is_err());
            if case != "allowed" {
                assert!(result.is_err(), "{case}");
                continue;
            }
            let (path, session) = result.unwrap();
            assert_eq!(path, "/workspace/project/issue");
            let value = session.to_str().unwrap();
            assert!(value.contains("Path=/; Secure; HttpOnly; SameSite=Lax"));
            headers.insert(
                header::COOKIE,
                value.split(';').next().unwrap().parse().unwrap(),
            );
            assert!(auth.accepts(&headers));
            headers.insert(header::ORIGIN, "https://another.example".parse().unwrap());
            assert!(auth.logout(&headers).is_err());
            assert!(auth.accepts(&headers));
            headers.insert(header::ORIGIN, ORIGIN.parse().unwrap());
            assert!(
                auth.logout(&headers)
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .ends_with("Max-Age=0")
            );
            assert!(!auth.accepts(&headers));
        }
        server.abort();
    }

    #[test]
    fn login_destinations_never_leave_the_workspace() {
        for path in [
            "//example.com",
            "https://example.com",
            "/workspace/\\example.com",
            "/v1/jobs",
        ] {
            assert_eq!(workspace_path(Some(path)), "/workspace");
        }
        assert_eq!(
            workspace_path(Some("/workspace/project/issue")),
            "/workspace/project/issue"
        );
    }
}
