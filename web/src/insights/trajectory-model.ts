import type { ImplementationAttempt, ImplementationDetail, ImplementationPreparationSpan, ImplementationToolSpan } from "../central-api";

export type TrajectoryRange = Pick<ImplementationAttempt, "startedAtMs" | "finishedAtMs">;

export type TrajectoryStep =
  | (ImplementationPreparationSpan & { kind: "preparation" })
  | (ImplementationToolSpan & { kind: "tool" });

export type TrajectoryAttempt = TrajectoryRange & Pick<ImplementationAttempt, "role" | "sessionId"> & {
  state: ImplementationAttempt["state"] | "running";
  slotId?: string | null;
  retryOf?: string | null;
  steps: TrajectoryStep[];
};

type TrajectorySource = Pick<ImplementationDetail, "implementationSpans" | "activeSessions">;

export function buildTrajectory(detail: TrajectorySource, now: number) {
  const sessions = new Map<string, TrajectoryAttempt>();
  for (const active of detail.activeSessions ?? []) {
    sessions.set(active.sessionId, {
      ...active,
      finishedAtMs: Math.max(active.startedAtMs, now),
      steps: [],
    });
  }
  for (const attempt of detail.implementationSpans ?? []) {
    const steps: TrajectoryStep[] = [
      ...(attempt.preparationSpans ?? []).map((span) => ({ ...span, kind: "preparation" as const })),
      ...(attempt.toolSpans ?? []).map((span) => ({ ...span, kind: "tool" as const })),
    ];
    sessions.set(attempt.sessionId, {
      role: attempt.role,
      sessionId: attempt.sessionId,
      state: attempt.state,
      startedAtMs: attempt.startedAtMs,
      finishedAtMs: attempt.finishedAtMs,
      steps: steps.sort((left, right) => left.startedAtMs - right.startedAtMs),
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
