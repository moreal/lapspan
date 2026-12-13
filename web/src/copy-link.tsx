import { FormField } from "./ui/form-field";
import { createSignal, Show } from "solid-js";
import { ActionButton } from "./ui";

type CopyState = { kind: "idle" } | { kind: "copied" } | { kind: "select"; url: string };

export function CopyLink(props: { path: string; label: string }) {
  const [state, setState] = createSignal<CopyState>({ kind: "idle" });
  const selection = () => {
    const current = state();
    return current.kind === "select" ? current.url : undefined;
  };
  let field: HTMLInputElement | undefined;

  async function copy() {
    const url = new URL(props.path, window.location.origin).href;
    try {
      await navigator.clipboard.writeText(url);
      setState({ kind: "copied" });
    } catch {
      setState({ kind: "select", url });
      field?.focus();
      field?.select();
    }
  }

  return <span class="copy-link">
    <ActionButton variant="secondary" type="button" onClick={copy}>{props.label}</ActionButton>
    <span class="muted" role="status">{state().kind === "copied" ? "Link copied" : ""}</span>
    <Show when={selection()}>{(url) =>
      <FormField.InlineInput ref={field} readonly label="Link to copy" value={url()} onFocus={(event) => event.currentTarget.select()} />
    }</Show>
  </span>;
}
