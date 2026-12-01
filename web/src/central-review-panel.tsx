import { createEffect, createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { isImplementationReviewId, type CentralClient } from "./central-api";
import { errorMessage, RunRequestError } from "./api";
import { labels, refreshesReview, ReviewDetails, type ReviewDetail } from "./issue-reviews";
import { ModelBudget } from "./central-budget";
import { createTaskHistory } from "./central-task-history";
import { beginTaskRequest } from "./task-requests";

const defaultWorkflow = "review";

type ReviewLoad =
  | { kind: "loaded"; review: ReviewDetail }
  | { kind: "unavailable"; id: string; message: string; review: ReviewDetail | undefined }
  | { kind: "rejected"; id: string; message: string };

function isTemporary(cause: unknown) {
  if (cause instanceof RunRequestError) return cause.status === 408 || cause.status === 429 || cause.status >= 500;
  return cause instanceof TypeError || cause instanceof DOMException && cause.name === "TimeoutError";
}

function reviewFromFragment() {
  const id = window.location.hash.slice(1);
  return isImplementationReviewId(id) ? id : undefined;
}

export function IssueReviewPanel(props: { client: CentralClient; project: string; issue: string }) {
  const [linkedReview, setLinkedReview] = createSignal(reviewFromFragment());
  const [selected, select] = createSignal(linkedReview());
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const history = createTaskHistory((cursor) => props.client.reviews(props.project, props.issue, cursor), "reviews");
  const [workflows, { refetch: refreshWorkflows }] = createResource(() => props.project, async (project) => {
    try {
      const names = await props.client.reviewWorkflows(project);
      return { names: names.includes(defaultWorkflow) ? [defaultWorkflow, ...names.filter((name) => name !== defaultWorkflow)] : names };
    } catch (cause) {
      return { error: errorMessage(cause, "Could not load review workflows.") };
    }
  });
  const [review, { refetch: refreshReview }] = createResource(selected, async (id, { value }): Promise<ReviewLoad> => {
    try {
      return { kind: "loaded", review: await props.client.review(id, { project: props.project, issueId: props.issue }) };
    } catch (cause) {
      const message = errorMessage(cause, "Could not load the review.");
      if (!isTemporary(cause)) return { kind: "rejected", id, message };
      const previous = value?.kind === "rejected" ? undefined : value?.review;
      return { kind: "unavailable", id, message, review: previous?.id === id ? previous : undefined };
    }
  });
  const selectedReview = () => {
    const result = review();
    const current = result?.kind === "rejected" ? undefined : result?.review;
    return current?.id === selected() ? current : undefined;
  };
  const refreshError = () => {
    const result = review();
    if (result && result.kind !== "loaded" && result.id === selected()) return result.message;
  };

  function followFragment() {
    const id = reviewFromFragment();
    setLinkedReview(id);
    if (id) select(id);
  }
  window.addEventListener("hashchange", followFragment);
  onCleanup(() => window.removeEventListener("hashchange", followFragment));
  createEffect(() => {
    const id = linkedReview();
    if (id) queueMicrotask(() => document.getElementById(id)?.focus());
  });

  function chooseReview(id: string) {
    if (linkedReview() && linkedReview() !== id) {
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
      setLinkedReview(undefined);
    }
    select(id);
  }

  const timer = window.setInterval(() => {
    if (!document.hidden && !review.loading && selected() &&
        (review()?.kind === "unavailable" || refreshesReview(selectedReview()))) void refreshReview();
  }, 2500);
  onCleanup(() => window.clearInterval(timer));

  async function apply(save: () => Promise<void>) {
    if (busy()) return;
    setBusy(true);
    setError("");
    try { await save(); }
    catch (cause) { setError(errorMessage(cause, "Could not update review.")); }
    finally { setBusy(false); }
  }

  return <section class="card issue-detail central-reviews" aria-labelledby="central-review-title">
    <h2 id="central-review-title">Reviews</h2>
    <Show when={history.error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <ul class="central-review-list">
      <For each={history.ids()} fallback={<Show when={!history.initialLoading() && !history.error()}><li>No reviews.</li></Show>}>
        {(id) => <Show when={history.task(id)}>{(entry) => {
          const phase = () => {
            const current = selectedReview();
            return current?.id === id ? current.phase : entry().phase;
          };
          return <li><button type="button" aria-pressed={selected() === id} onClick={() => chooseReview(id)}>
            <span>{entry().prompt}</span><span>{labels[phase()] ?? phase()}</span>
          </button></li>;
        }}</Show>}
      </For>
    </ul>
    <Show when={history.olderError()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <Show when={history.nextCursor()}>
      <button type="button" disabled={history.loadingOlder()} onClick={() => void history.loadOlder()}>
        {history.loadingOlder() ? "Loading…" : "Load older reviews"}
      </button>
    </Show>
    <section id={linkedReview()} tabIndex={linkedReview() ? -1 : undefined} aria-label={selected() ? "Selected review" : undefined}>
      <Show when={review.loading && !selectedReview()}><p role="status">Loading review…</p></Show>
      <Show when={refreshError()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
      <Show when={selectedReview()}>{(current) => <>
        <ReviewDetails review={current()} busy={busy()} onCancel={(id) => void apply(async () => {
          await props.client.cancelReview(id);
          void refreshReview();
          void history.refetch();
        })} />
        <ModelBudget client={props.client} project={props.project}
          view={{ kind: "review", id: current().id, phase: current().phase }} />
      </>}</Show>
    </section>
    <details>
      <summary>New review</summary>
      <form aria-label="Submit review" onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const data = new FormData(form);
        void apply(async () => {
          const file = data.get("patch");
          const revision = data.get("revision");
          const prompt = data.get("prompt");
          const workflow = data.get("workflow");
          if (!(file instanceof File) || file.size === 0 || file.size > 512 * 1024 ||
              typeof revision !== "string" || typeof prompt !== "string") {
            throw new Error("Choose a Git patch of up to 512 KiB and enter a revision and instructions.");
          }
          if (typeof workflow !== "string" || workflows.loading || !workflows()?.names?.includes(workflow)) {
            throw new Error("Choose an available review workflow.");
          }
          const project = props.project;
          const issueId = props.issue;
          const outcome = prompt.trim();
          const patch = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
          const input = { revision: revision.trim(), patch, ...(workflow !== defaultWorkflow && { workflow }) };
          const task = await beginTaskRequest({ kind: "review", project, issueId, outcome, ...input });
          const accepted = await props.client.submitReview({ requestId: task.requestId, project, issueId, outcome, review: input });
          task.acknowledge();
          chooseReview(accepted.id);
          form.reset();
          void history.refetch();
        });
      }}>
        <label class="field">Workflow<select name="workflow" class="input"
          disabled={workflows.loading || !workflows()?.names?.length} required>
          <For each={workflows()?.names} fallback={<option value="">No workflow selected</option>}>{(workflow) =>
            <option value={workflow}>{workflow === defaultWorkflow ? `${workflow} (default)` : workflow}</option>
          }</For>
        </select></label>
        <Show when={workflows.loading}><p role="status">Loading review workflows…</p></Show>
        <Show when={!workflows.loading && workflows()?.error}>{(message) => <>
          <p class="error" role="alert">{message()}</p>
          <button type="button" onClick={() => void refreshWorkflows()}>Retry loading workflows</button>
        </>}</Show>
        <Show when={!workflows.loading && workflows()?.names?.length === 0}>
          <p role="status">No review workflows are available for this project.</p>
        </Show>
        <label class="field">Git revision<input name="revision" class="input" required pattern="[a-f0-9]{40}|[a-f0-9]{64}" /></label>
        <label class="field">Patch file<input name="patch" type="file" accept=".patch,.diff,text/plain" required /></label>
        <label class="field">Review instructions<textarea name="prompt" rows={3} class="input" required maxlength={8192} /></label>
        <Show when={error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
        <button class="review-action" type="submit" disabled={busy() || workflows.loading || !workflows()?.names?.length}>Submit review</button>
      </form>
    </details>
  </section>;
}
