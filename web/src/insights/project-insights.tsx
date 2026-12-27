import { RouteTabs } from "../ui/route-tabs";
import { FormField } from "../ui/form-field";
import { createMemo, createResource, createSignal, For, Index, Match, onCleanup, onMount, Show, Switch } from "solid-js";
import type { Issue, WorkspaceTask } from "../central-api";
import { budgetLink, insightsLink, issueLink, projectLink, type InsightsView } from "../central-routes";
import { formatNanoUsd } from "../budget";
import { issueStatuses } from "../issue-triage";
import { ActionButton, Badge, EmptyState, Skeleton, Status, Text } from "../ui";
import { taskStatus } from "../next-step";
import { refreshWhenVisible } from "../visible-refresh";
import { features, loadSnapshot, type Feature, type Snapshot } from "./data";
import { RunDetail, type Follow, type ProjectReader } from "./run-detail";
import { ProjectCost } from "./usage";

const views = { features: "Feature map", runs: "Agent runs", costs: "Costs" };
const viewTabs = (Object.keys(views) as InsightsView[]).map(id => ({ id, label: views[id] }));
const filters = ["All", "Running", "Needs attention", "Failed", "Queued", "Waiting", "Succeeded", "Cancelled"];
const needsAttention = (task: WorkspaceTask) => task.nextStep !== undefined;

export type ExplorerState = {
  focused: boolean;
  featureId: string;
  taskId: string;
  query: string;
  filter: string;
  top: number;
  left: number;
};

type InsightsProps = {
  memory?: Map<string, ExplorerState>;
  taskRevision?: number;
  client: ProjectReader;
  project: string;
  view: InsightsView;
  onFollow: Follow;
  previewTime?: number;
};

function Summary(props: { data: Snapshot }) {
  const done = () => props.data.issues.filter(i => i.status === "done").length;
  const running = () => props.data.tasks.filter(t => t.state === "running").length;
  const spend = () => {
    const report = props.data.budget;
    return report?.usage.reportedRequests ? formatNanoUsd(report.budget.estimatedSpentNanoUsd) : "—";
  };
  return <dl class="ins-summary">
    <div><dt>Issues done</dt><dd>{done()} <small>/ {props.data.issues.length}</small></dd></div>
    <div><dt>Running</dt><dd>{running()}</dd></div>
    <div><dt>Need attention</dt><dd>{props.data.tasks.filter(needsAttention).length}</dd></div>
    <div><dt>Est. project spend</dt><dd>{spend()}</dd></div>
  </dl>;
}

function FeatureLabel(props: { feature: Feature }) {
  const feature = () => props.feature;
  const attention = () => feature().tasks.filter(needsAttention).length;
  const running = () => feature().tasks.filter(task => task.state === "running").length;
  return <>
    <span class="ins-flex"><small>{feature().root.issue_key ?? feature().root.id}</small>
      <Show when={attention()} fallback={
        <Show when={running()} fallback={<small>{feature().tasks.length} {feature().tasks.length === 1 ? "run" : "runs"}</small>}>
          <Badge tone="info">{running()} running</Badge>
        </Show>
      }>
        <Badge tone="waiting">{attention()} {attention() === 1 ? "needs" : "need"} attention</Badge>
      </Show>
    </span>
    <strong>{feature().root.title}</strong>
    <span class="ins-meter">
      <progress value={feature().done} max={feature().issues.length} aria-label="Issues done" />
      <small>{feature().done}/{feature().issues.length}</small>
    </span>
  </>;
}

function FeatureIssues(props: { feature: Feature; project: string; onFollow: Follow; preview: boolean }) {
  const link = (issue: Issue) => issueLink(props.project, issue.id);
  return <details class="ins-issues">
    <summary>{props.feature.root.title} · {props.feature.done} of {props.feature.issues.length} done</summary>
    <For each={props.feature.issues}>{issue => <div class="ins-flex">
      <span><small>{issue.issue_key ?? issue.id} </small>
        <Show when={!props.preview} fallback={issue.title}>
          <a href={link(issue)} onClick={e => props.onFollow(e, link(issue))}>{issue.title}</a>
        </Show>
      </span>
      <Status phase={issue.status} label={issueStatuses[issue.status]} />
    </div>}</For>
  </details>;
}

