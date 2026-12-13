import { createUniqueId, For, Show, type JSX } from "solid-js";

export type PanelTab<Id extends string = string> = {
  id: Id;
  label: string;
};

type PanelProps<Id extends string> = Pick<JSX.IntrinsicElements["div"], "children" | "class" | "ref"> & {
  value: Id;
};

export type PanelTabsProps<Id extends string> = {
  items: readonly PanelTab<Id>[];
  value: NoInfer<Id>;
  onChange: (value: NoInfer<Id>) => void;
  compact: boolean;
  label: string;
  class?: string;
  listClass?: string;
  hidden?: boolean;
  children: (Panel: (props: PanelProps<NoInfer<Id>>) => JSX.Element) => JSX.Element;
};

export function PanelTabs<Id extends string>(props: PanelTabsProps<Id>) {
  const id = createUniqueId();
  const tabId = (value: Id) => `${id}-tab-${value}`;
  const panelId = (value: Id) => `${id}-panel-${value}`;
  const selected = (value: Id) => props.value === value;

  function Panel(panel: PanelProps<Id>) {
    return <div ref={panel.ref} class={panel.class} id={panelId(panel.value)}
      role={props.compact ? "tabpanel" : "region"}
      aria-labelledby={props.compact ? tabId(panel.value) : undefined}
      aria-label={props.compact ? undefined : props.items.find((item) => item.id === panel.value)?.label}
      hidden={props.compact && !selected(panel.value)}>{panel.children}</div>;
  }

  function move(event: KeyboardEvent & { currentTarget: HTMLButtonElement }, index: number) {
    const items = props.items;
    let next: PanelTab<Id>;
    switch (event.key) {
      case "ArrowLeft": next = items[(index + items.length - 1) % items.length]; break;
      case "ArrowRight": next = items[(index + 1) % items.length]; break;
      case "Home": next = items[0]; break;
      case "End": next = items[items.length - 1]; break;
      default: return;
    }
    event.preventDefault();
    props.onChange(next.id);
    event.currentTarget.ownerDocument.getElementById(tabId(next.id))?.focus();
  }

  return <div class={props.class} data-compact={props.compact || undefined} hidden={props.hidden}>
    <Show when={props.compact}>
      <div class={props.listClass ? `ui-tabs-list ${props.listClass}` : "ui-tabs-list"} role="tablist" aria-label={props.label}>
        <For each={props.items}>{(item, index) => <button type="button" class="ui-tabs-trigger" role="tab"
          id={tabId(item.id)} aria-selected={selected(item.id)} data-selected={selected(item.id) || undefined}
          aria-controls={panelId(item.id)} tabIndex={selected(item.id) ? 0 : -1}
          onClick={() => props.onChange(item.id)} onKeyDown={(event) => move(event, index())}>{item.label}</button>}</For>
      </div>
    </Show>
    {props.children(Panel)}
  </div>;
}
