import { createResource, createSignal, For, onCleanup, Show } from "solid-js";
import type { CentralClient } from "./central-api";
import { errorMessage } from "./api";
import { isActive, labels, refreshesReview, ReviewDetails } from "./issue-reviews";
import { ModelBudget } from "./central-budget";
import { createTaskHistory } from "./central-task-history";
import { beginTaskRequest } from "./task-requests";

export function IssueReviewPanel(props: { client: CentralClient; project: string; issue: string }) {
  const [selected, select] = createSignal<string>();
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const history = createTaskHistory((cursor) => props.client.reviews(props.project, props.issue, cursor), "reviews");
  const [review, { refetch: refreshReview }] = createResource(selected, async (id) => {
    try { return { review: await props.client.review(id) }; }
    catch (cause) { return { error: errorMessage(cause, "Could not load the review.") }; }
  });

  const timer = window.setInterval(() => {
    if (!history.loading() && history.recent()?.tasks.some((entry) => isActive(entry.phase))) void history.refetch();
    if (!review.loading && selected() && (review()?.error || refreshesReview(review()?.review))) void refreshReview();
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
      <For each={history.tasks()} fallback={<Show when={!history.loading() && !history.error()}><li>No reviews.</li></Show>}>{(entry) => {
        const phase = () => {
          const current = review()?.review;
          return current?.id === entry.id ? current.phase : entry.phase;
        };
        return <li><button type="button" aria-pressed={selected() === entry.id} onClick={() => select(entry.id)}>
          <span>{entry.prompt}</span><span>{labels[phase()] ?? phase()}</span>
        </button></li>;
      }}</For>
    </ul>
    <Show when={history.olderError()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <Show when={history.nextCursor()}>
      <button type="button" disabled={history.loadingOlder()} onClick={() => void history.loadOlder()}>
        {history.loadingOlder() ? "Loading…" : "Load older reviews"}
      </button>
    </Show>
    <Show when={review()?.error}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <Show when={review()?.review}>{(current) => <>
      <ReviewDetails review={current()} busy={busy()} onCancel={(id) => void apply(async () => {
        await props.client.cancelReview(id);
        void refreshReview();
        void history.refetch();
      })} />
      <ModelBudget client={props.client} project={props.project}
        view={{ kind: "review", id: current().id, phase: current().phase }} />
    </>}</Show>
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
          if (!(file instanceof File) || file.size === 0 || file.size > 512 * 1024 ||
              typeof revision !== "string" || typeof prompt !== "string") {
            throw new Error("Choose a Git patch of up to 512 KiB and enter a revision and instructions.");
          }
          const project = props.project;
          const issueId = props.issue;
          const outcome = prompt.trim();
          const patch = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
          const input = { revision: revision.trim(), patch };
          const task = await beginTaskRequest({ kind: "review", project, issueId, outcome, ...input });
          const accepted = await props.client.submitReview({ requestId: task.requestId, project, issueId, outcome, review: input });
          task.acknowledge();
          select(accepted.id);
          form.reset();
          void history.refetch();
        });
      }}>
        <label class="field">Git revision<input name="revision" class="input" required pattern="[a-f0-9]{40}|[a-f0-9]{64}" /></label>
        <label class="field">Patch file<input name="patch" type="file" accept=".patch,.diff,text/plain" required /></label>
        <label class="field">Review instructions<textarea name="prompt" rows={3} class="input" required maxlength={8192} /></label>
        <Show when={error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
        <button class="review-action" type="submit" disabled={busy()}>Submit review</button>
      </form>
    </details>
  </section>;
}
