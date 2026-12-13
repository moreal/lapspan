import type { BudgetSummary, CentralClient, ImplementationAttempt, ImplementationDetail, ImplementationToolSpan, WorkspaceTask } from "../central-api";
import { productName } from "../brand-mark";
import type { ReviewDetail } from "../issue-reviews";
import type { ModelCall, TrajectoryEvent } from "../trajectory-events";

export const demoProject = productName;
export const demoNow = Date.UTC(2026, 11, 13, 16, 30);

type ProjectIssue = Awaited<ReturnType<CentralClient["issues"]>>[number];
type IssueCopy = Partial<Pick<ProjectIssue, "description" | "criteria" | "priority" | "assigneeName" | "openBlockerCount">>;

function issue(number: number, id: string, title: string, status: ProjectIssue["status"], copy?: IssueCopy): ProjectIssue {
  return {
    id, issue_key: `LAP-${number}`, title, status, priority: "normal", description: "", criteria: "",
    version: 1, openBlockerCount: 0, ...copy,
  };
}

const activity = issue(184, "workspace-activity", "Workspace activity timeline", "in_progress", {
  description: "Trace an issue from its first agent attempt through review and application.",
  criteria: "Keep retries in order and link each tool result to its session.",
  priority: "high",
  assigneeName: "Mina Park",
});
const activityEvents = issue(185, "activity-event-pagination", "Preserve activity order across pages", "done");
const activityLanes = issue(186, "activity-session-lanes", "Show parallel sessions on one timeline", "in_progress");
const activityKeyboard = issue(187, "activity-keyboard-focus", "Restore keyboard focus after closing evidence", "todo");
const activityLinks = issue(188, "activity-evidence-links", "Add links to individual tool results", "todo");

const resume = issue(172, "review-session-replay", "Resumable review sessions", "in_progress", {
  description: "Let a reviewer recover evidence after a worker restarts or disconnects.",
  criteria: "Resume from the last confirmed cursor without replaying a reported finding.",
  assigneeName: "Eli Morgan",
});
const resumeDedup = issue(173, "review-session-dedup", "Deduplicate replayed findings", "done");
const resumeCursor = issue(174, "review-session-cursor", "Persist the last acknowledged cursor", "in_progress");
const resumeRetry = issue(175, "review-session-retry", "Retry a review on a replacement worker", "done");
const resumeRecovery = issue(176, "review-session-recovery", "Document the recovery window", "todo");

const budget = issue(163, "model-budget-safeguards", "Model budget safeguards", "in_progress", {
  description: "Show operators what is spent, reserved, and available before another run starts.",
  criteria: "Release reservations when a run ends and show the next action when work pauses.",
  priority: "high",
  assigneeName: "Noor Haddad",
});
const budgetRelease = issue(164, "budget-release-reservations", "Release reservations on cancellation", "done");
const budgetCosts = issue(165, "budget-review-costs", "Report review costs per run", "done");
const budgetRecovery = issue(166, "budget-hold-recovery", "Describe how to resume work on budget hold", "in_progress");

const health = issue(151, "executor-health-checks", "Executor health checks", "todo", {
  description: "Explain why an executor can connect but cannot accept a task.",
  criteria: "Distinguish stale heartbeats, missing capabilities, and failed provider checks.",
  openBlockerCount: 1,
});
const healthProbe = issue(152, "executor-provider-probe", "Verify provider access before leasing", "in_progress");
const healthHeartbeat = issue(153, "executor-heartbeat-state", "Show the last confirmed heartbeat", "todo");
const healthCopy = issue(154, "executor-health-actions", "Add recovery actions for failed checks", "backlog");

const inbox = issue(141, "issue-inbox-triage", "Issue inbox triage", "done", {
  description: "Make it easier to find the questions that block active work.",
  criteria: "Keep the inbox filter and selected issue when returning from a task.",
  assigneeName: "Mina Park",
});
const inboxFilters = issue(142, "issue-inbox-filters", "Keep filters when opening a task", "done");
const inboxAttention = issue(143, "issue-inbox-attention", "Show the unanswered question count", "done");
const inboxEmpty = issue(144, "issue-inbox-empty-state", "Explain when the attention queue is clear", "done");

