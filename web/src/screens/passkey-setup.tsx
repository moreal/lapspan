import { Show } from "solid-js";
import { errorMessage } from "../api";
import { supportsPasskeys } from "../local-access";
import { ConfirmationDialog } from "../ui/confirmation-dialog";
import { Text } from "../ui/text";

export function PasskeySetup(props: { register: () => Promise<void> }) {
  const supported = supportsPasskeys("register");
  return <ConfirmationDialog trigger={{ label: "Set up passkey", variant: "tertiary", wide: true }}
    title="Protect this workspace"
    description="Anyone on this computer can currently open this workspace. After setup, new sessions will require your passkey. Save it somewhere you can access again."
    cancelVariant="secondary"
    confirm={supported ? {
      label: "Create passkey", variant: "primary", busyLabel: "Waiting for your passkey…",
      run: () => props.register(),
      errorMessage: (cause) => errorMessage(cause, "Could not create your passkey. Try again."),
    } : undefined}>
    <Show when={!supported}>
      <Text tone="secondary">Open this page in a recent browser with passkey support to continue.</Text>
    </Show>
  </ConfirmationDialog>;
}
