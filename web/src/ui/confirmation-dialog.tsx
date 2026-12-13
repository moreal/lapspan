import { createSignal, onCleanup, Show, type JSX } from "solid-js";
import { ActionButton } from "./action";
import type { ActionVariant } from "./action-model";
import { Dialog } from "./dialog";

type ConfirmationAction = {
  label: string;
  run: (values: FormData, form: HTMLFormElement) => void | false | Promise<void | false>;
  variant?: "primary" | "danger";
  busyLabel?: string;
  disabled?: boolean;
  errorMessage?: (cause: unknown) => string;
  onSuccess?: () => void;
};

export type ConfirmationDialogProps = {
  trigger: { label: string; ariaLabel?: string; variant?: ActionVariant; wide?: boolean; disabled?: boolean; hidden?: boolean };
  title: JSX.Element;
  description: JSX.Element;
  confirm: ConfirmationAction | undefined;
  cancelLabel?: string;
  cancelVariant?: "secondary" | "tertiary";
  blockedReason?: string;
  onOpen?: () => void;
  children?: JSX.Element;
};

export function ConfirmationDialog(props: ConfirmationDialogProps) {
  const [open, setOpen] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  let cancel: HTMLButtonElement | undefined;
  let disposed = false;
  onCleanup(() => { disposed = true; });

  function changeOpen(next: boolean) {
    if (busy()) return;
    setError("");
    if (next) props.onOpen?.();
    setOpen(next);
  }

  const submit: JSX.EventHandler<HTMLFormElement, SubmitEvent> = async (event) => {
    event.preventDefault();
    const action = props.confirm;
    if (!action || action.disabled || props.blockedReason || busy()) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    setError("");
    setBusy(true);
    try {
      const result = await action.run(values, form);
      if (disposed || result === false) return;
    } catch (cause) {
      if (!disposed) setError(action.errorMessage?.(cause) || "Could not complete this action. Try again.");
      return;
    } finally {
      if (!disposed) setBusy(false);
    }
    setOpen(false);
    action.onSuccess?.();
  };

  return <Dialog open={open()} onOpenChange={changeOpen}>
    <Show when={!props.trigger.hidden}>
      <Dialog.Trigger class="ui-action" data-variant={props.trigger.variant ?? "secondary"} data-size="medium"
        data-wide={props.trigger.wide || undefined} aria-label={props.trigger.ariaLabel} disabled={props.trigger.disabled}>
        {props.trigger.label}
      </Dialog.Trigger>
    </Show>
    <Dialog.Content class="ui-confirmation-dialog"
      onOpenAutoFocus={(event) => {
        if (!cancel) return;
        event.preventDefault();
        cancel.focus();
      }}
      onEscapeKeyDown={(event) => { if (busy()) event.preventDefault(); }}
      onInteractOutside={(event) => { if (busy()) event.preventDefault(); }}>
      <Dialog.Title>{props.title}</Dialog.Title>
      <Dialog.Description>{props.description}</Dialog.Description>
      <form class="ui-confirmation-form" onSubmit={submit} autocomplete="off">
        <fieldset class="ui-confirmation-fields" disabled={busy() || Boolean(props.blockedReason)}>
          {props.children}
        </fieldset>
        <Show when={props.blockedReason || error()}>
          <p class="ui-field-error" role="alert">{props.blockedReason || error()}</p>
        </Show>
        <div class="ui-confirmation-actions">
          <Dialog.Close ref={(element: HTMLButtonElement) => { cancel = element; }} type="button" class="ui-action" data-variant={props.cancelVariant ?? "tertiary"}
            data-size="medium" disabled={busy()}>{props.cancelLabel ?? "Cancel"}</Dialog.Close>
          <Show when={props.confirm}>{(confirm) =>
            <ActionButton variant={confirm().variant ?? "danger"} type="submit" disabled={confirm().disabled || Boolean(props.blockedReason)}
              busy={busy()} busyLabel={confirm().busyLabel}>{confirm().label}</ActionButton>
          }</Show>
        </div>
      </form>
    </Dialog.Content>
  </Dialog>;
}
