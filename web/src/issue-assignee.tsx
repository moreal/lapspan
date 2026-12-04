import { createSignal, createUniqueId, For, onCleanup, Show } from "solid-js";
import { errorMessage, RunRequestError } from "./api";
import type { CentralClient, IssueAssignment, IssueLocation } from "./central-api";
import { createSearch } from "./workspace-search-data";

export function IssueAssignee(props: {
  client: CentralClient;
  source: IssueLocation;
  assignment: IssueAssignment;
  refresh: () => Promise<unknown>;
}) {
  const [open, setOpen] = createSignal(false);
  const [term, setTerm] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const title = createUniqueId();
  const name = () => props.assignment.assigneeName ?? "Unassigned";
  const search = createSearch(props.client.workspaceMembers, () => open() ? term().trim() : undefined);
  let dialog: HTMLDialogElement | undefined;
  let trigger: HTMLButtonElement | undefined;
  let input: HTMLInputElement | undefined;
  let disposed = false;
  onCleanup(() => { disposed = true; });

  function show() {
    setTerm("");
    setError("");
    setOpen(true);
    dialog?.showModal();
    input?.focus();
  }

  async function choose(memberId: string | null) {
    const version = props.assignment.version;
    if (saving() || version === undefined) return;
    if (memberId !== null && memberId === props.assignment.assigneeId) {
      dialog?.close();
      return;
    }
    setError("");
    setNotice("");
    setSaving(true);
    try {
      await props.client.assignIssue(props.source, version, memberId);
      if (disposed) return;
      await props.refresh();
      if (disposed) return;
      setNotice(props.assignment.assigneeName === null ? "Issue unassigned." : `Assigned to ${props.assignment.assigneeName}.`);
      dialog?.close();
    } catch (cause) {
      if (disposed) return;
      if (cause instanceof RunRequestError && cause.status === 409) {
        await props.refresh();
        if (!disposed) setError("The assignee changed. Check the current assignee and try again.");
      } else setError(errorMessage(cause, "Could not change the assignee."));
    } finally {
      if (!disposed) setSaving(false);
    }
  }

  return <Show when={props.assignment.canAssign && props.assignment.version !== undefined} fallback={<bdi>{name()}</bdi>}>
    <button type="button" ref={trigger} class="review-action" aria-haspopup="dialog" aria-expanded={open()}
      aria-label={`Change assignee: ${name()}`} onClick={show}><bdi>{name()}</bdi></button>
    <span class="visually-hidden" role="status">{notice()}</span>
    <dialog ref={dialog} class="workspace-search-dialog" aria-labelledby={title}
      onCancel={(event) => { if (saving()) event.preventDefault(); }}
      onClose={() => { setOpen(false); trigger?.focus(); }}>
      <div class="workspace-search-header">
        <h2 id={title}>Change assignee</h2>
        <button type="button" disabled={saving()} onClick={() => dialog?.close()}>Close</button>
      </div>
      <label class="field">Search teammates
        <input ref={input} type="search" class="input" value={term()} maxLength={200} disabled={saving()}
          onInput={(event) => setTerm(event.currentTarget.value)} />
      </label>
      <div class="workspace-search-options workspace-picker-options">
        <Show when={error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
        <Show when={props.assignment.assigneeName !== null}>
          <button type="button" disabled={saving()} onClick={() => void choose(null)}>Unassign issue</button>
        </Show>
        <Show when={search.state().kind === "loading"}><p class="muted" role="status">Loading teammates…</p></Show>
        <Show when={search.error()}>{(message) => <div class="issue-list-actions">
          <p class="error" role="alert">{message()}</p><button type="button" onClick={search.retry}>Retry</button>
        </div>}</Show>
        <Show when={search.found()}>{(members) =>
          <Show when={members().length} fallback={<p class="muted" role="status">No matching teammates.</p>}>
            <ul class="workspace-search-results" aria-label="Teammates">
              <For each={members()}>{(member) => <li>
                <button type="button" disabled={saving()} aria-pressed={member.id === props.assignment.assigneeId}
                  onClick={() => void choose(member.id)}>
                  <strong><bdi>{member.name}</bdi></strong>
                  <Show when={member.handle || member.isMe}>
                    <small>{member.handle && <bdi>{member.handle}</bdi>}{member.handle && member.isMe && " · "}{member.isMe && "You"}</small>
                  </Show>
                </button>
              </li>}</For>
            </ul>
          </Show>
        }</Show>
      </div>
    </dialog>
  </Show>;
}
