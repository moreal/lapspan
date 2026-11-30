export const phases = ["queued", "delegated", "reviewed", "completed"] as const;

type Phase = (typeof phases)[number] | "failed" | "error" | "cancelled";

export interface Evidence {
  file: string;
  line: number;
  evidence: string;
}

export interface Finding extends Evidence {
  message: string;
}

export interface SessionUsage {
  source: "fixture";
  currency: "USD";
  modelCalls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
}

export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startedAtMs: number;
  durationMs: number;
}

export interface ToolEvent {
  id: string;
  name: string;
  request: unknown;
  response: unknown;
  ok: boolean;
  span: Span;
}

export interface Session {
  sessionId: string;
  usage?: SessionUsage;
  span?: Span;
  toolEvents?: ToolEvent[];
  messages?: { role: "user" | "assistant" | "tool"; text: string; toolCallId?: string }[];
}

export interface Run {
  kind?: "implementation";
  resultDiff?: string;
  commitSha?: string;
  implementationSummary?: string;
  implementationSessions?: (Session & { profile: string })[];
  implementationReviews?: { focus: string; approved: boolean; reason: string; patchSha256: string }[];
  id: string;
  issueId?: string;
  requirements?: { version: number } | null;
  submittedAtMs?: number;
  startedAtMs?: number;
  finishedAtMs?: number;
  phaseDurationMs?: Partial<Record<"queued" | "delegated" | "reviewed", number>>;
  phase: Phase;
  prompt: string;
  revision: string;
  patchSha256: string;
  error?: string | { message?: string };
  plan?: Session & { actions?: { type: string; profile?: string; scope?: string }[] };
  finalTurn?: Session;
  results?: {
    jobId: string;
    deviceId: string;
    workerId: string;
    attemptId: string;
    result: Session & { report: { profile: string; evidence: Evidence[]; findings: Finding[] } };
  }[];
  review?: { findings: Finding[] };
}

export class RunRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export function errorMessage(error: unknown, fallback: string): string {
  if (typeof error === "string" && error.trim()) return error;
  if (error && typeof error === "object" && "message" in error &&
      typeof error.message === "string" && error.message.trim()) return error.message;
  return fallback;
}

export function isTerminal(phase: Phase): boolean {
  return phase === "completed" || phase === "failed" || phase === "error" || phase === "cancelled";
}

export async function requestRun(path: string, options?: RequestInit): Promise<Run> {
  const response = await fetch(path, options);
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new RunRequestError(errorMessage(data?.error ?? data, `Request failed (${response.status}).`), response.status);
  }
  if (!data || typeof data.id !== "string" || typeof data.prompt !== "string" ||
      typeof data.revision !== "string" || typeof data.patchSha256 !== "string" ||
      ![...phases, "failed", "error", "cancelled"].includes(data.phase)) {
    throw new Error("The review service returned an invalid run.");
  }
  return data;
}
