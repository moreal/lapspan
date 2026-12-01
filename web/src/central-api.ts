import { detail, record, summary, type ReviewDetail, type ReviewSummary } from "./issue-reviews";

export interface Project { id: string; name: string }
export interface Issue {
  id: string;
  title: string;
  description: string;
  criteria: string;
  version: number;
}
export interface IssuePage extends Issue { reviews: ReviewSummary[] }
export interface Comment { id: string; body: string; cursor: number; created_at: string }
interface TaskSubmission {
  requestId: string;
  project: string;
  issueId: string;
  outcome: string;
}
interface ReviewTaskRequest extends TaskSubmission {
  review: { revision: string; patch: string };
}
export interface TaskPage<T> { tasks: T[]; nextCursor: string | null }

const taskStates = ["queued", "running", "waiting", "succeeded", "failed", "cancelled"] as const;
type TaskState = (typeof taskStates)[number];

export interface ImplementationTask {
  kind: "implementation";
  id: string;
  phase: string;
  state: TaskState;
  outcome: string;
  cancelRequested?: boolean | null;
}

interface TaskQuestion { id: string; question: string; reason: string }
interface TaskVerification {
  requiredChecks: string[];
  checks: { id: string; status: string }[];
}

export interface ImplementationDetail extends ImplementationTask {
  project: string;
  issueId: string;
  question?: TaskQuestion | null;
  answerPending?: boolean | null;
  commitSha?: string | null;
  traceId?: string | null;
  patchSha256?: string | null;
  resultDiff?: string | null;
  implementationVerification?: TaskVerification | null;
  error?: unknown;
}

export interface BudgetSummary {
  project: string;
  run: string | null;
  budget: {
    limitNanoUsd: string | null;
    estimatedSpentNanoUsd: string;
    reservedNanoUsd: string;
    availableNanoUsd: string | null;
  };
  usage: {
    estimatedCostNanoUsd: string;
    unknownRequests: number;
    reportedRequests: number;
    tokens: { input: string; output: string; cacheRead: string; cacheWrite: string };
  };
}

const isProject = (value: unknown): value is Project =>
  record(value) && typeof value.id === "string" && typeof value.name === "string";

const isIssue = (value: unknown): value is Issue =>
  record(value) && typeof value.id === "string" && typeof value.title === "string" &&
  typeof value.description === "string" && typeof value.criteria === "string" &&
  typeof value.version === "number" && Number.isSafeInteger(value.version);

const isComment = (value: unknown): value is Comment =>
  record(value) && typeof value.id === "string" && typeof value.body === "string" &&
  typeof value.cursor === "number" && Number.isSafeInteger(value.cursor) && typeof value.created_at === "string";

const isIssuePage = (value: unknown): value is IssuePage =>
  record(value) && Array.isArray(value.reviews) && value.reviews.every(summary) && isIssue(value);

const isImplementationTask = (value: unknown): value is ImplementationTask =>
  record(value) && value.kind === "implementation" && typeof value.id === "string" &&
  typeof value.phase === "string" && taskStates.some((state) => state === value.state) &&
  typeof value.outcome === "string" && (value.cancelRequested == null || typeof value.cancelRequested === "boolean");

const isTaskQuestion = (value: unknown): value is TaskQuestion =>
  record(value) && typeof value.id === "string" && typeof value.question === "string" && typeof value.reason === "string";

const isTaskVerification = (value: unknown): value is TaskVerification =>
  record(value) && Array.isArray(value.requiredChecks) && value.requiredChecks.every((check) => typeof check === "string") &&
  Array.isArray(value.checks) && value.checks.every((check: unknown) =>
    record(check) && typeof check.id === "string" && typeof check.status === "string");

const isImplementationDetail = (value: unknown): value is ImplementationDetail =>
  record(value) && typeof value.project === "string" && typeof value.issueId === "string" &&
  (value.question == null || isTaskQuestion(value.question)) &&
  (value.answerPending == null || typeof value.answerPending === "boolean") &&
  (value.commitSha == null || typeof value.commitSha === "string") &&
  (value.traceId == null || typeof value.traceId === "string") &&
  (value.patchSha256 == null || typeof value.patchSha256 === "string") &&
  (value.resultDiff == null || typeof value.resultDiff === "string") &&
  (value.implementationVerification == null || isTaskVerification(value.implementationVerification)) &&
  isImplementationTask(value);

const nonnegativeDecimal = (value: unknown): value is string =>
  typeof value === "string" && /^\d+$/.test(value);

