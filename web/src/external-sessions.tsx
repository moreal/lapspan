import { createSignal, For, Show } from "solid-js";
import type { ImplementationDetail } from "./central-api";
import { implementationLink } from "./central-routes";
import {
  externalAgentName, externalSessionCost, externalSessionStatus, followUpLabels, instructionRefusal,
  type ExternalSession, type ProjectExternalSession,
} from "./external-agent";
import { Collection } from "./patterns/collection";
import { ActionButton, ActionLink, Status, Surface } from "./ui";
import { FormField } from "./ui/form-field";
import { DataTable, numericColumn, textColumn } from "./ui/table";

const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const dateTime = (ms: number) => new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
const startLabels: Record<ExternalSession["start"], string> = {
  first: "", recovery: " · Restarted after a lost session", repair: " · Repairs the previous candidate",
};

function CleanupNotice(props: { session: ExternalSession }) {
  return <p class="error" role="alert">
    {props.session.backend} has not confirmed that this session is removed. It may still add cost.
    <Show when={props.session.retryAtMs}>{(at) => <> Next attempt at {time(at())}.</>}</Show>
  </p>;
}

export function ExternalSessionPanel(props: {
  sessions: ExternalSession[];
  followUps: NonNullable<ImplementationDetail["externalFollowUps"]>;
  activity?: { href: string; onClick: (event: MouseEvent) => void };
  accepting: boolean;
  busy: boolean;
  onInstruct: (message: string) => Promise<boolean>;
}) {
  const current = () => props.sessions.at(-1)!;
  const earlier = () => props.sessions.slice(0, -1).reverse();
  const refusal = () => instructionRefusal(current(), props.followUps);
  const unsupported = () => {
    const reason = refusal();
    return reason?.kind === "unsupported" ? reason.reason : undefined;
  };
  const [message, setMessage] = createSignal("");
  return <Surface as="section" variant="subtle" bordered class="external-session" aria-labelledby="external-session-title">
    <div class="status-row">
      <h3 id="external-session-title">Cloud session</h3>
      <Status {...externalSessionStatus(current())} />
      <Show when={props.activity}>{(activity) => <ActionLink variant="tertiary" {...activity()}>View session activity</ActionLink>}</Show>
    </div>
    <p class="muted">{externalAgentName(current())} · Attempt {current().attempt}{startLabels[current().start]}</p>
    <Show when={current().cleanupIncomplete}><CleanupNotice session={current()} /></Show>
    <dl class="budget-grid">
      <div><dt>Started</dt><dd>{current().startedAtMs === null ? "Not yet" : time(current().startedAtMs!)}</dd></div>
      <div><dt>Time limit</dt><dd>{current().deadlineAtMs === null ? `${Math.round(current().runMs / 60_000)} min` : time(current().deadlineAtMs!)}</dd></div>
      <div><dt>Cost</dt><dd>{externalSessionCost(current())}</dd></div>
      <div><dt>Base commit</dt><dd><code title={current().baseRevision}>{current().baseRevision.slice(0, 8)}</code></dd></div>
    </dl>
    <Show when={props.followUps.length}>
      <div>
        <h4>Instructions</h4>
        <ul class="external-session-instructions">
          <For each={props.followUps}>{(sent) => <li><span>{sent.message}</span><span class="muted">{followUpLabels[sent.state]}</span></li>}</For>
        </ul>
      </div>
    </Show>
    <Show when={props.accepting && refusal()?.kind !== "not_running"}>
      <Show when={!unsupported()} fallback={<p class="muted">{unsupported()}</p>}>
        <form class="external-session-message" onSubmit={(event) => {
          event.preventDefault();
          const text = message().trim();
          if (!text || refusal() || props.busy) return;
          void props.onInstruct(text).then((sent) => { if (sent) setMessage(""); });
        }}>
          <FormField.TextArea label="Instruction for the running agent" rows={2} maxlength={4096} value={message()} disabled={props.busy}
            onInput={(event) => setMessage(event.currentTarget.value)} />
          <ActionButton type="submit" disabled={props.busy || !message().trim() || refusal() !== undefined}>Send instruction</ActionButton>
        </form>
      </Show>
    </Show>
    <details>
      <summary>Code and network access</summary>
      <dl class="metadata">
        <dt>Code sent</dt><dd>Tracked files at {current().baseRevision.slice(0, 8)}, without Git history</dd>
        <dt>Model</dt><dd>{current().model}</dd>
        <dt>Allowed hosts</dt><dd>{current().networkHosts.join(", ")}</dd>
        <Show when={current().sandboxId}>{(id) => <><dt>Sandbox</dt><dd>{id()}</dd></>}</Show>
        <Show when={current().lastError}>{(code) => <><dt>Last error</dt><dd>{code()}</dd></>}</Show>
      </dl>
    </details>
    <Show when={current().artifacts.length}>
      <details>
        <summary>Files returned by the agent ({current().artifacts.length})</summary>
        <p class="muted">Accepted files stay on the project executor host.</p>
        <ul>
          <For each={current().artifacts}>{(artifact) => <li class="wrap-path">
            {artifact.name || `File ${artifact.index + 1}`} · {artifact.rejected ?? `${(artifact.bytes ?? 0).toLocaleString()} bytes`}
          </li>}</For>
        </ul>
      </details>
    </Show>
    <Show when={earlier().length}>
      <details>
        <summary>Earlier cloud sessions ({earlier().length})</summary>
        <ul class="external-session-instructions">
          <For each={earlier()}>{(session) => <li>
            <span>Attempt {session.attempt} · {externalSessionCost(session)}</span><Status {...externalSessionStatus(session)} />
          </li>}</For>
        </ul>
      </details>
    </Show>
  </Surface>;
}

export function ExternalSessionInventory(props: {
  project: string;
  sessions?: ProjectExternalSession[];
  error?: string;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const state = () => props.error ? { kind: "error" as const, label: props.error, stale: props.sessions !== undefined }
    : !props.sessions ? { kind: "loading" as const }
    : props.sessions.length ? undefined : { kind: "empty" as const, label: "No cloud sessions yet." };
  return <div class="screen-runtime-inventory external-session-inventory">
    <Collection id="external-sessions-heading" title="Cloud sessions" heading="h2" count={props.sessions?.length}
      description="Implementation agents that the project executor started on an external service." state={state()}>
      <DataTable label="Cloud session status and cost" columns={[
        textColumn("Task"), textColumn("Agent"), textColumn("Status"), textColumn("Created"), numericColumn("Cost"),
      ]} density="high" scroll="page">
        <For each={props.sessions}>{(session) => {
          const label = session.issueKey ? `${session.issueKey} · ${session.title}` : session.title;
          return <tr>
            <th class="wrap-path" scope="row">
              <Show when={session.issueId} fallback={label}>{(issue) => {
                const href = implementationLink(props.project, issue(), session.taskId);
                return <a href={href} onClick={(event) => props.onFollow(event, href)}>{label}</a>;
              }}</Show>
            </th>
            <td>{externalAgentName(session)}</td>
            <td><Status {...externalSessionStatus(session)} /></td>
            <td>{dateTime(session.createdAtMs)}</td>
            <td class="numeric">{externalSessionCost(session)}</td>
          </tr>;
        }}</For>
      </DataTable>
    </Collection>
  </div>;
}
