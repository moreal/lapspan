import { For, Show, createEffect, createMemo, createSignal, createUniqueId, onCleanup, onMount } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { experimentLink, projectLink, researchLink, researchSessionLink } from "../central-routes";
import { formatNanoUsd } from "../budget";
import { ActionButton, ActionLink, Badge, EmptyState, Field, Input, Surface, Text } from "../ui";
import { AgentAvatar, type AgentCue } from "../ui/agent-avatar";
import { PanelTabs } from "../ui/panel-tabs";
import { EvalSetDialog } from "./eval-set";
import { ExperimentView } from "./experiment-view";
import { researchUpdates, subjectNames } from "./session-model";
import { createResearchResource, type ResearchRequest } from "./session-resource";
import { NewResearchSession, ResearchPolicy } from "./session-settings";
import { ResearchStatus, SessionConversation, SessionPlan } from "./session-view";
import type { ResearchState } from "./types";
import "./research-page.css";

type ResearchPageProps = {
  project: string;
  session?: string;
  experiment?: string;
  request: ResearchRequest;
  navigate: (path: string) => void;
};

const panes = [
  { id: "sessions", label: "Sessions" },
  { id: "conversation", label: "Conversation" },
  { id: "plan", label: "Plan" },
] as const;
type Pane = typeof panes[number]["id"];
type DialogKind = "new" | "policy" | "evalSets";

export function ResearchPage(props: ResearchPageProps) {
  return <Show keyed when={props.project}>{(project) => <ResearchWorkspace project={project}
    session={props.session} experiment={props.experiment} request={props.request} navigate={props.navigate} />}</Show>;
}

