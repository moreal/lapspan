import { createMemo, createSignal, createUniqueId, For, Show } from "solid-js";
import type { ImplementationDetail } from "../central-api";
import { implementationSessionLink } from "../central-routes";
import { TraceReference } from "../trace-reference";
import { Status } from "../ui/status";
import { buildTrajectory, positionSpan, type TrajectoryAttempt, type TrajectoryRange, type TrajectoryStep } from "./trajectory-model";
import "./trajectory.css";

const roles: Record<TrajectoryAttempt["role"], string> = {
  operator: "Project operator",
  implementation: "Implementation",
  correctness: "Correctness review",
  tests: "Test coverage review",
};

const states = {
  queued: { phase: "queued", label: "Queued", empty: "Waiting for the first execution session." },
  waiting: { phase: "waiting", label: "Waiting", empty: "The task is waiting. No execution sessions have been recorded yet." },
  running: { phase: "running", label: "Running", empty: "Waiting for the first execution session to be recorded." },
  succeeded: { phase: "completed", label: "Succeeded", empty: "No execution sessions were recorded." },
  failed: { phase: "failed", label: "Failed", empty: "The task failed without recorded session timing." },
  cancelled: { phase: "cancelled", label: "Cancelled", empty: "The task was cancelled without recorded session timing." },
} satisfies Record<ImplementationDetail["state"], { phase: string; label: string; empty: string }>;

const stepNames: Record<TrajectoryStep["name"], string> = {
  checkout: "Prepare checkout",
  apply_review_patch: "Apply patch for review",
  read: "Read",
  write: "Write",
  edit: "Edit",
  command: "Command",
  webfetch: "WebFetch",
};

const seconds = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const timestamps = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

function duration(ms: number) {
  if (ms < 1_000) return `${ms} ms`;
  if (ms < 60_000) return `${seconds.format(ms / 1_000)} s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ${Math.floor(ms / 1_000) % 60}s`;
  return `${Math.floor(ms / 3_600_000)}h ${Math.floor(ms / 60_000) % 60}m`;
}

function Timestamp(props: { instant: number }) {
  return <time datetime={new Date(props.instant).toISOString()}>{timestamps.format(props.instant)}</time>;
}

function spanStyle(range: TrajectoryRange, span: TrajectoryRange) {
  const { start, width } = positionSpan(range, span);
  return { "--trajectory-start": `${start * 100}%`, "--trajectory-width": `${width * 100}%` };
}

function Track(props: {
  range: TrajectoryRange;
  span: TrajectoryRange;
  state: TrajectoryAttempt["state"];
  kind?: TrajectoryStep["kind"];
  failures?: readonly TrajectoryStep[];
}) {
  return <span class="trajectory-track" aria-hidden="true">
    <span class="trajectory-bar" data-state={props.state} data-kind={props.kind} style={spanStyle(props.range, props.span)} />
    <For each={props.failures}>{(step) => <span class="trajectory-failure-mark" style={spanStyle(props.range, step)} />}</For>
  </span>;
}

