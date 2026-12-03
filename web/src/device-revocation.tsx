import { createSignal, createUniqueId, onCleanup, Show, type JSX } from "solid-js";
import { errorMessage, RunRequestError } from "./api";
import { centralClient, type CentralClient, type Device } from "./central-api";

export function DeviceRevocation(props: {
  device: Device;
  grantManager?: Pick<CentralClient, "revokeDevice">;
  onRevoked: (id: string) => void;
  onGrantChanged: () => void;
}) {
  const id = createUniqueId();
  const [selectedVersion, setSelectedVersion] = createSignal<number>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [changed, setChanged] = createSignal(false);
  const controller = new AbortController();
  let dialog!: HTMLDialogElement;
  const grantChanged = () => changed() || props.device.grantVersion !== selectedVersion() || props.device.status === "revoked";

  onCleanup(() => controller.abort());

  function open() {
    setSelectedVersion(props.device.grantVersion);
    setChanged(false);
    setError("");
    dialog.showModal();
  }

  const revoke: JSX.EventHandler<HTMLFormElement, SubmitEvent> = async (event) => {
    event.preventDefault();
    const grantVersion = selectedVersion();
    if (busy() || grantChanged() || grantVersion === undefined) return;
    const token = event.currentTarget.querySelector<HTMLInputElement>("[name=adminToken]");
    const admin = props.grantManager ?? (token ? centralClient(token.value.trim()) : undefined);
    if (!admin) return;
    if (token) token.value = "";
    const device = { id: props.device.id, grantVersion };
    setError("");
    setBusy(true);
    try {
      await admin.revokeDevice(device, controller.signal);
      if (controller.signal.aborted) return;
      dialog.close();
      props.onRevoked(device.id);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof RunRequestError && cause.status === 412) {
        setChanged(true);
        props.onGrantChanged();
      } else {
        setError(errorMessage(cause, "Could not revoke the Device."));
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  return <>
    <Show when={props.device.grantVersion !== undefined && props.device.status !== "revoked"}>
      <button class="review-action" type="button" aria-haspopup="dialog" aria-label={`Revoke ${props.device.id}`}
        onClick={open}>Revoke</button>
    </Show>
    <dialog class="device-revoke-dialog" aria-labelledby={`${id}-title`} aria-describedby={`${id}-impact`} ref={dialog}
      onCancel={(event) => { if (busy()) event.preventDefault(); }}
      onClose={() => dialog.querySelector("form")?.reset()}>
      <h3 id={`${id}-title`} class="wrap-path">Revoke {props.device.id}</h3>
      <p id={`${id}-impact`}>This disables enrollment and disconnects the Device from every project it serves. Active jobs return to the queue if retries remain.</p>
      <Show when={props.device.activeSlots > 0}>
        <p role="status">{props.device.activeSlots} active {props.device.activeSlots === 1 ? "job" : "jobs"} on this Device.</p>
      </Show>
      <form onSubmit={revoke} autocomplete="off">
        <Show when={!props.grantManager}>
          <label class="field">Central admin token<input class="input" name="adminToken" type="password" required disabled={busy() || grantChanged()} /></label>
        </Show>
        <Show when={grantChanged()}><p class="error" role="alert">The Device grant changed. Close this dialog to see its current status.</p></Show>
        <Show when={error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
        <div class="runtime-actions">
          <button class="review-action" type="button" disabled={busy()} onClick={() => dialog.close()}>Cancel</button>
          <button class="review-action" type="submit" disabled={busy() || grantChanged()}>{busy() ? "Revoking…" : "Revoke Device"}</button>
        </div>
      </form>
    </dialog>
  </>;
}