const issues = [
  [activity, activityEvents, activityLanes, activityKeyboard, activityLinks],
  [resume, resumeDedup, resumeCursor, resumeRetry, resumeRecovery],
  [budget, budgetRelease, budgetCosts, budgetRecovery],
  [health, healthProbe, healthHeartbeat, healthCopy],
  [inbox, inboxFilters, inboxAttention, inboxEmpty],
].flatMap(([parent, ...children]) => [
  parent, ...children.map((child) => ({ ...child, parent_issue_id: parent.id })),
]);

const ago = (minutes: number) => demoNow - minutes * 60_000;
const patch = (hex: string) => hex.repeat(8);

function task<K extends WorkspaceTask["kind"]>(
  kind: K, slug: string, target: ProjectIssue, minutesAgo: number, state: WorkspaceTask["state"], phase: string, outcome: string,
): WorkspaceTask & { kind: K } {
  return {
    kind, id: `${kind}-${slug}`, project: demoProject, projectName: demoProject, issueId: target.id, issueTitle: target.title,
    createdAtMs: ago(minutesAgo), state, phase, outcome, needsAnswer: false, cancelRequested: false,
  };
}

type ImplementationWork = WorkspaceTask & { kind: "implementation" };
type ImplementationExtras = Omit<Partial<ImplementationDetail>, "id" | "kind" | "project" | "issueId" | "state" | "phase" | "outcome">;

function implementation(work: ImplementationWork, extras: ImplementationExtras = {}) {
  const { id, kind, project, issueId, state, phase, outcome } = work;
  return {
    task: { ...work, needsAnswer: Boolean(extras.question) },
    detail: { id, kind, project, issueId, state, phase, outcome, ...extras } satisfies ImplementationDetail,
  };
}

function tool(name: ImplementationToolSpan["name"], start: number, end: number, state: ImplementationToolSpan["state"] = "succeeded"): ImplementationToolSpan {
  return { name, state, startedAtMs: ago(start), finishedAtMs: ago(end) };
}

function attempt(role: ImplementationAttempt["role"], sessionId: string, start: number, end: number, toolSpans: ImplementationToolSpan[]): ImplementationAttempt {
  return { role, sessionId, state: "succeeded", startedAtMs: ago(start), finishedAtMs: ago(end), toolSpans };
}

function event(kind: TrajectoryEvent["kind"], start: number, end: number,
  evidence: Omit<TrajectoryEvent, "kind" | "startedAtMs" | "finishedAtMs" | "state">,
  state: TrajectoryEvent["state"] = "succeeded",
): TrajectoryEvent {
  return { kind, startedAtMs: ago(start), finishedAtMs: ago(end), state, ...evidence };
}

function generation(call: (typeof activityCalls)[number], evidence: Pick<TrajectoryEvent, "input" | "output" | "contextTokens" | "contextWindow">): TrajectoryEvent {
  const { requestId, model, startedAtMs, finishedAtMs, inputTokens, outputTokens, cacheReadTokens } = call;
  return { kind: "generation", state: "succeeded", requestId, model, startedAtMs, finishedAtMs, inputTokens, outputTokens, cacheReadTokens, ...evidence };
}

