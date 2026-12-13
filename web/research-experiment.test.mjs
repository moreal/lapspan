import assert from "node:assert/strict";
import test from "node:test";
import { alignEvents, armDifferences, experimentResults } from "./src/research/experiment-model.ts";

const baseline = {
  id: "baseline", model: "model-a", skill: "skill-v2", revision: "tree-v3", instructions: "Solve the case.",
  network: "none", memoryMiB: 4096, timeoutMs: 60_000,
};
const candidate = { ...baseline, id: "candidate", model: "model-b" };

function trial(caseId, arm, repetition, passed, actual = arm, costNanoUsd = 40) {
  return {
    id: `${caseId}-${arm.id}-${repetition}`, caseId, armId: arm.id, repetition, passed,
    status: passed ? "passed" : "failed",
    observation: { actual, output: "Example", durationMs: 900, costNanoUsd, events: [], complete: true },
  };
}

test("checked configuration includes memory, networking, other inputs, and absent observations", () => {
  assert.deepEqual(armDifferences(baseline, {
    ...baseline, model: "model-b", network: "allowlisted", memoryMiB: 2048, instructions: "Other instructions.",
  }), ["model", "network", "memoryMiB", "instructions"]);
  assert.deepEqual(armDifferences(baseline, baseline), []);
  assert.deepEqual(armDifferences(baseline), ["id", "model", "skill", "revision", "network", "memoryMiB", "timeoutMs", "instructions"]);
});

test("paired effects weight cases equally and hold the overall estimate when any planned cell is invalid", () => {
  const arms = [baseline, candidate];
  const trials = [
    trial("one", baseline, 1, false), trial("one", candidate, 1, true),
    trial("one", baseline, 2, true), trial("one", candidate, 2, true),
    trial("two", baseline, 1, true), trial("two", candidate, 1, false),
    trial("two", baseline, 2, true), trial("two", candidate, 2, true),
  ];
  const result = experimentResults(arms, 2, ["one", "two"], trials);
  assert.deepEqual(result.effects, { kind: "paired", armIds: [baseline.id, candidate.id], difference: 0 });
  assert.deepEqual(result.cases.map(({ rates }) => rates), [[0.5, 1], [1, 0.5]]);
  assert.deepEqual(result.armUsage, [
    { id: baseline.id, cost: 160n, reports: 4, medianMs: 900 },
    { id: candidate.id, cost: 160n, reports: 4, medianMs: 900 },
  ]);

  trials[7].observation.actual = { ...candidate, memoryMiB: 2048 };
  const held = experimentResults(arms, 2, ["one", "two"], trials);
  assert.deepEqual(held.effects, { kind: "paired", armIds: [baseline.id, candidate.id], difference: undefined });
  assert.deepEqual(held.cases.map(({ rates }) => rates), [[0.5, 1], [1, undefined]]);
  assert.equal(held.drifted, 1);
  assert.deepEqual(held.firstDrift, { caseId: "two", repetition: 2 });
  assert.equal(held.recordedCost, 320n);

  const duplicate = experimentResults(arms, 2, ["one", "two"], [...trials.slice(0, 7), trials[6]]);
  assert.equal(duplicate.effects.difference, undefined);
  assert.equal(duplicate.unverified, 2);
  assert.equal(duplicate.costReports, 7);

  const heldScore = { ...trials[1], status: "held" };
  assert.equal(experimentResults(arms, 2, ["one"], [trials[0], heldScore, trials[2], trials[3]]).unverified, 1);
});

