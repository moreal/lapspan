import { createUniqueId, Show, splitProps, type JSX } from "solid-js";
import { fieldIds } from "./primitive-model";

type FieldOptions = {
  label: string;
  description?: string;
  error?: string;
  mono?: boolean;
  fieldClass?: string;
  id?: string;
  "aria-describedby"?: string;
};

type Labeled<T> = FieldOptions & Omit<T, keyof FieldOptions | "class" | "aria-invalid" | "aria-label" | "aria-labelledby">;
type InputProps = Labeled<JSX.InputHTMLAttributes<HTMLInputElement>>;
type TextAreaProps = Labeled<JSX.TextareaHTMLAttributes<HTMLTextAreaElement>>;
type SelectProps = Labeled<JSX.SelectHTMLAttributes<HTMLSelectElement>>;

function field<T extends FieldOptions>(props: T) {
  const [, control] = splitProps(props, ["label", "description", "error", "mono", "fieldClass", "id", "aria-describedby"]);
  const fallback = createUniqueId();
  const ids = () => fieldIds(props.id ?? fallback);
  const attributes = {
    get id() { return ids().control; },
    get class() { return props.mono ? "ui-input mono" : "ui-input"; },
    get "aria-invalid"() { return props.error ? "true" as const : undefined; },
    get "aria-describedby"() {
      return [props["aria-describedby"], props.description && ids().description, props.error && ids().error]
        .filter(Boolean).join(" ") || undefined;
    },
  };
  function render(element: JSX.Element) {
    return <div class={props.fieldClass ? `ui-field ${props.fieldClass}` : "ui-field"}>
      <label for={ids().control}>{props.label}</label>
      {element}
      <Show when={props.description}><span id={ids().description} class="ui-field-description">{props.description}</span></Show>
      <Show when={props.error}><span id={ids().error} class="ui-field-error" role="alert">{props.error}</span></Show>
    </div>;
  }
  return { attributes, control, render };
}

function Input(props: InputProps) {
  const { attributes, control, render } = field(props);
  return render(<input {...control} {...attributes} />);
}

function TextArea(props: TextAreaProps) {
  const { attributes, control, render } = field(props);
  return render(<textarea {...control} {...attributes} />);
}

function Select(props: SelectProps) {
  const { attributes, control, render } = field(props);
  return render(<select {...control} {...attributes} />);
}

type Inline<T> = Omit<T, "aria-label" | "aria-labelledby"> & { label: string };

function InlineInput(props: Inline<JSX.InputHTMLAttributes<HTMLInputElement>>) {
  const [local, control] = splitProps(props, ["label", "class"]);
  return <input {...control} class={local.class ? `ui-input ${local.class}` : "ui-input"} aria-label={local.label} />;
}

function InlineSelect(props: Inline<JSX.SelectHTMLAttributes<HTMLSelectElement>>) {
  const [local, control] = splitProps(props, ["label", "class"]);
  return <select {...control} class={local.class ? `ui-input ${local.class}` : "ui-input"} aria-label={local.label} />;
}

function Picker(props: {
  label: string;
  name: string;
  value: string;
  displayValue: string;
  onOpen: () => void;
  ref: JSX.ButtonHTMLAttributes<HTMLButtonElement>["ref"];
  id?: string;
}) {
  const fallback = createUniqueId();
  const id = () => props.id ?? fallback;
  return <div class="ui-field">
    <label for={id()}>{props.label}</label>
    <button type="button" id={id()} class="ui-input ui-picker-trigger" ref={props.ref}
      aria-haspopup="dialog" aria-label={`${props.label}: ${props.displayValue}`} onClick={props.onOpen}>{props.displayValue}</button>
    <input name={props.name} type="hidden" value={props.value} />
  </div>;
}

type CheckboxProps = Omit<Inline<JSX.InputHTMLAttributes<HTMLInputElement>>, "type" | "children"> & {
  hideLabel?: boolean;
};

function Checkbox(props: CheckboxProps) {
  const [local, control] = splitProps(props, ["label", "class", "hideLabel"]);
  return <label class={local.class ? `ui-check ${local.class}` : "ui-check"}>
    <input {...control} type="checkbox" />
    <span class={local.hideLabel ? "visually-hidden" : undefined}>{local.label}</span>
  </label>;
}

export const FormField = { Input, TextArea, Select, InlineInput, InlineSelect, Picker, Checkbox };
