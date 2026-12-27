
export const concepts = {
  workspace: { parent: null },
  project: { parent: "workspace" },
  issue: { parent: "project", place: "issues" },
  implementation: { parent: "issue", place: "tasks", uses: ["executor", "budget"] },
  review: { parent: "issue", place: "tasks", uses: ["device", "budget"] },
  attempt: { parent: "implementation", place: "tasks" },
  event: { parent: "attempt", place: "tasks" },
  cloud_session: { parent: "attempt", place: "tasks", uses: ["executor", "budget"], proposed: true },
  task_group: { parent: "workspace", place: "tasks", uses: ["implementation"] },
  analysis: { parent: "project", place: "analysis", uses: ["implementation", "budget"] },
  research_session: { parent: "project", place: "research" },
  experiment: { parent: "research_session", place: "research", uses: ["device", "budget"] },
  executor: { parent: "project", place: "runtime" },
  device: { parent: "project", place: "runtime" },
  budget: { parent: "project", place: "budget" },
  issue_template: { parent: "project", place: "templates", uses: ["issue"] },
};

const bool = [false, true];
const next = (who, step, at) => ({ who, step, at });
const nobody = next("nobody", "none", null);
const system = step => next("system", step, null);

const unless = (...rules) => rules.find(([blocked]) => blocked)?.[1] ?? null;

const taskTerminal = ["completed", "failed", "error", "cancelled"];
const reviewRunning = ["planning", "reviewing", "synthesizing"];
const experimentRunning = ["queued", "running", "evaluating"];

const taskState = phase => ({
  queued: "Queued", delegated: "Running", reviewed: "Running", waiting: "Waiting",
  completed: "Succeeded", failed: "Failed", error: "Failed", cancelled: "Cancelled",
  planning: "Queued", reviewing: "Running", synthesizing: "Running", cancelling: "Running", partial: "Succeeded",
})[phase];

