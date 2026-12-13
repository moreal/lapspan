import type { ImplementationAttempt, ImplementationDetail, ImplementationPreparationSpan } from "../central-api";
import type { ModelCall, TrajectoryEvent } from "../trajectory-events";

export type TrajectoryRange = Pick<ImplementationAttempt, "startedAtMs" | "finishedAtMs">;

type RecordedStep = (ImplementationPreparationSpan & { kind: "preparation" }) | TrajectoryEvent;

export type TrajectoryStep = RecordedStep & { key: string; modelCall?: ModelCall };

export type TrajectoryAttempt = TrajectoryRange & Pick<ImplementationAttempt, "role" | "sessionId"> & {
  state: ImplementationAttempt["state"] | "running";
  slotId?: string | null;
  retryOf?: string | null;
  steps: TrajectoryStep[];
  hasEvents?: boolean;
  truncated?: boolean;
};

type TrajectorySource = Pick<ImplementationDetail, "implementationSpans" | "activeSessions">;

const stepNames: Record<string, string> = {
  checkout: "Prepare checkout",
  apply_review_patch: "Apply patch for review",
  read: "Read",
  write: "Write",
  edit: "Edit",
  command: "Command",
  webfetch: "WebFetch",
  session_retry: "Session retry",
  model_context: "Model context",
  history_bound: "Trim history",
  checkpoint_bound: "Compact checkpoint",
  changes_requested: "Changes requested",
  command_retry: "Retry command",
  approved: "Review approved",
  ready: "Candidate ready",
  delegate: "Delegate implementation",
  ask: "Request input",
  waiting: "Waiting for input",
  swarm: "Delegate with reviewers",
};

export const stepKinds: Record<TrajectoryStep["kind"], string> = {
  preparation: "Preparation",
  generation: "Generation",
  tool: "Tool",
  decision: "Decision",
  context: "Context usage",
  compaction: "Compaction",
  delegation: "Delegation",
  recovery: "Recovery",
};

export function stepTitle(step: TrajectoryStep) {
  const model = step.kind === "generation" ? step.model ?? step.modelCall?.model : undefined;
  if (model) return model;
  return (step.name && Object.hasOwn(stepNames, step.name) ? stepNames[step.name] : step.name) ?? stepKinds[step.kind];
}

function toolKey(span: Pick<TrajectoryEvent, "name" | "startedAtMs" | "finishedAtMs" | "state">) {
  return JSON.stringify([span.name, span.startedAtMs, span.finishedAtMs, span.state]);
}

function buildSteps(
  attempt: Pick<ImplementationAttempt, "sessionId" | "startedAtMs" | "trajectoryEvents" | "preparationSpans" | "toolSpans">,
  retryOf: string | null | undefined,
  calls: ReadonlyMap<string, ModelCall>,
) {
  const events = [...(attempt.trajectoryEvents ?? [])];
  if (retryOf && !events.some(({ kind }) => kind === "recovery")) {
    events.push({
      kind: "recovery", name: "session_retry", retryOf, state: "succeeded",
      startedAtMs: attempt.startedAtMs, finishedAtMs: attempt.startedAtMs,
    });
  }

  const toolMatches = new Map<string, number>();
  for (const event of events) {
    if (event.kind !== "tool") continue;
    const key = toolKey(event);
    toolMatches.set(key, (toolMatches.get(key) ?? 0) + 1);
  }
  const legacyTools = (attempt.toolSpans ?? []).filter((span) => {
    const key = toolKey(span);
    const matches = toolMatches.get(key) ?? 0;
    if (!matches) return true;
    toolMatches.set(key, matches - 1);
    return false;
  });
  const ordered: RecordedStep[] = [
    ...(attempt.preparationSpans ?? []).map((span) => ({ ...span, kind: "preparation" as const })),
    ...events,
    ...legacyTools.map((span) => ({ ...span, kind: "tool" as const })),
  ];
  const occurrences = new Map<string, number>();
  const steps: TrajectoryStep[] = ordered.sort((left, right) => left.startedAtMs - right.startedAtMs).map((step) => {
    const requestId = step.kind === "generation" ? step.requestId : undefined;
    const identity = JSON.stringify([step.kind, requestId ?? step.name, step.startedAtMs, step.finishedAtMs]);
    const index = occurrences.get(identity) ?? 0;
    occurrences.set(identity, index + 1);
    const call = requestId ? calls.get(requestId) : undefined;
    const modelCall = call?.sessionId && call.sessionId !== attempt.sessionId ? undefined : call;
    return { ...step, key: `${identity}:${index}`, modelCall };
  });
  return { steps, hasEvents: events.length > 0 };
}

export function buildTrajectory(detail: TrajectorySource, now: number, modelCalls?: readonly ModelCall[]) {
  const calls = new Map(modelCalls?.map((call) => [call.requestId, call]));
  const sessions = new Map<string, TrajectoryAttempt>();
  for (const active of detail.activeSessions ?? []) {
    const trajectoryEvents = (modelCalls ?? []).flatMap((call): TrajectoryEvent[] => {
      if (call.sessionId !== active.sessionId || !call.state || call.startedAtMs === undefined ||
          call.finishedAtMs === undefined || call.startedAtMs < active.startedAtMs) return [];
      return [{
        kind: "generation", model: call.model, state: call.state, requestId: call.requestId,
        startedAtMs: Math.floor(call.startedAtMs), finishedAtMs: Math.floor(call.finishedAtMs),
      }];
    });
    sessions.set(active.sessionId, {
      ...active,
      finishedAtMs: Math.max(active.startedAtMs, now, ...trajectoryEvents.map(event => event.finishedAtMs)),
      ...buildSteps({ ...active, trajectoryEvents }, active.retryOf, calls),
    });
  }
  for (const attempt of detail.implementationSpans ?? []) {
    const active = sessions.get(attempt.sessionId);
    const retryOf = attempt.retryOf ?? active?.retryOf;
    sessions.set(attempt.sessionId, {
      role: attempt.role,
      sessionId: attempt.sessionId,
      state: attempt.state,
      startedAtMs: attempt.startedAtMs,
      finishedAtMs: attempt.finishedAtMs,
      slotId: attempt.slotId ?? active?.slotId,
      retryOf,
      ...buildSteps(attempt, retryOf, calls),
      truncated: attempt.trajectoryTruncated,
    });
  }

  const attempts = [...sessions.values()].sort((left, right) => left.startedAtMs - right.startedAtMs);
  if (!attempts.length) return;
  const range: TrajectoryRange = {
    startedAtMs: attempts[0].startedAtMs,
    finishedAtMs: attempts.reduce((end, attempt) => Math.max(end, attempt.finishedAtMs), attempts[0].finishedAtMs),
  };
  return { range, attempts: new Map(attempts.map((attempt) => [attempt.sessionId, attempt])) };
}

export function positionSpan(range: TrajectoryRange, span: TrajectoryRange) {
  const duration = range.finishedAtMs - range.startedAtMs;
  if (duration === 0) return { start: 0, width: 0 };
  return {
    start: (span.startedAtMs - range.startedAtMs) / duration,
    width: (span.finishedAtMs - span.startedAtMs) / duration,
  };
}
