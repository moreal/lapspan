import { createEffect, createMemo, createSignal, createUniqueId, For, on, onCleanup, Show, type JSX } from "solid-js";
import type { ImplementationDetail } from "../central-api";
import { implementationSessionLink } from "../central-routes";
import { TraceReference } from "../trace-reference";
import type { ModelCall } from "../trajectory-events";
import { AgentAvatar, type AgentKind } from "../ui/agent-avatar";
import { Status } from "../ui/status";
import { duration, Timestamp } from "./trajectory-format";
import { TrajectoryInspector } from "./trajectory-inspector";
import { buildTrajectory, positionSpan, stepKinds, stepTitle, type TrajectoryAttempt, type TrajectoryRange, type TrajectoryStep } from "./trajectory-model";

const roles: Record<TrajectoryAttempt["role"], { label: string; avatar?: AgentKind }> = {
  operator: { label: "Project operator" },
  implementation: { label: "Implementation", avatar: "build" },
  correctness: { label: "Correctness review", avatar: "review" },
  tests: { label: "Test coverage review", avatar: "test" },
};

const states = {
  queued: { phase: "queued", label: "Queued", empty: "Waiting for the first execution session." },
  waiting: { phase: "waiting", label: "Waiting", empty: "The task is waiting. No execution sessions have been recorded yet." },
  running: { phase: "running", label: "Running", empty: "Waiting for the first execution session to be recorded." },
  succeeded: { phase: "completed", label: "Succeeded", empty: "No execution sessions were recorded." },
  failed: { phase: "failed", label: "Failed", empty: "The task failed without recorded session timing." },
  cancelled: { phase: "cancelled", label: "Cancelled", empty: "The task was cancelled without recorded session timing." },
} satisfies Record<ImplementationDetail["state"], { phase: string; label: string; empty: string }>;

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
  selectedKey?: string;
  inspectorId: string;
  inlineInspector?: () => JSX.Element;
  onSelect: (key: string, trigger: HTMLButtonElement) => void;
  onCollapse: () => void;
}) {
  const panelId = createUniqueId();
  const [expanded, setExpanded] = createSignal(false);
  const role = () => roles[props.attempt.role];
  const steps = createMemo(() => new Map(props.attempt.steps.map((step) => [step.key, step])));
  const failed = createMemo(() => props.attempt.steps.filter(({ state }) => state === "failed"));
  const sessionPath = () => props.sessionPath(props.attempt.sessionId);
  const offset = (span: TrajectoryRange) => duration(span.startedAtMs - props.range.startedAtMs);
  return <li class="trajectory-session">
    <button class="trajectory-row trajectory-disclosure" type="button" aria-expanded={expanded()} aria-controls={panelId}
      onClick={() => {
        if (expanded()) props.onCollapse();
        setExpanded(!expanded());
      }}>
      <span class="trajectory-description">
        <span class="trajectory-chevron" aria-hidden="true" />
        <span class="trajectory-session-role">
          <Show when={role().avatar}>{(agent) => <AgentAvatar agent={agent()} size="inline" />}</Show>
          <span>
            <strong>{role().label}</strong>
            <span class="trajectory-session-state" data-state={props.attempt.state}>
              {states[props.attempt.state].label}
              <Show when={props.attempt.slotId}>{(slot) => <> · {slot()}</>}</Show>
              <Show when={failed().length}>
                <span class="trajectory-failed-count"> · {failed().length} failed {failed().length === 1 ? "step" : "steps"}</span>
              </Show>
            </span>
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
            <Show when={props.attempt.retryOf && props.attempt.retryOf !== props.attempt.sessionId && props.attempt.retryOf}>{(previous) => <div>
              <dt>Retry of</dt><dd><a href={props.sessionPath(previous())}
                aria-label={`Open previous session ${previous()}`}
                onClick={(event) => props.onFollow(event, props.sessionPath(previous()))}><code>{previous()}</code></a></dd>
            </div>}</Show>
          </dl>
          <a href={sessionPath()} onClick={(event) => props.onFollow(event, sessionPath())}
            aria-label={`Open session ${props.attempt.sessionId} (${role().label})`}>Open session</a>
        </div>
        <Show when={props.attempt.truncated}>
          <p class="trajectory-no-steps">Additional events were omitted from this session.</p>
        </Show>
        <Show when={props.attempt.steps.length} fallback={<p class="trajectory-no-steps">
          {props.attempt.state === "running" ? "Open the session to see live tool activity." : "No preparation or tool timing recorded."}
        </p>}>
          <ol class="trajectory-step-list" aria-label={props.attempt.hasEvents ? "Execution events" : "Preparation and tool spans"} role="list">
            <For each={[...steps().keys()]}>{(key) => <Show when={steps().get(key)}>{(step) => <li class="trajectory-step">
              <button type="button" class="trajectory-row trajectory-event" data-event-kind={step().kind}
                aria-pressed={props.selectedKey === key} aria-controls={props.selectedKey === key ? props.inspectorId : undefined}
                onClick={(event) => props.onSelect(key, event.currentTarget)}>
                <span class="trajectory-description">
                  <strong>{stepTitle(step())}</strong>
                  <span class="trajectory-step-state" data-state={step().state}>
                    <Show when={stepTitle(step()) !== stepKinds[step().kind]}>{stepKinds[step().kind]} · </Show>
                    {states[step().state].label}
                  </span>
                </span>
                <span class="trajectory-duration" title={`${step().finishedAtMs - step().startedAtMs} ms`}>
                  {duration(step().finishedAtMs - step().startedAtMs)}
                </span>
                <span class="visually-hidden">Starts at {offset(step())} elapsed.</span>
                <Track range={props.range} span={step()} state={step().state} kind={step().kind} />
              </button>
              <Show when={props.selectedKey === key && props.inlineInspector}>{render => render()()}</Show>
            </li>}</Show>}</For>
          </ol>
        </Show>
      </Show>
    </div>
  </li>;
}

