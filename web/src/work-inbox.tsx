import { FormField } from "./ui/form-field";
import { createEffect, createMemo, createResource, createSignal, For, on, Show } from "solid-js";
import { errorMessage } from "./api";
import { AttentionList } from "./attention-list";
import { attentionKinds, taskStates, type AttentionKind, type AttentionPage, type CentralClient, type Project, type TaskPage, type WorkspaceTask, type WorkspaceTaskQuery } from "./central-api";
import { workViews, type WorkView } from "./central-routes";
import { ProjectSearch } from "./project-search";
import { QueuedRuntime } from "./queued-runtime";
import { refreshWhenVisible } from "./visible-refresh";
import { workspaceTaskStates } from "./next-step";
import { WorkspaceTaskList } from "./workspace-task-list";
import { ActionButton, Surface } from "./ui";
import { CollectionToolbar } from "./ui/collection-toolbar";
import { EmptyState } from "./ui/empty-state";
import { PaginationControls } from "./ui/pagination-controls";
import { RouteTabs } from "./ui/route-tabs";

type InboxQuery = Omit<WorkspaceTaskQuery, "kind"> & { kind?: AttentionKind };

const kindLabels: Record<AttentionKind, string> = { implementation: "Implementation", review: "Review", research: "Research" };

function taskKind(value: FormDataEntryValue | null, mode: WorkView): InboxQuery["kind"] {
  return attentionKinds.find((kind) => kind === value && (mode === "attention" || kind !== "research"));
}

const listedKind = ({ kind }: InboxQuery) => kind === "research" ? undefined : kind;

function queryFromSearch(search: string, mode: WorkView): InboxQuery {
  const params = new URLSearchParams(search);
  return {
    project: params.get("project") || undefined,
    state: mode === "all" ? taskStates.find((state) => state === params.get("state")) : undefined,
    kind: taskKind(params.get("kind"), mode),
    assignee: params.get("assignee") === "me" ? "me" : undefined,
    after: params.get("after") || undefined,
  };
}

function queryString(query: InboxQuery) {
  const params = new URLSearchParams();
  if (query.project) params.set("project", query.project);
  if (query.state) params.set("state", query.state);
  if (query.kind) params.set("kind", query.kind);
  if (query.assignee) params.set("assignee", query.assignee);
  if (query.after) params.set("after", query.after);
  return params.size ? `?${params}` : "";
}

type Loaded = { key: string; page?: TaskPage<WorkspaceTask>; attention?: AttentionPage; error?: string };

const views = [
  { id: "attention", label: "Needs attention" },
  { id: "queued", label: "Queued" },
  { id: "all", label: "All tasks" },
] satisfies { id: WorkView; label: string }[];

