import json
import math
import re
from collections import Counter, defaultdict


def attribute(span, key, kind="stringValue"):
    return next(
        (item["value"].get(kind) for item in span["attributes"] if item["key"] == key),
        None,
    )


def start(span):
    return int(span["startTimeUnixNano"])


def end(span):
    return int(span["endTimeUnixNano"])


def assert_live_trace(
    trace_payloads, trace_id, parent_span_id, task_id, call_count, denied_values, parallel_review=False,
    review_recovery=None,
):
    payload = json.dumps(trace_payloads, ensure_ascii=False)
    for index, value in enumerate(denied_values):
        assert value, f"Empty privacy marker at index {index}"
        assert json.dumps(value, ensure_ascii=False)[1:-1] not in payload, (
            f"OTLP export contains the privacy marker at index {index}"
        )

    spans = defaultdict(list)
    seen_ids = set()
    for batch in trace_payloads:
        for resource in batch["resourceSpans"]:
            for scope in resource["scopeSpans"]:
                for span in scope["spans"]:
                    run_id = attribute(span, "lapspan.run.id")
                    if span["traceId"] != trace_id and run_id != task_id:
                        continue
                    assert span["traceId"] == trace_id and run_id == task_id, span
                    assert scope["scope"]["name"] == "lapspan.central", scope["scope"]
                    assert attribute(span, "lapspan.workflow.kind") == "implementation", (
                        span
                    )
                    assert span["spanId"] not in seen_ids, span
                    assert 0 < start(span) <= end(span), span
                    seen_ids.add(span["spanId"])
                    spans[span["name"]].append(span)

    assert len(spans["lapspan.implementation"]) == 1, list(spans)
    [root] = spans["lapspan.implementation"]
    assert root["parentSpanId"] == parent_span_id, root
    assert attribute(root, "lapspan.outcome") == "succeeded", root
    for name, outcome in (
        ("lapspan.queue.wait", "claimed"),
        ("lapspan.operator.wait", "finished"),
        ("lapspan.implementation.verify", "succeeded"),
        ("lapspan.implementation.apply", "succeeded"),
    ):
        assert len(spans[name]) == 1, (name, spans[name])
        [span] = spans[name]
        assert span["parentSpanId"] == root["spanId"], span
        assert attribute(span, "lapspan.outcome") == outcome, span
    [queue] = spans["lapspan.queue.wait"]
    assert end(queue) - start(queue) >= 250_000_000, queue
    [wait] = spans["lapspan.operator.wait"]
    assert start(wait) < end(wait), wait
    [check] = spans["lapspan.implementation.verify"]
    [apply] = spans["lapspan.implementation.apply"]
    assert end(check) <= start(apply), (check, apply)

    attempts = {span["spanId"]: span for span in spans["lapspan.agent"]}
    roles = Counter(attribute(span, "lapspan.agent.role") for span in attempts.values())
    assert roles == {
        "operator": 2,
        "implementation": 1,
        "correctness": 1,
        "tests": 2 if review_recovery else 1,
    }, roles
    review_attempts = [
        span for span in attempts.values()
        if attribute(span, "lapspan.agent.role") in {"correctness", "tests"}
        and attribute(span, "lapspan.attempt.kind") != "retry"
    ]
    assert (max(map(start, review_attempts)) < min(map(end, review_attempts))) == parallel_review, (
        review_attempts
    )
    sessions = set()
    local_requests = set()
    interrupted_session = review_recovery["interrupted"] if review_recovery else None
    for attempt in attempts.values():
        assert attempt["parentSpanId"] == root["spanId"], attempt
        session = attribute(attempt, "lapspan.session.id")
        outcome = "interrupted" if session == interrupted_session else "succeeded"
        assert attribute(attempt, "lapspan.outcome") == outcome, attempt
        role = attribute(attempt, "lapspan.agent.role")
        match = re.fullmatch(
            rf"task-(central-[0-9a-f]{{32}})-{role}-[0-9a-f]{{32}}", session or ""
        )
        assert match and session not in sessions, attempt
        assert end(attempt) <= start(check), (attempt, check)
        sessions.add(session)
        local_requests.add(match[1])
    assert len(local_requests) == 1, local_requests

    if review_recovery:
        by_session = {attribute(span, "lapspan.session.id"): span for span in attempts.values()}
        approved, interrupted, retried = (by_session[review_recovery[key]] for key in ("approved", "interrupted", "retry"))
        assert attribute(approved, "lapspan.agent.role") == "correctness", approved
        assert attribute(interrupted, "lapspan.agent.role") == attribute(retried, "lapspan.agent.role") == "tests"
        assert attribute(interrupted, "lapspan.attempt.kind") == "initial", interrupted
        assert attribute(retried, "lapspan.attempt.kind") == "retry", retried
        assert interrupted.get("links", []) == [], interrupted
        assert retried["links"] == [{"traceId": trace_id, "spanId": interrupted["spanId"], "flags": 1}], retried
        assert end(approved) <= end(interrupted) <= start(retried), (approved, interrupted, retried)

    children = defaultdict(list)
    for name in (
        "lapspan.tool",
        "lapspan.sandbox.prepare",
        "lapspan.input.transfer",
        "gen_ai.chat",
    ):
        for span in spans[name]:
            parent = attempts.get(span["parentSpanId"])
            assert parent, span
            assert attribute(span, "lapspan.agent.role") == attribute(
                parent, "lapspan.agent.role"
            ), span
            children[parent["spanId"]].append(span)
            if name != "gen_ai.chat":
                assert start(parent) <= start(span) <= end(span) <= end(parent), (
                    parent,
                    span,
                )

    for attempt_id, attempt in attempts.items():
        role = attribute(attempt, "lapspan.agent.role")
        session = attribute(attempt, "lapspan.session.id")
        expected = Counter() if session == interrupted_session else Counter({"lapspan.sandbox.prepare": 1})
        if role in {"correctness", "tests"} and session != interrupted_session:
            expected["lapspan.input.transfer"] = 1
        preparation = [
            span
            for span in children[attempt_id]
            if span["name"] in {"lapspan.sandbox.prepare", "lapspan.input.transfer"}
        ]
        assert Counter(span["name"] for span in preparation) == expected, preparation
        assert all(
            attribute(span, "lapspan.outcome") == "succeeded" for span in preparation
        ), preparation
        assert any(span["name"] == "gen_ai.chat" for span in children[attempt_id]), (
            attempt
        )
        if review_recovery and role in {"correctness", "tests"}:
            assert sum(span["name"] == "gen_ai.chat" for span in children[attempt_id]) == (
                1 if session == interrupted_session else 3
            ), children[attempt_id]

    tools = Counter(
        (
            attribute(span, "lapspan.agent.role"),
            attribute(span, "lapspan.tool.name"),
            attribute(span, "lapspan.outcome"),
        )
        for span in spans["lapspan.tool"]
    )
    assert tools == {
        ("operator", "read", "succeeded"): 4,
        ("implementation", "read", "succeeded"): 1,
        ("implementation", "edit", "succeeded"): 1,
        ("implementation", "webfetch", "succeeded"): 1,
        ("implementation", "webfetch", "failed"): 1,
        ("implementation", "command", "succeeded"): 1,
        ("correctness", "command", "succeeded"): 1,
        ("tests", "command", "succeeded"): 1,
    }, tools
    [command] = [
        span
        for span in spans["lapspan.tool"]
        if attribute(span, "lapspan.agent.role") == "implementation"
        and attribute(span, "lapspan.tool.name") == "command"
    ]
    assert end(command) - start(command) >= 250_000_000, command
    reviewer_commands = [
        span for span in spans["lapspan.tool"]
        if attribute(span, "lapspan.agent.role") in {"correctness", "tests"}
        and attribute(span, "lapspan.tool.name") == "command"
    ]
    assert (max(map(start, reviewer_commands)) < min(map(end, reviewer_commands))) == (parallel_review and not review_recovery), (
        reviewer_commands
    )

    assert len(spans["gen_ai.chat"]) == call_count, len(spans["gen_ai.chat"])
    model_requests = set()
    for model in spans["gen_ai.chat"]:
        parent = attempts[model["parentSpanId"]]
        assert model["kind"] == 3 and attribute(model, "lapspan.outcome") == "succeeded", (
            model
        )
        assert attribute(model, "lapspan.session.id") == attribute(
            parent, "lapspan.session.id"
        ), model
        request = attribute(model, "lapspan.model.request.id")
        assert (
            re.fullmatch(r"[0-9a-f]{32}", request or "")
            and request not in model_requests
        ), model
        model_requests.add(request)
        assert attribute(model, "gen_ai.provider.name") == "fixture", model
        assert attribute(model, "gen_ai.request.model") == "fixture-project-pi", model
        assert attribute(model, "gen_ai.operation.name") == "chat", model
        for key, value in (
            ("input_tokens", "25"),
            ("output_tokens", "7"),
            ("cache_read.input_tokens", "5"),
            ("cache_write.input_tokens", "0"),
        ):
            assert attribute(model, f"gen_ai.usage.{key}", "intValue") == value, model
        first = attribute(model, "lapspan.model.time_to_first_output", "doubleValue")
        rate = attribute(model, "lapspan.model.output_tokens_per_second", "doubleValue")
        duration = (end(model) - start(model)) / 1_000_000_000
        assert first is not None and 0 <= first <= duration + 0.000_001, model
        assert rate is not None and math.isfinite(rate) and rate > 0, model
