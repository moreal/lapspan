import { budgetLink, insightsLink, taskGroupsLink, workViews, type InsightsView, type WorkView } from "./central-routes";
import { RouteTabs } from "./ui/route-tabs";

type Follow = (event: MouseEvent, path: string) => void;
type ProjectTaskView = InsightsView | "budget";
type WorkspaceTaskView = WorkView | "groups";

const projectViews: { id: ProjectTaskView; label: string }[] = [
  { id: "runs", label: "All tasks" },
  { id: "features", label: "By feature" },
  { id: "costs", label: "Costs" },
  { id: "budget", label: "Budget" },
];

const workspaceViews: { id: WorkspaceTaskView; label: string }[] = [
  { id: "attention", label: "Needs attention" },
  { id: "queued", label: "Queued" },
  { id: "all", label: "All tasks" },
  { id: "groups", label: "Groups" },
];

export function ProjectTaskTabs(props: { project: string; current: ProjectTaskView; onFollow: Follow }) {
  return <RouteTabs label="Task views" items={projectViews} current={props.current} onFollow={props.onFollow}
    href={(view) => view === "budget" ? budgetLink(props.project) : insightsLink(props.project, view)} />;
}

export function WorkspaceTaskTabs(props: { current: WorkspaceTaskView; href?: (view: WorkView) => string; onFollow: Follow }) {
  return <RouteTabs class="work-inbox-nav" label="Task views" items={workspaceViews} current={props.current} onFollow={props.onFollow}
    href={(view) => view === "groups" ? taskGroupsLink : props.href?.(view) ?? workViews[view]} />;
}
