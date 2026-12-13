import assert from "node:assert/strict";
import test from "node:test";
import { analyze, compare } from "./ia/paths.mjs";
import workspace from "./ia/workspace.json" with { type: "json" };

const baseline = analyze(workspace);

function route(start, target, visit = "first", viewport = "desktop") {
  const result = baseline.find(row => row.start === start && row.target === target &&
    row.visit === visit && row.viewport === viewport);
  assert.ok(result?.path, `${start} → ${target} is unreachable`);
  return result.path;
}

test("a first visit can reach the patch without recent work or a remembered selection", () => {
  const path = route("issue_overview", "result_diff");
  assert.deepEqual(path.map(edge => edge.kind), ["hop", "hop", "expand"]);
  assert.equal(path.at(-2).to, "implementation_task");
  assert.equal(path.some(edge => ["retained", "recent"].includes(edge.when)), false);
});

test("resuming and opening recent work independently save a navigation step", () => {
  for (const visit of ["retained", "recent"]) {
    const path = route("issue_overview", "result_diff", visit);
    assert.deepEqual(path.map(edge => edge.kind), ["hop", "expand"]);
    assert.equal(path[0].when, visit);
  }
});

test("the compact navigation menu adds a disclosure before opening the inbox", () => {
  assert.deepEqual(route("workspace", "work_inbox").map(edge => edge.kind), ["hop"]);
  assert.deepEqual(route("workspace", "work_inbox", "first", "mobile").map(edge => edge.kind), ["expand", "hop"]);
});

test("a missing destination cannot improve a comparison by dropping out of the results", () => {
  const candidate = structuredClone(workspace);
  candidate.targets = candidate.targets.filter(id => id !== "result_diff");
  candidate.edges = candidate.edges.filter(edge => edge.to !== "result_diff");
  const changes = compare(baseline, analyze(candidate));
  assert.ok(changes.some(row => row.target === "result_diff" && row.lost));
  assert.deepEqual(compare(baseline, baseline), []);
});

test("invalid references and unknown conditions fail before path search", () => {
  for (const field of ["to", "kind", "when"]) {
    const candidate = structuredClone(workspace);
    candidate.edges[0][field] = "typo";
    assert.throws(() => analyze(candidate), /Invalid edge/);
  }
});

test("mobile pointer navigation opens the menu before using workspace search", () => {
  const rows = analyze({ ...workspace, starts: ["workspace"], targets: ["workspace_search"] });
  for (const { viewport, path } of rows) {
    const expected = viewport === "mobile" ? ["workspace_menu", "workspace_search"] : ["workspace_search"];
    assert.deepEqual(path.map(edge => edge.to), expected);
  }
});

test("all modeled destinations have a conditional route from each designated entry", () => {
  const missing = baseline.filter(row => !row.path);
  assert.deepEqual(missing, []);
});

test("updating source locations alone does not change a user path", () => {
  const candidate = structuredClone(workspace);
  for (const edge of candidate.edges) edge.source = "moved.tsx:10";
  assert.deepEqual(compare(baseline, analyze(candidate)), []);
});

test("the shared sidebar keeps Work inbox available from issue pages", () => {
  assert.equal(route("issue_overview", "work_inbox").length, 1);
  assert.equal(route("issue_overview", "work_inbox", "first", "mobile").length, 2);
});

test("device queue links preserve implementation and review filters", () => {
  const firstStep = target => route("project_devices", target, "first", "mobile")[0].to;
  assert.equal(firstStep("review_detail"), "queued_reviews");
  assert.equal(firstStep("implementation_task"), "queued_implementations");
});

test("search results require a query even when the dialog is already open", () => {
  const rows = analyze({ ...workspace, starts: ["workspace_search"], targets: ["issue_overview"] });
  for (const { path } of rows) assert.deepEqual(path.map(edge => edge.kind), ["input", "hop"]);
});

test("a pending task is not a shortcut to a completed patch", () => {
  const rows = analyze({ ...workspace, starts: ["work_inbox", "work_queued"], targets: ["result_diff"] });
  for (const { path } of rows) {
    assert.ok(path.length >= 3);
    assert.ok(!path.some(edge => edge.to === "pending_implementation"));
  }
});

test("project insights expose run timing and project costs without leaving the project", () => {
  for (const viewport of ["desktop", "mobile"]) {
    assert.deepEqual(route("project_issues", "session_timing", "first", viewport).map(edge => edge.to),
      ["feature_map", "run_trajectory", "session_timing"]);
    assert.deepEqual(route("project_issues", "project_costs", "first", viewport).map(edge => edge.to),
      ["feature_map", "project_costs"]);
  }
});

test("Agent runs exposes recorded event evidence through a run selection and session disclosure", () => {
  for (const viewport of ["desktop", "mobile"]) {
    for (const visit of ["first", "retained", "recent"]) {
      const path = route("agent_runs", "trajectory_event", visit, viewport);
      assert.deepEqual(path.map(edge => [edge.to, edge.kind, edge.when]), [
        ["run_trajectory", "open", "any"],
        ["session_timing", "expand", "any"],
        ["trajectory_event", "open", "any"],
      ]);
    }
  }
});

test("run and session links do not require selecting an event", () => {
  const rows = analyze({ ...workspace, starts: ["run_trajectory"], targets: ["implementation_task", "execution_session"] });
  for (const { target, path } of rows) {
    const steps = target === "implementation_task"
      ? [["implementation_task", "hop"]]
      : [["session_timing", "expand"], ["execution_session", "hop"]];
    assert.deepEqual(path.map(edge => [edge.to, edge.kind]), steps);
  }
});

test("recorded related sessions use the existing execution session destination", () => {
  const rows = analyze({ ...workspace, starts: ["trajectory_event"], targets: ["execution_session"] });
  for (const { path } of rows) {
    assert.ok(path);
    assert.deepEqual(path.map(edge => [edge.to, edge.kind]), [["execution_session", "hop"]]);
    assert.ok(path[0].condition);
  }
});
