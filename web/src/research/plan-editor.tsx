import { FormField } from "../ui/form-field";
import { createSignal, createUniqueId, For, Index, onCleanup, Show } from "solid-js";
import { errorMessage } from "../api";
import { formatNanoUsd, usdToNanoUsd } from "../budget";
import { byteLimitMessage } from "../display-values";
import { ActionButton, Surface, Text } from "../ui";
import { armFactors, armResourceIssue, changedFactors, maxArms, maxRepetitions, maxTrials, planBudget, planTrialCount, sourceSnapshotIssue } from "./plan-editor-model";
import type { Arm, EvalSet, Plan, Subject } from "./types";

type Draft = { plan: Plan; revision: number; budget: string };

const networkLabels: Record<Arm["network"], string> = { none: "Blocked", allowlisted: "Allowlisted" };
const armTextFields = ["model", "skill", "revision"] as const;

function newPlan(subject: Subject, evalSetId: string): Plan {
  const baseline: Arm = { id: "baseline", model: "", skill: "", revision: "", instructions: "", network: "none", memoryMiB: 1024, timeoutMs: 60_000 };
  return { question: "", subject, evalSetId, arms: [baseline, { ...baseline, id: "comparison-1" }], repetitions: 1, criteria: "", capNanoUsd: 0 };
}

function normalizePlan(plan: Plan): Plan {
  const question = plan.question.trim();
  const criteria = plan.criteria.trim();
  for (const [label, value] of [["Research question", question], ["Evaluation criteria", criteria]]) {
    if (!value || value.includes("\0")) throw new Error(`Enter ${label.toLowerCase()} as plain text.`);
    const error = byteLimitMessage(label, value, 2048);
    if (error) throw new Error(error);
  }
  if (!Number.isInteger(plan.repetitions) || plan.repetitions < 1 || plan.repetitions > maxRepetitions) {
    throw new Error(`Enter between 1 and ${maxRepetitions} repetitions per case and arm.`);
  }
  const ids = new Set<string>();
  const arms = plan.arms.map((input, index) => {
    const label = index === 0 ? "Baseline" : `Comparison ${index}`;
    const arm = { ...input, id: input.id.trim(), model: input.model.trim(), skill: input.skill.trim(), revision: input.revision.trim(),
      repositoryDigest: input.repositoryDigest?.trim(), documentDigest: input.documentDigest?.trim(),
      snapshot: input.snapshot?.trim() ? input.snapshot : undefined };
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(arm.id)) throw new Error(`${label} needs an arm ID with 1–128 letters, digits, hyphens, or underscores.`);
    if (ids.has(arm.id)) throw new Error(`${label} needs a unique arm ID.`);
    ids.add(arm.id);
    const resourceIssue = armResourceIssue(arm);
    if (resourceIssue) throw new Error(`${label} ${resourceIssue}`);
    for (const key of armTextFields) {
      if (!arm[key] || /[\s\p{Cc}]/u.test(arm[key])) throw new Error(`${label} needs a ${armFactors[key].toLowerCase()} without spaces or control characters.`);
      const error = byteLimitMessage(`${label} ${armFactors[key].toLowerCase()}`, arm[key], 128);
      if (error) throw new Error(error);
    }
    if (!arm.instructions.trim() || arm.instructions.includes("\0")) throw new Error(`${label} needs plain-text instructions.`);
    const instructionsError = byteLimitMessage(`${label} instructions`, arm.instructions, 8192);
    if (instructionsError) throw new Error(instructionsError);
    if (arm.snapshot) {
      if (arm.snapshot.includes("\0")) throw new Error(`${label} needs a plain-text source snapshot.`);
      const error = byteLimitMessage(`${label} source snapshot`, arm.snapshot, 65_536);
      if (error) throw new Error(error);
    }
    if (!Number.isInteger(arm.memoryMiB) || arm.memoryMiB < 128 || arm.memoryMiB > 8192) throw new Error(`${label} needs a memory limit from 128 to 8,192 MiB.`);
    if (!Number.isInteger(arm.timeoutMs) || arm.timeoutMs < 1000 || arm.timeoutMs > 900_000) throw new Error(`${label} needs a timeout from 1,000 to 900,000 ms.`);
    return arm;
  });
  const snapshotIssue = sourceSnapshotIssue(arms);
  if (snapshotIssue) throw new Error(snapshotIssue);
  return { ...plan, question, criteria, arms };
}

