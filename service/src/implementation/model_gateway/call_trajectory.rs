use super::{MAX_UNITS, ModelTiming, Session};
use crate::implementation::trajectory::{content_enabled, preview};
use axum::http::{HeaderValue, header};
use serde_json::{Value, json};

const MAX_CAPTURED_EVENTS: usize = 33;
const MAX_PREVIEW_BYTES: usize = 4_096;

pub(super) struct Call<'a> {
    session: &'a Session,
    id: &'a str,
    upstream_auth: Option<HeaderValue>,
    input: Option<String>,
}

impl<'a> Call<'a> {
    pub(super) fn new(
        session: &'a Session,
        id: &'a str,
        request: &reqwest::RequestBuilder,
        payload: &Value,
    ) -> Self {
        let keep_content = content_enabled()
            && session
                .trajectory
                .lock()
                .expect("model trajectory lock")
                .len()
                < MAX_CAPTURED_EVENTS;
        let mut call = Self {
            session,
            id,
            upstream_auth: keep_content
                .then(|| {
                    request
                        .try_clone()?
                        .build()
                        .ok()?
                        .headers()
                        .get(header::AUTHORIZATION)
                        .cloned()
                })
                .flatten(),
            input: None,
        };
        if call.upstream_auth.is_some() {
            call.input = user_input(&payload["input"])
                .and_then(|text| call.safe_preview(complete_prefix(text, MAX_PREVIEW_BYTES)));
        }
        call
    }

    fn safe_preview(&self, text: &str) -> Option<String> {
        let upstream_token = self
            .upstream_auth
            .as_ref()?
            .to_str()
            .ok()?
            .strip_prefix("Bearer ")?;
        if [
            upstream_token,
            &self.session.bearer,
            &self.session.config.executor_token,
        ]
        .iter()
        .any(|token| !token.is_empty() && text.contains(token))
        {
            return None;
        }
        preview(text).filter(|value| !value.trim().is_empty())
    }

    pub(super) fn output_preview(&self) -> Option<OutputPreview> {
        self.upstream_auth
            .as_ref()
            .map(|_| OutputPreview::default())
    }

    pub(super) fn record(
        &self,
        timing: Option<&ModelTiming>,
        tokens: Option<Tokens>,
        output: Option<OutputPreview>,
    ) {
        let Some(timing) = timing else { return };
        let mut events = self
            .session
            .trajectory
            .lock()
            .expect("model trajectory lock");
        if events.len() >= MAX_CAPTURED_EVENTS {
            return;
        }
        let mut event = json!({
            "kind": "generation",
            "requestId": self.id,
            "startedAtMs": timing.started_at_ms,
            "finishedAtMs": timing.started_at_ms.saturating_add(timing.duration_ms as u64),
            "state": timing.outcome,
            "contextWindow": self.session.config.context_window,
        });
        let model = &self.session.config.model;
        if model
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:/-".contains(&byte))
        {
            event["model"] = json!(model);
        }
        if let Some(input) = &self.input {
            event["input"] = json!(input);
        }
        if let Some(output) = output.and_then(|view| self.safe_preview(view.text())) {
            event["output"] = json!(output);
        }
        if let Some(tokens) = tokens {
            for (key, token_count) in [
                ("inputTokens", tokens.input),
                ("outputTokens", tokens.output),
                ("cacheReadTokens", tokens.cache_read),
                ("cacheWriteTokens", tokens.cache_write),
                ("contextTokens", tokens.context),
            ] {
                if let Some(count) = token_count {
                    event[key] = json!(count);
                }
            }
        }
        events.push(event);
    }
}

fn user_input(input: &Value) -> Option<&str> {
    if let Some(text) = input.as_str() {
        return Some(text);
    }
    let message = input.as_array()?.iter().rev().find(|item| {
        item["role"] == "user" && item.get("type").is_none_or(|kind| kind == "message")
    })?;
    let content = &message["content"];
    content.as_str().or_else(|| {
        content.as_array()?.iter().find_map(|part| {
            (part["type"] == "input_text")
                .then(|| part["text"].as_str())
                .flatten()
        })
    })
}

fn complete_prefix(text: &str, bytes: usize) -> &str {
    if text.len() <= bytes {
        return text;
    }
    let mut end = bytes;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let prefix = &text[..end];
    &prefix[..prefix.rfind(char::is_whitespace).unwrap_or(0)]
}

#[derive(Default)]
pub(super) struct OutputPreview {
    text: String,
    truncated: bool,
}

