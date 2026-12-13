import { createResource, createSignal, For, Show } from "solid-js";
import type { CentralClient, WorkspaceTask } from "../central-api";
import { implementationLink, reviewLink } from "../central-routes";
import type { ReviewDetail } from "../issue-reviews";
import { refreshWhenVisible } from "../visible-refresh";
import { TraceReference } from "../trace-reference";
import { ReviewConversationPanel, type LoadReviewConversation } from "../review-conversation";
import { ActionButton, Status, Text } from "../ui";
import { AgentAvatar } from "../ui/agent-avatar";
import type { InsightsClient } from "./data";
import { Trajectory } from "./trajectory";
import { Usage } from "./usage";

export type ProjectReader = InsightsClient & Pick<CentralClient, "review"> & Partial<Pick<CentralClient, "reviewTranscript">>;
export type Follow = (event: MouseEvent, path: string) => void;

function ReviewStages(props: { review: ReviewDetail; transcript?: LoadReviewConversation }) {
  const [selected, setSelected] = createSignal<{ id: string; stage: string; generation: number; opener: HTMLButtonElement }>();
  const stages = () => props.review.stageOrder ?? Object.keys(props.review.stages);
  return <section class="ins-stages">
    <Text role="section" as="h3">Review trajectory</Text>
    <For each={stages()}>{name => <Show when={props.review.stages[name]}>{stage =>
      <div class="ins-stage">
        <div class="ins-flex"><strong>{name}</strong><Status phase={stage().state} /></div>
        <Show when={stage().workerWait}>{wait => <p>{wait().state.replaceAll("_", " ")}</p>}</Show>
        <Show when={stage().reportVerdict}>{verdict => <p>Report · {verdict().replaceAll("_", " ")}</p>}</Show>
        <For each={stage().attempts}>{attempt => <div class="ins-flex">
          <span>#{attempt.key.generation ?? "—"} · {attempt.key.device} / {attempt.key.worker}</span>
          <span>{attempt.state} {attempt.started_at_ms != null && attempt.finished_at_ms != null
            ? `· ${((attempt.finished_at_ms - attempt.started_at_ms) / 1000).toFixed(1)}s` : ""}</span>
          <Show when={attempt.modelFailure}>{failure => <span>{failure().replaceAll("_", " ")}</span>}</Show>
          <Show when={props.transcript && attempt.transcriptAvailable && attempt.key.generation}>{generation =>
            <ActionButton variant="tertiary" onClick={event => setSelected({
              id: props.review.id, stage: name, generation: generation(), opener: event.currentTarget,
            })}>Inspect conversation</ActionButton>}
          </Show>
        </div>}</For>
      </div>
    }</Show>}</For>
    <Show when={props.transcript}>{load =>
      <Show when={selected()?.id === props.review.id && selected()} keyed>{attempt =>
        <ReviewConversationPanel id="trajectory-review-conversation"
          heading={`${attempt.stage} · Attempt #${attempt.generation}`}
          load={signal => load()(attempt.id, attempt, signal)}
          close={() => { setSelected(undefined); attempt.opener.focus(); }} />}
      </Show>}
    </Show>
    <Show when={props.review.error}>{message => <p class="error">{message()}</p>}</Show>
    <Show when={props.review.question}>{q => <p class="ins-note">{q().question}</p>}</Show>
    <Show when={props.review.traceId}>Trace <TraceReference id={props.review.traceId} /></Show>
  </section>;
}

