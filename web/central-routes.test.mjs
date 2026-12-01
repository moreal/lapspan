import assert from "node:assert/strict";
import test from "node:test";
import { devicesLink, issueLink, workspaceRoute } from "./src/central-routes.ts";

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
