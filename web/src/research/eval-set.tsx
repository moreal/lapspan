import { FormField } from "../ui/form-field";
import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { errorMessage } from "../api";
import { ActionButton, Dialog, Surface, Text } from "../ui";
import { caseIdPattern, evaluationSetCommand, maxCases } from "./eval-set-model";
import type { EvalCase, EvalSet, ResearchCommand } from "./types";

type EvalSetCommand = Extract<ResearchCommand, { kind: "evalSet" }>;
type LoadSource = (runId: string) => Promise<EvalCase>;

function EvalCaseFields(props: { caseKey: string; index: number; locked: boolean; loadSource?: LoadSource; onRemove?: () => void }) {
  const [sourceRun, setSourceRun] = createSignal("");
  const [source, setSource] = createSignal<EvalCase>();
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal("");
  let input: HTMLTextAreaElement | undefined;
  let snapshot: HTMLTextAreaElement | undefined;
  let requestVersion = 0;
  onCleanup(() => { requestVersion++; });

  async function loadSource() {
    const runId = sourceRun().trim();
    if (!props.loadSource || props.locked || loading() || !runId) return;
    setError("");
    setSource(undefined);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(runId)) {
      setError("Enter a source run ID with 1–128 letters, digits, hyphens, or underscores.");
      return;
    }
    const version = ++requestVersion;
    setLoading(true);
    try {
      const candidate = await props.loadSource(runId);
      if (version !== requestVersion) return;
      if (candidate.sourceRun !== runId || !candidate.input.trim()) throw new Error("This source run has no usable case input.");
      setSource(candidate);
    } catch (cause) {
      if (version === requestVersion) setError(errorMessage(cause, "Could not load the source run."));
    } finally {
      if (version === requestVersion) setLoading(false);
    }
  }

  function useSource(item: EvalCase) {
    if (props.locked) return;
    if (input) input.value = item.input;
    if (snapshot) snapshot.value = item.snapshot ?? "";
    setSource(undefined);
    input?.focus();
  }

  return <Surface as="section" bordered padding="compact" class="issue-detail" aria-label={`Case ${props.index + 1}`}>
    <Text as="h3" role="label">Case {props.index + 1}</Text>
    <FormField.Input label="Case ID" name={`${props.caseKey}-id`} value={`case-${props.caseKey}`} required maxlength={128}
      pattern={caseIdPattern} readOnly={props.locked} />
    <FormField.TextArea label="Input" ref={input} name={`${props.caseKey}-input`} rows={3} required maxlength={8192}
      readOnly={props.locked} />
    <FormField.TextArea label="Expected output" name={`${props.caseKey}-expected`} rows={3}
      required maxlength={8192} readOnly={props.locked} />
    <details>
      <summary>Source evidence</summary>
      <div class="issue-detail">
        <FormField.Input label="Source run ID" name={`${props.caseKey}-sourceRun`} maxlength={128} readOnly={props.locked}
          value={sourceRun()} onInput={(event) => {
            requestVersion++;
            setLoading(false);
            setError("");
            setSource(undefined);
            setSourceRun(event.currentTarget.value);
          }} onKeyDown={(event) => {
            if (event.key !== "Enter" || event.isComposing || !props.loadSource) return;
            event.preventDefault();
            void loadSource();
          }} />
        <Show when={props.loadSource}>
          <div class="runtime-actions"><ActionButton disabled={props.locked || !sourceRun().trim()} busy={loading()}
            busyLabel="Loading source run…" onClick={() => void loadSource()}>Load source run</ActionButton></div>
          <Show when={error()}>{(message) => <p role="alert" class="error">{message()}</p>}</Show>
          <Show when={source()}>{(item) =>
            <Surface bordered padding="compact" class="issue-detail" aria-label="Source run preview">
              <Text as="h4" role="label">Recorded input</Text>
              <Text>{item().input}</Text>
              <Show when={item().snapshot}>{(content) => <details><summary>Recorded snapshot</summary><Text>{content()}</Text></details>}</Show>
              <div class="runtime-actions"><ActionButton disabled={props.locked} onClick={() => useSource(item())}>Use source evidence</ActionButton></div>
            </Surface>
          }</Show>
        </Show>
        <FormField.TextArea label="Snapshot contents" ref={snapshot} name={`${props.caseKey}-snapshot`} rows={3}
          maxlength={65_536} readOnly={props.locked} />
        <Text role="meta" as="p" tone="secondary">Paste the frozen source fixture used as input for this case.</Text>
      </div>
    </details>
    <Show when={props.onRemove}>
      <div class="runtime-actions">
        <ActionButton variant="tertiary" disabled={props.locked} onClick={() => props.onRemove?.()}>Remove case {props.index + 1}</ActionButton>
      </div>
    </Show>
  </Surface>;
}

