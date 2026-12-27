use super::client::{Call, CallError, Client, invalid_response};
use super::nano_usd;
use reqwest::Method;
use serde_json::{Value, json};
use std::time::Duration;

pub const URL: &str = "https://openrouter.ai/api/v1";
const TIMEOUT: Duration = Duration::from_secs(20);
const PAGE: usize = 100;
const MAX_PAGES: usize = 50;

pub struct ModelKeys(pub Client);

pub struct ModelKey {
    pub secret: String,
    pub hash: String,
}

fn hash(value: &Value) -> Call<String> {
    value
        .as_str()
        .filter(|hash| {
            (8..=128).contains(&hash.len()) && hash.bytes().all(|byte| byte.is_ascii_alphanumeric())
        })
        .map(str::to_owned)
        .ok_or_else(invalid_response)
}

impl ModelKeys {
    fn call(&self, method: Method, path: &str, body: Option<&Value>) -> Call<Value> {
        self.0.call(method, path, &[], body, &[], TIMEOUT)
    }

    pub fn create(&self, name: &str, limit_nano_usd: i64, expires_at: &str) -> Call<ModelKey> {
        let created = self.call(
            Method::POST,
            "/keys",
            Some(&json!({
                "name":name,"limit":limit_nano_usd as f64 / 1e9,"limit_reset":null,
                "expires_at":expires_at,"include_byok_in_limit":true,
            })),
        )?;
        let secret = created["key"]
            .as_str()
            .filter(|key| {
                (16..=512).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_graphic())
            })
            .ok_or_else(invalid_response)?;
        Ok(ModelKey {
            secret: secret.to_owned(),
            hash: hash(&created["data"]["hash"])?,
        })
    }

    pub fn find(&self, name: &str) -> Call<Vec<String>> {
        let mut found = Vec::new();
        for page in 0..MAX_PAGES {
            let offset = (page * PAGE).to_string();
            let listed = self.0.call(
                Method::GET,
                "/keys",
                &[("offset", &offset)],
                None,
                &[],
                TIMEOUT,
            )?;
            let keys = listed["data"].as_array().ok_or_else(invalid_response)?;
            for key in keys.iter().filter(|key| key["name"] == name) {
                found.push(hash(&key["hash"])?);
            }
            if keys.len() < PAGE {
                return Ok(found);
            }
        }
        Err(CallError::Unknown {
            code: "too_many_keys".into(),
        })
    }

    pub fn disable(&self, hash: &str) -> Call<()> {
        self.call(
            Method::PATCH,
            &format!("/keys/{hash}"),
            Some(&json!({"disabled":true})),
        )
        .map(|_| ())
    }

    pub fn usage(&self, hash: &str) -> Call<i64> {
        let key = self.call(Method::GET, &format!("/keys/{hash}"), None)?;
        nano_usd(&key["data"]["usage"]).ok_or_else(invalid_response)
    }

    pub fn delete(&self, hash: &str) -> Call<()> {
        self.call(Method::DELETE, &format!("/keys/{hash}"), None)
            .map(|_| ())
    }
}
