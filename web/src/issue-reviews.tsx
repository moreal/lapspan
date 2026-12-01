import { createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { TextField } from "@kobalte/core/text-field";
import { errorMessage } from "./api";
import { DataTable, StatusLabel } from "./data-table";

export const labels: Record<string, string> = {
  planning: "Planning", reviewing: "Reviewing", synthesizing: "Synthesizing", cancelling: "Cancelling",
  completed: "Completed", partial: "Partially completed", failed: "Failed", cancelled: "Cancelled",
  queued: "Queued", leased: "Running", succeeded: "Succeeded", blocked: "Waiting for model budget", expired: "Expired",
};

const stageLabels = new Map([
  ["plan", "Plan"],
  ["correctness", "Correctness"],
  ["tests", "Tests"],
  ["synthesis", "Synthesis"],
]);
const defaultStageOrder = [...stageLabels.keys()];

const reportVerdicts = {
  accepted: { label: "Report accepted" },
  invalid_report: { label: "Report rejected", reason: "The worker returned an invalid report." },
  unsupported_citation: { label: "Report rejected", reason: "A citation does not match the submitted diff." },
} satisfies Record<string, { label: string; reason?: string }>;

type ReportVerdict = keyof typeof reportVerdicts;

function isReportVerdict(value: unknown): value is ReportVerdict {
  return typeof value === "string" && Object.hasOwn(reportVerdicts, value);
}

export interface ReviewSummary {
  id: string;
  prompt: string;
  phase: string;
  revision: string;
  workflow?: string;
}

interface Finding {
  file: string;
  line: number;
  message: string;
  severity: string;
}

interface ReviewAttempt {
  key: { job?: string; generation?: number; device: string; worker: string };
  state?: string;
  started_at_ms?: number | null;
  finished_at_ms?: number | null;
  expires_at_ms?: number | null;
  resumed_at_ms?: number | null;
  cleanup_confirmed_at_ms?: number | null;
}

interface ReviewStage {
  state: string;
  reportVerdict?: ReportVerdict;
  attempts: ReviewAttempt[];
}

export interface ReviewDetail extends ReviewSummary {
  traceId: string;
  findings: Finding[] | null;
  error: string | null;
  cancellationCleanup?: "unconfirmed" | "confirmed" | "not_required" | null;
  stageOrder?: string[];
  stages: Record<string, ReviewStage>;
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isReviewIdentifier(value: unknown): value is string {
  return typeof value === "string" && /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,128}$/.test(value);
}

export function summary(value: unknown): value is ReviewSummary {
  return record(value) && typeof value.id === "string" && typeof value.prompt === "string" &&
    typeof value.phase === "string" && typeof value.revision === "string" &&
    (value.workflow === undefined || isReviewIdentifier(value.workflow));
}

function timestamp(value: unknown): boolean {
  return value == null || (typeof value === "number" && Number.isSafeInteger(value) &&
    value >= 0 && value <= 8_640_000_000_000_000);
}

function reviewAttempt(value: unknown): value is ReviewAttempt {
  return record(value) && record(value.key) && typeof value.key.device === "string" && typeof value.key.worker === "string" &&
    (value.key.job === undefined || typeof value.key.job === "string") &&
    (value.key.generation === undefined || (typeof value.key.generation === "number" &&
      Number.isSafeInteger(value.key.generation) && value.key.generation > 0)) &&
    (value.state === undefined || typeof value.state === "string") &&
    timestamp(value.started_at_ms) && timestamp(value.finished_at_ms) && timestamp(value.expires_at_ms) &&
    timestamp(value.resumed_at_ms) && timestamp(value.cleanup_confirmed_at_ms);
}

function stage(value: unknown): value is ReviewStage {
  return record(value) && typeof value.state === "string" && Array.isArray(value.attempts) &&
    (value.reportVerdict === undefined || isReportVerdict(value.reportVerdict)) &&
    value.attempts.every(reviewAttempt);
}

function finding(value: unknown): boolean {
  return record(value) && typeof value.file === "string" && Number.isSafeInteger(value.line) &&
    typeof value.message === "string" && typeof value.severity === "string";
}

export function detail(value: unknown): value is ReviewDetail {
  return record(value) && typeof value.traceId === "string" &&
    (value.error === null || typeof value.error === "string") && record(value.stages) &&
    (value.stageOrder === undefined || (Array.isArray(value.stageOrder) && value.stageOrder.length >= 3 &&
      value.stageOrder.at(0) === "plan" && value.stageOrder.at(-1) === "synthesis" &&
      value.stageOrder.every(isReviewIdentifier) &&
      new Set(value.stageOrder).size === value.stageOrder.length)) &&
    (value.cancellationCleanup == null || value.cancellationCleanup === "unconfirmed" ||
      value.cancellationCleanup === "confirmed" || value.cancellationCleanup === "not_required") &&
    Object.values(value.stages).every(stage) &&
    (value.findings === null || (Array.isArray(value.findings) && value.findings.every(finding))) && summary(value);
}

async function request(path: string, options?: RequestInit): Promise<unknown> {
  const response = await fetch(path, { ...options, signal: AbortSignal.timeout(10_000) });
  const value: unknown = await response.json();
  if (!response.ok) throw new Error(record(value) && typeof value.error === "string"
    ? value.error : "Could not load Central reviews.");
  return value;
}

export function isActive(phase: string) {
  return ["planning", "reviewing", "synthesizing", "cancelling"].includes(phase);
}

export function refreshesReview(review: ReviewDetail | undefined) {
  return !!review && (isActive(review.phase) || review.cancellationCleanup === "unconfirmed");
}

export function IssueReviews(props: { issueId: string }) {
  const base = () => `/api/issues/${encodeURIComponent(props.issueId)}/central-reviews`;
  const [selection, select] = createSignal<string>();
  const [prompt, setPrompt] = createSignal("");
  const [requestId, setRequestId] = createSignal<string>();
  const [actionError, setActionError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [history, { refetch: refreshHistory }] = createResource(base, async (path) => {
    try {
      const value = await request(path);
      if (!record(value) || typeof value.enabled !== "boolean" ||
          !Array.isArray(value.reviews) || !value.reviews.every(summary)) {
        throw new Error("Central returned an invalid review history.");
      }
      return { enabled: value.enabled, reviews: value.reviews };
    } catch (error) {
      return { error: errorMessage(error, "Could not load Central reviews.") };
    }
  });
  const [review, { refetch: refreshReview }] = createResource(selection, async (id) => {
    try {
      const value = await request(`${base()}/${encodeURIComponent(id)}`);
      if (!detail(value)) throw new Error("Central returned invalid review details.");
      return { review: value };
    } catch (error) {
      return { error: errorMessage(error, "Could not load the review.") };
    }
  });
  const timer = window.setInterval(() => {
    if (!history.loading && history()?.reviews?.some(({ phase }) => isActive(phase))) void refreshHistory();
    if (!review.loading && selection() && (review()?.error || refreshesReview(review()?.review))) void refreshReview();
  }, 2500);
  onCleanup(() => window.clearInterval(timer));

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    setBusy(true);
    setActionError("");
    const id = requestId() ?? crypto.randomUUID();
    setRequestId(id);
    try {
      const result = await request(base(), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: prompt().trim(), requestId: id }),
      });
      if (!record(result) || typeof result.id !== "string") throw new Error("Central returned an invalid review ID.");
      select(result.id);
      setRequestId(undefined);
      setPrompt("");
      void refreshHistory();
    } catch (error) {
      setActionError(errorMessage(error, "Could not submit the review."));
    } finally {
      setBusy(false);
    }
  }

  async function cancel(id: string) {
    setBusy(true);
    setActionError("");
    try {
      await request(`${base()}/${encodeURIComponent(id)}/cancel`, { method: "POST" });
      void refreshReview();
      void refreshHistory();
    } catch (error) {
      setActionError(errorMessage(error, "Could not cancel the review."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Show when={history()?.enabled || history()?.error}>
      <section class="card issue-detail central-reviews" aria-labelledby="central-reviews">
        <h2 id="central-reviews">Central reviews</h2>
        <Show when={history()?.error}>{(error) => <>
          <p class="error" role="alert">{error()}</p>
          <button type="button" disabled={history.loading} onClick={() => void refreshHistory()}>Retry</button>
        </>}</Show>
        <Show when={history()?.enabled}>
          <form onSubmit={submit}>
            <TextField class="field" required disabled={busy()} value={prompt()} onChange={(value) => {
              setPrompt(value);
              setRequestId(undefined);
            }}>
              <TextField.Label>Review instructions</TextField.Label>
              <TextField.TextArea class="input" rows={3} maxlength={8192} />
            </TextField>
            <p>Reviews the current Git changes, or the latest commit when the worktree is clean.</p>
            <button class="review-action" disabled={busy() || !prompt().trim()} type="submit">Start Central review</button>
          </form>
          <Show when={actionError()}>{(error) => <p class="error" role="alert">{error()}</p>}</Show>
          <Show when={history()?.reviews?.length} fallback={<p>No Central reviews yet.</p>}>
            <ul class="central-review-list">
              <For each={history()?.reviews}>{(entry) =>
                <li><button type="button" aria-pressed={selection() === entry.id} onClick={() => select(entry.id)}>
                  <span>{entry.prompt}</span><span>{labels[entry.phase] ?? entry.phase}</span>
                </button></li>
              }</For>
            </ul>
          </Show>
          <Show when={review.loading && !review()}><p role="status">Loading review…</p></Show>
          <Show when={review()?.error}>{(error) => <p class="error" role="alert">{error()}</p>}</Show>
          <Show when={review()?.review}>{(current) =>
            <ReviewDetails review={current()} busy={busy()} onCancel={(id) => void cancel(id)} />
          }</Show>
        </Show>
      </section>
    </Show>
  );
}

const attemptColumns = ["Stage", "Attempt", "Status", "Device", "Worker", "Timing"];
const attemptDate = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "medium" });

