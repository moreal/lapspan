import { createSignal } from "solid-js";
import { expect } from "storybook/test";
import preview from "../../.storybook/preview";
import { FormField } from "./form-field";
import { SegmentedFilter } from "./segmented-filter";

const meta = preview.meta({ title: "Components/Form compositions" });

export const LinkedControls = meta.story({
  render: () => {
    const [title, setTitle] = createSignal("");
    const [priority, setPriority] = createSignal("high");
    return <form aria-label="Issue" class="catalog-stack">
      <p id="policy">For internal use.</p>
      <FormField.Input label="Title" name="title" required description="Summarize the change." aria-describedby="policy"
        error={!title() ? "Enter a title." : undefined} value={title()} onInput={event => setTitle(event.currentTarget.value)} />
      <FormField.Select label="Priority" name="priority" value={priority()} onChange={event => setPriority(event.currentTarget.value)}>
        <option value="low">Low</option>
        <option value="high">High</option>
      </FormField.Select>
      <FormField.TextArea label="Notes" name="notes" rows={3} disabled={priority() === "low"} />
    </form>;
  },
  play: async ({ canvas, userEvent }) => {
    const title = canvas.getByRole("textbox", { name: "Title" });
    await expect(title).toHaveAccessibleDescription("For internal use. Summarize the change. Enter a title.");
    await expect(title).toBeInvalid();
    await userEvent.click(canvas.getByText("Title"));
    await expect(title).toHaveFocus();
    await userEvent.keyboard("Update the project");
    await expect(title).toHaveAccessibleDescription("For internal use. Summarize the change.");
    await expect(title).toBeValid();
    const priority = canvas.getByRole("combobox", { name: "Priority" });
    await expect(priority).toHaveValue("high");
    await userEvent.selectOptions(priority, "low");
    await expect(canvas.getByLabelText("Notes")).toBeDisabled();
    const form = canvas.getByRole("form", { name: "Issue" }) as HTMLFormElement;
    await expect(Object.fromEntries(new FormData(form))).toEqual({ title: "Update the project", priority: "low" });
  },
});

export const FilterSelection = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false }, theme: "dark" },
  render: () => {
    const [active, setActive] = createSignal<"work">();
    return <SegmentedFilter label="Activity" options={[{ kind: undefined, label: "All" }, { kind: "work", label: "Work" }]}
      value={active()} onChange={setActive} />;
  },
  play: async ({ canvas, userEvent }) => {
    await expect(canvas.getByRole("button", { pressed: true })).toHaveTextContent("All");
    await userEvent.tab();
    await userEvent.tab();
    await userEvent.keyboard("{Enter}");
    await expect(canvas.getByRole("button", { pressed: true })).toHaveTextContent("Work");
  },
});
