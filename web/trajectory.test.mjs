import assert from "node:assert/strict";
import test from "node:test";
import { buildTrajectory, positionSpan } from "./src/insights/trajectory-model.ts";

function attempt(sessionId, startedAtMs, finishedAtMs) {
  return { sessionId, role: "implementation", state: "succeeded", startedAtMs, finishedAtMs };
}

function live(sessionId, startedAtMs) {
  return { sessionId, role: "correctness", state: "running", startedAtMs, finishedAtMs: null, slotId: "correctness-1", retryOf: null };
}

test("completed and active sessions start in time order and share a scale across overlapping work", () => {
  const { attempts, range } = buildTrajectory({
    implementationSpans: [attempt("later", 2_000, 2_500), attempt("early", 1_000, 2_500)],
    activeSessions: [live("review", 2_000)],
  }, 3_000);

  assert.deepEqual([...attempts.keys()], ["early", "review", "later"]);
  assert.deepEqual(range, { startedAtMs: 1_000, finishedAtMs: 3_000 });
  assert.deepEqual(positionSpan(range, attempts.get("early")), { start: 0, width: 0.75 });
  assert.deepEqual(positionSpan(range, attempts.get("later")), { start: 0.5, width: 0.25 });
  assert.deepEqual(positionSpan(range, attempts.get("review")), { start: 0.5, width: 0.5 });
});

test("a completed record supersedes its active record and includes ordered preparation and tool spans", () => {
  const { attempts, range } = buildTrajectory({
    implementationSpans: [{
      ...attempt("review", 1_000, 2_000),
      role: "correctness",
      preparationSpans: [{ name: "checkout", state: "succeeded", startedAtMs: 1_000, finishedAtMs: 1_100 }],
      toolSpans: [
        { name: "edit", state: "succeeded", startedAtMs: 1_800, finishedAtMs: 2_000 },
        { name: "command", state: "failed", startedAtMs: 1_500, finishedAtMs: 1_600 },
      ],
    }],
    activeSessions: [live("review", 1_000)],
  }, 5_000);

  assert.equal(attempts.size, 1);
  const result = attempts.get("review");
  assert.equal(result.state, "succeeded");
  assert.equal(range.finishedAtMs, 2_000);
  assert.deepEqual(result.steps.map(({ name, kind, state }) => [name, kind, state]), [
    ["checkout", "preparation", "succeeded"], ["command", "tool", "failed"], ["edit", "tool", "succeeded"],
  ]);
  assert.deepEqual(positionSpan(range, result.steps[1]), { start: 0.5, width: 0.1 });
});

test("an empty trace has no range and a clock behind a running session never produces a negative duration", () => {
  assert.equal(buildTrajectory({ implementationSpans: null }, 1_000), undefined);
  const { range, attempts } = buildTrajectory({ activeSessions: [live("future", 2_000)] }, 1_000);
  assert.deepEqual(range, { startedAtMs: 2_000, finishedAtMs: 2_000 });
  assert.deepEqual(positionSpan(range, attempts.get("future")), { start: 0, width: 0 });
  assert.equal(buildTrajectory({ activeSessions: [live("future", 2_000)] }, 5_000).range.finishedAtMs, 5_000);
});

test("the timeline joins a single generation by request ID and keeps preparation and unmatched tool spans", () => {
  const observedTool = { name: "edit", state: "failed", startedAtMs: 1_500, finishedAtMs: 1_600 };
  const detail = { implementationSpans: [{
    ...attempt("impl", 1_000, 2_000),
    preparationSpans: [{ name: "checkout", state: "succeeded", startedAtMs: 1_000, finishedAtMs: 1_050 }],
    toolSpans: [observedTool, { name: "read", state: "succeeded", startedAtMs: 1_600, finishedAtMs: 1_650 }],
    trajectoryEvents: [
      { kind: "tool", ...observedTool, nextAction: "Retry after refreshing the file." },
      { kind: "generation", model: "example-model", requestId: "req-1", state: "succeeded", startedAtMs: 1_100, finishedAtMs: 1_200 },
      { kind: "generation", model: "example-model", state: "succeeded", startedAtMs: 1_300, finishedAtMs: 1_400 },
    ],
    trajectoryTruncated: true,
  }] };
  const call = { requestId: "req-1", model: "example-model", provider: "example", costNanoUsd: "0" };
  const refreshed = buildTrajectory(detail, 3_000, [call]).attempts.get("impl");
  assert.deepEqual(refreshed.steps.map(({ kind, name }) => [kind, name]), [
    ["preparation", "checkout"], ["generation", undefined], ["generation", undefined], ["tool", "edit"], ["tool", "read"],
  ]);
  assert.equal(refreshed.steps[1].modelCall, call);
  assert.equal(refreshed.steps[2].modelCall, undefined);
  assert.equal(refreshed.steps[3].nextAction, "Retry after refreshing the file.");
  assert.equal(refreshed.truncated, true);
  assert.deepEqual(refreshed.steps.map(({ key }) => key), buildTrajectory(detail, 2_000).attempts.get("impl").steps.map(({ key }) => key));
});

test("retry metadata fills a recovery point only when the session has no recorded recovery", () => {
  const point = { kind: "recovery", state: "succeeded", startedAtMs: 1_500, finishedAtMs: 1_500, reason: "Resumed after a worker restart." };
  const detail = { implementationSpans: [
    { ...attempt("second", 1_100, 1_400), slotId: "impl", retryOf: "first" },
    { ...attempt("third", 1_400, 2_000), slotId: "impl", retryOf: "second", trajectoryEvents: [point] },
  ] };
  const { attempts } = buildTrajectory(detail, 3_000);
  assert.equal(attempts.get("second").slotId, "impl");
  assert.deepEqual(attempts.get("second").steps.map(({ kind, retryOf, startedAtMs, finishedAtMs }) =>
    [kind, retryOf, startedAtMs, finishedAtMs]), [["recovery", "first", 1_100, 1_100]]);
  assert.equal(attempts.get("third").retryOf, "second");
  assert.equal(attempts.get("third").steps.length, 1);
  assert.equal(attempts.get("third").steps[0].reason, point.reason);
});

test("active sessions show only timed calls owned by that session and never join a foreign charge", () => {
  const call = { requestId: "one", model: "example-model", provider: "local", sessionId: "live",
    startedAtMs: 1200, finishedAtMs: 1300.75, state: "failed", costNanoUsd: "40" };
  const calls = [call, { ...call, requestId: "pending", state: undefined }, { ...call, requestId: "other", sessionId: "foreign" }];
  const active = buildTrajectory({ activeSessions: [live("live", 1000)] }, 1150, calls).attempts.get("live");
  assert.equal(active.finishedAtMs, 1300);
  assert.deepEqual(active.steps.map(step => [step.kind, step.state, step.modelCall]), [["generation", "failed", call]]);
  const completed = { ...attempt("other-session", 1000, 2000), trajectoryEvents: active.steps };
  assert.equal(buildTrajectory({ implementationSpans: [completed] }, 3000, calls).attempts.get("other-session").steps[0].modelCall, undefined);
});
