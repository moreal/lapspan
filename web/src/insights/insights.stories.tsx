import { expect, waitFor } from "storybook/test";
import preview from "../../.storybook/preview";
import { InsightsPreview } from "./preview";

const meta = preview.meta({ title: "Screens/Project insights", parameters: { layout: "fullscreen" } });

async function expectVioletSelection(container: HTMLElement) {
  const selected = container.querySelector('.ins-choice[aria-pressed="true"]');
  await expect(selected).toBeVisible();
  await expect(getComputedStyle(selected!).backgroundColor).toMatch(/^oklch\(.+ 275\)$/);
}

export const FeatureMap = meta.story({
  render: () => <InsightsPreview />,
  play: async ({ canvas, userEvent, canvasElement }) => {
    const row = await canvas.findByRole("button", { name: /Implementation.*failed step/i });
    await expectVioletSelection(canvasElement);
    row.focus();
    await userEvent.keyboard("{Enter}");
    await expect(row).toHaveAttribute("aria-expanded", "true");
    await expect(canvas.getByRole("list", { name: "Preparation and tool spans" })).toBeVisible();
    await userEvent.keyboard("{Enter}");
  },
});

export const AgentRuns = meta.story({
  render: () => <InsightsPreview initial="runs" />,
  play: async ({ canvas, userEvent }) => {
    const filter = await canvas.findByLabelText("Run status");
    await userEvent.selectOptions(filter, "Needs input");
    await waitFor(() => expect(canvas.getByText("2 shown")).toBeVisible());
    await userEvent.click(canvas.getByRole("button", { name: "Focus on run" }));
    await userEvent.click(canvas.getByRole("link", { name: "Costs" }));
    await expect(await canvas.findByText("Project budget")).toBeVisible();
    await userEvent.click(canvas.getByRole("link", { name: "Agent runs" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Show list" }));
    await expect(canvas.getByLabelText("Run status")).toHaveValue("Needs input");
  },
});

export const Costs = meta.story({ render: () => <InsightsPreview initial="costs" /> });

export const Mobile = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false }, theme: "dark", motion: "reduce" },
  render: () => <InsightsPreview />,
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByText("Execution trajectory");
    await expectVioletSelection(canvasElement);
    const root = canvasElement.ownerDocument.documentElement;
    await expect(root.scrollWidth).toBe(root.clientWidth);
  },
});
