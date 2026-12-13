import assert from "node:assert/strict";
import test from "node:test";
import { devicesLink, implementationLink, insightsLink, issueArchiveLink, issueLink, issueSectionLink, projectActivityLink, taskGroupLink, taskGroupsLink, workspaceRoute } from "./src/central-routes.ts";

test("device inventory leaves every single-segment issue path available", () => {
  for (const issue of ["-", "devices", "list"]) {
    assert.deepEqual(workspaceRoute(issueLink("alpha", issue)), { project: "alpha", issue, devices: false });
  }
  const devices = devicesLink("alpha");
  assert.equal(devices, "/workspace/alpha/-/devices");
  for (const path of [devices, devices + "/"]) {
    assert.deepEqual(workspaceRoute(path), { project: "alpha", issue: "", devices: true });
  }
});

test("task group and child detail routes leave existing project and issue paths available", () => {
  assert.deepEqual(workspaceRoute(issueLink("-", "-")), { project: "-", issue: "-", devices: false });
  assert.deepEqual(workspaceRoute(issueLink("-", "task-groups")), { project: "-", issue: "task-groups", devices: false });
  assert.deepEqual(workspaceRoute(taskGroupsLink), { project: "", issue: "", devices: false, taskGroups: true, taskGroup: undefined });
  assert.deepEqual(workspaceRoute(taskGroupLink("group-123")), { project: "", issue: "", devices: false, taskGroups: true, taskGroup: "group-123" });
  assert.deepEqual(workspaceRoute(implementationLink("alpha", "-", "impl-123")),
    { project: "alpha", issue: "-", devices: false, issueSection: "implementation", implementation: "impl-123" });
});

test("the project archive leaves an issue named archive reachable", () => {
  assert.equal(issueArchiveLink("alpha"), "/workspace/alpha/-/archive");
  assert.deepEqual(workspaceRoute(issueArchiveLink("alpha")), { project: "alpha", issue: "", devices: false, archive: true });
  assert.deepEqual(workspaceRoute(issueLink("alpha", "archive")), { project: "alpha", issue: "archive", devices: false });
});

test("project activity preserves the activity route for an issue named '-'", () => {
  assert.deepEqual(workspaceRoute(projectActivityLink("alpha")), { project: "alpha", issue: "", devices: false, projectActivity: true });
  assert.deepEqual(workspaceRoute(issueSectionLink("alpha", "-", "activity")),
    { project: "alpha", issue: "-", devices: false, issueSection: "activity" });
});

test("project insights have dedicated pages without stealing issue IDs", () => {
  for (const view of ["features", "runs", "costs"]) {
    assert.deepEqual(workspaceRoute(insightsLink("north", view)), {
      project: "north", issue: "", devices: false, insights: view,
    });
    assert.equal(workspaceRoute(issueLink("north", view)).issue, view);
  }
  assert.equal(workspaceRoute(issueLink("north", "insights")).issue, "insights");
  assert.equal(workspaceRoute("/workspace/north/-/insights/runs/extra").insights, undefined);
});
