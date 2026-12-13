import { createResource, For, Show } from "solid-js";
import type { CentralClient, WorkspaceTask } from "../central-api";
import { implementationLink, reviewLink } from "../central-routes";
import type { ReviewDetail } from "../issue-reviews";
import { TraceReference } from "../trace-reference";
import { Status, Text } from "../ui";
import type { InsightsClient } from "./data";
import { Trajectory } from "./trajectory";
import { Usage } from "./usage";

export type ProjectReader = InsightsClient & Pick<CentralClient, "review">;
export type Follow = (event: MouseEvent, path: string) => void;

function ReviewStages(props: { review: ReviewDetail }) {
  const stages = () => props.review.stageOrder ?? Object.keys(props.review.stages);
  return <section class="ins-stages">
    <Text role="section" as="h3">Review trajectory</Text>
    <For each={stages()}>{name => <Show when={props.review.stages[name]}>{stage =>
      <div class="ins-stage">
        <div class="ins-flex"><strong>{name}</strong><Status phase={stage().state} /></div>
        <Show when={stage().workerWait}>{wait => <p>{wait().state.replaceAll("_", " ")}</p>}</Show>
        <For each={stage().attempts}>{attempt => <div class="ins-flex">
          <span>{attempt.key.device} / {attempt.key.worker}</span>
          <span>{attempt.state} {attempt.started_at_ms != null && attempt.finished_at_ms != null
            ? `· ${((attempt.finished_at_ms - attempt.started_at_ms) / 1000).toFixed(1)}s` : ""}</span>
        </div>}</For>
      </div>
    }</Show>}</For>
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
  const [usage] = createResource(source, async ({ id, project }) => {
    try {
      const report = await props.client.budget(project, id);
      if (report.project === project && report.run === id) return report;
    } catch { return undefined; }
  });
  const current = () => detail()?.id === props.task.id && detail()?.kind === props.task.kind ? detail() : undefined;
  const url = () => (props.task.kind === "review" ? reviewLink : implementationLink)(
    props.task.project, props.task.issueId, props.task.id);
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
      return <>
        <Show when={!result().value}><p role="alert">Run details unavailable. Refresh to try again.</p></Show>
        <Show when={implementation()}>{task => <>
          <Show when={task().commitSha && task().state === "succeeded"}>
            <p class="ins-success">Applied · <code>{task().commitSha}</code></p>
          </Show>
          <Show when={task().state !== "succeeded" && task().phase === "reviewed"}><p>Reviewed · application not confirmed</p></Show>
          <Show when={task().question}>{q => <p class="ins-note">{q().question}</p>}</Show>
          <Trajectory detail={task()} now={props.now ?? Date.now()} onFollow={props.onFollow} />
          <Show when={task().implementationReviews?.length}>
            <details class="ins-verdict">
              <summary>Independent reviews · {task().implementationReviews?.length}</summary>
              <For each={task().implementationReviews}>{review => <p>
                <strong>{review.focus} · {review.approved ? "Approved" : "Changes requested"}</strong> · <code>{review.patchSha256.slice(0, 10)}</code> {review.reason}
              </p>}</For>
            </details>
          </Show>
        </>}</Show>
        <Show when={review()}>{r => <ReviewStages review={r()} />}</Show>
      </>;
    }}</Show>
    <Show when={usage()?.run === props.task.id ? usage() : undefined} fallback={
      <p>{usage.loading ? "Loading usage…" : "Run usage unavailable"}</p>
    }>{report => <Usage report={report()} />}</Show>
  </section>;
}
