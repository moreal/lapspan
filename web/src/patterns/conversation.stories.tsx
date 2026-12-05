import { expect } from "storybook/test";
import preview from "../../.storybook/preview";
import { catalogConversation } from "../fixtures/catalog";
import { Conversation } from "./conversation";

const meta = preview.meta({
  title: "Patterns/Conversation and tool calls",
});

const renderConversation = () => <Conversation entries={catalogConversation} label="Implementation conversation" />;

export const ImplementationConversation = meta.story({
  render: renderConversation,
  play: async ({ canvas, userEvent }) => {
    const failedTool = canvas.getByText("command", { selector: "strong" }).closest("summary");
    await expect(failedTool).not.toBeNull();
    if (!failedTool) return;
    await userEvent.click(failedTool);
    await expect(canvas.getByText("Expected document.scrollWidth to equal viewport width: 391 !== 320")).toBeVisible();
  },
});

export const Mobile320LongCode = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false } },
  render: renderConversation,
});

export const DarkReducedMotion = meta.story({
  globals: { theme: "dark", motion: "reduce" },
  render: renderConversation,
});
