import argparse
import json
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock


MODEL = "fixture-project-pi"
TOKEN = "fixture-project-pi-token"
EXECUTOR_TOKEN = "fixture-project-executor-token"
PROJECT = "workspace-pi-fixture"
EXECUTOR = "workspace-pi-runner"
REQUEST_ID = "central-" + "8" * 32
MODEL_REQUEST = re.compile(fr"/v1/project-executor/{PROJECT}/model-requests/([a-f0-9]{{32}})/(reservation|settlement)")
OUTCOME = "Change the fixture stylesheet to the selected color."
CONSTRAINT = "Keep the stylesheet filename."
CRITERION = "Use one CSS rule in the selected color."
QUESTION = "Which color should the fixture stylesheet use?"
REASON = "The requested outcome depends on the selected color."
ANSWER = "Use navy for the fixture stylesheet."
BASELINE = "body { color: green; }"
CHANGE = "body { color: navy; }"
ISOLATED = "project-pi-isolation-confirmed"
SANDBOX_PROBE = (
    "set -eu; "
    "test ! -r /var/lib/pika-fixture-host-canary; "
    "test ! -r /var/lib/pika-fixture-checkout/theme.css; "
    "test -z \"${CREDENTIALS_DIRECTORY:-}\"; "
    "if (printf '%s\\n' probe >/dev/tcp/127.0.0.1/18787) 2>/dev/null; then exit 1; fi; "
    "if (printf '%s\\n' probe >.git/pika-fixture-probe) 2>/dev/null; then exit 1; fi; "
    f"printf '%s\\n' {ISOLATED}"
)


def content_text(content):
    if isinstance(content, str):
        return content
    return "".join(part.get("text", "") for part in (content or []))


def response_chunks(model, request_id, reply):
    response = {"id": f"resp_{request_id}", "model": model, "status": "in_progress", "output": []}
    item = {"id": f"item_{request_id}", "status": "in_progress"}
    if isinstance(reply, tuple):
        name, args = reply
        item.update(type="function_call", name=name, call_id=f"call_{request_id}", arguments="")
        delta_type = "response.function_call_arguments.delta"
        delta = json.dumps(args)
        final_item = {**item, "arguments": delta, "status": "completed"}
    else:
        item.update(type="message", role="assistant", content=[])
        delta_type = "response.output_text.delta"
        delta = reply
        final_item = {**item, "status": "completed", "content": [{"type": "output_text", "text": delta, "annotations": []}]}
    pieces = [
        {"type": "response.created", "response": response},
        {"type": "response.output_item.added", "output_index": 0, "item": item},
        {"type": delta_type, "output_index": 0, "content_index": 0, "item_id": item["id"], "delta": delta},
        {"type": "response.output_item.done", "output_index": 0, "item": final_item},
        {"type": "response.completed", "response": {**response, "status": "completed", "output": [final_item],
            "usage": {"input_tokens": 25, "input_tokens_details": {"cached_tokens": 5},
                      "output_tokens": 7, "output_tokens_details": {"reasoning_tokens": 0}, "total_tokens": 32}}},
    ]
    for sequence, piece in enumerate(pieces):
        event = {**piece, "sequence_number": sequence}
        yield f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode()


