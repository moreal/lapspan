use pika_pi_queue::{AttemptState, JobSnapshot, Queue, QueueError};
use serde_json::{Value, json};

use super::{PlanProtocol, Request, STAGES, child_id, delegation_span, valid_span};
use crate::telemetry::{Span, span_id};

pub(super) async fn review<Q: Queue>(
    queue: &Q,
    request: &Request,
    protocol: PlanProtocol,
    phase: &str,
    created: i64,
    finished: i64,
) -> Result<Value, QueueError> {
    let mut stages = Vec::new();
    for stage in STAGES {
        if let Some(job) = queue.inspect(&child_id(&request.id, stage)).await? {
            stages.push((stage, job));
        }
    }
    let trace = request.trace_id();
    let root = request.root_span_id(&trace);
    let mut spans = vec![
        Span {
            trace: &trace,
            id: &root,
            parent: request
                .upstream
                .as_ref()
                .map(|upstream| upstream.parent.as_str()),
            name: "pika.review",
            start: created as f64,
            end: finished as f64,
            outcome: phase,
        }
        .encode(&[("pika.run.id", &request.id)]),
    ];

    let planner = stages
        .iter()
        .find(|(stage, _)| *stage == "plan")
        .and_then(|(_, job)| request.output(job))
        .filter(|output| timing(&output["span"]).is_some());
    for (stage, job) in &stages {
        let parent = planner
            .filter(|_| matches!(*stage, "correctness" | "tests"))
            .and_then(|plan| delegation_span(plan, protocol, stage))
            .filter(|span| timing(span).is_some())
            .and_then(|span| span["spanId"].as_str())
            .or_else(|| {
                planner
                    .filter(|_| *stage != "plan")
                    .and_then(|plan| plan["span"]["spanId"].as_str())
            })
            .unwrap_or(&root);
        record_stage(
            &mut spans,
            &trace,
            parent,
            stage,
            job,
            request.output(job),
            finished,
        );
    }
    Ok(Value::Array(spans))
}

fn record_stage(
    spans: &mut Vec<Value>,
    trace: &str,
    parent: &str,
    stage: &str,
    job: &JobSnapshot,
    output: Option<&Value>,
    finished: i64,
) {
    let tags = [
        ("pika.stage", stage),
        ("pika.agent.role", job.job.profile.as_str()),
    ];
    let queue_name = format!("{}.queue", job.job.id);
    let attempt_name = format!("{}.attempt", job.job.id);
    let mut queued = job.submitted_at_ms;
    if job.attempts.is_empty() {
        spans.push(
            Span {
                trace,
                id: &span_id(trace, &queue_name, 0),
                parent: Some(parent),
                name: "pika.queue.wait",
                start: queued as f64,
                end: finished as f64,
                outcome: "cancelled",
            }
            .encode(&tags),
        );
    }
    for (index, attempt) in job.attempts.iter().enumerate() {
        let generation = attempt.key.generation;
        let attempt_end = attempt.finished_at_ms.unwrap_or(finished);
        let state = match attempt.state {
            AttemptState::Succeeded => "succeeded",
            AttemptState::Failed => "failed",
            AttemptState::Cancelled => "cancelled",
            AttemptState::Blocked => "blocked",
            AttemptState::Expired => "expired",
            AttemptState::Leased => "leased",
        };
        spans.push(
            Span {
                trace,
                id: &span_id(trace, &queue_name, generation),
                parent: Some(parent),
                name: "pika.queue.wait",
                start: queued as f64,
                end: attempt.started_at_ms as f64,
                outcome: "claimed",
            }
            .encode(&tags),
        );
        let attempt_id = span_id(trace, &attempt_name, generation);
        spans.push(
            Span {
                trace,
                id: &attempt_id,
                parent: Some(parent),
                name: "pika.device.attempt",
                start: attempt.started_at_ms as f64,
                end: attempt_end as f64,
                outcome: state,
            }
            .encode(&tags),
        );
        if let Some(output) = &attempt.output {
            record_device(spans, trace, &attempt_id, &tags, output);
            record_recovery(
                spans,
                trace,
                &attempt_id,
                &attempt_name,
                &job.attempts[..index],
                &tags,
                &output["modelRecovery"],
            );
        }
        if let Some(output) = output.filter(|_| index + 1 == job.attempts.len()) {
            record_pi(spans, trace, &attempt_id, &tags, output);
        }
        queued = if attempt.state == AttemptState::Blocked {
            let hold_end = attempt.resumed_at_ms.unwrap_or(finished);
            spans.push(
                Span {
                    trace,
                    id: &span_id(trace, &format!("{attempt_id}.budget"), 0),
                    parent: Some(parent),
                    name: "pika.budget.wait",
                    start: attempt_end as f64,
                    end: hold_end as f64,
                    outcome: if attempt.resumed_at_ms.is_some() {
                        "resumed"
                    } else {
                        "cancelled"
                    },
                }
                .encode(&tags),
            );
            hold_end
        } else {
            attempt_end
        };
    }
}

