export const issueStatuses = {
  backlog: "Backlog",
  todo: "Todo",
  in_progress: "In progress",
  done: "Done",
  canceled: "Canceled",
};

export const issuePriorities = {
  none: "No priority",
  low: "Low",
  normal: "Normal",
  high: "High",
  urgent: "Urgent",
};

export type IssueStatus = keyof typeof issueStatuses;
export type IssuePriority = keyof typeof issuePriorities;

export const isIssueStatus = (value: unknown): value is IssueStatus =>
  typeof value === "string" && Object.hasOwn(issueStatuses, value);

export const isIssuePriority = (value: unknown): value is IssuePriority =>
  typeof value === "string" && Object.hasOwn(issuePriorities, value);

export interface IssueTriage {
  status: IssueStatus;
  priority: IssuePriority;
}

export interface IssueFilters extends Partial<IssueTriage> {
  q?: string;
  blocked?: boolean;
}

export function issueBlockedFilter(value: FormDataEntryValue | null) {
  return value === "true" ? true : value === "false" ? false : undefined;
}

export function issueFilters(params: URLSearchParams | FormData): IssueFilters {
  const status = params.get("status");
  const priority = params.get("priority");
  const q = params.get("q");
  const blocked = params.get("blocked");
  return {
    status: isIssueStatus(status) ? status : undefined,
    priority: isIssuePriority(priority) ? priority : undefined,
    q: typeof q === "string" ? q.trim() || undefined : undefined,
    blocked: issueBlockedFilter(blocked),
  };
}

export function issueQuery(filters: IssueFilters, after?: string) {
  const query = new URLSearchParams();
  if (filters.q) query.set("q", filters.q);
  if (filters.status) query.set("status", filters.status);
  if (filters.priority) query.set("priority", filters.priority);
  if (filters.blocked !== undefined) query.set("blocked", String(filters.blocked));
  if (after) query.set("after", after);
  return query.size ? `?${query}` : "";
}
