import { FormField } from "./ui/form-field";
import { createEffect, createMemo, createResource, createSignal, For, on, Show } from "solid-js";
import { errorMessage } from "./api";
import type { CentralClient, ModelRateCursor } from "./central-api";
import { ActionButton } from "./ui";
import { PaginationControls } from "./ui/pagination-controls";

const identifierPattern = "(?!\\.{1,2}$)[A-Za-z0-9_.\\-]{1,128}";
const modelPattern = "[A-Za-z0-9_.:\\/@\\-]{1,256}";

export function ModelRateFields(props: { client: CentralClient; project: string; provider?: string; onRateSelected?: () => void }) {
  const [rate, setRate] = createSignal<ModelRateCursor>({ provider: "", model: "", version: "" });
  const scope = createMemo(() => ({ project: props.project, provider: props.provider }));
  createEffect(on(scope, () => setRate({ provider: "", model: "", version: "" }), { defer: true }));
  return <>
    <Show when={scope()} keyed>{(filter) =>
      <RegisteredRatePicker client={props.client} {...filter} onSelect={(chosen) => {
        setRate(chosen);
        props.onRateSelected?.();
      }} />
    }</Show>
    <FormField.Input label="Provider ID" name="provider" required pattern={identifierPattern}
      readOnly={Boolean(props.provider)} value={props.provider ?? rate().provider}
      onInput={(event) => setRate({ ...rate(), provider: event.currentTarget.value })} />
    <Show when={props.provider === "openai-codex"}>
      <p class="ui-field-description">On the runtime host, run <code>lapspan-device-subscription models</code> for model IDs, context windows, and output limits. After signing in, run a model check to verify access for your account.</p>
    </Show>
    <FormField.Input label="Model ID" name="model" required pattern={modelPattern}
      value={rate().model} onInput={(event) => setRate({ ...rate(), model: event.currentTarget.value })} />
    <FormField.Input label="Rate version" name="version" required pattern={identifierPattern}
      value={rate().version} onInput={(event) => setRate({ ...rate(), version: event.currentTarget.value })} />
  </>;
}

function RegisteredRatePicker(props: { client: CentralClient; project: string; provider?: string; onSelect: (rate: ModelRateCursor) => void }) {
  const [opened, setOpened] = createSignal(false);
  const [search, setSearch] = createSignal("");
  const [query, setQuery] = createSignal<{ q: string; after?: ModelRateCursor }>({ q: "" });
  const [result, { refetch }] = createResource(() => opened() && query(), async (requested) => {
    try { return { page: await props.client.modelRateOptions(props.project, { ...requested, provider: props.provider }) }; }
    catch (cause) { return { error: errorMessage(cause, "Could not load registered model rates.") }; }
  });
  const find = () => setQuery({ q: search().trim() });

  return <details class="registered-rate-picker" onToggle={(event) => { if (event.currentTarget.open) setOpened(true); }}>
    <summary>Choose a registered rate</summary>
    <FormField.Input label="Search rates" type="search" maxlength={200} value={search()}
      placeholder={props.provider ? "Model or rate version" : "Provider, model, or rate version"} onInput={(event) => setSearch(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || event.isComposing) return;
        event.preventDefault();
        find();
      }} />
    <div class="runtime-actions">
      <ActionButton variant="secondary" onClick={find}>Search rates</ActionButton>
      <PaginationControls after={query().after} nextCursor={result.loading ? undefined : result()?.page?.nextCursor}
        nextLabel="Next rates" disabled={result.loading} onPageChange={(after) => setQuery({ q: query().q, after })} />
    </div>
    <Show when={result.loading}><p role="status">Loading model rates…</p></Show>
    <Show when={!result.loading && result()?.error}>{(error) =>
      <p class="error" role="alert">{error()} <ActionButton variant="tertiary" onClick={() => void refetch()}>Retry</ActionButton></p>
    }</Show>
    <Show when={!result.loading && result()?.page}>{(page) =>
      <Show when={page().rates.length} fallback={<p class="muted">{query().q ? "No rates match this search." : "No model rates registered."}</p>}>
        <FormField.Select label="Registered rate version" onChange={(event) => {
          const chosen = page().rates[Number(event.currentTarget.value) - 1];
          if (chosen) props.onSelect({ provider: chosen.provider, model: chosen.model, version: chosen.version });
          event.currentTarget.value = "";
        }}>
          <option value="">Choose a rate</option>
          <For each={page().rates}>{(entry, index) =>
            <option value={index() + 1}>{entry.provider} · {entry.model} · {entry.version}</option>
          }</For>
        </FormField.Select>
      </Show>
    }</Show>
  </details>;
}
