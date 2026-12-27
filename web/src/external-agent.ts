import { formatNanoUsd } from "./budget.ts";

export type Support = { support: "native" } | { support: "limited" | "unsupported"; reason: string };

export interface ExternalAgentPlan {
  backend: "boat";
  agent: string;
  model: string;
  networkHosts: string[];
  runMs: number;
  modelLimitNanoUsd: string;
  sandboxLimitNanoUsd: string;
}

const steps = ["reserving", "creating_key", "creating_sandbox", "uploading", "ready_to_prompt", "sending_prompt",
  "running", "collecting", "cleaning", "released"] as const;
const outcomes = ["candidate", "question", "over_budget", "refused", "lost", "agent_failed", "deadline_passed",
  "invalid_result", "cancelled"] as const;
const starts = ["first", "recovery", "repair"] as const;
const followUpStates = ["pending", "sending", "steered", "late", "not_delivered", "unconfirmed"] as const;

export interface ExternalFollowUp {
  requestId: string;
  message: string;
  state: (typeof followUpStates)[number];
  createdAtMs: number;
}

export interface ExternalArtifact {
  name: string;
  index: number;
  bytes?: number;
  rejected?: string;
}

export interface ExternalSession extends ExternalAgentPlan {
  id: string;
  attempt: number;
  start: (typeof starts)[number];
  capabilities: { followUp: Support };
  baseRevision: string;
  step: (typeof steps)[number];
  outcome: (typeof outcomes)[number] | null;
  settled: boolean;
  sandboxId: string | null;
  createdAtMs: number;
  startedAtMs: number | null;
  deadlineAtMs: number | null;
  modelCostNanoUsd: string | null;
  sandboxCostNanoUsd: string | null;
  artifacts: ExternalArtifact[];
  lastError: string | null;
  retryAtMs: number | null;
  reservedNanoUsd: string;
  cleanupIncomplete: boolean;
}

