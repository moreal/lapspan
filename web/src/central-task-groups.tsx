import { createResource, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import { errorMessage } from "./api";
import type { CentralClient, Project, TaskGroup, TaskState } from "./central-api";
import { ImplementationProgress } from "./central-implementation-history";
import { implementationLink, taskGroupLink, taskGroupsLink } from "./central-routes";
import { createTaskDetail } from "./central-task-detail";
import { DataTable, StatusLabel } from "./data-table";
import { beginTaskRequest } from "./task-requests";

const labels: Record<TaskState, string> = {
  queued: "Queued", running: "Running", waiting: "Waiting", succeeded: "Succeeded",
  failed: "Failed", cancelled: "Cancelled",
};
const idPattern = "(?!(?:\\.|\\.\\.)$)[A-Za-z0-9_.\\-]{1,128}";

function active(state?: TaskState) {
  return state === "queued" || state === "running" || state === "waiting";
}

function heading(outcome: string) {
  const [line] = outcome.trim().split(/\r?\n/, 1);
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

type Follow = (event: MouseEvent, path: string) => void;

export function TaskGroupList(props: {
  client: CentralClient;
  projects?: Project[];
  onFollow: Follow;
  onOpen: (path: string) => void;
}) {
  const [groups, { refetch }] = createResource(async () => {
    try { return { items: await props.client.taskGroups() }; }
    catch (cause) { return { error: errorMessage(cause, "Could not load task groups.") }; }
  });
  const timer = window.setInterval(() => {
    if (!document.hidden && !groups.loading) void refetch();
  }, 5000);
  onCleanup(() => window.clearInterval(timer));

  return <>
    <header class="page-heading"><h1 tabindex={-1}>Task groups</h1></header>
    <section class="card issue-detail" aria-label="Cross-project work">
      <TaskGroupForm client={props.client} projects={props.projects} onOpen={props.onOpen} />
      <Show when={groups()?.error}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
      <Show when={groups.loading && !groups()}><p role="status">Loading task groups…</p></Show>
      <Show when={groups()?.items}>
        <ul class="central-issue-list task-group-list">
          <For each={groups()?.items} fallback={<li>No task groups.</li>}>{(group) => {
            const link = taskGroupLink(group.id);
            return <li>
              <div><a href={link} onClick={(event) => props.onFollow(event, link)}>{heading(group.outcome)}</a>
                <small>{group.targets.map((target) => target.project).join(" · ")}</small>
              </div>
              <StatusLabel phase={group.phase} label={labels[group.state]} />
            </li>;
          }}</For>
        </ul>
      </Show>
    </section>
  </>;
}

function TargetFields(props: { client: CentralClient; rowId: number; position: number; remove?: () => void }) {
  const [project, setProject] = createSignal("");
  const [issues] = createResource(() => project() || false, async (project) => {
    try { return await props.client.issues(project); }
    catch { return []; }
  });
  const issueList = `task-group-issues-${props.rowId}`;
  return <fieldset class="task-group-target">
    <legend>Target {props.position}</legend>
    <label class="field">Project ID
      <input class="input" name={`project-${props.rowId}`} list="task-group-projects" required pattern={idPattern}
        onChange={(event) => setProject(event.currentTarget.value.trim())} />
    </label>
    <label class="field">Issue ID
      <input class="input" name={`issue-${props.rowId}`} list={issueList} required pattern={idPattern} />
    </label>
    <datalist id={issueList}><For each={project() && !issues.loading ? issues() : undefined}>{(issue) =>
      <option value={issue.id} label={issue.title} />
    }</For></datalist>
    <Show when={props.remove}>{(remove) =>
      <button type="button" aria-label={`Remove target ${props.position}`} onClick={() => remove()()}>Remove</button>
    }</Show>
  </fieldset>;
}

function TaskGroupForm(props: { client: CentralClient; projects?: Project[]; onOpen: (path: string) => void }) {
  const [rows, setRows] = createSignal([1, 2]);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  let nextRow = 3;

  async function submit(form: FormData) {
    if (busy()) return;
    const field = (name: string) => String(form.get(name) ?? "").trim();
    const outcome = field("outcome");
    const targets = rows().map((id) => ({ project: field(`project-${id}`), issueId: field(`issue-${id}`) }));
    if (!outcome) { setError("Enter the desired outcome."); return; }
    if (new Set(targets.map((target) => target.project)).size !== targets.length) {
      setError("Choose a different project for each target.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const request = await beginTaskRequest({ kind: "implementation-group", outcome, targets });
      const group = await props.client.submitTaskGroup({ requestId: request.requestId, outcome, targets });
      request.acknowledge();
      props.onOpen(taskGroupLink(group.id));
    } catch (cause) {
      setError(errorMessage(cause, "Could not submit the task group."));
    } finally {
      setBusy(false);
    }
  }

  return <details class="task-group-form">
    <summary>New task group</summary>
    <form aria-label="New task group" onSubmit={(event) => {
      event.preventDefault();
      void submit(new FormData(event.currentTarget));
    }}>
      <label class="field">Desired outcome<textarea class="input" name="outcome" rows={4} required maxlength={16_384} /></label>
      <p class="field-description">Choose two to eight projects, each with a linked issue.</p>
      <datalist id="task-group-projects"><For each={props.projects}>{(project) =>
        <option value={project.id} label={project.name} />
      }</For></datalist>
      <For each={rows()}>{(id, index) => <TargetFields client={props.client} rowId={id} position={index() + 1}
        remove={rows().length > 2 && !busy() ? () => setRows((current) => current.filter((row) => row !== id)) : undefined} />}</For>
      <div class="task-group-actions">
        <Show when={rows().length < 8}>
          <button type="button" disabled={busy()} onClick={() => setRows((current) => [...current, nextRow++])}>Add target</button>
        </Show>
        <button class="review-action" type="submit" disabled={busy()}>{busy() ? "Submitting…" : "Submit task group"}</button>
      </div>
      <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
    </form>
  </details>;
}

export function TaskGroupView(props: { client: CentralClient; id: string; onFollow: Follow }) {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const detail = createTaskDetail({ selection: () => props.id, load: props.client.taskGroup, failureMessage: "Could not load the task group." });
  const timer = window.setInterval(() => {
    if (!document.hidden && !busy() && !detail.loading() &&
      (detail.unavailable() || active(detail.data()?.state))) void detail.refetch();
  }, 2500);
  onCleanup(() => window.clearInterval(timer));

  async function cancel() {
    if (busy() || detail.loading()) return;
    setBusy(true);
    setError("");
    try { detail.replace(await props.client.cancelTaskGroup(props.id)); }
    catch (cause) { setError(errorMessage(cause, "Could not cancel the task group.")); }
    finally { setBusy(false); }
  }

  return <>
    <header class="page-heading">
      <a class="back-link" href={taskGroupsLink} onClick={(event) => props.onFollow(event, taskGroupsLink)}>‹ Task groups</a>
      <h1 tabindex={-1}>{heading(detail.data()?.outcome ?? "Task group")}</h1>
    </header>
    <Show when={detail.error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <Show when={detail.loading() && !detail.data()}><p role="status">Loading task group…</p></Show>
    <Show when={detail.data()}>{(group) => <section class="card issue-detail" aria-label="Task group details">
      <div class="task-group-status"><p role="status"><StatusLabel phase={group().phase} label={labels[group().state]} /></p>
        <Show when={group().cancellable}>
          <button type="button" disabled={busy() || detail.loading()} onClick={() => void cancel()}>{busy() ? "Cancelling…" : "Cancel task group"}</button>
        </Show></div>
      <Show when={group().outcome.trim() !== heading(group().outcome)}><p class="central-copy">{group().outcome}</p></Show>
      <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
      <DataTable label="Project tasks" columns={["Project", "Task", "Status"]}>
        <For each={group().targets}>{(target) => <tr>
          <th scope="row">{target.project}</th>
          <td><Switch>
            <Match when={target.issueId}>{(issueId) => {
              const path = implementationLink(target.project, issueId(), target.id);
              return <a href={path} onClick={(event) => props.onFollow(event, path)} aria-label={`Open implementation for ${target.project} issue ${issueId()}`}>{issueId()}</a>;
            }}</Match>
            <Match when={!target.issueId}><code>{target.id}</code></Match>
          </Switch></td>
          <td><StatusLabel phase={target.phase} label={target.cancelRequested && active(target.state) ? "Cancelling" : labels[target.state]} /></td>
        </tr>}</For>
      </DataTable>
      <ImplementationProgress loadPage={(cursor) => props.client.taskGroupEvents(props.id, cursor)} subject={(event) => event.project} />
    </section>}</Show>
  </>;
}
