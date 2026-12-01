import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { errorMessage } from "./api";
import { budgetHoldMessage } from "./budget";
import type { CentralClient, ImplementationDetail, ImplementationTask, Issue } from "./central-api";
import { ImplementationAttempts, ImplementationProgress } from "./central-implementation-history";
import { taskGroupLink } from "./central-routes";
import { createTaskDetail } from "./central-task-detail";
import { createTaskHistory } from "./central-task-history";
import { CodeBlock } from "./code-block";
import { readInputArtifacts } from "./input-artifacts";
import { isActive as isReviewActive, labels as reviewLabels } from "./issue-reviews";
import { beginTaskRequest } from "./task-requests";
import { VerificationResults } from "./verification-results";

const labels: Record<ImplementationTask["state"], string> = {
  queued: "Queued", running: "Running", waiting: "Waiting",
  succeeded: "Succeeded", failed: "Failed", cancelled: "Cancelled",
};

function active(task: ImplementationTask) {
  return task.state === "queued" || task.state === "running" || task.state === "waiting";
}

function cancelling(task: ImplementationTask) {
  return active(task) && (task.cancelRequested || task.phase === "cancelling");
}

function status(task: ImplementationTask, hasQuestion = false) {
  if (cancelling(task)) return "Cancelling";
  if (task.state === "waiting") {
    if (task.budgetHold) return "Waiting for budget";
    if (hasQuestion) return "Waiting for input";
  }
  return labels[task.state];
}

