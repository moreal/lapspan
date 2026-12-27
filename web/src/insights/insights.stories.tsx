import { expect, waitFor, within } from "storybook/test";
import preview from "../../.storybook/preview";
import { InsightsPreview } from "./preview";

const meta = preview.meta({ title: "Screens/Project insights", parameters: { layout: "fullscreen" } });

async function expectVioletSelection(container: HTMLElement) {
  const selected = container.querySelector('.ins-choice[aria-pressed="true"]');
  await expect(selected).toBeVisible();
  await expect(getComputedStyle(selected!).backgroundColor).toMatch(/^oklch\(.+ 275\)$/);
}

async function expectInspectorBesideEvent(event: HTMLElement, inspector: HTMLElement) {
  await waitFor(() => {
    const row = event.getBoundingClientRect();
    const panel = inspector.getBoundingClientRect();
    const viewport = event.ownerDocument.documentElement.clientHeight;
    expect(row.top).toBeGreaterThanOrEqual(0);
    expect(row.bottom).toBeLessThanOrEqual(viewport);
    expect(panel.top).toBeGreaterThanOrEqual(0);
    expect(panel.top).toBeLessThan(viewport);
    if (panel.left < row.right) {
      expect(Math.abs(panel.top - row.bottom)).toBeLessThan(2);
    }
  });
}

export const FeatureMap = meta.story({
  render: () => <InsightsPreview />,
  play: async ({ canvas, userEvent, canvasElement }) => {
    const row = await canvas.findByRole("button", { name: /Implementation.*failed step/i });
    const operator = canvas.getByRole("button", { name: /Project operator/ });
    await expect(operator.querySelector("svg.ui-agent-avatar")).toBeNull();
    for (const [session, agent] of [
      [row, "build"],
      [canvas.getByRole("button", { name: /Correctness review/ }), "review"],
      [canvas.getByRole("button", { name: /Test coverage review/ }), "test"],
    ] as const) {
      const avatar = session.querySelector(`svg[data-agent="${agent}"]`);
      await expect(avatar).toBeVisible();
      await expect(avatar).toHaveAttribute("aria-hidden", "true");
      await expect(avatar!.querySelector(".ui-agent-avatar-body")!.getAnimations()).toHaveLength(0);
    }
    await expectVioletSelection(canvasElement);
    row.focus();
    await userEvent.keyboard("{Enter}");
    await expect(row).toHaveAttribute("aria-expanded", "true");
    const events = canvas.getByRole("list", { name: "Execution events" });
    await expect(events).toBeVisible();
    const [generation] = within(events).getAllByRole("button", { name: /gpt-5\.2-codex.*generation/i });
    generation.focus();
    await userEvent.keyboard("{Enter}");
    const inspectorRegion = canvas.getByRole("region", { name: "Event inspector" });
    const inspector = within(inspectorRegion);
    await expect(inspector.getByText(/Show tool activity in execution order/)).toBeVisible();
    await expect(inspector.getByText("Run the timeline regression against a repeated cursor and overlapping attempts.")).toBeVisible();
    await expect(await inspector.findByText("$0.0596764")).toBeVisible();
    await expect(inspectorRegion).toHaveFocus();
    await expectInspectorBesideEvent(generation, inspectorRegion);
    await userEvent.keyboard("{Escape}");
    await expect(generation).toHaveFocus();
    await expect(generation).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(within(events).getByRole("button", { name: /read.*tool/i }));
    const emptyInspector = within(canvas.getByRole("region", { name: "Event inspector" }));
    await expect(emptyInspector.getByText("No evidence recorded for this event.")).toBeVisible();
    await userEvent.click(emptyInspector.getByRole("button", { name: "Close event inspector" }));
    row.focus();
    await userEvent.keyboard("{Enter}");
    await expect(row).toHaveAttribute("aria-expanded", "false");
  },
});

export const AgentRuns = meta.story({
  render: () => <InsightsPreview initial="runs" />,
  play: async ({ canvas, userEvent }) => {
    const filter = await canvas.findByLabelText("Task status");
    await userEvent.selectOptions(filter, "Needs attention");
    await waitFor(() => expect(canvas.getByText("2 shown")).toBeVisible());
    await userEvent.click(canvas.getByRole("button", { name: "Focus on task" }));
    await userEvent.click(canvas.getByRole("link", { name: "Costs" }));
    await expect(await canvas.findByText("Project budget")).toBeVisible();
    await userEvent.click(canvas.getByRole("link", { name: "All tasks" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Show list" }));
    await expect(canvas.getByLabelText("Task status")).toHaveValue("Needs attention");
  },
});

export const ApplicationReceipt = meta.story({
  tags: ["!dev", "!autodocs"],
  render: () => <InsightsPreview initial="runs" />,
  play: async ({ canvas, canvasElement, userEvent }) => {
    const reviewed = await canvas.findByRole("button", { name: /Checkpoint the review cursor before worker shutdown/ });
    const applied = canvas.getByRole("button", { name: /Merge activity pages without repeating events/ });
    for (let visit = 0; visit < 2; visit++) {
      await userEvent.click(reviewed);
      await expect(await canvas.findByText("Reviewed · application not confirmed")).toBeVisible();
      await expect(canvasElement.querySelector('svg[data-agent="ship"]')).toBeNull();
      await userEvent.click(applied);
      const commit = await canvas.findByText("3e98aa81".repeat(5), { selector: "code" });
      const avatar = commit.closest("p")?.querySelector('svg[data-agent="ship"]');
      await expect(avatar).toBeVisible();
      await expect(avatar).toHaveAttribute("aria-hidden", "true");
      await expect(avatar!.querySelector(".ui-agent-avatar-body")!.getAnimations()).toHaveLength(0);
    }
  },
});

export const Costs = meta.story({ render: () => <InsightsPreview initial="costs" /> });

export const Mobile = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false }, theme: "dark", motion: "reduce" },
  render: () => <InsightsPreview />,
  play: async ({ canvas, canvasElement, userEvent }) => {
    await canvas.findByText("Execution trajectory");
    await expectVioletSelection(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: /Implementation.*failed step/i }));
    const events = within(canvas.getByRole("list", { name: "Execution events" }));
    const [edit] = events.getAllByRole("button", { name: /edit.*tool/i });
    await userEvent.click(edit);
    const inspector = within(canvas.getByRole("region", { name: "Event inspector" }));
    await expect(inspector.getByText(/const steps = pages\.flat/)).toBeVisible();
    await expectInspectorBesideEvent(edit, canvas.getByRole("region", { name: "Event inspector" }));
    const root = canvasElement.ownerDocument.documentElement;
    await expect(root.scrollWidth).toBe(root.clientWidth);
    await userEvent.keyboard("{Escape}");
    await expect(edit).toHaveFocus();
    await expect(edit).toHaveAttribute("aria-pressed", "false");
  },
});
