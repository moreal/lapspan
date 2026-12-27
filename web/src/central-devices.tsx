import { createResource, createSignal, For, Show } from "solid-js";
import type { CentralClient, Device, LocalDevice, Project } from "./central-api";
import { deviceSetupLink, devicesLink, executorSetupLink, queuedWorkFor, reviewWorkerSetupLink, type RuntimeSetup } from "./central-routes";
import { refreshWhenVisible } from "./visible-refresh";
import { DeviceEnrollmentToken } from "./device-enrollment-token";
import { bundledReviewProfiles, DeviceRegistration, downloadDeviceModule } from "./device-registration";
import { DeviceRevocation } from "./device-revocation";
import type { ProjectExternalSession } from "./external-agent";
import { ExternalSessionInventory } from "./external-sessions";
import { modelCheckMessages } from "./model-check-reasons";
import { createProjectDevices } from "./project-devices-data";
import { ProjectExecutorSetup } from "./project-executor-setup";
import { createExecutorPresence, executorMessages, ExecutorStatus } from "./project-executor-status";
import { ReviewWorkerSetup } from "./review-worker-setup";
import { DeviceWorkerScreen } from "./screens/device-worker-screen";
import { issueCollectionState } from "./screens/screen-model";
import { ActionButton, ActionLink, ActionMenu, Status, Surface } from "./ui";
import { PaginationControls } from "./ui/pagination-controls";

type Follow = (event: MouseEvent, path: string) => void;
type ExternalSessions = { sessions?: ProjectExternalSession[]; error?: string };
const setupTitles: Record<RuntimeSetup, string> = {
  register: "Register Device",
  executor: "Connect project executor",
  "review-workers": "Configure review workers",
};

export function RuntimeProjects(props: {
  load: CentralClient["runtimeProjects"];
  selection?: { focus?: string };
  after?: string;
  localDevice?: LocalDevice;
  projects?: Project[];
  error?: string;
  nextCursor?: string;
  projectsLoading?: boolean;
  onPageChange: (after: string | undefined) => void;
  onFollow: Follow;
}) {
  function follow(event: MouseEvent, path: string, project?: string) {
    props.onFollow(event, path);
    if (props.selection && event.defaultPrevented) props.selection.focus = project ?? path;
  }
  const [overview, { refetch }] = createResource(() => props.after ?? "", async cursor => {
    try {
      const rows = await props.load(cursor || undefined);
      return { cursor, rows: new Map(rows.map(row => [row.id, row])) };
    } catch {
      return { cursor, rows: undefined };
    }
  });
  refreshWhenVisible(() => void refetch(), () => !overview.loading);
  const snapshot = () => overview()?.cursor === (props.after ?? "") ? overview() : undefined;
  function restoreFocus(element: HTMLElement, target: string) {
    const selection = props.selection;
    if (selection?.focus !== target) return;
    selection.focus = undefined;
    queueMicrotask(() => element.focus());
  }
  return <>
    <header class="page-heading">
      <h1 tabindex={-1}>Runtime</h1>
      <p>All projects. Check project connections and set up execution or review workers.</p>
    </header>
    <Show when={props.localDevice}>{device =>
      <Surface as="section" bordered class="runtime-local" aria-label="Local Device">
        <div class="runtime-local-title">
          <strong>Local Device</strong>
          <Status phase={device().status} label={device().status === "enrolled" ? "Enrolled" : "Revoked"} />
        </div>
        <code class="wrap-path">{device().id}</code>
        <p class="muted">{device().status === "revoked" ? "Access for this computer has been revoked." :
          "This computer was enrolled automatically. Workers start separately."}</p>
      </Surface>
    }</Show>
    <Surface as="section" bordered padding="none" class="runtime-overview" aria-labelledby="runtime-projects">
      <h2 id="runtime-projects">Projects</h2>
      <Show when={props.error}><p role="alert" class="error">{props.error}</p></Show>
      <Show when={props.projects?.length && snapshot() && !snapshot()?.rows}>
        <p role="status">Connection status unavailable. <ActionButton variant="tertiary" onClick={() => void refetch()}>Retry</ActionButton></p>
      </Show>
      <Show when={props.projects?.length}>
        <div class="runtime-columns runtime-labels" aria-hidden="true">
          <span>Project</span><span>Executor</span><span>Enrolled devices</span><span>Online workers</span>
        </div>
      </Show>
      <ul class="runtime-projects">
        <For each={props.projects} fallback={<li class="runtime-empty">{props.projects ? "No projects yet." : props.error ? "Projects unavailable." : "Loading projects…"}</li>}>
          {(project) => {
            const summary = () => snapshot()?.rows?.get(project.id);
            const missing = () => snapshot() ? "Unavailable" : "Checking…";
            return <li class="runtime-project">
              <div class="runtime-columns">
                <a class="runtime-name" ref={link => restoreFocus(link, devicesLink(project.id))} href={devicesLink(project.id)} onClick={(event) => follow(event, devicesLink(project.id))}>
                  <strong>{project.name}</strong>
                  <Show when={project.id !== project.name}><code aria-hidden="true">{project.id}</code></Show>
                </a>
                <div class="runtime-value"><span class="runtime-value-label">Executor</span>
                  <Show when={summary()} fallback={missing()}>{row =>
                    <Status phase={row().executor} label={executorMessages[row().executor].label} />
                  }</Show>
                </div>
                <div class="runtime-value"><span class="runtime-value-label">Enrolled devices</span>{summary()?.enrolledDevices ?? "—"}</div>
                <div class="runtime-value"><span class="runtime-value-label">Online workers</span>{summary()?.onlineWorkers ?? "—"}</div>
                <ActionMenu label="Set up" ariaLabel={`Set up ${project.name}`}
                  ref={trigger => restoreFocus(trigger, project.id)}
                  items={runtimeSetupItems(project.id, props.localDevice?.status === "enrolled",
                    (event, path) => follow(event, path, project.id))} />
              </div>
            </li>;
          }}
        </For>
      </ul>
      <Show when={props.after || props.nextCursor}>
        <div class="runtime-actions">
          <PaginationControls after={props.after} nextCursor={props.nextCursor} nextLabel="Next projects"
            busy={props.projectsLoading} onPageChange={props.onPageChange} />
        </div>
      </Show>
    </Surface>
  </>;
}

