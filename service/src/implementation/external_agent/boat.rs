use super::client::{Call, CallError, Client, invalid_response};
use super::{CommandResult, CreateRequest, ExternalAgent, PromptRef, RemoteStatus, nano_usd};
use base64::{Engine, engine::general_purpose::STANDARD};
use lapspan_domain::external_agent::{Capabilities, FollowUp, Support};
use reqwest::Method;
use serde_json::{Value, json};
use std::time::Duration;

pub const URL: &str = "https://boat.dev/api/v1";
const SESSION_LABEL: &str = "lapspan-session";
const INSTANCE_LABEL: &str = "lapspan-instance";
const TTL_SECONDS: u64 = 3600;
const INLINE_FILE: usize = 5 * 1024 * 1024;
const USAGE_WINDOW_MS: u64 = 30 * 24 * 60 * 60 * 1_000;
const SHORT: Duration = Duration::from_secs(30);
const STARTING: Duration = Duration::from_secs(90);

pub struct Boat(pub Client);

impl Boat {
    fn get(&self, path: &str, query: &[(&str, &str)]) -> Call<Value> {
        self.0.call(Method::GET, path, query, None, &[], SHORT)
    }

    fn post(&self, path: &str, body: &Value, timeout: Duration) -> Call<Value> {
        self.0
            .call(Method::POST, path, &[], Some(body), &[], timeout)
    }
}

fn text(value: &Value) -> Call<String> {
    value
        .as_str()
        .filter(|text| {
            !text.is_empty()
                && text.len() <= 200
                && text
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        })
        .map(str::to_owned)
        .ok_or_else(invalid_response)
}

fn active(status: &Value) -> bool {
    matches!(status.as_str(), Some("sending" | "queued" | "running"))
}

