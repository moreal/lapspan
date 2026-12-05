import { For } from "solid-js";
import { expect } from "storybook/test";
import preview from "../../.storybook/preview";
import { catalogIssue } from "../fixtures/catalog";
import { ActionLink } from "../ui";
import { Collection } from "./collection";
import { IssueRow } from "./issue-row";

const issues = Array.from({ length: 18 }, (_, index) => ({
  ...catalogIssue,
  id: `${catalogIssue.id}-${index + 1}`,
  issue_key: `PIK-${142 - index}`,
  title: index === 2 ? `${catalogIssue.title} /nix/store/3p5jv2as54j0pjmxf0k9v4xj8r4xw6g8-pika-pi-design-catalog` : catalogIssue.title,
}));

const meta = preview.meta({
  title: "Patterns/Collection",
});

const renderPopulated = () => <Collection title="Issues" count={issues.length} description="Plan and follow repository work."
  actions={<ActionLink variant="primary" href="#new-issue">New issue</ActionLink>}>
  <div><For each={issues}>{(issue, index) => <IssueRow issue={issue} href={`#${issue.issue_key}`} updated={`${index() + 1}m ago`} />}</For></div>
</Collection>;

export const Populated = meta.story({
  render: renderPopulated,
  play: async ({ canvas, userEvent }) => {
    await userEvent.tab();
    await expect(canvas.getByRole("link", { name: "New issue" })).toHaveFocus();
    await userEvent.tab();
    await expect(canvas.getAllByRole("link")[1]).toHaveFocus();
  },
});

export const Loading = meta.story({ render: () => <Collection title="Issues" state={{ kind: "loading" }}><span /></Collection> });
export const Empty = meta.story({ render: () => <Collection title="Issues" count={0} state={{ kind: "empty", label: "No issues yet" }}
  emptyAction={<ActionLink variant="primary" href="#new">Create issue</ActionLink>}><span /></Collection> });
export const Error = meta.story({ render: () => <Collection title="Issues" state={{ kind: "error", label: "Check the Central connection and try again." }}><span /></Collection> });
export const StaleRefreshError = meta.story({ render: () => <Collection title="Issues" count={1} state={{ kind: "error", label: "Refresh failed. Showing the last known issues.", stale: true }}>
  <IssueRow issue={catalogIssue} href="#PIK-142" />
</Collection> });

export const NarrowLongData = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false } },
  render: renderPopulated,
});