function runtimeSetupItems(project: string, enrolled: boolean, follow: Follow) {
  const item = (label: string, href: string) => ({ label, href, onClick: (event: MouseEvent) => follow(event, href) });
  return [
    item(setupTitles.executor, executorSetupLink(project)),
    item(enrolled ? "Register another Device" : setupTitles.register, deviceSetupLink(project)),
    item(setupTitles["review-workers"], reviewWorkerSetupLink(project)),
  ];
}

function RuntimeSetupLinks(props: { enrolled: boolean; project: string; onFollow: Follow }) {
  return <For each={runtimeSetupItems(props.project, props.enrolled, props.onFollow)}>{(item, index) =>
    <ActionLink variant={index() === 0 ? "primary" : "secondary"} href={item.href} onClick={item.onClick}>{item.label}</ActionLink>
  }</For>;
}

function reviewConnectionStatus(device: Device): string {
  if (device.status === "pending") return "Waiting for the host to enroll. Apply the Device configuration with its enrollment token.";
  if (device.status === "revoked") return "Device access has been revoked.";
  const expected = device.profiles?.filter((profile) => bundledReviewProfiles.has(profile)) ?? [];
  if (expected.length === 0) return "This Device has no bundled review profiles.";
  const online = device.workers.filter((worker) => worker.status === "online");
  if (online.length === 0) {
    if (device.setup?.runtime?.mode === "enrollment_only") return "Device enrolled in enrollment-only mode. Start workers after a successful model check.";
    return device.workers.length ? "Review workers are offline. Check the Device service on the host."
      : "Device enrolled. Start the review workers on the host to connect them.";
  }
  const missing = expected.filter((profile) => !online.some((worker) => Object.hasOwn(worker.profileCapabilities, profile)));
  if (missing.length) return `Waiting for online workers to advertise ${missing.join(", ")}.`;
  return `All granted bundled review profiles are online. ${device.availableSlots} of ${device.capacity} Device slots available.`;
}

