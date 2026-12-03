import { createSignal, For, Show } from "solid-js";
import type { CentralClient, Project } from "./central-api";
import { newIssueLink } from "./central-routes";
import { createWorkspaceSearch } from "./workspace-search-data";

export function IssueProjectPicker(props: {
  client: CentralClient;
  projects?: Project[];
  onFollow: (event: MouseEvent, path: string) => void;
  onPick: (path: string) => void;
}) {
  const [term, setTerm] = createSignal("");
  const query = () => term().trim();
  const search = createWorkspaceSearch(props.client.searchWorkspace, query, "project");
  const choices = () => query() ? search.found()?.results.flatMap((hit) =>
    hit.kind === "project" ? [{ id: hit.id, name: hit.title }] : []) ?? [] : props.projects?.slice(0, 8) ?? [];

  return <section class="card issue-detail issue-create-panel" aria-labelledby="issue-create-project-heading">
    <h2 id="issue-create-project-heading">Choose a project</h2>
    <form role="search" aria-label="Find a project" onSubmit={(event) => {
      event.preventDefault();
      const first = choices()[0];
      if (first) props.onPick(newIssueLink(first.id));
    }}>
      <label class="field">Search projects<input class="input" type="search" value={term()}
        onInput={(event) => setTerm(event.currentTarget.value)} placeholder="Project name or ID" maxlength={200} /></label>
    </form>
    <Show when={search.state().kind === "loading"}><p class="muted" role="status">Searching projects…</p></Show>
    <Show when={search.error()}>{(message) => <div class="issue-list-actions">
      <p class="error" role="alert">{message()}</p><button type="button" onClick={search.retry}>Retry</button>
    </div>}</Show>
    <Show when={search.found()?.hasMore}><p class="muted" role="status">Refine your search to see more specific results.</p></Show>
    <Show when={search.found()?.results.length === 0}><p class="muted" role="status">No matching projects.</p></Show>
    <Show when={!query() && props.projects?.length === 0}><p class="muted">No projects yet.</p></Show>
    <Show when={choices().length}>
      <ul class="workspace-search-results" aria-label="Projects">
        <For each={choices()}>{(project) => <li>
          <a href={newIssueLink(project.id)} onClick={(event) => props.onFollow(event, newIssueLink(project.id))}>
            <span><strong>{project.name}</strong><small>{project.id}</small></span>
          </a>
        </li>}</For>
      </ul>
    </Show>
  </section>;
}
