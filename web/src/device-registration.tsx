import { createSignal, onCleanup, Show, type JSX } from "solid-js";
import { errorMessage } from "./api";
import { centralClient, type Device } from "./central-api";

const idPattern = "(?!(?:\\.|\\.\\.)$)[A-Za-z0-9_.\\-]{1,128}";
const profileId = new RegExp(`^${idPattern}$`);
const reviewProfiles = "orchestrator, correctness, tests";
type DeviceGrant = Parameters<ReturnType<typeof centralClient>["registerDevice"]>[0];
type RegisteredDevice = Omit<DeviceGrant, "enrollmentToken">;

export function DeviceRegistration(props: {
  project: string;
  device: (id: string) => Device | undefined;
  onRegistered: () => void;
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
    if (!adminToken) return;
    const admin = centralClient(adminToken.value.trim());
    adminToken.value = "";
    if (pending?.id !== id) {
      pending = { id, token: Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join("") };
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
          <input class="input" name="profiles" required value={reviewProfiles} />
          <span class="field-description">Use the profiles installed on the Device, separated by commas.</span>
        </label>
        <label class="field">Concurrent slots<input class="input" name="capacity" type="number" required min={1} max={256} value={1} /></label>
        <label class="field">Central admin token<input class="input" name="adminToken" required type="password" /></label>
        <Show when={error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
        <div><button class="review-action" type="submit" disabled={busy()}>{busy() ? "Registering…" : "Register Device"}</button></div>
      </form>
    }>{(grant) => {
      const device = () => props.device(grant.id);
      const online = () => device()?.workers.filter((worker) => worker.status === "online").length ?? 0;
      return <div class="device-registration-result">
        <p role="status"><strong>Device registered.</strong> {grant.id} · {
          device()?.status === "revoked" ? "Grant revoked"
            : online() ? `${online()} ${online() === 1 ? "worker" : "workers"} online`
            : device()?.status === "disconnected" ? "Enrolled, waiting for a worker to poll"
            : "Waiting for the Device to enroll"
        }</p>
        <Show when={token()}>
          <label class="field">Enrollment token
            <input class="input mono" aria-label="Enrollment token" readOnly value={token()} onFocus={(event) => event.currentTarget.select()} />
            <span class="field-description">Save this token before leaving this page.</span>
          </label>
        </Show>
        <ol class="runtime-steps">
          <li>Save the token in the host’s secret file. The homelab SOPS field is <code>enrollment_token</code>.</li>
          <li>For NixOS, use <code>nix/examples/homelab/pika-pi-device.nix</code> or the Device module. Set Central to <code>{window.location.origin}</code>, Device ID to <code>{grant.id}</code>, capacity to {grant.capacity}, and install <code>{grant.profiles.join(", ")}</code>. Pi review profiles also require a model provider on the host.</li>
          <li>Start the daemon. On NixOS, check <code>systemctl status pika-pi-device</code>. The Worker count updates as the daemon starts polling Central.</li>
        </ol>
        <div class="runtime-actions">
          <Show when={token()}><button class="review-action" type="button" onClick={() => setToken("")}>Hide token</button></Show>
          <button class="review-action" type="button" onClick={() => { setToken(""); setRegistered(undefined); }}>Register another Device</button>
        </div>
      </div>;
    }}</Show>
  </div>;
}
