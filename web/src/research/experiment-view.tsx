import { FormField } from "../ui/form-field";
import { createMemo, createSignal, createUniqueId, For, Index, Show } from "solid-js";
import { formatNanoUsd } from "../budget";
import { duration } from "../insights/trajectory-format";
import { ActionButton, Badge, DataTable, EmptyState, numericColumn, Surface, Text, textColumn } from "../ui";
import { AgentAvatar } from "../ui/agent-avatar";
import { ConfirmationDialog } from "../ui/confirmation-dialog";
import { PinnedTrialEvidence } from "./experiment-evidence";
import { alignEvents, armDifferences, armFields, experimentResults, networkLabel, pinEvidence, trialPassed } from "./experiment-model";
import type { Arm, EvalSet, ObservationEvent, ResearchCommand, ResearchExperiment, SandboxReadback, Trial } from "./types";
import "./experiment.css";

const fieldLabels: Record<typeof armFields[number], string> = {
  id: "Condition ID",
  model: "Model",
  skill: "Skill",
  revision: "Source revision",
  network: "Network",
  memoryMiB: "Memory limit",
  timeoutMs: "Time limit",
  instructions: "Instructions",
  snapshot: "Condition snapshot",
  repositoryDigest: "Repository SHA-256",
  documentDigest: "Document SHA-256",
};
const optionalArmFields = new Set(["snapshot", "repositoryDigest", "documentDigest"]);

const phaseLabels: Record<string, string> = {
  queued: "Queued", running: "Running", evaluating: "Evaluating", completed: "Completed", held: "Held",
  cancelled: "Cancelled", rolled_back: "Rolled back", scoring: "Scoring", passed: "Passed", failed: "Failed",
};
const decisionLabels = { adopt: "Adopt", hold: "Hold", reject: "Reject" };
const decisionTones = { adopt: "success", hold: "waiting", reject: "danger" } as const;
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
const difference = new Intl.NumberFormat(undefined, { signDisplay: "exceptZero", maximumFractionDigits: 1 });
const repetitions = (count: number) => Array.from({ length: count }, (_, index) => index + 1);
const amount = (value: number | bigint) => formatNanoUsd(value.toString());

function fieldValue(arm: Arm, field: typeof armFields[number]) {
  switch (field) {
    case "network": return networkLabel(arm.network);
    case "memoryMiB": return `${arm.memoryMiB} MiB`;
    case "timeoutMs": return duration(arm.timeoutMs);
    default: return arm[field] || "None";
  }
}

function ConditionValue(props: { arm: Arm; field: typeof armFields[number] }) {
  return <Show when={props.field === "snapshot" && props.arm.snapshot} fallback={fieldValue(props.arm, props.field)}>
    {snapshot => <details class="experiment-disclosure">
      <summary>View snapshot</summary>
      <pre class="experiment-evidence" tabIndex={0}>{snapshot()}</pre>
    </details>}
  </Show>;
}

function points(value?: number) {
  return value === undefined ? "Unavailable" : `${difference.format(value * 100)} pp`;
}

function SandboxDetails(props: { sandbox: SandboxReadback; actual: Arm }) {
  const memoryMiB = () => props.sandbox.memoryBytes / 1_048_576;
  return <dl class="experiment-meta" aria-label="Environment readback">
    <div><dt>CPU limit</dt><dd>{props.sandbox.cpuPercent}%</dd></div>
    <div><dt>Process limit</dt><dd>{props.sandbox.maxProcesses}</dd></div>
    <div><dt>Workspace</dt><dd>{props.sandbox.workspace}</dd></div>
    <Show when={props.sandbox.network !== props.actual.network}>
      <div><dt>Readback network</dt><dd>{props.sandbox.network}</dd></div>
    </Show>
    <Show when={memoryMiB() !== props.actual.memoryMiB}>
      <div><dt>Readback memory limit</dt><dd>{memoryMiB()} MiB</dd></div>
    </Show>
    <Show when={props.sandbox.timeoutMs !== props.actual.timeoutMs}>
      <div><dt>Readback time limit</dt><dd>{duration(props.sandbox.timeoutMs)}</dd></div>
    </Show>
    <div><dt>Model version</dt><dd>{props.sandbox.modelProvider} · {props.sandbox.modelVersion}</dd></div>
    <div><dt>Runtime digest</dt><dd><code>{props.sandbox.runtimeDigest}</code></dd></div>
    <div><dt>Input digest</dt><dd><code>{props.sandbox.inputDigest}</code></dd></div>
    <div><dt>Instructions digest</dt><dd><code>{props.sandbox.instructionsDigest}</code></dd></div>
  </dl>;
}

