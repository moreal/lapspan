import assert from "node:assert/strict";
import test from "node:test";
import { features, loadSnapshot } from "./src/insights/data.ts";

function issue(id, parent = null, status = "todo") {
  return { id, parent_issue_id: parent, title: id, description: "", criteria: "", version: 1, status, priority: "normal", openBlockerCount: 0 };
}

function run(id, issueId, createdAtMs, kind = "implementation") {
  return {
    id, issueId, createdAtMs, kind, project: "example", projectName: "Example", issueTitle: issueId,
    outcome: id, state: "succeeded", phase: "completed", needsAnswer: false, cancelRequested: false,
  };
}

const budget = {
  project: "example", run: null,
  budget: { limitNanoUsd: null, estimatedSpentNanoUsd: "1000", reservedNanoUsd: "0", availableNanoUsd: null },
  usage: { estimatedCostNanoUsd: "1000", reportedRequests: 1, unknownRequests: 0, tokens: { input: "100", output: "10", cacheRead: "0", cacheWrite: "0" } },
};

test("feature progress counts each active issue and linked run once across every depth", () => {
  const root = issue("feature", null, "done");
  const child = issue("child", root.id, "canceled");
  const leaf = issue("leaf", child.id, "done");
  const standalone = issue("standalone");
  const older = run("older", root.id, 100);
  const newer = run("newer", leaf.id, 300, "review");
  const separate = run("separate", standalone.id, 200);
  const unmatched = run("unmatched", "archived", 400);

  const result = features([leaf, child, root, leaf, standalone], [older, newer, separate, newer, unmatched]);

  assert.deepEqual(result, [
    { root, issues: [root, child, leaf], tasks: [newer, older], done: 2 },
    { root: standalone, issues: [standalone], tasks: [separate], done: 0 },
  ]);
});

test("missing and cyclic parents preserve all issues without duplicating a feature", () => {
  const orphan = issue("orphan", "archived");
  const cycleTail = issue("tail", "a");
  const cycleA = issue("a", "b");
  const cycleB = issue("b", "a");
  const self = issue("self", "self");

  const result = features([cycleTail, cycleA, cycleB, orphan, self], []);

  assert.deepEqual(result.map(({ root, issues }) => [root.id, issues.map(({ id }) => id).sort()]), [
    ["orphan", ["orphan"]], ["a", ["a", "b", "tail"]], ["self", ["self"]],
  ]);
});

test("loads the complete active issue list and task pages in the selected project", async () => {
  const firstPage = Array.from({ length: 100 }, (_, index) => issue(`issue-${String(index).padStart(3, "0")}`));
  const child = issue("issue-100", "issue-000", "done");
  const older = run("older", firstPage[0].id, 100);
  const newer = run("newer", child.id, 200);
  const client = {
    async issues(project, { filters, after, archived }) {
      assert.equal(project, "example");
      assert.deepEqual(filters, {});
      assert.ok(!archived);
      if (!after) return firstPage;
      assert.equal(after, "issue-099");
      return [child];
    },
    async workspaceTasks({ project, after, limit }, needsAnswer) {
      assert.equal(project, "example");
      assert.equal(limit, 50);
      assert.equal(needsAnswer, false);
      if (!after) return { tasks: [older], nextCursor: "second-page" };
      assert.equal(after, "second-page");
      return { tasks: [newer, older], nextCursor: null };
    },
    async budget(project, selectedRun) {
      assert.equal(project, "example");
      assert.equal(selectedRun, undefined);
      return budget;
    },
  };

  const snapshot = await loadSnapshot(client, "example");

  assert.deepEqual(snapshot, { issues: [...firstPage, child], tasks: [newer, older], budget, warnings: [] });
  assert.deepEqual(features(snapshot.issues, snapshot.tasks)[0].tasks, [newer, older]);
});

test("retains partial results and reports unavailable data", async () => {
  const task = run("recorded", "outside-loaded-issues", 100);
  const snapshot = await loadSnapshot({
    async issues() { throw new Error("Not available"); },
    async workspaceTasks({ after }) {
      if (after) throw new Error("Cursor unavailable");
      return { tasks: [task], nextCursor: task.id };
    },
    async budget() { throw new Error("Unavailable"); },
  }, "example");

  assert.deepEqual(snapshot.issues, []);
  assert.deepEqual(snapshot.tasks, [task]);
  assert.equal(snapshot.budget, undefined);
  assert.ok(snapshot.warnings.some((warning) => /load active issues/.test(warning)));
  assert.ok(snapshot.warnings.some((warning) => /remaining issue-linked runs/.test(warning)));
  assert.ok(snapshot.warnings.some((warning) => /model usage/.test(warning)));
  assert.ok(snapshot.warnings.some((warning) => /1 run.*outside the active issue map/.test(warning)));
});

test("tasks on archived or unavailable issues remain in the run list", async () => {
  const orphan = issue("active-child", "archived");
  const task = run("historical", "archived", 100, "review");
  const snapshot = await loadSnapshot({
    async issues() { return [orphan]; },
    async workspaceTasks() { return { tasks: [task], nextCursor: null }; },
    async budget() { return budget; },
  }, "example");

  assert.deepEqual(snapshot.tasks, [task]);
  assert.deepEqual(features(snapshot.issues, snapshot.tasks), [{ root: orphan, issues: [orphan], tasks: [], done: 0 }]);
  assert.ok(snapshot.warnings.some((warning) => /parents are outside this view/.test(warning)));
  assert.ok(snapshot.warnings.some((warning) => /1 run.*outside the active issue map/.test(warning)));
});

test("repeated cursors stop pagination and preserve deduplicated results", async () => {
  const page = Array.from({ length: 100 }, (_, index) => issue(`issue-${String(index).padStart(3, "0")}`));
  const task = run("recorded", page[0].id, 100);
  let issuePages = 0;
  let taskPages = 0;
  const snapshot = await loadSnapshot({
    async issues() {
      assert.ok(++issuePages <= 2);
      return page;
    },
    async workspaceTasks() {
      assert.ok(++taskPages <= 2);
      return { tasks: [task], nextCursor: task.id };
    },
    async budget() { return budget; },
  }, "example");

  assert.deepEqual(snapshot.issues, page);
  assert.deepEqual(snapshot.tasks, [task]);
  assert.ok(snapshot.warnings.some((warning) => /active issues list may be incomplete/.test(warning)));
  assert.ok(snapshot.warnings.some((warning) => /issue-linked runs list may be incomplete/.test(warning)));
});

test("a failed refresh keeps a previously loaded page and labels it as stale", async () => {
  const previous = { issues: [issue("old")], tasks: [run("r", "old", 1)], budget, warnings: [] };
  const offline = async () => { throw new Error("Offline"); };
  const snapshot = await loadSnapshot({ issues: offline, workspaceTasks: offline, budget: offline }, "example", previous);
  assert.deepEqual(snapshot.issues, previous.issues);
  assert.deepEqual(snapshot.tasks, previous.tasks);
  assert.equal(snapshot.budget, budget);
  assert.match(snapshot.warnings.join(" "), /last known/i);
});

test("leaving insights stops subsequent page requests", async () => {
  const controller = new AbortController();
  let calls = 0;
  await loadSnapshot({
    async issues() { return []; },
    async workspaceTasks() {
      calls++;
      controller.abort();
      return { tasks: [], nextCursor: "next" };
    },
    async budget() { return budget; },
  }, "example", undefined, controller.signal);
  assert.equal(calls, 1);
});