test("crossed effects report each model contrast and their interaction only for fixed controls", () => {
  const documentDigest = "d".repeat(64);
  const allowed = { ...baseline, network: "allowlisted", documentDigest, id: "allowed" };
  const allowedCandidate = { ...candidate, network: "allowlisted", documentDigest, id: "allowed-candidate" };
  const arms = [baseline, allowed, candidate, allowedCandidate];
  const trials = [trial("one", baseline, 1, false), trial("one", allowed, 1, true),
    trial("one", candidate, 1, true), trial("one", allowedCandidate, 1, false)];
  trials[1].observation.documentDigest = documentDigest;
  trials[3].observation.documentDigest = documentDigest;
  assert.deepEqual(experimentResults(arms, 1, ["one"], trials).effects, {
    kind: "crossed", models: [baseline.model, candidate.model], blocked: 1, allowed: -1, difference: -2,
  });
  const differentDocument = { ...allowedCandidate, documentDigest: "e".repeat(64) };
  assert.equal(experimentResults([baseline, allowed, candidate, differentDocument], 1, ["one"], trials).effects.kind, "none");
  const mixed = { ...allowedCandidate, revision: "tree-v4" };
  assert.equal(experimentResults([baseline, allowed, candidate, mixed], 1, ["one"], trials).effects.kind, "none");
});

test("pinned repositories and documents need matching execution evidence before comparison", () => {
  const repositoryDigest = "a".repeat(64);
  const documentDigest = "d".repeat(64);
  const revision = "b".repeat(40);
  const reference = { ...baseline, repositoryDigest, revision };
  const brokered = { ...candidate, repositoryDigest, revision, documentDigest, network: "allowlisted" };
  const left = trial("one", reference, 1, true);
  const right = trial("one", brokered, 1, true);
  const check = { exitCode: 0, output: "OK" };
  const repo = { digest: repositoryDigest, revision, build: check, test: check };
  left.observation.repository = repo;
  const compare = () => experimentResults([reference, brokered], 1, ["one"], [left, right]);

  assert.equal(compare().effects.difference, undefined);
  assert.equal(compare().unverified, 1);
  right.observation.repository = { ...repo, revision: "c".repeat(40) };
  right.observation.documentDigest = documentDigest;
  assert.equal(compare().effects.difference, undefined);
  assert.equal(compare().drifted, 1);
  right.observation.repository = repo;
  right.observation.documentDigest = undefined;
  assert.equal(compare().unverified, 1);
  right.observation.documentDigest = "e".repeat(64);
  assert.equal(compare().effects.difference, undefined);
  assert.equal(compare().drifted, 1);

  right.observation.documentDigest = documentDigest;
  right.observation.repository = { ...repo, test: undefined };
  assert.equal(compare().unverified, 1);
  right.observation.repository = { ...repo, test: { exitCode: 1, output: "1 failed" } };
  assert.equal(compare().effects.difference, undefined);
  right.status = "failed";
  right.passed = false;
  assert.equal(compare().effects.difference, -1);
  right.observation.repository = repo;
  right.status = "passed";
  right.passed = true;
  assert.equal(compare().effects.difference, 0);
  right.observation.sandbox = { network: "none" };
  assert.equal(compare().effects.difference, undefined);
  assert.equal(compare().drifted, 1);
});

test("trace alignment preserves order, branch parent and repeated operations", () => {
  const event = (name, marker, parent, kind = "tool") => ({ name, input: marker, parent, kind });
  const left = [event("read", "first", "root"), event("update", "removed", "root"),
    event("read", "branch A", "A"), event("read", "second", "root"), event("check", "last", "root", "decision")];
  const right = [event("read", "first", "root"), event("run", "added", "root"),
    event("read", "branch B", "B"), event("read", "second", "root"), event("check", "last", "root")];

  assert.deepEqual(alignEvents(left, right).map(({ baseline, candidate }) => [baseline?.input, candidate?.input]), [
    ["first", "first"], ["removed", undefined], ["branch A", undefined], [undefined, "added"],
    [undefined, "branch B"], ["second", "second"], ["last", undefined], [undefined, "last"],
  ]);
});

test("trace alignment never pairs the same two events across inverted order", () => {
  const left = [{ name: "delegate" }, { name: "check", parent: "delegate" }];
  const right = [...left].reverse();
  assert.deepEqual(alignEvents(left, right).map(({ baseline, candidate }) => [baseline?.name, candidate?.name]), [
    ["delegate", undefined], ["check", "check"], [undefined, "delegate"],
  ]);
});
