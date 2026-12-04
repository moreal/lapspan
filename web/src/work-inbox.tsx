import { createMemo, createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { errorMessage } from "./api";
import { taskStates, type CentralClient, type TaskPage, type WorkspaceTask, type WorkspaceTaskQuery } from "./central-api";
import { devicesLink, executorSetupLink, reviewWorkerSetupLink, workViews, type WorkView } from "./central-routes";
import { InboxTaskQuestion } from "./inbox-task-question";
import { WorkspaceTaskList, workspaceTaskStates } from "./workspace-task-list";

function taskKind(value: FormDataEntryValue | null): WorkspaceTaskQuery["kind"] {
  return value === "review" || value === "implementation" ? value : undefined;
}

function queryFromSearch(search: string, mode: WorkView): WorkspaceTaskQuery {
  const params = new URLSearchParams(search);
  return {
    project: params.get("project") || undefined,
    state: mode === "all" ? taskStates.find((state) => state === params.get("state")) : undefined,
    kind: taskKind(params.get("kind")),
    after: params.get("after") || undefined,
  };
}

function queryString(query: WorkspaceTaskQuery) {
  const params = new URLSearchParams();
  if (query.project) params.set("project", query.project);
  if (query.state) params.set("state", query.state);
  if (query.kind) params.set("kind", query.kind);
  if (query.after) params.set("after", query.after);
  return params.size ? `?${params}` : "";
}

type Loaded = { key: string; page?: TaskPage<WorkspaceTask>; error?: string };

const views = [
  { id: "attention", label: "Needs an answer" },
  { id: "queued", label: "Queued" },
  { id: "all", label: "All tasks" },
] satisfies { id: WorkView; label: string }[];

export function WorkInbox(props: {
  mode: WorkView;
  search: string;
  client: CentralClient;
  onFollow: (event: MouseEvent, path: string) => void;
  onFilterChange: (path: string) => void;
  onAnswered: () => void;
}) {
  const [answered, setAnswered] = createSignal("");
  let heading!: HTMLHeadingElement;
  const attention = () => props.mode === "attention";
  const queued = () => props.mode === "queued";
  const query = createMemo(() => queryFromSearch(props.search, props.mode));
  const key = createMemo(() => queryString(query()));
  const [result, { refetch }] = createResource<Loaded, string>(key, async (requested, { value }) => {
    try {
      const filters = query();
      const page = await props.client.workspaceTasks(queued() ? { ...filters, state: "queued" } : filters, attention());
      return { key: requested, page };
    }
    catch (cause) {
      return { key: requested, page: value?.key === requested ? value.page : undefined, error: errorMessage(cause, "Could not load work.") };
    }
  });
  const current = () => result()?.key === key() ? result() : undefined;
  const timer = window.setInterval(() => {
    if (!document.hidden && !result.loading) void refetch();
  }, 5_000);
  onCleanup(() => window.clearInterval(timer));

  function change(next: WorkspaceTaskQuery) {
    setAnswered("");
    props.onFilterChange(workViews[props.mode] + queryString(next));
  }

  const alternate = (view: WorkView) => workViews[view] + queryString({ project: query().project, kind: query().kind });
  const connection = createMemo(() => {
    const { project, kind } = query();
    if (!queued() || !project) return undefined;
    if (kind === "review") return { path: reviewWorkerSetupLink(project), label: "Configure review workers" };
    if (kind === "implementation") return { path: executorSetupLink(project), label: "Connect project executor" };
    return { path: devicesLink(project), label: "Devices and workers" };
  });
  return <>
    <header class="page-heading"><h1 tabindex={-1} ref={heading}>Work inbox</h1></header>
    <nav class="work-inbox-nav" aria-label="Work views">
      <For each={views}>{(view) => <a href={alternate(view.id)} aria-current={props.mode === view.id ? "page" : undefined}
        onClick={(event) => props.onFollow(event, alternate(view.id))}>{view.label}</a>}</For>
    </nav>
    <section class="card issue-detail work-inbox" aria-label={attention() ? "Tasks needing an answer" : queued() ? "Queued tasks" : "Workspace tasks"}>
      <form aria-label="Filter work" class="issue-filters" onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const project = form.get("project");
        const state = form.get("state");
        change({ project: typeof project === "string" ? project.trim() || undefined : undefined,
          state: props.mode === "all" ? taskStates.find((entry) => entry === state) : undefined, kind: taskKind(form.get("kind")) });
      }}>
        <label class="field">Project ID<input class="input" name="project" value={query().project ?? ""} maxlength={128} /></label>
        <label class="field">Task type<select class="input" name="kind" value={query().kind ?? ""}>
          <option value="">All types</option>
          <option value="implementation">Implementation</option>
          <option value="review">Review</option>
        </select></label>
        <Show when={props.mode === "all"}>
          <label class="field">Status<select class="input" name="state" value={query().state ?? ""}>
            <option value="">All states</option>
            <For each={taskStates}>{(state) => <option value={state}>{workspaceTaskStates[state]}</option>}</For>
          </select></label>
        </Show>
        <div><button class="review-action" type="submit">Apply filters</button></div>
      </form>
      <Show when={connection()}>{(link) =>
        <p><a href={link().path} onClick={(event) => props.onFollow(event, link().path)}>{link().label}</a></p>
      }</Show>
      <Show when={current()?.error}>{(error) => <p class="error" role="alert">{error()} <button type="button" onClick={() => void refetch()}>Retry</button></p>}</Show>
      <p class="work-inbox-feedback" role="status">{answered()}</p>
      <Show when={!current()?.page && result.loading}><p role="status" class="muted">Loading work…</p></Show>
      <Show when={current()?.page}>{(page) => <>
        <Show when={page().tasks.length > 0} fallback={<p class="muted">{attention() ? "No tasks need an answer." :
          queued() ? "No queued tasks match these filters." : "No tasks match these filters."}</p>}>
          <WorkspaceTaskList tasks={page().tasks} showIssue onFollow={props.onFollow}
            renderQuestion={attention() ? (task) => <InboxTaskQuestion client={props.client} task={task}
              onAnswered={(hadFocus) => {
                if (hadFocus) heading.focus();
                setAnswered("Answer sent for “" + task.outcome + "”.");
                props.onAnswered();
                void refetch();
              }} /> : undefined} />
        </Show>
        <div class="issue-list-actions">
          <Show when={query().after}><button type="button" onClick={() => change({ ...query(), after: undefined })}>First page</button></Show>
          <Show when={page().nextCursor}>{(cursor) =>
            <button type="button" onClick={() => change({ ...query(), after: cursor() })}>Older tasks</button>
          }</Show>
        </div>
      </>}</Show>
    </section>
  </>;
}
