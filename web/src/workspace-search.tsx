import { createMemo, createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js";
import type { CentralClient, WorkspaceSearchHit } from "./central-api";
import { implementationLink, issueLink, projectLink, reviewLink } from "./central-routes";
import { issueStatuses } from "./issue-triage";
import { matchingWorkspaceActions, workspaceActions } from "./workspace-actions";
import { createWorkspaceSearch } from "./workspace-search-data";

function destination(hit: WorkspaceSearchHit) {
  switch (hit.kind) {
    case "project": return projectLink(hit.id);
    case "issue": return issueLink(hit.projectId, hit.id);
    case "task": return (hit.taskKind === "review" ? reviewLink : implementationLink)(hit.projectId, hit.issueId, hit.id);
  }
}

function resultType(hit: WorkspaceSearchHit) {
  switch (hit.kind) {
    case "project": return "Project";
    case "issue": return hit.archived ? `Archived · ${issueStatuses[hit.status]}` : issueStatuses[hit.status];
    case "task": return hit.taskKind === "review" ? "Review" : "Implementation";
  }
}

export function WorkspaceSearch(props: {
  client: CentralClient;
  location: { project: string; issue: string };
  navigate: (path: string) => void;
}) {
  const [term, setTerm] = createSignal("");
  const [open, setOpen] = createSignal(false);
  const query = () => term().trim();
  const actionsOnly = () => query().startsWith(">");
  const actions = createMemo(() => workspaceActions(props.location));
  const matches = createMemo(() => matchingWorkspaceActions(actions(),
    (actionsOnly() ? query().slice(1).trim() : query()).toLowerCase()));
  const { state, found, error, retry } = createWorkspaceSearch(props.client.searchWorkspace,
    () => open() && !actionsOnly() ? query() : "");
  let dialog!: HTMLDialogElement;
  let input!: HTMLInputElement;
  let trigger!: HTMLButtonElement;
  let opener: HTMLElement | undefined;
  let restoreFocus = true;
  const options = () => Array.from(dialog.querySelectorAll<HTMLAnchorElement>(".workspace-search-results a"));

  function show() {
    if (dialog.open) return;
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    restoreFocus = true;
    setTerm("");
    dialog.showModal();
    setOpen(true);
    input.focus();
  }

  function keyboard(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.repeat || event.shiftKey || event.altKey ||
        !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k") return;
    event.preventDefault();
    show();
  }

  onMount(() => window.addEventListener("keydown", keyboard));
  onCleanup(() => window.removeEventListener("keydown", keyboard));

  function select(path: string) {
    restoreFocus = false;
    dialog.close();
    props.navigate(path);
  }

  const follow: JSX.EventHandler<HTMLAnchorElement, MouseEvent> = (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const path = event.currentTarget.getAttribute("href");
    if (!path) return;
    event.preventDefault();
    select(path);
  };

  function dialogKeyboard(event: KeyboardEvent) {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      dialog.close();
      return;
    }
    const links = options();
    if (event.key === "Enter" && event.target === input) {
      event.preventDefault();
      if (query() && !actionsOnly() && state().kind !== "ready") return;
      const path = links[0]?.getAttribute("href");
      if (path) select(path);
      return;
    }
    if (!links.length) return;
    const index = links.findIndex((link) => link === event.target);
    if (event.target !== input && index === -1) return;
    if ((event.key === "Home" || event.key === "End") && index !== -1) {
      event.preventDefault();
      (event.key === "Home" ? links[0] : links.at(-1))?.focus();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const next = event.key === "ArrowDown" ? links[index + 1] : index === -1 ? links.at(-1) : links[index - 1];
    (next ?? input).focus();
  }

  return <>
    <button type="button" class="workspace-search-trigger" aria-haspopup="dialog" aria-keyshortcuts="Meta+K Control+K"
      ref={trigger} onClick={show}>Search workspace<kbd aria-hidden="true">{navigator.platform.startsWith("Mac") ? "⌘ K" : "Ctrl K"}</kbd></button>
    <dialog class="workspace-search-dialog" aria-labelledby="workspace-search-title" ref={dialog} onKeyDown={dialogKeyboard}
      onClose={() => {
        if (dialog.open) return;
        setOpen(false);
        setTerm("");
        if (restoreFocus) {
          if (opener?.isConnected) opener.focus();
          if (document.activeElement === document.body) trigger.focus();
        }
        opener = undefined;
      }}>
      <div class="workspace-search-header">
        <h2 id="workspace-search-title">Search workspace</h2>
        <button type="button" onClick={() => dialog.close()}>Close</button>
      </div>
      <div role="search">
        <input class="input" type="search" aria-label="Search projects and issues or find a task" placeholder="Search by title, issue key or commit SHA" maxlength={200}
          aria-describedby="workspace-search-hint" autocomplete="off" ref={input} value={term()} onInput={(event) => setTerm(event.currentTarget.value)} />
        <p class="workspace-search-hint muted" id="workspace-search-hint">Type <kbd>&gt;</kbd> to search actions only.</p>
      </div>
      <div class="workspace-search-options">
        <Show when={state().kind === "loading"}><p class="muted" role="status">Searching…</p></Show>
        <Show when={error()}>{(message) => <div class="workspace-search-error">
          <p role="alert" class="error">{message()}</p><button type="button" onClick={retry}>Retry</button>
        </div>}</Show>
        <Show when={found()}>{(page) => <>
          <Show when={!matches().length || page().results.length}>
            <p class="muted" role="status">{page().hasMore ? `First ${page().results.length} results. Refine your search to narrow them down.` :
              page().results.length === 0 ? "No matching projects, issues or tasks." : `${page().results.length} ${page().results.length === 1 ? "result" : "results"}`}</p>
          </Show>
          <Show when={page().results.length}>
            <ul class="workspace-search-results" aria-label="Search results">
              <For each={page().results}>{(hit) => <li><a href={destination(hit)} onClick={follow}>
                <span><strong>{hit.title}</strong><small>
                  {hit.kind === "project" ? hit.id : `${hit.projectName} / ${hit.issueKey ?? (hit.kind === "task" ? hit.issueId : hit.id)}`}
                  {hit.kind === "task" && hit.commitSha && <> · <code>{hit.commitSha.slice(0, 12)}</code></>}
                </small></span>
                <small>{resultType(hit)}</small>
              </a></li>}</For>
            </ul>
          </Show>
        </>}</Show>
        <Show when={matches().length} fallback={<Show when={actionsOnly()}><p class="muted" role="status">No matching actions.</p></Show>}>
          <h3 class="workspace-actions-heading">Quick actions</h3>
          <ul class="workspace-search-results" aria-label="Quick actions">
            <For each={matches()}>{(action) => <li><a href={action.path} onClick={follow}>
              <strong>{action.label}</strong><small>{action.scope}</small>
            </a></li>}</For>
          </ul>
        </Show>
      </div>
    </dialog>
  </>;
}
