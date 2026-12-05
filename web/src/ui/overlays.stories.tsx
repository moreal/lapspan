import { expect, screen, waitFor } from "storybook/test";
import preview from "../../.storybook/preview";
import { Dialog } from "./dialog";
import { Tooltip } from "./tooltip";

const meta = preview.meta({
  title: "Components/Overlays",
});

export const DialogFocusRestoration = meta.story({
  render: () => <Dialog>
    <Dialog.Trigger class="ui-action" data-variant="primary" data-size="medium">Open device details</Dialog.Trigger>
    <Dialog.Content>
      <Dialog.Title>Device details</Dialog.Title>
      <Dialog.Description>Review the device identity before changing its grant.</Dialog.Description>
      <Dialog.Close class="ui-action" data-variant="secondary" data-size="medium">Close</Dialog.Close>
    </Dialog.Content>
  </Dialog>,
  play: async ({ canvas, userEvent }) => {
    const trigger = canvas.getByRole("button", { name: "Open device details" });
    await userEvent.click(trigger);
    await expect(screen.getByRole("dialog", { name: "Device details" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect(trigger).toHaveFocus();
    await waitFor(() => expect(trigger.closest('[aria-hidden="true"]')).toBeNull());
  },
});

export const SupplementaryTooltip = meta.story({
  render: () => <Tooltip content="Copy the issue URL to the clipboard">Copy issue link</Tooltip>,
});