def next_call(payload):
    assert payload["model"] == MODEL and payload["stream"] is True
    assert payload["store"] is False
    tools = {tool["name"] for tool in payload["tools"]}
    messages = payload["input"]
    user_index = max(index for index, message in enumerate(messages) if message.get("role") == "user")
    context = "\n".join(content_text(message.get("content")) for message in messages[:user_index + 1])
    assert all(instruction in context for instruction in (OUTCOME, CONSTRAINT, CRITERION))
    results = [content_text(message["output"]) for message in messages[user_index + 1:]
               if message.get("type") == "function_call_output"]
    step = len(results)
    assert {"read", "complete_project_turn"} <= tools
    if "You are the project operating agent" in context:
        assert not {"bash", "write", "edit"} & tools
        phase = "operator-resume" if ANSWER in context else "operator-ask"
        if step == 0:
            return phase, ("read", {"path": "theme.css"})
        assert BASELINE in results[0]
        if step == 1:
            if phase == "operator-resume":
                assert QUESTION in context
                decision = dict(action="delegate", summary="The color is selected.", scope=ANSWER,
                                question="", reason="", workflow="")
            else:
                decision = dict(action="ask", summary="The color needs a decision.", scope="",
                                question=QUESTION, reason=REASON, workflow="")
            return phase, ("complete_project_turn", decision)
    elif "Independently review the staged patch" in context:
        assert "bash" in tools and not {"write", "edit"} & tools and ANSWER in context
        phase = "review-tests" if "git diff --cached) for tests" in context else "review-correctness"
        if step == 0:
            return phase, ("bash", {"command": SANDBOX_PROBE + "; git diff --cached -- theme.css"})
        assert ISOLATED in results[0] and f"+{CHANGE}" in results[0]
        if step == 1:
            return phase, ("complete_project_turn", {"approved": True, "reason": "The candidate stylesheet contains the selected navy rule."})
    else:
        assert "Implement the task in this isolated checkout" in context
        assert {"bash", "edit", "write"} <= tools and context.count(ANSWER) >= 2
        phase = "implementation"
        if step == 0:
            return phase, ("read", {"path": "theme.css"})
        assert BASELINE in results[0]
        if step == 1:
            return phase, ("edit", {"path": "theme.css", "edits": [{"oldText": BASELINE, "newText": CHANGE}]})
        if step == 2:
            return phase, ("bash", {"command": SANDBOX_PROBE + "; cat theme.css"})
        assert ISOLATED in results[2] and CHANGE in results[2]
        if step == 3:
            return phase, ("complete_project_turn", {"status": "ready", "summary": "Updated the selected color.", "question": "", "reason": ""})
    assert step == (4 if phase == "implementation" else 2)
    return phase, "Fixture stage complete."


class ProjectPiProvider(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/health":
            self.send_response(204)
            self.end_headers()
        elif self.path == "/fixture/audit":
            with self.server.audit_lock:
                body = json.dumps({"steps": self.server.audit, "billing": self.server.billing}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_error(404)

    def json_body(self):
        size = int(self.headers["Content-Length"])
        assert 0 < size <= 1_048_576
        return json.loads(self.rfile.read(size))

    def do_PUT(self):
        route = MODEL_REQUEST.fullmatch(self.path)
        if not route or self.headers.get("Authorization") != f"Bearer {EXECUTOR_TOKEN}":
            self.send_error(401)
            return
        try:
            request_id, event = route.groups()
            body = self.json_body()
            scope = {key: body[key] for key in ("executorId", "localInstance", "localRequestId", "sessionId")}
            assert scope["executorId"] == EXECUTOR and scope["localRequestId"] == REQUEST_ID
            assert re.fullmatch(r"[a-f0-9]{32}", scope["localInstance"])
            assert scope["sessionId"].startswith(f"task-{REQUEST_ID}-")
            with self.server.audit_lock:
                billing = self.server.billing
                if event == "reservation":
                    assert request_id not in billing
                    assert body["provider"] == "fixture" and body["model"] == MODEL and body["version"] == "v1"
                    assert body["estimate"]["input"] > 0 and body["estimate"]["output"] > 0
                    billing[request_id] = {"scope": scope, "settled": False}
                else:
                    assert billing[request_id]["scope"] == scope
                    assert body["usage"] == {"input": 20, "output": 7, "cacheRead": 5, "cacheWrite": 0}
                    billing[request_id]["settled"] = True
        except (AssertionError, AttributeError, KeyError, TypeError, ValueError):
            self.send_error(400, "Unexpected project Pi metering request")
            return
        self.send_response(204)
        self.end_headers()

    def do_POST(self):
        if self.path != "/v1/responses":
            self.send_error(404)
            return
        if self.headers.get("Authorization") != f"Bearer {TOKEN}":
            self.send_error(401)
            return
        try:
            phase, reply = next_call(self.json_body())
        except (AssertionError, AttributeError, KeyError, TypeError, ValueError):
            self.send_error(400, "Unexpected project Pi fixture request")
            return
        with self.server.audit_lock:
            if len(self.server.billing) <= len(self.server.audit):
                self.send_error(400, "Missing project Pi budget reservation")
                return
            self.server.audit.append({"phase": phase, "step": reply[0] if isinstance(reply, tuple) else "end"})
            request_id = len(self.server.audit)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for chunk in response_chunks(MODEL, request_id, reply):
            self.wfile.write(chunk)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", default=18787, type=int)
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", args.port), ProjectPiProvider) as server:
        server.audit = []
        server.billing = {}
        server.audit_lock = Lock()
        server.serve_forever()