const activityRun = task("implementation", "activity-timeline", activity, 76, "running", "delegated", "Show agent attempts and tool events in the issue timeline");
const activitySessions = {
  operator: `task-${activityRun.id}-operator`,
  implementation: `task-${activityRun.id}-implementation`,
  correctness: `task-${activityRun.id}-correctness`,
  tests: `task-${activityRun.id}-tests`,
};
const activityCalls = [
  {
    requestId: "activity-plan-01", provider: "openai", model: "gpt-5.2-codex", sessionId: activitySessions.operator,
    startedAtMs: ago(73.2), finishedAtMs: ago(71.2),
    inputTokens: 9_200, outputTokens: 1_080, cacheReadTokens: 6_400, costNanoUsd: "32340000",
  },
  {
    requestId: "activity-implement-01", provider: "openai", model: "gpt-5.2-codex", sessionId: activitySessions.implementation,
    startedAtMs: ago(65.5), finishedAtMs: ago(63.1),
    inputTokens: 21_960, outputTokens: 1_300, cacheReadTokens: 17_408, costNanoUsd: "59676400",
  },
  {
    requestId: "activity-implement-02", provider: "openai", model: "gpt-5.2-codex", sessionId: activitySessions.implementation,
    startedAtMs: ago(60.8), finishedAtMs: ago(58.3),
    inputTokens: 27_648, outputTokens: 2_420, cacheReadTokens: 20_480, costNanoUsd: "85848000",
  },
  {
    requestId: "activity-verify-01", provider: "openai", model: "gpt-5.2-codex", sessionId: activitySessions.tests,
    startedAtMs: ago(15.6), finishedAtMs: ago(13.2),
    inputTokens: 12_180, outputTokens: 940, cacheReadTokens: 9_216, costNanoUsd: "36087800",
  },
] satisfies ModelCall[];
const [planCall, implementationCall, cursorFixCall, testCall] = activityCalls;

