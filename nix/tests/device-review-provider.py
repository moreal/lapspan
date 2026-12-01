import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def text(message):
    content = message["content"]
    return content if isinstance(content, str) else "".join(part.get("text", "") for part in content)


briefs = [
    {
        "slot": slot,
        "scope": f"Review settings in the {slot} slot.",
        "evidence": "Quote the changed line in src/settings.rs.",
        "verification": "Read the supplied patch before submitting the finding.",
    }
    for slot in ("behavior", "regression-coverage", "second-look")
]
behavior = {
    "file": "src/settings.rs", "line": 2, "evidence": "// TODO check failed saves",
    "severity": "error", "message": "Handle failed saves before reporting success.",
}
regression = {
    **behavior, "severity": "warning", "message": "Exercise a failed save in a regression test.",
}


def next_call(payload):
    assert payload["model"] == "review-fixture" and payload["stream"] is True
    tools = {tool["function"]["name"] for tool in payload["tools"]}
    messages = payload["messages"]
    user = next(text(message) for message in messages if message["role"] == "user")
    results = [text(message) for message in messages if message["role"] == "tool"]
    step = len(results)
    if "swarm" in tools:
        assert user == "Review settings behavior." and step <= 1
        if step == 0:
            return "swarm", {"workflow": "release-check", "workers": briefs}
    elif "read_patch" in tools:
        [brief] = [brief for brief in briefs if brief["scope"] in user]
        assert all(brief[key] in user for key in ("evidence", "verification"))
        assert step <= 2
        if step == 0:
            return "read_patch", {}
        if step == 1:
            patch = json.loads(results[0])
            assert "+// TODO check failed saves" in patch["diff"] and patch["nextCursor"] is None
            finding = regression if brief["slot"] == "regression-coverage" else behavior
            return "submit_review", {"findings": [finding]}
    else:
        assert "finalize" in tools and step <= 1
        if step == 0:
            synthesis = json.loads(user)
            assert synthesis["failedSlots"] == []
            findings = [finding for report in synthesis["reports"] for finding in report["findings"]]
            assert findings.count(behavior) == 2 and findings.count(regression) == 1 and len(findings) == 3
            return "finalize", {"findings": [behavior, regression]}
    return None


class ReviewProvider(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        if self.headers.get("Authorization") != "Bearer fixture-review-token":
            self.send_error(401)
            return
        try:
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            call = next_call(payload)
        except (AssertionError, KeyError, StopIteration, TypeError, ValueError) as error:
            self.log_error("Unexpected review request: %s", repr(error))
            self.send_error(400)
            return

        if call:
            name, args = call
            delta = {"tool_calls": [{
                "index": 0, "id": f"call_{name}", "type": "function",
                "function": {"name": name, "arguments": json.dumps(args)},
            }]}
        else:
            delta = {"content": "Review stage complete."}
        events = [
            {"choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls" if call else "stop"}]},
            {"choices": [], "usage": {
                "prompt_tokens": 25, "completion_tokens": 7, "total_tokens": 32,
                "prompt_tokens_details": {"cached_tokens": 5},
            }},
        ]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for event in events:
            chunk = {"id": "fixture", "object": "chat.completion.chunk", "created": 1, "model": payload["model"], **event}
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", 18786), ReviewProvider).serve_forever()