function ResearchWorkspace(props: ResearchPageProps) {
  const resource = createResearchResource(props.request, props.project);
  const [compact, setCompact] = createSignal(true);
  const [activePane, setActivePane] = createSignal<Pane>(props.session ? "conversation" : "sessions");
  const [filter, setFilter] = createSignal("");
  const [dialog, setDialog] = createSignal<DialogKind>();
  const [proposalCue, setProposalCue] = createSignal<AgentCue>();
  const [announcement, setAnnouncement] = createSignal("");
  const registryId = createUniqueId();
  const destination = () => props.experiment ? experimentPath(props.experiment) :
    props.session ? sessionPath(props.session) : researchPath();
  const experiment = createMemo(() => resource.state()?.experiments.find(({ id }) => id === props.experiment));
  const session = createMemo(() =>
    resource.state()?.sessions.find(({ id }) => id === (props.session ?? experiment()?.sessionId)));
  const indexSessions = createMemo(() => {
    const query = filter().trim().toLocaleLowerCase();
    const sessions = resource.state()?.sessions ?? [];
    return sessions.filter((item) => !query || `${item.title} ${subjectNames[item.subject]}`.toLocaleLowerCase().includes(query))
      .slice().reverse();
  });
  const registry = createMemo(() => resource.state()?.experiments.slice().reverse() ?? []);
  const [updates, setUpdates] = createStore<{ items: ReturnType<typeof researchUpdates> }>({ items: [] });

  createEffect(() => {
    const state = resource.state();
    setUpdates("items", reconcile(state ? researchUpdates(state) : []));
  });

  let root: HTMLDivElement | undefined;
  let experimentFocus: HTMLHeadingElement | undefined;
  let recentPath: string | undefined;
  let dialogOpener: HTMLElement | undefined;
  let forwardPath: string | undefined;
  let haveSnapshot = false;
  const paneElements: Partial<Record<Pane, HTMLDivElement>> = {};
  const returnFocus = new Map<string, { trigger: HTMLElement; pane: Pane }>();
  const readProposals = new Map<string, { turn?: string; digest?: string }>();
  const readExperiments = new Map<string, string>();

  const researchPath = () => researchLink(props.project);
  const sessionPath = (id: string) => researchSessionLink(props.project, id);
  const experimentPath = (id: string) => experimentLink(props.project, id);

  function changeDialog(next?: DialogKind) {
    if (next && document.activeElement instanceof HTMLElement) dialogOpener = document.activeElement;
    resource.clearCommandError();
    setDialog(next);
  }

  function restoreDialogFocus(event: Event) {
    event.preventDefault();
    dialogOpener?.focus({ preventScroll: true });
  }

  function follow(event: MouseEvent, path: string) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    if (path === destination()) {
      if (props.session) showPane("conversation");
      return;
    }
    if (event.currentTarget instanceof HTMLElement) {
      returnFocus.set(destination(), { trigger: event.currentTarget, pane: activePane() });
    }
    const returningFromExperiment = props.experiment && session()?.id && path === sessionPath(session()!.id);
    forwardPath = returningFromExperiment ? undefined : path;
    props.navigate(path);
  }

  function focusPane(pane: Pane) {
    paneElements[pane]?.querySelector<HTMLElement>("[data-research-focus]")?.focus({ preventScroll: true });
  }

  function showPane(pane: Pane) {
    setActivePane(pane);
    queueMicrotask(() => focusPane(pane));
  }

  onMount(() => {
    if (!root) return;
    const region = root;
    const fit = () => setCompact(region.clientWidth < 940);
    let frame = 0;
    const resize = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    fit();
    resize.observe(region);
    onCleanup(() => {
      resize.disconnect();
      cancelAnimationFrame(frame);
    });
  });

  createEffect(() => {
    const path = destination();
    if (!resource.state() || recentPath === path) return;
    const first = !recentPath;
    recentPath = path;
    const restore = forwardPath === path ? undefined : returnFocus.get(path);
    forwardPath = undefined;
    const pane = props.session ? restore?.pane ?? "conversation" : "sessions";
    setActivePane(pane);
    if (first && !props.session && !props.experiment) return;
    queueMicrotask(() => {
      if (path !== destination()) return;
      if (props.experiment) {
        experimentFocus?.focus();
        return;
      }
      const trigger = restore?.trigger;
      if (trigger?.isConnected && trigger.getClientRects().length) trigger.focus({ preventScroll: true });
      else focusPane(pane);
    });
  });

  createEffect(() => {
    const state = resource.state();
    if (!state) {
      haveSnapshot = false;
      readProposals.clear();
      readExperiments.clear();
      setAnnouncement("");
      setProposalCue(undefined);
      return;
    }
    for (const item of state.sessions) {
      const latestLoop = item.turns.slice().reverse().find((turn) => turn.role === "loop");
      const previous = readProposals.get(item.id);
      if (haveSnapshot && latestLoop && item.digest && item.digest !== previous?.digest && latestLoop.id !== previous?.turn) {
        setProposalCue({ eventId: latestLoop.id, kind: "proposed" });
        setAnnouncement(`Loop proposed an experiment in ${item.title}.`);
      }
      readProposals.set(item.id, { turn: latestLoop?.id, digest: item.digest });
    }
    for (const item of state.experiments) {
      const previous = readExperiments.get(item.id);
      if (haveSnapshot && item.status !== previous && (item.status === "completed" || item.status === "held")) {
        setAnnouncement(item.status === "completed" ? `Experiment ${item.plan.question} is complete.`
          : `Experiment ${item.plan.question} is on hold.`);
      }
      readExperiments.set(item.id, item.status);
    }
    haveSnapshot = true;
  });

  const viewProps = {
    get state() { return resource.state() as ResearchState; },
    get pending() { return resource.pending(); },
    get commandConflict() { return resource.commandConflict(); },
    send: resource.send,
    experimentPath,
    follow,
  };

  return <div class="research-workspace" ref={root}>
    <header class="research-header research-spread">
      <div>
        <Text role="screen" tabindex={-1}>Research</Text>
        <Text role="meta" tone="secondary">{props.project}</Text>
      </div>
      <ActionLink variant="tertiary" href={projectLink(props.project)}
        onClick={(event) => follow(event, projectLink(props.project))}>Project issues</ActionLink>
    </header>
    <Show when={resource.loadError()}>
      <div class="research-notice research-spread">
        <p role="alert">{resource.loadError()}</p>
        <ActionButton busy={resource.loading()} onClick={() => void resource.refresh()}>Retry</ActionButton>
      </div>
    </Show>
    <Show when={!dialog() && resource.commandError()}>
      <p class="research-notice" role="alert">{resource.commandError()}</p>
    </Show>
    <Show when={resource.state()} fallback={
      <Show when={resource.loading() && !resource.loadError()}>
        <EmptyState compact title="Loading research…" role="status" />
      </Show>
    }>{(state) => <>
      <div aria-live="polite" class="research-announcement">{announcement()}</div>
      <Show when={!props.experiment && session()?.reason}>
        <p class="research-hold" role="status">{session()?.reason}</p>
      </Show>
      <PanelTabs class="research-session-layout" listClass="research-tabs" label="Research panels" items={panes}
        compact={compact()} value={activePane()} onChange={setActivePane} hidden={Boolean(props.experiment)}>{(Panel) => <>
        <Panel value="sessions" ref={paneElements.sessions} class="research-pane research-session-list">
          <div class="research-panel-header research-stack">
            <div class="research-actor">
              <AgentAvatar agent="loop" size="hero" cue={proposalCue()} />
              <div>
                <Text as="h2" role="section" tabindex={-1} data-research-focus>Loop</Text>
                <Text role="meta" tone="secondary">Research sessions</Text>
              </div>
            </div>
            <ActionButton variant="primary" onClick={() => changeDialog("new")}>New session</ActionButton>
          </div>
          <div class="research-list-scroll research-stack">
            <Show when={state().sessions.length}>
              <Field value={filter()} onChange={setFilter}>
                <Field.Label>Filter sessions</Field.Label>
                <Input type="search" />
              </Field>
            </Show>
            <ul class="research-menu" aria-label="Research sessions">
              <For each={indexSessions()} fallback={
                <li><EmptyState compact title={filter().trim() ? "No matching sessions" : "No research sessions"} /></li>
              }>{(item) => <li>
                <a href={sessionPath(item.id)} aria-current={item.id === session()?.id ? "page" : undefined}
                  onClick={(event) => follow(event, sessionPath(item.id))}>
                  <Text as="strong" role="label">{item.title}</Text>
                  <span class="research-menu-meta">
                    <ResearchStatus status={item.status} step={state().nextSteps[item.id]} />
                    <Text role="meta" tone="secondary">{subjectNames[item.subject]}</Text>
                  </span>
                </a>
              </li>}</For>
            </ul>
            <div class="research-sidebar-section research-stack">
              <Text role="label" as="h3" id={registryId}>Experiment registry</Text>
              <ul class="research-menu" aria-labelledby={registryId}>
                <For each={registry()} fallback={<li><Text role="meta" tone="secondary">No registered experiments</Text></li>}>
                  {(item) => <li><a href={experimentPath(item.id)} onClick={(event) => follow(event, experimentPath(item.id))}>
                    <Text as="strong" role="label">{item.plan.question}</Text>
                    <span class="research-menu-meta"><ResearchStatus status={item.status} step={state().nextSteps[item.id]} /></span>
                  </a></li>}
                </For>
              </ul>
            </div>
            <Show when={updates.items.length}>
              <details class="research-sidebar-section">
                <summary>Research updates</summary>
                <ul class="research-menu" aria-label="Research updates">
                  <For each={updates.items}>{(update) => {
                    const path = update.kind === "session" ? sessionPath(update.id) : experimentPath(update.id);
                    return <li><a href={path} onClick={(event) => follow(event, path)}>
                      <Text as="strong" role="label">{update.status}</Text>
                      <Text role="meta" tone="secondary">{update.title}</Text>
                      <Show when={update.detail}><Text role="meta" tone="secondary">{update.detail}</Text></Show>
                    </a></li>;
                  }}</For>
                </ul>
              </details>
            </Show>
          </div>
          <div class="research-list-actions research-stack">
            <ActionButton onClick={() => changeDialog("evalSets")}>Evaluation sets</ActionButton>
            <ActionButton onClick={() => changeDialog("policy")}>
              <span>Auto-register</span>
              <Badge tone={state().autoRegister ? "success" : "neutral"}>{state().autoRegister ? "On" : "Off"}</Badge>
            </ActionButton>
            <Text role="meta" tone="secondary">{formatNanoUsd(String(state().capNanoUsd))} per experiment</Text>
          </div>
        </Panel>
        <Panel value="conversation" ref={paneElements.conversation} class="research-pane research-conversation">
          <Show keyed when={session()} fallback={
            <div class="research-panel-header research-stack">
              <Text as="h2" role="section" tabindex={-1} data-research-focus>Conversation</Text>
              <EmptyState compact title={props.session ? "Session unavailable" : "Choose a research session"}
                description={props.session ? "This session could not be found in this project." :
                  "Open a Loop proposal or start with a research question."}
                action={props.session ? <ActionLink href={researchPath()}
                  onClick={(event) => follow(event, researchPath())}>All sessions</ActionLink> : undefined} />
            </div>
          }>{(item) => <SessionConversation {...viewProps} session={item} onOpenPlan={() => showPane("plan")} />}</Show>
        </Panel>
        <Panel value="plan" ref={paneElements.plan} class="research-pane research-plan">
          <Show keyed when={session()} fallback={
            <div class="research-panel-header research-stack">
              <Text as="h2" role="section" tabindex={-1} data-research-focus>Experiment plan</Text>
              <EmptyState compact title="Select a session to see its plan" />
            </div>
          }>{(item) => <SessionPlan {...viewProps} session={item} onOpenEvalSets={() => changeDialog("evalSets")} />}</Show>
        </Panel>
      </>}</PanelTabs>
      <Show when={props.experiment}>
        <Surface as="section" aria-label="Experiment details" class="research-experiment research-stack" bordered>
          <div class="research-spread">
            <Text as="h2" role="section" tabindex={-1} ref={experimentFocus}>{experiment()?.id ?? "Experiment"}</Text>
            <ActionLink variant="tertiary" href={session() ? sessionPath(session()!.id) : researchPath()}
              onClick={(event) => follow(event, session() ? sessionPath(session()!.id) : researchPath())}>
              {session() ? "Back to session" : "All research"}
            </ActionLink>
          </div>
          <Show when={experiment()} fallback={
            <EmptyState compact title="Experiment unavailable" description="This experiment could not be found in this project." />
          }>{(item) => <ExperimentView experiment={item()} activeLoopVersion={state().activeLoopVersion}
            evalSet={state().evalSets.find(({ id }) => id === item().plan.evalSetId)}
            pending={Boolean(resource.pending())} send={(command) => void resource.send(command)} />}</Show>
        </Surface>
      </Show>
      <NewResearchSession open={dialog() === "new"} error={resource.commandError()}
        busy={resource.pending() === "createSession"} restoreFocus={restoreDialogFocus} onOpenChange={(open) => changeDialog(open ? "new" : undefined)}
        create={async (command) => {
          const result = await resource.send(command);
          if (!result) return false;
          dialogOpener = undefined;
          changeDialog();
          const created = result.sessions.at(-1);
          if (created) props.navigate(sessionPath(created.id));
          return true;
        }} />
      <ResearchPolicy open={dialog() === "policy"} policy={state()} error={resource.commandError()}
        busy={resource.pending() === "policy"} restoreFocus={restoreDialogFocus}
        onOpenChange={(open) => { if (!open) changeDialog(); }}
        save={async (command) => {
          const result = await resource.send(command);
          if (result) changeDialog();
          return Boolean(result);
        }} />
      <EvalSetDialog open={dialog() === "evalSets"} evalSets={state().evalSets} loadSource={resource.loadSource}
        busy={resource.pending() === "evalSet"} disabled={Boolean(resource.pending() && resource.pending() !== "evalSet")}
        error={resource.commandError()} onOpenChange={(open) => { if (!resource.pending()) changeDialog(open ? "evalSets" : undefined); }}
        onCreate={async (command) => Boolean(await resource.send(command))} />
    </>}</Show>
  </div>;
}
