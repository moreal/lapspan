import assert from "node:assert/strict";
import test from "node:test";
import { mergeIssueEdits } from "./src/issue-edits.ts";

const original = {
  id: "issue-1",
  version: 1,
  title: "Improve issue editing",
  description: "Original description",
  criteria: "Original criteria",
  status: "todo",
  priority: "normal",
  due_date: "2026-12-15",
};
const unchanged = {
  title: original.title,
  description: original.description,
  criteria: original.criteria,
  status: original.status,
  priority: original.priority,
  dueDate: original.due_date,
};

test("issue edits keep local changes when the latest issue has the original values", () => {
  const edited = {
    title: "Updated title",
    description: "Updated description",
    criteria: "Updated criteria",
    status: "in_progress",
    priority: "high",
    dueDate: null,
  };
  assert.deepEqual(mergeIssueEdits(original, edited, original), edited);
});

test("issue edits keep remote changes when the form has the original values", () => {
  const latest = {
    ...original,
    version: 2,
    title: "Remote title",
    description: "Remote description",
    criteria: "Remote criteria",
    status: "done",
    priority: "urgent",
    due_date: "2026-12-20",
  };
  assert.deepEqual(mergeIssueEdits(original, unchanged, latest), {
    title: "Remote title",
    description: "Remote description",
    criteria: "Remote criteria",
    status: "done",
    priority: "urgent",
    dueDate: "2026-12-20",
  });
});

test("issue edits combine changes to different fields and accept matching changes", () => {
  const edited = { ...unchanged, title: "Local title", status: "in_progress" };
  const latest = { ...original, version: 2, description: "Remote description", status: "in_progress" };
  assert.deepEqual(mergeIssueEdits(original, edited, latest), {
    ...unchanged,
    title: "Local title",
    description: "Remote description",
    status: "in_progress",
  });
});

test("issue edits report the first field with conflicting changes", () => {
  const edited = { ...unchanged, criteria: "Local criteria", priority: "low" };
  const latest = { ...original, version: 2, criteria: "Remote criteria", priority: "high" };
  assert.throws(() => mergeIssueEdits(original, edited, latest), {
    message: "Completion criteria changed while you were editing. Your input is still in the form.",
  });
});

test("issue edits retain unchanged values and normalize a missing due date to null", () => {
  assert.deepEqual(mergeIssueEdits(original, unchanged, original), unchanged);

  const base = { ...original, due_date: undefined };
  const edited = { ...unchanged, dueDate: undefined };
  const latest = { ...base, due_date: null };
  assert.deepEqual(mergeIssueEdits(base, edited, latest), { ...unchanged, dueDate: null });
});
