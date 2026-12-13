use serde_json::{Value, json};

const MAX_EVENTS: usize = 32;
const MAX_BYTES: usize = 24 * 1024;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const TOKEN_FIELDS: [&str; 8] = [
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "contextTokens",
    "contextWindow",
    "beforeTokens",
    "afterTokens",
];

fn identifier(value: &Value, maximum: usize, punctuation: &[u8]) -> bool {
    value.as_str().is_some_and(|text| {
        !text.is_empty()
            && text.len() <= maximum
            && text
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || punctuation.contains(&byte))
    })
}

pub(super) fn attach(projected: &mut Value, span: &Value, prefix: &str, start: i64, end: i64) {
    let mut ordered: Vec<_> = span["trajectoryEvents"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|event| {
            let kind = event["kind"].as_str()?;
            let state = event["state"].as_str()?;
            let started = super::epoch(&event["startedAtMs"])?;
            let finished = super::epoch(&event["finishedAtMs"])?;
            (matches!(
                kind,
                "generation"
                    | "tool"
                    | "decision"
                    | "context"
                    | "compaction"
                    | "delegation"
                    | "recovery"
            ) && matches!(state, "succeeded" | "failed" | "cancelled")
                && (start..=end).contains(&started)
                && (started..=end).contains(&finished))
            .then_some((started, event))
        })
        .collect();
    ordered.sort_by_key(|(started, _)| *started);

    let mut events = Vec::new();
    let mut bytes = 2;
    for (started, source) in ordered.iter().take(MAX_EVENTS) {
        let mut event = json!({
            "kind": source["kind"],
            "state": source["state"],
            "startedAtMs": started,
            "finishedAtMs": source["finishedAtMs"],
        });
        if identifier(&source["name"], 64, b"._:-") {
            event["name"] = source["name"].clone();
        }
        for field in ["requestId", "model"] {
            if identifier(&source[field], 256, b"._:/-") {
                event[field] = source[field].clone();
            }
        }
        for field in ["parentSessionId", "childSessionId", "retryOf"] {
            if identifier(&source[field], 160, b"-")
                && source[field]
                    .as_str()
                    .and_then(|session| session.strip_prefix(prefix))
                    .is_some_and(|suffix| !suffix.is_empty())
            {
                event[field] = source[field].clone();
            }
        }
        for field in ["input", "output", "diff", "reason", "nextAction"] {
            if source[field].as_str().is_some_and(|text| {
                text.len() <= 2048 && !text.contains('\0') && text.chars().take(513).count() <= 512
            }) {
                event[field] = source[field].clone();
            }
        }
        for field in TOKEN_FIELDS {
            if let Some(tokens) = source[field]
                .as_u64()
                .filter(|tokens| *tokens <= MAX_SAFE_INTEGER)
            {
                event[field] = json!(tokens);
            }
        }
        let Ok(encoded) = serde_json::to_vec(&event) else {
            break;
        };
        bytes += encoded.len() + usize::from(!events.is_empty());
        if bytes > MAX_BYTES {
            break;
        }
        events.push(event);
    }
    if span["trajectoryTruncated"] == true || events.len() < ordered.len() {
        projected["trajectoryTruncated"] = json!(true);
    }
    if !events.is_empty() {
        projected["trajectoryEvents"] = json!(events);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::implementation_tasks::trace::accepted_spans;

    #[test]
    fn accepts_only_bounded_trajectory_evidence_in_attempt_order() {
        let task = json!({"traceId":"trace", "localRequestId":"central-test"});
        let session = "task-central-test-implementation-1";
        let baseline =
            json!({"kind":"generation", "state":"succeeded", "startedAtMs":10, "finishedAtMs":13});
        let later =
            json!({"kind":"delegation", "state":"cancelled", "startedAtMs":14, "finishedAtMs":15});
        let preview = "😀".repeat(512);
        let mut evidence = baseline.clone();
        evidence.as_object_mut().unwrap().extend(
            json!({
                "name":"model:call", "requestId":"req/1", "model":"provider/model:1", "input":preview,
                "output":"bad\0preview", "diff":"😀".repeat(513), "reason":{"nested":true},
                "parentSessionId":session, "childSessionId":"unrelated-task", "retryOf":"task-central-test-bad\n",
                "inputTokens":0, "outputTokens":MAX_SAFE_INTEGER, "cacheReadTokens":-1,
                "cacheWriteTokens":0.5, "contextWindow":MAX_SAFE_INTEGER+1, "systemPrompt":"hidden",
            }).as_object().unwrap().clone(),
        );
        let mut large = baseline.clone();
        for field in ["input", "output", "diff", "reason", "nextAction"] {
            large[field] = json!(preview);
        }
        let scenarios = [
            json!([later, null, evidence, {"kind":"tool", "state":"failed", "startedAtMs":12, "finishedAtMs":16}]),
            json!(vec![baseline.clone(); 33]),
            json!([large, large, large]),
            json!({"invalid":[baseline]}),
        ];
        let base_span = json!({
            "role":"implementation", "sessionId":session, "state":"succeeded", "startedAtMs":10, "finishedAtMs":15,
            "toolSpans":[{"name":"read", "state":"failed", "startedAtMs":10, "finishedAtMs":12}],
        });
        let project = |events: Value, upstream_truncated: bool| {
            let mut submitted = base_span.clone();
            submitted["trajectoryEvents"] = events;
            submitted["trajectoryTruncated"] = json!(upstream_truncated);
            let observation = json!({"traceId":"trace", "implementationSpans":[submitted]});
            accepted_spans(&task, &observation).unwrap()[0].clone()
        };
        let [with_invalid, over_count, over_bytes, non_array] = scenarios;
        let projected = project(with_invalid, false);
        assert_eq!(projected["toolSpans"], base_span["toolSpans"]);
        assert!(projected.get("trajectoryTruncated").is_none());
        assert_eq!(
            projected["trajectoryEvents"],
            json!([{
                "kind":"generation", "state":"succeeded", "startedAtMs":10, "finishedAtMs":13,
                "name":"model:call", "requestId":"req/1", "model":"provider/model:1", "input":preview,
                "parentSessionId":session, "inputTokens":0, "outputTokens":MAX_SAFE_INTEGER,
            }, later]),
        );
        for (submitted, count) in [(over_count, 32), (over_bytes, 2)] {
            let projected = project(submitted, false);
            assert_eq!(projected["trajectoryTruncated"], true);
            let events = &projected["trajectoryEvents"];
            assert_eq!(events.as_array().unwrap().len(), count);
            assert!(serde_json::to_vec(events).unwrap().len() <= MAX_BYTES);
        }
        let projected = project(non_array, true);
        assert_eq!(projected["trajectoryTruncated"], true);
        assert!(projected.get("trajectoryEvents").is_none());
    }
}
