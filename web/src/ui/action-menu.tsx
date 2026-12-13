import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { For, type JSX } from "solid-js";
import { actionClass } from "./action-model";

export type ActionMenuItem =
  | { label: string; href: string; onClick?: JSX.EventHandler<HTMLAnchorElement, MouseEvent> }
  | { label: string; onSelect: () => void; disabled?: boolean };

export type ActionMenuProps = {
  label: string;
  ariaLabel?: string;
  items: readonly ActionMenuItem[];
  ref?: (trigger: HTMLButtonElement) => void;
};

export function ActionMenu(props: ActionMenuProps) {
  return <DropdownMenu placement="bottom-end" gutter={6} overflowPadding={8} flip slide fitViewport modal={false}>
    <DropdownMenu.Trigger type="button" class={actionClass("ui-action-menu-trigger")} data-variant="secondary"
      data-size="medium" ref={props.ref} aria-label={props.ariaLabel} disabled={!props.items.length}>
      {props.label}<span aria-hidden="true" class="ui-action-menu-chevron" />
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content class="ui-action-menu" aria-label={props.ariaLabel ?? props.label}>
        <For each={props.items}>{item => "href" in item
          ? <DropdownMenu.Item as="a" class="ui-action-menu-item" href={item.href} textValue={item.label}
              onClick={item.onClick} onKeyDown={event => {
                if (event.key === " " && !event.repeat) {
                  event.preventDefault();
                  event.currentTarget.click();
                }
              }}>{item.label}</DropdownMenu.Item>
          : <DropdownMenu.Item class="ui-action-menu-item" textValue={item.label} disabled={item.disabled}
              onSelect={item.onSelect}>{item.label}</DropdownMenu.Item>
        }</For>
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu>;
}
