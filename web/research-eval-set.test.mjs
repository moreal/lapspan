import assert from "node:assert/strict";
import test from "node:test";
import { evaluationSetCommand } from "./src/research/eval-set-model.ts";

const makeForm = (name, rows) => {
  const form = new FormData();
  form.set("name", name);
  for (const [key, fields] of Object.entries(rows)) {
    for (const [field, value] of Object.entries(fields)) form.set(`${key}-${field}`, value);
  }
  return form;
};

test("evaluation set authoring preserves exact case input and expected output and omits empty evidence references", () => {
  const form = makeForm(" Holdout cases ", {
    1: { id: " case-one ", input: " Line 1\nLine 2\n", expected: "  output\n", sourceRun: " run-1 ", snapshot: " " },
    3: { id: "case-three", input: "different input", expected: "different output", snapshot: " snapshot-3 " },
  });
  assert.deepEqual(evaluationSetCommand(form, ["1", "3"]), {
    kind: "evalSet", name: "Holdout cases", cases: [
      { id: "case-one", input: " Line 1\nLine 2\n", expected: "  output\n", sourceRun: "run-1" },
      { id: "case-three", input: "different input", expected: "different output", snapshot: " snapshot-3 " },
    ],
  });
});

test("evaluation set authoring reports the offending case before sending blank or duplicate case data", () => {
  const form = makeForm("Cases", {
    1: { id: "case-one", input: "input", expected: "output" },
    2: { id: "case-one", input: "input", expected: "output" },
    3: { id: "case-three", input: "input", expected: " \n" },
  });
  assert.throws(() => evaluationSetCommand(form, ["1", "2"]), /Case 2.*unique ID/);
  assert.throws(() => evaluationSetCommand(form, ["1", "3"]), /Case 2.*expected output/);
});
