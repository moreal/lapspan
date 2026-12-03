import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import type { CentralClient, WorkspaceSearchHit } from "./central-api";
import { implementationLink, issueLink, projectLink, reviewLink } from "./central-routes";
import { issueStatuses } from "./issue-triage";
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
    case "issue": return issueStatuses[hit.status];
    case "task": return hit.taskKind === "review" ? "Review" : "Implementation";
  }
}

export function WorkspaceSearch(props: { client: CentralClient; navigate: (path: string) => void }) {
  const [term, setTerm] = createSignal("");
  const [open, setOpen] = createSignal(false);
  const { state, found, error, retry } = createWorkspaceSearch(props.client.searchWorkspace, () => open() ? term() : "");
  let dialog!: HTMLDialogElement;
  let input!: HTMLInputElement;
  let trigger!: HTMLButtonElement;

  function show() {
    if (dialog.open) return;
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
    dialog.close();
    props.navigate(path);
  }

  function dialogKeyboard(event: KeyboardEvent) {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      dialog.close();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const links = Array.from(dialog.querySelectorAll<HTMLAnchorElement>(".workspace-search-results a"));
    if (!links.length) return;
    const index = links.findIndex((link) => link === event.target);
    if (event.target !== input && index === -1) return;
    event.preventDefault();
    const next = index + (event.key === "ArrowDown" ? 1 : -1);
    (next >= 0 && next < links.length ? links[next] : input)?.focus();
  }

  return <>
    <button type="button" class="workspace-search-trigger" aria-haspopup="dialog" aria-keyshortcuts="Meta+K Control+K"
      ref={trigger} onClick={show}>Search workspace<kbd aria-hidden="true">{navigator.platform.startsWith("Mac") ? "⌘ K" : "Ctrl K"}</kbd></button>
    <dialog class="workspace-search-dialog" aria-labelledby="workspace-search-title" ref={dialog} onKeyDown={dialogKeyboard}
      onClose={() => {
        if (dialog.open) return;
        setOpen(false);
        setTerm("");
        if (document.activeElement === document.body) trigger.focus();
      }}>
      <div class="workspace-search-header">
        <h2 id="workspace-search-title">Search workspace</h2>
        <button type="button" onClick={() => dialog.close()}>Close</button>
      </div>
      <form role="search" onSubmit={(event) => {
        event.preventDefault();
        const first = found()?.results[0];
        if (first) select(destination(first));
      }}>
        <input class="input" type="search" aria-label="Search projects and issues or find a task" placeholder="Search by title, ID or commit SHA" maxlength={200}
          autocomplete="off" ref={input} value={term()} onInput={(event) => setTerm(event.currentTarget.value)} />
      </form>
      <Show when={state().kind === "loading"}><p class="muted" role="status">Searching…</p></Show>
      <Show when={error()}>{(message) => <div class="workspace-search-error">
        <p role="alert" class="error">{message()}</p><button type="button" onClick={retry}>Retry</button>
      </div>}</Show>
      <Show when={found()}>{(page) => <>
        <p class="muted" role="status">{page().hasMore ? `First ${page().results.length} results. Refine your search to narrow them down.` :
          page().results.length === 0 ? "No matching projects, issues or tasks." : `${page().results.length} ${page().results.length === 1 ? "result" : "results"}`}</p>
        <Show when={page().results.length}>
          <ul class="workspace-search-results" aria-label="Search results">
            <For each={page().results}>{(hit) => <li><a href={destination(hit)} onClick={(event) => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
              event.preventDefault();
              select(destination(hit));
            }}>
              <span><strong>{hit.title}</strong><small>
                {hit.kind === "project" ? hit.id : `${hit.projectName} / ${hit.kind === "task" ? hit.issueId : hit.id}`}
                {hit.kind === "task" && hit.commitSha && <> · <code>{hit.commitSha.slice(0, 12)}</code></>}
              </small></span>
              <small>{resultType(hit)}</small>
            </a></li>}</For>
          </ul>
        </Show>
      </>}</Show>
    </dialog>
  </>;
}
