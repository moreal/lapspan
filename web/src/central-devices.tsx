import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { errorMessage } from "./api";
import type { CentralClient, Device, Project } from "./central-api";
import { deviceSetupLink, devicesLink, executorSetupLink, runtimeLink } from "./central-routes";
import { DataTable, StatusLabel } from "./data-table";
import { DeviceRegistration } from "./device-registration";
import { DeviceRevocation } from "./device-revocation";
import { createExecutorPresence, ExecutorStatus } from "./project-executor-status";

type Follow = (event: MouseEvent, path: string) => void;

export function RuntimeProjects(props: {
  projects?: Project[];
  error?: string;
  paged: boolean;
  onFirst: () => void;
  onNext: () => void;
  onFollow: Follow;
}) {
  return <>
    <header class="page-heading"><h1 tabindex={-1}>Devices and workers</h1><p>Select a project to connect a Device or a project executor.</p></header>
    <section class="card issue-detail" aria-labelledby="runtime-projects">
      <h2 id="runtime-projects">Projects</h2>
      <Show when={props.error}><p role="alert" class="error">{props.error}</p></Show>
      <ul class="runtime-projects">
        <For each={props.projects} fallback={<li>{props.projects ? "No projects yet." : props.error ? "Projects unavailable." : "Loading projects…"}</li>}>
          {(project) => <li><a href={devicesLink(project.id)} onClick={(event) => props.onFollow(event, devicesLink(project.id))}>{project.name}</a></li>}
        </For>
      </ul>
      <div class="runtime-actions">
        <Show when={props.paged}><button class="review-action" type="button" onClick={props.onFirst}>First page</button></Show>
        <Show when={props.projects?.length === 100}>
          <button class="review-action" type="button" onClick={props.onNext}>Next projects</button>
        </Show>
      </div>
    </section>
  </>;
}

export function DeviceInventory(props: {
  project: string;
  client: CentralClient;
  canManageDeviceGrants: boolean;
  setup?: "register" | "executor";
  onFollow: Follow;
}) {
  const executor = createExecutorPresence(props.client, () => props.project);
  const [snapshot, setSnapshot] = createStore<{ devices: Device[] }>({ devices: [] });
  const [loaded, setLoaded] = createSignal(false);
  const [error, setError] = createSignal("");
  const [revoked, setRevoked] = createSignal("");
  let devicesHeading!: HTMLHeadingElement;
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
  const inventory = () => devicesLink(props.project);
  const register = () => deviceSetupLink(props.project);
  const setupExecutor = () => executorSetupLink(props.project);
  return <>
    <header class="page-heading runtime-heading">
      <a href={runtimeLink} onClick={(event) => props.onFollow(event, runtimeLink)}>All projects</a>
      <h1 tabindex={-1}>{props.setup === "register" ? "Register Device" : props.setup === "executor" ? "Connect project executor" : "Devices and workers"}</h1>
      <p>{props.project}</p>
      <Show when={props.setup} fallback={
        <div class="runtime-actions">
          <a class="review-action" href={register()} onClick={(event) => props.onFollow(event, register())}>Register Device</a>
          <a href={setupExecutor()} onClick={(event) => props.onFollow(event, setupExecutor())}>Connect project executor</a>
        </div>
      }>
        <a href={inventory()} onClick={(event) => props.onFollow(event, inventory())}>Back to Devices and workers</a>
      </Show>
    </header>
    <Show when={props.setup === "register"}>
      <section class="card issue-detail" aria-label="Device registration">
        <DeviceRegistration project={props.project}
          grantManager={props.canManageDeviceGrants ? props.client : undefined}
          device={(id) => snapshot.devices.find((device) => device.id === id)}
          inventoryUnavailable={Boolean(error())}
          onRegistered={() => { void refresh(); }} />
      </section>
    </Show>
    <section class="card issue-detail" aria-labelledby="executor-heading">
      <h2 id="executor-heading">Project executor</h2>
      <ExecutorStatus presence={executor.presence()} unavailable={executor.unavailable()} showLastPoll />
      <Show when={props.setup === "executor"}>
        <ol class="runtime-steps">
          <li>Choose the NixOS host with a writable checkout for <code>{props.project}</code>. Import the project service and project executor modules, or use the homelab role at <code>nix/examples/homelab/pika-pi-project-executor.nix</code>.</li>
          <li>Generate a unique executor token with <code>openssl rand -hex 32</code>. Add the project ID, executor ID, and token to Central’s <code>services.pika-pi.central.implementationExecutorsFile</code>. Save the same token as <code>executor_token</code> in the checkout host’s SOPS file.</li>
          <li>Set the role’s <code>centralUrl</code> to <code>{window.location.origin}</code>, <code>project</code> to <code>{props.project}</code>, and <code>executorId</code> to the same ID used in Central. Set the checkout, service user, model configuration, and <code>model_token</code> on the checkout host.</li>
          <li>Deploy Central and the checkout host. Check <code>systemctl status pika-pi-project-service pika-pi-project-executor</code> on the checkout host. The connection status above updates when Central receives a poll.</li>
        </ol>
      </Show>
    </section>
    <Show when={error()}>{(message) => <p class="error" role="alert">{message()}
      {loaded() && " Showing the last successful update."}
    </p>}</Show>
    <section class="card issue-detail inventory" aria-labelledby="device-heading">
      <h2 id="device-heading" tabindex={-1} ref={devicesHeading}>Devices</h2>
      <p class="muted">Review workers run on enrolled Devices and advertise their installed profiles.</p>
      <Show when={revoked()}>{(id) => <p role="status">Revoked <code>{id()}</code>.</p>}</Show>
      <DataTable label="Device capacity" columns={["Device", "State", "Used slots", "Available slots", "Capacity", "Actions"]}
        numeric={["Used slots", "Available slots", "Capacity"]}>
        <For each={snapshot.devices} fallback={<tr><td colspan={6}>{empty("No Devices registered for this project.")}</td></tr>}>{(device) =>
          <tr><th class="mono wrap-path" scope="row">{device.id}</th><td><StatusLabel phase={device.status} /></td>
            <td class="numeric">{device.activeSlots}</td><td class="numeric">{device.availableSlots}</td>
            <td class="numeric">{device.capacity}</td>
            <td><DeviceRevocation device={device}
              grantManager={props.canManageDeviceGrants ? props.client : undefined}
              onGrantChanged={() => { void refresh(); }}
              onRevoked={(id) => {
                setRevoked(id);
                devicesHeading.focus();
                void refresh();
              }} /></td>
          </tr>
        }</For>
      </DataTable>
    </section>
    <section class="card issue-detail inventory" aria-labelledby="workers-heading">
      <h2 id="workers-heading">Workers</h2>
      <DataTable label="Worker availability" columns={["Worker", "Device", "Device state", "Worker contact", "Project lease", "Last seen", "Advertised profiles"]}>
        <Show when={snapshot.devices.some((device) => device.workers.length)}
          fallback={<tr><td colspan={7}>{empty("Workers appear when an enrolled Device starts polling Central.")}</td></tr>}>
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
