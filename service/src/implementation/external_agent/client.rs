use crate::Outcome;
use reqwest::{Method, StatusCode, Url, header};
use serde_json::Value;
use std::time::Duration;

const MAX_BODY: usize = 8 * 1024 * 1024;

#[derive(Debug, PartialEq)]
pub enum CallError {
    Rejected {
        status: u16,
        code: String,
    },
    NotSent {
        code: String,
        delay: Option<Duration>,
    },
    Unknown {
        code: String,
    },
}

impl CallError {
    pub fn missing(&self) -> bool {
        matches!(self, Self::Rejected { status: 404, .. })
    }

    pub fn code(&self) -> &str {
        match self {
            Self::Rejected { code, .. } | Self::NotSent { code, .. } | Self::Unknown { code } => {
                code
            }
        }
    }
}

pub type Call<T> = Result<T, CallError>;

pub fn invalid_response() -> CallError {
    CallError::Unknown {
        code: "invalid_response".into(),
    }
}

pub struct Client {
    http: reqwest::Client,
    runtime: tokio::runtime::Runtime,
    base: Url,
    token: String,
    local: bool,
}

impl Client {
    pub fn new(base: Url, token: String, local: bool) -> Outcome<Self> {
        Ok(Self {
            http: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .no_proxy()
                .connect_timeout(Duration::from_secs(5))
                .build()?,
            runtime: tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()?,
            base,
            token,
            local,
        })
    }

    pub fn call(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        body: Option<&Value>,
        headers: &[(&str, &str)],
        timeout: Duration,
    ) -> Call<Value> {
        let mut url = self.base.clone();
        url.set_path(&format!("{}{path}", self.base.path().trim_end_matches('/')));
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query);
        }
        let mut request = self
            .http
            .request(method, url)
            .bearer_auth(&self.token)
            .header(header::ACCEPT, "application/json")
            .timeout(timeout);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        if let Some(body) = body {
            request = request.json(body);
        }
        self.runtime.block_on(async {
            let response = request.send().await.map_err(|error| {
                if error.is_connect() || error.is_builder() {
                    CallError::NotSent {
                        code: "unreachable".into(),
                        delay: None,
                    }
                } else {
                    CallError::Unknown {
                        code: "no_response".into(),
                    }
                }
            })?;
            let status = response.status();
            let delay = response
                .headers()
                .get(header::RETRY_AFTER)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.parse().ok())
                .map(Duration::from_secs);
            if status == StatusCode::NO_CONTENT {
                return Ok(Value::Null);
            }
            let body = read_json(response).await;
            if status.is_success() {
                return body.ok_or_else(invalid_response);
            }
            Err(classify(status, body.as_ref(), delay))
        })
    }

    pub fn put_file(&self, url: &str, bytes: Vec<u8>, timeout: Duration) -> Call<()> {
        let url = Url::parse(url)
            .ok()
            .filter(|url| url.scheme() == "https" || (self.local && loopback(url)))
            .ok_or_else(invalid_response)?;
        self.runtime.block_on(async {
            let response = self
                .http
                .put(url)
                .timeout(timeout)
                .body(bytes)
                .send()
                .await
                .map_err(|_| CallError::Unknown {
                    code: "upload_failed".into(),
                })?;
            if response.status().is_success() {
                Ok(())
            } else {
                Err(CallError::Unknown {
                    code: format!("upload_http_{}", response.status().as_u16()),
                })
            }
        })
    }
}

pub fn loopback(url: &Url) -> bool {
    url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "[::1]"))
}

async fn read_json(mut response: reqwest::Response) -> Option<Value> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > MAX_BODY {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).ok()
}

fn classify(status: StatusCode, body: Option<&Value>, delay: Option<Duration>) -> CallError {
    let code = body
        .and_then(|body| body["code"].as_str().or(body["error"]["code"].as_str()))
        .filter(|code| {
            code.len() <= 64
                && code
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
        })
        .map_or_else(|| format!("http_{}", status.as_u16()), str::to_owned);
    let starting =
        body.is_some_and(|body| body["error"]["details"]["reason"] == "turn_not_started");
    match status.as_u16() {
        429 => CallError::NotSent { code, delay },
        409 if starting || matches!(code.as_str(), "idempotency_in_progress" | "boat_starting") => {
            CallError::NotSent { code, delay }
        }
        503 if code == "no_ready_machine" => CallError::NotSent { code, delay },
        408 | 500.. => CallError::Unknown { code },
        status => CallError::Rejected { status, code },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_documented_refusals_count_as_not_sent() {
        let classified = |status: u16, code: &str| {
            classify(
                StatusCode::from_u16(status).unwrap(),
                Some(&json!({"code":code,"message":"secret detail"})),
                Some(Duration::from_secs(7)),
            )
        };
        assert_eq!(
            classified(429, "rate_limited"),
            CallError::NotSent {
                code: "rate_limited".into(),
                delay: Some(Duration::from_secs(7))
            }
        );
        assert!(matches!(
            classified(409, "idempotency_in_progress"),
            CallError::NotSent { .. }
        ));
        for status in [500, 502, 503, 504, 408] {
            assert!(matches!(
                classified(status, "service_unavailable"),
                CallError::Unknown { .. }
            ));
        }
        for status in [400, 401, 402, 403, 404, 409] {
            assert!(matches!(
                classified(status, "unauthorized"),
                CallError::Rejected { .. }
            ));
        }
        assert_eq!(
            classify(
                StatusCode::BAD_REQUEST,
                Some(&json!({"code":"Not A Code sk-secret"})),
                None
            )
            .code(),
            "http_400"
        );
    }
}