function isBudgetSummary(value: unknown): value is BudgetSummary {
  if (!record(value) || typeof value.project !== "string" ||
      (value.run !== null && typeof value.run !== "string") ||
      !record(value.budget) || !record(value.usage) || !record(value.usage.tokens)) return false;
  const { budget, usage } = value;
  const { input, output, cacheRead, cacheWrite } = value.usage.tokens;
  return (budget.limitNanoUsd === null || nonnegativeDecimal(budget.limitNanoUsd)) &&
    (budget.availableNanoUsd === null ||
      (typeof budget.availableNanoUsd === "string" && /^-?\d+$/.test(budget.availableNanoUsd))) &&
    [budget.estimatedSpentNanoUsd, budget.reservedNanoUsd, usage.estimatedCostNanoUsd,
      input, output, cacheRead, cacheWrite].every(nonnegativeDecimal) &&
    [usage.unknownRequests, usage.reportedRequests].every((count) =>
      typeof count === "number" && Number.isSafeInteger(count) && count >= 0);
}

function decode<T>(value: unknown, check: (value: unknown) => value is T): T {
  if (!check(value)) throw new Error("Central returned an unexpected response.");
  return value;
}

function list<T>(value: unknown, check: (value: unknown) => value is T): T[] {
  if (!Array.isArray(value)) throw new Error("Central returned an unexpected response.");
  return value.map((entry) => decode(entry, check));
}

export type CentralClient = ReturnType<typeof centralClient>;

export function centralClient(token: string) {
  async function request(path: string, method = "GET", payload?: unknown): Promise<unknown> {
    const response = await fetch(path, {
      method, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    const text = await response.text();
    const value: unknown = response.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : null;
    if (!response.ok) throw new Error(record(value) && typeof value.error === "string"
      ? value.error : `Central request failed (HTTP ${response.status}).`);
    return value;
  }

  const projectPath = (project: string) => `/v1/projects/${encodeURIComponent(project)}`;
  const issuePath = (project: string, issue: string) => `${projectPath(project)}/issues/${encodeURIComponent(issue)}`;
  const taskPath = (id: string) => `/v1/tasks/${encodeURIComponent(id)}`;
  const after = (id?: string | number) => id === undefined ? "" : `?after=${encodeURIComponent(id)}`;

  async function taskPage<T>(kind: "implementation" | "review", project: string, issue: string,
    check: (value: unknown) => value is T, cursor?: string): Promise<TaskPage<T>> {
    const query = new URLSearchParams({ project, issue, kind });
    if (cursor) query.set("after", cursor);
    const page = decode(await request(`/v1/tasks?${query}`), record);
    if (page.nextCursor !== null && (typeof page.nextCursor !== "string" || !page.nextCursor)) {
      throw new Error("Central returned an unexpected response.");
    }
    return { tasks: list(page.tasks, check), nextCursor: page.nextCursor };
  }

  return {
    login: () => request("/v1/operator/session"),
    projects: async (cursor?: string) => list(await request("/v1/projects" + after(cursor)), isProject),
    project: async (project: string) => decode(await request(projectPath(project)), isProject),
    budget: async (project: string, run?: string) =>
      decode(await request(`${projectPath(project)}/budget${run ? `?run=${encodeURIComponent(run)}` : ""}`), isBudgetSummary),
    register: async (id: string, name: string) => decode(await request(projectPath(id), "PUT", { name }), isProject),
    issues: async (project: string, cursor?: string) => list(await request(`${projectPath(project)}/issues${after(cursor)}`), isIssue),
    issue: async (project: string, id: string) => decode(await request(issuePath(project, id)), isIssuePage),
    saveIssue: async (project: string, id: string, issue: Omit<Issue, "id" | "version">, version?: number) =>
      decode(await request(issuePath(project, id), version === undefined ? "PUT" : "PATCH", { ...issue, version }), isIssue),
    comments: async (project: string, id: string, cursor?: number) =>
      list(await request(`${issuePath(project, id)}/comments${after(cursor)}`), isComment),
    comment: (project: string, id: string, commentId: string, body: string) =>
      request(`${issuePath(project, id)}/comments`, "POST", { id: commentId, body }),
    review: async (id: string): Promise<ReviewDetail> => decode(await request(taskPath(id)), detail),
    reviews: (project: string, issue: string, cursor?: string) => taskPage("review", project, issue, summary, cursor),
    submitReview: async (submission: ReviewTaskRequest) =>
      decode(await request("/v1/tasks", "POST", submission), detail),
    cancelReview: async (id: string) => decode(await request(`${taskPath(id)}/cancel`, "POST"), detail),
    implementations: (project: string, issue: string, cursor?: string) =>
      taskPage("implementation", project, issue, isImplementationTask, cursor),
    implementation: async (id: string) => decode(await request(taskPath(id)), isImplementationDetail),
    submitImplementation: async (submission: TaskSubmission) =>
      decode(await request("/v1/tasks", "POST", submission), isImplementationDetail),
    answerImplementation: async (id: string, questionId: string, answer: string) =>
      decode(await request(`${taskPath(id)}/answer`, "POST", { questionId, answer }), isImplementationDetail),
    cancelImplementation: async (id: string) =>
      decode(await request(`${taskPath(id)}/cancel`, "POST"), isImplementationDetail),
  };
}
