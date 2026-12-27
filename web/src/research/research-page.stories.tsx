import { createSignal } from "solid-js";
import { expect, screen, waitFor, within } from "storybook/test";
import preview from "../../.storybook/preview";
import { RunRequestError } from "../api";
import { researchSessionLink, workspaceRoute } from "../central-routes";
import { ResearchPage } from "./research-page";
import type { Plan, ResearchCommand, ResearchSession, ResearchState } from "./types";

const project = "pagination";
const sessionId = "review-comparison";
const digest = "b".repeat(64);
const baseline = {
  id: "baseline", model: "baseline-v1", skill: "pagination-v1", revision: "a".repeat(64),
  instructions: "Check the page boundary.", network: "none", memoryMiB: 1024, timeoutMs: 60_000,
} as const;
const plan: Plan = {
  question: "Does checking the cursor boundary reduce missed errors?",
  subject: "reviewer", evalSetId: "cursor-holdout",
  arms: [baseline, { ...baseline, id: "candidate", model: "candidate-v2" }],
  repetitions: 2, criteria: "Detect both cursor faults without flagging the valid page.", capNanoUsd: 10_000_000_000,
};
const originalSession: ResearchSession = {
  id: sessionId, title: "Cursor review", subject: "reviewer", plan, revision: 1, digest, status: "draft",
  turns: [{ id: "first", role: "loop", atMs: 1_797_000_000_000, text: "One cursor fault escaped the original review. I propose testing it on a fresh holdout." }],
};
const start: ResearchState = {
  sessions: [originalSession], experiments: [], autoRegister: false, capNanoUsd: 100_000_000_000, nextSteps: { [sessionId]: "submit_plan" },
  evalSets: [{ id: "cursor-holdout", name: "Cursor holdout", digest,
    cases: [{ id: "first", input: "Inspect pagination with a repeated cursor." }] }],
};

function Preview(props: { session?: string; failFirstLoad?: boolean; initial?: ResearchState }) {
  const [path, setPath] = createSignal(props.session ? researchSessionLink(project, props.session) : "/workspace/pagination/-/research");
  let state = structuredClone(props.initial ?? start);
  let firstRead = true;
  const route = () => workspaceRoute(path());
  return <ResearchPage project={project} session={route().researchSession} experiment={route().experiment}
    navigate={setPath} request={async (_, init) => {
      if (init?.method !== "POST") {
        const shouldFail = firstRead && props.failFirstLoad;
        firstRead = false;
        if (shouldFail) throw new RunRequestError("Research request failed.", 503);
        return structuredClone(state);
      }
      const command = JSON.parse(String(init.body)) as ResearchCommand;
      switch (command.kind) {
        case "turn": {
          state.sessions[0] = { ...state.sessions[0], turns: [...state.sessions[0].turns,
            { id: command.nonce, role: "user", text: command.text, atMs: 1_797_000_010_000 },
            { id: "reason", role: "loop", text: "A separate holdout provides independent evidence.", atMs: 1_797_000_020_000 },
          ] };
          break;
        }
        case "policy":
          state = { ...state, autoRegister: command.autoRegister, capNanoUsd: command.capNanoUsd };
          break;
        case "submit":
          state.sessions[0] = { ...state.sessions[0], status: "held", reason: "Independent review workers are unavailable." };
          state.nextSteps = { [sessionId]: "revise_plan" };
          break;
      }
      return structuredClone(state);
    }} />;
}

const meta = preview.meta({ title: "Screens/Research" });

export const ConversationAndRegistration = meta.story({
  globals: { viewport: { value: "desktop1440", isRotated: false } },
  render: () => <Preview session={sessionId} />,
  play: async ({ canvas, userEvent }) => {
    await expect(await canvas.findByText(/one cursor fault escaped/i)).toBeVisible();
    const message = canvas.getByRole("textbox", { name: "Message Loop" });
    await userEvent.type(message, "Why a new holdout?");
    await userEvent.click(canvas.getByRole("button", { name: "Send" }));
    await expect(await canvas.findByText("A separate holdout provides independent evidence.")).toBeVisible();
    await expect(message).toHaveValue("");
    await expect(canvas.getAllByText("Revision 1")).toHaveLength(2);

    await userEvent.click(canvas.getByRole("button", { name: "View current plan" }));
    const planPanel = canvas.getByRole("region", { name: "Plan" });
    await expect(within(planPanel).getByRole("heading", { name: "Experiment plan" })).toHaveFocus();
    await userEvent.click(within(planPanel).getByRole("button", { name: "Submit for independent review" }));
    await expect(await canvas.findByRole("status")).toHaveTextContent("Independent review workers are unavailable.");
    await expect(within(planPanel).getByText(/This revision was already reviewed/)).toBeVisible();
    await expect(within(planPanel).queryByRole("button", { name: "Submit for independent review" })).not.toBeInTheDocument();
  },
});

