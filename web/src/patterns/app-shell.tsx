import { For, Show, type JSX } from "solid-js";
import { BrandMark, productName } from "../brand-mark";
import { ActionButton, ActionLink } from "../ui/action";

type NavigationLink = {
  label: string;
  href: string;
  current?: boolean;
  badge?: string;
  ariaLabel?: string;
  onClick?: JSX.EventHandler<HTMLAnchorElement, MouseEvent>;
};

export type AppShellNavigationGroup = {
  label: string;
  items: readonly (NavigationLink & { children?: readonly NavigationLink[] })[];
};

function NavigationItem(props: { item: NavigationLink }) {
  return <a href={props.item.href} aria-current={props.item.current ? "page" : undefined}
    aria-label={props.item.ariaLabel} onClick={props.item.onClick}>
    <span>{props.item.label}</span>
    <Show when={props.item.badge}><span class="pattern-app-nav-badge" aria-hidden="true">{props.item.badge}</span></Show>
  </a>;
}

export function AppShell(props: {
  brandHref?: string;
  brandOnClick?: JSX.EventHandler<HTMLAnchorElement, MouseEvent>;
  primaryAction?: { label: string; href: string; current?: boolean; onClick?: JSX.EventHandler<HTMLAnchorElement, MouseEvent> };
  navigation: readonly AppShellNavigationGroup[];
  account?: JSX.Element;
  utility?: JSX.Element;
  navigationExtra?: JSX.Element;
  menuOpen?: boolean;
  onMenuToggle?: () => void;
  mainClass?: string;
  children: JSX.Element;
}) {
  return <div class="pattern-app-shell">
    <a class="skip-link" href="#main-content">Skip to content</a>
    <aside class="pattern-app-sidebar" aria-label="Workspace navigation" data-menu-open={props.menuOpen || undefined}>
      <a class="pattern-app-brand" href={props.brandHref ?? "/"} onClick={props.brandOnClick}>
        <BrandMark /><strong>{productName}</strong>
      </a>
      <ActionButton class="pattern-app-menu-toggle" variant="tertiary" aria-controls="pattern-app-sidebar-body"
        aria-expanded={props.menuOpen} onClick={props.onMenuToggle}>Workspace menu</ActionButton>
      <div class="pattern-app-sidebar-body" id="pattern-app-sidebar-body">
        <Show when={props.primaryAction}>{(action) =>
          <ActionLink variant="primary" href={action().href} aria-current={action().current ? "page" : undefined}
            onClick={action().onClick}>{action().label}</ActionLink>
        }</Show>
        {props.utility}
        <nav class="pattern-app-navigation" aria-label="Workspace">
          <For each={props.navigation}>{(group) =>
            <div class="pattern-app-nav-group" role="group" aria-label={group.label}>
              <span class="pattern-app-nav-label">{group.label}</span>
              <For each={group.items}>{(item) =>
                <Show when={item.children?.length} fallback={<NavigationItem item={item} />}>
                  <div class="pattern-app-branch" role="group" aria-label={item.label}>
                    <NavigationItem item={item} />
                    <div class="pattern-app-children">
                      <For each={item.children}>{(child) => <NavigationItem item={child} />}</For>
                    </div>
                  </div>
                </Show>
              }</For>
            </div>
          }</For>
        </nav>
        {props.navigationExtra}
        <Show when={props.account}><div class="pattern-app-account">{props.account}</div></Show>
      </div>
    </aside>
    <main id="main-content" class={props.mainClass ? `pattern-app-main ${props.mainClass}` : "pattern-app-main"} tabindex={-1}>{props.children}</main>
  </div>;
}
