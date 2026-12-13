import { FormField } from "../ui/form-field";
import { For, Show, createEffect, createSignal, on } from "solid-js";
import { formatNanoUsd, usdToNanoUsd } from "../budget";
import { byteLimitMessage } from "../display-values";
import { ActionButton, Dialog, Field, Input, TextArea } from "../ui";
import { subjectNames } from "./session-model";
import type { ResearchCommand, ResearchState, Subject } from "./types";

type DialogState = {
  open: boolean;
  busy: boolean;
  error: string;
  onOpenChange: (open: boolean) => void;
  restoreFocus: (event: Event) => void;
};

export function NewResearchSession(props: DialogState & {
  create: (command: Extract<ResearchCommand, { kind: "createSession" }>) => Promise<boolean>;
}) {
  const [title, setTitle] = createSignal("");
  const [subject, setSubject] = createSignal<Subject>("implementation");
  const [text, setText] = createSignal("");
  const changeOpen = (open: boolean) => { if (!props.busy) props.onOpenChange(open); };
  return <Dialog open={props.open} onOpenChange={changeOpen}>
    <Dialog.Content class="research-dialog" onCloseAutoFocus={props.restoreFocus}>
      <Dialog.Title>New research session</Dialog.Title>
      <Dialog.Description>Give Loop a question and the evidence you want it to investigate.</Dialog.Description>
      <form class="research-form" onSubmit={async (event) => {
        event.preventDefault();
        if (props.busy || !title().trim() || !text().trim()) return;
        if (await props.create({ kind: "createSession", title: title().trim(), subject: subject(), text: text().trim() })) {
          setTitle("");
          setText("");
        }
      }}>
        <Field required value={title()} onChange={setTitle}>
          <Field.Label>Session title</Field.Label>
          <Input onInput={(event) => event.currentTarget.setCustomValidity(byteLimitMessage("Session title", event.currentTarget.value, 160))} />
        </Field>
        <FormField.Select label="Subject" value={subject()} onChange={(event) => setSubject(event.currentTarget.value as Subject)}>
            <For each={Object.entries(subjectNames)}>{([value, label]) => <option value={value}>{label}</option>}</For>
          </FormField.Select>
        <Field required value={text()} onChange={setText}>
          <Field.Label>Question and evidence</Field.Label>
          <TextArea rows={4} onInput={(event) => event.currentTarget.setCustomValidity(byteLimitMessage("Question and evidence", event.currentTarget.value, 8192))} />
        </Field>
        <Show when={props.error}><p class="pattern-inline-error" role="alert">{props.error}</p></Show>
        <div class="research-actions">
          <ActionButton variant="tertiary" disabled={props.busy} onClick={() => changeOpen(false)}>Cancel</ActionButton>
          <ActionButton variant="primary" type="submit" busy={props.busy} busyLabel="Creating session…">Create session</ActionButton>
        </div>
      </form>
    </Dialog.Content>
  </Dialog>;
}

export function ResearchPolicy(props: DialogState & {
  policy: Pick<ResearchState, "autoRegister" | "capNanoUsd">;
  save: (command: Extract<ResearchCommand, { kind: "policy" }>) => Promise<boolean>;
}) {
  const [automatic, setAutomatic] = createSignal(props.policy.autoRegister);
  const [usd, setUsd] = createSignal(formatNanoUsd(String(props.policy.capNanoUsd)).replace(/[$,]/g, ""));
  const [formError, setFormError] = createSignal("");
  createEffect(on(() => props.open, (open) => {
    if (!open) return;
    setAutomatic(props.policy.autoRegister);
    setUsd(formatNanoUsd(String(props.policy.capNanoUsd)).replace(/[$,]/g, ""));
    setFormError("");
  }, { defer: true }));
  const changeOpen = (open: boolean) => { if (!props.busy) props.onOpenChange(open); };

  return <Dialog open={props.open} onOpenChange={changeOpen}>
    <Dialog.Content class="research-dialog" onCloseAutoFocus={props.restoreFocus}>
      <Dialog.Title>Registration policy</Dialog.Title>
      <Dialog.Description>
        Turning on automatic registration lets Loop periodically suggest follow-up experiments from completed implementation runs in this project.
        Model requests count toward the project budget. Every plan needs a sealed evaluation set and independent review before registration.
      </Dialog.Description>
      <form class="research-form" onSubmit={async (event) => {
        event.preventDefault();
        if (props.busy) return;
        setFormError("");
        let cap: bigint;
        try { cap = usdToNanoUsd(usd().trim()); }
        catch (error) {
          setFormError(error instanceof Error ? error.message : "Enter the per-experiment limit in USD.");
          return;
        }
        if (cap < 1n || cap > 9_000_000_000_000n) {
          setFormError("Enter a per-experiment limit of $0.000000001 to $9,000.");
          return;
        }
        await props.save({ kind: "policy", capNanoUsd: Number(cap), autoRegister: automatic() });
      }}>
        <FormField.Checkbox label="Automatically register eligible plans" checked={automatic()} onChange={(event) => setAutomatic(event.currentTarget.checked)} />
        <Field required value={usd()} onChange={setUsd}>
          <Field.Label>Per-experiment limit in USD</Field.Label>
          <Input inputMode="decimal" />
        </Field>
        <Show when={formError() || props.error}><p class="pattern-inline-error" role="alert">{formError() || props.error}</p></Show>
        <div class="research-actions">
          <ActionButton variant="tertiary" disabled={props.busy} onClick={() => changeOpen(false)}>Cancel</ActionButton>
          <ActionButton variant="primary" type="submit" busy={props.busy} busyLabel="Saving policy…">Save policy</ActionButton>
        </div>
      </form>
    </Dialog.Content>
  </Dialog>;
}