const activityPatch = patch("7ad04ef1");
const cursorPatch = patch("36b845ca");
const dedupPatch = patch("b879e630");
const implementations = [
  implementation(activityRun, {
    traceId: "35ad0fea1cde47c9a18d5faa63c91f2b",
    patchSha256: activityPatch,
    resultSummary: { patchSha256: activityPatch, markdown: "Placed tool events on the same time scale as their sessions. The timeline keeps the original attempt visible when a check retries." },
    implementationSpans: [
      {
        ...attempt("operator", activitySessions.operator, 74, 69, [tool("read", 73.8, 73.3), tool("command", 71, 70.7)]),
        preparationSpans: [{ name: "checkout", state: "succeeded", startedAtMs: ago(74), finishedAtMs: ago(73.9) }],
        trajectoryEvents: [
          generation(planCall, { output: "Build a shared time axis for sessions and preserve tool results when checks retry." }),
          event("delegation", 70.2, 69.8, {
            name: "implementation", parentSessionId: activitySessions.operator, childSessionId: activitySessions.implementation,
            nextAction: "Implement the session timeline and verify that repeated cursors cannot hide earlier tool results.",
          }),
        ],
      },
      {
        ...attempt("implementation", activitySessions.implementation, 68, 22, [
          tool("read", 66, 65.7), tool("command", 63, 62, "failed"), tool("edit", 58, 56.6),
          tool("command", 48, 43), tool("edit", 39, 38.2), tool("command", 36, 34, "failed"),
          tool("edit", 30, 29), tool("command", 27, 23),
        ]),
        trajectoryEvents: [
          event("context", 67.8, 67.8, { name: "context-window", contextTokens: 39_368, contextWindow: 400_000 }),
          event("tool", 66, 65.7, { name: "read" }),
          generation(implementationCall, {
            input: "Show tool activity in execution order, including repeated pages and parallel reviews.",
            output: "Run the timeline regression against a repeated cursor and overlapping attempts.",
            contextTokens: 39_368, contextWindow: 400_000,
          }),
          event("tool", 63, 62, {
            name: "command", input: "node --test trajectory.test.mjs", output: "FAIL: a repeated cursor returned the same tool result twice.",
          }, "failed"),
          event("recovery", 61.9, 61.7, {
            name: "cursor-replay", reason: "The regression reproduced a duplicate tool result.",
            nextAction: "Reuse the event identity when adding the next page, then rerun the repeated-cursor check.",
          }),
          event("decision", 61.6, 61.6, {
            name: "event-identity", reason: "The cursor identifies a page. Session and event identity stay the same across page retries.",
            nextAction: "Merge the next page by session and event identity.",
          }),
          generation(cursorFixCall, {
            output: "Keep a single result for each event ID and preserve chronological order.",
            contextTokens: 48_128, contextWindow: 400_000,
          }),
          event("tool", 58, 56.6, {
            name: "edit", input: "web/src/insights/trajectory-model.ts",
            diff: "- const steps = pages.flat();\n+ const steps = [...new Map(pages.flat().map(step => [step.id, step])).values()];",
          }),
          event("tool", 48, 43, { name: "command", output: "The repeated-cursor and overlapping-session checks passed." }),
          event("compaction", 42.5, 40, {
            name: "compact-context", beforeTokens: 82_940, afterTokens: 21_630,
            output: "Retained the page merge, overlap checks and remaining keyboard verification.",
          }),
          event("tool", 39, 38.2, { name: "edit", output: "Added a regression check for keyboard focus after closing evidence." }),
          event("tool", 36, 34, {
            name: "command", output: "FAIL: closing the evidence pane moved focus to the body.",
          }, "failed"),
          event("recovery", 33.8, 33, {
            name: "restore-focus", reason: "The keyboard check lost the event that opened the evidence pane.",
            nextAction: "Restore focus to the opening event, then rerun the keyboard check.",
          }),
          event("tool", 30, 29, { name: "edit", input: "web/src/insights/trajectory.tsx", output: "Restored focus to the opening event." }),
          event("tool", 27, 23, { name: "command", output: "All timeline and focus checks passed." }),
        ],
      },
      {
        ...attempt("tests", activitySessions.tests, 17, 7, [tool("read", 16, 15.8), tool("command", 13, 8)]),
        slotId: "tests-1",
        trajectoryEvents: [
          generation(testCall, { output: "Verify the repeated-cursor, overlap and keyboard checks on the submitted patch." }),
          event("tool", 13, 8, { name: "command", input: "node --test trajectory.test.mjs", output: "All timeline checks passed on patch 7ad04ef1." }),
        ],
      },
    ],
    activeSessions: [{
      role: "correctness", sessionId: activitySessions.correctness, slotId: "correctness-1", retryOf: null,
      state: "running", startedAtMs: ago(19), finishedAtMs: null,
    }],
    implementationReviewPlan: { name: "release-review", concurrency: 2, slots: [
      { id: "correctness-1", role: "correctness" }, { id: "tests-1", role: "tests" },
    ] },
    implementationReviews: [{
      focus: "tests", approved: true, patchSha256: activityPatch, reason: "The timeline regression checks pass for a repeated cursor and overlapping sessions.",
      workflow: "release-review", slot: "tests-1", sessionId: activitySessions.tests,
    }],
  }),
  implementation(task("implementation", "provider-probe", healthProbe, 131, "waiting", "waiting", "Verify provider access before claiming work"), {
    question: {
      id: "question-provider-probe",
      question: "Should transient provider failures pause new work for one minute or until an operator retries?",
      reason: "The answer controls how quickly healthy workers recover after a brief provider outage.",
    },
    implementationSpans: [attempt("operator", "session-provider-operator", 128, 119, [tool("read", 126, 124)])],
  }),
  implementation(task("implementation", "session-replay-cursor", resumeCursor, 189, "running", "reviewed", "Checkpoint the review cursor before worker shutdown"), {
    patchSha256: cursorPatch,
    implementationSpans: [
      attempt("implementation", "session-cursor-implementation", 186, 144, [tool("edit", 179, 175), tool("command", 149, 146)]),
      attempt("correctness", "session-cursor-correctness", 140, 130, [tool("read", 138, 137.8)]),
      attempt("tests", "session-cursor-tests", 139, 125, [tool("command", 134, 127)]),
    ],
    implementationReviews: [
      { focus: "correctness", approved: true, reason: "Acknowledged cursors can resume on a replacement worker.", patchSha256: cursorPatch },
      { focus: "tests", approved: true, reason: "The disconnect and restart regression passes.", patchSha256: cursorPatch },
    ],
  }),
  implementation(task("implementation", "timeline-focus", activityKeyboard, 239, "queued", "queued", "Return focus to the tool result that opened the detail pane")),
  implementation(task("implementation", "budget-recovery", budgetRecovery, 302, "waiting", "waiting", "Explain how to resume a run with a budget hold"), {
    question: {
      id: "question-budget-recovery",
      question: "Should the recovery action open project budget settings or request an increase from a maintainer?",
      reason: "Project members can see the hold, but only maintainers can change the limit.",
    },
    implementationSpans: [attempt("operator", "session-budget-operator", 298, 291, [tool("read", 296, 294)])],
  }),
  implementation(task("implementation", "activity-pagination", activityEvents, 482, "succeeded", "completed", "Merge activity pages without repeating events"), {
    commitSha: "3e98aa81".repeat(5),
    implementationSpans: [attempt("implementation", "session-pagination-implementation", 477, 442, [
      tool("read", 475, 474.9), tool("edit", 463, 462), tool("command", 451, 443),
    ])],
  }),
  implementation(task("implementation", "replay-dedup", resumeDedup, 1360, "succeeded", "completed", "Keep one finding when a restored review repeats an event"), {
    patchSha256: dedupPatch,
    commitSha: "557ca901".repeat(5),
    implementationSpans: [attempt("implementation", "session-dedup-implementation", 1355, 1311, [
      tool("read", 1352, 1351.8), tool("edit", 1340, 1337), tool("command", 1319, 1313),
    ])],
    implementationReviews: [{ focus: "correctness", approved: true, reason: "The finding key is stable across attempts.", patchSha256: dedupPatch }],
  }),
  implementation(task("implementation", "heartbeat-sample", healthHeartbeat, 1520, "failed", "failed", "Read the executor heartbeat before showing worker capacity"), {
    canRetry: true,
    error: "The worker stopped sending heartbeats before publishing its result.",
    implementationSpans: [{
      role: "implementation", sessionId: "session-heartbeat-implementation", state: "failed",
      startedAtMs: ago(1514), finishedAtMs: ago(1495), toolSpans: [tool("command", 1501, 1496, "failed")],
    }],
  }),
  implementation(task("implementation", "release-reservations", budgetRelease, 2460, "succeeded", "completed", "Release unused model capacity when a task is cancelled"), {
    commitSha: "da301582".repeat(5),
    implementationSpans: [attempt("implementation", "session-reservations-implementation", 2454, 2396, [
      tool("read", 2451, 2450), tool("command", 2414, 2401),
    ])],
  }),
  implementation(task("implementation", "inbox-filter-return", inboxFilters, 3680, "succeeded", "completed", "Restore the active inbox filter after returning from a task"), {
    commitSha: "4a6cc381".repeat(5),
    implementationSpans: [attempt("implementation", "session-inbox-implementation", 3672, 3621, [
      tool("edit", 3660, 3655), tool("command", 3641, 3625),
    ])],
  }),
];

