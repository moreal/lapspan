import { For, Show } from "solid-js";
import type { Run, Session, Span, ToolEvent } from "./api";
import { CodeBlock } from "./code-block";

import { entityLink, runLink, sessionLink } from "./routes";
import { TraceReference } from "./trace-reference";

function spanTime(span: Span) {
  return `${span.durationMs.toLocaleString(undefined, { maximumFractionDigits: 2 })} ms`;
}

function SpanDetail(props: { span: Span }) {
  return <dl class="trace-fields">
    <dt>Trace ID</dt><dd><TraceReference id={props.span.traceId} /></dd>
    <dt>Span ID</dt><dd>{props.span.spanId}</dd>
    <Show when={props.span.parentSpanId}>{(parent) => <><dt>Parent span</dt><dd>{parent()}</dd></>}</Show>
    <dt>Started</dt><dd>{new Date(props.span.startedAtMs).toLocaleString()}</dd>
    <dt>Duration</dt><dd>{spanTime(props.span)}</dd>
  </dl>;
}

function ToolCall(props: { event: ToolEvent; expanded?: boolean; child?: { id: string; name: string; runId: string } }) {
  const payload = (data: unknown) => JSON.stringify(data, null, 2) ?? "Unavailable";
  return <details class="tool-card" open={props.expanded}>
    <summary>
      <span class="tool-name">{props.event.name}</span>
      <span class="muted">{props.event.ok ? "Succeeded" : "Failed"} · {spanTime(props.event.span)}</span>
    </summary>
    <div class="tool-detail">
      <Show when={props.child}>{(child) =>
        <a href={sessionLink(child().runId, child().id)}>Open {child().name} subagent session</a>
      }</Show>
      <CodeBlock source={payload(props.event.request)} label="Request" language="json" />
      <CodeBlock source={payload(props.event.response)} label="Response" language="json" />
      <details><summary>Tool span</summary><SpanDetail span={props.event.span} /></details>
    </div>
  </details>;
}

export function SessionDetail(props: { run?: Run; issueId?: string | null; toolId?: string | null; session: Session }) {
  const isPlan = () => props.run?.plan?.sessionId === props.session.sessionId;
  const isSynthesis = () => props.run?.finalTurn?.sessionId === props.session.sessionId;
  const workers = () => props.run?.results ?? [];
  const worker = () => workers().find(({ result }) => result.sessionId === props.session.sessionId);
  const implementationSession = () => props.run?.implementationSessions?.find((session) => session.sessionId === props.session.sessionId);
  const role = () => implementationSession()?.profile ?? (!props.run ? "Orchestrator · Refinement" : isPlan() ? "Orchestrator · Planning" : isSynthesis() ? "Orchestrator · Synthesis" :
    `Subagent · ${worker()?.result.report.profile ?? "Review"}`);
  const calls = () => new Map((props.session.toolEvents ?? []).map((event) => [event.id, event]));
  const child = (event: ToolEvent) => {
    const match = workers().find(({ result }) => result.span?.parentSpanId === event.span.spanId);
    return match && props.run ? { id: match.result.sessionId, name: match.result.report.profile, runId: props.run.id } : undefined;
  };
  return <>
    <header class="page-heading">
      <a class="back-link" href={sessionLink(props.run?.id ?? null)}>‹ Sessions</a>
      <h1 tabindex={-1}>Session detail</h1>
      <p>{role()}</p>
    </header>
    <div class="session-layout">
      <section class="card conversation-card" aria-labelledby="conversation-title">
        <div class="card-header"><h2 id="conversation-title">Conversation</h2></div>
        <div class="session-detail">
          <Show when={!implementationSession() && !props.session.toolEvents}><p class="muted">This earlier record contains a summary only. Tool payloads and spans were not recorded.</p></Show>
          <Show when={props.session.messages?.length} fallback={<p class="muted">No recorded messages.</p>}>
            <ol class="session-messages">
              <For each={props.session.messages}>{(message) => {
                const event = () => message.toolCallId ? calls().get(message.toolCallId) : undefined;
                return <Show when={message.role !== "tool" || !event()}>
                  <li>
                    <Show when={event()} fallback={<><strong class="phase">{message.role}</strong><p>{message.text}</p></>}>
                      {(entry) => <ToolCall event={entry()} child={child(entry())} expanded={entry().id === props.toolId} />}
                    </Show>
                  </li>
                </Show>;
              }}</For>
            </ol>
          </Show>
        </div>
      </section>
      <aside class="card session-meta" aria-label="Session information">
        <div class="card-header"><h2>Execution</h2></div>
        <div class="session-detail">
          <div class="entity-links">
            <Show when={props.run}>{(run) => <>
              <a href={runLink(run().id)}>Open run</a>
              <Show when={!isPlan() && run().plan}>{(plan) =>
                <a href={sessionLink(run().id, plan().sessionId)}>Parent orchestrator</a>
              }</Show>
            </>}</Show>
            <Show when={props.issueId}>{(issue) =>
              <a href={entityLink("issues", { issue: issue() })}>Open issue</a>
            }</Show>
            <a href={entityLink("toolCalls", { session: props.session.sessionId })}>Tool calls</a>
          </div>
          <Show when={props.session.span}>{(span) => <SpanDetail span={span()} />}</Show>
          <Show when={(isPlan() || isSynthesis()) && workers().length}>
            <h3>Subagents</h3>
            <ul class="subagent-list"><For each={workers()}>{(entry) =>
              <li><a href={sessionLink(props.run?.id ?? null, entry.result.sessionId)}>{entry.result.report.profile}</a>
                <span class="muted">{entry.workerId} · {entry.deviceId}</span></li>
            }</For></ul>
          </Show>
        </div>
      </aside>
    </div>
  </>;
}
