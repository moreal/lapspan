import { expect, fn, screen, waitFor, within } from "storybook/test";
import { createSignal } from "solid-js";
import preview from "../../.storybook/preview";
import { ExperimentView } from "./experiment-view";
import type { Arm, EvalSet, ResearchExperiment, Trial } from "./types";

const meta = preview.meta({ title: "Screens/Research experiment" });

const evaluation: EvalSet = {
  id: "pagination",
  name: "Pagination boundaries",
  digest: "a".repeat(64),
  cases: [
    { id: "boundary", input: "List events immediately before a cursor that refers to an existing row." },
    { id: "LAP-195-an-empty-page-with-a-long-evaluation-case-id", input: "Return a final page when the cursor points to the last event." },
  ],
};
const baseline: Arm = {
  id: "baseline", model: "reference-model", skill: "pagination-v2", revision: "project-tree-v3",
  network: "none", memoryMiB: 4096, timeoutMs: 60_000, instructions: "Read the case and propose a pagination change.",
};
const candidate: Arm = { ...baseline, id: "candidate", model: "candidate-model" };

function attempt(caseId: string, arm: Arm, repetition: number, passed: boolean, actual = arm): Trial {
  const isCandidate = arm.model === candidate.model;
  return {
    id: `${caseId}-${arm.id}-${repetition}`, armId: arm.id, caseId, repetition,
    status: passed ? "passed" : "failed", passed,
    reason: passed ? "The cursor was correctly excluded." : "The result included the cursor twice.",
    observation: {
      actual, output: passed ? "Page after cursor has no duplicate." : "Page repeats the cursor.",
      durationMs: isCandidate ? 1_600 : 950, costNanoUsd: isCandidate ? 41_000_000 : 18_000_000,
      events: [
        { name: "Read", kind: "tool", startedAtMs: 100, finishedAtMs: 135,
          input: `Read pagination implementation, repetition ${repetition}.`, parent: "build" },
        ...(isCandidate ? [] : [{ name: "Check boundaries", parent: "build" }]),
        { name: "Propose patch", output: passed ? "Use a strict comparison." : "Use a non-strict comparison.", parent: "build" },
      ],
      complete: true,
      documentDigest: actual.documentDigest,
      sandbox: {
        network: actual.network, workspace: "ephemeral", cpuPercent: 100, memoryBytes: actual.memoryMiB * 1024 * 1024,
        maxProcesses: 128, timeoutMs: actual.timeoutMs, runtimeDigest: "a".repeat(64), modelProvider: "examples",
        modelVersion: "revision-v3", inputDigest: "b".repeat(64), instructionsDigest: "c".repeat(64),
      },
    },
  };
}

const experiment: ResearchExperiment = {
  id: "pagination-model", sessionId: "pagination-session", revision: 3, planDigest: "b".repeat(64), status: "completed",
  plan: {
    question: "Does the candidate handle pagination boundaries?",
    subject: "implementation", evalSetId: evaluation.id, arms: [baseline, candidate], repetitions: 2,
    criteria: "A page excludes the cursor and preserves the expected event order.", capNanoUsd: 1_000_000_000,
  },
  trials: evaluation.cases.flatMap(({ id }, caseIndex) => [1, 2].flatMap(repetition => [
    attempt(id, baseline, repetition, caseIndex === 1), attempt(id, candidate, repetition, caseIndex === 0 || repetition === 2),
  ])),
  finding: {
    decision: "hold", summary: "The candidate improved the boundary case and regressed on the empty page.",
    candidateArmId: candidate.id, evidenceDigest: "c".repeat(64),
  },
};

