import { For } from "solid-js";
import preview from "../../.storybook/preview";
import { Surface, Text } from "../ui";

const semanticColors = [
  ["Canvas", "--color-bg-canvas"],
  ["Surface", "--color-bg-surface"],
  ["Subtle", "--color-bg-subtle"],
  ["Raised", "--color-bg-raised"],
  ["Primary text", "--color-fg-primary"],
  ["Secondary text", "--color-fg-secondary"],
  ["Brand", "--color-bg-brand-solid"],
  ["Selection", "--color-bg-selected"],
  ["Focus", "--color-stroke-focus"],
] as const;

const meta = preview.meta({
  title: "Foundations/Tokens",
});

export const SemanticColorRoles = meta.story({
  render: () => <div class="catalog-grid">
    <For each={semanticColors}>{([label, token]) =>
      <Surface bordered padding="compact">
        <div aria-hidden="true" style={{ "block-size": "4rem", "border-radius": "var(--component-control-radius)", background: `var(${token})`, border: "1px solid var(--color-stroke-subtle)" }} />
        <Text as="strong" role="label">{label}</Text>
        <Text role="code" tone="secondary">{token}</Text>
      </Surface>
    }</For>
  </div>,
});

export const Typography = meta.story({
  render: () => <div class="catalog-stack">
    <Text role="screen">Design systems make product work legible</Text>
    <Text role="section">One hierarchy, every operational state</Text>
    <Text>Body text keeps implementation conversations comfortable to read at a restrained measure.</Text>
    <Text role="label">Compact labels support dense issue scanning</Text>
    <Text role="meta" tone="secondary">Updated 4 minutes ago · 12 review events</Text>
    <Text role="code">sha256:8fd31d9c7bdb4d13a83079a4a61c4d74</Text>
  </div>,
});

export const CurrentBrandLayer = meta.story({
  render: () => <Surface bordered>
    <Text role="section">Pine and graphite · inherited default</Text>
    <Text tone="secondary">This catalog preserves the current product palette without treating it as a newly approved brand decision. Semantic and component APIs remain independent from these scale values.</Text>
  </Surface>,
});
