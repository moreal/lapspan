import preview from "../../.storybook/preview";
import { catalogConversation, catalogIssue } from "../fixtures/catalog";
import { Surface, Text } from "../ui";
import { Conversation } from "./conversation";
import { IssueRow } from "./issue-row";

const meta = preview.meta({
  title: "Patterns/Decisions/Adopted experiments",
});

export const IssueRowDensity = meta.story({
  render: () => <div class="catalog-grid">
    <Surface bordered padding="compact"><Text role="label">40 px desktop row · 44 px touch target</Text><IssueRow issue={catalogIssue} href="#density" /></Surface>
    <Text tone="secondary">Adopted after comparing 36, 40, and 44 px rows: 40 px preserves scanning density while the interactive target remains 44 px.</Text>
  </div>,
});

export const SidebarWidth = meta.story({
  parameters: { layout: "fullscreen" },
  globals: { viewport: { value: "tablet768", isRotated: false } },
  render: () => <Surface bordered>
    <Text role="section">224 px sidebar</Text>
    <Text tone="secondary">Adopted after comparing 208, 224, and 240 px at 768 and 1440 px. It keeps ordinary runtime labels intact without taking unnecessary table width.</Text>
    <Text role="code">--component-sidebar-width</Text>
  </Surface>,
});

export const ConversationToolLayout = meta.story({
  render: () => <div class="catalog-stack">
    <Text role="section">Integrated expandable tool timeline</Text>
    <Text tone="secondary">Adopted over always-expanded output and nested cards because message order stays readable while long tool evidence remains available on demand.</Text>
    <Conversation label="Expandable timeline conversation" entries={catalogConversation} />
  </div>,
});

export const Elevation = meta.story({
  render: () => <div class="catalog-grid">
    <Surface bordered><Text role="label">Borders + canvas contrast</Text><Text tone="secondary">Adopted for resting work; spacing and headings separate related content.</Text></Surface>
    <Surface variant="floating"><Text role="label">Floating shadow</Text><Text tone="secondary">Reserved for dialogs, menus, and content above the document.</Text></Surface>
  </div>,
});