function EvalSetForm(props: { locked: boolean; saving: boolean; error?: string; loadSource?: LoadSource; onCancel: () => void; onCreate: (command: EvalSetCommand) => Promise<void> }) {
  const [caseKeys, setCaseKeys] = createSignal(["1"]);
  const [error, setError] = createSignal("");
  let nextCaseKey = 2;
  let nameInput: HTMLInputElement | undefined;
  let cases: HTMLDivElement | undefined;

  onMount(() => nameInput?.focus());

  function addCase() {
    if (caseKeys().length >= maxCases) return;
    const key = String(nextCaseKey++);
    setCaseKeys((current) => [...current, key]);
    cases?.querySelector<HTMLInputElement>(`input[name="${key}-id"]`)?.focus();
  }

  function removeCase(key: string, index: number) {
    if (caseKeys().length <= 1) return;
    setCaseKeys((current) => current.filter((item) => item !== key));
    const next = caseKeys()[Math.min(index, caseKeys().length - 1)];
    cases?.querySelector<HTMLInputElement>(`input[name="${next}-id"]`)?.focus();
  }

  async function submit(form: HTMLFormElement) {
    if (props.locked) return;
    setError("");
    try {
      const command = evaluationSetCommand(new FormData(form), caseKeys());
      await props.onCreate(command);
    } catch (cause) {
      setError(errorMessage(cause, "Could not create the evaluation set."));
    }
  }

  return <form class="issue-detail" aria-label="New evaluation set" onSubmit={(event) => { event.preventDefault(); void submit(event.currentTarget); }}>
    <FormField.Input label="Evaluation set name" ref={nameInput} name="name" required maxlength={160} readOnly={props.locked} />
    <div class="issue-detail" ref={cases}>
      <For each={caseKeys()}>{(key, index) =>
        <EvalCaseFields caseKey={key} index={index()} locked={props.locked} loadSource={props.loadSource}
          onRemove={caseKeys().length > 1 ? () => removeCase(key, index()) : undefined} />
      }</For>
    </div>
    <div class="runtime-actions"><ActionButton disabled={props.locked || caseKeys().length >= maxCases} onClick={addCase}>Add case</ActionButton></div>
    <Show when={error() || props.error}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <div class="runtime-actions">
      <ActionButton variant="primary" type="submit" disabled={props.locked}>{props.saving ? "Creating…" : "Create evaluation set"}</ActionButton>
      <ActionButton variant="tertiary" disabled={props.saving} onClick={props.onCancel}>Cancel</ActionButton>
    </div>
  </form>;
}

function EvalSetDetails(props: { set: EvalSet }) {
  return <Surface bordered padding="compact" class="issue-detail">
    <details>
      <summary class="wrap-path">{props.set.name} · {props.set.cases.length} {props.set.cases.length === 1 ? "case" : "cases"}</summary>
      <div class="issue-detail">
        <div><Text role="meta" tone="secondary">Set digest</Text> <Text role="code" class="wrap-path">{props.set.digest}</Text></div>
        <For each={props.set.cases}>{(item) =>
          <details>
            <summary class="wrap-path">{item.id}</summary>
            <div class="issue-detail">
              <Text as="h3" role="label">Case input</Text><Text>{item.input}</Text>
              <Show when={item.sourceRun}>{(run) => <div><Text role="meta" tone="secondary">Source run</Text> <Text role="code" class="wrap-path">{run()}</Text></div>}</Show>
              <Show when={item.snapshot}>{(snapshot) => <details><summary>Frozen snapshot</summary><Text>{snapshot()}</Text></details>}</Show>
            </div>
          </details>
        }</For>
      </div>
    </details>
  </Surface>;
}

export function EvalSetDialog(props: {
  open: boolean;
  evalSets: EvalSet[];
  busy?: boolean;
  disabled?: boolean;
  error?: string;
  loadSource?: LoadSource;
  onOpenChange: (open: boolean) => void;
  onCreate: (command: EvalSetCommand) => Promise<boolean>;
}) {
  const [creating, setCreating] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [saved, setSaved] = createSignal(false);
  const locked = () => Boolean(props.disabled || props.busy || saving());
  let opener: HTMLElement | undefined;
  let newButton: HTMLButtonElement | undefined;

  function closeForm() {
    setCreating(false);
    newButton?.focus();
  }

  async function create(command: EvalSetCommand) {
    if (locked()) return;
    setSaving(true);
    try {
      if (await props.onCreate(command)) {
        setSaved(true);
        closeForm();
      }
    } finally {
      setSaving(false);
      if (!creating()) newButton?.focus();
    }
  }

  function openChange(open: boolean) {
    if (saving()) return;
    if (!open) {
      setCreating(false);
      setSaved(false);
    }
    props.onOpenChange(open);
  }

  return <Dialog open={props.open} onOpenChange={openChange}>
    <Dialog.Content onOpenAutoFocus={() => {
      const active = document.activeElement;
      opener = active instanceof HTMLElement ? active : undefined;
    }} onCloseAutoFocus={(event) => {
      event.preventDefault();
      opener?.focus();
    }}>
      <div class="issue-detail">
        <Dialog.Title>Evaluation sets</Dialog.Title>
        <Dialog.Description>Each saved set fixes the cases used across all arms. Expected outputs are available to the evaluator.</Dialog.Description>
        <Show when={creating()} fallback={<>
          <Show when={saved()}><p role="status">Evaluation set created.</p></Show>
          <For each={props.evalSets} fallback={<Text tone="secondary">No evaluation sets yet.</Text>}>
            {(set) => <EvalSetDetails set={set} />}
          </For>
          <div class="runtime-actions">
            <ActionButton ref={newButton} variant="primary" disabled={locked()} onClick={() => { setSaved(false); setCreating(true); }}>New evaluation set</ActionButton>
            <Dialog.Close>Close</Dialog.Close>
          </div>
        </>}>
          <EvalSetForm locked={locked()} saving={saving()} error={props.error} loadSource={props.loadSource} onCancel={closeForm} onCreate={create} />
        </Show>
      </div>
    </Dialog.Content>
  </Dialog>;
}