function TrialSummary(props: { plan: Plan; set?: EvalSet; live?: boolean }) {
  const count = () => planTrialCount(props.set?.cases.length, props.plan.arms.length, props.plan.repetitions);
  const factors = () => changedFactors(props.plan.arms);
  return <div class="issue-detail">
    <p aria-live={props.live ? "polite" : undefined}>
      <Show when={count() !== undefined} fallback="Choose an evaluation set and a whole number of repetitions to see the trial count.">
        <strong>{count()} planned {count() === 1 ? "trial" : "trials"}</strong>
        {` · ${props.set?.cases.length} cases × ${props.plan.arms.length} arms × ${props.plan.repetitions} repetitions`}
      </Show>
    </p>
    <Show when={(count() ?? 0) > maxTrials}><p class="error">Reduce the trial count to {maxTrials} or fewer.</p></Show>
    <Show when={factors().length} fallback={<Text tone="secondary">All arms use the same settings.</Text>}>
      <Text tone="secondary">{factors().join(" · ")}</Text>
    </Show>
  </div>;
}

function ArmEditor(props: { arm: Arm; index: number; locked: boolean; removable: boolean; onChange: (patch: Partial<Arm>) => void; onRemove: () => void }) {
  const label = () => props.index === 0 ? "Baseline" : `Comparison ${props.index}`;
  const repository = () => props.arm.repositoryDigest !== undefined;
  const repositoryDescription = createUniqueId();
  const documentDescription = createUniqueId();
  return <Surface as="section" bordered padding="compact" class="issue-detail" aria-label={label()}>
    <details>
      <summary class="wrap-path">{label()} · {props.arm.id || "Unnamed arm"}</summary>
      <div class="issue-detail">
        <FormField.Input label="Arm ID" value={props.arm.id} maxlength={128} required
          disabled={props.locked} onInput={(event) => props.onChange({ id: event.currentTarget.value })} />
        <For each={["model", "skill"] as const}>{(key) =>
          <FormField.Input label={armFactors[key]} value={props.arm[key]} maxlength={128} required
            disabled={props.locked} onInput={(event) => props.onChange({ [key]: event.currentTarget.value })} />
        }</For>
        <FormField.Select label="Source" disabled={props.locked} value={repository() ? "repository" : "snapshot"}
          onChange={(event) => props.onChange(event.currentTarget.value === "repository"
            ? { repositoryDigest: "", snapshot: undefined } : { repositoryDigest: undefined })}>
          <option value="snapshot">Case input or frozen text</option>
          <option value="repository">Managed repository</option>
        </FormField.Select>
        <FormField.Input label={repository() ? "Git commit" : armFactors.revision} value={props.arm.revision} maxlength={repository() ? 64 : 128} required spellcheck={false}
            disabled={props.locked} onInput={(event) => props.onChange({ revision: event.currentTarget.value })} />
        <Show when={repository()} fallback={<>
          <FormField.TextArea label={armFactors.snapshot} rows={3} value={props.arm.snapshot ?? ""} maxlength={65_536}
            disabled={props.locked} onInput={(event) => props.onChange({ snapshot: event.currentTarget.value })} />
          <Text role="meta" as="p" tone="secondary">For a text comparison across revisions, attach a distinct frozen snapshot to each arm.</Text>
        </>}>
          <FormField.Input label="Managed repository digest" value={props.arm.repositoryDigest ?? ""} maxlength={64} required
            spellcheck={false} aria-describedby={repositoryDescription} disabled={props.locked}
            onInput={(event) => props.onChange({ repositoryDigest: event.currentTarget.value })} />
          <Text role="meta" as="p" tone="secondary" id={repositoryDescription}>Use the SHA-256 digest of a project-managed archive. Its checkout must match the full Git commit.</Text>
        </Show>
        <FormField.TextArea label={armFactors.instructions} rows={3} required value={props.arm.instructions} maxlength={8192}
          disabled={props.locked} onInput={(event) => props.onChange({ instructions: event.currentTarget.value })} />
        <FormField.Select label={armFactors.network} value={props.arm.network} disabled={props.locked}
          onChange={(event) => props.onChange(event.currentTarget.value === "allowlisted"
            ? { network: "allowlisted" } : { network: "none", documentDigest: undefined })}>
          <option value="none">{networkLabels.none}</option>
          <option value="allowlisted">{networkLabels.allowlisted}</option>
        </FormField.Select>
        <Show when={props.arm.network === "allowlisted"}>
          <FormField.Input label="Pinned document digest" value={props.arm.documentDigest ?? ""} maxlength={64} required
            spellcheck={false} aria-describedby={documentDescription} disabled={props.locked}
            onInput={(event) => props.onChange({ documentDigest: event.currentTarget.value || undefined })} />
          <Text role="meta" as="p" tone="secondary" id={documentDescription}>Use the SHA-256 digest of an external document pinned by your project.</Text>
        </Show>
        <FormField.Input label="Memory limit in MiB" type="number" min={128} max={8192} required
          disabled={props.locked} value={Number.isNaN(props.arm.memoryMiB) ? "" : props.arm.memoryMiB}
          onInput={(event) => props.onChange({ memoryMiB: event.currentTarget.valueAsNumber })} />
        <FormField.Input label="Timeout in ms" type="number" min={1000} max={900_000} required
          disabled={props.locked} value={Number.isNaN(props.arm.timeoutMs) ? "" : props.arm.timeoutMs}
          onInput={(event) => props.onChange({ timeoutMs: event.currentTarget.valueAsNumber })} />
        <Show when={props.removable}>
          <div class="runtime-actions"><ActionButton variant="tertiary" disabled={props.locked} onClick={props.onRemove}>Remove arm</ActionButton></div>
        </Show>
      </div>
    </details>
  </Surface>;
}

