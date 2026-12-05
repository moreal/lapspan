import { expect } from "storybook/test";
import preview from "../../.storybook/preview";
import { Field } from "./field";
import { Input, TextArea } from "./input";

const meta = preview.meta({
  title: "Components/Field",
});

export const States = meta.story({
  render: () => <div class="catalog-grid">
    <Field>
      <Field.Label>Issue title</Field.Label>
      <Input placeholder="Describe the outcome" />
      <Field.Description>Use a short, scannable title.</Field.Description>
    </Field>
    <Field validationState="invalid">
      <Field.Label>Repository path</Field.Label>
      <Input value="outside/workspace" />
      <Field.Error>Choose a path inside the registered project.</Field.Error>
    </Field>
    <Field disabled>
      <Field.Label>Worker profile</Field.Label>
      <Input value="release-reviewer" />
      <Field.Description>This field is locked while the run is active.</Field.Description>
    </Field>
  </div>,
});

export const LongContent = meta.story({
  render: () => <Field>
    <Field.Label>Implementation instructions</Field.Label>
    <TextArea rows={5} value="Verify that extremely long paths such as /nix/store/3p5jv2as54j0pjmxf0k9v4xj8r4xw6g8-pika-pi-design-catalog/share/storybook-static never force the page itself beyond a 320px viewport." />
    <Field.Description>Long prose wraps; code and paths remain selectable.</Field.Description>
  </Field>,
});

export const KeyboardAndLabel = meta.story({
  render: () => <Field>
    <Field.Label>Search issues</Field.Label>
    <Input type="search" />
  </Field>,
  play: async ({ canvas, userEvent }) => {
    const input = canvas.getByRole("searchbox", { name: "Search issues" });
    await userEvent.click(canvas.getByText("Search issues"));
    await expect(input).toHaveFocus();
    await userEvent.type(input, "repair loop");
    await expect(input).toHaveValue("repair loop");
  },
});
