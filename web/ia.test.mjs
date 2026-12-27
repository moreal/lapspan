import assert from "node:assert/strict";
import test from "node:test";
import { analyze, analyzeScenarios, compare } from "./ia/paths.mjs";
import workspace from "./ia/workspace.json" with { type: "json" };

const baseline = analyzeScenarios(workspace);

function route(start, target, visit = "first", viewport = "desktop") {
  const result = baseline.find(row => row.start === start && row.target === target &&
    row.visit === visit && row.viewport === viewport);
  assert.ok(result?.path, `${start} → ${target} is unreachable`);
  return result.path;
}

test("only open local access and a valid session bypass the sign-in screen", () => {
  for (const viewport of ["desktop", "mobile"]) {
    const entry = start => route(start, "requested_route", "first", viewport).map(edge => edge.kind);
    assert.deepEqual(entry("local_open"), ["auto"]);
    assert.deepEqual(entry("local_session"), ["auto"]);
    assert.deepEqual(entry("local_locked"), ["open", "hop"]);
    assert.deepEqual(entry("operator_login"), ["input", "hop"]);
    assert.deepEqual(route("oidc_login", "authentik", "first", viewport).map(edge => edge.kind), ["hop"]);
  }
});

test("passkey enrollment stays in context, including on a deep link", () => {
  for (const start of ["workspace", "issue_overview", "research_experiment"]) {
    for (const viewport of ["desktop", "mobile"]) {
      const path = route(start, "passkey_registered", "first", viewport);
      const expected = ["passkey_setup", "passkey_create", "passkey_registered"];
      if (viewport === "mobile") expected.unshift(start === "workspace" ? "workspace_menu" : "project_menu");
      assert.deepEqual(path.map(edge => edge.to), expected);
      assert.ok(path.every(edge => edge.kind !== "hop"));
    }
  }
});

test("cancel and recovery paths cannot bypass the local lock", () => {
  assert.equal(route("passkey_setup", "requested_route")[0].action, "Cancel");
  assert.equal(route("passkey_create", "passkey_setup").length, 1);
  assert.equal(route("passkey_verify", "local_locked").length, 1);
  assert.equal(route("local_locked", "passkey_recovery")[0].kind, "expand");
  const forbidden = analyze({ ...workspace, starts: ["local_locked", "passkey_recovery", "operator_login", "oidc_login"],
    targets: ["passkey_setup", "passkey_registered"] });
  assert.ok(forbidden.every(row => row.path === null));
  const recovery = analyze({ ...workspace, starts: ["passkey_recovery"], targets: ["requested_route"] });
  assert.ok(recovery.every(row => row.path === null));
});

test("signing out of a protected local workspace returns to the passkey screen", () => {
  assert.deepEqual(route("passkey_workspace", "local_locked").map(edge => edge.kind), ["hop"]);
  assert.deepEqual(route("passkey_workspace", "local_locked", "first", "mobile")
    .map(edge => edge.kind), ["expand", "hop"]);
});

test("an automatic entry cannot be used as an in-app navigation shortcut", () => {
  const candidate = structuredClone(workspace);
  candidate.edges.push({ ...candidate.edges[0], from: ["workspace"], to: "local_open", kind: "hop" });
  assert.throws(() => analyzeScenarios(candidate), /Automatic entry/);
});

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
  const changes = compare(baseline, analyzeScenarios(candidate));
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
  assert.deepEqual(compare(baseline, analyzeScenarios(candidate)), []);
});

test("the shared sidebar keeps Agent tasks available from issue pages", () => {
  assert.equal(route("issue_overview", "work_inbox").length, 1);
  assert.equal(route("issue_overview", "work_inbox", "first", "mobile").length, 2);
});

test("runtime setup keeps the selected project in scope without a detour through inventory", () => {
  for (const viewport of ["desktop", "mobile"]) {
    assert.deepEqual(route("runtime_projects", "project_devices", "first", viewport).map(edge => edge.kind), ["hop"]);
    for (const target of ["executor_setup", "device_registration", "review_worker_setup"]) {
      assert.deepEqual(route("runtime_projects", target, "first", viewport).map(edge => [edge.to, edge.kind]),
        [["runtime_actions", "open"], [target, "hop"]]);
    }
  }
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

test("agent tasks expose attempt timing and project costs without leaving the project", () => {
  for (const viewport of ["desktop", "mobile"]) {
    assert.deepEqual(route("project_issues", "session_timing", "first", viewport).map(edge => edge.to),
      ["agent_runs", "run_trajectory", "session_timing"]);
    assert.deepEqual(route("project_issues", "project_costs", "first", viewport).map(edge => edge.to),
      ["agent_runs", "project_costs"]);
  }
});

test("Agent tasks exposes recorded event evidence through a run selection and session disclosure", () => {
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

test("first visits open a named Research session from the project issue collection", () => {
  for (const viewport of ["desktop", "mobile"]) {
    assert.deepEqual(route("project_issues", "research_session", "first", viewport)
      .map(({ to, kind }) => [to, kind]), [["research_index", "hop"], ["research_session", "hop"]]);
  }
});

test("every project section opens the others in one action", () => {
  const sections = ["project_issues", "agent_runs", "research_index", "project_devices"];
  for (const { start, target, viewport, path } of analyze({ ...workspace, starts: sections, targets: sections })) {
    if (start !== target) assert.equal(path?.length, 1, `${viewport} ${start} ${target}`);
  }
});

test("experiment details link back to the session that registered them", () => {
  for (const viewport of ["desktop", "mobile"]) {
    for (const visit of ["first", "retained", "recent"]) {
      assert.deepEqual(route("research_experiment", "research_session", visit, viewport)
        .map(({ to, kind }) => [to, kind]), [["research_session", "hop"]]);
    }
  }
});
