import type { AttentionItem, NextStep, TaskState, WorkspaceTask } from "./central-api";
import {
  budgetLink, devicesLink, executorSetupLink, experimentLink, implementationLink, researchSessionLink, reviewLink,
} from "./central-routes.ts";

export const workspaceTaskStates: Record<TaskState, string> = {
  queued: "Queued", running: "Running", waiting: "Waiting", succeeded: "Succeeded", failed: "Failed", cancelled: "Cancelled",
};

export function stepLabel(step: NextStep, phase: string) {
  switch (step) {
    case "answer": return "Needs an answer";
    case "raise_budget": return "Needs budget";
    case "fix_runtime": return "Needs runtime setup";
    case "decide_after_failure": return phase === "partial" ? "Partial results, needs a decision" : "Failed, needs a decision";
    case "submit_plan": return "Plan ready to submit";
    case "revise_plan": return "Plan needs changes";
    case "check_cleanup": return "Cleanup incomplete";
  }
}

export const stepPhase = (step: NextStep, phase: string) =>
  step === "check_cleanup" || step === "decide_after_failure" && phase !== "partial" ? "failed" : "waiting";

export function taskStatus(task: Pick<WorkspaceTask, "kind" | "state" | "phase" | "cancelRequested" | "nextStep">) {
  if (task.nextStep) return { phase: stepPhase(task.nextStep, task.phase), label: stepLabel(task.nextStep, task.phase) };
  const active = task.state === "queued" || task.state === "running" || task.state === "waiting";
  if (task.cancelRequested && active) return { phase: task.state, label: "Cancelling" };
  if (task.kind === "review" && task.phase === "partial") return { phase: task.state, label: "Partial results" };
  return { phase: task.state, label: workspaceTaskStates[task.state] };
}

export function attentionDetailLink(item: AttentionItem) {
  switch (item.kind) {
    case "implementation": return implementationLink(item.project, item.issueId, item.id);
    case "review": return reviewLink(item.project, item.issueId, item.id);
    case "research_session": return researchSessionLink(item.project, item.id);
    case "experiment": return experimentLink(item.project, item.id);
  }
}

export function attentionReason(item: AttentionItem) {
  if (item.reason) return item.reason;
  const failed = item.phase === "failed" || item.phase === "partial" || item.phase === "error";
  switch (item.step) {
    case "answer": return "The agent asked a question and is waiting for the answer.";
    case "raise_budget": return failed ? "The project budget has no rate for the configured model." : "The project budget does not cover the next step.";
    case "fix_runtime":
      if (item.kind === "review") return failed ? "The model provider rejected the worker’s credentials." : "No online worker can run the next step.";
      return failed ? "This project has no executor to run the task again." : "The project executor is not ready to pick up this task.";
    case "decide_after_failure":
      return item.phase === "partial" ? "Some reviewers did not finish. Use the partial results or run the review again."
        : "Nothing continues until you run it again or start other work.";
    case "submit_plan": return "The experiment plan has not been submitted for review.";
    case "revise_plan": return "The plan cannot be submitted as it is.";
    case "check_cleanup": return "A cloud session is not confirmed as removed and may still add cost.";
  }
}

export function attentionAction(item: AttentionItem) {
  switch (item.step) {
    case "answer": return undefined;
    case "raise_budget": return { label: "Open budget", href: budgetLink(item.project) };
    case "fix_runtime": return item.kind === "implementation"
      ? { label: "Set up executor", href: executorSetupLink(item.project) }
      : { label: "Set up workers", href: devicesLink(item.project) };
    case "decide_after_failure": return { label: "Review the result", href: attentionDetailLink(item) };
    case "check_cleanup": return { label: "Open cloud session", href: attentionDetailLink(item) };
    case "submit_plan": return { label: "Review and submit", href: attentionDetailLink(item) };
    case "revise_plan": return { label: item.kind === "experiment" ? "Open experiment" : "Revise plan", href: attentionDetailLink(item) };
  }
}
