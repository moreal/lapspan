import { createResource, createSignal, For, Show } from "solid-js";
import { errorMessage } from "./api";
import type { BudgetSummary, CentralClient } from "./central-api";

type View = { kind: "project" } | { kind: "review"; id: string; phase: string };
type Measure = { label: string; value: string; negative?: boolean };
const numbers = new Intl.NumberFormat("en-US");
const nanosPerDollar = 1_000_000_000n;

function dollars(nanoUsd: string): string {
  const amount = BigInt(nanoUsd);
  const absolute = amount < 0n ? -amount : amount;
  const whole = numbers.format(absolute / nanosPerDollar);
  const fraction = (absolute % nanosPerDollar).toString().padStart(9, "0").replace(/0+$/, "").padEnd(2, "0");
  return `${amount < 0n ? "−" : ""}$${whole}.${fraction}`;
}

function budgetMeasures(budget: BudgetSummary["budget"]): Measure[] {
  return [
    { label: "Limit", value: budget.limitNanoUsd === null ? "No limit" : dollars(budget.limitNanoUsd) },
    { label: "Estimated spent", value: dollars(budget.estimatedSpentNanoUsd) },
    { label: "Reserved", value: dollars(budget.reservedNanoUsd) },
    { label: "Available", value: budget.availableNanoUsd === null ? "No limit" : dollars(budget.availableNanoUsd),
      negative: budget.availableNanoUsd?.startsWith("-") },
  ];
}

function usageMeasures(usage: BudgetSummary["usage"]): Measure[] {
  const count = (value: string | number) => numbers.format(BigInt(value));
  return [
    { label: "Estimated cost", value: dollars(usage.estimatedCostNanoUsd) },
    { label: "Reported requests", value: count(usage.reportedRequests) },
    { label: "Unreported requests", value: count(usage.unknownRequests) },
    { label: "Uncached input tokens", value: count(usage.tokens.input) },
    { label: "Output tokens", value: count(usage.tokens.output) },
    { label: "Cache read tokens", value: count(usage.tokens.cacheRead) },
    { label: "Cache write tokens", value: count(usage.tokens.cacheWrite) },
  ];
}

function Measures(props: { entries: Measure[] }) {
  return <dl class="budget-grid">
    <For each={props.entries}>{(entry) =>
      <div><dt>{entry.label}</dt><dd classList={{ error: entry.negative }}>{entry.value}</dd></div>
    }</For>
  </dl>;
}

export function ModelBudget(props: { client: CentralClient; project: string; view: View }) {
  const projectView = () => props.view.kind === "project";
  const [filter, setFilter] = createSignal("");
  const scope = () => props.view.kind === "review"
    ? { project: props.project, run: props.view.id, phase: props.view.phase }
    : { project: props.project, run: filter() || undefined };
  const [report, { refetch }] = createResource(scope, async ({ project, run }) => {
    try { return { data: await props.client.budget(project, run) }; }
    catch (error) { return { error: errorMessage(error, "Could not load model usage.") }; }
  });
  const projectReport = () => {
    const data = report()?.data;
    return data?.project === props.project ? data : undefined;
  };
  const current = () => {
    const data = projectReport();
    return data?.run === (scope().run ?? null) ? data : undefined;
  };
  let runField: HTMLInputElement | undefined;

  return <section
    classList={{ "card": projectView(), "issue-detail": projectView(), "central-budget": true }}
    aria-label={projectView() ? "Project budget and usage" : "Review model usage"}
    aria-busy={report.loading}
  >
    <header class="budget-heading">
      <Show when={projectView()} fallback={<h3>Run usage</h3>}><h2>Model budget</h2></Show>
      <button class="budget-secondary" type="button" disabled={report.loading}
        aria-label={projectView() ? "Refresh budget and usage" : "Refresh review usage"}
        onClick={() => void refetch()}>Refresh</button>
    </header>
    <Show when={report()?.error}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <Show when={report.loading && !current()}><p role="status">Loading model usage…</p></Show>
    <Show when={projectView()}>
      <Show when={projectReport()}>{(data) => <Measures entries={budgetMeasures(data().budget)} />}</Show>
      <form class="budget-filter" aria-label="Filter model usage" onSubmit={(event) => {
        event.preventDefault();
        setFilter(runField?.value.trim() ?? "");
      }}>
        <label class="field">Run ID
          <input ref={runField} name="usage-run" class="input" maxlength={128} spellcheck={false} />
        </label>
        <button type="submit">View run</button>
        <Show when={filter()}><button class="budget-secondary" type="button" onClick={() => {
          if (runField) {
            runField.value = "";
            runField.focus();
          }
          setFilter("");
        }}>Clear</button></Show>
      </form>
    </Show>
    <Show when={current()}>{(data) => <>
      <Show when={projectView()}><h3>{data().run === null ? "Project usage" : "Run usage"}</h3></Show>
      <Show when={projectView() && data().run !== null}><p class="budget-run"><code>{data().run}</code></p></Show>
      <Measures entries={usageMeasures(data().usage)} />
    </>}</Show>
  </section>;
}
