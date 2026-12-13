import { createUniqueId, For, Show } from "solid-js";
import { formatNanoUsd } from "../budget";
import { IconButton, Status } from "../ui";
import { duration, Timestamp } from "./trajectory-format";
import { stepKinds, stepTitle, type TrajectoryAttempt, type TrajectoryStep } from "./trajectory-model";

const tokenRows = [
  ["inputTokens", "Input tokens"], ["outputTokens", "Output tokens"],
  ["cacheReadTokens", "Cache read tokens"], ["cacheWriteTokens", "Cache write tokens"],
  ["contextTokens", "Context used"], ["contextWindow", "Context window"],
  ["beforeTokens", "Tokens before"], ["afterTokens", "Tokens after"],
] as const;
const evidenceRows = [
  ["reason", "Reason"], ["input", "Input"], ["output", "Output"], ["diff", "Diff preview"], ["nextAction", "Next action"],
] as const;
const number = new Intl.NumberFormat();
const stateLabels = { succeeded: "Succeeded", failed: "Failed", cancelled: "Cancelled" };

export function TrajectoryInspector(props: {
  id: string;
  step: TrajectoryStep;
  attempt: TrajectoryAttempt;
  sessionPath: (id: string) => string;
  onFollow: (event: MouseEvent, path: string) => void;
  onClose: () => void;
  setElement: (element: HTMLElement) => void;
}) {
  const titleId = createUniqueId();
  const eventTitleId = createUniqueId();
  const evidenceId = createUniqueId();
  const event = () => props.step.kind === "preparation" ? undefined : props.step;
  const usage = () => {
    const data = event();
    const call = data?.modelCall;
    const estimated = data?.kind === "compaction";
    return tokenRows.flatMap(([key, label]) => {
      const count = (call && key in call ? call[key as keyof typeof call] : undefined) ?? data?.[key];
      if (typeof count !== "number") return [];
      const approximate = estimated && (key === "afterTokens" ||
        key === "beforeTokens" && (data.name === "history_bound" || data.name === "checkpoint_bound"));
      return [{ label, value: (approximate ? "≈ " : "") + number.format(count) }];
    });
  };
  const request = () => {
    const data = event();
    return data?.kind === "generation" ? data : undefined;
  };
  const evidence = () => evidenceRows.flatMap(([key, label]) => {
    const value = event()?.[key];
    return value ? [{ key, label, value }] : [];
  });
  const relationships = () => {
    const data = event();
    const links = [
      ["Parent session", data?.parentSessionId],
      ["Delegated session", data?.childSessionId],
      ["Previous session", data?.retryOf ?? (data?.kind === "recovery" ? props.attempt.retryOf : undefined)],
    ] as const;
    return links.flatMap(([label, id]) => id ? [{ label, id }] : []);
  };

  return <section id={props.id} class="trajectory-inspector" ref={props.setElement}
    aria-labelledby={titleId} aria-describedby={eventTitleId} tabindex={-1}
    onKeyDown={(event) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      props.onClose();
    }}>
    <header class="trajectory-inspector-header">
      <h4 id={titleId}>Event inspector</h4>
      <IconButton variant="tertiary" label="Close event inspector" onClick={props.onClose}>
        <span aria-hidden="true">×</span>
      </IconButton>
    </header>
    <div class="trajectory-inspector-title">
      <div>
        <Show when={stepTitle(props.step) !== stepKinds[props.step.kind]}><span>{stepKinds[props.step.kind]}</span></Show>
        <strong id={eventTitleId}>{stepTitle(props.step)}</strong>
      </div>
      <Status phase={props.step.state === "succeeded" ? "completed" : props.step.state} label={stateLabels[props.step.state]} />
    </div>
    <dl class="trajectory-inspector-data">
      <div><dt>Started</dt><dd><Timestamp instant={props.step.startedAtMs} /></dd></div>
      <div><dt>Duration</dt><dd>{duration(props.step.finishedAtMs - props.step.startedAtMs)}</dd></div>
      <Show when={request()}>{(generation) => <>
        <Show when={generation().modelCall?.provider}>{(provider) => <div><dt>Provider</dt><dd>{provider()}</dd></div>}</Show>
        <Show when={generation().requestId}>{(id) => <div><dt>Request ID</dt><dd><code>{id()}</code></dd></div>}</Show>
        <div><dt>Estimated cost</dt><dd>
          <Show when={generation().modelCall?.costNanoUsd} fallback="Unavailable">{(cost) => formatNanoUsd(cost())}</Show>
        </dd></div>
      </>}</Show>
      <For each={usage()}>{({ label, value }) => <div><dt>{label}</dt><dd>{value}</dd></div>}</For>
      <For each={relationships()}>{({ label, id }) => <div>
        <dt>{label}</dt><dd><Show when={id !== props.attempt.sessionId} fallback={<code>{id}</code>}>
          <a href={props.sessionPath(id)} aria-label={`Open ${label.toLowerCase()} ${id}`}
            onClick={(event) => props.onFollow(event, props.sessionPath(id))}><code>{id}</code></a>
        </Show></dd>
      </div>}</For>
    </dl>
    <section class="trajectory-evidence" aria-labelledby={evidenceId}>
      <h5 id={evidenceId}>Evidence</h5>
      <Show when={evidence().length} fallback={<p>No evidence recorded for this event.</p>}>
        <dl>
          <For each={evidence()}>{({ key, label, value }) => <div>
            <dt>{label}</dt>
            <dd><Show when={key === "diff"} fallback={<p>{value}</p>}><pre><code>{value}</code></pre></Show></dd>
          </div>}</For>
        </dl>
      </Show>
    </section>
  </section>;
}
