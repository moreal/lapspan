import { For } from "solid-js";
import preview from "../../.storybook/preview";
import { catalogIssue } from "../fixtures/catalog";
import { IssueRow } from "../patterns";
import { ActionLink } from "../ui";
import { RouteTabs } from "../ui/route-tabs";
import { IssueCollectionScreen } from "./issue-collection-screen";

const fixtures = Array.from({ length: 24 }, (_, index) => ({ ...catalogIssue, id: `${catalogIssue.id}-${index}`, issue_key: `LAP-${142 - index}` }));
const views = [
  { id: "list", label: "List" },
  { id: "board", label: "Board" },
  { id: "archive", label: "Archive" },
] as const;

const meta = preview.meta({ title: "Screens/Issues" });

const renderPopulated = () => <IssueCollectionScreen title="Lapspan" count={fixtures.length} description="Issues"
  actions={<ActionLink variant="primary" href="#new">New issue</ActionLink>}
  navigation={<RouteTabs label="Issue views" items={views} current="list" href={(id) => `#${id}`} />}>
  <For each={fixtures}>{(issue) => <IssueRow issue={issue} href={`#${issue.issue_key}`} updated="4m ago" />}</For>
</IssueCollectionScreen>;

export const Populated = meta.story({ render: renderPopulated });
export const Loading = meta.story({ render: () => <IssueCollectionScreen title="Lapspan" description="Issues" state={{ kind: "loading" }}><span /></IssueCollectionScreen> });
export const Empty = meta.story({ render: () => <IssueCollectionScreen title="Lapspan" count={0} state={{ kind: "empty", label: "No issues yet" }} stateAction={<ActionLink href="#new" variant="primary">Create issue</ActionLink>}><span /></IssueCollectionScreen> });
export const Error = meta.story({ render: () => <IssueCollectionScreen title="Lapspan" state={{ kind: "error", label: "Check the connection and try again." }}><span /></IssueCollectionScreen> });
export const Mobile320Long = meta.story({ globals: { viewport: { value: "mobile320", isRotated: false } }, render: renderPopulated });
export const Desktop1440Dark = meta.story({ globals: { viewport: { value: "desktop1440", isRotated: false }, theme: "dark" }, render: renderPopulated });
