import type { NextStep } from "../central-api";
import { stepLabel } from "../next-step.ts";
import type { ResearchSession, ResearchState, Subject } from "./types";

export const subjectNames: Record<Subject, string> = {
  implementation: "Implementation",
  reviewer: "Reviewer",
  loop: "Loop",
};

export const researchStatuses = {
  draft: { label: "Draft", tone: "neutral" },
  proposing: { label: "Preparing proposal", tone: "info" },
  reviewing: { label: "In review", tone: "info" },
  held: { label: "On hold", tone: "waiting" },
  registered: { label: "Registered", tone: "success" },
  queued: { label: "Queued", tone: "waiting" },
  running: { label: "Running", tone: "info" },
  evaluating: { label: "Evaluating", tone: "info" },
  completed: { label: "Completed", tone: "success" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  rolled_back: { label: "Rolled back", tone: "neutral" },
} as const;

export function researchStatus(status: string, step?: NextStep) {
  if (step) return { label: stepLabel(step, status), tone: "waiting" as const };
  return researchStatuses[status as keyof typeof researchStatuses] ?? { label: status, tone: "neutral" as const };
}

export function planSummary(session: ResearchSession, state: ResearchState) {
  const plan = session.plan;
  const evalSet = state.evalSets.find((item) => item.id === plan?.evalSetId);
  const experiment = session.digest ? state.experiments.find((item) =>
    item.sessionId === session.id && item.revision === session.revision && item.planDigest === session.digest) : undefined;
  return {
    evalSet,
    experiment,
    trialCount: evalSet && plan ? evalSet.cases.length * plan.arms.length * plan.repetitions : undefined,
    overLimit: plan !== undefined && plan.capNanoUsd > state.capNanoUsd,
  };
}

export function priorPlanRevisions(session: ResearchSession, state: Pick<ResearchState, "revisions">) {
  return (state.revisions ?? []).filter((item) => item.sessionId === session.id && item.revision < session.revision)
    .sort((first, second) => second.revision - first.revision);
}

export function researchUpdates(state: ResearchState) {
  const sessions = state.sessions.filter((session) => session.status === "held" ||
    session.status === "draft" && session.plan);
  return [
    ...sessions.slice().reverse().map((session) => ({
      kind: "session" as const,
      id: session.id,
      title: session.title,
      status: researchStatus(session.status, state.nextSteps[session.id]).label,
      detail: session.reason,
    })),
    ...state.experiments.slice().reverse().map((experiment) => ({
      kind: "experiment" as const,
      id: experiment.id,
      title: experiment.plan?.question ?? experiment.id,
      status: experiment.appliedVersion === state.activeLoopVersion && experiment.appliedVersion
        ? "Current Loop version"
        : experiment.appliedVersion ? "Previously activated" : researchStatus(experiment.status, state.nextSteps[experiment.id]).label,
      detail: experiment.finding?.summary,
    })),
  ];
}