export const NarrowTabsAndPolicy = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false }, theme: "dark", motion: "reduce" },
  render: () => <Preview />,
  play: async ({ canvas, canvasElement, userEvent }) => {
    const filter = await canvas.findByRole("searchbox", { name: "Filter sessions" });
    await userEvent.type(filter, "cursor");
    await userEvent.click(within(canvas.getByRole("list", { name: "Research sessions" })).getByRole("link", { name: /cursor review/i }));
    const conversation = canvas.getByRole("tab", { name: "Conversation" });
    await expect(conversation).toHaveAttribute("aria-selected", "true");
    await expect(await canvas.findByRole("heading", { name: "Cursor review" })).toHaveFocus();
    conversation.focus();
    await userEvent.keyboard("{ArrowRight}");
    const planTab = canvas.getByRole("tab", { name: "Plan" });
    await expect(planTab).toHaveFocus();
    await expect(planTab).toHaveAttribute("aria-selected", "true");
    await userEvent.keyboard("{Home}");
    await expect(filter).toHaveValue("cursor");
    await expect(within(canvas.getByRole("list", { name: "Research sessions" })).getByRole("link", { name: /cursor review/i })).toHaveAttribute("aria-current", "page");

    const policy = canvas.getByRole("button", { name: "Auto-register Off" });
    await userEvent.click(policy);
    const dialog = await screen.findByRole("dialog", { name: "Registration policy" });
    await expect(dialog).toHaveAccessibleDescription(/periodically suggest follow-up experiments from completed implementation runs.*Model requests count toward the project budget/);
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "Automatically register eligible plans" }));
    await userEvent.clear(within(dialog).getByRole("textbox", { name: "Per-experiment limit in USD" }));
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Per-experiment limit in USD" }), "80");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save policy" }));
    await waitFor(() => expect(canvas.getByRole("button", { name: "Auto-register On" })).toHaveFocus());
    await expect(canvas.getByText("$80.00 per experiment")).toBeVisible();
    const root = canvasElement.ownerDocument.documentElement;
    await expect(root.scrollWidth).toBe(root.clientWidth);
  },
});

export const RetryFailedLoad = meta.story({
  render: () => <Preview failFirstLoad />,
  play: async ({ canvas, userEvent }) => {
    await expect(await canvas.findByRole("alert")).toHaveTextContent("Research request failed.");
    await userEvent.click(canvas.getByRole("button", { name: "Retry" }));
    const sessions = await canvas.findByRole("list", { name: "Research sessions" });
    await expect(within(sessions).getByRole("link", { name: /cursor review/i })).toBeVisible();
    await expect(canvas.queryByRole("alert")).toBeNull();
  },
});

const savedRepository = "e".repeat(64);
const savedDocument = "f".repeat(64);
const savedPlan: Plan = {
  ...plan,
  question: "Can a single boundary case catch the cursor fault?",
  repetitions: 1,
  criteria: "Detect the fault in the original single-case holdout.",
  capNanoUsd: 2_000_000_000,
  arms: [
    { ...baseline, repositoryDigest: savedRepository },
    { ...baseline, id: "candidate", instructions: "Only check the saved boundary rule.",
      snapshot: "Frozen synthetic source content.", network: "allowlisted", documentDigest: savedDocument },
  ],
};

export const SavedRevisionWhileWorkerIsPending = meta.story({
  globals: { viewport: { value: "desktop1440", isRotated: false } },
  render: () => <Preview session={sessionId} initial={{
    ...start,
    sessions: [{ ...originalSession, revision: 2, status: "proposing" }],
    revisions: [{ sessionId, revision: 1, digest: "c".repeat(64), plan: savedPlan }],
  }} />,
  play: async ({ canvas, userEvent }) => {
    await expect(await canvas.findByText(/loop needs a proposal worker to respond/i)).toBeVisible();
    const history = within(await canvas.findByRole("region", { name: "Plan revision history" }));
    await userEvent.click(history.getByText("Revision 1", { selector: "summary" }));
    await expect(history.getByRole("heading", { name: savedPlan.question })).toBeVisible();
    await expect(history.getByText(savedPlan.criteria)).toBeVisible();
    await expect(history.getByText("$2.00")).toBeVisible();
    await userEvent.click(history.getByText("Conditions and evidence versions"));
    await expect(history.getByText("Only check the saved boundary rule.")).toBeVisible();
    await expect(history.getByText("c".repeat(64))).toBeVisible();
    await expect(history.getByText("Git revision")).toBeVisible();
    await expect(history.getByText(savedRepository)).toBeVisible();
    await expect(history.getByText(savedDocument)).toBeVisible();
    await expect(history.queryByText("Frozen synthetic source content.")).toBeNull();
    await expect(history.queryByRole("button", { name: "Edit plan" })).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: "Edit plan" }));
    await expect(canvas.getByRole("textbox", { name: "Research question" })).toHaveValue(plan.question);
  },
});
