import { expect, fn, userEvent, within } from "storybook/test";
import preview from "../.storybook/preview";
import type { ExternalFollowUp, ExternalSession } from "./external-agent";
import { ExternalSessionInventory, ExternalSessionPanel } from "./external-sessions";
import { catalogExternalSession } from "./fixtures/external-session";

const meta = preview.meta({ title: "Screens/Cloud sessions" });

const earlier: ExternalSession = {
  ...catalogExternalSession, id: "575702ce1e6788a9002861d7b0251a8a", attempt: 1, start: "first", step: "released",
  outcome: "candidate", settled: true, sandboxCostNanoUsd: "60000000",
};
const cleanup: ExternalSession = {
  ...catalogExternalSession, step: "cleaning", outcome: "cancelled", cleanupIncomplete: true, lastError: "sandbox_running",
  retryAtMs: catalogExternalSession.createdAtMs + 1_800_000,
};
const instruction: ExternalFollowUp = {
  requestId: "first", message: "Keep the dark theme unchanged.", state: "steered", createdAtMs: catalogExternalSession.createdAtMs,
};
const send = fn(async () => true);
const panel = (session: ExternalSession, accepting = true, followUps = [instruction]) => () => <div class="central-workspace">
  <ExternalSessionPanel sessions={[earlier, session]} followUps={followUps} accepting={accepting} busy={false} onInstruct={send} />
</div>;

export const Running = meta.story({
  render: panel(catalogExternalSession),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const field = canvas.getByLabelText("Instruction for the running agent");
    await userEvent.type(field, "Add a test.");
    await userEvent.click(canvas.getByRole("button", { name: "Send instruction" }));
    await expect(send).toHaveBeenCalledWith("Add a test.");
    await expect(field).toHaveValue("");
  },
});

export const InstructionInTransit = meta.story({
  render: panel(catalogExternalSession, true, [{ ...instruction, state: "pending" }]),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByLabelText("Instruction for the running agent"), "Add a test.");
    await expect(canvas.getByRole("button", { name: "Send instruction" })).toBeDisabled();
  },
});

export const InstructionsUnsupported = meta.story({
  render: panel({ ...catalogExternalSession, capabilities: { followUp: { support: "unsupported", reason: "This service does not accept instructions while a session is running." } } }),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).queryByRole("textbox")).toBeNull();
  },
});

export const CleanupIncomplete = meta.story({
  render: panel(cleanup, false),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole("alert")).toHaveTextContent("may still add cost");
  },
});

const renderInventory = () => <ExternalSessionInventory project="lapspan" onFollow={(event) => event.preventDefault()}
  sessions={[catalogExternalSession, { ...catalogExternalSession, ...cleanup }, { ...catalogExternalSession, ...earlier, issueId: null, issueKey: null }]} />;

export const Inventory = meta.story({ render: renderInventory });

export const Mobile320 = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false } },
  render: () => <>{panel(cleanup, false)()}{renderInventory()}</>,
});
