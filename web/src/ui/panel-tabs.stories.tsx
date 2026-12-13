import { createSignal } from "solid-js";
import { expect } from "storybook/test";
import preview from "../../.storybook/preview";
import { PanelTabs } from "./panel-tabs";

const items = [
  { id: "draft", label: "Draft" },
  { id: "notes", label: "Notes" },
  { id: "history", label: "History" },
] as const;

const meta = preview.meta({
  title: "Components/Panel Tabs",
});

export const ResponsivePanels = meta.story({
  render: () => {
    const [compact, setCompact] = createSignal(true);
    const [value, setValue] = createSignal<typeof items[number]["id"]>("draft");
    return <>
      <button type="button" onClick={() => setCompact(!compact())}>{compact() ? "Expand panels" : "Collapse panels"}</button>
      <PanelTabs items={items} compact={compact()} label="Writing panels" value={value()} onChange={setValue}>
        {(Panel) => <>
          <Panel value="draft"><textarea aria-label="Draft text" /></Panel>
          <Panel value="notes"><p>Notes about the draft</p></Panel>
          <Panel value="history"><p>Earlier revisions</p></Panel>
        </>}
      </PanelTabs>
    </>;
  },
  play: async ({ canvas, userEvent }) => {
    const draftTab = canvas.getByRole("tab", { name: "Draft" });
    const notesTab = canvas.getByRole("tab", { name: "Notes" });
    const historyTab = canvas.getByRole("tab", { name: "History" });
    const draftPanel = canvas.getByRole("tabpanel", { name: "Draft" });
    const draft = canvas.getByRole("textbox", { name: "Draft text" });
    await expect(draftTab).toHaveAttribute("aria-controls", draftPanel.id);
    await expect(draftPanel).toHaveAttribute("aria-labelledby", draftTab.id);
    await expect(notesTab).toHaveAttribute("tabindex", "-1");
    await userEvent.type(draft, "Work in progress");

    draftTab.focus();
    await userEvent.keyboard("{ArrowLeft}");
    await expect(historyTab).toHaveFocus();
    await expect(historyTab).toHaveAttribute("aria-selected", "true");
    await expect(draftPanel).toHaveAttribute("hidden");
    await userEvent.keyboard("{ArrowRight}");
    await expect(draftTab).toHaveFocus();
    await userEvent.keyboard("{End}");
    await expect(historyTab).toHaveFocus();
    await userEvent.keyboard("{Home}");
    await expect(draftTab).toHaveFocus();
    await userEvent.click(notesTab);
    await expect(notesTab).toHaveAttribute("tabindex", "0");
    await expect(canvas.getByRole("tabpanel", { name: "Notes" })).toBeVisible();

    await userEvent.click(canvas.getByRole("button", { name: "Expand panels" }));
    await expect(canvas.queryByRole("tablist")).toBeNull();
    await expect(canvas.getByRole("region", { name: "Draft" })).toBe(draftPanel);
    await expect(canvas.getByRole("region", { name: "Notes" })).toBeVisible();
    await expect(canvas.getByRole("region", { name: "History" })).toBeVisible();
    await expect(draft).toHaveValue("Work in progress");

    await userEvent.click(canvas.getByRole("button", { name: "Collapse panels" }));
    await expect(canvas.getByRole("tab", { name: "Notes" })).toHaveAttribute("aria-selected", "true");
    await expect(canvas.getByRole("tabpanel", { name: "Notes" })).toBeVisible();
    await expect(draftPanel).toHaveAttribute("hidden");
  },
});
