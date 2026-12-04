import { createResource, createSignal, For, Show } from "solid-js";
import { errorMessage } from "./api";
import type { CentralClient, ModelRateCursor } from "./central-api";

const identifierPattern = "(?!\\.{1,2}$)[A-Za-z0-9_.\\-]{1,128}";
const modelPattern = "[A-Za-z0-9_.:\\/@\\-]{1,256}";

export function ModelRateFields(props: { client?: CentralClient; provider?: string; onRateSelected?: () => void }) {
  const [rate, setRate] = createSignal<ModelRateCursor>({ provider: "", model: "", version: "" });
  return <>
    <Show when={!props.provider && props.client}>{(client) =>
      <RegisteredRatePicker client={client()} onSelect={(chosen) => {
        setRate(chosen);
        props.onRateSelected?.();
      }} />
    }</Show>
    <label class="field">Provider ID<input class="input" name="provider" required pattern={identifierPattern}
      readOnly={Boolean(props.provider)} value={props.provider ?? rate().provider}
      onInput={(event) => setRate({ ...rate(), provider: event.currentTarget.value })} /></label>
    <label class="field">Model ID<input class="input" name="model" required pattern={modelPattern}
      value={rate().model} onInput={(event) => setRate({ ...rate(), model: event.currentTarget.value })} /></label>
    <label class="field">Rate version<input class="input" name="version" required pattern={identifierPattern}
      value={rate().version} onInput={(event) => setRate({ ...rate(), version: event.currentTarget.value })} /></label>
  </>;
}

function RegisteredRatePicker(props: { client: CentralClient; onSelect: (rate: ModelRateCursor) => void }) {
  const [opened, setOpened] = createSignal(false);
  const [search, setSearch] = createSignal("");
  const [query, setQuery] = createSignal<{ q: string; after?: ModelRateCursor }>({ q: "" });
  const [result, { refetch }] = createResource(() => opened() && query(), async (requested) => {
    try { return { page: await props.client.modelRates(requested) }; }
    catch (cause) { return { error: errorMessage(cause, "Could not load registered model rates.") }; }
  });
  const find = () => setQuery({ q: search().trim() });

  return <details class="registered-rate-picker" onToggle={(event) => { if (event.currentTarget.open) setOpened(true); }}>
    <summary>Choose a registered rate</summary>
    <label class="field">Search rates<input class="input" type="search" maxlength={200} value={search()}
      placeholder="Provider, model, or rate version" onInput={(event) => setSearch(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || event.isComposing) return;
        event.preventDefault();
        find();
      }} /></label>
    <div class="runtime-actions">
      <button type="button" onClick={find}>Search rates</button>
      <Show when={query().after}><button type="button" disabled={result.loading}
        onClick={() => setQuery({ q: query().q })}>First page</button></Show>
      <Show when={!result.loading && result()?.page?.nextCursor}>{(after) =>
        <button type="button" onClick={() => setQuery({ q: query().q, after: after() })}>Next rates</button>
      }</Show>
    </div>
    <Show when={result.loading}><p role="status">Loading model rates…</p></Show>
    <Show when={!result.loading && result()?.error}>{(error) =>
      <p class="error" role="alert">{error()} <button type="button" onClick={() => void refetch()}>Retry</button></p>
    }</Show>
    <Show when={!result.loading && result()?.page}>{(page) =>
      <Show when={page().rates.length} fallback={<p class="muted">{query().q ? "No rates match this search." : "No model rates registered."}</p>}>
        <label class="field">Registered rate version<select class="input" onChange={(event) => {
          const chosen = page().rates[Number(event.currentTarget.value) - 1];
          if (chosen) props.onSelect({ provider: chosen.provider, model: chosen.model, version: chosen.version });
          event.currentTarget.value = "";
        }}>
          <option value="">Choose a rate</option>
          <For each={page().rates}>{(entry, index) =>
            <option value={index() + 1}>{entry.provider} · {entry.model} · {entry.version}</option>
          }</For>
        </select></label>
      </Show>
    }</Show>
  </details>;
}
