import { createEffect, For, Show } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import type { WorkspaceTask } from "./central-api";
import { implementationLink, reviewLink } from "./central-routes";
import { StatusLabel } from "./data-table";
import { taskStatus } from "./next-step";

export function WorkspaceTaskList(props: {
  tasks: WorkspaceTask[];
  showIssue?: boolean;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const [snapshot, setSnapshot] = createStore({ tasks: props.tasks });
  createEffect(() => setSnapshot("tasks", reconcile(props.tasks)));
  return <ul class="work-inbox-list">
    <For each={snapshot.tasks}>{(task) => {
      const link = () => (task.kind === "review" ? reviewLink : implementationLink)(task.project, task.issueId, task.id);
      return <li>
        <a class="work-inbox-entry" href={link()} onClick={(event) => props.onFollow(event, link())}>
          <span><strong class="task-preview">{task.outcome}</strong><Show when={props.showIssue}><small>{task.projectName} / {task.issueTitle}</small></Show></span>
          <span class="work-inbox-meta">
            <span>{task.kind === "implementation" ? "Implementation" : "Review"}</span>
            <StatusLabel {...taskStatus(task)} />
          </span>
        </a>
      </li>;
    }}</For>
  </ul>;
}
