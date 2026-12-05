import { expect, fn } from "storybook/test";
import preview from "../../.storybook/preview";
import { ActionButton, ActionLink } from "./action";
import { IconButton } from "./icon-button";

const meta = preview.meta({
  title: "Components/Action",
  component: ActionButton,
});

export const Hierarchy = meta.story({
  render: () => <div class="catalog-row">
    <ActionButton variant="primary">Create issue</ActionButton>
    <ActionButton variant="secondary">Save draft</ActionButton>
    <ActionButton variant="tertiary">Cancel</ActionButton>
    <ActionButton variant="danger">Revoke device</ActionButton>
    <ActionLink href="#action-link" variant="secondary">Open issue</ActionLink>
    <IconButton label="Copy issue link">⌘</IconButton>
  </div>,
});

export const Disabled = meta.story({
  args: { children: "Unavailable", disabled: true },
});

export const BusyRejectsRepeatedActivation = meta.story({
  args: { children: "Save changes", busy: true, busyLabel: "Saving…", onClick: fn() },
  play: async ({ args, canvas, userEvent }) => {
    const action = canvas.getByRole("button", { name: "Saving…" });
    await expect(action).toHaveAttribute("aria-busy", "true");
    await userEvent.click(action);
    await expect(args.onClick).not.toHaveBeenCalled();
  },
});

export const KeyboardFocus = meta.story({
  args: { children: "Keyboard action", variant: "primary" },
  play: async ({ canvas, userEvent }) => {
    await userEvent.tab();
    await expect(canvas.getByRole("button", { name: "Keyboard action" })).toHaveFocus();
  },
});