export function IssueImplementationPanel(props: {
  client: CentralClient;
  project: string;
  issue: Issue;
  taskId?: string;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const [selected, select] = createSignal(props.taskId);
  createEffect(() => { select(props.taskId); });
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const history = createTaskHistory((cursor) => props.client.implementations(props.project, props.issue.id, cursor), "implementation tasks");
  const detail = createTaskDetail({
    selection: selected,
    load: (id) => props.client.implementation(id, { project: props.project, issueId: props.issue.id }),
    failureMessage: "Could not load the implementation task.",
  });

  const timer = window.setInterval(() => {
    const task = detail.data();
    if (!document.hidden && !busy() && !detail.loading() &&
        (detail.unavailable() || task && (active(task) || task.remoteReview && isReviewActive(task.remoteReview.phase)))) void detail.refetch();
  }, 2500);
  onCleanup(() => window.clearInterval(timer));

  async function apply(change: () => Promise<ImplementationDetail>) {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      const updated = await change();
      detail.replace(updated);
      void history.refetch();
    } catch (cause) {
      setError(errorMessage(cause, "Could not update the implementation task."));
    } finally {
      setBusy(false);
    }
  }

  return <section class="card issue-detail central-reviews" aria-labelledby="implementation-tasks-title">
    <h2 id="implementation-tasks-title">Implementation tasks</h2>
    <Show when={history.error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <ul class="central-review-list">
      <For each={history.ids()} fallback={<Show when={!history.initialLoading() && !history.error()}><li>No implementation tasks.</li></Show>}>
        {(id) => <Show when={history.task(id)}>{(task) => {
          const label = () => {
            const current = selected() === id ? detail.data() : undefined;
            return status(current ?? task(), current?.question != null);
          };
          return <li><button type="button" aria-pressed={selected() === id} onClick={() => select(id)}>
            <span>{task().outcome}</span><span>{label()}</span>
          </button></li>;
        }}</Show>}
      </For>
    </ul>
    <Show when={history.olderError()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <Show when={history.nextCursor()}>
      <button type="button" disabled={history.loadingOlder()} onClick={() => void history.loadOlder()}>
        {history.loadingOlder() ? "Loading…" : "Load older tasks"}
      </button>
    </Show>
    <Show when={detail.error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <Show when={detail.loading() && !detail.data()}><p role="status">Loading implementation task…</p></Show>
    <Show when={detail.data()}>{(current) =>
      <section aria-label="Implementation task details">
        <p role="status">{status(current(), current().question != null)}</p>
        <Show when={!cancelling(current()) && current().budgetHold}>{(hold) =>
          <p>{budgetHoldMessage(hold())}</p>
        }</Show>
        <dl class="issue-properties">
          <div><dt>Task</dt><dd><code>{current().id}</code></dd></div>
          <Show when={current().groupId}>{(id) => <div>
            <dt>Task group</dt>
            <dd><a href={taskGroupLink(id())} onClick={(event) => props.onFollow(event, taskGroupLink(id()))}>Open task group</a></dd>
          </div>}</Show>
          <div><dt>Phase</dt><dd>{current().phase}</dd></div>
          <Show when={current().commitSha}>{(commit) => <div><dt>Commit</dt><dd><code>{commit()}</code></dd></div>}</Show>
          <Show when={current().traceId}>{(trace) => <div><dt>Trace ID</dt><dd><code>{trace()}</code></dd></div>}</Show>
          <Show when={current().operatorSessionId}>{(sessionId) => <div><dt>Project operator session</dt><dd><code>{sessionId()}</code></dd></div>}</Show>
          <Show when={current().remoteReview}>{(review) => <div>
            <dt>Remote review</dt>
            <dd><a href={`#${review().id}`}>Open remote review</a> · {reviewLabels[review().phase]}</dd>
          </div>}</Show>
        </dl>
        <Show when={current().id} keyed>{(taskId) =>
          <ImplementationProgress loadPage={(cursor) => props.client.implementationEvents(taskId, cursor)} />
        }</Show>
        <ImplementationAttempts task={current()} />
        <Show when={current().inputArtifacts?.length}>
          <details>
            <summary>Input artifacts ({current().inputArtifacts?.length})</summary>
            <ul>
              <For each={current().inputArtifacts}>{(artifact) => (
                <li>
                  <strong>{artifact.name}</strong>
                  <dl class="metadata">
                    <dt>Size</dt><dd>{artifact.bytes.toLocaleString()} bytes</dd>
                    <dt>SHA-256</dt><dd><code>{artifact.sha256}</code></dd>
                  </dl>
                </li>
              )}</For>
            </ul>
          </details>
        </Show>
        <Show when={errorMessage(current().error, "")}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
        <Show when={current().implementationVerification}>{(verification) =>
          <section aria-labelledby="central-implementation-verification">
            <h3 id="central-implementation-verification">Required verification</h3>
            <VerificationResults
              verification={verification()}
              finished={!active(current())}
              heading="h4"
              loadArtifact={(artifact, signal) => props.client.verificationArtifact(current().id, artifact, signal)}
            />
          </section>
        }</Show>
        <Show when={current().resultDiff}>{(patch) => <details>
          <summary>Result diff</summary>
          <CodeBlock source={patch()} language="diff" label={current().patchSha256 ?? undefined} />
        </details>}</Show>
        <Show when={!cancelling(current()) && current().state === "waiting" && current().question?.id} keyed>{(questionId) => <>
          <h3>{current().question?.question}</h3>
          <p>{current().question?.reason}</p>
          <Show when={!current().answerPending} fallback={<p>Answer submitted</p>}>
            <form aria-label="Answer implementation question" onSubmit={(event) => {
              event.preventDefault();
              const id = current().id;
              const answer = new FormData(event.currentTarget).get("answer");
              if (typeof answer !== "string" || !answer.trim()) return;
              void apply(() => props.client.answerImplementation(id, questionId, answer));
            }}>
              <label class="field">Your answer<textarea name="answer" class="input" required rows={3} maxlength={4096} /></label>
              <button class="review-action" type="submit" disabled={busy()}>Send answer</button>
            </form>
          </Show>
        </>}</Show>
        <Show when={active(current()) && current().phase !== "reviewed" && !cancelling(current())}>
          <button type="button" disabled={busy()} onClick={() => {
            const id = current().id;
            void apply(() => props.client.cancelImplementation(id));
          }}>Cancel implementation</button>
        </Show>
      </section>
    }</Show>
    <Show when={error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <details>
      <summary>New implementation</summary>
      <form aria-label="Submit implementation" onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const value = form.get("outcome");
        if (typeof value !== "string" || !value.trim()) return;
        const outcome = value.trim();
        const { project, issue } = props;
        const issueId = issue.id;
        const files = form.getAll("inputArtifacts").filter((file): file is File => file instanceof File && file.name !== "");
        void apply(async () => {
          const inputArtifacts = await readInputArtifacts(files);
          const inputs = inputArtifacts.length ? { inputArtifacts } : {};
          const request = await beginTaskRequest({ kind: "implementation", project, issueId, outcome, ...inputs });
          const accepted = await props.client.submitImplementation({ requestId: request.requestId, project, issueId, outcome, ...inputs });
          request.acknowledge();
          select(accepted.id);
          return accepted;
        });
      }}>
        <label class="field">Desired outcome<textarea name="outcome" class="input" value={props.issue.description} required rows={3} maxlength={16_384} /></label>
        <label class="field">
          Input files
          <input name="inputArtifacts" type="file" multiple aria-describedby="implementation-input-limits" />
        </label>
        <p id="implementation-input-limits" class="field-description">Optional. Up to eight UTF-8 text files, 64 KiB total.</p>
        <button class="review-action" type="submit" disabled={busy()}>Submit implementation</button>
      </form>
    </details>
  </section>;
}
