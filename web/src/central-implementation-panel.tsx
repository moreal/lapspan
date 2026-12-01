import { createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { errorMessage } from "./api";
import type { CentralClient, ImplementationDetail, ImplementationTask, Issue } from "./central-api";
import { createTaskHistory } from "./central-task-history";
import { CodeBlock } from "./code-block";
import { beginTaskRequest } from "./task-requests";

const labels: Record<ImplementationTask["state"], string> = {
  queued: "Queued", running: "Running", waiting: "Waiting for input",
  succeeded: "Succeeded", failed: "Failed", cancelled: "Cancelled",
};

function active(task: ImplementationTask) {
  return task.state === "queued" || task.state === "running" || task.state === "waiting";
}

function cancelling(task: ImplementationTask) {
  return active(task) && (task.cancelRequested || task.phase === "cancelling");
}

function status(task: ImplementationTask) {
  return cancelling(task) ? "Cancelling" : labels[task.state];
}

export function IssueImplementationPanel(props: { client: CentralClient; project: string; issue: Issue }) {
  const [selected, select] = createSignal<string>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const history = createTaskHistory((cursor) => props.client.implementations(props.project, props.issue.id, cursor), "implementation tasks");
  const [detail, { refetch, mutate }] = createResource(selected, async (id) => {
    try { return { task: await props.client.implementation(id) }; }
    catch (cause) { return { error: errorMessage(cause, "Could not load the implementation task.") }; }
  });
  const selectedTask = () => {
    const task = detail()?.task;
    return task?.id === selected() ? task : undefined;
  };

  const timer = window.setInterval(() => {
    if (!history.loading() && history.recent()?.tasks.some(active)) void history.refetch();
    const current = detail();
    if (!busy() && !detail.loading && selected() && (current?.error || current?.task && active(current.task))) void refetch();
  }, 2500);
  onCleanup(() => window.clearInterval(timer));

  async function apply(change: () => Promise<ImplementationDetail>) {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      const updated = await change();
      if (selected() === updated.id) mutate({ task: updated });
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
      <For each={history.tasks()} fallback={<Show when={!history.loading() && !history.error()}><li>No implementation tasks.</li></Show>}>
        {(task) => {
          const label = () => {
            const current = selectedTask();
            return status(current?.id === task.id ? current : task);
          };
          return <li><button type="button" aria-pressed={selected() === task.id} onClick={() => select(task.id)}>
            <span>{task.outcome}</span><span>{label()}</span>
          </button></li>;
        }}
      </For>
    </ul>
    <Show when={history.olderError()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <Show when={history.nextCursor()}>
      <button type="button" disabled={history.loadingOlder()} onClick={() => void history.loadOlder()}>
        {history.loadingOlder() ? "Loading…" : "Load older tasks"}
      </button>
    </Show>
    <Show when={!detail.loading && detail()?.error}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <Show when={detail.loading && !selectedTask()}><p role="status">Loading implementation task…</p></Show>
    <Show when={selectedTask()}>{(current) =>
      <section aria-label="Implementation task details">
        <p role="status">{status(current())}</p>
        <dl class="issue-properties">
          <div><dt>Task</dt><dd><code>{current().id}</code></dd></div>
          <div><dt>Phase</dt><dd>{current().phase}</dd></div>
          <Show when={current().commitSha}>{(commit) => <div><dt>Commit</dt><dd><code>{commit()}</code></dd></div>}</Show>
          <Show when={current().traceId}>{(trace) => <div><dt>Trace</dt><dd><code>{trace()}</code></dd></div>}</Show>
        </dl>
        <Show when={errorMessage(current().error, "")}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
        <Show when={current().implementationVerification}>{(verification) => <>
          <h3>Verification</h3>
          <ul><For each={verification().checks}>{(check) => <li>{check.id} · {check.status}</li>}</For></ul>
        </>}</Show>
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
        const value = new FormData(event.currentTarget).get("outcome");
        if (typeof value !== "string" || !value.trim()) return;
        const outcome = value.trim();
        const { project, issue } = props;
        const issueId = issue.id;
        void apply(async () => {
          const request = await beginTaskRequest({ kind: "implementation", project, issueId, outcome });
          const accepted = await props.client.submitImplementation({ requestId: request.requestId, project, issueId, outcome });
          request.acknowledge();
          select(accepted.id);
          return accepted;
        });
      }}>
        <label class="field">Desired outcome<textarea name="outcome" class="input" value={props.issue.description} required rows={3} maxlength={16_384} /></label>
        <button class="review-action" type="submit" disabled={busy()}>Submit implementation</button>
      </form>
    </details>
  </section>;
}
