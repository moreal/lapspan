import { For, Show } from "solid-js";
import type { BudgetSummary } from "../central-api";
import { formatNanoUsd } from "../budget";
import { Text } from "../ui";
import { duration, Timestamp } from "./trajectory-format";

const numbers = new Intl.NumberFormat("en-US");
const categories = [
  ["input", "Uncached input"], ["output", "Output"],
  ["cacheRead", "Cache read"], ["cacheWrite", "Cache write"],
] as const;

export function Usage(props: { report: BudgetSummary }) {
  const usage = () => props.report.usage;
  const tokens = () => categories.map(([key, label]) => ({ label, count: BigInt(usage().tokens[key]) }));
  const total = () => tokens().reduce((sum, t) => sum + t.count, 0n);
  return <section class="ins-usage" aria-label={props.report.run ? "Task usage" : "Project usage"}>
    <div class="ins-flex">
      <Text role="section" as="h3">{props.report.run ? "Task cost" : "Project usage"}</Text>
      <strong>{usage().reportedRequests ? formatNanoUsd(usage().estimatedCostNanoUsd) : "No reported usage"}</strong>
    </div>
    <p>{numbers.format(usage().reportedRequests)} reported requests · {numbers.format(usage().unknownRequests)} unreported</p>
    <Show when={usage().unknownRequests > 0}>
      <p class="ins-note">The estimate excludes requests without usage data.</p>
    </Show>
    <Show when={props.report.run && props.report.modelCalls?.length}>
      <details class="ins-calls">
        <summary>Model calls · {props.report.modelCalls?.length}</summary>
        <Show when={props.report.modelCallsTruncated}><p>Showing the latest 128 calls. Totals include earlier calls.</p></Show>
        <For each={props.report.modelCalls}>{call => <details>
          <summary>{call.model} · {call.costNanoUsd === undefined ? "Cost unavailable" : formatNanoUsd(call.costNanoUsd)}</summary>
          <dl>
            <div><dt>Request ID</dt><dd><code>{call.requestId}</code></dd></div>
            <Show when={call.state}>{state => <div><dt>Result</dt><dd>{state()}</dd></div>}</Show>
            <div><dt>Provider</dt><dd>{call.provider}</dd></div>
            <Show when={call.sessionId}>{id => <div><dt>Session</dt><dd><code>{id()}</code></dd></div>}</Show>
            <Show when={call.startedAtMs !== undefined && call.finishedAtMs !== undefined}>
              <div><dt>Started</dt><dd><Timestamp instant={call.startedAtMs!} /></dd></div>
              <div><dt>Duration</dt><dd>{duration(call.finishedAtMs! - call.startedAtMs!)}</dd></div>
            </Show>
            <For each={categories}>{([key, label]) => {
              const value = call[`${key}Tokens`];
              return <div><dt>{label}</dt><dd>{value === undefined ? "Unreported" : numbers.format(value)}</dd></div>;
            }}</For>
          </dl>
        </details>}</For>
      </details>
    </Show>
    <Show when={usage().reportedRequests}>
      <p>{numbers.format(total())} tokens</p>
      <For each={tokens()}>{token => <div class="ins-token">
        <span>{token.label}</span>
        <progress aria-label={token.label} value={total() ? Number(token.count * 10000n / total()) : 0} max={10000} />
        <span>{numbers.format(token.count)}</span>
      </div>}</For>
    </Show>
  </section>;
}

export function ProjectCost(props: { report: BudgetSummary }) {
  const budget = () => props.report.budget;
  const amount = (value: string | null) => value === null ? "No limit" : formatNanoUsd(value);
  return <div class="ins-box ins-cost">
    <Text role="section">Project budget</Text>
    <dl class="ins-values">
      <div><dt>Spending limit</dt><dd>{amount(budget().limitNanoUsd)}</dd></div>
      <div><dt>Estimated spend</dt><dd>{props.report.usage.reportedRequests ? amount(budget().estimatedSpentNanoUsd) : "—"}</dd></div>
      <div><dt>Reserved</dt><dd>{amount(budget().reservedNanoUsd)}</dd></div>
      <div><dt>Available</dt><dd>{amount(budget().availableNanoUsd)}</dd></div>
    </dl>
    <Usage report={props.report} />
  </div>;
}
