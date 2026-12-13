import assert from "node:assert/strict";
import test from "node:test";
import { projectTrajectory, projectModelCalls } from "./src/trajectory-events.ts";

test("trajectory projection drops untrusted fields and out-of-session evidence", () => {
  const event = { kind: "tool", startedAtMs: 20, finishedAtMs: 21, state: "succeeded", input: "a".repeat(512) };
  assert.deepEqual(projectTrajectory([
    { ...event, unknown: "secret", output: "x".repeat(513), childSessionId: "../other", reason: "bad\0text", inputTokens: -3 },
    { ...event, startedAtMs: 9 }, { ...event, kind: "invalid" }, { ...event, finishedAtMs: 31 },
  ], { startedAtMs: 10, finishedAtMs: 30 }), [event]);
});

test("usage projection preserves reported zero and fractional timing without assigning an unknown charge", () => {
  const call = { requestId: "a", model: "provider/model", provider: "provider", startedAtMs: 12, finishedAtMs: 13.5, inputTokens: 0 };
  assert.deepEqual(projectModelCalls([{ ...call, costNanoUsd: "-1", payload: "secret" }, null, { ...call, costNanoUsd: "0" }]),
    [call, { ...call, costNanoUsd: "0" }]);
});