fn record_recovery(
    spans: &mut Vec<Value>,
    trace: &str,
    parent: &str,
    attempt_name: &str,
    previous: &[pika_pi_queue::Attempt],
    tags: &[(&str, &str)],
    recovery: &Value,
) {
    let (Some((start, end)), Some(replays), Some(generations)) = (
        timing(recovery),
        recovery["replays"]
            .as_u64()
            .filter(|count| (1..=64).contains(count)),
        recovery["generations"].as_array(),
    ) else {
        return;
    };
    let links = previous
        .iter()
        .map(|attempt| attempt.key.generation)
        .filter(|generation| {
            generations
                .iter()
                .any(|value| value.as_i64() == Some(i64::from(*generation)))
        })
        .map(|generation| json!({"traceId":trace,"spanId":span_id(trace,attempt_name,generation)}))
        .collect::<Vec<_>>();
    if links.is_empty() || links.len() > replays as usize {
        return;
    }
    let mut span = Span {
        trace,
        id: &span_id(trace, &format!("{parent}.recovery"), 0),
        parent: Some(parent),
        name: "pika.model.recovery",
        start,
        end,
        outcome: "replayed",
    }
    .encode(tags);
    span["links"] = json!(links);
    spans.push(span);
}

fn record_device(
    spans: &mut Vec<Value>,
    trace: &str,
    parent: &str,
    tags: &[(&str, &str)],
    output: &Value,
) {
    for (phase, name) in [
        ("verify", "pika.input.verify"),
        ("prepare", "pika.sandbox.prepare"),
        ("transfer", "pika.input.transfer"),
    ] {
        let Some((start, end)) = timing(&output["deviceTimings"][phase]) else {
            continue;
        };
        spans.push(
            Span {
                trace,
                id: &span_id(trace, &format!("{parent}.{phase}"), 0),
                parent: Some(parent),
                name,
                start,
                end,
                outcome: if phase == "verify" && output["reason"] == "invalid_input_artifact" {
                    "failed"
                } else {
                    "succeeded"
                },
            }
            .encode(tags),
        );
    }
}

fn timing(span: &Value) -> Option<(f64, f64)> {
    let start = span["startedAtMs"].as_f64()?;
    let duration = span["durationMs"].as_f64()?;
    let end = start + duration;
    (start > 0.0 && duration >= 0.0 && end < 10_000_000_000_000.0).then_some((start, end))
}

fn record_pi(
    spans: &mut Vec<Value>,
    trace: &str,
    parent: &str,
    tags: &[(&str, &str)],
    output: &Value,
) {
    let span = &output["span"];
    let (Some(id), Some((start, end))) = (span["spanId"].as_str(), timing(span)) else {
        return;
    };
    let mut agent_tags = tags.to_vec();
    if let Some(session) = output["sessionId"].as_str().filter(|id| {
        id.len() == 36
            && id.bytes().enumerate().all(|(index, byte)| match index {
                8 | 13 | 18 | 23 => byte == b'-',
                _ => byte.is_ascii_hexdigit(),
            })
    }) {
        agent_tags.push(("pika.session.id", session));
    }
    spans.push(
        Span {
            trace,
            id,
            parent: Some(parent),
            name: "pika.agent",
            start,
            end,
            outcome: "succeeded",
        }
        .encode(&agent_tags),
    );
    for tool in output["toolEvents"].as_array().into_iter().flatten() {
        let span = &tool["span"];
        if span["traceId"] != trace || span["parentSpanId"] != id {
            continue;
        }
        let Some(tool_id) = span["spanId"].as_str().filter(|value| valid_span(value)) else {
            continue;
        };
        let Some((start, end)) = timing(span) else {
            continue;
        };
        let Some(
            name @ ("read" | "read_patch" | "read_source" | "review_patch" | "submit_review"
            | "delegate" | "swarm" | "wait" | "finalize"),
        ) = tool["name"].as_str()
        else {
            continue;
        };
        let mut tool_tags = tags.to_vec();
        tool_tags.push(("pika.tool.name", name));
        spans.push(
            Span {
                trace,
                id: tool_id,
                parent: Some(id),
                name: match name {
                    "delegate" => "pika.delegate",
                    "swarm" => "pika.swarm",
                    _ => "pika.tool",
                },
                start,
                end,
                outcome: if tool["ok"] == true {
                    "succeeded"
                } else {
                    "failed"
                },
            }
            .encode(&tool_tags),
        );
    }
}
