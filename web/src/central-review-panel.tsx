import { createEffect, createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { isImplementationReviewId, type CentralClient, type ReviewTaskInput } from "./central-api";
import { errorMessage } from "./api";
import { labels, refreshesReview, ReviewDetails, type ReviewDetail } from "./issue-reviews";
import { ModelBudget } from "./central-budget";
import { createTaskDetail } from "./central-task-detail";
import { createTaskHistory } from "./central-task-history";
import { ReviewCriteriaField, reviewCriteria } from "./review-criteria-field";
import { ReviewWorkerCoverage } from "./review-worker-coverage";
import { beginTaskRequest } from "./task-requests";
import { devicesLink, deviceSetupLink, reviewLink } from "./central-routes";

const defaultWorkflow = "review";
type ReviewAction = "detail" | "submit";

function reviewFromFragment() {
  const id = window.location.hash.slice(1);
  return isImplementationReviewId(id) ? id : undefined;
}

export function IssueReviewPanel(props: {
  client: CentralClient;
  project: string;
  issue: string;
  reviewId?: string;
  onNavigate: (path: string) => void;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const [linkedReview, setLinkedReview] = createSignal(reviewFromFragment());
  const selected = () => props.reviewId ?? linkedReview();
  const [error, setError] = createSignal<{ action: ReviewAction; message: string }>();
  const [busy, setBusy] = createSignal(false);
  const [sourceOnly, setSourceOnly] = createSignal(false);
  const [composerOpen, setComposerOpen] = createSignal(false);
  const [workflowChoice, setWorkflowChoice] = createSignal<string>();
  const registerDevice = () => deviceSetupLink(props.project);
  const history = createTaskHistory((cursor) => props.client.reviews(props.project, props.issue, cursor), "reviews");
  const [workflows, { refetch: refreshWorkflows }] = createResource(() => props.project, async (project) => {
    try {
      const names = await props.client.reviewWorkflows(project);
      return { names: names.includes(defaultWorkflow) ? [defaultWorkflow, ...names.filter((name) => name !== defaultWorkflow)] : names };
    } catch (cause) {
      return { error: errorMessage(cause, "Could not load review workflows.") };
    }
  });
  const selectedWorkflow = () => {
    const names = workflows()?.names;
    const choice = workflowChoice();
    return choice && names?.includes(choice) ? choice : names?.[0];
  };
  const review = createTaskDetail({
    selection: selected,
    load: (id) => props.client.review(id, { project: props.project, issueId: props.issue }),
    failureMessage: "Could not load the review.",
  });

  function followFragment() {
    setLinkedReview(reviewFromFragment());
  }
  window.addEventListener("hashchange", followFragment);
  onCleanup(() => window.removeEventListener("hashchange", followFragment));
  createEffect(() => {
    if (selected()) {
      const section = linkedReview() ?? "central-selected-review";
      queueMicrotask(() => document.getElementById(section)?.focus());
    }
  });

  function chooseReview(id: string) {
    if (props.reviewId === id) return;
    setLinkedReview(undefined);
    props.onNavigate(reviewLink(props.project, props.issue, id));
  }

  const timer = window.setInterval(() => {
    if (!document.hidden && !busy() && !review.loading() &&
        (review.unavailable() || refreshesReview(review.data()))) void review.refetch();
  }, 2500);
  onCleanup(() => window.clearInterval(timer));

  function actionError(action: ReviewAction) {
    const failure = error();
    return failure?.action === action ? failure.message : undefined;
  }

  async function apply(action: ReviewAction, save: () => Promise<void>) {
    if (busy()) return;
    setBusy(true);
    setError(undefined);
    try { await save(); }
    catch (cause) { setError({ action, message: errorMessage(cause, "Could not update review.") }); }
    finally { setBusy(false); }
  }

  function updateReview(id: string, change: () => Promise<ReviewDetail>) {
    void apply("detail", async () => {
      const updated = await change();
      if (updated.id !== id) throw new Error("Central returned a different review.");
      if (selected() === id) {
        review.replace(updated);
        void review.refetch();
      }
      void history.refetch();
    });
  }

  return <section class="card issue-detail central-reviews" aria-labelledby="central-review-title">
    <h2 id="central-review-title">Reviews</h2>
    <Show when={history.error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <ul class="central-review-list">
      <For each={history.ids()} fallback={<Show when={!history.initialLoading() && !history.error()}><li>No reviews.</li></Show>}>
        {(id) => <Show when={history.task(id)}>{(entry) => {
          const phase = () => {
            const current = review.data();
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
    <section id={linkedReview() ?? "central-selected-review"} tabIndex={selected() ? -1 : undefined} aria-label={selected() ? "Selected review" : undefined}>
      <Show when={review.loading() && !review.data()}><p role="status">Loading review…</p></Show>
      <Show when={review.error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
      <Show when={review.data()}>{(current) => <>
        <ReviewDetails review={current()} busy={busy()} loadTranscript={props.client.reviewTranscript}
          onCancel={(id) => updateReview(id, () => props.client.cancelReview(id))}
          onAnswer={(id, questionId, answer) => updateReview(id, () => props.client.answerReview(id, questionId, answer))}
          workerSetup={(state) => {
            const needsDevice = state === "no_online_workers";
            const path = needsDevice ? registerDevice() : devicesLink(props.project);
            return <a href={path} onClick={(event) => props.onFollow(event, path)}>
              {needsDevice ? "Register a Device" : "View Devices and workers"}
            </a>;
          }} />
        <Show when={actionError("detail")}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
        <ModelBudget client={props.client} project={props.project}
          view={{ kind: "review", id: current().id, phase: current().phase }} />
      </>}</Show>
    </section>
    <details onToggle={(event) => setComposerOpen(event.currentTarget.open)}>
      <summary>New review</summary>
      <form aria-label="Submit review" onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const data = new FormData(form);
        void apply("submit", async () => {
          const revision = data.get("revision");
          const prompt = data.get("prompt");
          const workflow = data.get("workflow");
          const snapshot = data.get("sourceSnapshot");
          if (typeof revision !== "string" || typeof prompt !== "string") {
            throw new Error("Enter a Git revision and review instructions.");
          }
          if (typeof workflow !== "string" || workflows.loading || !workflows()?.names?.includes(workflow)) {
            throw new Error("Choose an available review workflow.");
          }
          const sourceSnapshotSha256 = typeof snapshot === "string" ? snapshot.trim() : "";
          const sourceOnly = data.has("sourceOnly");
          if ((sourceOnly || sourceSnapshotSha256) && !/^[a-f0-9]{64}$/.test(sourceSnapshotSha256)) {
            throw new Error("Enter the 64-digit SHA-256 of a registered source snapshot.");
          }
          const project = props.project;
          const issueId = props.issue;
          const outcome = prompt.trim();
          const criteria = reviewCriteria(data);
          const acceptance = criteria.length ? { criteria } : {};
          const target = { revision: revision.trim(), ...(workflow !== defaultWorkflow && { workflow }) };
          let input: ReviewTaskInput;
          if (sourceOnly) {
            input = { ...target, sourceSnapshotSha256 };
          } else {
            const file = data.get("patch");
            if (!(file instanceof File) || file.size === 0 || file.size > 512 * 1024) {
              throw new Error("Choose a nonempty Git patch of up to 512 KiB.");
            }
            const patch = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
            input = { ...target, patch, ...(sourceSnapshotSha256 && { sourceSnapshotSha256 }) };
          }
          const task = await beginTaskRequest({ kind: "review", project, issueId, outcome, ...input, ...acceptance });
          const accepted = await props.client.submitReview({ requestId: task.requestId, project, issueId, outcome, review: input, ...acceptance });
          task.acknowledge();
          chooseReview(accepted.id);
          form.reset();
          setSourceOnly(false);
          setWorkflowChoice(undefined);
          void history.refetch();
        });
      }}>
        <label class="field">Workflow<select name="workflow" class="input"
          disabled={workflows.loading || !workflows()?.names?.length} required
          onChange={(event) => setWorkflowChoice(event.currentTarget.value)}>
          <For each={workflows()?.names} fallback={<option value="">No workflow selected</option>}>{(workflow) =>
            <option value={workflow} selected={workflow === selectedWorkflow()}>
              {workflow === defaultWorkflow ? `${workflow} (default)` : workflow}
            </option>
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
        <label><input type="checkbox" name="sourceOnly" checked={sourceOnly()} disabled={busy()}
          onChange={(event) => setSourceOnly(event.currentTarget.checked)} /> Source snapshot only</label>
        <Show when={composerOpen() && selectedWorkflow()} fallback={
          <a href={registerDevice()} onClick={(event) => props.onFollow(event, registerDevice())}>Register a Device</a>
        }>{(workflow) =>
          <ReviewWorkerCoverage client={props.client} project={props.project} workflow={workflow()}
            sourceOnly={sourceOnly()} onFollow={props.onFollow} />
        }</Show>
        <div hidden={sourceOnly()}>
          <label class="field">Patch file<input name="patch" type="file" accept=".patch,.diff,text/plain"
            disabled={busy() || sourceOnly()} required={!sourceOnly()} /></label>
        </div>
        <label class="field">Registered source snapshot (SHA-256){sourceOnly() ? "" : " · Optional"}
          <input name="sourceSnapshot" class="input" required={sourceOnly()} disabled={busy()}
            pattern="[a-f0-9]{64}" maxlength={64} spellcheck={false} />
        </label>
        <label class="field">Review instructions<textarea name="prompt" rows={3} class="input" required maxlength={8192} /></label>
        <ReviewCriteriaField disabled={busy()} />
        <Show when={actionError("submit")}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
        <button class="review-action" type="submit" disabled={busy() || workflows.loading || !workflows()?.names?.length}>Submit review</button>
      </form>
    </details>
  </section>;
}