export const CasesAndTrajectory = meta.story({
  render: () => <ExperimentView experiment={experiment} evalSet={evaluation} pending={false} send={fn()} />,
  play: async ({ canvas, userEvent }) => {
    await expect(canvas.getByText("+25 pp")).toBeVisible();
    await expect(canvas.getByText("$0.236")).toBeVisible();
    const caseId = evaluation.cases[1].id;
    const caseRow = canvas.getByRole("button", { name: `Inspect case ${caseId}` });
    caseRow.focus();
    await userEvent.keyboard("{Enter}");
    const casePicker = canvas.getByRole("combobox", { name: "Case" });
    await expect(casePicker).toHaveValue(caseId);
    await expect(casePicker).toHaveFocus();
    await expect(canvas.getByText("The result included the cursor twice.")).toBeVisible();

    await userEvent.selectOptions(canvas.getByRole("combobox", { name: "Repetition" }), "2");
    await expect(canvas.queryByText("The result included the cursor twice.")).toBeNull();
    const unmatched = canvas.getByRole("button", { name: "Inspect step 2: Check boundaries" });
    unmatched.focus();
    await userEvent.keyboard("{Enter}");
    const inspector = canvas.getByRole("region", { name: "Event inspector" });
    await expect(inspector).toHaveFocus();
    await expect(within(inspector).getByText("No matching event in this trace.")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect(unmatched).toHaveFocus();
    await expect(unmatched).toHaveAttribute("aria-pressed", "false");

    await userEvent.click(canvas.getByRole("button", { name: "Inspect step 1: Read" }));
    await expect(within(canvas.getByRole("region", { name: "Event inspector" }))
      .getAllByText("Read pagination implementation, repetition 2.")).toHaveLength(2);
    await expect(within(canvas.getByRole("region", { name: "Event inspector" }))
      .getAllByText("tool · 35 ms")).toHaveLength(2);
    await userEvent.click(canvas.getByText("Frozen plan"));
    await expect(canvas.getByRole("region", { name: "Frozen conditions" })).toBeVisible();
  },
});

const drift: ResearchExperiment = {
  ...experiment, status: "held", finding: undefined,
  trials: experiment.trials.map((trial, index) => index === 1
    ? attempt(trial.caseId, candidate, trial.repetition, true, { ...candidate, memoryMiB: 2048 })
    : trial),
};

export const ConfigurationDriftOnMobile = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false }, theme: "dark", motion: "reduce" },
  render: () => <ExperimentView experiment={drift} evalSet={evaluation} pending={false} send={fn()} />,
  play: async ({ canvas, canvasElement, userEvent }) => {
    await expect(canvas.getByText("1 trial differs from the frozen condition.")).toBeVisible();
    await userEvent.selectOptions(canvas.getByRole("combobox", { name: "Repetition" }), "2");
    await userEvent.click(canvas.getByRole("button", { name: "Inspect drift" }));
    await expect(canvas.getByRole("combobox", { name: "Repetition" })).toHaveValue("1");
    const changed = within(canvas.getByRole("article", { name: "candidate" }));
    await expect(changed.getByText("On hold")).toBeVisible();
    await expect(changed.getByText("2048 MiB")).toBeVisible();
    await expect(changed.getByText("4096 MiB")).toBeVisible();
    await expect(changed.getByText("CPU limit")).toBeVisible();
    await expect(changed.getByText("128")).toBeVisible();
    await expect(canvas.queryByText("+25 pp")).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: "Inspect step 3: Propose patch" }));
    await expect(canvas.getByRole("region", { name: "Event inspector" })).toHaveFocus();
    const outcomes = canvas.getByRole("region", { name: "Verified pass rates by case" });
    await expect(outcomes.scrollWidth).toBe(outcomes.clientWidth);
    const root = canvasElement.ownerDocument.documentElement;
    await expect(root.scrollWidth).toBe(root.clientWidth);
  },
});

const documentDigest = "d".repeat(64);
const openBaseline: Arm = { ...baseline, id: "allowlisted-baseline", network: "allowlisted", documentDigest };
const openCandidate: Arm = { ...candidate, id: "allowlisted-candidate", network: "allowlisted", documentDigest };
const crossedArms = [baseline, candidate, openBaseline, openCandidate];
const crossedExperiment: ResearchExperiment = {
  ...experiment, id: "pagination-network", finding: undefined,
  plan: { ...experiment.plan, arms: crossedArms, repetitions: 1 },
  trials: evaluation.cases.flatMap(({ id }) => crossedArms.map((arm, index) => attempt(id, arm, 1, index === 1 || index === 2))),
};

export const CrossedConditions = meta.story({
  render: () => <ExperimentView experiment={crossedExperiment} evalSet={evaluation} pending={false} send={fn()} />,
  play: async ({ canvas, userEvent }) => {
    await expect(canvas.getByText("+100 pp")).toBeVisible();
    await expect(canvas.getByText("-100 pp")).toBeVisible();
    await expect(canvas.getByText("-200 pp")).toBeVisible();
    await userEvent.selectOptions(canvas.getByRole("combobox", { name: "Second trajectory" }), "3");
    const trajectory = within(canvas.getByRole("region", { name: "Ordered execution events" }));
    await expect(trajectory.getByRole("columnheader", { name: openCandidate.id })).toBeVisible();
  },
});