type ReviewWork = WorkspaceTask & { kind: "review" };
type ReviewAttempt = ReviewDetail["stages"][string]["attempts"][number];

function reviewAttempt(job: string, generation: number, state: string, start: number, end?: number): ReviewAttempt {
  return {
    key: { job, generation, device: "studio-mac-mini", worker: generation === 1 ? "review-worker-01" : "review-worker-02" },
    state, started_at_ms: ago(start), finished_at_ms: end === undefined ? null : ago(end),
  };
}

function review(work: ReviewWork, revision: string, stages: ReviewDetail["stages"],
  extras?: Partial<Pick<ReviewDetail, "findings" | "error" | "question" | "canRetry" | "retryOf">>) {
  return {
    task: { ...work, needsAnswer: Boolean(extras?.question) },
    detail: {
      id: work.id, prompt: work.outcome, phase: work.phase, revision: revision.repeat(5), traceId: `trace-${work.id}`,
      workflow: "release-review", findings: null, error: null, stageOrder: Object.keys(stages), stages, ...extras,
    } satisfies ReviewDetail,
  };
}

const reviews = [
  review(task("review", "activity-pagination", activityEvents, 110, "running", "reviewing", "Check activity cursors for gaps across repeated requests"), "3e98aa81", {
    plan: { state: "succeeded", attempts: [reviewAttempt("activity-pagination-plan", 1, "succeeded", 106, 100)] },
    correctness: { state: "leased", attempts: [
      reviewAttempt("activity-pagination-correctness", 1, "expired", 98, 62),
      reviewAttempt("activity-pagination-correctness", 2, "leased", 58),
    ] },
    tests: { state: "succeeded", reportVerdict: "accepted", attempts: [reviewAttempt("activity-pagination-tests", 1, "succeeded", 97, 39)] },
    synthesis: { state: "queued", attempts: [] },
  }),
  review(task("review", "budget-totals", budgetCosts, 358, "succeeded", "completed", "Reconcile per-review costs with the project ledger"), "b841c9a7", {
    plan: { state: "succeeded", attempts: [reviewAttempt("review-budget-plan", 1, "succeeded", 352, 344)] },
    correctness: { state: "succeeded", reportVerdict: "accepted", attempts: [reviewAttempt("review-budget-correctness", 1, "succeeded", 343, 314)] },
    tests: { state: "succeeded", reportVerdict: "accepted", attempts: [reviewAttempt("review-budget-tests", 1, "succeeded", 342, 309)] },
    synthesis: { state: "succeeded", attempts: [reviewAttempt("review-budget-synthesis", 1, "succeeded", 307, 304)] },
  }, { findings: [] }),
  review(task("review", "session-retry-replacement", resumeRetry, 698, "succeeded", "completed", "Verify evidence recovery on the replacement worker"), "0cb6a239", {
    correctness: { state: "succeeded", reportVerdict: "accepted", attempts: [reviewAttempt("review-replacement-correctness", 2, "succeeded", 695, 670)] },
    tests: { state: "succeeded", reportVerdict: "accepted", attempts: [reviewAttempt("review-replacement-tests", 1, "succeeded", 693, 674)] },
  }, { findings: [], retryOf: "review-session-retry" }),
  review(task("review", "session-retry", resumeRetry, 770, "failed", "failed", "Check whether a replacement worker resumes from confirmed evidence"), "836e271f", {
    plan: { state: "succeeded", attempts: [reviewAttempt("review-retry-plan", 1, "succeeded", 766, 758)] },
    correctness: { state: "failed", attempts: [reviewAttempt("review-retry-correctness", 1, "expired", 754, 729)] },
  }, { error: "The replacement worker did not claim the correctness stage before the deadline.", canRetry: true }),
  review(task("review", "inbox-question-count", inboxAttention, 2720, "succeeded", "completed", "Verify the attention badge updates when questions are answered"), "72abf100", {
    correctness: { state: "succeeded", reportVerdict: "accepted", attempts: [reviewAttempt("question-count-correctness", 1, "succeeded", 2717, 2695)] },
    tests: { state: "succeeded", reportVerdict: "accepted", attempts: [reviewAttempt("question-count-tests", 1, "succeeded", 2715, 2699)] },
  }, { findings: [] }),
  review(task("review", "inbox-empty-state", inboxEmpty, 3940, "cancelled", "cancelled", "Review the empty inbox after clearing the last question"), "4a6cc381", {
    plan: { state: "cancelled", attempts: [] },
  }),
];

