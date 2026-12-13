import { createSignal } from "solid-js";
import { expect } from "storybook/test";
import preview from "../../.storybook/preview";
import { RouteTabs } from "./route-tabs";
import { Tabs } from "./tabs";

const meta = preview.meta({
  title: "Components/Tabs",
});

export const KeyboardNavigation = meta.story({
  render: () => <Tabs defaultValue="overview">
    <Tabs.List aria-label="Issue sections">
      <Tabs.Trigger value="overview">Overview</Tabs.Trigger>
      <Tabs.Trigger value="implementation">Implementation</Tabs.Trigger>
      <Tabs.Trigger value="reviews">Reviews</Tabs.Trigger>
    </Tabs.List>
    <Tabs.Content value="overview">Issue context and properties</Tabs.Content>
    <Tabs.Content value="implementation">Implementation conversation</Tabs.Content>
    <Tabs.Content value="reviews">Review evidence and findings</Tabs.Content>
  </Tabs>,
  play: async ({ canvas, userEvent }) => {
    const overview = canvas.getByRole("tab", { name: "Overview" });
    const implementation = canvas.getByRole("tab", { name: "Implementation" });
    overview.focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect(implementation).toHaveFocus();
    await expect(implementation).toHaveAttribute("aria-selected", "true");
    await expect(getComputedStyle(implementation).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
    await expect(getComputedStyle(implementation).borderBottomWidth).toBe("0px");
  },
});

const sections = [
  { id: "overview", label: "Overview" },
  { id: "implementation", label: "Implementation" },
  { id: "reviews", label: "Reviews" },
] as const;

export const LinkNavigation = meta.story({
  render: () => {
    const [current, setCurrent] = createSignal<(typeof sections)[number]["id"]>("implementation");
    return <RouteTabs label="Issue sections" items={sections} current={current()} href={(id) => `#${id}`}
      onFollow={(event, href) => {
        event.preventDefault();
        const target = sections.find((item) => `#${item.id}` === href);
        if (target) setCurrent(target.id);
      }} />;
  },
  play: async ({ canvas, userEvent }) => {
    const nav = canvas.getByRole("navigation", { name: "Issue sections" });
    const overview = canvas.getByRole("link", { name: "Overview" });
    const implementation = canvas.getByRole("link", { name: "Implementation" });
    const reviews = canvas.getByRole("link", { name: "Reviews" });
    await expect(implementation).toHaveAttribute("aria-current", "page");
    await expect(reviews).toHaveAttribute("href", "#reviews");
    await expect(getComputedStyle(implementation).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
    await expect(getComputedStyle(implementation).textDecorationLine).toBe("none");
    await expect(nav.querySelectorAll("[aria-current]")).toHaveLength(1);

    for (const input of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      let intercepted: boolean | undefined;
      window.addEventListener("click", (event) => {
        intercepted = event.defaultPrevented;
        event.preventDefault();
      }, { once: true });
      reviews.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...input }));
      await expect(intercepted).toBe(false);
      await expect(implementation).toHaveAttribute("aria-current", "page");
    }

    overview.focus();
    await userEvent.tab();
    await expect(implementation).toHaveFocus();
    await expect(getComputedStyle(implementation).outlineStyle).toBe("solid");
    await userEvent.tab();
    await expect(reviews).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect(reviews).toHaveAttribute("aria-current", "page");
    await expect(implementation).not.toHaveAttribute("aria-current");
  },
});

const longRoutes = [
  ...sections,
  { id: "history", label: "Implementation and review history" },
  { id: "notes", label: "Release notes and acceptance evidence" },
] as const;

export const OverflowingRouteLinks = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false }, theme: "dark" },
  render: () => <div style={{ "max-inline-size": "16rem" }}>
    <RouteTabs label="Issue sections" items={longRoutes} current="notes" href={(id) => `#${id}`} />
  </div>,
  play: async ({ canvas, userEvent }) => {
    const nav = canvas.getByRole("navigation", { name: "Issue sections" });
    const overview = canvas.getByRole("link", { name: "Overview" });
    const history = canvas.getByRole("link", { name: "Implementation and review history" });
    const notes = canvas.getByRole("link", { name: "Release notes and acceptance evidence" });
    await expect(nav.scrollWidth).toBeGreaterThan(nav.clientWidth);
    await expect(document.documentElement.scrollWidth).toBe(document.documentElement.clientWidth);
    await expect(notes.getBoundingClientRect().right).toBeLessThanOrEqual(nav.getBoundingClientRect().right);
    overview.focus();
    await expect(overview.getBoundingClientRect().left).toBeGreaterThanOrEqual(nav.getBoundingClientRect().left);
    history.focus();
    await userEvent.tab();
    await expect(notes).toHaveFocus();
    await expect(getComputedStyle(notes).outlineStyle).toBe("solid");
    await expect(notes.getBoundingClientRect().right).toBeLessThanOrEqual(nav.getBoundingClientRect().right);
  },
});
