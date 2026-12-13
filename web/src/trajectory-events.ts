const kinds = ["generation", "tool", "decision", "context", "compaction", "delegation", "recovery"] as const;
const tokens = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;
const counters = [...tokens, "contextTokens", "contextWindow", "beforeTokens", "afterTokens"] as const;
const previews = ["input", "output", "diff", "reason", "nextAction"] as const;
const sessions = ["parentSessionId", "childSessionId", "retryOf"] as const;

export type TrajectoryEvent = {
  kind: typeof kinds[number];
  startedAtMs: number;
  finishedAtMs: number;
  state: "succeeded" | "failed" | "cancelled";
  name?: string;
  requestId?: string;
  model?: string;
} & Partial<Record<typeof counters[number], number>>
  & Partial<Record<typeof previews[number] | typeof sessions[number], string>>;

export type ModelCall = {
  requestId: string;
  model: string;
  provider: string;
  sessionId?: string;
  startedAtMs?: number;
  finishedAtMs?: number;
  state?: TrajectoryEvent["state"];
  costNanoUsd?: string;
} & Partial<Record<typeof tokens[number], number>>;

const natural = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9._:/-]{1,256}$/.test(value);
const session = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9-]{1,160}$/.test(value);

export function projectTrajectory(value: unknown, attempt: { startedAtMs: number; finishedAtMs: number }): TrajectoryEvent[] {
  if (!Array.isArray(value)) return [];
  const events: TrajectoryEvent[] = [];
  for (const raw of value.slice(0, 32)) {
    if (!raw || typeof raw !== "object") continue;
    const kind = kinds.find(name => raw.kind === name);
    const { startedAtMs, finishedAtMs, state } = raw;
    if (!kind || !natural(startedAtMs) || !natural(finishedAtMs) || startedAtMs < attempt.startedAtMs ||
        finishedAtMs < startedAtMs || finishedAtMs > attempt.finishedAtMs ||
        !["succeeded", "failed", "cancelled"].includes(state)) continue;
    const event: TrajectoryEvent = { kind, startedAtMs, finishedAtMs, state };
    for (const key of counters) if (natural(raw[key])) event[key] = raw[key];
    for (const key of sessions) if (session(raw[key])) event[key] = raw[key];
    for (const key of previews) {
      const text = raw[key];
      if (typeof text === "string" && text.length <= 1024 && !text.includes("\0") && Array.from(text).length <= 512) event[key] = text;
    }
    if (typeof raw.name === "string" && /^[A-Za-z0-9._:-]{1,64}$/.test(raw.name)) event.name = raw.name;
    if (identifier(raw.model)) event.model = raw.model;
    if (identifier(raw.requestId)) event.requestId = raw.requestId;
    events.push(event);
  }
  return events;
}

export function projectModelCalls(value: unknown): ModelCall[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 128).flatMap(raw => {
    if (!raw || !identifier(raw.requestId) || !identifier(raw.model) || !identifier(raw.provider)) return [];
    const call: ModelCall = { requestId: raw.requestId, model: raw.model, provider: raw.provider };
    if (["failed", "succeeded", "cancelled"].includes(raw.state)) call.state = raw.state;
    if (session(raw.sessionId)) call.sessionId = raw.sessionId;
    for (const key of tokens) if (natural(raw[key])) call[key] = raw[key];
    if (Number.isFinite(raw.startedAtMs) && Number.isFinite(raw.finishedAtMs) && raw.startedAtMs >= 0 &&
        raw.finishedAtMs >= raw.startedAtMs && raw.finishedAtMs <= 8.64e15) {
      call.startedAtMs = raw.startedAtMs;
      call.finishedAtMs = raw.finishedAtMs;
    }
    if (typeof raw.costNanoUsd === "string" && /^\d{1,40}$/.test(raw.costNanoUsd)) call.costNanoUsd = raw.costNanoUsd;
    return [call];
  });
}
