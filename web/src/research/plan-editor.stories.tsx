import { createSignal } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { expect, screen, waitFor, within } from "storybook/test";
import preview from "../../.storybook/preview";
import { ActionButton } from "../ui";
import { EvalSetDialog } from "./eval-set";
import { PlanEditor } from "./plan-editor";
import type { Arm, EvalSet, Plan } from "./types";

const baseline: Arm = { id: "baseline", model: "model-v1", revision: "source-v1", skill: "skill-v1", instructions: "Return the requested value.", network: "none", memoryMiB: 1024, timeoutMs: 60_000 };
const planFixture: Plan = { subject: "implementation", question: "Does the newer model preserve order?", criteria: "Match the expected order.",
  evalSetId: "pagination", arms: [baseline, { ...baseline, id: "comparison-1", model: "model-v2" }], repetitions: 2, capNanoUsd: 500_000_000 };
const evalSetFixture: EvalSet = { id: "pagination", name: "Pagination", digest: "d".repeat(64), cases: [{ id: "cursor", input: "Read after cursor C." }] };

const meta = preview.meta({ title: "Screens/Research plan editing" });

export const CreateEvaluationSet = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false } },
  render: () => {
    const [dialog, setDialog] = createSignal(false);
    const [sets, setSets] = createSignal<EvalSet[]>([]);
    return <>
      <PlanEditor subject="implementation" revision={0} evalSets={sets()} onSave={async () => true} onOpenEvalSets={() => setDialog(true)} />
      <EvalSetDialog open={dialog()} evalSets={sets()} onOpenChange={setDialog} loadSource={async (id) => {
        if (id !== "run-1") throw new Error("Source run unavailable.");
        return { id: "source-case", sourceRun: "run-1", input: "Read the first page.", snapshot: "Frozen source text" };
      }} onCreate={async (command) => {
        await expect(command.cases.map(({ expected }) => expected)).toEqual(["result"]);
        await expect(command.cases[0]).toMatchObject({ input: "Return the first page.", sourceRun: "run-1", snapshot: "Frozen source text" });
        setSets([{ id: "pagination", name: command.name, digest: "e".repeat(64), cases: command.cases.map(({ id, input, sourceRun, snapshot }) => ({ id, input, sourceRun, snapshot })) }]);
        return true;
      }} />
    </>;
  },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Draft plan" }));
    const question = canvas.getByRole("textbox", { name: "Research question" });
    await userEvent.type(question, "Which model preserves order?");
    const opener = canvas.getByRole("button", { name: "Evaluation sets" });
    await userEvent.click(opener);
    const dialog = await screen.findByRole("dialog", { name: "Evaluation sets" });
    const fields = within(dialog);
    await userEvent.click(fields.getByRole("button", { name: "New evaluation set" }));
    await userEvent.type(fields.getByRole("textbox", { name: "Evaluation set name" }), "Pagination holdout");
    await userEvent.click(fields.getByRole("button", { name: "Add case" }));
    await expect(within(fields.getByRole("region", { name: "Case 2" })).getByRole("textbox", { name: "Case ID" })).toHaveFocus();
    await userEvent.click(fields.getByRole("button", { name: "Remove case 2" }));
    await userEvent.click(fields.getByText("Source evidence"));
    const runId = fields.getByRole("textbox", { name: "Source run ID" });
    await userEvent.type(runId, "missing");
    const loadSource = fields.getByRole("button", { name: "Load source run" });
    await userEvent.click(loadSource);
    await expect(await fields.findByRole("alert")).toHaveTextContent("Source run unavailable.");
    await userEvent.clear(runId);
    await userEvent.type(runId, "run-1");
    await userEvent.click(loadSource);
    await expect(await fields.findByText("Read the first page.")).toBeVisible();
    await userEvent.click(fields.getByRole("button", { name: "Use source evidence" }));
    const input = fields.getByRole("textbox", { name: "Input" });
    await expect(input).toHaveValue("Read the first page.");
    await userEvent.clear(input);
    await userEvent.type(input, "Return the first page.");
    await userEvent.type(fields.getByRole("textbox", { name: "Expected output" }), "result");
    await userEvent.click(fields.getByRole("button", { name: "Create evaluation set" }));
    await expect(await fields.findByRole("status")).toHaveTextContent("Evaluation set created.");
    await userEvent.click(fields.getByText("Pagination holdout · 1 case"));
    await userEvent.click(fields.getByText("case-1", { exact: true }));
    await expect(fields.getByText("Return the first page.")).toBeVisible();
    await expect(fields.getByText("run-1")).toBeVisible();
    await expect(fields.queryByText("result", { exact: true })).toBeNull();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(opener).toHaveFocus());
    await expect(question).toHaveValue("Which model preserves order?");
    await userEvent.selectOptions(canvas.getByRole("combobox", { name: "Evaluation set" }), "pagination");
    await expect(canvas.getByText("2 planned trials")).toBeVisible();
  },
});

