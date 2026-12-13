use serde_json::{Value, json};

const MAX_EVENTS: usize = 32;
const MAX_BYTES: usize = 24 * 1024;

pub(super) fn content_enabled() -> bool {
    std::env::var_os("LAPSPAN_TRAJECTORY_CONTENT").is_some_and(|value| value == "1")
}

pub(super) fn preview(text: &str) -> Option<String> {
    content_enabled().then(|| sanitize(text))
}

fn sanitize(text: &str) -> String {
    let lower = text.to_ascii_lowercase();
    if [
        "authorization",
        "bearer ",
        "cookie",
        "password",
        "passwd",
        "secret",
        "token=",
        "token:",
        "token\"",
        "token ",
        "xoxb-",
        "xoxp-",
        "akia",
        "gho_",
        "ghs_",
        "ghu_",
        "ghr_",
        "api_key",
        "apikey",
        "api-key",
        "private key",
        "sk-",
        "ghp_",
        "github_pat_",
        "://",
        "credential",
        ".env",
        "-----begin",
        "x-amz-",
        "reasoning_content",
        "<think>",
    ]
    .iter()
    .any(|word| lower.contains(word))
        || text
            .split(|c: char| {
                !c.is_ascii_alphanumeric() && !matches!(c, '_' | '-' | '/' | '+' | '=')
            })
            .any(|part| part.len() >= 40)
    {
        return "[redacted]".into();
    }
    let mut chars = text
        .chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'));
    let mut value: String = chars.by_ref().take(511).collect();
    if chars.next().is_some() {
        value.push('…');
    }
    value
}

#[derive(Default)]
pub(super) struct Recorder {
    events: Vec<Value>,
    truncated: bool,
}

impl Recorder {
    pub(super) fn push(&mut self, event: Value) {
        let start = event["startedAtMs"].as_u64();
        let index = self
            .events
            .partition_point(|existing| existing["startedAtMs"].as_u64() <= start);
        self.events.insert(index, event);
        if self.events.len() > MAX_EVENTS {
            self.truncated = true;
            self.events.pop();
        }
    }

    pub(super) fn pi(&mut self, output: &Value) {
        self.truncated |= output["trajectoryTruncated"] == true;
        let Some(events) = output["trajectoryEvents"].as_array() else {
            return;
        };
        self.truncated |= events.len() > MAX_EVENTS;
        for raw in events.iter().take(MAX_EVENTS) {
            let Some(kind @ ("tool" | "decision" | "context" | "compaction" | "recovery")) =
                raw["kind"].as_str()
            else {
                continue;
            };
            let Some(state @ ("succeeded" | "failed" | "cancelled")) = raw["state"].as_str() else {
                continue;
            };
            let (Some(start), Some(end)) =
                (raw["startedAtMs"].as_u64(), raw["finishedAtMs"].as_u64())
            else {
                continue;
            };
            if end < start {
                continue;
            }
            let mut event =
                json!({"kind":kind,"startedAtMs":start,"finishedAtMs":end,"state":state});
            if let Some(name) = raw["name"].as_str().filter(|name| {
                matches!(
                    *name,
                    "read"
                        | "write"
                        | "edit"
                        | "bash"
                        | "command"
                        | "webfetch"
                        | "apply_patch"
                        | "checkout"
                        | "model_context"
                        | "history_bound"
                        | "checkpoint_bound"
                        | "overflow"
                        | "manual"
                        | "threshold"
                        | "command_retry"
                )
            }) {
                event["name"] = json!(if name == "bash" { "command" } else { name });
            }
            if kind == "recovery" && raw["name"] == "bash" {
                event["name"] = json!("command_retry");
                event["reason"] = json!("The same command previously failed in this session.");
            }
            for key in [
                "contextWindow",
                "contextTokens",
                "beforeTokens",
                "afterTokens",
                "inputTokens",
                "outputTokens",
            ] {
                if let Some(count) = raw[key]
                    .as_u64()
                    .filter(|count| *count <= 9_007_199_254_740_991)
                {
                    event[key] = json!(count);
                }
            }
            for key in ["input", "output", "diff", "reason", "nextAction"] {
                if let Some(value) = raw[key].as_str().and_then(preview) {
                    event[key] = json!(value);
                }
            }
            self.push(event);
        }
    }