function TrajectorySession(props: {
  attempt: TrajectoryAttempt;
  range: TrajectoryRange;
  sessionPath: (id: string) => string;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const panelId = createUniqueId();
  const [expanded, setExpanded] = createSignal(false);
  const failed = createMemo(() => props.attempt.steps.filter(({ state }) => state === "failed"));
  const sessionPath = () => props.sessionPath(props.attempt.sessionId);
  const offset = (span: TrajectoryRange) => duration(span.startedAtMs - props.range.startedAtMs);
  return <li class="trajectory-session">
    <button class="trajectory-row trajectory-disclosure" type="button" aria-expanded={expanded()} aria-controls={panelId}
      onClick={() => setExpanded((open) => !open)}>
      <span class="trajectory-description">
        <span class="trajectory-chevron" aria-hidden="true" />
        <span>
          <strong>{roles[props.attempt.role]}</strong>
          <span class="trajectory-session-state" data-state={props.attempt.state}>
            {states[props.attempt.state].label}
            <Show when={props.attempt.slotId}>{(slot) => <> · {slot()}</>}</Show>
            <Show when={failed().length}>
              <span class="trajectory-failed-count"> · {failed().length} failed {failed().length === 1 ? "step" : "steps"}</span>
            </Show>
          </span>
        </span>
      </span>
      <span class="trajectory-duration" title={`${props.attempt.finishedAtMs - props.attempt.startedAtMs} ms`}>
        {duration(props.attempt.finishedAtMs - props.attempt.startedAtMs)}
      </span>
      <span class="visually-hidden">Starts at {offset(props.attempt)} elapsed.</span>
      <Track range={props.range} span={props.attempt} state={props.attempt.state} failures={expanded() ? undefined : failed()} />
    </button>
    <div class="trajectory-details" id={panelId} hidden={!expanded()}>
      <Show when={expanded()}>
        <div class="trajectory-session-meta">
          <dl>
            <div><dt>Started</dt><dd><Timestamp instant={props.attempt.startedAtMs} /></dd></div>
            <Show when={props.attempt.state !== "running"}>
              <div><dt>Finished</dt><dd><Timestamp instant={props.attempt.finishedAtMs} /></dd></div>
            </Show>
            <Show when={props.attempt.retryOf}>{(previous) => <div>
              <dt>Retry of</dt><dd><a href={props.sessionPath(previous())}
                onClick={(event) => props.onFollow(event, props.sessionPath(previous()))}><code>{previous()}</code></a></dd>
            </div>}</Show>
          </dl>
          <a href={sessionPath()} onClick={(event) => props.onFollow(event, sessionPath())}
            aria-label={`Open ${roles[props.attempt.role].toLowerCase()} session ${props.attempt.sessionId}`}>Open session</a>
        </div>
        <Show when={props.attempt.steps.length} fallback={<p class="trajectory-no-steps">
          {props.attempt.state === "running" ? "Open the session to see live tool activity." : "No preparation or tool timing recorded."}
        </p>}>
          <ol class="trajectory-step-list" aria-label="Preparation and tool spans" role="list">
            <For each={props.attempt.steps}>{(step) => <li class="trajectory-row trajectory-step">
              <span class="trajectory-description">
                <span>{stepNames[step.name]}</span>
                <span class="trajectory-step-state" data-state={step.state}>
                  {step.kind === "preparation" ? "Preparation" : "Tool"} · {states[step.state].label}
                </span>
              </span>
              <span class="trajectory-duration" title={`${step.finishedAtMs - step.startedAtMs} ms`}>
                {duration(step.finishedAtMs - step.startedAtMs)}
              </span>
              <span class="visually-hidden">Starts at {offset(step)} elapsed.</span>
              <Track range={props.range} span={step} state={step.state} kind={step.kind} />
            </li>}</For>
          </ol>
        </Show>
      </Show>
    </div>
  </li>;
}

export function Trajectory(props: {
  detail: ImplementationDetail;
  now: number;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const titleId = createUniqueId();
  const trajectory = createMemo(() => buildTrajectory(props.detail, props.now));
  const sessionPath = (id: string) => implementationSessionLink(props.detail.project, props.detail.issueId, props.detail.id, id);
  const elapsed = () => {
    const range = trajectory()?.range;
    return range ? range.finishedAtMs - range.startedAtMs : 0;
  };

  return <section class="agent-trajectory" aria-labelledby={titleId}>
    <header class="trajectory-header">
      <h3 id={titleId}>Execution trajectory</h3>
      <Status phase={states[props.detail.state].phase} label={states[props.detail.state].label} />
    </header>
    <Show when={trajectory()} fallback={<p class="trajectory-empty" role="status">{states[props.detail.state].empty}</p>}>
      {(current) => <>
        <div class="trajectory-row trajectory-axis" aria-hidden="true">
          <span class="trajectory-description">Session</span>
          <span class="trajectory-duration">Duration</span>
          <div class="trajectory-track trajectory-ticks">
            <span>0 ms</span>
            <Show when={elapsed() >= 2}><span>{duration(Math.floor(elapsed() / 2))}</span></Show>
            <Show when={elapsed() > 0}><span>{duration(elapsed())}</span></Show>
          </div>
        </div>
        <ol class="trajectory-session-list" aria-label="Execution sessions in start order" role="list">
          <For each={[...current().attempts.keys()]}>{(id) =>
            <Show when={current().attempts.get(id)}>{(attempt) =>
              <TrajectorySession attempt={attempt()} range={current().range} sessionPath={sessionPath} onFollow={props.onFollow} />
            }</Show>
          }</For>
        </ol>
      </>}
    </Show>
    <Show when={trajectory()?.range || props.detail.traceId}>
      <dl class="trajectory-footer">
        <Show when={trajectory()?.range}>{(range) => <div>
          <dt>Elapsed from</dt><dd><Timestamp instant={range().startedAtMs} /></dd>
        </div>}</Show>
        <Show when={props.detail.traceId}>{(trace) => <div><dt>Trace ID</dt><dd><TraceReference id={trace()} /></dd></div>}</Show>
      </dl>
    </Show>
  </section>;
}
