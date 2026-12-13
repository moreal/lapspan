import assert from "node:assert/strict";
import test from "node:test";
import { usdToNanoUsd } from "./src/budget.ts";
import { armResourceIssue, changedFactors, planBudget, planTrialCount, sourceSnapshotIssue } from "./src/research/plan-editor-model.ts";

const baseline = {
  id: "baseline", model: "model-v1", skill: "skill-v1", revision: "code-v1", instructions: "Pinned instructions",
  network: "none", memoryMiB: 1024, timeoutMs: 60_000,
};

test("repeat count includes every case and arm, without treating a missing evaluation set as zero trials", () => {
  assert.equal(planTrialCount(12, 4, 3), 144);
  assert.equal(planTrialCount(12, 2, 3), 72);
  assert.equal(planTrialCount(undefined, 4, 3), undefined);
  assert.equal(planTrialCount(12, 4, Number.NaN), undefined);
  assert.equal(planTrialCount(12, 4, 1.5), undefined);
});

test("factor comparisons ignore the arm identifier and reveal environmental and instruction changes", () => {
  assert.deepEqual(changedFactors([baseline, { ...baseline, id: "copy" }]), []);
  assert.deepEqual(changedFactors([baseline, { ...baseline, model: "model-v2", network: "allowlisted" },
    { ...baseline, memoryMiB: 2048, instructions: "Changed instructions" }]),
  ["Model", "Instructions", "Network", "Memory limit"]);
});

test("USD inputs retain nano-dollar precision and reject out-of-range or nonpositive budgets", () => {
  assert.equal(planBudget(usdToNanoUsd("12.345678901")), 12_345_678_901);
  assert.equal(planBudget(usdToNanoUsd("0.000000001")), 1);
  assert.throws(() => planBudget(usdToNanoUsd("0")), /positive/);
  assert.throws(() => planBudget(usdToNanoUsd("9000.000000001")), /9,000/);
});

test("source comparisons require independent frozen text for each differing revision", () => {
  const variant = { ...baseline, id: "comparison", revision: "code-v2" };
  assert.equal(sourceSnapshotIssue([baseline, { ...baseline, id: "match" }]), undefined);
  assert.match(sourceSnapshotIssue([baseline, variant]), /different source revisions/);
  assert.match(sourceSnapshotIssue([{ ...baseline, snapshot: "code" }, { ...variant, snapshot: "code" }]), /distinct source snapshots/);
  assert.equal(sourceSnapshotIssue([{ ...baseline, snapshot: "code" }, { ...variant, snapshot: "code\n" }]), undefined);
  assert.deepEqual(changedFactors([baseline, { ...variant, snapshot: "code\n" }]), ["Code or snapshot revision", "Frozen source snapshot"]);
});

test("different Git commits use distinct managed repository archives", () => {
  const first = { ...baseline, repositoryDigest: "a".repeat(64), revision: "a".repeat(40) };
  const second = { ...first, id: "comparison", revision: "b".repeat(40), repositoryDigest: "b".repeat(64) };
  assert.equal(sourceSnapshotIssue([first, second]), undefined);
  assert.match(sourceSnapshotIssue([first, { ...second, repositoryDigest: first.repositoryDigest }]), /distinct/);
  assert.match(sourceSnapshotIssue([first, { ...second, repositoryDigest: undefined, snapshot: "text" }]), /distinct/);
  assert.deepEqual(changedFactors([first, { ...first, id: "copy" }]), []);
  assert.deepEqual(changedFactors([first, second]), ["Code or snapshot revision", "Managed repository"]);
});

test("managed repositories and allowlisted documents use exact pins", () => {
  const repositoryDigest = "a".repeat(64);
  const documentDigest = "b".repeat(64);
  const repository = { ...baseline, repositoryDigest, revision: "e".repeat(40) };
  const online = { ...repository, network: "allowlisted", documentDigest };
  assert.equal(armResourceIssue(baseline), undefined);
  assert.equal(armResourceIssue(online), undefined);
  assert.match(armResourceIssue({ ...repository, snapshot: "Other source" }), /snapshot/);
  assert.match(armResourceIssue({ ...repository, repositoryDigest: repositoryDigest.toUpperCase() }), /repository digest/);
  assert.match(armResourceIssue({ ...repository, revision: "main" }), /full Git commit/);
  assert.match(armResourceIssue({ ...online, documentDigest: undefined }), /document digest/);
  assert.match(armResourceIssue({ ...online, documentDigest: "https://docs.example.test" }), /document digest/);
  assert.match(armResourceIssue({ ...baseline, documentDigest }), /Allowlisted/);
  assert.deepEqual(changedFactors([repository, online]), ["Network", "Pinned document"]);
});