function reviewStage(review: ReviewDetail, id: string) {
  return Object.hasOwn(review.stages, id) ? review.stages[id] : undefined;
}

function reviewStateLabel(state: string) {
  return Object.hasOwn(labels, state) ? labels[state] : state;
}

function ReviewAttemptHistory(props: { review: ReviewDetail }) {
  const attempts = () => [...new Set([
    ...(props.review.stageOrder ?? defaultStageOrder), ...Object.keys(props.review.stages),
  ])].flatMap(stage => reviewStage(props.review, stage)?.attempts.map(attempt => ({ stage, attempt })) ?? []);
  return (
    <Show when={attempts().length}>
      <details class="review-attempt-history">
        <summary>Attempt history ({attempts().length})</summary>
        <DataTable label="Review attempt history" columns={attemptColumns}>
          <For each={attempts()}>{({ stage, attempt }) => {
            const times = [
              { label: "Started", value: attempt.started_at_ms },
              { label: "Lease deadline", value: attempt.expires_at_ms },
              { label: "Finished", value: attempt.finished_at_ms },
              { label: "Resumed", value: attempt.resumed_at_ms },
              { label: "Cleanup confirmed", value: attempt.cleanup_confirmed_at_ms },
            ].flatMap(({ label, value }) => value == null ? [] : [{ label, value }]);
            return <tr>
              <td>{stageLabels.get(stage) ?? stage}</td>
              <th scope="row">
                <span>{attempt.key.generation == null ? "—" : `#${attempt.key.generation}`}</span>
                <Show when={attempt.key.job}>{(job) => <code class="review-attempt-job">{job()}</code>}</Show>
              </th>
              <td><Show when={attempt.state} fallback="—">{(state) =>
                <StatusLabel phase={state()} label={reviewStateLabel(state())} />
              }</Show></td>
              <td><code>{attempt.key.device}</code></td>
              <td><code>{attempt.key.worker}</code></td>
              <td><Show when={times.length} fallback="—">
                <dl class="review-attempt-times">
                  <For each={times}>{({ label, value }) =>
                    <><dt>{label}</dt><dd><time dateTime={new Date(value).toISOString()}>{attemptDate.format(value)}</time></dd></>
                  }</For>
                </dl>
              </Show></td>
            </tr>;
          }}</For>
        </DataTable>
      </details>
    </Show>
  );
}

