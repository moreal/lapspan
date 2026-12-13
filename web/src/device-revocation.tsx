import { createSignal, onCleanup, Show } from "solid-js";
import { errorMessage, RunRequestError } from "./api";
import { centralClient, type CentralClient, type Device } from "./central-api";
import { ConfirmationDialog } from "./ui/confirmation-dialog";
import { Field } from "./ui/field";
import { Input } from "./ui/input";

export function DeviceRevocation(props: {
  device: Device;
  grantManager?: Pick<CentralClient, "revokeDevice">;
  onRevoked: (id: string) => void;
  onGrantChanged: () => void;
}) {
  const [selectedGrant, setSelectedGrant] = createSignal<{ id: string; grantVersion: number }>();
  const [changed, setChanged] = createSignal(false);
  const controller = new AbortController();
  const grantChanged = () => changed() || props.device.id !== selectedGrant()?.id
    || props.device.grantVersion !== selectedGrant()?.grantVersion || props.device.status === "revoked";

  onCleanup(() => controller.abort());

  function captureGrant() {
    const { id, grantVersion } = props.device;
    setSelectedGrant(grantVersion === undefined ? undefined : { id, grantVersion });
    setChanged(false);
  }

  async function revoke(values: FormData, form: HTMLFormElement): Promise<void | false> {
    const device = selectedGrant();
    if (grantChanged() || !device) return false;
    const token = form.querySelector<HTMLInputElement>("[name=adminToken]");
    const tokenValue = values.get("adminToken");
    const admin = props.grantManager ?? (typeof tokenValue === "string" ? centralClient(tokenValue.trim()) : undefined);
    if (!admin) return false;
    if (token) token.value = "";
    try {
      await admin.revokeDevice(device, controller.signal);
    } catch (cause) {
      if (controller.signal.aborted) return false;
      if (!(cause instanceof RunRequestError && cause.status === 412)) throw cause;
      setChanged(true);
      props.onGrantChanged();
      return false;
    }
  }

  return <ConfirmationDialog trigger={{
      label: "Revoke", ariaLabel: `Revoke ${props.device.id}`, variant: "tertiary",
      hidden: props.device.grantVersion === undefined || props.device.status === "revoked",
    }}
    title={`Revoke ${props.device.id}`}
    description="This disables enrollment and disconnects the Device from every project it serves. Active jobs return to the queue if retries remain."
    blockedReason={grantChanged() ? "The Device grant changed. Close this dialog to see its current status." : undefined}
    onOpen={captureGrant}
    confirm={{
      label: "Revoke Device", busyLabel: "Revoking…", run: revoke,
      errorMessage: (cause) => errorMessage(cause, "Could not revoke the Device."),
      onSuccess: () => {
        const device = selectedGrant();
        if (device) props.onRevoked(device.id);
      },
    }}>
    <Show when={props.device.activeSlots > 0}>
      <p role="status">{props.device.activeSlots} active {props.device.activeSlots === 1 ? "job" : "jobs"} on this Device.</p>
    </Show>
    <Show when={!props.grantManager}>
      <Field>
        <Field.Label>Central admin token</Field.Label>
        <Input name="adminToken" type="password" required />
      </Field>
    </Show>
  </ConfirmationDialog>;
}