function ExperimentAction(props: {
  action: "cancel" | "rollback";
  experimentId: string;
  previousVersion?: string;
  pending: boolean;
  send: (command: ResearchCommand) => void;
}) {
  const rollback = () => props.action === "rollback";
  const label = () => rollback() ? "Roll back Loop" : "Cancel experiment";
  return <ConfirmationDialog trigger={{ label: label(), disabled: props.pending }} title={label()}
    description={rollback()
      ? <>Restore {props.previousVersion ? <code>{props.previousVersion}</code> : "the built-in Loop"} as the active version?</>
      : "Stop this experiment? Recorded trial results will remain available."}
    cancelLabel="Keep current"
    confirm={{
      label: label(), disabled: props.pending,
      run: () => props.send({ kind: props.action, experimentId: props.experimentId }),
    }} />;
}

function TrialCard(props: { arm: Arm; trial?: Trial }) {
  const titleId = createUniqueId();
  const observation = () => props.trial?.observation;
  const differences = createMemo(() => armDifferences(props.arm, observation()?.actual));
  const pinned = createMemo(() => pinEvidence(props.arm, observation()));
  const drifted = () => differences().length > 0 || pinned().drifted;
  const outcome = () => trialPassed(props.arm, props.trial);
  const label = () => {
    if (outcome() === true) return "Passed";
    if (outcome() === false) return "Failed";
    if (observation() && (!observation()?.complete || drifted() || pinned().missing)) return "On hold";
    if (props.trial?.status === "passed") return "Unverified";
    return props.trial ? phaseLabels[props.trial.status] ?? props.trial.status : "Trial unavailable";
  };
  return <Surface as="article" variant="subtle" padding="compact" class="experiment-trial" aria-labelledby={titleId}>
    <div class="experiment-section-header">
      <h3 id={titleId}>{props.arm.id}</h3>
      <Badge tone={outcome() === true ? "success" : label() === "Failed" ? "danger" : label() === "On hold" ? "waiting" : "neutral"}>
        {label()}
      </Badge>
    </div>
    <Text tone="secondary" role="meta" as="p">{props.arm.model} · Network {networkLabel(props.arm.network).toLowerCase()}</Text>
    <Show when={props.trial?.reason}>{reason => <Text>{reason()}</Text>}</Show>
    <Show when={observation()} fallback={<Text as="p" role="meta" tone="secondary">No execution evidence recorded.</Text>}>
      {record => <>
        <div class="experiment-trial-stats">
          <span>{duration(record().durationMs)}</span>
          <span>{amount(record().costNanoUsd)} recorded</span>
          <Show when={!record().complete || pinned().missing}><Badge tone="waiting">Incomplete evidence</Badge></Show>
          <Show when={drifted()}><Badge tone="danger">Configuration drift</Badge></Show>
        </div>
        <PinnedTrialEvidence arm={props.arm} observation={record()} />
        <details class="experiment-disclosure">
          <summary>Recorded output</summary>
          <Show when={record().output} fallback={<Text as="p" role="meta" tone="secondary">Output was empty.</Text>}>
            <pre class="experiment-evidence" tabIndex={0}>{record().output}</pre>
          </Show>
        </details>
        <details class="experiment-disclosure" open={differences().length > 0 || props.trial?.status === "held"}>
          <summary>Sandbox and configuration</summary>
          <DataTable label={`Sandbox and configuration for ${props.arm.id}`}
            columns={[textColumn("Setting"), textColumn("Planned"), textColumn("Observed")]} scroll="page" density="high">
            <For each={armFields.filter(field => !optionalArmFields.has(field) || differences().includes(field) || (field === "snapshot" && props.arm.snapshot))}>{field => <tr data-drift={differences().includes(field) || undefined}>
              <th scope="row">{fieldLabels[field]}</th>
              <td><ConditionValue arm={props.arm} field={field} /></td>
              <td>
                <ConditionValue arm={record().actual} field={field} />
                <Show when={differences().includes(field)}> <Badge tone="danger">Changed</Badge></Show>
              </td>
            </tr>}</For>
          </DataTable>
          <Show when={record().sandbox}>{sandbox => <SandboxDetails sandbox={sandbox()} actual={record().actual} />}</Show>
        </details>
      </>}
    </Show>
  </Surface>;
}

