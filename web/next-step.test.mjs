import assert from "node:assert/strict";
import test from "node:test";
import { attentionAction, attentionDetailLink, stepLabel, taskStatus } from "./src/next-step.ts";

const nextSteps = ["answer", "raise_budget", "fix_runtime", "decide_after_failure", "submit_plan", "revise_plan", "check_cleanup"];
const base = { id: "item", project: "lapspan", projectName: "Lapspan", title: "Title", phase: "queued", atMs: 1 };
const task = { kind: "implementation", state: "failed", phase: "failed", cancelRequested: false };

test("each step has its own label", () => {
  const labels = nextSteps.map((step) => stepLabel(step, "failed"));
  assert.equal(new Set(labels).size, nextSteps.length);
  assert.notEqual(stepLabel("decide_after_failure", "partial"), stepLabel("decide_after_failure", "failed"));
});

test("a settled failure and one waiting for a decision read differently", () => {
  assert.deepEqual(taskStatus(task), { phase: "failed", label: "Failed" });
  assert.deepEqual(taskStatus({ ...task, nextStep: "decide_after_failure" }), { phase: "failed", label: "Failed, needs a decision" });
});

test("runtime steps open the setup page for the kind of runtime that is missing", () => {
  const issue = { issueId: "issue", issueTitle: "Issue" };
  const implementation = { ...base, ...issue, kind: "implementation", step: "fix_runtime" };
  const review = { ...base, ...issue, kind: "review", step: "fix_runtime" };
  assert.equal(attentionAction(implementation).href, "/workspace/lapspan/-/devices/executor");
  assert.equal(attentionAction(review).href, "/workspace/lapspan/-/devices");
});

test("research items open the session or experiment they name", () => {
  assert.equal(attentionDetailLink({ ...base, kind: "research_session", step: "submit_plan" }), "/workspace/lapspan/-/research/sessions/item");
  assert.equal(attentionDetailLink({ ...base, kind: "experiment", step: "revise_plan" }), "/workspace/lapspan/-/experiments/item");
});
