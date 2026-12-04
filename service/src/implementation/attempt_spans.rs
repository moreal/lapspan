use super::Outcome;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::time::Instant;

const MAX_TOOLS: usize = 16;

pub(super) struct AttemptSpans {
    started: Instant,
    epoch_ms: u64,
    running: HashMap<String, (&'static str, u64)>,
    pub(super) tools: Vec<TimedSpan>,
    pub(super) preparation: Vec<TimedSpan>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TimedSpan {
    name: &'static str,
    started_at_ms: u64,
    finished_at_ms: u64,
    state: &'static str,
}

impl AttemptSpans {
    pub(super) fn new(epoch_ms: u64) -> Self {
        Self {
            started: Instant::now(),
            epoch_ms,
            running: HashMap::new(),
            tools: Vec::new(),
            preparation: Vec::new(),
        }
    }

    pub(super) fn observe(&mut self, line: &[u8]) {
        if self.tools.len() == MAX_TOOLS {
            return;
        }
        let Ok(event) = serde_json::from_slice::<Value>(line) else {
            return;
        };
        let item = &event["item"];
        let name = match item["type"].as_str() {
            Some("command_execution") => "command",
            Some("file_change") => "edit",
            _ => return,
        };
        let Some(id) = item["id"]
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= 128)
        else {
            return;
        };
        let at = self.now();
        match event["type"].as_str() {
            Some("item.started") if self.running.len() < MAX_TOOLS => {
                self.running.entry(id.into()).or_insert((name, at));
            }
            Some("item.completed") => {
                let Some((same_name, started)) = self.running.remove(id) else {
                    return;
                };
                let state = match item["status"].as_str() {
                    Some("completed") => "succeeded",
                    Some("failed" | "declined") => "failed",
                    _ => return,
                };
                if name == same_name {
                    self.tools.push(TimedSpan {
                        name,
                        started_at_ms: started,
                        finished_at_ms: at,
                        state,
                    });
                }
            }
            _ => {}
        }
    }

    pub(super) fn observe_pi(&mut self, events: &Value) {
        self.tools.clear();
        for event in events.as_array().into_iter().flatten().take(MAX_TOOLS) {
            self.observe_pi_tool(event);
        }
    }

    pub(super) fn observe_pi_tool(&mut self, event: &Value) {
        if self.tools.len() >= MAX_TOOLS {
            return;
        }
        let now = self.now();
        let name = match event["name"].as_str() {
            Some("read") => "read",
            Some("webfetch") => "webfetch",
            Some("bash") => "command",
            Some("write") => "write",
            Some("edit") => "edit",
            _ => return,
        };
        let (Some(started), Some(duration), Some(succeeded)) = (
            event["startedAtMs"].as_u64(),
            event["durationMs"].as_u64(),
            event["succeeded"].as_bool(),
        ) else {
            return;
        };
        let started_at_ms = started.clamp(self.epoch_ms, now);
        self.tools.push(TimedSpan {
            name,
            started_at_ms,
            finished_at_ms: started_at_ms.saturating_add(duration).min(now),
            state: if succeeded { "succeeded" } else { "failed" },
        });
    }

    pub(super) fn measure<T>(
        &mut self,
        name: &'static str,
        action: impl FnOnce() -> Outcome<T>,
    ) -> Outcome<T> {
        let started_at_ms = self.now();
        let result = action();
        self.preparation.push(TimedSpan {
            name,
            started_at_ms,
            finished_at_ms: self.now(),
            state: if result.is_ok() {
                "succeeded"
            } else {
                "failed"
            },
        });
        result
    }

    fn now(&self) -> u64 {
        self.epoch_ms
            .saturating_add(self.started.elapsed().as_millis() as u64)
    }
}

#[cfg(test)]
mod tests {
    use super::AttemptSpans;
    use serde_json::json;

    #[test]
    fn pi_reads_writes_and_edits_keep_distinct_operation_names() {
        let mut spans = AttemptSpans::new(0);
        spans.observe_pi(&json!([
            {"name":"read","startedAtMs":0,"durationMs":0,"succeeded":true,"path":"private"},
            {"name":"write","startedAtMs":0,"durationMs":0,"succeeded":true,"content":"private"},
            {"name":"edit","startedAtMs":0,"durationMs":0,"succeeded":false,"input":"private"}
        ]));
        assert_eq!(
            serde_json::to_value(spans.tools).unwrap(),
            json!([
                {"name":"read","startedAtMs":0,"finishedAtMs":0,"state":"succeeded"},
                {"name":"write","startedAtMs":0,"finishedAtMs":0,"state":"succeeded"},
                {"name":"edit","startedAtMs":0,"finishedAtMs":0,"state":"failed"}
            ])
        );
    }
}