function EventEvidence(props: { condition: string; event?: ObservationEvent }) {
  const timing = () => {
    const { startedAtMs, finishedAtMs } = props.event ?? {};
    if (startedAtMs !== undefined && finishedAtMs !== undefined && finishedAtMs >= startedAtMs) {
      return duration(finishedAtMs - startedAtMs);
    }
  };
  return <div class="experiment-event-evidence">
    <Text as="h4" role="label">{props.condition}</Text>
    <Show when={props.event} fallback={<Text as="p" role="meta" tone="secondary">No matching event in this trace.</Text>}>
      {event => <>
        <Text role="label" as="p">{event().name}</Text>
        <Show when={event().kind || timing()}>
          <Text as="p" role="meta" tone="secondary">{[event().kind, timing()].filter(Boolean).join(" · ")}</Text>
        </Show>
        <Show when={event().parent}>{parent => <Text as="p" role="meta" tone="secondary">Parent {parent()}</Text>}</Show>
        <Show when={event().input}>{input => <><Text role="meta" as="p">Input</Text><pre class="experiment-evidence" tabIndex={0}>{input()}</pre></>}</Show>
        <Show when={event().output}>{output => <><Text role="meta" as="p">Output</Text><pre class="experiment-evidence" tabIndex={0}>{output()}</pre></>}</Show>
        <Show when={!event().input && !event().output}>
          <Text as="p" role="meta" tone="secondary">No input or output preview recorded.</Text>
        </Show>
      </>}
    </Show>
  </div>;
}

