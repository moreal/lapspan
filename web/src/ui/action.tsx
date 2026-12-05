import { splitProps, type JSX } from "solid-js";
import { actionClass, type ActionSize, type ActionVariant } from "./action-model";

type ActionOptions = {
  variant?: ActionVariant;
  size?: ActionSize;
  wide?: boolean;
  class?: string;
};

export type ActionButtonProps = Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "class" | "disabled" | "onClick"> & ActionOptions & {
  disabled?: boolean;
  busy?: boolean;
  busyLabel?: string;
  onClick?: JSX.EventHandler<HTMLButtonElement, MouseEvent>;
};

export function ActionButton(props: ActionButtonProps) {
  const [local, rest] = splitProps(props, [
    "variant", "size", "wide", "class", "disabled", "busy", "busyLabel", "children", "type", "onClick",
  ]);
  return <button {...rest}
    type={local.type ?? "button"}
    class={actionClass(local.class)}
    data-variant={local.variant ?? "secondary"}
    data-size={local.size ?? "medium"}
    data-wide={local.wide || undefined}
    disabled={local.disabled}
    aria-disabled={local.disabled || local.busy || undefined}
    aria-busy={local.busy || undefined}
    onClick={(event) => {
      if (local.busy) {
        event.preventDefault();
        return;
      }
      local.onClick?.(event);
    }}>
    {local.busy && local.busyLabel ? local.busyLabel : local.children}
  </button>;
}

export type ActionLinkProps = Omit<JSX.AnchorHTMLAttributes<HTMLAnchorElement>, "class"> & ActionOptions;

export function ActionLink(props: ActionLinkProps) {
  const [local, rest] = splitProps(props, ["variant", "size", "wide", "class", "children"]);
  return <a {...rest}
    class={actionClass(local.class)}
    data-variant={local.variant ?? "secondary"}
    data-size={local.size ?? "medium"}
    data-wide={local.wide || undefined}>
    {local.children}
  </a>;
}
