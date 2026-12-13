import { expect, fn, screen, waitFor, within } from "storybook/test";
import preview from "../../.storybook/preview";
import { ConfirmationDialog } from "./confirmation-dialog";
import { Field } from "./field";
import { Input } from "./input";

const meta = preview.meta({ title: "Components/Confirmation dialog" });
const archive = fn();

export const SafeKeyboardDismissal = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false }, theme: "dark", motion: "reduce" },
  render: () => <ConfirmationDialog trigger={{ label: "Archive project" }} title="Archive project"
    description="The project will move to the archive. You can restore it later."
    confirm={{ label: "Archive project", run: () => { archive(); } }} />,
  play: async ({ canvas, userEvent }) => {
    archive.mockClear();
    const trigger = canvas.getByRole("button", { name: "Archive project" });
    trigger.focus();
    await userEvent.keyboard("{Enter}");
    const dialog = screen.getByRole("dialog", { name: "Archive project" });
    await waitFor(() => expect(dialog).toBeVisible());
    await expect(dialog).toHaveAccessibleDescription("The project will move to the archive. You can restore it later.");
    await expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    const bounds = dialog.getBoundingClientRect();
    await expect(bounds.left).toBeGreaterThanOrEqual(0);
    await expect(bounds.right).toBeLessThanOrEqual(dialog.ownerDocument.documentElement.clientWidth);
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(trigger).toHaveFocus());

    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Archive project" })).toBeVisible());
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(trigger).toHaveFocus());
    await expect(archive).toHaveBeenCalledTimes(0);
  },
});

const publish = fn();
let failRequest: () => void;

export const RequiredInputAndRetry = meta.story({
  render: () => <ConfirmationDialog trigger={{ label: "Publish" }} title="Publish release"
    description="Publish this release to everyone with project access."
    confirm={{ label: "Publish release", variant: "primary", busyLabel: "Publishing…", run: async (values) => {
      publish(values.get("release"));
      if (publish.mock.calls.length === 1) {
        await new Promise<void>((_, reject) => { failRequest = () => reject(new Error("Request failed")); });
      }
    } }}>
    <Field><Field.Label>Release name</Field.Label><Input name="release" required /></Field>
  </ConfirmationDialog>,
  play: async ({ canvas, userEvent }) => {
    publish.mockClear();
    const trigger = canvas.getByRole("button", { name: "Publish" });
    await userEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Publish release" });
    const controls = within(dialog);
    const confirm = controls.getByRole("button", { name: "Publish release" });
    const input = controls.getByRole("textbox", { name: "Release name" });
    await userEvent.click(confirm);
    await expect(publish).toHaveBeenCalledTimes(0);

    await userEvent.type(input, "Release 1");
    await userEvent.click(confirm);
    await expect(confirm).toHaveTextContent("Publishing…");
    await expect(confirm).toHaveAttribute("aria-busy", "true");
    await expect(input).toBeDisabled();
    await expect(controls.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    await expect(dialog).toBeVisible();
    await userEvent.click(confirm);
    await expect(publish).toHaveBeenCalledTimes(1);

    failRequest();
    await expect(await controls.findByRole("alert")).toHaveTextContent("Could not complete this action. Try again.");
    await expect(input).toHaveValue("Release 1");
    await userEvent.click(confirm);
    await waitFor(() => expect(trigger).toHaveFocus());
    await expect(publish.mock.calls).toEqual([["Release 1"], ["Release 1"]]);
  },
});