function Explorer(props: InsightsProps & { data: Snapshot }) {
  const key = insightsLink(props.project, props.view);
  const saved = props.memory?.get(key);
  let list!: HTMLDivElement;
  const [focused, setFocused] = createSignal(saved?.focused ?? false);
  const [featureId, setFeatureId] = createSignal(saved?.featureId ?? "");
  const [taskId, setTaskId] = createSignal(saved?.taskId ?? "");
  const [query, setQuery] = createSignal(saved?.query ?? "");
  const [filter, setFilter] = createSignal(saved?.filter ?? "All");
  const isMap = () => props.view === "features";
  const groups = createMemo(() => features(props.data.issues, props.data.tasks)
    .sort((a, b) => (b.tasks[0]?.createdAtMs ?? -1) - (a.tasks[0]?.createdAtMs ?? -1)));
  const matches = (value: string) => value.toLowerCase().includes(query().trim().toLowerCase());
  const visible = createMemo(() => groups().filter(group =>
    group.issues.some(issue => matches([issue.issue_key, issue.id, issue.title].join(" ")))));
  const featureIndex = createMemo(() => new Map(visible().map(item => [item.root.id, item])));
  const feature = () => featureIndex().get(featureId()) ?? visible()[0];
  const runs = createMemo(() => isMap() ? feature()?.tasks ?? [] : props.data.tasks.filter(task =>
    matches([task.issueTitle, task.outcome, task.id, task.phase, task.kind].join(" ")) &&
    (filter() === "All" || (filter() === "Needs attention" ? needsAttention(task) : task.state === filter().toLowerCase()))));
  const runIndex = createMemo(() => new Map(runs().map(task => [task.id, task])));
  const selected = createMemo(() => runIndex().get(taskId()) ?? runs()[0]);
  onMount(() => {
    if (saved) list.scrollTo(saved.left, saved.top);
  });
  onCleanup(() => props.memory?.set(key, {
    focused: focused(), featureId: featureId(), taskId: taskId(), query: query(), filter: filter(),
    top: list.scrollTop, left: list.scrollLeft,
  }));
  const selectFeature = (id: string) => { setFeatureId(id); setTaskId(""); };
  const preview = () => props.previewTime !== undefined;
  const selector = () => isMap() ? "features" : "runs";
  return <div class="ins-grid" classList={{ "ins-focused": focused() }}>
    <ActionButton class="ins-focus" variant="secondary" aria-pressed={focused()} disabled={!focused() && !selected()} onClick={() => setFocused(!focused())}>
      {focused() ? "Show list" : "Focus on run"}
    </ActionButton>
    <section class="ins-box ins-master" aria-label={isMap() ? "Features" : "Runs"}>
      <div class="ins-filters">
        <div class="ins-flex"><Text role="section">{isMap() ? "Features" : "Runs"}</Text>
          <small>{isMap() ? visible().length : runs().length} shown</small>
        </div>
        <FormField.InlineInput type="search" label={`Search ${selector()}`} placeholder={`Search ${selector()}…`}
          value={query()} onInput={e => setQuery(e.currentTarget.value)} />
        <Show when={!isMap()}>
          <FormField.InlineSelect label="Run status" value={filter()} onChange={e => setFilter(e.currentTarget.value)}>
            <For each={filters}>{f => <option>{f}</option>}</For>
          </FormField.InlineSelect>
        </Show>
      </div>
      <div class="ins-list" ref={list}>
        <Show when={isMap()} fallback={
          <For each={[...runIndex().keys()]}>{id => {
            const task = () => runIndex().get(id)!;
            return <button type="button" class="ins-choice"
            aria-pressed={selected()?.id === task().id} onClick={() => setTaskId(task().id)}>
            <span class="ins-flex"><small>{task().kind}</small>
              <Status {...taskStatus(task())} /></span>
            <strong>{task().outcome}</strong><small>{task().issueTitle}</small>
          </button>;
          }}</For>
        }>
          <For each={[...featureIndex().keys()]}>{id => {
            const group = () => featureIndex().get(id)!;
            return <button type="button" class="ins-choice"
            aria-pressed={feature()?.root.id === group().root.id} onClick={() => selectFeature(group().root.id)}>
            <FeatureLabel feature={group()} />
          </button>;
          }}</For>
        </Show>
      </div>
    </section>
    <section class="ins-box ins-content" aria-label="Run inspector">
      <Show when={isMap() && feature()}>{group => <>
        <FeatureIssues feature={group()} project={props.project} preview={preview()} onFollow={props.onFollow} />
        <Show when={runs().length}><FormField.Select fieldClass="ins-select" label="Agent run" value={selected()?.id} onChange={e => setTaskId(e.currentTarget.value)}>
            <Index each={runs()}>{task => <option value={task().id}>{task().state} · {task().outcome}</option>}</Index>
          </FormField.Select></Show>
      </>}</Show>
      <Show when={selected()} fallback={<EmptyState compact title={isMap() && feature() ? "No runs for this feature" : `No matching ${selector()}`}
        description={query() || filter() !== "All" ? "Try another search or filter." : "Issue-linked work appears here when available."} />}>
        {task => <RunDetail client={props.client} task={task()} onFollow={props.onFollow}
          now={props.previewTime} preview={preview()} />}
      </Show>
    </section>
  </div>;
}

