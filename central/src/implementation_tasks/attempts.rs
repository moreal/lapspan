use serde_json::{Value, json};

use super::{lowercase_hex, reviewer_assignment_id, trace::epoch};
use crate::ApiError;

pub(crate) fn session_role<'a>(request_id: &str, session_id: &'a str) -> Option<&'a str> {
    let scoped = session_id
        .strip_prefix("task-")?
        .strip_prefix(request_id)?
        .strip_prefix('-')?;
    let (role, suffix) = scoped.rsplit_once('-')?;
    (matches!(
        role,
        "operator" | "implementation" | "correctness" | "tests"
    ) && lowercase_hex(suffix, 32))
    .then_some(role)
}

pub(super) fn project(attempt: &Value, request_id: &str) -> Result<Value, ApiError> {
    let invalid = || ApiError::Invalid("invalid implementation attempt event");
    let role = attempt["role"]
        .as_str()
        .filter(|role| {
            matches!(
                *role,
                "operator" | "implementation" | "correctness" | "tests"
            )
        })
        .ok_or_else(invalid)?;
    let scoped_id = |id: &&str| session_role(request_id, id) == Some(role);
    let session_id = attempt["sessionId"]
        .as_str()
        .filter(scoped_id)
        .ok_or_else(invalid)?;
    let retry_of = match &attempt["retryOf"] {
        Value::Null => None,
        value => Some(
            value
                .as_str()
                .filter(scoped_id)
                .filter(|id| *id != session_id)
                .ok_or_else(invalid)?,
        ),
    };
    let slot_id = match &attempt["slotId"] {
        Value::Null => None,
        value => Some(
            value
                .as_str()
                .filter(|slot| reviewer_assignment_id(slot))
                .ok_or_else(invalid)?,
        ),
    };
    let start = epoch(&attempt["startedAtMs"]).ok_or_else(invalid)?;
    let state = attempt["state"].as_str().ok_or_else(invalid)?;
    let end = match state {
        "running" if attempt["finishedAtMs"].is_null() => None,
        "interrupted" | "cancelled" | "succeeded" | "failed" => Some(
            epoch(&attempt["finishedAtMs"])
                .filter(|end| *end >= start)
                .ok_or_else(invalid)?,
        ),
        _ => return Err(invalid()),
    };
    Ok(json!({
        "sessionId":session_id,"role":role,"slotId":slot_id,"startedAtMs":start,
        "state":state,"finishedAtMs":end,"retryOf":retry_of
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_only_scoped_attempt_metadata() {
        let request = "central-abc";
        let previous = format!("task-{request}-tests-{}", "1".repeat(32));
        let current = format!("task-{request}-tests-{}", "2".repeat(32));
        let mut event = json!({
            "sessionId":current,"role":"tests","slotId":"unit-tests",
            "startedAtMs":1,"finishedAtMs":null,"state":"running","retryOf":previous,
            "prompt":"must not be projected",
        });
        let projected = project(&event, request).unwrap();
        assert_eq!(projected["startedAtMs"], 1);
        assert_eq!(projected["retryOf"], previous);
        assert_eq!(projected["slotId"], "unit-tests");
        assert_eq!(projected["finishedAtMs"], Value::Null);
        assert!(projected.get("prompt").is_none());
        assert!(project(&event, "central-other").is_err());
        event["retryOf"] = json!(format!("task-central-other-tests-{}", "1".repeat(32)));
        assert!(project(&event, request).is_err());
        event["retryOf"] = json!(current);
        assert!(project(&event, request).is_err());
        event["retryOf"] = Value::Null;
        event["state"] = json!("interrupted");
        assert!(project(&event, request).is_err());
        event["finishedAtMs"] = json!(9_999_999_999_999_i64);
        assert!(project(&event, request).is_ok());
        event["finishedAtMs"] = json!(10_000_000_000_000_i64);
        assert!(project(&event, request).is_err());
    }
}