export function RunDetail(props: {
  client: ProjectReader;
  task: WorkspaceTask;
  onFollow: Follow;
  now?: number;
  preview?: boolean;
}) {
  const source = () => props.task;
  const [detail] = createResource(source, async ({ kind, id, project, issueId }) => {
    const scope = { project, issueId };
    try {
      return kind === "implementation"
        ? { id, kind, value: await props.client.implementation(id, scope) }
        : { id, kind, value: await props.client.review(id, scope) };
    } catch { return { id, kind, value: undefined }; }
  });
  const [usage, { refetch: refreshUsage }] = createResource(source, async ({ id, project }) => {
    try {
      const report = await props.client.budget(project, id);
      if (report.project === project && report.run === id) return report;
    } catch { return undefined; }
  });
  refreshWhenVisible(() => void refreshUsage(), () =>
    !props.preview && props.task.state === "running" && !usage.loading);
  const scopedUsage = () => usage()?.run === props.task.id && usage()?.project === props.task.project ? usage() : undefined;
  const current = () => detail()?.id === props.task.id && detail()?.kind === props.task.kind ? detail() : undefined;
  const url = (id = props.task.id) => (props.task.kind === "review" ? reviewLink : implementationLink)(
    props.task.project, props.task.issueId, id);
  return <section class="ins-run" aria-label="Selected run">
    <div class="ins-flex">
      <span>{props.task.kind === "review" ? "Review" : "Implementation"} · {props.task.phase.replaceAll("_", " ")}</span>
      <Status phase={props.task.state} label={props.task.needsAnswer ? "Needs input" : props.task.state} />
    </div>
    <Text role="section" as="h3">{props.task.outcome}</Text>
    <div class="ins-flex">
      <small>{props.task.issueTitle} · {new Date(props.task.createdAtMs).toLocaleString()}</small>
      <Show when={!props.preview}><a href={url()} onClick={e => props.onFollow(e, url())}>Open run ↗</a></Show>
    </div>
    <Show when={current()} fallback={<p role="status">Loading trajectory…</p>}>{result => {
      const implementation = () => {
        const data = result();
        return data.kind === "implementation" ? data.value : undefined;
      };
      const review = () => {
        const data = result();
        return data.kind === "review" ? data.value : undefined;
      };
      const retryOf = () => implementation()?.retryOfTaskId ?? review()?.retryOf;
      return <>
        <Show when={!props.preview && retryOf()}>{original =>
          <p>Retry of <a href={url(original())} onClick={event => props.onFollow(event, url(original()))}>{original()}</a></p>}
        </Show>
        <Show when={!result().value}><p role="alert">Run details unavailable. Refresh to try again.</p></Show>
        <Show when={implementation()}>{task => <>
          <Show when={task().commitSha && task().state === "succeeded"}>
            <p class="ins-success"><AgentAvatar agent="ship" size="inline" /><span>Applied · <code>{task().commitSha}</code></span></p>
          </Show>
          <Show when={task().state !== "succeeded" && task().phase === "reviewed"}><p>Reviewed · application not confirmed</p></Show>
          <Show when={task().question}>{q => <p class="ins-note">{q().question}</p>}</Show>
          <Trajectory detail={task()} modelCalls={scopedUsage()?.modelCalls} now={props.now ?? Date.now()} onFollow={props.onFollow} />
          <Show when={!props.preview && task().retries?.length}>
            <details>
              <summary>Reruns · {task().retries?.length}</summary>
              <For each={task().retries}>{retry => <div class="ins-flex">
                <a href={url(retry.id)} onClick={event => props.onFollow(event, url(retry.id))}>{retry.outcome}</a>
                <Status phase={retry.state} label={retry.state} />
              </div>}</For>
            </details>
          </Show>
          <Show when={task().implementationReviews?.length}>
            <details class="ins-verdict">
              <summary>Independent reviews · {task().implementationReviews?.length}</summary>
              <For each={task().implementationReviews}>{review => <p>
                <strong>{review.focus} · {review.approved ? "Approved" : "Changes requested"}</strong> · <code>{review.patchSha256.slice(0, 10)}</code> {review.reason}
              </p>}</For>
            </details>
          </Show>
        </>}</Show>
        <Show when={review()}>{r => <ReviewStages review={r()} transcript={props.client.reviewTranscript} />}</Show>
      </>;
    }}</Show>
    <Show when={scopedUsage()} fallback={
      <p>{usage.loading ? "Loading usage…" : "Run usage unavailable"}</p>
    }>{report => <Usage report={report()} />}</Show>
  </section>;
}