export function ReviewDetails(props: { review: ReviewDetail; busy: boolean; onCancel: (id: string) => void }) {
  const current = () => props.review;
  const budgetBlocked = () => Object.values(current().stages).some((stage) => stage.state === "blocked");
  const cleanupLabels = {
    confirmed: "Process termination confirmed",
    unconfirmed: "Process termination unconfirmed",
    not_required: "No process cleanup required",
  };
  return (
    <section aria-label="Central review details">
      <h3 aria-live="polite">{labels[current().phase] ?? current().phase}</h3>
      <dl class="issue-properties">
        <div><dt>Revision</dt><dd><code>{current().revision.slice(0, 12)}</code></dd></div>
        <Show when={current().workflow}>{(workflow) => <div><dt>Workflow</dt><dd><code>{workflow()}</code></dd></div>}</Show>
        <div><dt>Trace</dt><dd><code>{current().traceId}</code></dd></div>
        <Show when={current().cancellationCleanup}>{(cleanup) =>
          <div><dt>Cancellation cleanup</dt><dd>{cleanupLabels[cleanup()]}</dd></div>
        }</Show>
      </dl>
      <ul class="central-review-stages">
        <For each={current().stageOrder ?? defaultStageOrder}>{(id) => {
          const entry = () => reviewStage(current(), id);
          const worker = () => entry()?.attempts.at(-1)?.key;
          const verdict = () => entry()?.reportVerdict;
          return <li><strong class="implementation-summary">{stageLabels.get(id) ?? id}</strong>
            <Show when={verdict()} fallback={<span>{reviewStateLabel(entry()?.state ?? "Pending")}</span>}>{(key) => {
              const description = (): { label: string; reason?: string } => reportVerdicts[key()];
              return <><span>{description().label}</span><Show when={description().reason}>{(reason) => <small>{reason()}</small>}</Show></>;
            }}</Show>
            <Show when={worker()}>{(key) => <small>{key().device} / {key().worker}</small>}</Show>
          </li>;
        }}</For>
      </ul>
      <ReviewAttemptHistory review={current()} />
      <Show when={budgetBlocked()}>
        <p role="status">The project budget cannot cover the next model request. Work resumes when funds are available.</p>
      </Show>
      <Show when={current().error}>{(error) => <p class="error" role="alert">{error()}</p>}</Show>
      <Show when={current().findings}>{(findings) =>
        <section aria-label="Findings">
          <h4>Findings</h4>
          <Show when={findings().length} fallback={<p>No findings.</p>}>
            <ul>
              <For each={findings()}>{(item) =>
                <li><strong>{item.severity}</strong> <code>{item.file}:{item.line}</code><p>{item.message}</p></li>
              }</For>
            </ul>
          </Show>
        </section>
      }</Show>
      <Show when={isActive(current().phase) && current().phase !== "cancelling"}>
        <button type="button" disabled={props.busy} onClick={() => props.onCancel(current().id)}>Cancel review</button>
      </Show>
    </section>
  );
}
