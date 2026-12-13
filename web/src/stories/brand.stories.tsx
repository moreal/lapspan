import { For } from "solid-js";
import { expect } from "storybook/test";
import preview from "../../.storybook/preview";
import { BrandMark, productName } from "../brand-mark";
import favicon from "../lapspan.svg?inline";
import { Surface, Text } from "../ui";

const meta = preview.meta({ title: "Foundations/Brand", component: BrandMark });

export const Lapspan = meta.story({
  render: () => <div class="catalog-stack">
    <Text role="section">{productName}</Text>
    <div class="catalog-grid">
      <For each={["light", "dark"]}>{theme => <div data-theme={theme}>
        <Surface bordered padding="spacious">
          <div class="catalog-stack">
            <div class="pattern-app-brand"><BrandMark /><strong>{productName}</strong></div>
            <div class="catalog-row">
              <img width="16" height="16" alt="" src={favicon} />
              <Text tone="secondary" role="meta">Browser tab</Text>
            </div>
          </div>
        </Surface>
      </div>}</For>
    </div>
  </div>,
  play: async ({ canvasElement }) => {
    const marks = [...canvasElement.querySelectorAll(".brand-mark")];
    await expect(marks).toHaveLength(2);
    for (const mark of marks) {
      await expect(mark).toHaveAttribute("aria-hidden", "true");
      await expect(getComputedStyle(mark).maskImage).not.toBe("none");
    }
    await expect(getComputedStyle(marks[0]).backgroundColor).not.toBe(getComputedStyle(marks[1]).backgroundColor);
    for (const icon of canvasElement.querySelectorAll("img")) await icon.decode();
  },
});
