import { createSignal, onCleanup, Show, type JSX } from "solid-js";
import { errorMessage } from "./api";
import { centralClient, type CentralClient, type Device } from "./central-api";
import { reviewWorkerSetupLink } from "./central-routes";
import { downloadNixModule, nixString } from "./nixos-download";
import { createRuntimeToken } from "./runtime-token";

const idPattern = "(?!(?:\\.|\\.\\.)$)[A-Za-z0-9_.\\-]{1,128}";
const profileId = new RegExp(`^${idPattern}$`);
const reviewProfiles = new Set(["orchestrator", "correctness", "tests"]);
type DeviceGrant = Parameters<ReturnType<typeof centralClient>["registerDevice"]>[0];
type RegisteredDevice = Omit<DeviceGrant, "enrollmentToken">;

export function downloadDeviceModule(grant: Pick<RegisteredDevice, "id" | "capacity" | "profiles">) {
  const profiles = grant.profiles.filter((profile) => reviewProfiles.has(profile));
  const module = `{
  services.pika-pi.device = {
    enable = true;
    centralUrl = ${nixString(window.location.origin)};
    deviceId = ${nixString(grant.id)};
    capacity = ${grant.capacity};
    enrollmentTokenFile = "/run/secrets/pika-pi-enrollment-token";
${profiles.length ? `    piReviewProfiles = [ ${profiles.map((profile) => JSON.stringify(profile)).join(" ")} ];
    modelConfigFile = "/etc/pika-pi/review-model.json";
    modelTokenFile = "/run/secrets/pika-pi-model-token";
` : ""}  };
}
`;
  downloadNixModule(`pika-pi-device-${grant.id}.nix`, module);
}

