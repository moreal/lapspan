import { createSignal, onCleanup, Show, type JSX } from "solid-js";
import { errorMessage } from "./api";
import { centralClient } from "./central-api";

const idPattern = "(?!(?:\\.|\\.\\.)$)[A-Za-z0-9_.\\-]{1,128}";
const profileId = new RegExp(`^${idPattern}$`);
const reviewProfiles = "orchestrator, correctness, tests";
type DeviceGrant = Parameters<ReturnType<typeof centralClient>["registerDevice"]>[0];

export function DeviceRegistration(props: { project: string; onRegistered: () => void }) {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [registered, setRegistered] = createSignal<DeviceGrant>();
  const controller = new AbortController();
  let enrollmentToken = "";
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
    enrollmentToken ||= Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const grant = { id, project: props.project, profiles: [...new Set(profiles)], capacity: Number(data.get("capacity")), enrollmentToken };
    setBusy(true);
    setError("");
    try {
      await admin.registerDevice(grant, controller.signal);
      if (controller.signal.aborted) return;
      setRegistered(grant);
      enrollmentToken = "";
      props.onRegistered();
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorMessage(cause, "Could not register the Device."));
    } finally {
      setBusy(false);
    }
  };

  if (!window.isSecureContext) return <p class="muted">Open the workspace over HTTPS to register a Device.</p>;

  return <details class="device-registration">
    <summary>Register Device</summary>
    <Show when={registered()} keyed fallback={
      <form onSubmit={register} autocomplete="off">
        <p class="muted">Grant a trusted macOS or Linux host access to {props.project}. Workers appear when the Device daemon connects.</p>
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
    }>{(grant) => <div class="device-registration-result">
      <p role="status"><strong>Device registered.</strong> The grant is ready for {grant.id}.</p>
      <label class="field">Enrollment token
        <input class="input mono" aria-label="Enrollment token" readOnly value={grant.enrollmentToken} onFocus={(event) => event.currentTarget.select()} />
      </label>
      <ol>
        <li>Save the token in the host’s secret file. The homelab SOPS field is <code>enrollment_token</code>.</li>
        <li>Configure the Device daemon with <code>{window.location.origin}</code>, ID <code>{grant.id}</code>, {grant.capacity} {grant.capacity === 1 ? "slot" : "slots"}, and profiles <code>{grant.profiles.join(", ")}</code>.</li>
        <li>Start the daemon on the host. On NixOS, check <code>systemctl status pika-pi-device</code>, then return here to check worker availability.</li>
      </ol>
      <div><button class="review-action" type="button" onClick={() => setRegistered(undefined)}>Hide token</button></div>
    </div>}</Show>
  </details>;
}