const tasks = [...implementations, ...reviews].map(({ task }) => task).sort((a, b) => b.createdAtMs - a.createdAtMs);

type RunUsage = { cost: number; requests: number; input: number; output: number; cacheRead: number; unknown?: number };
const usage = new Map<string, RunUsage>([
  [activityRun.id, activityCalls.reduce<RunUsage>((total, call) => ({
    cost: total.cost + Number(call.costNanoUsd), requests: total.requests + 1,
    input: total.input + call.inputTokens, output: total.output + call.outputTokens,
    cacheRead: total.cacheRead + call.cacheReadTokens,
  }), { cost: 0, requests: 0, input: 0, output: 0, cacheRead: 0 })],
  ["review-activity-pagination", { cost: 1_220_000_000, requests: 19, input: 73_600, output: 16_900, cacheRead: 384_000 }],
  ["implementation-provider-probe", { cost: 220_000_000, requests: 5, input: 24_700, output: 2_800, cacheRead: 72_000 }],
  ["implementation-session-replay-cursor", { cost: 1_360_000_000, requests: 26, input: 89_400, output: 18_010, cacheRead: 458_000 }],
  ["implementation-budget-recovery", { cost: 140_000_000, requests: 4, input: 11_060, output: 1_830, cacheRead: 43_000 }],
  ["review-budget-totals", { cost: 950_000_000, requests: 13, input: 68_700, output: 12_400, cacheRead: 260_000 }],
  ["implementation-activity-pagination", { cost: 910_000_000, requests: 17, input: 56_000, output: 13_100, cacheRead: 305_000 }],
  ["review-session-retry-replacement", { cost: 420_000_000, requests: 8, input: 29_600, output: 5_020, cacheRead: 126_000 }],
  ["review-session-retry", { cost: 380_000_000, requests: 7, input: 21_400, output: 4_600, cacheRead: 100_000, unknown: 1 }],
  ["implementation-replay-dedup", { cost: 1_140_000_000, requests: 22, input: 67_300, output: 14_700, cacheRead: 391_000 }],
  ["implementation-heartbeat-sample", { cost: 560_000_000, requests: 9, input: 48_000, output: 5_200, cacheRead: 214_000, unknown: 2 }],
  ["implementation-release-reservations", { cost: 1_280_000_000, requests: 24, input: 82_440, output: 16_230, cacheRead: 439_000 }],
  ["review-inbox-question-count", { cost: 570_000_000, requests: 10, input: 40_100, output: 7_600, cacheRead: 191_000 }],
  ["implementation-inbox-filter-return", { cost: 990_000_000, requests: 19, input: 58_030, output: 12_450, cacheRead: 331_000 }],
]);