export function DeviceRegistration(props: {
  project: string;
  grantManager?: Pick<CentralClient, "registerDevice">;
  device: (id: string) => Device | undefined;
  inventoryUnavailable: boolean;
  onRegistered: () => void;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [registered, setRegistered] = createSignal<RegisteredDevice>();
  const [token, setToken] = createSignal("");
  const controller = new AbortController();
  let pending: { id: string; token: string } | undefined;
  onCleanup(() => controller.abort());

  const register: JSX.EventHandler<HTMLFormElement, SubmitEvent> = async (event) => {
    event.preventDefault();
    if (busy()) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const id = String(data.get("deviceId") ?? "").trim();
    const profiles = String(data.get("profiles") ?? "").split(/[\s,]+/).filter(Boolean);
    if (profiles.length === 0 || profiles.length > 128 || profiles.some((profile) => !profileId.test(profile))) {
      setError("Enter 1–128 profile IDs separated by commas or spaces.");
      return;
    }
    const adminToken = form.querySelector<HTMLInputElement>("[name=adminToken]");
    const admin = props.grantManager ?? (adminToken ? centralClient(adminToken.value.trim()) : undefined);
    if (!admin) return;
    if (adminToken) adminToken.value = "";
    if (pending?.id !== id) {
      pending = { id, token: createRuntimeToken() };
    }
    const grant = { id, project: props.project, profiles: [...new Set(profiles)], capacity: Number(data.get("capacity")) };
    setBusy(true);
    setError("");
    try {
      await admin.registerDevice({ ...grant, enrollmentToken: pending.token }, controller.signal);
      if (controller.signal.aborted) return;
      setToken(pending.token);
      setRegistered(grant);
      pending = undefined;
      props.onRegistered();
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorMessage(cause, "Could not register the Device."));
    } finally {
      setBusy(false);
    }
  };

  if (!window.isSecureContext) return <p class="muted">Open the workspace over HTTPS to register a Device.</p>;

  return <div class="device-registration">
    <Show when={registered()} keyed fallback={
      <form onSubmit={register} autocomplete="off">
        <p class="muted">Register a trusted macOS or Linux host to run jobs for {props.project}. For implementation tasks, connect a project executor.</p>
        <label class="field">Device ID
          <input class="input" name="deviceId" required pattern={idPattern} />
          <span class="field-description">Use the ID configured on the host. NixOS uses its hostname by default.</span>
        </label>
        <label class="field">Profiles
          <input class="input" name="profiles" required value={[...reviewProfiles].join(", ")} />
          <span class="field-description">Use the profiles installed on the Device, separated by commas.</span>
        </label>
        <label class="field">Concurrent slots<input class="input" name="capacity" type="number" required min={1} max={256} value={1} /></label>
        <Show when={!props.grantManager}>
          <label class="field">Central admin token
            <input class="input" name="adminToken" required type="password" />
            <span class="field-description">Use the deployment administrator’s API token to authorize enrollment.</span>
          </label>
        </Show>
        <Show when={error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
        <div><button class="review-action" type="submit" disabled={busy()}>{busy() ? "Registering…" : "Register Device"}</button></div>
      </form>
    }>{(grant) => {
      const device = () => props.device(grant.id);
      const online = () => device()?.workers.filter((worker) => worker.status === "online").length ?? 0;
      const customProfiles = grant.profiles.filter((profile) => !reviewProfiles.has(profile));
      const usesModel = customProfiles.length < grant.profiles.length;
      const connection = () => {
        if (props.inventoryUnavailable) return "Connection status unavailable";
        switch (device()?.status) {
          case "revoked": return "Grant revoked";
          case "online": return `${online()} ${online() === 1 ? "worker" : "workers"} online`;
          case "disconnected": return device()?.workers.length ? "No workers online" : "Enrolled, waiting for a worker to poll";
          default: return "Waiting for the Device to enroll";
        }
      };
      return <div class="device-registration-result">
        <p role="status"><strong>Device registered.</strong> {grant.id} · {connection()}</p>
        <Show when={token()}>
          <label class="field">Enrollment token
            <input class="input mono" aria-label="Enrollment token" readOnly value={token()} onFocus={(event) => event.currentTarget.select()} />
            <span class="field-description">Save this token before leaving this page.</span>
          </label>
        </Show>
        <h2>Connect the Device</h2>
        <ol class="runtime-steps">
          <li>Save the enrollment token in the host’s secret store. The homelab SOPS field is <code>enrollment_token</code>.</li>
          <li>On NixOS, import <code>inputs.pika-pi.nixosModules.device</code> and the downloaded module. Set <code>enrollmentTokenFile</code> to the path managed by your secret store.</li>
          <li>To enroll before configuring workers, set <code>services.pika-pi.device.enrollmentOnly = true</code>. Disable it when the worker profiles are ready.</li>
          <Show when={usesModel}>
            <li><a href={reviewWorkerSetupLink(props.project)}
              onClick={(event) => props.onFollow(event, reviewWorkerSetupLink(props.project))}>Configure review workers</a> after saving the enrollment token.</li>
          </Show>
          <Show when={customProfiles.length}>
            <li>Configure custom runners for <code>{customProfiles.join(", ")}</code> under <code>services.pika-pi.device.profiles</code>.</li>
          </Show>
          <li>Apply the host configuration and check <code>systemctl status pika-pi-device</code>. This page updates when the Device enrolls and when workers start polling.</li>
        </ol>
        <details>
          <summary>Using an existing Device daemon</summary>
          <p>Set Central to <code>{window.location.origin}</code>, use Device ID <code>{grant.id}</code> and capacity {grant.capacity}, and install <code>{grant.profiles.join(", ")}</code>. Start the daemon with the saved enrollment token.</p>
        </details>
        <div class="runtime-actions">
          <button class="review-action" type="button" onClick={() => downloadDeviceModule(grant)}>Download NixOS module</button>
          <Show when={token()}><button class="review-action" type="button" onClick={() => setToken("")}>Hide token</button></Show>
          <button class="review-action" type="button" onClick={() => { setToken(""); setRegistered(undefined); }}>Register another Device</button>
        </div>
      </div>;
    }}</Show>
  </div>;
}
