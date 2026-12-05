import { expect } from "storybook/test";
import preview from "../../.storybook/preview";
import { Tabs } from "./tabs";

const meta = preview.meta({
  title: "Components/Tabs",
});

export const KeyboardNavigation = meta.story({
  render: () => <Tabs defaultValue="overview">
    <Tabs.List aria-label="Issue sections">
      <Tabs.Trigger value="overview">Overview</Tabs.Trigger>
      <Tabs.Trigger value="implementation">Implementation</Tabs.Trigger>
      <Tabs.Trigger value="reviews">Reviews</Tabs.Trigger>
    </Tabs.List>
    <Tabs.Content value="overview">Issue context and properties</Tabs.Content>
    <Tabs.Content value="implementation">Implementation conversation</Tabs.Content>
    <Tabs.Content value="reviews">Review evidence and findings</Tabs.Content>
  </Tabs>,
  play: async ({ canvas, userEvent }) => {
    const overview = canvas.getByRole("tab", { name: "Overview" });
    const implementation = canvas.getByRole("tab", { name: "Implementation" });
    overview.focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect(implementation).toHaveFocus();
    await expect(implementation).toHaveAttribute("aria-selected", "true");
  },
});
