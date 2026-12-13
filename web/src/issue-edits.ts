import type { Issue, IssueInput } from "./central-api";

function mergeIssueField<T>(label: string, base: T, edited: T, latest: T): T {
  if (edited === base) return latest;
  if (latest === base || edited === latest) return edited;
  throw new Error(`${label} changed while you were editing. Your input is still in the form.`);
}

export function mergeIssueEdits(base: Issue, edited: IssueInput, latest: Issue): IssueInput {
  return {
    title: mergeIssueField("Title", base.title, edited.title, latest.title),
    description: mergeIssueField("Description", base.description, edited.description, latest.description),
    criteria: mergeIssueField("Completion criteria", base.criteria, edited.criteria, latest.criteria),
    status: mergeIssueField("Status", base.status, edited.status, latest.status),
    priority: mergeIssueField("Priority", base.priority, edited.priority, latest.priority),
    dueDate: mergeIssueField("Due date", base.due_date ?? null, edited.dueDate ?? null, latest.due_date ?? null),
  };
}