function TrajectoryComparison(props: { arms: readonly Arm[]; trials: readonly (Trial | undefined)[]; selectionKey: string }) {
  const titleId = createUniqueId();
  const inspectorId = createUniqueId();
  const [pair, setPair] = createSignal<[number, number]>([0, 1]);
  const [picked, setPicked] = createSignal<{ scope: string; row: number; trigger: HTMLButtonElement }>();
  let inspector: HTMLElement | undefined;
  const left = () => props.arms[pair()[0]];
  const right = () => props.arms[pair()[1]];
  const leftObservation = () => props.trials[pair()[0]]?.observation;
  const rightObservation = () => props.trials[pair()[1]]?.observation;
  const scope = () => JSON.stringify([props.selectionKey, left().id, right().id, Boolean(leftObservation()), Boolean(rightObservation())]);
  const rows = createMemo(() => alignEvents(leftObservation()?.events ?? [], rightObservation()?.events ?? []));
  const selection = () => picked()?.scope === scope() ? picked() : undefined;
  function setSide(side: number, index: number) {
    const [a, b] = pair();
    if (index === pair()[1 - side]) return;
    setPair(side === 0 ? [index, b] : [a, index]);
    setPicked(undefined);
  }
  function close() {
    const trigger = selection()?.trigger;
    setPicked(undefined);
    trigger?.focus();
  }
  return <section class="experiment-trajectory" aria-labelledby={titleId}>
    <div class="experiment-section-header">
      <Text as="h3" role="section" id={titleId}>Compare trajectories</Text>
      <Show when={props.arms.length > 2}>
        <div class="experiment-controls">
          <For each={["First trajectory", "Second trajectory"]}>{(label, side) => <FormField.Select label={label} value={pair()[side()]} onChange={event => setSide(side(), Number(event.currentTarget.value))}>
              <Index each={props.arms}>{(arm, index) => <option value={index} disabled={index === pair()[1 - side()]}>{arm().id}</option>}</Index>
            </FormField.Select>}</For>
        </div>
      </Show>
    </div>
    <Show when={rows().length} fallback={<EmptyState compact title="No trajectory events recorded for these trials." />}>
      <Show when={!leftObservation()?.events.length || !rightObservation()?.events.length}>
        <Text as="p" role="meta" tone="secondary">
          No trace recorded for {!leftObservation()?.events.length ? left().id : right().id}.
        </Text>
      </Show>
      <div class="experiment-trajectory-layout">
        <DataTable label="Ordered execution events" columns={[textColumn(left().id), textColumn(right().id), textColumn("Evidence")]}
          scroll="page" density="high">
          <Index each={rows()}>{(row, index) => <tr data-selected={selection()?.row === index || undefined}>
            <td>{row().baseline?.name ?? (leftObservation()?.events.length ? "Unpaired" : "Unavailable")}</td>
            <td>{row().candidate?.name ?? (rightObservation()?.events.length ? "Unpaired" : "Unavailable")}</td>
            <td><ActionButton variant="tertiary" class="experiment-inspect-button" aria-pressed={selection()?.row === index}
              aria-controls={selection()?.row === index ? inspectorId : undefined}
              aria-label={`Inspect step ${index + 1}: ${row().baseline?.name ?? row().candidate?.name}`}
              onClick={event => {
                setPicked({ scope: scope(), row: index, trigger: event.currentTarget });
                inspector?.focus({ preventScroll: true });
                inspector?.scrollIntoView({ block: "nearest" });
              }}>Inspect</ActionButton></td>
          </tr>}</Index>
        </DataTable>
        <Show when={selection() && rows()[selection()!.row]}>
          {row => <Surface as="section" variant="subtle" padding="compact" id={inspectorId} tabIndex={-1} ref={element => { inspector = element; }}
            aria-label="Event inspector" class="experiment-inspector" onKeyDown={event => {
              if (event.key === "Escape") {
                event.stopPropagation();
                close();
              }
            }}>
            <div class="experiment-section-header">
              <Text role="section" as="h4">Event inspector</Text>
              <ActionButton variant="tertiary" size="medium" onClick={close}>Close</ActionButton>
            </div>
            <EventEvidence condition={left().id} event={row().baseline} />
            <EventEvidence condition={right().id} event={row().candidate} />
          </Surface>}
        </Show>
      </div>
    </Show>
  </section>;
}

