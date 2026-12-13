import { createEffect, createMemo, For } from "solid-js";

export interface RouteTab<Id extends string = string> {
  id: Id;
  label: string;
}

export interface RouteTabsProps<Id extends string> {
  label: string;
  items: readonly RouteTab<Id>[];
  current: NoInfer<Id>;
  href: (id: NoInfer<Id>) => string;
  onFollow?: (event: MouseEvent, href: string) => void;
  class?: string;
  variant?: "segmented" | "underline";
}

function revealLink(nav: HTMLElement, target: HTMLElement) {
  const bounds = nav.getBoundingClientRect();
  const link = target.getBoundingClientRect();
  const left = bounds.left + nav.clientLeft;
  const right = left + nav.clientWidth;
  if (link.left < left) nav.scrollBy({ left: link.left - left });
  else if (link.right > right) nav.scrollBy({ left: link.right - right });
}

export function RouteTabs<Id extends string>(props: RouteTabsProps<Id>) {
  let nav!: HTMLElement;
  const currentIndex = createMemo(() => props.items.findIndex((item) => item.id === props.current));
  createEffect(() => {
    const current = nav.children.item(currentIndex());
    if (current instanceof HTMLElement) revealLink(nav, current);
  });

  return <nav ref={nav} data-variant={props.variant} class={props.class ? `ui-route-tabs ${props.class}` : "ui-route-tabs"} aria-label={props.label}>
    <For each={props.items}>{(item, index) => <a href={props.href(item.id)} aria-current={index() === currentIndex() ? "page" : undefined}
      onFocus={(event) => revealLink(nav, event.currentTarget)}
      onClick={(event) => {
        if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const href = event.currentTarget.getAttribute("href");
        if (href !== null) props.onFollow?.(event, href);
      }}>{item.label}</a>}</For>
  </nav>;
}
