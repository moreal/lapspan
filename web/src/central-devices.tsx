import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { errorMessage } from "./api";
import type { CentralClient, Device } from "./central-api";
import { DataTable, StatusLabel } from "./data-table";
import { DeviceRegistration } from "./device-registration";
import { createExecutorPresence, ExecutorStatus } from "./project-executor-status";

export function DeviceInventory(props: { project: string; client: CentralClient }) {
  const executor = createExecutorPresence(props.client, () => props.project);
  const [snapshot, setSnapshot] = createStore<{ devices: Device[] }>({ devices: [] });
  const [loaded, setLoaded] = createSignal(false);
  const [error, setError] = createSignal("");
  let controller: AbortController | undefined;
  let timer: number | undefined;

  async function refresh() {
    window.clearTimeout(timer);
    controller?.abort();
    const request = new AbortController();
    controller = request;
    try {
      const devices = await props.client.devices(props.project, request.signal);
      if (request.signal.aborted) return;
      setSnapshot("devices", reconcile(devices));
      setLoaded(true);
      setError("");
    } catch (cause) {
      if (!request.signal.aborted) setError(errorMessage(cause, "Could not load devices and workers."));
    } finally {
      if (!request.signal.aborted) timer = window.setTimeout(refresh, 5_000);
    }
  }

  onMount(() => { void refresh(); });
  onCleanup(() => {
    controller?.abort();
    window.clearTimeout(timer);
  });

  const empty = (message: string) => loaded() ? message : error() ? "Unavailable" : "Loading…";
  return <>
    <header class="page-heading"><h1 tabindex={-1}>Devices and workers</h1><p>{props.project}</p></header>
    <section class="card issue-detail" aria-labelledby="executor-heading">
      <h2 id="executor-heading">Project executor</h2>
      <ExecutorStatus presence={executor.presence()} unavailable={executor.unavailable()} showLastPoll />
      <Show when={executor.presence()?.state === "unconfigured"}>
        <p class="muted">Configure the project executor credential in Central, then start the project service and executor on the host with the checkout.</p>
      </Show>
    </section>
    <Show when={error()}>{(message) => <p class="error" role="alert">{message()}
      {loaded() && " Showing the last successful update."}
    </p>}</Show>
    <section class="card issue-detail inventory" aria-labelledby="device-heading">
      <h2 id="device-heading">Devices</h2>
      <DeviceRegistration project={props.project} onRegistered={() => { void refresh(); }} />
      <DataTable label="Device capacity" columns={["Device", "State", "Used slots", "Available slots", "Capacity"]}
        numeric={["Used slots", "Available slots", "Capacity"]}>
        <For each={snapshot.devices} fallback={<tr><td colspan={5}>{empty("No devices for this project.")}</td></tr>}>{(device) =>
          <tr><th class="mono wrap-path" scope="row">{device.id}</th><td><StatusLabel phase={device.status} /></td>
            <td class="numeric">{device.activeSlots}</td><td class="numeric">{device.availableSlots}</td>
            <td class="numeric">{device.capacity}</td></tr>
        }</For>
      </DataTable>
    </section>
    <section class="card issue-detail inventory" aria-labelledby="workers-heading">
      <h2 id="workers-heading">Workers</h2>
      <DataTable label="Worker availability" columns={["Worker", "Device", "Device state", "Worker contact", "Project lease", "Last seen", "Advertised profiles"]}>
        <Show when={snapshot.devices.some((device) => device.workers.length)}
          fallback={<tr><td colspan={7}>{empty("No workers have reported.")}</td></tr>}>
          <For each={snapshot.devices}>{(device) => <For each={device.workers}>{(worker) =>
            <tr><th class="mono wrap-path" scope="row">{worker.id}</th><td class="mono">{device.id}</td>
              <td><StatusLabel phase={device.status} /></td><td><StatusLabel phase={worker.status} /></td>
              <td>{worker.active ? "Running for this project" : "No project lease"}</td>
              <td><time datetime={new Date(worker.lastSeenAtMs).toISOString()}>{new Date(worker.lastSeenAtMs).toLocaleString()}</time></td>
              <td><For each={Object.entries(worker.profileCapabilities)} fallback="None">{([profile, capabilities]) =>
                <div><strong>{profile}</strong>{capabilities.length > 0 && ` (${capabilities.join(", ")})`}</div>
              }</For></td>
            </tr>
          }</For>}</For>
        </Show>
      </DataTable>
    </section>
  </>;
}