export interface ProjectExternalSession extends ExternalSession {
  taskId: string;
  issueId: string | null;
  issueKey: string | null;
  title: string;
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const text = (value: unknown): value is string => typeof value === "string";
const optionalText = (value: unknown) => value === null || text(value);
const amount = (value: unknown): value is string => text(value) && /^(?:0|[1-9][0-9]{0,18})$/.test(value);
const natural = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const time = (value: unknown) => natural(value) && Number.isFinite(new Date(value as number).getTime());
const known = (values: readonly string[], value: unknown) => values.some((entry) => entry === value);

const isSupport = (value: unknown): value is Support => record(value) &&
  (value.support === "native" || (value.support === "limited" || value.support === "unsupported") && text(value.reason));

export const isExternalAgentPlan = (value: unknown): value is ExternalAgentPlan =>
  record(value) && value.backend === "boat" && text(value.agent) && text(value.model) &&
  Array.isArray(value.networkHosts) && value.networkHosts.every(text) && natural(value.runMs) &&
  amount(value.modelLimitNanoUsd) && amount(value.sandboxLimitNanoUsd);

export const isExternalFollowUp = (value: unknown): value is ExternalFollowUp =>
  record(value) && text(value.requestId) && text(value.message) && known(followUpStates, value.state) && time(value.createdAtMs);

const isExternalArtifact = (value: unknown): value is ExternalArtifact =>
  record(value) && text(value.name) && natural(value.index) && (value.bytes === undefined || natural(value.bytes)) &&
  (value.rejected === undefined || text(value.rejected));

export const isExternalSession = (value: unknown): value is ExternalSession =>
  record(value) && isExternalAgentPlan(value) && text(value.id) && natural(value.attempt) && known(starts, value.start) &&
  record(value.capabilities) && isSupport(value.capabilities.followUp) && text(value.baseRevision) &&
  known(steps, value.step) && (value.outcome === null || known(outcomes, value.outcome)) &&
  typeof value.settled === "boolean" && optionalText(value.sandboxId) && time(value.createdAtMs) &&
  [value.startedAtMs, value.deadlineAtMs, value.retryAtMs].every((at) => at === null || time(at)) &&
  [value.modelCostNanoUsd, value.sandboxCostNanoUsd].every((cost) => cost === null || amount(cost)) &&
  Array.isArray(value.artifacts) && value.artifacts.every(isExternalArtifact) && optionalText(value.lastError) &&
  amount(value.reservedNanoUsd) && typeof value.cleanupIncomplete === "boolean";

export const isProjectExternalSession = (value: unknown): value is ProjectExternalSession =>
  isExternalSession(value) && "taskId" in value && text(value.taskId) && "title" in value && text(value.title) &&
  "issueId" in value && optionalText(value.issueId) && "issueKey" in value && optionalText(value.issueKey);

const outcomeLabels: Record<NonNullable<ExternalSession["outcome"]>, { phase: string; label: string }> = {
  candidate: { phase: "completed", label: "Result collected" },
  question: { phase: "completed", label: "Asked a question" },
  over_budget: { phase: "cancelled", label: "Not started, over budget" },
  refused: { phase: "failed", label: "Could not start" },
  lost: { phase: "failed", label: "Connection lost" },
  agent_failed: { phase: "failed", label: "Agent failed" },
  deadline_passed: { phase: "failed", label: "Time limit reached" },
  invalid_result: { phase: "failed", label: "Result rejected" },
  cancelled: { phase: "cancelled", label: "Cancelled" },
};

export function externalSessionStatus(session: Pick<ExternalSession, "step" | "outcome" | "cleanupIncomplete">) {
  if (session.cleanupIncomplete) return { phase: "failed", label: "Cleanup incomplete" };
  switch (session.step) {
    case "running": return { phase: "running", label: "Running" };
    case "collecting": return { phase: "running", label: "Collecting result" };
    case "cleaning": return { phase: "waiting", label: "Cleaning up" };
    case "released": return session.outcome ? outcomeLabels[session.outcome] : { phase: "completed", label: "Released" };
    default: return { phase: "queued", label: "Starting" };
  }
}

export const followUpLabels: Record<ExternalFollowUp["state"], string> = {
  pending: "Waiting to send",
  sending: "Sending",
  steered: "Delivered",
  late: "Delivered after the agent finished",
  not_delivered: "Not delivered",
  unconfirmed: "Delivery not confirmed",
};

const agents: Record<string, string> = { pi: "Pi" };
export const externalAgentName = (plan: Pick<ExternalAgentPlan, "agent" | "backend">) =>
  `${agents[plan.agent] ?? plan.agent} on ${plan.backend}`;

export const planReservation = (plan: ExternalAgentPlan) =>
  formatNanoUsd(String(BigInt(plan.modelLimitNanoUsd) + BigInt(plan.sandboxLimitNanoUsd)));

export function externalSessionCost(session: ExternalSession) {
  if (session.settled && session.modelCostNanoUsd !== null && session.sandboxCostNanoUsd !== null) {
    return formatNanoUsd(String(BigInt(session.modelCostNanoUsd) + BigInt(session.sandboxCostNanoUsd)));
  }
  const reserved = formatNanoUsd(session.reservedNanoUsd);
  return session.modelCostNanoUsd === null ? `${reserved} reserved` : `${formatNanoUsd(session.modelCostNanoUsd)} of ${reserved}`;
}

export const runsExternally = (sessions: readonly ExternalSession[] | undefined, executionSessionId: string) =>
  sessions?.some(({ id }) => executionSessionId.endsWith(`-implementation-${id}`)) ?? false;

export type InstructionRefusal = { kind: "unsupported"; reason: string } | { kind: "not_running" | "message_pending" };

export function instructionRefusal(session: ExternalSession, sent: readonly ExternalFollowUp[]): InstructionRefusal | undefined {
  const { followUp } = session.capabilities;
  if (session.step !== "running") return { kind: "not_running" };
  if (followUp.support === "unsupported") return { kind: "unsupported", reason: followUp.reason };
  if (sent.some(({ state }) => state === "pending" || state === "sending")) return { kind: "message_pending" };
}
