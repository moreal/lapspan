import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { allowed, ambiguousLabels, gaps, groupings, partitions, personSteps, placeRelations, proposedLabel, relationSensitivity,
  scoreGrouping, states, stepCosts, structures } from "./ia/derive.mjs";
import { concepts, subjects } from "./ia/domain.mjs";
import { analyze } from "./ia/paths.mjs";

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const quoted = text => [...text.matchAll(/"([a-z_]+)"/g)].map(match => match[1]);
const between = (text, start, end) => {
  const from = text.indexOf(start);
  assert.notEqual(from, -1, `${start} is missing`);
  return text.slice(from, text.indexOf(end, from));
};

test("concepts form one tree and only refer to concepts that exist", () => {
  for (const [id, { parent, uses = [] }] of Object.entries(concepts)) {
    for (const other of uses) assert.ok(concepts[other], `${id} uses ${other}`);
    const seen = new Set([id]);
    for (let current = parent; current !== null; current = concepts[current].parent) {
      assert.ok(concepts[current] && !seen.has(current), `${id} has no path to the workspace`);
      seen.add(current);
    }
  }
  for (const id of Object.keys(subjects)) assert.ok(concepts[id], id);
});

test("modeled phases match Central and its executor protocol", () => {
  const implementation = read("central/src/implementation_tasks.rs");
  const phases = between(implementation, "fn state_for", "_ => None").split("\n")
    .flatMap(line => line.includes("=>") ? quoted(line.split("=>")[0]) : []);
  assert.deepEqual([...subjects.implementation.fields.phase].sort(), phases.sort());
  const reviews = quoted(between(read("central/src/reviews/tasks.rs"), "const REVIEW_PHASES", "];"));
  assert.deepEqual([...subjects.review.fields.phase].sort(), reviews.sort());
  const connections = quoted(between(read("web/src/central-api.ts"), "export type ProjectExecutorPresence", ");"))
    .filter(value => subjects.executor.fields.connection.includes(value));
  assert.deepEqual([...new Set(connections)].sort(), [...subjects.executor.fields.connection].sort());
});

test("every rule names a source that exists", () => {
  for (const { actions } of Object.values(subjects)) for (const [id, { source }] of Object.entries(actions)) {
    const [path, ...symbol] = source.split(":");
    assert.ok(existsSync(new URL(`../${path}`, import.meta.url)), `${id}: ${path}`);
    if (symbol.length) assert.ok(read(path).includes(symbol.at(-1)), `${id}: ${source}`);
  }
});

test("a step for a person is never a dead end", () => {
  const resolvedBy = { answer: ["answer"], decide_after_failure: ["rerun", "follow_up"], submit_plan: ["submit_plan"], revise_plan: ["save_plan"] };
  for (const [id, subject] of Object.entries(subjects)) for (const state of states(subject)) {
    const { who, step, at } = subject.next(state);
    if (who !== "person") continue;
    assert.ok(concepts[at], `${id}: ${step}`);
    if (resolvedBy[step] && at === id) {
      assert.ok(allowed(subject, state).some(action => resolvedBy[step].includes(action)), `${id} ${step} ${JSON.stringify(state)}`);
    }
  }
});

test("a finished or cancelling task never accepts an answer or another cancellation", () => {
  for (const id of ["implementation", "review"]) for (const state of states(subjects[id])) {
    const actions = allowed(subjects[id], state);
    if (state.cancelRequested || ["cancelling", "completed", "partial", "failed", "error", "cancelled"].includes(state.phase)) {
      assert.ok(!actions.includes("answer") && !actions.includes("cancel"), JSON.stringify(state));
    }
  }
});

test("known gaps between the screens and Central are listed", () => {
  const found = Object.entries(subjects).filter(([, subject]) => !subject.proposed)
    .flatMap(([id, subject]) => gaps(subject).map(({ action, refused, hidden }) =>
      `${id}.${action} ${[refused && "refused", hidden && "hidden"].filter(Boolean).join("+")}`));
  assert.deepEqual(found, ["implementation.rerun refused", "implementation.follow_up refused",
    "research_session.message hidden", "research_session.save_plan hidden", "research_session.submit_plan refused"]);
});

test("the proposed status tells every step for a person apart", () => {
  for (const subject of Object.values(subjects).filter(({ currentLabel }) => currentLabel)) {
    assert.deepEqual(ambiguousLabels(subject, state => proposedLabel(subject, state)), [], subject.title);
  }
});

test("listing every step for a person never adds actions", () => {
  const current = stepCosts(structures.current);
  const attention = stepCosts(structures.attention, { inbox: true });
  assert.equal(attention.length, personSteps().length);
  attention.forEach((cost, index) => assert.ok(cost <= current[index], JSON.stringify(personSteps()[index])));
});

test("the proposed sections lose no route and keep work evidence as close as today", () => {
  const evidence = ["issue_overview", "implementation_task", "result_diff", "review_detail", "review_patch"];
  const key = row => `${row.viewport}|${row.visit}|${row.start}|${row.target}`;
  const current = new Map(analyze(structures.current).map(row => [key(row), row.path]));
  for (const row of analyze(structures.sections)) {
    assert.ok(row.path, key(row));
    if (evidence.includes(row.target)) assert.ok(row.path.length <= current.get(key(row)).length, key(row));
  }
});

test("the recommended grouping mixes no unrelated places and survives a wrong relation", () => {
  assert.equal(partitions([1, 2, 3, 4, 5, 6, 7]).length, 877);
  const [recommended, five] = [groupings.recommended, groupings.fiveSections].map(groups => scoreGrouping(groups));
  assert.equal(recommended.mixed, 0);
  assert.ok(recommended.split < five.split);
  assert.equal(relationSensitivity(20).length, 21);
  for (const { change, recommendedAheadOfFive } of relationSensitivity(20)) assert.ok(recommendedAheadOfFive > 0.9, change);
  assert.equal(placeRelations().length, 8);
});
