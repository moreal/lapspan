import { createResource, onCleanup, Show } from "solid-js";
import type { CentralClient, ProjectExecutorPresence } from "./central-api";

const messages: Record<ProjectExecutorPresence["state"], { label: string; detail: string }> = {
  unconfigured: { label: "Not configured", detail: "Connect a project executor before submitting implementation work." },
  awaiting_connection: { label: "Waiting for first poll", detail: "Submitted work waits until the executor connects." },
  online: { label: "Connected", detail: "Central has received a recent poll." },
  stale: { label: "No recent poll", detail: "Submitted work can queue until the executor reconnects." },
};

type PresenceResult = { project: string; presence?: ProjectExecutorPresence; unavailable: boolean };

export function createExecutorPresence(client: CentralClient, project: () => string, active = () => true) {
  const [result, { refetch }] = createResource<PresenceResult, string>(() => active() && project(), async (id, { value }) => {
    try {
      return { project: id, presence: await client.executorPresence(id), unavailable: false };
    } catch {
      return { project: id, presence: value?.project === id ? value.presence : undefined, unavailable: true };
    }
  });
  const timer = window.setInterval(() => {
    if (active() && !document.hidden && !result.loading) void refetch();
  }, 5_000);
  onCleanup(() => window.clearInterval(timer));
  return { presence: () => result()?.presence, unavailable: () => result()?.unavailable ?? false, refresh: refetch };
}

export function ExecutorStatus(props: {
  presence?: ProjectExecutorPresence;
  unavailable: boolean;
  showLastPoll?: boolean;
}) {
  const message = () => props.presence ? messages[props.presence.state] : undefined;
  return <div class="executor-status">
    <Show when={message()} fallback={<p class="muted">{props.unavailable ? "Executor status unavailable." : "Checking executor status…"}</p>}>{(current) => <>
      <div class="executor-status-line">
        <strong data-executor-state={props.presence?.state}>{current().label}</strong>
        <p class="muted">{props.unavailable ? "Showing the last status received from Central." : current().detail}</p>
      </div>
      <Show when={props.showLastPoll && props.presence?.lastPollAtMs}>{(lastPoll) =>
        <p class="muted">Last poll <time dateTime={new Date(lastPoll()).toISOString()}>{new Date(lastPoll()).toLocaleString()}</time></p>
      }</Show>
    </>}</Show>
  </div>;
}