export function ProjectInsights(props: InsightsProps) {
  const preview = () => props.previewTime !== undefined;
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  let revision = props.taskRevision;
  const [snapshot, { refetch }] = createResource<Snapshot>(async (_, { value }) => {
    revision = props.taskRevision;
    return loadSnapshot(props.client, props.project, value, controller.signal);
  });
  refreshWhenVisible(() => void refetch(), () => !preview() && !snapshot.loading && revision !== props.taskRevision);
  const path = (view: InsightsView) => insightsLink(props.project, view);
  const home = () => projectLink(props.project);
  const settings = () => budgetLink(props.project);
  return <div class="insights">
    <div class="ins-flex">
      <div class="ins-title">
        <div class="ins-context">
          <Show when={!preview()} fallback={<Badge>Sample data</Badge>}>
            <a href={home()} onClick={e => props.onFollow(e, home())}>‹ Issues</a>
          </Show>
          <span>{props.project}</span>
        </div>
        <Text role="screen" tabindex={-1}>Project insights</Text>
      </div>
      <Show when={!preview()}>
        <ActionButton disabled={snapshot.loading} onClick={() => void refetch()}>Refresh</ActionButton>
      </Show>
    </div>
    <RouteTabs label="Project insights" variant="underline" items={viewTabs} current={props.view}
      href={path} onFollow={props.onFollow} />
    <Show when={snapshot()} fallback={<div role="status">Loading project…<Skeleton shape="block" /></div>}>
      {data => <>
        <For each={data().warnings}>{warning => <p role="alert" class="ins-note">{warning}</p>}</For>
        <Summary data={data()} />
        <Switch>
          <Match when={props.view === "costs"}>
            <Show when={data().budget} fallback={<EmptyState compact title="Project usage unavailable" />}>
              {report => <ProjectCost report={report()} />}
            </Show>
            <Show when={!preview()}><a href={settings()} onClick={e => props.onFollow(e, settings())}>Model rates and budget settings ↗</a></Show>
          </Match>
          <Match when={props.view !== "costs"}>
            <p class="ins-caption">{props.view === "features"
              ? "Each feature groups a top-level issue with its active sub-issues. Progress counts issues marked Done."
              : "Issue-linked runs, newest first. Select a run to inspect its trajectory and usage."}</p>
            <Show when={props.view} keyed>{view => <Explorer memory={props.memory} client={props.client} project={props.project}
              view={view} onFollow={props.onFollow} previewTime={props.previewTime} data={data()} />}</Show>
          </Match>
        </Switch>
      </>}
    </Show>
  </div>;
}
