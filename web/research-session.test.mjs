import assert from "node:assert/strict";
import test from "node:test";
import { planSummary, priorPlanRevisions, researchUpdates } from "./src/research/session-model.ts";

const plan = {
  question: "Does the candidate reduce missed errors?",
  subject: "reviewer",
  evalSetId: "holdout",
  arms: [{ id: "baseline" }, { id: "candidate" }],
  repetitions: 3,
  criteria: "Higher paired pass rate and zero new regressions",
  capNanoUsd: 20_000_000_000,
};
const session = { id: "session", revision: 2, digest: "current-digest", title: "Review quality", status: "draft", plan };
const previous = { id: "previous", sessionId: "session", revision: 1, status: "completed" };
const state = {
  sessions: [session],
  experiments: [previous],
  evalSets: [{ id: "holdout", cases: [{ id: "one" }, { id: "two" }] }],
  capNanoUsd: 10_000_000_000,
  nextSteps: {},
};

test("a frozen record links only to the plan revision it registered", () => {
  const summary = planSummary(session, state);
  assert.equal(summary.experiment, undefined);
  assert.equal(summary.trialCount, 12);
  assert.equal(summary.overLimit, true);
  const current = { ...previous, id: "current", revision: 2, planDigest: "current-digest" };
  const mismatched = { ...current, planDigest: "different-digest" };
  assert.equal(planSummary(session, { ...state, experiments: [mismatched] }).experiment, undefined);
  assert.equal(planSummary(session, { ...state, experiments: [previous, current] }).experiment, current);
});

test("missing evaluation sets leave the planned trial count unknown", () => {
  assert.equal(planSummary(session, { ...state, evalSets: [] }).trialCount, undefined);
});

test("research updates retain distinct session and experiment destinations", () => {
  const held = { ...session, status: "held", reason: "No independent reviewer is available." };
  assert.deepEqual(researchUpdates({ ...state, sessions: [held] }).map(({ kind, id, detail }) => ({ kind, id, detail })), [
    { kind: "session", id: "session", detail: "No independent reviewer is available." },
    { kind: "experiment", id: "previous", detail: undefined },
  ]);
});

test("a historical Loop activation does not claim to be the active version", () => {
  const applied = { ...previous, appliedVersion: "historical" };
  assert.equal(researchUpdates({ ...state, experiments: [applied], activeLoopVersion: "current" })[1].status, "Previously activated");
  assert.equal(researchUpdates({ ...state, experiments: [applied], activeLoopVersion: "historical" })[1].status, "Current Loop version");
});

test("the history returns only earlier saved drafts from the selected session", () => {
  const current = { ...session, revision: 3 };
  const first = { sessionId: session.id, revision: 1, digest: "first", plan };
  const second = { sessionId: session.id, revision: 2, digest: "second", plan: { ...plan, repetitions: 5 } };
  const revisions = [first, { ...first, sessionId: "other" }, { ...second, revision: 3 }, second];
  assert.deepEqual(priorPlanRevisions(current, { revisions }), [second, first]);
  assert.deepEqual(priorPlanRevisions(current, {}), []);
  assert.equal(second.plan.repetitions, 5);
});