export function PlanEditor(props: {
  plan?: Plan;
  subject: Subject;
  revision: number;
  evalSets: EvalSet[];
  busy?: boolean;
  disabled?: boolean;
  error?: string;
  onSave: (plan: Plan, baseRevision: number) => Promise<boolean>;
  onOpenEvalSets: () => void;
  onEditingChange?: (editing: boolean) => void;
}) {
  const [draft, setDraft] = createSignal<Draft>();
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  const locked = () => saving() || props.busy || props.disabled;
  const stale = () => draft()?.revision !== props.revision;
  const findSet = (id: string) => props.evalSets.find((item) => item.id === id);
  let questionInput: HTMLTextAreaElement | undefined;
  let editButton: HTMLButtonElement | undefined;
  let armEditors: HTMLDivElement | undefined;

  onCleanup(() => { if (draft()) props.onEditingChange?.(false); });

  function edit() {
    const saved = props.plan;
    const plan = saved ? { ...saved, arms: saved.arms.map((arm) => ({ ...arm })) }
      : newPlan(props.subject, props.evalSets[0]?.id ?? "");
    setDraft({ plan, revision: props.revision, budget: plan.capNanoUsd ? formatNanoUsd(String(plan.capNanoUsd)).replace(/[$,]/g, "") : "" });
    setError("");
    props.onEditingChange?.(true);
    questionInput?.focus();
  }

  function close() {
    setDraft(undefined);
    setError("");
    props.onEditingChange?.(false);
    editButton?.focus();
  }

  function updatePlan(patch: Partial<Plan>) {
    setDraft((current) => current && { ...current, plan: { ...current.plan, ...patch } });
  }

  function addArm() {
    const arms = draft()?.plan.arms;
    if (!arms?.length || arms.length >= maxArms) return;
    let number = arms.length;
    while (arms.some((arm) => arm.id === `comparison-${number}`)) number++;
    updatePlan({ arms: [...arms, { ...arms[0], id: `comparison-${number}` }] });
    const summary = armEditors?.querySelectorAll("summary")[arms.length];
    if (summary?.parentElement instanceof HTMLDetailsElement) summary.parentElement.open = true;
    summary?.focus();
  }

  async function save() {
    const current = draft();
    if (!current || locked() || stale()) return;
    setError("");
    setSaving(true);
    try {
      const evaluationSet = findSet(current.plan.evalSetId);
      if (!evaluationSet) throw new Error("Choose an evaluation set before saving the plan.");
      const plan = normalizePlan(current.plan);
      const count = planTrialCount(evaluationSet.cases.length, plan.arms.length, plan.repetitions);
      if (count !== undefined && count > maxTrials) throw new Error(`Reduce the trial count to ${maxTrials} or fewer.`);
      const capNanoUsd = planBudget(usdToNanoUsd(current.budget.trim()));
      if (await props.onSave({ ...plan, capNanoUsd }, current.revision)) close();
    } catch (cause) {
      setError(errorMessage(cause, "Could not save the plan."));
    } finally {
      setSaving(false);
      if (!draft()) editButton?.focus();
    }
  }

  return <Surface as="section" bordered padding="compact" class="issue-detail" aria-label="Plan editing">
    <Show when={draft()} fallback={<>
      <div class="runtime-actions">
        <ActionButton ref={editButton} variant="secondary" disabled={locked()} onClick={edit}>{props.plan ? "Edit plan" : "Draft plan"}</ActionButton>
        <ActionButton variant="tertiary" onClick={props.onOpenEvalSets}>Evaluation sets</ActionButton>
      </div>
    </>}>{(current) =>
      <form aria-label="Edit experiment plan" noValidate onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <Show when={stale()}>
          <div class="issue-detail">
            <p class="error" role="alert">A newer plan revision is available. Load it before saving.</p>
            <div class="runtime-actions"><ActionButton variant="secondary" disabled={locked()} onClick={edit}>Discard edits and load latest plan</ActionButton></div>
          </div>
        </Show>
        <FormField.TextArea label="Research question" ref={questionInput} rows={3} required maxlength={2048}
          value={current().plan.question} disabled={locked()} onInput={(event) => updatePlan({ question: event.currentTarget.value })} />
        <FormField.Select label="Evaluation set" required disabled={locked()} value={current().plan.evalSetId}
          onChange={(event) => updatePlan({ evalSetId: event.currentTarget.value })}>
          <option value="" selected={!findSet(current().plan.evalSetId)}>Choose an evaluation set</option>
          <For each={props.evalSets}>{(set) => <option value={set.id} selected={set.id === current().plan.evalSetId}>{set.name} · {set.cases.length} cases</option>}</For>
        </FormField.Select>
        <div class="runtime-actions"><ActionButton variant="tertiary" onClick={props.onOpenEvalSets}>Evaluation sets</ActionButton></div>
        <FormField.Input label="Repetitions per case and arm" type="number" required min={1} max={maxRepetitions}
          value={Number.isNaN(current().plan.repetitions) ? "" : current().plan.repetitions} disabled={locked()}
          onInput={(event) => updatePlan({ repetitions: event.currentTarget.valueAsNumber })} />
        <TrialSummary plan={current().plan} set={findSet(current().plan.evalSetId)} live />
        <FormField.TextArea label="Evaluation criteria" rows={3} required maxlength={2048}
          value={current().plan.criteria} disabled={locked()} onInput={(event) => updatePlan({ criteria: event.currentTarget.value })} />
        <FormField.Input label="Budget cap in USD" inputmode="decimal" maxlength={14} required
          value={current().budget} disabled={locked()} onInput={(event) => {
            const budget = event.currentTarget.value;
            setDraft((previous) => previous && { ...previous, budget });
          }} />
        <div class="issue-detail" ref={armEditors}>
          <Text role="label" as="h4">Experiment arms</Text>
          <Index each={current().plan.arms}>{(arm, index) =>
            <ArmEditor arm={arm()} index={index} locked={Boolean(locked())} removable={index > 0 && current().plan.arms.length > 2}
              onChange={(patch) => updatePlan({ arms: current().plan.arms.map((item, itemIndex) => itemIndex === index ? { ...item, ...patch } : item) })}
              onRemove={() => updatePlan({ arms: current().plan.arms.filter((_, itemIndex) => itemIndex !== index) })} />
          }</Index>
          <div class="runtime-actions"><ActionButton variant="secondary" disabled={locked() || current().plan.arms.length >= maxArms} onClick={addArm}>Add arm</ActionButton></div>
        </div>
        <Show when={error() || props.error}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
        <div class="runtime-actions">
          <ActionButton variant="primary" type="submit" disabled={locked() || stale()}>{saving() ? "Saving…" : "Save plan"}</ActionButton>
          <ActionButton variant="tertiary" disabled={saving()} onClick={close}>Cancel</ActionButton>
        </div>
      </form>
    }</Show>
  </Surface>;
}