const repositoryDigest = "f".repeat(64);
const revision = "1".repeat(40);
const pinnedBaseline: Arm = { ...baseline, repositoryDigest, revision };
const pinnedCandidate: Arm = { ...openCandidate, repositoryDigest, revision };
const pinnedArms = [pinnedBaseline, pinnedCandidate];
const pinnedExperiment: ResearchExperiment = {
  ...experiment, id: "pagination-checkout", finding: undefined,
  plan: { ...experiment.plan, arms: pinnedArms },
  trials: evaluation.cases.flatMap(({ id }) => [1, 2].flatMap(repetition => pinnedArms.map((arm, index) => {
    const checked = attempt(id, arm, repetition, index === 0);
    checked.observation!.repository = {
      digest: repositoryDigest, revision: index === 1 && repetition === 2 ? "2".repeat(40) : revision,
      build: { exitCode: 0, output: "Built the pinned repository." },
      test: { exitCode: index, output: index === 0 ? "All pagination tests passed." : "Pagination test failed." },
    };
    return checked;
  }))),
};

export const PinnedExecutionEvidence = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false }, theme: "dark", motion: "reduce" },
  render: () => <ExperimentView experiment={pinnedExperiment} evalSet={evaluation} pending={false} send={fn()} />,
  play: async ({ canvas, canvasElement, userEvent }) => {
    const condition = within(canvas.getByRole("article", { name: pinnedCandidate.id }));
    await userEvent.click(condition.getByText("Repository and network evidence"));
    const evidence = within(condition.getByRole("region", { name: `Execution readback for ${pinnedCandidate.id}` }));
    await expect(evidence.getAllByText(repositoryDigest)).toHaveLength(2);
    await expect(evidence.getAllByText(documentDigest)).toHaveLength(2);
    await expect(evidence.getAllByText(revision)).toHaveLength(2);
    await expect(condition.getByText("Exit 1")).toBeVisible();
    await userEvent.click(condition.getByText("Test output"));
    await expect(condition.getByText("Pagination test failed.")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Inspect drift" }));
    await expect(canvas.getByRole("combobox", { name: "Repetition" })).toHaveValue("2");
    await expect(evidence.getByText("2".repeat(40))).toBeVisible();
    await expect(evidence.getByText("Changed")).toBeVisible();
    const root = canvasElement.ownerDocument.documentElement;
    await expect(root.scrollWidth).toBe(root.clientWidth);
  },
});

const rollback = fn();
const appliedVersion = `${experiment.planDigest}/${candidate.id}`;
const adoption: ResearchExperiment = {
  ...experiment, appliedVersion,
  plan: { ...experiment.plan, subject: "loop" },
  finding: {
    decision: "adopt", summary: "The independent review approved the candidate.", candidateArmId: candidate.id, evidenceDigest: "c".repeat(64),
  },
};

export const ActiveLoopRollback = meta.story({
  render: () => {
    const [current, setCurrent] = createSignal(adoption);
    return <ExperimentView experiment={current()} evalSet={evaluation} activeLoopVersion={current().appliedVersion} pending={false}
      send={command => {
        rollback(command);
        if (command.kind === "rollback") setCurrent({ ...adoption, status: "rolled_back", appliedVersion: undefined });
      }} />;
  },
  play: async ({ canvas, userEvent }) => {
    rollback.mockClear();
    await expect(canvas.getByText("Adopt")).toBeVisible();
    await expect(canvas.getByText("Active Loop version")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Roll back Loop" }));
    const dialog = within(screen.getByRole("dialog", { name: "Roll back Loop" }));
    await waitFor(() => expect(dialog.getByText("Restore the built-in Loop as the active version?")).toBeVisible());
    await userEvent.click(dialog.getByRole("button", { name: "Roll back Loop" }));
    await expect(rollback).toHaveBeenCalledWith({ kind: "rollback", experimentId: experiment.id });
    await waitFor(() => {
      const result = canvas.getByText("Rolled back to the built-in Loop.");
      expect(result).toBeVisible();
      expect(result.closest('[aria-hidden="true"]')).toBeNull();
    });
    await expect(canvas.queryByRole("button", { name: "Roll back Loop" })).toBeNull();
  },
});

export const AdoptedWithoutActivation = meta.story({
  render: () => <ExperimentView
    experiment={{ ...adoption, appliedVersion: undefined, plan: experiment.plan }}
    evalSet={evaluation} pending={false} send={fn()} />,
  play: async ({ canvas }) => {
    await expect(canvas.getByText("Adopt")).toBeVisible();
    await expect(canvas.getByText("Adoption recorded. Activation receipt unavailable.")).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Roll back Loop" })).toBeNull();
  },
});

export const WaitingForTrials = meta.story({
  render: () => <ExperimentView experiment={{ ...experiment, status: "queued", trials: [], finding: undefined }}
    evalSet={evaluation} pending={false} send={fn()} />,
  play: async ({ canvas }) => {
    await expect(canvas.getByText("No review decision recorded.")).toBeVisible();
    await expect(canvas.getByText("No trajectory events recorded for these trials.")).toBeVisible();
    await expect(canvas.getAllByText("Trial unavailable")).toHaveLength(2);
  },
});
