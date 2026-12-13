import { expect, within } from "storybook/test";
import preview from "../../.storybook/preview";
import { Text } from "../ui";
import { AppShell, type AppShellNavigationGroup } from "./app-shell";

const catalogNavigation = [
  { label: "Work", items: [
    { label: "Issues", href: "#issues", current: true },
    { label: "Work inbox", href: "#inbox", badge: "3" },
    { label: "Notifications", href: "#notifications", badge: "12" },
  ] },
  { label: "Runtime", items: [
    { label: "Devices", href: "#devices" },
    { label: "Workers", href: "#workers" },
    { label: "Task groups", href: "#groups" },
  ] },
  { label: "Projects", items: [
    { label: "Orbit", href: "#orbit", children: [{ label: "Research", href: "#orbit-research" }] },
    { label: "Atlas", href: "#atlas" },
  ] },
] satisfies readonly AppShellNavigationGroup[];

const meta = preview.meta({
  title: "Patterns/App shell",
  parameters: { layout: "fullscreen" },
});

const renderShell = () => <AppShell navigation={catalogNavigation} primaryAction={{ label: "New issue", href: "#new" }}
  account={<span>mina@example.test</span>}>
  <div class="catalog-stack"><Text role="screen">Issues</Text><Text tone="secondary">Shared product content renders in the shell’s stable main region.</Text></div>
</AppShell>;

export const Desktop = meta.story({
  render: renderShell,
  play: async ({ canvas, userEvent }) => {
    await expect(canvas.getByRole("link", { name: /^Lapspan$/ })).toBeVisible();
    const projects = within(canvas.getByRole("group", { name: "Projects" }));
    const orbit = within(projects.getByRole("group", { name: "Orbit" }));
    await expect(orbit.getByRole("link", { name: "Research" })).toHaveAttribute("href", "#orbit-research");
    await expect(orbit.queryByRole("link", { name: "Atlas" })).toBeNull();
    await userEvent.tab();
    await expect(canvas.getByRole("link", { name: "Skip to content" })).toHaveFocus();
    await expect(canvas.getByRole("main")).toHaveAttribute("tabindex", "-1");
  },
});

export const DarkSidebar = meta.story({
  globals: { theme: "dark" },
  render: renderShell,
  play: async ({ canvas, userEvent }) => {
    const action = canvas.getByRole("link", { name: "New issue" });
    const reference = document.createElement("span");
    reference.style.color = "var(--color-fg-on-brand)";
    action.append(reference);
    try {
      await expect(getComputedStyle(action).color).toBe(getComputedStyle(reference).color);
      await userEvent.hover(action);
      await expect(getComputedStyle(action).color).toBe(getComputedStyle(reference).color);
    } finally {
      reference.remove();
    }
  },
});

export const Mobile320 = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false } },
  render: renderShell,
  play: async ({ canvas }) => {
    await expect(canvas.getByRole("link", { name: /^Lapspan$/ })).toBeVisible();
  },
});

export const Tablet768 = meta.story({
  globals: { viewport: { value: "tablet768", isRotated: false } },
  render: renderShell,
});
