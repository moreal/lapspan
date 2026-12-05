import assert from "node:assert/strict";
import test from "node:test";
import { actionClass, actionSizes, actionVariants } from "./src/ui/action-model.ts";
import { badgeToneForPhase, badgeTones } from "./src/ui/badge-model.ts";
import { numericColumn, tableDensities, textColumn } from "./src/ui/table-model.ts";

test("the action system exposes one high, supporting, low, and destructive hierarchy", () => {
  assert.deepEqual(actionVariants, ["primary", "secondary", "tertiary", "danger"]);
  assert.deepEqual(actionSizes, ["medium", "large"]);
});

test("action classes preserve the design-system class and caller escape hatch", () => {
  assert.equal(actionClass(), "ui-action");
  assert.equal(actionClass("workspace-create-issue"), "ui-action workspace-create-issue");
});

test("badge tones encode every operational state without color-only meaning", () => {
  assert.deepEqual(badgeTones, ["neutral", "waiting", "info", "success", "danger"]);
  assert.equal(badgeToneForPhase("queued"), "waiting");
  assert.equal(badgeToneForPhase("delegated"), "info");
  assert.equal(badgeToneForPhase("completed"), "success");
  assert.equal(badgeToneForPhase("failed"), "danger");
  assert.equal(badgeToneForPhase("cancelled"), "neutral");
});

test("table columns own their alignment and density", () => {
  assert.deepEqual(tableDensities, ["middle", "high"]);
  assert.deepEqual(textColumn("Issue"), { label: "Issue", align: "start" });
  assert.deepEqual(numericColumn("Runs"), { label: "Runs", align: "end" });
});
