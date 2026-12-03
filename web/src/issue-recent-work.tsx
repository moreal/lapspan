import { createResource, onCleanup, Show } from "solid-js";
import { errorMessage } from "./api";
import type { CentralClient, WorkspaceTask } from "./central-api";
import { issueSectionLink } from "./central-routes";
import { WorkspaceTaskList } from "./workspace-task-list";

export function IssueRecentWork(props: {
  active: boolean;
  client: CentralClient;
  project: string;
  issue: string;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const [result, { refetch }] = createResource<{ tasks?: WorkspaceTask[]; error?: string }, boolean>(
    () => props.active,
    async (_, { value }) => {
      try {
        const { tasks } = await props.client.workspaceTasks({ project: props.project, issue: props.issue, limit: 4 }, false);
        return { tasks };
      } catch (cause) {
        return { tasks: value?.tasks, error: errorMessage(cause, "Could not load recent work.") };
      }
    },
  );
  const refresh = () => {
    if (props.active && !document.hidden && !result.loading) void refetch();
  };
  const timer = window.setInterval(refresh, 5_000);
  document.addEventListener("visibilitychange", refresh);
  onCleanup(() => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", refresh);
  });

  const implementation = () => issueSectionLink(props.project, props.issue, "implementation");
  return <section class="card issue-detail issue-recent-work" aria-labelledby="issue-recent-work">
    <h2 id="issue-recent-work">Recent work</h2>
    <Show when={result()?.error}>{(error) =>
      <p class="error" role="alert">{error()} <button type="button" onClick={() => void refetch()}>Retry</button></p>
    }</Show>
    <Show when={!result() && result.loading}><p role="status" class="muted">Loading recent work…</p></Show>
    <Show when={result()?.tasks}>{(tasks) =>
      <Show when={tasks().length} fallback={
        <p class="muted">No tasks yet. <a href={implementation()} onClick={(event) => props.onFollow(event, implementation())}>Start an implementation</a>.</p>
      }>
        <WorkspaceTaskList tasks={tasks()} onFollow={props.onFollow} />
      </Show>
    }</Show>
  </section>;
}
