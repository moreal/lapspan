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