export function WorkInbox(props: {
  mode: WorkView;
  search: string;
  client: CentralClient;
  personalAccount: boolean;
  taskRevision: number;
  projects?: Project[];
  onFollow: (event: MouseEvent, path: string) => void;
  onFilterChange: (path: string) => void;
  onAnswered: () => void;
}) {
  const [answered, setAnswered] = createSignal("");
  let heading!: HTMLHeadingElement;
  const attention = () => props.mode === "attention";
  const queued = () => props.mode === "queued";
  const query = createMemo(() => queryFromSearch(props.search, props.mode));
  const appliedProject = createMemo(() => query().project);
  const [projectId, setProjectId] = createSignal(appliedProject() ?? "");
  const [picked, setPicked] = createSignal<Project>();
  const [pickerOpen, setPickerOpen] = createSignal(false);
  let projectDialog!: HTMLDialogElement;
  let projectTrigger!: HTMLButtonElement;
  createEffect(on(appliedProject, (id) => setProjectId(id ?? "")));
  const knownProject = () => picked()?.id === projectId() ? picked() : props.projects?.find(({ id }) => id === projectId());
  const [resolvedProject] = createResource(() => !knownProject() && projectId(), async (id) => {
    try { return await props.client.project(id); }
    catch { return undefined; }
  });
  const projectName = () => knownProject()?.name ??
    (resolvedProject()?.id === projectId() ? resolvedProject()?.name : undefined) ?? (projectId() || "All projects");

  function chooseProject(project?: Project) {
    setPicked(project);
    setProjectId(project?.id ?? "");
    projectDialog.close();
  }

  function openProjectPicker() {
    setPickerOpen(true);
    projectDialog.showModal();
    queueMicrotask(() => {
      if (projectDialog.open) projectDialog.querySelector<HTMLInputElement>("input[type=search]")?.focus();
    });
  }
  const key = createMemo(() => queryString(query()));
  const [result, { refetch }] = createResource<Loaded, string>(key, async (requested, { value }) => {
    try {
      const filters = query();
      if (attention()) return { key: requested, attention: await props.client.attention(filters) };
      const tasks = { ...filters, kind: listedKind(filters) };
      const page = await props.client.workspaceTasks(queued() ? { ...tasks, state: "queued" } : tasks);
      return { key: requested, page };
    }
    catch (cause) {
      const previous = value?.key === requested ? value : undefined;
      return { key: requested, page: previous?.page, attention: previous?.attention, error: errorMessage(cause, "Could not load work.") };
    }
  });
  const current = () => result()?.key === key() ? result() : undefined;
  createEffect(on(() => props.taskRevision, () => { void refetch(); }, { defer: true }));
  refreshWhenVisible(() => { void refetch(); }, () => !result.loading);

  function change(next: InboxQuery) {
    setAnswered("");
    props.onFilterChange(workViews[props.mode] + queryString(next));
  }
  const activeFilters = () => {
    const filters = query();
    return [
      ...(filters.project ? [`Project: ${projectName()}`] : []),
      ...(filters.kind ? [`Task type: ${kindLabels[filters.kind]}`] : []),
      ...(filters.assignee ? ["Issue assignee: Assigned to me"] : []),
      ...(filters.state ? [`Status: ${workspaceTaskStates[filters.state]}`] : []),
    ];
  };
  const clearFilters = () => {
    setPicked(undefined);
    setProjectId("");
    change({});
  };

  const alternate = (view: WorkView) => {
    const { project, kind, assignee } = query();
    return workViews[view] + queryString({ project, kind: view === "attention" ? kind : listedKind({ kind }), assignee });
  };
  return <>
    <header class="page-heading"><h1 tabindex={-1} ref={heading}>Work inbox</h1></header>
    <RouteTabs class="work-inbox-nav" label="Work views" items={views} current={props.mode} href={alternate} onFollow={props.onFollow} />
    <Surface as="section" bordered class="issue-detail work-inbox" aria-label={attention() ? "Tasks needing attention" : queued() ? "Queued tasks" : "Workspace tasks"}>
      <CollectionToolbar label="Filter work" activeFilters={activeFilters()} onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const project = form.get("project");
          const state = form.get("state");
          change({ project: typeof project === "string" ? project.trim() || undefined : undefined,
            state: props.mode === "all" ? taskStates.find((entry) => entry === state) : undefined, kind: taskKind(form.get("kind"), props.mode),
            assignee: props.personalAccount && form.get("assignee") === "me" ? "me" : undefined });
        }}
        primary={<FormField.Picker label="Project" id="work-project-trigger" name="project" ref={projectTrigger}
          value={projectId()} displayValue={projectName()} onOpen={openProjectPicker} />}
        filters={<>
          <FormField.Select label="Task type" name="kind" value={query().kind ?? ""}>
            <option value="">All types</option>
            <For each={attention() ? attentionKinds : attentionKinds.filter((kind) => kind !== "research")}>{(kind) =>
              <option value={kind}>{kindLabels[kind]}</option>
            }</For>
          </FormField.Select>
          <Show when={props.personalAccount || query().assignee}>
            <FormField.Select label="Issue assignee" name="assignee" value={query().assignee ?? ""}>
              <option value="">All assignments</option>
              <option value="me" disabled={!props.personalAccount}>Assigned to me</option>
            </FormField.Select>
          </Show>
          <Show when={props.mode === "all"}>
            <FormField.Select label="Status" name="state" value={query().state ?? ""}>
              <option value="">All states</option>
              <For each={taskStates}>{(state) => <option value={state}>{workspaceTaskStates[state]}</option>}</For>
            </FormField.Select>
          </Show>
        </>}
        actions={<>
          <ActionButton variant="primary" type="submit">Apply filters</ActionButton>
          <Show when={activeFilters().length}>
            <ActionButton variant="tertiary" type="button" onClick={clearFilters}>Clear all</ActionButton>
          </Show>
        </>} />
      <dialog class="workspace-search-dialog project-filter-dialog" aria-labelledby="work-project-title" ref={projectDialog}
        onClose={() => { setPickerOpen(false); projectTrigger.focus(); }}>
        <div class="workspace-search-header">
          <h2 id="work-project-title">Filter by project</h2>
          <ActionButton variant="tertiary" type="button" onClick={() => projectDialog.close()}>Close</ActionButton>
        </div>
        <div class="workspace-search-options workspace-picker-options">
          <Show when={pickerOpen()}>
            <ActionButton variant="secondary" type="button" onClick={() => chooseProject()}>All projects</ActionButton>
            <ProjectSearch client={props.client} projects={props.projects} onFirst={chooseProject}
              renderChoice={(project) => <button type="button" onClick={() => chooseProject(project)}>
                <span><strong>{project.name}</strong><small>{project.id}</small></span>
              </button>} />
          </Show>
        </div>
      </dialog>
      <Show when={queued() && !query().assignee && query().project} keyed>{(project) =>
        <QueuedRuntime client={props.client} project={project} kind={listedKind(query())} onFollow={props.onFollow} />
      }</Show>
      <Show when={current()?.error}>{(error) => <p class="error" role="alert">{error()} <ActionButton variant="secondary" type="button" onClick={() => void refetch()}>Retry</ActionButton></p>}</Show>
      <p class="work-inbox-feedback" role="status">{answered()}</p>
      <Show when={!current()?.page && !current()?.attention && result.loading}><p role="status" class="muted">Loading work…</p></Show>
      <Show when={current()?.attention}>{(page) => <>
        <Show when={page().items.length > 0} fallback={
          <EmptyState compact title={query().assignee ? "Nothing on your assigned issues needs attention." : "Nothing needs attention."} />}>
          <AttentionList client={props.client} items={page().items} onFollow={props.onFollow} onAnswered={(item, hadFocus) => {
            if (hadFocus) heading.focus();
            setAnswered("Answer sent for “" + item.title + "”.");
            props.onAnswered();
            void refetch();
          }} />
        </Show>
        <div class="issue-list-actions">
          <PaginationControls after={query().after} nextCursor={page().nextCursor} nextLabel="More items"
            nextVariant="secondary" busy={result.loading} onPageChange={(after) => change({ ...query(), after })} />
        </div>
      </>}</Show>
      <Show when={current()?.page}>{(page) => <>
        <Show when={page().tasks.length > 0} fallback={<EmptyState compact title={queued() ? "No queued tasks match these filters." : "No tasks match these filters."} />}>
          <WorkspaceTaskList tasks={page().tasks} showIssue onFollow={props.onFollow} />
        </Show>
        <div class="issue-list-actions">
          <PaginationControls after={query().after} nextCursor={page().nextCursor} nextLabel="Older tasks"
            nextVariant="secondary" busy={result.loading} onPageChange={(after) => change({ ...query(), after })} />
        </div>
      </>}</Show>
    </Surface>
  </>;
}