export const EditPlan = meta.story({
  globals: { viewport: { value: "desktop1440", isRotated: false } },
  render: () => {
    const [revision, setRevision] = createSignal(3);
    const [plan, setPlan] = createStore({ ...planFixture, arms: planFixture.arms.map((arm) => ({ ...arm })) });
    return <>
      <PlanEditor subject="implementation" revision={revision()} plan={plan} evalSets={[evalSetFixture]} onOpenEvalSets={() => {}}
        onSave={async (draft, expectedRevision) => {
          await expect(expectedRevision).toBe(revision());
          const comparison = draft.arms.at(-1);
          await expect(comparison?.documentDigest).toBe(comparison?.network === "allowlisted" ? "b".repeat(64) : undefined);
          setPlan(reconcile(draft));
          setRevision((value) => value + 1);
          return true;
        }} />
      <ActionButton onClick={() => {
        setPlan(reconcile({ ...plan, question: "Does the new plan keep the cursor?", arms: [baseline,
          { ...baseline, id: "comparison-1", model: "model-v3" }] }));
        setRevision((value) => value + 1);
      }}>Receive a newer plan</ActionButton>
      <output>{plan.arms.at(-1)?.network} · {plan.repetitions} repetitions saved</output>
    </>;
  },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Edit plan" }));
    const repetitions = canvas.getByRole("spinbutton", { name: "Repetitions per case and arm" });
    await userEvent.clear(repetitions);
    await userEvent.type(repetitions, "3");
    await expect(canvas.getByText("6 planned trials")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Receive a newer plan" }));
    await expect(canvas.getByRole("alert")).toHaveTextContent("A newer plan revision is available");
    await expect(canvas.getByRole("button", { name: "Save plan" })).toBeDisabled();
    await expect(repetitions).toHaveValue(3);
    const comparison = within(canvas.getByRole("region", { name: "Comparison 1" }));
    await userEvent.click(comparison.getByText("Comparison 1 · comparison-1"));
    await expect(comparison.getByRole("textbox", { name: "Model" })).toHaveValue("model-v2");
    await userEvent.click(canvas.getByRole("button", { name: "Discard edits and load latest plan" }));
    await expect(canvas.getByRole("textbox", { name: "Research question" })).toHaveValue("Does the new plan keep the cursor?");
    await expect(comparison.getByRole("textbox", { name: "Model" })).toHaveValue("model-v3");
    await userEvent.clear(repetitions);
    await userEvent.type(repetitions, "3");
    await userEvent.selectOptions(comparison.getByRole("combobox", { name: "Network" }), "allowlisted");
    await expect(canvas.getByText("Model · Network")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Save plan" }));
    await expect(canvas.getByRole("alert")).toHaveTextContent("document digest");
    await userEvent.type(comparison.getByRole("textbox", { name: "Pinned document digest" }), "b".repeat(64));
    await expect(canvas.getByText("Model · Network · Pinned document")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Save plan" }));
    await expect(canvas.getByText("allowlisted · 3 repetitions saved")).toBeVisible();
    const edit = canvas.getByRole("button", { name: "Edit plan" });
    await expect(edit).toHaveFocus();
    await userEvent.click(edit);
    const reopened = within(canvas.getByRole("region", { name: "Comparison 1" }));
    await userEvent.click(reopened.getByText("Comparison 1 · comparison-1"));
    await expect(reopened.getByRole("textbox", { name: "Pinned document digest" })).toHaveValue("b".repeat(64));
    await userEvent.selectOptions(reopened.getByRole("combobox", { name: "Network" }), "none");
    await expect(reopened.queryByRole("textbox", { name: "Pinned document digest" })).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: "Save plan" }));
    await expect(canvas.getByText("none · 3 repetitions saved")).toBeVisible();
  },
});

export const ManagedRepository = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false } },
  render: () => {
    const [plan, setPlan] = createSignal<Plan>({ ...planFixture, arms: planFixture.arms.map((arm) => ({ ...arm, revision: "a".repeat(40) })) });
    return <PlanEditor subject="implementation" revision={3} plan={plan()} evalSets={[evalSetFixture]} onOpenEvalSets={() => {}}
      onSave={async (draft) => {
        await expect(draft.arms.map((arm) => arm.repositoryDigest)).toEqual(["c".repeat(64), "d".repeat(64)]);
        await expect(draft.arms.some((arm) => arm.snapshot !== undefined)).toBe(false);
        setPlan(draft);
        return true;
      }} />;
  },
  play: async ({ canvas, userEvent }) => {
    const editPlan = () => canvas.getByRole("button", { name: "Edit plan" });
    await userEvent.click(editPlan());
    const baselineFields = within(canvas.getByRole("region", { name: "Baseline" }));
    const comparison = within(canvas.getByRole("region", { name: "Comparison 1" }));
    await userEvent.click(baselineFields.getByText("Baseline · baseline"));
    await userEvent.selectOptions(baselineFields.getByRole("combobox", { name: "Source" }), "repository");
    await userEvent.type(baselineFields.getByRole("textbox", { name: "Managed repository digest" }), "c".repeat(64));
    await userEvent.click(comparison.getByText("Comparison 1 · comparison-1"));
    await userEvent.selectOptions(comparison.getByRole("combobox", { name: "Source" }), "repository");
    const revision = comparison.getByRole("textbox", { name: "Git commit" });
    await userEvent.clear(revision);
    await userEvent.type(revision, "b".repeat(40));
    await userEvent.type(comparison.getByRole("textbox", { name: "Managed repository digest" }), "d".repeat(64));
    await userEvent.click(canvas.getByRole("button", { name: "Save plan" }));
    await expect(editPlan()).toHaveFocus();
    await userEvent.click(editPlan());
    const reopened = within(canvas.getByRole("region", { name: "Comparison 1" }));
    await userEvent.click(reopened.getByText("Comparison 1 · comparison-1"));
    await expect(reopened.getByRole("textbox", { name: "Managed repository digest" })).toHaveValue("d".repeat(64));
  },
});