    pub(super) fn codex_tool(&mut self, line: &[u8], timing: &Value) {
        let mut event = timing.clone();
        event["kind"] = json!("tool");
        if content_enabled()
            && let Ok(raw) = serde_json::from_slice::<Value>(line)
        {
            let item = &raw["item"];
            if item["type"] == "command_execution" {
                let command = item["command"]
                    .as_str()
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                if [
                    "printenv",
                    "credential",
                    "secret",
                    "password",
                    ".env",
                    "token",
                    "keychain",
                    "id_rsa",
                    "/proc/",
                    "authorization",
                    "curl ",
                    "wget ",
                ]
                .iter()
                .any(|key| command.contains(key))
                {
                    self.push(event);
                    return;
                }
                for (target, key) in [("input", "command"), ("output", "aggregated_output")] {
                    if let Some(value) = item[key].as_str().and_then(preview) {
                        event[target] = json!(value);
                    }
                }
            } else if let Some(changes) = item["changes"].as_array() {
                let files = changes
                    .iter()
                    .filter_map(|v| v["path"].as_str())
                    .take(12)
                    .collect::<Vec<_>>()
                    .join("\n");
                event["input"] = json!(sanitize(&files));
                if let Some(diff) = item["diff"].as_str().and_then(preview) {
                    event["diff"] = json!(diff);
                }
            }
        }
        self.push(event);
    }

    pub(super) fn attach(&self, span: &mut Value, previous: &[Value]) {
        let start = span["startedAtMs"].as_u64().unwrap();
        let end = span["finishedAtMs"].as_u64().unwrap();
        let mut events = self.events.clone();
        let latest = |role: &str| {
            previous
                .iter()
                .rev()
                .find(|prior| prior["role"] == role && prior["state"] == "succeeded")
        };
        let parent = match span["role"].as_str() {
            Some("implementation") => latest("operator"),
            Some("correctness" | "tests") => latest("implementation"),
            _ => None,
        };
        if let Some(parent) = parent {
            events.insert(0, json!({
                "kind":"delegation", "state":"succeeded", "startedAtMs":start, "finishedAtMs":start,
                "parentSessionId":parent["sessionId"], "childSessionId":span["sessionId"]
            }));
        }
        for event in &mut events {
            for key in ["startedAtMs", "finishedAtMs"] {
                if let Some(ms) = event[key].as_u64() {
                    event[key] = json!(ms.clamp(start, end));
                }
            }
        }
        events.sort_by_key(|event| event["startedAtMs"].as_u64());
        let mut size = 2;
        let count = events
            .iter()
            .take(MAX_EVENTS)
            .take_while(|event| {
                size += event.to_string().len() + 1;
                size <= MAX_BYTES
            })
            .count();
        if self.truncated || events.len() > count {
            span["trajectoryTruncated"] = json!(true);
        }
        if count > 0 {
            events.truncate(count);
            span["trajectoryEvents"] = Value::Array(events);
        }
    }

    pub(super) fn decision(&mut self, at: u64, name: &str, reason: &str, next: &str) {
        let mut event = json!({
            "kind":"decision", "state":"succeeded", "startedAtMs":at, "finishedAtMs":at,
            "name":name, "nextAction":next
        });
        if let Some(observed) = self
            .events
            .iter_mut()
            .rev()
            .find(|e| e["kind"] == "decision")
        {
            observed["name"] = json!(name);
            if observed.get("nextAction").is_none() {
                observed["nextAction"] = json!(next);
            }
            if observed.get("reason").is_none()
                && let Some(value) = preview(reason)
            {
                observed["reason"] = json!(value);
            }
            return;
        }
        if let Some(reason) = preview(reason) {
            event["reason"] = json!(reason);
        }
        self.push(event);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suppresses_secret_previews_and_bounds_unicode() {
        for text in [
            "Authorization: Bearer confidential",
            "private key",
            "api_key=abcdef",
            "postgres://user:pass@localhost",
            "GITHUB_TOKEN=123",
        ] {
            assert_eq!(sanitize(text), "[redacted]");
        }
        assert_eq!(sanitize(&"가".repeat(700)).chars().count(), 512);
    }

    #[test]
    fn delegation_and_bounded_chronological_evidence() {
        let mut recorder = Recorder::default();
        for n in (1..=80).rev() {
            recorder.push(
                json!({"kind":"generation","state":"succeeded","startedAtMs":n,"finishedAtMs":n+1}),
            );
        }
        let mut span =
            json!({"role":"tests","startedAtMs":1,"finishedAtMs":45,"sessionId":"tests-2"});
        recorder.attach(
            &mut span,
            &[json!({"role":"implementation","state":"succeeded","sessionId":"impl-1"})],
        );
        assert_eq!(span["trajectoryEvents"][0]["parentSessionId"], "impl-1");
        assert_eq!(span["trajectoryEvents"][1]["startedAtMs"], 1);
        assert_eq!(
            span["trajectoryEvents"].as_array().unwrap().len(),
            MAX_EVENTS
        );
        assert_eq!(span["trajectoryTruncated"], true);
    }
}