export function ExperimentView(props: {
  experiment: ResearchExperiment;
  evalSet?: EvalSet;
  activeLoopVersion?: string | null;
  pending: boolean;
  send: (command: ResearchCommand) => void;
}) {
  const resultsId = createUniqueId();
  const casesId = createUniqueId();
  const planId = createUniqueId();
  const plan = () => props.experiment.plan;
  const finding = () => props.experiment.finding;
  const evalSet = () => props.evalSet?.id === plan().evalSetId ? props.evalSet : undefined;
  const caseIds = createMemo(() => evalSet()?.cases.map(({ id }) => id) ?? [...new Set(props.experiment.trials.map(({ caseId }) => caseId))].sort());
  const result = createMemo(() => experimentResults(plan().arms, plan().repetitions, caseIds(), props.experiment.trials));
  const [selection, setSelection] = createSignal<{ id: string; caseId: string; repetition: number }>();
  const current = () => {
    const selected = selection();
    if (selected?.id === props.experiment.id && caseIds().includes(selected.caseId)) return selected;
  };
  const caseId = () => current()?.caseId ?? caseIds()[0];
  const repetition = () => current()?.repetition ?? 1;
  const selectedCase = createMemo(() => result().cases.find(({ id }) => id === caseId()));
  const caseInput = createMemo(() => evalSet()?.cases.find(({ id }) => id === caseId()));
  const attempts = () => selectedCase()?.repetitions[repetition() - 1] ?? [];
  const select = (id: string, repeat: number) => setSelection({ id: props.experiment.id, caseId: id, repetition: repeat });
  let caseSelect: HTMLSelectElement | undefined;
  function inspectCase(id: string, repeat: number) {
    select(id, repeat);
    caseSelect?.focus({ preventScroll: true });
    caseSelect?.scrollIntoView({ block: "nearest" });
  }
  const applied = () => props.experiment.appliedVersion;
  const canRollback = () => Boolean(applied() && applied() === props.activeLoopVersion);
  const canCancel = () => ["queued", "running", "evaluating"].includes(props.experiment.status);
  const plannedTrials = () => caseIds().length * plan().repetitions * plan().arms.length;
  const checkedTrials = () => plannedTrials() - result().unverified - result().drifted;
  const paired = () => {
    const effect = result().effects;
    return effect.kind === "paired" ? effect : undefined;
  };
  const crossed = () => {
    const effect = result().effects;
    return effect.kind === "crossed" ? effect : undefined;
  };
  const rates = () => [textColumn("Case"), ...plan().arms.map(({ id }) => numericColumn(id))];

  return <article class="experiment-view">
    <header class="experiment-section-header">
      <div>
        <Text role="screen">{plan().question}</Text>
        <Text as="p" role="meta" tone="secondary">
          {evalSet()?.name ?? plan().evalSetId} · {plan().arms.length} conditions · {plan().repetitions} repetitions per case
        </Text>
      </div>
      <Badge tone={props.experiment.status === "held" ? "waiting" : "neutral"}>
        {phaseLabels[props.experiment.status] ?? props.experiment.status}
      </Badge>
    </header>

    <Surface as="section" bordered class="experiment-decision">
      <div class="experiment-section-header">
        <div class="experiment-agent-heading">
          <Show keyed when={props.experiment.id}>
            {id => <AgentAvatar agent="review" size="row" cue={finding()?.evidenceDigest
              ? { eventId: `${id}/${finding()?.evidenceDigest}`, kind: "reviewed" } : undefined} />}
          </Show>
          <Text role="section">Review decision</Text>
        </div>
        <Show when={finding()}>{record => <Badge tone={decisionTones[record().decision]}>{decisionLabels[record().decision]}</Badge>}</Show>
      </div>
      <Show when={finding()} fallback={<Text tone="secondary">No review decision recorded.</Text>}>
        {record => <>
          <Text>{record().summary}</Text>
          <dl class="experiment-meta">
            <Show when={record().candidateArmId}>{arm => <div><dt>Candidate</dt><dd>{arm()}</dd></div>}</Show>
            <div><dt>Evidence digest</dt><dd><code>{record().evidenceDigest}</code></dd></div>
          </dl>
        </>}
      </Show>
      <Show when={props.experiment.status === "rolled_back"}>
        <Text>Rolled back to {props.experiment.previousVersion ? <code>{props.experiment.previousVersion}</code> : "the built-in Loop"}.</Text>
      </Show>
      <Show when={applied()}>{version => <dl class="experiment-meta">
        <div><dt>{canRollback() ? "Active Loop version" : "Previously activated version"}</dt><dd><code>{version()}</code></dd></div>
      </dl>}</Show>
      <Show when={finding()?.decision === "adopt" && !applied() && props.experiment.status !== "rolled_back"}>
        <Text as="p" role="meta" tone="secondary">Adoption recorded. Activation receipt unavailable.</Text>
      </Show>
      <Show when={canCancel() || canRollback()}>
        <div class="experiment-actions">
          <Show when={canCancel()}>
            <ExperimentAction action="cancel" experimentId={props.experiment.id} pending={props.pending} send={props.send} />
          </Show>
          <Show when={canRollback()}>
            <ExperimentAction action="rollback" experimentId={props.experiment.id} previousVersion={props.experiment.previousVersion}
              pending={props.pending} send={props.send} />
          </Show>
        </div>
      </Show>
    </Surface>

    <div class="experiment-overview">
      <Surface as="section" bordered aria-labelledby={resultsId}>
        <Text role="section" id={resultsId}>Paired results</Text>
        <Text as="p" role="meta" tone="secondary">
          {caseIds().length ? <>{checkedTrials()} of {plannedTrials()} planned trials have a verified outcome. Each case has equal weight.</>
            : "Trial assignments unavailable."}
        </Text>
        <Show when={result().firstDrift}>
          {drift => <>
            <Text as="p"><Badge tone="danger">Configuration drift</Badge> {result().drifted} {result().drifted === 1 ? "trial differs" : "trials differ"} from the frozen condition.</Text>
            <ActionButton variant="tertiary" onClick={() => inspectCase(drift().caseId, drift().repetition)}>Inspect drift</ActionButton>
          </>}
        </Show>
        <Show when={result().unverified}>
          <Text as="p"><Badge tone="waiting">Unverified trials</Badge> {result().unverified} still lack a complete, scored observation.</Text>
        </Show>
        <Show when={paired()}>
          {pair => <dl class="experiment-meta">
            <div><dt>Pass-rate difference ({pair().armIds[1]} minus {pair().armIds[0]})</dt><dd>{points(pair().difference)}</dd></div>
          </dl>}
        </Show>
        <Show when={crossed()}>
          {cross => <>
            <Text as="p" role="meta" tone="secondary">{cross().models[1]} minus {cross().models[0]}</Text>
            <dl class="experiment-meta">
              <div><dt>Model difference with network blocked</dt><dd>{points(cross().blocked)}</dd></div>
              <div><dt>Model difference with network allowlisted</dt><dd>{points(cross().allowed)}</dd></div>
              <div><dt>Interaction (allowlisted minus blocked)</dt><dd>{points(cross().difference)}</dd></div>
            </dl>
          </>}
        </Show>
      </Surface>
      <Surface as="section" bordered>
        <Text role="section">Trial costs</Text>
        <dl class="experiment-meta">
          <div><dt>Recorded trial cost</dt><dd>{result().costReports ? amount(result().recordedCost) : "Unavailable"}</dd></div>
          <div><dt>Planned spending cap</dt><dd>{amount(plan().capNanoUsd)}</dd></div>
        </dl>
        <Show when={caseIds().length}>
          <Text as="p" role="meta" tone="secondary">{result().costReports} of {plannedTrials()} trials reported cost.</Text>
        </Show>
        <Show when={result().costReports}>
          <DataTable label="Recorded cost and time by condition" scroll="page" density="high"
            columns={[textColumn("Condition"), numericColumn("Cost"), numericColumn("Median time")]}>
            <Index each={result().armUsage}>{usage => <tr>
              <th scope="row">{usage().id}</th>
              <td class="numeric">{usage().reports ? amount(usage().cost) : "Unavailable"}</td>
              <td class="numeric">{usage().medianMs === undefined ? "Unavailable" : duration(usage().medianMs!)}</td>
            </tr>}</Index>
          </DataTable>
        </Show>
      </Surface>
    </div>

    <Surface as="section" bordered class="experiment-cases" aria-labelledby={casesId}>
      <Text role="section" id={casesId}>Case outcomes</Text>
      <Show when={caseIds().length} fallback={<EmptyState compact title="No assigned cases available." />}>
        <DataTable label="Verified pass rates by case" columns={rates()} density="high">
          <For each={caseIds()}>{id => <tr data-selected={id === caseId() || undefined}>
            <th scope="row"><ActionButton size="medium" variant="tertiary" aria-label={`Inspect case ${id}`}
              onClick={() => inspectCase(id, 1)}>{id}</ActionButton></th>
            <For each={plan().arms}>{(_, index) => {
              const rate = () => result().cases.find(entry => entry.id === id)?.rates[index()];
              return <td class="numeric">{rate() === undefined ? "Unavailable" : percent.format(rate()!)}</td>;
            }}</For>
          </tr>}</For>
        </DataTable>
        <div class="experiment-controls">
          <FormField.Select label="Case" ref={caseSelect} value={caseId()}
            onChange={event => select(event.currentTarget.value, 1)}>
            <For each={caseIds()}>{id => <option value={id}>{id}</option>}</For>
          </FormField.Select>
          <FormField.Select label="Repetition" value={repetition()}
            onChange={event => select(caseId(), Number(event.currentTarget.value))}>
            <For each={repetitions(plan().repetitions)}>{repeat => <option value={repeat}>{repeat}</option>}</For>
          </FormField.Select>
        </div>
        <Show when={caseInput()}>{entry => <details class="experiment-disclosure">
          <summary>Case input</summary>
          <pre class="experiment-evidence" tabIndex={0}>{entry().input}</pre>
          <Show when={entry().sourceRun}>{source => <Text as="p" role="meta" tone="secondary">Source run {source()}</Text>}</Show>
          <Show when={entry().snapshot}>{snapshot => <details class="experiment-disclosure">
            <summary>Snapshot</summary>
            <pre class="experiment-evidence" tabIndex={0}>{snapshot()}</pre>
          </details>}</Show>
        </details>}</Show>
        <div class="experiment-trials">
          <Index each={plan().arms}>{(arm, index) => <TrialCard arm={arm()} trial={attempts()[index]} />}</Index>
        </div>
        <Show keyed when={plan().arms.length > 1 && props.experiment.id}>
          {id => <TrajectoryComparison arms={plan().arms} trials={attempts()} selectionKey={JSON.stringify([id, caseId(), repetition()])} />}
        </Show>
      </Show>
    </Surface>

    <Surface as="section" bordered aria-labelledby={planId}>
      <details class="experiment-plan">
        <summary><Text id={planId} role="section" as="span">Frozen plan</Text></summary>
        <dl class="experiment-meta">
          <div><dt>Revision</dt><dd>{props.experiment.revision}</dd></div>
          <div><dt>Plan digest</dt><dd><code>{props.experiment.planDigest}</code></dd></div>
          <Show when={evalSet()?.digest}>{digest => <div><dt>Evaluation set digest</dt><dd><code>{digest()}</code></dd></div>}</Show>
          <div><dt>Subject</dt><dd>{plan().subject}</dd></div>
          <div><dt>Criteria</dt><dd>{plan().criteria}</dd></div>
        </dl>
        <DataTable label="Frozen conditions" columns={[textColumn("Setting"), ...plan().arms.map(({ id }) => textColumn(id))]}
          scroll="page" density="high">
          <For each={armFields.filter(field => field !== "id" && (!optionalArmFields.has(field) || plan().arms.some(arm => arm[field])))}>{field => <tr>
            <th scope="row">{fieldLabels[field]}</th>
            <For each={plan().arms}>{arm => <td><ConditionValue arm={arm} field={field} /></td>}</For>
          </tr>}</For>
        </DataTable>
      </details>
    </Surface>
  </article>;
}