impl ExternalAgent for Boat {
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            start: Support::Native,
            list: Support::Native,
            status: Support::Native,
            events: Support::Native,
            follow_up: Support::Native,
            stop: Support::Native,
            collect: Support::Native,
            release: Support::Native,
        }
    }

    fn create(&self, request: &CreateRequest<'_>) -> Call<String> {
        let body = json!({
            "type":"default","ttlSeconds":TTL_SECONDS,"noEnv":true,
            "labels":{SESSION_LABEL:request.session,INSTANCE_LABEL:request.instance},
            "env":{"OPENROUTER_API_KEY":request.model_key},
            "network":{"mode":"allow","allow":request.network,"inbound":"boat-only"},
        });
        let created = self.0.call(
            Method::POST,
            "/sandboxes",
            &[],
            Some(&body),
            &[("Idempotency-Key", request.session)],
            SHORT,
        )?;
        text(&created["sandbox"]["id"])
    }

    fn find(&self, session: &str) -> Call<Option<String>> {
        let label = format!("{SESSION_LABEL}={session}");
        let page = self.get("/sandboxes", &[("label", &label), ("limit", "2")])?;
        let sandboxes = page["sandboxes"].as_array().ok_or_else(invalid_response)?;
        sandboxes
            .first()
            .map(|sandbox| text(&sandbox["id"]))
            .transpose()
    }

    fn write(&self, sandbox: &str, path: &str, bytes: Vec<u8>) -> Call<()> {
        if bytes.len() <= INLINE_FILE {
            let body = json!({"path":path,"content":STANDARD.encode(&bytes),"encoding":"base64"});
            self.0.call(
                Method::PUT,
                &format!("/sandboxes/{sandbox}/files"),
                &[],
                Some(&body),
                &[],
                STARTING,
            )?;
            return Ok(());
        }
        let target = self.post(
            &format!("/sandboxes/{sandbox}/files/upload-url"),
            &json!({"path":path}),
            STARTING,
        )?;
        let url = target["url"].as_str().ok_or_else(invalid_response)?;
        self.0.put_file(url, bytes, Duration::from_secs(300))
    }

    fn read(&self, sandbox: &str, path: &str) -> Call<Vec<u8>> {
        let file = self.0.call(
            Method::GET,
            &format!("/sandboxes/{sandbox}/files"),
            &[("path", path), ("encoding", "base64")],
            None,
            &[],
            STARTING,
        )?;
        file["content"]
            .as_str()
            .and_then(|content| STANDARD.decode(content).ok())
            .ok_or_else(invalid_response)
    }

    fn run(&self, sandbox: &str, command: &str, timeout: Duration) -> Call<CommandResult> {
        let result = self.post(
            &format!("/sandboxes/{sandbox}/commands"),
            &json!({"command":command,"timeoutSeconds":timeout.as_secs()}),
            timeout + STARTING,
        )?;
        if result["type"] != "command.finished" {
            return Err(invalid_response());
        }
        Ok(CommandResult {
            exit_code: result["exitCode"].as_i64(),
            stdout: result["stdout"].as_str().unwrap_or_default().to_owned(),
        })
    }

    fn prompt(&self, sandbox: &str, prompt: &str, model: &str) -> Call<PromptRef> {
        let queued = self.post(
            &format!("/sandboxes/{sandbox}/prompt"),
            &json!({"prompt":prompt,"provider":"pi","model":model,"new":true}),
            STARTING,
        )?;
        Ok(PromptRef {
            prompt: text(&queued["promptId"])?,
            conversation: text(&queued["conversationId"])?,
        })
    }

    fn status(&self, sandbox: &str, prompt: &PromptRef) -> Call<RemoteStatus> {
        let run = self.get(
            &format!("/sandboxes/{sandbox}/prompts/{}", prompt.prompt),
            &[],
        )?;
        let first = &run["promptRun"]["status"];
        if active(first) {
            return Ok(RemoteStatus::Active);
        }
        let turns = self.events(sandbox, prompt, "prompt", 50)?;
        if turns.iter().any(|turn| active(&turn["data"]["status"])) {
            return Ok(RemoteStatus::Active);
        }
        let last = turns.first().map_or(first, |turn| &turn["data"]["status"]);
        match last.as_str() {
            Some("finished") => Ok(RemoteStatus::Finished),
            Some("failed" | "interrupted") => Ok(RemoteStatus::Failed),
            _ => Err(invalid_response()),
        }
    }

    fn replies(&self, sandbox: &str, prompt: &PromptRef) -> Call<Vec<String>> {
        let mut replies = self
            .events(sandbox, prompt, "response", 100)?
            .iter()
            .filter(|event| event["data"]["is_streaming"] != true)
            .filter_map(|event| event["data"]["content"].as_str())
            .filter(|content| !content.trim().is_empty())
            .map(str::to_owned)
            .collect::<Vec<_>>();
        replies.reverse();
        Ok(replies)
    }

    fn follow_up(&self, sandbox: &str, prompt: &PromptRef, message: &str) -> Call<FollowUp> {
        let sent = self.post(
            &format!("/sandboxes/{sandbox}/steer"),
            &json!({"message":message,"conversation":prompt.conversation}),
            STARTING,
        );
        match sent {
            Ok(sent) => match sent["mode"].as_str() {
                Some("late") => Ok(FollowUp::Late),
                Some("native" | "fallback") => Ok(FollowUp::Steered),
                _ => Err(invalid_response()),
            },
            Err(CallError::Rejected { .. }) => Ok(FollowUp::NotDelivered),
            Err(error) => Err(error),
        }
    }

    fn interrupt(&self, sandbox: &str) -> Call<()> {
        self.post(
            &format!("/sandboxes/{sandbox}/interrupt"),
            &json!({}),
            SHORT,
        )
        .map(|_| ())
    }

    fn halt(&self, sandbox: &str) -> Call<()> {
        self.post(
            &format!("/sandboxes/{sandbox}/stop"),
            &json!({"force":true}),
            SHORT,
        )
        .map(|_| ())
    }

    fn delete(&self, sandbox: &str) -> Call<String> {
        let accepted = self.0.call(
            Method::DELETE,
            &format!("/sandboxes/{sandbox}"),
            &[],
            None,
            &[("X-Ascii-Confirm-Delete", sandbox)],
            SHORT,
        )?;
        text(&accepted["operation"]["id"])
    }

    fn deleted(&self, operation: &str) -> Call<bool> {
        let operation = self.get(&format!("/deletion-operations/{operation}"), &[])?;
        match operation["operation"]["status"].as_str() {
            Some("completed") => Ok(true),
            Some("pending" | "processing" | "blocked") => Ok(false),
            _ => Err(invalid_response()),
        }
    }

    fn cost(&self, session: &str, since_ms: u64, now_ms: u64) -> Call<Option<i64>> {
        let since = since_ms
            .saturating_sub(60_000)
            .max(now_ms.saturating_sub(USAGE_WINDOW_MS))
            / 1_000;
        let usage = self.get(
            "/usage",
            &[
                ("groupBy", &format!("label:{SESSION_LABEL}")),
                ("since", &since.to_string()),
            ],
        )?;
        let groups = usage["groups"].as_array().ok_or_else(invalid_response)?;
        match groups.iter().find(|group| group["value"] == session) {
            Some(group) => nano_usd(&group["dollars"])
                .map(Some)
                .ok_or_else(invalid_response),
            None => Ok(None),
        }
    }
}

impl Boat {
    fn events(
        &self,
        sandbox: &str,
        prompt: &PromptRef,
        kind: &str,
        limit: u32,
    ) -> Call<Vec<Value>> {
        let page = self.get(
            &format!("/sandboxes/{sandbox}/events"),
            &[
                ("type", kind),
                ("conversation", &prompt.conversation),
                ("sort", "desc"),
                ("tools", "names"),
                ("limit", &limit.to_string()),
            ],
        )?;
        page["events"]
            .as_array()
            .cloned()
            .ok_or_else(invalid_response)
    }
}