export function Trajectory(props: {
  detail: ImplementationDetail;
  now: number;
  modelCalls?: readonly ModelCall[];
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const titleId = createUniqueId();
  const inspectorId = createUniqueId();
  const run = () => JSON.stringify([props.detail.project, props.detail.issueId, props.detail.id]);
  const [selection, setSelection] = createSignal<{ run: string; sessionId: string; key: string; trigger: HTMLButtonElement }>();
  const trajectory = createMemo(() => buildTrajectory(props.detail, props.now, props.modelCalls));
  const selected = createMemo(() => {
    const current = selection();
    if (!current || current.run !== run()) return;
    const attempt = trajectory()?.attempts.get(current.sessionId);
    const step = attempt?.steps.find(({ key }) => key === current.key);
    if (attempt && step) return { attempt, step, trigger: current.trigger };
  });
  createEffect(on(run, () => setSelection(undefined), { defer: true }));
  const [split, setSplit] = createSignal(false);
  let inspector: HTMLElement | undefined;
  function observeLayout(body: HTMLDivElement) {
    let width: number | undefined;
    const observer = new ResizeObserver(([entry]) => {
      const next = getComputedStyle(body).display === "grid";
      if (next === split() && width === entry.contentRect.width) return;
      width = entry.contentRect.width;
      const inspecting = inspector?.contains(body.ownerDocument.activeElement);
      setSplit(next);
      if (inspecting) revealSelection();
    });
    observer.observe(body);
    onCleanup(() => observer.disconnect());
  }
  function revealSelection() {
    const trigger = selected()?.trigger;
    if (!trigger || !inspector) return;
    if (!inspector.contains(inspector.ownerDocument.activeElement)) inspector.focus({ preventScroll: true });
    const target = split() ? trigger : trigger.closest(".trajectory-step") ?? trigger;
    const bounds = target.getBoundingClientRect();
    const viewport = target.ownerDocument.documentElement.clientHeight;
    if (bounds.top < 0 || bounds.bottom > viewport) {
      target.scrollIntoView({ block: bounds.height > viewport ? "start" : "nearest" });
    }
  }
  function select(sessionId: string, key: string, trigger: HTMLButtonElement) {
    if (selected()?.trigger === trigger) {
      setSelection(undefined);
      return;
    }
    setSelection({ run: run(), sessionId, key, trigger });
    queueMicrotask(() => {
      if (selected()?.trigger === trigger) revealSelection();
    });
  }
  function close() {
    const trigger = selected()?.trigger;
    setSelection(undefined);
    trigger?.focus();
  }
  const sessionPath = (id: string) => implementationSessionLink(props.detail.project, props.detail.issueId, props.detail.id, id);
  const renderInspector = () => <Show when={selected()}>{event =>
    <TrajectoryInspector id={inspectorId} step={event().step} attempt={event().attempt} sessionPath={sessionPath}
      onFollow={props.onFollow} onClose={close} setElement={element => { inspector = element; }} />
  }</Show>;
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
      {(current) => <div ref={observeLayout} class="trajectory-body" data-inspecting={Boolean(selected())}>
        <div class="trajectory-timeline">
          <div class="trajectory-row trajectory-axis" aria-hidden="true">
            <span class="trajectory-description">Session</span>
            <span class="trajectory-duration">Duration</span>
            <div class="trajectory-track trajectory-ticks">
              <span>0 ms</span>
              <Show when={elapsed() >= 2}><span>{duration(Math.floor(elapsed() / 2))}</span></Show>
              <Show when={elapsed() > 0}><span>{duration(elapsed())}</span></Show>
            </div>
          </div>
          <For each={[run()]}>{() =>
            <ol class="trajectory-session-list" aria-label="Execution sessions in start order" role="list">
              <For each={[...current().attempts.keys()]}>{(id) =>
                <Show when={current().attempts.get(id)}>{(attempt) =>
                  <TrajectorySession attempt={attempt()} range={current().range} sessionPath={sessionPath} onFollow={props.onFollow}
                    inlineInspector={split() ? undefined : renderInspector}
                    selectedKey={selected()?.attempt.sessionId === id ? selected()?.step.key : undefined} inspectorId={inspectorId}
                    onSelect={(key, trigger) => select(id, key, trigger)} onCollapse={() => {
                      if (selected()?.attempt.sessionId === id) setSelection(undefined);
                    }} />
                }</Show>
              }</For>
            </ol>
          }</For>
        </div>
        <Show when={split()}>{renderInspector()}</Show>
      </div>}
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