const projectUsage = [...usage.values()].reduce<Required<RunUsage>>((total, run) => ({
  cost: total.cost + run.cost, requests: total.requests + run.requests, unknown: total.unknown + (run.unknown ?? 0),
  input: total.input + run.input, output: total.output + run.output, cacheRead: total.cacheRead + run.cacheRead,
}), { cost: 0, requests: 0, unknown: 0, input: 0, output: 0, cacheRead: 0 });

const budgetLimit = 18_000_000_000;
const budgetReserved = 2_600_000_000;

function scopeDetail<T>(entries: { task: WorkspaceTask; detail: T }[], id: string, scope: { project: string; issueId: string }) {
  const entry = entries.find(({ task }) => task.id === id && task.project === scope.project && task.issueId === scope.issueId);
  if (!entry) throw new Error("This task does not belong to the current issue.");
  return entry.detail;
}

export const demoClient = {
  async issues(project, options) {
    if (project !== demoProject || options?.archived) return [];
    return [...issues];
  },
  async workspaceTasks(query, needsAnswer) {
    const matching = tasks.filter((task) =>
      (!query.project || query.project === task.project) && (!query.issue || query.issue === task.issueId) &&
      (!query.state || query.state === task.state) && (!query.kind || query.kind === task.kind) && (!needsAnswer || task.needsAnswer),
    );
    const start = query.after ? matching.findIndex((task) => task.id === query.after) + 1 : 0;
    const end = start + (query.limit ?? matching.length);
    const page = matching.slice(start, end);
    return { tasks: page, nextCursor: end < matching.length ? page.at(-1)?.id ?? null : null };
  },
  async budget(project, run): Promise<BudgetSummary> {
    if (project !== demoProject) throw new Error("No model usage is available for this project.");
    const total = run ? usage.get(run) : projectUsage;
    return {
      project, run: run ?? null,
      budget: {
        limitNanoUsd: String(budgetLimit), estimatedSpentNanoUsd: String(projectUsage.cost), reservedNanoUsd: String(budgetReserved),
        availableNanoUsd: String(budgetLimit - projectUsage.cost - budgetReserved),
      },
      usage: {
        estimatedCostNanoUsd: String(total?.cost ?? 0), reportedRequests: total?.requests ?? 0, unknownRequests: total?.unknown ?? 0,
        tokens: { input: String(total?.input ?? 0), output: String(total?.output ?? 0), cacheRead: String(total?.cacheRead ?? 0), cacheWrite: "0" },
      },
      ...(run === activityRun.id ? { modelCalls: activityCalls } : {}),
    };
  },
  async implementation(id, scope) {
    return scopeDetail(implementations, id, scope);
  },
  async review(id, scope) {
    return scopeDetail(reviews, id, scope);
  },
} satisfies Pick<CentralClient, "issues" | "workspaceTasks" | "budget" | "implementation" | "review">;