export function DeviceInventory(props: {
  localDeviceId?: string;
  project: string;
  client: CentralClient;
  canManageDeviceGrants: boolean;
  setup?: RuntimeSetup;
  setupDevice?: string;
  onFollow: Follow;
}) {
  const executor = createExecutorPresence(props.client, () => props.project);
  const { devices, loaded, error, refresh } = createProjectDevices(props.client, props.project);
  const [external, { refetch: refreshExternal }] = createResource<ExternalSessions, string>(() => props.project, async (project, { value }) => {
    try {
      return { sessions: await props.client.externalSessions(project) };
    } catch {
      return { sessions: value?.sessions, error: "Could not load cloud sessions." };
    }
  });
  refreshWhenVisible(() => void refreshExternal(), () => !external.loading);
  const [revoked, setRevoked] = createSignal("");
  const [checking, setChecking] = createSignal(false);
  let devicesHeading!: HTMLElement;

  const localEnrolled = () => devices().some(device => device.id === props.localDeviceId &&
    (device.status === "online" || device.status === "disconnected"));
  const inventory = () => devicesLink(props.project);
  const selected = () => devices().find(({ id }) => id === props.setupDevice);
  const selectedIsUsable = () => {
    const device = selected();
    return device && device.status !== "revoked" && device.profiles?.some((profile) => bundledReviewProfiles.has(profile));
  };
  const connectionStatus = () => {
    if (checking()) return "Checking connection with Central…";
    if (error()) return "Could not check the Device connection.";
    const device = selected();
    if (device) return reviewConnectionStatus(device);
    return loaded() ? "This Device is not registered for this project." : "Checking Device enrollment…";
  };
  const newDevice = () => deviceSetupLink(props.project);
  const reviewSetup = (id?: string) => reviewWorkerSetupLink(props.project, id);
  const reviewQueue = () => queuedWorkFor(props.project, "review");
  const implementationQueue = () => queuedWorkFor(props.project, "implementation");
  async function checkConnection() {
    setChecking(true);
    try {
      await refresh();
    } finally {
      setChecking(false);
    }
  }
  const runtimeState = () => issueCollectionState({
    loading: !loaded(),
    rows: devices().length,
    error: error(),
    emptyLabel: "No Devices registered for this project",
  });
  const deviceActions = (device: Device) => <>
    <Show when={!error() && device.status !== "revoked" && device.id !== props.setupDevice
      && device.profiles?.some((profile) => bundledReviewProfiles.has(profile))}>
      <ActionLink variant="tertiary" href={reviewSetup(device.id)} aria-label={`Configure review workers on ${device.id}`}
        onClick={(event) => props.onFollow(event, reviewSetup(device.id))}>Configure review workers</ActionLink>
    </Show>
    <Show when={!error() && device.status !== "revoked" && device.profiles}>{(profiles) =>
      <ActionButton variant="tertiary" aria-label={`Download NixOS module for ${device.id}`}
        onClick={() => downloadDeviceModule({ id: device.id, capacity: device.capacity, profiles: profiles() })}>
        Download NixOS module
      </ActionButton>
    }</Show>
    <Show when={props.setup !== "register"}>
      <DeviceEnrollmentToken device={device}
        grantManager={props.canManageDeviceGrants ? props.client : undefined}
        onGrantChanged={() => { void refresh(); }} />
    </Show>
    <DeviceRevocation device={device}
      grantManager={props.canManageDeviceGrants ? props.client : undefined}
      onGrantChanged={() => { void refresh(); }}
      onRevoked={(id) => {
        setRevoked(id);
        devicesHeading.focus();
        void refresh();
      }} />
  </>;
  return <>
    <header class="page-heading runtime-heading">
      <h1 tabindex={-1}>{props.setup ? setupTitles[props.setup] : "Runtime"}</h1>
      <p>{props.project}</p>
      <Show when={props.setup} fallback={
        <div class="runtime-actions">
          <RuntimeSetupLinks enrolled={localEnrolled()} project={props.project} onFollow={props.onFollow} />
        </div>
      }>
        <a href={inventory()} onClick={(event) => props.onFollow(event, inventory())}>Back to Runtime</a>
      </Show>
    </header>
    <Show when={props.setup === "register"}>
      <Surface as="section" bordered class="issue-detail" aria-label="Device registration">
        <DeviceRegistration project={props.project}
          grantManager={props.canManageDeviceGrants ? props.client : undefined}
          device={(id) => devices().find((device) => device.id === id)}
          inventoryUnavailable={Boolean(error())}
          onRegistered={() => { void refresh(); }} onFollow={props.onFollow} />
      </Surface>
    </Show>
    <Show when={props.setup === "review-workers"}>
      <Show when={props.setupDevice}>
        <Surface as="section" bordered class="issue-detail" aria-labelledby="setup-device-heading">
          <h2 id="setup-device-heading">{props.setupDevice}</h2>
          <p role="status">{connectionStatus()}</p>
          <ActionButton variant="tertiary" busy={checking()} busyLabel="Checking connection…" onClick={checkConnection}>Check connection</ActionButton>
          <Show when={selected()}>{(device) => <>
            <Show when={device().status === "online" || device().status === "disconnected"}>
              <dl class="issue-properties" aria-label="Device setup status">
                <div><dt>Last reported mode</dt><dd>
                  <Show when={device().setup?.runtime} fallback="Awaiting host report">{(runtime) => <>
                    {runtime().mode === "enrollment_only" ? "Enrollment only" : "Workers enabled"}{" · "}
                    <time dateTime={new Date(runtime().reportedAtMs).toISOString()}>{new Date(runtime().reportedAtMs).toLocaleString()}</time>
                  </>}</Show>
                </dd></div>
                <div><dt>Last model check</dt><dd>
                  <Show when={device().setup?.provider} fallback="Awaiting host report">{(provider) => <>
                    <strong>{provider().outcome === "passed" ? "Passed" : "Failed"}</strong>{" · "}
                    <time dateTime={new Date(provider().checkedAtMs).toISOString()}>{new Date(provider().checkedAtMs).toLocaleString()}</time>
                  </>}</Show>
                </dd></div>
              </dl>
              <Show when={device().setup?.provider?.outcome === "failed"}>
                <Show when={device().setup?.provider?.reason}
                  fallback={<p class="muted">Run <code>journalctl -u lapspan-device-model-check</code> on this Device to see the failure reason.</p>}>
                  {(reason) => <p class="muted">{modelCheckMessages[reason()]}</p>}
                </Show>
              </Show>
            </Show>
            <Show when={device().status === "revoked"}>
              <p><a href={newDevice()} onClick={(event) => props.onFollow(event, newDevice())}>Register a Device</a> to start workers.</p>
            </Show>
          </>}</Show>
        </Surface>
      </Show>
      <Show when={props.setupDevice ?? true} keyed>{(target) =>
        <Show when={target === true || selectedIsUsable()}>
          <ReviewWorkerSetup project={props.project} device={target === true ? undefined : target}
            client={props.client} onFollow={props.onFollow} />
        </Show>
      }</Show>
    </Show>
    <Surface as="section" bordered class="issue-detail" aria-labelledby="executor-heading">
      <h2 id="executor-heading">Project executor</h2>
      <p class="muted">Runs implementation tasks in the project’s Git checkout.</p>
      <ExecutorStatus presence={executor.presence()} unavailable={executor.unavailable()} showLastPoll showModelCheck />
      <ActionLink variant="tertiary" href={implementationQueue()} onClick={(event) => props.onFollow(event, implementationQueue())}>View queued implementations</ActionLink>
      <Show when={props.setup === "executor"}>
        <ProjectExecutorSetup project={props.project} centralUrl={window.location.origin} client={props.client}
          presence={executor.presence()} canManageGrants={props.canManageDeviceGrants}
          onGrantChanged={() => { void executor.refresh(); }} onFollow={props.onFollow} />
      </Show>
    </Surface>
    <Show when={!props.setup && (external.latest?.sessions?.length || external.latest?.error || executor.presence()?.externalAgent)}>
      <ExternalSessionInventory project={props.project} sessions={external.latest?.sessions} error={external.latest?.error} onFollow={props.onFollow} />
    </Show>
    <DeviceWorkerScreen localDeviceId={props.localDeviceId} devices={devices()} selectedDeviceId={props.setupDevice} state={runtimeState()}
      devicesHeadingRef={(element) => { devicesHeading = element; }}
      notices={<Show when={revoked()}>{(id) => <p role="status">Revoked <code>{id()}</code>.</p>}</Show>}
      registrationAction={<Show when={loaded() && !error() && props.setup !== "register"}>
        <ActionLink variant="primary" href={newDevice()} onClick={(event) => props.onFollow(event, newDevice())}>{localEnrolled() ? "Register another Device" : setupTitles.register}</ActionLink>
      </Show>}
      workerActions={<div class="runtime-actions">
        <Show when={props.setup !== "review-workers" && loaded() && !devices().some((device) => device.workers.some((worker) => worker.status === "online"))}>
          <ActionLink variant="tertiary" href={reviewWorkerSetupLink(props.project)} onClick={(event) => props.onFollow(event, reviewWorkerSetupLink(props.project))}>Configure review workers</ActionLink>
        </Show>
        <ActionLink variant="tertiary" href={reviewQueue()} onClick={(event) => props.onFollow(event, reviewQueue())}>View queued reviews</ActionLink>
      </div>}
      deviceActions={deviceActions} />
  </>;
}