export const subjects = {
  issue: {
    title: "Issue",
    fields: {
      status: ["backlog", "todo", "in_progress", "done", "canceled"],
      duplicate: bool, hasDuplicates: bool, archived: bool, executorConfigured: bool,
    },
    valid: s => !(s.duplicate && (s.hasDuplicates || s.status !== "canceled")),
    next: () => nobody,
    currentLabel: s => s.status,
    actions: {
      change_status: {
        refusal: s => unless([s.duplicate, "duplicate"]),
        source: "central/src/workspace/issue_triage.rs",
      },
      archive: { refusal: s => unless([s.archived, "already_archived"]), source: "central/src/workspace/issue_archive.rs" },
      restore: { refusal: s => unless([!s.archived, "not_archived"]), source: "central/src/workspace/issue_archive.rs" },
      mark_duplicate: {
        refusal: s => unless([s.hasDuplicates, "has_duplicates"]),
        source: "central/src/workspace/issue_duplicates.rs",
      },
      submit_implementation: {
        refusal: s => unless([s.duplicate, "duplicate"], [!s.executorConfigured, "executor_missing"]),
        source: "central/src/workspace.rs:lock_issue_for_new_work",
      },
      submit_review: {
        refusal: s => unless([s.duplicate, "duplicate"]),
        source: "central/src/workspace.rs:lock_issue_for_new_work",
      },
    },
  },

  implementation: {
    title: "Implementation task",
    fields: {
      phase: ["queued", "delegated", "reviewed", "waiting", "completed", "failed", "error", "cancelled"],
      cancelRequested: bool,
      queue: ["n/a", "prerequisites", "capacity", "executor", "assigned"],
      wait: ["n/a", "question", "answered", "budget"],
      mayHaveApplied: bool,
      lineageApplied: bool,
      followedUp: bool,
      grouped: bool,
      duplicate: bool,
      executorConfigured: bool,
    },
    valid: s => (s.queue !== "n/a") === (s.phase === "queued") && (s.wait !== "n/a") === (s.phase === "waiting") &&
      !(s.cancelRequested && taskTerminal.includes(s.phase)) &&
      !(s.cancelRequested && s.phase === "queued" && s.queue !== "assigned") &&
      !(s.mayHaveApplied && !taskTerminal.includes(s.phase)) &&
      !(s.phase === "completed" && !s.mayHaveApplied) &&
      !(s.lineageApplied && (!["failed", "error"].includes(s.phase) || s.grouped)) &&
      !(s.mayHaveApplied && s.lineageApplied) &&
      !(s.followedUp && !["failed", "error"].includes(s.phase)) && !(s.lineageApplied && !s.followedUp),
    next: s => {
      if (s.cancelRequested) return system("cancelling");
      if (s.wait === "question") return next("person", "answer", "implementation");
      if (s.wait === "budget") return next("person", "raise_budget", "budget");
      if (s.queue === "executor") return next("person", "fix_runtime", "executor");
      if (s.phase === "queued") return system("waiting_to_start");
      if (s.phase === "waiting") return system("resuming");
      if (["failed", "error"].includes(s.phase)) {
        if (s.duplicate || s.followedUp) return nobody;
        return s.executorConfigured ? next("person", "decide_after_failure", "implementation") : next("person", "fix_runtime", "executor");
      }
      return taskTerminal.includes(s.phase) ? nobody : system("running");
    },
    currentLabel: s => s.wait === "question" && !s.cancelRequested ? "Answer needed"
      : s.cancelRequested ? "Cancelling" : taskState(s.phase),
    actions: {
      answer: {
        refusal: s => unless([s.wait !== "question", "no_open_question"], [s.cancelRequested, "cancelling"]),
        source: "central/src/implementation_tasks.rs:answer",
      },
      cancel: {
        refusal: s => unless([taskTerminal.includes(s.phase), "finished"], [s.phase === "reviewed", "applying_result"],
          [s.cancelRequested, "cancelling"]),
        source: "central/src/implementation_tasks.rs:cancellable",
      },
      rerun: {
        refusal: s => unless([!["failed", "error"].includes(s.phase), "not_failed"], [s.grouped, "grouped"],
          [s.mayHaveApplied || s.lineageApplied, "may_have_applied"], [s.duplicate, "duplicate"],
          [!s.executorConfigured, "executor_missing"]),
        currentButton: s => ["failed", "error"].includes(s.phase) && !s.grouped && !s.mayHaveApplied && !s.lineageApplied && !s.duplicate,
        source: "central/src/implementation_tasks/retries.rs",
      },
      follow_up: {
        refusal: s => unless([!taskTerminal.includes(s.phase), "not_finished"], [s.duplicate, "duplicate"],
          [!s.executorConfigured, "executor_missing"]),
        currentButton: s => taskTerminal.includes(s.phase) && !s.duplicate,
        opensForm: true,
        source: "central/src/implementation_tasks.rs:follow_up_context",
      },
    },
  },

  review: {
    title: "Review task",
    fields: {
      phase: ["planning", "waiting", "reviewing", "synthesizing", "cancelling", "completed", "partial", "failed", "cancelled"],
      blockedBy: ["n/a", "none", "workers", "capacity", "budget"],
      modelFailure: ["n/a", "none", "rate_missing", "worker_model"],
      cleanup: ["n/a", "unconfirmed", "done"],
      followedUp: bool,
      linked: bool,
      duplicate: bool,
    },
    valid: s => (s.blockedBy !== "n/a") === reviewRunning.includes(s.phase) &&
      (s.modelFailure !== "n/a") === ["failed", "partial"].includes(s.phase) &&
      (s.cleanup !== "n/a") === (s.phase === "cancelled") && !(s.followedUp && !["failed", "partial"].includes(s.phase)),
    next: s => {
      if (s.phase === "waiting") return next("person", "answer", "review");
      if (s.blockedBy === "workers") return next("person", "fix_runtime", "device");
      if (s.blockedBy === "budget") return next("person", "raise_budget", "budget");
      if (["failed", "partial"].includes(s.phase)) {
        if (s.duplicate || s.followedUp || s.linked) return nobody;
        if (s.modelFailure === "rate_missing") return next("person", "raise_budget", "budget");
        if (s.modelFailure === "worker_model") return next("person", "fix_runtime", "device");
        return next("person", "decide_after_failure", "review");
      }
      if (s.phase === "cancelling" || s.cleanup === "unconfirmed") return system("cancelling");
      if (reviewRunning.includes(s.phase)) return system("running");
      return nobody;
    },
    currentLabel: s => s.phase === "waiting" ? "Answer needed" : s.phase === "cancelling" ? "Cancelling"
      : s.phase === "partial" ? "Partial results" : taskState(s.phase),
    actions: {
      answer: { refusal: s => unless([s.phase !== "waiting", "no_open_question"]), source: "central/src/reviews/questions.rs:answer" },
      cancel: {
        refusal: s => unless([s.phase === "cancelling", "cancelling"],
          [!["waiting", ...reviewRunning].includes(s.phase), "finished"]),
        source: "central/src/reviews.rs:begin_cancellation",
      },
      rerun: {
        refusal: s => unless([!["failed", "partial"].includes(s.phase), "not_failed"], [s.linked, "part_of_implementation"],
          [s.duplicate, "duplicate"]),
        source: "central/src/reviews.rs:retry",
      },
    },
  },

  research_session: {
    title: "Research session",
    fields: {
      status: ["proposing", "draft", "reviewing", "held", "registered"],
      hasPlan: bool,
      overLimit: bool,
      alreadyReviewed: bool,
    },
    valid: s => !(!s.hasPlan && (s.overLimit || s.alreadyReviewed || ["reviewing", "registered"].includes(s.status))) &&
      !(["reviewing", "registered"].includes(s.status) && (s.overLimit || !s.alreadyReviewed)) &&
      !(s.status === "draft" && s.alreadyReviewed),
    next: s => {
      if (["proposing", "reviewing"].includes(s.status)) return system("running");
      if (s.status === "registered") return nobody;
      if (!s.hasPlan || s.overLimit || s.alreadyReviewed) return next("person", "revise_plan", "research_session");
      return next("person", "submit_plan", "research_session");
    },
    currentLabel: s => s.status,
    actions: {
      message: {
        refusal: s => unless([s.status === "reviewing", "reviewing"]),
        currentButton: s => !["proposing", "reviewing"].includes(s.status),
        source: "central/src/research.rs:Command::Turn",
      },
      save_plan: { refusal: () => null, currentButton: s => s.status !== "reviewing", source: "central/src/research.rs:Command::Plan" },
      submit_plan: {
        refusal: s => unless([!s.hasPlan, "no_plan"], [["reviewing", "registered"].includes(s.status), "already_submitted"],
          [s.status === "proposing", "proposing"], [s.alreadyReviewed, "already_reviewed"], [s.overLimit, "over_limit"]),
        currentButton: s => s.hasPlan && ["draft", "held"].includes(s.status) && !s.overLimit,
        source: "central/src/research.rs:review",
      },
    },
  },

  experiment: {
    title: "Experiment",
    fields: {
      status: ["queued", "running", "evaluating", "completed", "held", "cancelled", "rolled_back"],
      applied: ["none", "active", "superseded"],
      followedUp: bool,
    },
    valid: s => (s.applied === "none" || s.status === "completed") && !(s.followedUp && s.status !== "held"),
    next: s => experimentRunning.includes(s.status) ? system("running")
      : s.status === "held" && !s.followedUp ? next("person", "revise_plan", "research_session") : nobody,
    currentLabel: s => s.status,
    actions: {
      cancel: { refusal: s => unless([!experimentRunning.includes(s.status), "finished"]), source: "central/src/research.rs:Command::Cancel" },
      rollback: { refusal: s => unless([s.applied !== "active", "not_active"]), source: "central/src/research.rs:Command::Rollback" },
    },
  },

  executor: {
    title: "Project executor",
    shownOnlyOnRuntime: true,
    fields: { connection: ["unconfigured", "awaiting_connection", "online", "stale"], modelCheck: ["none", "passed", "failed"] },
    valid: s => s.connection !== "unconfigured" || s.modelCheck === "none",
    next: s => s.connection !== "online" || s.modelCheck === "failed" ? next("person", "fix_runtime", "executor") : nobody,
    currentLabel: s => ({ unconfigured: "Not configured", awaiting_connection: "Waiting for first poll", online: "Connected", stale: "No recent poll" })[s.connection],
    actions: {},
  },

  cloud_session: {
    title: "Cloud session",
    proposed: true,
    fields: {
      step: ["preparing", "running", "collecting", "releasing", "released"],
      goal: ["run", "cancel"],
      supportsFollowUp: bool,
      pendingAction: bool,
      cleanupOverdue: bool,
    },
    valid: s => !(s.cleanupOverdue && s.step !== "releasing") && !(s.goal === "cancel" && s.step === "collecting") &&
      !(s.pendingAction && (s.goal === "cancel" || ["releasing", "released"].includes(s.step))),
    next: s => s.cleanupOverdue ? next("person", "check_cleanup", "implementation")
      : s.step === "released" ? nobody : system(s.goal === "cancel" ? "cancelling" : "running"),
    actions: {
      follow_up_message: {
        refusal: s => unless([!s.supportsFollowUp, "unsupported"], [s.goal === "cancel", "cancelling"],
          [s.step !== "running", "not_running"], [s.pendingAction, "message_pending"]),
        source: "central/EXTERNAL-AGENTS.md",
      },
    },
  },
};