impl OutputPreview {
    pub(super) fn observe(&mut self, kind: Option<&str>, event: &Value) {
        match kind {
            Some("response.output_text.delta") => self.append(&event["delta"]),
            Some("response.output_text.done") if self.text.is_empty() => {
                self.append(&event["text"]);
            }
            Some("response.completed" | "response.incomplete") if self.text.is_empty() => {
                if let Some(messages) = event["response"]["output"].as_array() {
                    for message in messages
                        .iter()
                        .filter(|item| item["type"] == "message" && item["role"] == "assistant")
                    {
                        if let Some(parts) = message["content"].as_array() {
                            for part in parts.iter().filter(|part| part["type"] == "output_text") {
                                self.append(&part["text"]);
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }

    fn append(&mut self, value: &Value) {
        if self.truncated {
            return;
        }
        let Some(text) = value.as_str() else { return };
        let mut end = MAX_PREVIEW_BYTES
            .saturating_sub(self.text.len())
            .min(text.len());
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        self.text.push_str(&text[..end]);
        self.truncated = end < text.len();
    }

    fn text(&self) -> &str {
        if self.truncated {
            return &self.text[..self.text.rfind(char::is_whitespace).unwrap_or(0)];
        }
        &self.text
    }
}

pub(super) struct Tokens {
    input: Option<u64>,
    output: Option<u64>,
    cache_read: Option<u64>,
    cache_write: Option<u64>,
    context: Option<u64>,
}

impl Tokens {
    pub(super) fn reported(usage: &Value) -> Option<Self> {
        let count = |value: &Value| value.as_u64().filter(|count| *count <= MAX_UNITS);
        let context = count(&usage["input_tokens"]);
        let details = &usage["input_tokens_details"];
        let cache_read = count(&details["cached_tokens"])
            .filter(|count| context.is_none_or(|total| *count <= total));
        let cache_write = count(&details["cache_write_tokens"])
            .filter(|count| context.is_none_or(|total| *count + cache_read.unwrap_or(0) <= total));
        let usable_cache_read = details.get("cached_tokens").is_none() || cache_read.is_some();
        let usable_cache_write =
            details.get("cache_write_tokens").is_none() || cache_write.is_some();
        usage.is_object().then(|| Self {
            input: context
                .filter(|_| usable_cache_read && usable_cache_write)
                .map(|total| total - cache_read.unwrap_or(0) - cache_write.unwrap_or(0)),
            output: count(&usage["output_tokens"]),
            cache_read,
            cache_write,
            context,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_only_the_latest_visible_user_input() {
        let input = json!([
            {"role":"user","content":"earlier"},
            {"role":"developer","content":"private instructions"},
            {"type":"reasoning","role":"user","content":"hidden"},
            {"role":"user","content":[{"type":"input_text","text":"visible"}]},
            {"role":"system","content":"private system"},
            {"role":"assistant","content":"earlier response"},
            {"type":"function_call_output","role":"user","content":"tool output"},
        ]);
        assert_eq!(user_input(&input), Some("visible"));
    }

    #[test]
    fn combines_only_visible_output_deltas_and_bounds_the_preview() {
        let mut preview = OutputPreview::default();
        preview.observe(
            Some("response.reasoning_text.delta"),
            &json!({"delta":"private"}),
        );
        preview.observe(
            Some("response.output_text.delta"),
            &json!({"delta":"visible "}),
        );
        preview.observe(
            Some("response.function_call_arguments.delta"),
            &json!({"delta":"tool args"}),
        );
        preview.observe(
            Some("response.output_text.delta"),
            &json!({"delta":"answer "}),
        );
        preview.observe(
            Some("response.output_text.delta"),
            &json!({"delta":"界".repeat(MAX_PREVIEW_BYTES)}),
        );
        assert_eq!(preview.text(), "visible answer");
        assert!(preview.text.len() <= MAX_PREVIEW_BYTES);
    }

    #[test]
    fn uses_native_prompt_total_and_cache_units_without_an_estimate() {
        let tokens = Tokens::reported(&json!({
            "input_tokens": 60, "output_tokens": 7,
            "input_tokens_details": {"cached_tokens": 12, "cache_write_tokens": 8},
        }))
        .unwrap();
        assert_eq!(tokens.context, Some(60));
        assert_eq!(tokens.input, Some(40));
        assert_eq!(tokens.output, Some(7));
        assert_eq!(tokens.cache_read, Some(12));
        assert_eq!(tokens.cache_write, Some(8));
        assert!(Tokens::reported(&Value::Null).is_none());

        let invalid = Tokens::reported(&json!({
            "input_tokens": 12, "output_tokens": 7,
            "input_tokens_details": {"cached_tokens": 15},
        }))
        .unwrap();
        assert_eq!(invalid.context, Some(12));
        assert_eq!(invalid.input, None);
        assert_eq!(invalid.cache_read, None);
    }
}
