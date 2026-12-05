import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { errorMessage, RunRequestError } from "./api";
import type { CentralClient, Issue } from "./central-api";
import { issueLink } from "./central-routes";
import { DataTable, textColumn } from "./data-table";
import { AssigneePicker } from "./issue-assignee";
import { IssueBlockerBadge } from "./issue-blocker-badge";
import { IssueLabelBadges } from "./issue-labels";
import { isCalendarDate, IssueDueDate } from "./issue-due-date";
import { isIssuePriority, isIssueStatus, issuePriorities, issueStatuses } from "./issue-triage";
import { ActionButton } from "./ui/action";

export function IssueStatusLabel(props: { issue: Issue }) {
  return <span class="issue-status" data-status={props.issue.status}>
    {props.issue.duplicate_of_issue_id ? "Duplicate" : issueStatuses[props.issue.status]}
  </span>;
}

export function IssuePriorityLabel(props: { issue: Issue }) {
  return <span class="issue-priority" data-priority={props.issue.priority}>{issuePriorities[props.issue.priority]}</span>;
}

const selectionFor = ({ version, duplicate_of_issue_id, assignmentVersion }: Issue) => ({ version, duplicate_of_issue_id, assignmentVersion });
type DueDateAction = "keep" | "set" | "clear";

export function ProjectIssueList(props: {
  client: CentralClient;
  project: string;
  issues?: Awaited<ReturnType<CentralClient["issues"]>>;
  personal: boolean;
  loading: boolean;
  failed: boolean;
  filtered: boolean;
  archived?: boolean;
  reload: () => void;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const [selected, setSelected] = createSignal(new Map<string, ReturnType<typeof selectionFor>>());
  const [assignmentTargets, setAssignmentTargets] = createSignal<{ id: string; assignmentVersion: number }[]>();
  const [status, setStatus] = createSignal<Issue["status"]>();
  const [priority, setPriority] = createSignal<Issue["priority"]>();
  const [dueDateAction, setDueDateAction] = createSignal<DueDateAction>("keep");
  const [dueDate, setDueDate] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [notice, setNotice] = createSignal("");
  const [error, setError] = createSignal("");
  const [selectAll, setSelectAll] = createSignal<HTMLInputElement>();
  const [rows, setRows] = createStore<{ issues: NonNullable<typeof props.issues> }>({ issues: [] });
  const issues = () => rows.issues;
  createEffect(() => {
    if (!props.issues) return;
    setRows("issues", reconcile(props.issues, { key: "id" }));
    const visible = new Set(props.issues.map(({ id }) => id));
    setSelected((current) => {
      const retained = [...current].filter(([id]) => visible.has(id));
      return retained.length === current.size ? current : new Map(retained);
    });
  });
  const allSelected = () => issues().length > 0 && issues().every((issue) => selected().has(issue.id));
  const duplicateSelected = () => Array.from(selected().values()).some((issue) => issue.duplicate_of_issue_id);
  const nextStatus = () => duplicateSelected() ? undefined : status();
  const nextDueDate = () => dueDateAction() === "clear" ? null : dueDateAction() === "set" ? dueDate() : undefined;
  const canUpdate = () => !saving() && !props.loading && selected().size > 0;
  const canApply = () => canUpdate() &&
    (dueDateAction() !== "set" || isCalendarDate(dueDate())) &&
    (nextStatus() !== undefined || priority() !== undefined || nextDueDate() !== undefined);
  createEffect(() => {
    const input = selectAll();
    if (input) input.indeterminate = selected().size > 0 && !allSelected();
  });
  let disposed = false;
  onCleanup(() => { disposed = true; });

  function select(issue: Issue, checked: boolean) {
    const next = new Map(selected());
    if (checked) next.set(issue.id, selectionFor(issue));
    else next.delete(issue.id);
    setSelected(next);
    setNotice("");
  }

  function prepareAssignment() {
    const targets = [];
    for (const [id, { assignmentVersion }] of selected()) {
      if (assignmentVersion === undefined) return;
      targets.push({ id, assignmentVersion });
    }
    setAssignmentTargets(targets);
  }

  async function assignSelected(memberId: string | null) {
    const targets = assignmentTargets();
    if (!targets?.length) throw new Error("Select the issues again before assigning them.");
    try {
      const count = await props.client.assignIssues(props.project, targets, memberId);
      if (disposed) return;
      setNotice(count === 0 ? "The selected issues already have this assignee."
        : count === 1 ? "Updated the assignee on 1 issue." : `Updated the assignee on ${count} issues.`);
      props.reload();
    } catch (cause) {
      if (disposed) return;
      if (cause instanceof RunRequestError && cause.status === 409) {
        setSelected(new Map());
        props.reload();
        throw new Error("The selected assignments changed. Close this dialog and select the issues again.");
      }
      throw cause;
    }
  }

  async function updateSelected(
    save: (targets: Pick<Issue, "id" | "version">[]) => Promise<number>,
    completed: (count: number) => string,
  ) {
    if (!canUpdate()) return;
    setSaving(true);
    setError("");
    const targets = Array.from(selected(), ([id, { version }]) => ({ id, version }));
    try {
      const updated = await save(targets);
      if (disposed) return;
      setSelected(new Map());
      setStatus(undefined);
      setPriority(undefined);
      setDueDateAction("keep");
      setDueDate("");
      setNotice(completed(updated));
      props.reload();
    } catch (cause) {
      if (disposed) return;
      if (cause instanceof RunRequestError && cause.status === 409) {
        setSelected(new Map());
        setError("The selected issues changed. Select them again from the refreshed list.");
        props.reload();
      } else setError(errorMessage(cause, "Could not update the selected issues."));
    } finally {
      if (!disposed) setSaving(false);
    }
  }

  function apply() {
    if (!canApply()) return;
    return updateSelected(
      (targets) => props.client.updateIssueTriage(props.project, targets, {
        status: nextStatus(), priority: priority(), dueDate: nextDueDate(),
      }),
      (count) => count === 0 ? "The selected issues already have these values."
        : count === 1 ? "Updated 1 issue." : `Updated ${count} issues.`,
    );
  }

  function changeArchive() {
    const archived = !props.archived;
    const action = archived ? "Archived" : "Restored";
    return updateSelected(
      (targets) => props.client.setIssuesArchived(props.project, targets, archived),
      (count) => count === 0 ? `The selected issues are already ${archived ? "archived" : "restored"}.`
        : `${action} ${count} ${count === 1 ? "issue" : "issues"}.`,
    );
  }

  return <>
    <Show when={issues().length}>
      <div class="issue-list-actions">
        <label class="issue-select-toggle"><input type="checkbox" checked={allSelected()}
          ref={(input) => setSelectAll(input)} disabled={saving()}
          onChange={(event) => {
            setSelected(new Map(event.currentTarget.checked ? issues().map((issue) => [issue.id, selectionFor(issue)]) : []));
            setNotice("");
          }} />Select visible issues</label>
        <Show when={selected().size}>
          <span>{selected().size} selected</span>
          <button class="review-action" type="button" disabled={!canUpdate()} onClick={() => void changeArchive()}>
            {props.archived ? "Restore selected" : "Archive selected"}
          </button>
          <ActionButton variant="tertiary" disabled={saving()} onClick={() => setSelected(new Map())}>Clear selection</ActionButton>
        </Show>
        <Show when={!props.archived && props.personal && (selected().size || assignmentTargets())}>
          <AssigneePicker client={props.client} label="Change assignee for selected issues" title="Change assignee for selected issues"
            disabled={saving() || props.loading || [...selected().values()].some(({ assignmentVersion }) => assignmentVersion === undefined)}
            choose={assignSelected} unassignLabel="Unassign selected issues" onOpen={prepareAssignment}
            onClose={() => { setAssignmentTargets(undefined); if (!selected().size) selectAll()?.focus(); }}
            onSaved={() => { setSelected(new Map()); }}>
            Change assignee
          </AssigneePicker>
        </Show>
      </div>
      <Show when={!props.archived && selected().size}>
        <form class="issue-filters" aria-label="Update selected issues" onSubmit={(event) => {
          event.preventDefault();
          void apply();
        }}>
          <label class="field">Set status<select class="input" name="status" value={duplicateSelected() ? "" : status() ?? ""}
            disabled={saving() || duplicateSelected()}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setStatus(isIssueStatus(value) ? value : undefined);
            }}>
            <option value="">Keep status</option>
            <For each={Object.entries(issueStatuses)}>{([key, label]) => <option value={key}>{label}</option>}</For>
          </select>
            <Show when={duplicateSelected()}><small class="field-description">Deselect duplicate issues to change status.</small></Show>
          </label>
          <label class="field">Set priority<select class="input" name="priority" value={priority() ?? ""} disabled={saving()}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setPriority(isIssuePriority(value) ? value : undefined);
            }}>
            <option value="">Keep priority</option>
            <For each={Object.entries(issuePriorities)}>{([key, label]) => <option value={key}>{label}</option>}</For>
          </select></label>
          <label class="field">Due date<select class="input" name="dueDateAction" value={dueDateAction()} disabled={saving()}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setDueDateAction(value === "set" || value === "clear" ? value : "keep");
            }}>
            <option value="keep">Keep due date</option>
            <option value="set">Set due date</option>
            <option value="clear">Clear due date</option>
          </select></label>
          <Show when={dueDateAction() === "set"}>
            <label class="field">New due date<input class="input" type="date" name="dueDate" required max="9999-12-31"
              value={dueDate()} disabled={saving()} onInput={(event) => setDueDate(event.currentTarget.value)} /></label>
          </Show>
          <div><button class="review-action" type="submit" disabled={!canApply()}>
            {saving() ? "Updating…" : "Apply to selected"}
          </button></div>
        </form>
      </Show>
    </Show>
    <Show when={notice()}><p class="muted" role="status">{notice()}</p></Show>
    <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
    <div aria-busy={props.loading || saving()}>
      <DataTable label={props.archived ? "Archived issues" : "Project issues"} columns={[
        textColumn("Issue"), textColumn("Status"), textColumn("Priority"), textColumn("Assignee"),
      ]} scroll="page">
        <For each={issues()} fallback={<tr><td colspan={4}><span role="status">
          {props.loading ? "Loading issues…" : props.failed ? "Issues unavailable." : props.filtered ? "No matching issues." :
            props.archived ? "No archived issues." : "No issues yet."}
        </span></td></tr>}>{(issue) => {
          const path = issueLink(props.project, issue.id);
          return <tr data-selected={selected().has(issue.id) || undefined}>
            <th scope="row">
              <div class="issue-row-heading">
                <label class="issue-select-toggle">
                  <input type="checkbox" aria-label={`Select ${issue.title}`} checked={selected().has(issue.id)} disabled={saving()}
                    onChange={(event) => select(issue, event.currentTarget.checked)} />
                </label>
                <div class="issue-row-content">
                  <a class="issue-row-link" href={path} onClick={(event) => props.onFollow(event, path)}>
                    <span>{issue.title}</span><small>{issue.issue_key ?? issue.id}</small>
                  </a>
                  <IssueBlockerBadge count={issue.openBlockerCount} />
                  <IssueLabelBadges labels={issue.labels} />
                  <IssueDueDate issue={issue} />
                  <div class="issue-row-mobile-triage"><IssueStatusLabel issue={issue} /><IssuePriorityLabel issue={issue} />
                    <Show when={issue.assigneeName}>{(name) => <bdi>{name()}</bdi>}</Show>
                  </div>
                </div>
              </div>
            </th>
            <td><IssueStatusLabel issue={issue} /></td>
            <td><IssuePriorityLabel issue={issue} /></td>
            <td class="issue-table-assignee"><bdi>{issue.assigneeName ?? "Unassigned"}</bdi></td>
          </tr>;
        }}</For>
      </DataTable>
    </div>
  </>;
}
