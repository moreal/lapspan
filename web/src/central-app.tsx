import { FormField } from "./ui/form-field";
import { createEffect, createMemo, createResource, createSignal, For, Match, on, onCleanup, Show, Switch, type JSX } from "solid-js";
import { createStore } from "solid-js/store";
import { render } from "solid-js/web";
import { centralClient, isImplementationReviewId, workspaceActorLabel, type CentralClient, type Issue, type IssueInput, type IssueTemplate } from "./central-api";
import { errorMessage, RunRequestError } from "./api";
import { IssueReviewPanel } from "./central-review-panel";
import { IssueImplementationPanel } from "./central-implementation-panel";
import { ModelBudget } from "./central-budget";
import { ModelBudgetSettings } from "./model-budget-settings";
import { DeviceInventory, RuntimeProjects } from "./central-devices";
import { IssueBoard } from "./issue-board";
import { IssueAssignee } from "./issue-assignee";
import { IssueDependencyFilter } from "./issue-dependency-filter";
import { IssueHierarchyPanel } from "./issue-hierarchy";
import { IssueDueDate } from "./issue-due-date";
import { mergeIssueEdits } from "./issue-edits";
import { IssueActivity } from "./issue-activity";
import { CopyLink } from "./copy-link";
import { IssueRecentWork } from "./issue-recent-work";
import { IssueRelations } from "./issue-relations";
import { IssueTemplatePicker, ProjectIssueTemplates, type TemplateApplyMode } from "./issue-templates";
import { IssueLabelEditor } from "./issue-labels";
import { createWorkspaceDrafts, discardSavedWorkspaceDrafts, type IssueDraft, type WorkspaceDrafts } from "./task-drafts";
import { TaskAnswerDraftProvider } from "./task-answer-form";
import { Markdown } from "./markdown";
import { MyIssues } from "./my-issues";
import { ProjectInsights, type ExplorerState } from "./insights/project-insights";
import { ResearchPage } from "./research/research-page";
import { ProjectActivity } from "./project-activity";
import { ProjectIssueList } from "./project-issue-list";
import { SavedIssueViews } from "./saved-issue-views";
import { IssueProjectPicker } from "./issue-project-picker";
import { isIssuePriority, isIssueStatus, issueAssigneeFilters, issueDueFilters, issueFilters, issuePriorities, issueQuery, issueSorts, issueStatuses, type IssueTriage } from "./issue-triage";
import { type IssueSection, attentionLink, boardLink, implementationLink, issueArchiveLink, issueLink, issueSectionLink, issueTemplatesLink, myIssuesLink, newIssueLink, notificationsLink, projectActivityLink, projectLink, projectSection, projectSectionIds, projectSections, reviewLink, runtimeLink, workspaceRoot, workspaceRoute } from "./central-routes";
import { ProjectTaskTabs } from "./agent-task-tabs";
import { TaskGroupList, TaskGroupView } from "./central-task-groups";
import { TraceViewerProvider } from "./trace-reference";
import { WorkspaceSearch } from "./workspace-search";
import { WorkInbox } from "./work-inbox";
import { WorkspaceNotifications } from "./workspace-notifications";
import { refreshWhenVisible } from "./visible-refresh";
import { createTaskUpdates } from "./task-updates";
import { byteLimitMessage } from "./display-values";
import { ActionButton, ActionLink, Surface } from "./ui";
import { CollectionToolbar } from "./ui/collection-toolbar";
import { RouteTabs } from "./ui/route-tabs";
import { PaginationControls } from "./ui/pagination-controls";
import { LoginScreen } from "./screens/login-screen";
import { PasskeySetup } from "./screens/passkey-setup";
import type { LocalAccess } from "./local-access";
import { IssueCollectionScreen } from "./screens/issue-collection-screen";
import { IssueDetailScreen } from "./screens/issue-detail-screen";
import { issueCollectionState } from "./screens/screen-model";
import { AppShell, type AppShellNavigationGroup } from "./patterns/app-shell";
import "./styles.css";

const idPattern = "[A-Za-z0-9_\\-][A-Za-z0-9_.\\-]{0,127}";
const countBadge = (count = 0) => count > 99 ? "99+" : count ? String(count) : undefined;
const projectIssueViews = {
  list: { label: "List", link: projectLink },
  board: { label: "Board", link: boardLink },
  archive: { label: "Archive", link: issueArchiveLink },
  activity: { label: "Activity", link: projectActivityLink },
  templates: { label: "Templates", link: issueTemplatesLink },
};
const projectIssueTabs = (Object.keys(projectIssueViews) as (keyof typeof projectIssueViews)[])
  .map((id) => ({ id, label: projectIssueViews[id].label }));
type ProjectIssueView = "list" | "board" | "archive";

function ProjectIssueNavigation(props: {
  project: string;
  mode: keyof typeof projectIssueViews;
  issueSearch?: string;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  return <RouteTabs label="Issue views" items={projectIssueTabs} current={props.mode} onFollow={props.onFollow}
    href={(mode) => projectIssueViews[mode].link(props.project) +
      (mode === "list" || mode === "board" || mode === "archive" ? props.issueSearch ?? "" : "")} />;
}

function formData(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
  event.preventDefault();
  return new FormData(event.currentTarget);
}

function rawField(form: FormData, key: string) {
  const value = form.get(key);
  return typeof value === "string" ? value : "";
}

function field(form: FormData, key: string) {
  return rawField(form, key).trim();
}

function validateByteLimit(
  event: InputEvent & { currentTarget: HTMLInputElement | HTMLTextAreaElement },
  label: string,
  maximumBytes: number,
) {
  event.currentTarget.setCustomValidity(byteLimitMessage(label, event.currentTarget.value, maximumBytes));
}

async function capture<T>(load: () => Promise<T>): Promise<{ data: T; error?: never } | { data?: never; error: string }> {
  try { return { data: await load() }; }
  catch (error) { return { error: errorMessage(error, "Central request failed.") }; }
}

function action() {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  return {
    busy, error,
    run: async (apply: () => Promise<void>) => {
      setBusy(true);
      setError("");
      try { await apply(); }
      catch (cause) { setError(errorMessage(cause, "Could not save your changes.")); }
      finally { setBusy(false); }
    },
  };
}

function WorkspaceApp() {
  readWorkspaceRoute();
  const [client, setClient] = createSignal<CentralClient>();
  const [token, setToken] = createSignal("");
  const login = action();
  const browser = centralClient();
  const [signIn, { mutate, refetch }] = createResource(async () => {
    const result = await capture(browser.signInMethods);
    const local = result.data?.local;
    if (result.data?.oidc || local === "open" || local === "session") {
      try {
        await browser.login();
        setClient(() => browser);
      } catch (cause) {
        if (cause instanceof RunRequestError && cause.status === 401) {
          discardSavedWorkspaceDrafts();
          if (local) return { data: { oidc: false, token: false, local: "locked" as const } };
        } else if (local) return { error: "Could not connect to the local workspace." };
      }
    }
    return result;
  });
  function setLocalAccess(local: LocalAccess) {
    mutate({ data: { local, oidc: false, token: false } });
  }
  function disconnect() {
    discardSavedWorkspaceDrafts();
    if (signIn()?.data?.local) setLocalAccess("locked");
    setClient(undefined);
  }
  async function unlock() {
    await browser.login();
    setLocalAccess("session");
    setClient(() => browser);
  }
  async function registerPasskey() {
    await browser.registerPasskey();
    try { await unlock(); }
    catch { disconnect(); }
  }
  const destinationQuery = new URLSearchParams(window.location.search);
  const oidcFailed = destinationQuery.get("sign_in") === "failed";
  destinationQuery.delete("sign_in");
  const next = window.location.pathname + (destinationQuery.size ? `?${destinationQuery}` : "");
  const oidcLogin = `/v1/operator/oidc/start?${new URLSearchParams({ next })}`;
  return <Show when={client()} fallback={
    <LoginScreen loading={signIn.loading}
      methods={signIn()?.data} onRetry={signIn()?.error ? () => void refetch() : undefined}
      onPasskey={() => void login.run(async () => {
        await browser.signInWithPasskey();
        await unlock();
      })}
      oidcHref={oidcLogin} oidcFailed={oidcFailed} token={token()} busy={login.busy()}
      error={signIn()?.error ?? login.error()} onTokenChange={setToken} onSubmit={(event) => {
        event.preventDefault();
        void login.run(async () => {
          const connection = centralClient(token().trim());
          await connection.login();
          discardSavedWorkspaceDrafts();
          setToken("");
          setClient(() => connection);
        });
      }} />
  }>{(connection) => <TraceViewerProvider load={connection().traceViewer}>
    <Workspace client={connection()} local={signIn()?.data?.local} registerPasskey={registerPasskey}
      onSessionExpired={disconnect} signOutError={login.error()} onSignOut={() => void login.run(async () => {
        await connection().logout();
        disconnect();
      })} />
  </TraceViewerProvider>}</Show>;
}

function readWorkspaceRoute() {
  const search = window.location.search;
  const route = { ...workspaceRoute(window.location.pathname), search };
  if (!route.project || !route.issue) return route;
  const fragment = window.location.hash.slice(1);
  const legacyPath = route.issueSection !== "review" && isImplementationReviewId(fragment)
    ? reviewLink(route.project, route.issue, fragment)
    : !route.issueSection && fragment === "discussion" ? issueSectionLink(route.project, route.issue, "activity") : undefined;
  if (!legacyPath) return route;
  window.history.replaceState(window.history.state, "", legacyPath + window.location.search);
  return { ...workspaceRoute(legacyPath), search };
}

function Workspace(props: {
  client: CentralClient;
  local?: LocalAccess;
  registerPasskey: () => Promise<void>;
  onSessionExpired: () => void;
  onSignOut: () => void;
  signOutError: string;
}) {
  const [route, setRoute] = createSignal(readWorkspaceRoute());
  const insightsMemory = new Map<string, ExplorerState>();
  const runtimeSelection = {};
  const [projectPage, setProjectPage] = createSignal("");
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [profile, { refetch: refreshProfile }] = createResource(() => capture(props.client.profile));
  createEffect(on(() => route().devices && !route().project, (globalInventory) => {
    if (globalInventory && props.local) void refreshProfile();
  }, { defer: true }));
  const drafts = createWorkspaceDrafts(() => profile()?.data?.draftScope);
  const personalAccount = () => profile()?.data?.kind === "account";
  const [unread, { refetch: updateUnread }] = createResource(personalAccount, () => capture(props.client.unreadNotifications));
  const unreadCount = () => unread()?.data ?? 0;
  const [attentionCount, { refetch: updateAttention }] = createResource<number>(async (_, { value }) => {
    try {
      return (await props.client.attention({})).total;
    } catch (cause) {
      if (props.local && cause instanceof RunRequestError && cause.status === 401) props.onSessionExpired();
      return value ?? 0;
    }
  });
  const updates = createTaskUpdates(props.client, () => ({ kind: "workspace" }));
  createEffect(on(updates.tasks, () => { void updateAttention(); }, { defer: true }));
  createEffect(on(updates.notifications, () => {
    if (personalAccount()) void updateUnread();
  }, { defer: true }));
  const workInboxLabel = () => {
    const count = attentionCount();
    return count ? `Agent tasks, ${count} ${count === 1 ? "item needs" : "items need"} attention` : undefined;
  };
  const refreshWorkspaceCounts = () => {
    if (document.hidden) return;
    if (personalAccount() && !unread.loading) void updateUnread();
    if (!attentionCount.loading) void updateAttention();
  };
  const workspaceCountsTimer = window.setInterval(refreshWorkspaceCounts, 6_000);
  document.addEventListener("visibilitychange", refreshWorkspaceCounts);
  onCleanup(() => {
    window.clearInterval(workspaceCountsTimer);
    document.removeEventListener("visibilitychange", refreshWorkspaceCounts);
  });
  const [projects, { refetch: refreshProjects }] = createResource(projectPage,
    (after) => capture(() => props.client.projects(after || undefined)));
  const projectSave = action();
  const projectIssueView = (): ProjectIssueView => route().archive ? "archive" : route().board ? "board" : "list";
  const newIssueParent = () => route().newIssue && route().project
    ? new URLSearchParams(route().search).get("parent") || undefined : undefined;
  const nextProjectCursor = () => {
    const rows = projects()?.data;
    return rows?.length === 100 ? rows.at(-1)?.id : undefined;
  };
  const changeProjectPage = (after: string | undefined) => setProjectPage(after ?? "");

  function navigate(path: string, replace = false) {
    const current = route();
    const destination = workspaceRoute(new URL(path, window.location.origin).pathname);
    if (replace || destination.newIssue && current.newIssue) {
      window.history.replaceState(destination.newIssue ? window.history.state : null, "", path);
    } else {
      window.history.pushState(destination.newIssue ? { issueCreationStartedHere: true } : null, "", path);
    }
    const next = readWorkspaceRoute();
    setRoute(next);
    setMenuOpen(false);
    const researchSelectionChanged = current.research && next.research && current.project === next.project &&
      (current.researchSession !== next.researchSession || current.experiment !== next.experiment);
    if (!next.review && !next.implementation && !researchSelectionChanged) queueMicrotask(() => {
      if (route() !== next) return;
      const event = next.issueSection === "activity" ? new URLSearchParams(next.search).get("at") : null;
      const target = event ? document.getElementById(`activity-${event}`) : null;
      (target ?? document.querySelector<HTMLElement>("main h1"))?.focus();
    });
  }
  const onLocationChange = () => {
    const wasCreating = route().newIssue;
    setRoute(readWorkspaceRoute());
    setMenuOpen(false);
    if (wasCreating && !route().newIssue) queueMicrotask(() => document.querySelector<HTMLElement>("main h1")?.focus());
  };
  window.addEventListener("popstate", onLocationChange);
  window.addEventListener("hashchange", onLocationChange);
  onCleanup(() => {
    window.removeEventListener("popstate", onLocationChange);
    window.removeEventListener("hashchange", onLocationChange);
  });

  function follow(event: MouseEvent, path: string) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    navigate(path);
  }

  function replaceView(path: string) {
    window.history.replaceState(window.history.state, "", path);
    setRoute(readWorkspaceRoute());
  }

  function cancelIssueCreation() {
    if (window.history.state?.issueCreationStartedHere === true) window.history.back();
    else {
      const project = route().project;
      const parent = newIssueParent();
      navigate(parent ? issueLink(project, parent) : project ? projectLink(project) : workspaceRoot, true);
    }
  }

  const workspaceNavigation = (): AppShellNavigationGroup[] => [{
    label: "All projects",
    items: [
      { label: "Agent tasks", href: attentionLink, current: Boolean(route().work || route().taskGroups), badge: countBadge(attentionCount()),
        ariaLabel: workInboxLabel(), onClick: (event) => follow(event, attentionLink) },
      { label: "Notifications", href: notificationsLink, current: Boolean(route().notifications),
        badge: countBadge(unreadCount()),
        ariaLabel: unreadCount() ? `Notifications, ${unreadCount()} unread` : undefined,
        onClick: (event) => follow(event, notificationsLink) },
      { label: "My issues", href: myIssuesLink, current: Boolean(route().myIssues), onClick: (event) => follow(event, myIssuesLink) },
      { label: "Runtime", href: runtimeLink, current: route().devices && !route().project, onClick: (event) => follow(event, runtimeLink) },
    ],
  }, {
    label: "Projects",
    items: projectNavigationItems(),
  }];

  const [offPageProject] = createResource(() => {
    const id = route().project;
    return id && id !== "-" && !projects.loading && !projects()?.data?.some(project => project.id === id) && id;
  }, id => capture(() => props.client.project(id)));

  function projectNavigationItems(): AppShellNavigationGroup["items"] {
    const active = route();
    const page = projects()?.data ?? [];
    const extra = offPageProject()?.data;
    const visible = extra && extra.id === active.project && !page.some(project => project.id === extra.id)
      ? [extra, ...page] : page;
    return visible.map(project => {
      const selected = active.project === project.id;
      const href = projectLink(project.id);
      return {
        label: project.name,
        href,
        onClick: event => follow(event, href),
        children: selected ? projectSectionIds.map(id => {
          const { label, link } = projectSections[id];
          return { label, href: link(project.id), current: projectSection(active) === id,
            onClick: (event: MouseEvent) => follow(event, link(project.id)) };
        }) : undefined,
      };
    });
  }

  return <TaskAnswerDraftProvider value={drafts.answer}><AppShell brandHref={workspaceRoot}
    brandOnClick={(event) => follow(event, workspaceRoot)} navigation={workspaceNavigation()}
    menuOpen={menuOpen()} onMenuToggle={() => setMenuOpen(!menuOpen())}
    primaryAction={{ label: "New issue", href: newIssueLink(route().project), current: Boolean(route().newIssue),
      onClick: (event) => follow(event, newIssueLink(route().project)) }}
    utility={<WorkspaceSearch client={props.client} location={route()} navigate={navigate} />}
    navigationExtra={<div class="pattern-app-pagination">
      <PaginationControls after={projectPage()} nextCursor={nextProjectCursor()} nextLabel="Next projects"
        nextFirst busy={projects.loading} onPageChange={changeProjectPage} />
    </div>}
    account={<div aria-label="Workspace account">
      <Show when={profile()?.data}>{(actor) => <bdi class="workspace-account-name" aria-live="polite">
        {props.local === "open" ? "Local workspace" : props.local === "session" ? "Passkey enabled" : workspaceActorLabel(actor())}
      </bdi>}</Show>
      <Show when={props.local === "open"} fallback={<ActionButton variant="tertiary" wide onClick={props.onSignOut}>Sign out</ActionButton>}>
        <PasskeySetup register={props.registerPasskey} />
      </Show>
      <Show when={props.signOutError}><p class="error" role="alert">{props.signOutError}</p></Show>
    </div>} mainClass="central-workspace">
      <Show when={!route().issue && projectSection(route())}>{(section) =>
        <RouteTabs class="project-sections" variant="underline" label="Project sections" current={section()} onFollow={follow}
          items={projectSectionIds.map(id => ({ id, label: projectSections[id].label }))}
          href={(id) => projectSections[id].link(route().project)} />
      }</Show>
      <Switch>
        <Match when={route().newIssue}>
          <header class="page-heading issue-create-heading">
            <h1 tabindex={-1}>{newIssueParent() ? "New sub-issue" : "New issue"}</h1>
            <ActionButton variant="tertiary" onClick={cancelIssueCreation}>Cancel</ActionButton>
          </header>
          <Show when={route().project && JSON.stringify([route().project, newIssueParent()])} keyed fallback={
            <IssueProjectPicker client={props.client} projects={projects()?.data} onFollow={follow} onPick={navigate} />
          }>{(_key) => <CreateIssue client={props.client} project={route().project} parentIssue={newIssueParent()} drafts={drafts.issue} onFollow={follow}
            restoringDraft={profile.loading} onCreated={(id) => navigate(issueLink(route().project, id), true)} />}</Show>
        </Match>
        <Match when={route().templates}>
          <Show when={route().project} keyed>{(project) =>
            <ProjectIssueTemplates client={props.client} project={project}
              navigation={<ProjectIssueNavigation project={project} mode="templates" onFollow={follow} />}
              projectName={projects()?.data?.find(({ id }) => id === project)?.name} onFollow={follow} />
          }</Show>
        </Match>
        <Match when={route().notifications}>
          <Show when={route().notifications} keyed>{(mode) =>
            <WorkspaceNotifications mode={mode} client={props.client} actor={profile()?.data}
              profileLoading={profile.loading} notificationRevision={updates.notifications()}
              onFollow={follow} onOpen={navigate} onRead={() => void updateUnread()} />
          }</Show>
        </Match>
        <Match when={route().myIssues}>
          <MyIssues client={props.client} actor={profile()?.data} profileLoading={profile.loading} onFollow={follow} />
        </Match>
        <Match when={route().work}>
          <Show when={route().work} keyed>{(mode) => <WorkInbox mode={mode} search={route().search} client={props.client} projects={projects()?.data}
            personalAccount={personalAccount()} taskRevision={updates.tasks()} onFollow={follow} onFilterChange={replaceView} onAnswered={() => void updateAttention()} />}</Show>
        </Match>
        <Match when={route().taskGroups}>
          <Show when={route().taskGroup} keyed fallback={
            <TaskGroupList client={props.client} projects={projects()?.data} onFollow={follow} onOpen={navigate} />
          }>{(id) => <TaskGroupView client={props.client} id={id} onFollow={follow} />}</Show>
        </Match>
        <Match when={route().devices}>
          <Show when={route().project} keyed fallback={
            <RuntimeProjects selection={runtimeSelection} load={props.client.runtimeProjects} after={projectPage()} localDevice={profile()?.data?.localDevice}
              projects={projects()?.data} error={projects()?.error} nextCursor={nextProjectCursor()} projectsLoading={projects.loading}
              onPageChange={changeProjectPage} onFollow={follow} />
          }>{(project) => <DeviceInventory localDeviceId={profile()?.data?.localDevice?.id} client={props.client} project={project} setup={route().runtimeSetup}
            setupDevice={route().runtimeDevice}
            canManageDeviceGrants={profile()?.data?.canManageDeviceGrants === true}
            onFollow={follow} />}</Show>
        </Match>
        <Match when={route().budget}>
          <Show when={route().project} keyed>{(project) =>
            <ProjectModelBudget client={props.client} project={project} onFollow={follow}
              canManageModelSettings={profile()?.data?.canManageModelSettings === true} />
          }</Show>
        </Match>
        <Match when={!route().project}>
          <header class="page-heading"><h1 tabindex={-1}>Projects</h1></header>
          <Show when={projects()?.error}>{(error) => <p role="alert" class="error">{error()}</p>}</Show>
          <Show when={projects()?.data?.length}>
            <Surface as="section" bordered class="issue-detail" aria-label="Your projects">
              <ul class="work-inbox-list">
                <For each={projects()?.data}>{(project) => <li>
                  <a class="work-inbox-entry" href={projectLink(project.id)} onClick={(event) => follow(event, projectLink(project.id))}>
                    <span><strong>{project.name}</strong><small>{project.id}</small></span>
                  </a>
                </li>}</For>
              </ul>
              <PaginationControls after={projectPage()} nextCursor={nextProjectCursor()} nextLabel="Next projects"
                nextFirst busy={projects.loading} onPageChange={changeProjectPage} />
            </Surface>
          </Show>
          <Surface as="section" bordered class="issue-detail" aria-label="Register a project">
            <details open={projects()?.data?.length === 0}>
            <summary>New project</summary>
            <form onSubmit={(event) => {
              const form = formData(event);
              void projectSave.run(async () => {
                const project = await props.client.register(field(form, "id"), field(form, "name"));
                void refreshProjects();
                navigate(projectLink(project.id));
              });
            }}>
              <FormField.Input label="Project ID" name="id" required pattern={idPattern}
                autocapitalize="none" autocomplete="off" autocorrect="off" spellcheck={false} />
              <FormField.Input label="Project name" name="name" required maxlength={256} enterkeyhint="done"
                onInput={(event) => validateByteLimit(event, "Project name", 256)} />
              <Show when={projectSave.error()}>{(error) => <p role="alert" class="error">{error()}</p>}</Show>
              <ActionButton variant="primary" type="submit" busy={projectSave.busy()} busyLabel="Registering project…">Register project</ActionButton>
            </form>
            </details>
          </Surface>
        </Match>
        <Match when={route().insights}>
          <Show when={route().project} keyed>{(project) =>
            <ProjectInsights memory={insightsMemory} taskRevision={updates.tasks()} client={props.client} project={project} view={route().insights ?? "features"}
              onFollow={follow} />
          }</Show>
        </Match>
        <Match when={route().research}>
          <ResearchPage project={route().project} session={route().researchSession} experiment={route().experiment}
            request={props.client.researchRequest} navigate={navigate} />
        </Match>
        <Match when={route().projectActivity}>
          <Show when={route().project} keyed>{(project) =>
            <ProjectActivity client={props.client} project={project} search={route().search} onFollow={follow}
              navigation={<ProjectIssueNavigation project={project} mode="activity" onFollow={follow} />} />
          }</Show>
        </Match>
        <Match when={route().project && !route().issue}>
          <Show when={projectIssueViews[projectIssueView()].link(route().project)} keyed>{(_path) =>
            <ProjectView client={props.client} project={route().project} mode={projectIssueView()}
              search={route().search} personal={personalAccount()} onFollow={follow} onReplaceView={replaceView} />
          }</Show>
        </Match>
        <Match when={route().issue}>
          <Show when={issueLink(route().project, route().issue)} keyed>{(_path) =>
            <IssueView client={props.client} project={route().project} id={route().issue} section={route().issueSection ?? "overview"} taskId={route().implementation}
              sessionId={route().implementationSession} reviewId={route().review} search={route().search} onFollow={follow} onNavigate={navigate}
              drafts={drafts} restoringDraft={profile.loading} />
          }</Show>
        </Match>
      </Switch>
  </AppShell></TaskAnswerDraftProvider>;
}

function ProjectView(props: {
  client: CentralClient;
  project: string;
  mode: ProjectIssueView;
  search: string;
  personal: boolean;
  onFollow: (event: MouseEvent, path: string) => void;
  onReplaceView: (path: string) => void;
}) {
  const archived = () => props.mode === "archive";
  const board = () => props.mode === "board";
  const view = createMemo(() => {
    const params = new URLSearchParams(props.search);
    return { filters: issueFilters(params), after: params.get("after") || undefined };
  });
  const [project] = createResource(() => capture(() => props.client.project(props.project)));
  const [labels, { refetch: refreshLabels }] = createResource(() => capture(() => props.client.issueLabels(props.project)));
  type IssuePage = { query: ReturnType<typeof view>; data?: Awaited<ReturnType<CentralClient["issues"]>>; error?: string };
  const [issues, { refetch }] = createResource<IssuePage, ReturnType<typeof view>>(() => board() ? false : view(),
    async (query, { value }) => {
      const loaded = await capture(() => props.client.issues(props.project, { ...query, archived: archived() }));
      return { query, data: loaded.data ?? (value?.query === query ? value.data : undefined), error: loaded.error };
    });
  const visibleIssues = () => issues()?.query === view() ? issues() : undefined;
  refreshWhenVisible(() => void refetch(), () => !board() && !issues.loading && !view().after);
  const routePath = () => projectIssueViews[props.mode].link(props.project);
  const tabs = () => issueQuery(view().filters);
  const updateView = (filters: ReturnType<typeof issueFilters>, after?: string) => {
    props.onReplaceView(`${routePath()}${issueQuery(filters, after)}`);
  };
  const activeFilters = () => {
    const filters = view().filters;
    const label = labels()?.data?.find(({ id }) => id === filters.label)?.name ?? filters.label;
    return [
      ...(filters.q ? [`Search: ${filters.q}`] : []),
      ...(filters.status ? [`Status: ${issueStatuses[filters.status]}`] : []),
      ...(filters.priority ? [`Priority: ${issuePriorities[filters.priority]}`] : []),
      ...(filters.blocked === undefined ? [] : [filters.blocked ? "Dependencies: Blocked" : "Dependencies: No open blockers"]),
      ...(filters.assignee ? [`Assignee: ${issueAssigneeFilters[filters.assignee]}`] : []),
      ...(label ? [`Label: ${label}`] : []),
      ...(filters.due ? [`Due: ${issueDueFilters[filters.due]}`] : []),
      ...(filters.sort ? [`Sort: ${issueSorts[filters.sort]}`] : []),
    ];
  };
  const resetFilters = (event: MouseEvent & { currentTarget: HTMLButtonElement }) => {
    event.currentTarget.form?.reset();
    updateView({});
  };
  const filterForm = () => <CollectionToolbar label="Filter issues" activeFilters={activeFilters()}
    onSubmit={(event) => updateView(issueFilters(formData(event)))}
    primary={<FormField.Input label="Search issues" type="search" name="q" value={view().filters.q ?? ""}
      maxlength={200} enterkeyhint="search" placeholder="Title, description or issue key" />}
    filters={<>
      <TriageFields filters status={view().filters.status} priority={view().filters.priority} />
      <IssueDependencyFilter blocked={view().filters.blocked} />
      <FormField.Select label="Assignee" name="assignee" value={view().filters.assignee ?? ""}>
        <option value="">Any assignee</option>
        <For each={Object.entries(issueAssigneeFilters)}>{([key, label]) =>
          <option value={key} disabled={key === "me" && !props.personal}>{label}</option>
        }</For>
      </FormField.Select>
      <FormField.Select label="Label" name="label">
        <option value="" selected={!view().filters.label}>All labels</option>
        <Show when={labels()?.data?.some(({ id }) => id === view().filters.label) ? undefined : view().filters.label}>{(label) =>
          <option value={label()} selected>Selected label</option>}
        </Show>
        <For each={labels()?.data}>{(label) => <option value={label.id} selected={view().filters.label === label.id}>{label.name}</option>}</For>
      </FormField.Select>
      <FormField.Select label="Due date" name="due" value={view().filters.due ?? ""}>
        <option value="">Any due date</option>
        <For each={Object.entries(issueDueFilters)}>{([key, label]) => <option value={key}>{label}</option>}</For>
      </FormField.Select>
      <FormField.Select label="Sort by" name="sort" value={view().filters.sort ?? "id"}>
        <For each={Object.entries(issueSorts)}>{([key, label]) => <option value={key}>{label}</option>}</For>
      </FormField.Select>
    </>}
    actions={<>
      <ActionButton variant="primary" type="submit">Apply filters</ActionButton>
      <Show when={activeFilters().length}>
        <ActionButton variant="tertiary" type="button" onClick={resetFilters}>Clear all</ActionButton>
      </Show>
    </>} />;
  const collectionState = () => board() ? { kind: "ready" as const } : issueCollectionState({
    loading: issues.loading,
    rows: visibleIssues()?.data?.length ?? 0,
    filtered: Boolean(tabs()),
    error: visibleIssues()?.error,
    emptyLabel: archived() ? "No archived issues" : "No issues yet",
  });
  return <>
    <IssueCollectionScreen title={project()?.data?.name ?? props.project} count={visibleIssues()?.data?.length}
      description={archived() ? "Archived issues" : "Issues"} state={collectionState()}
      actions={<Show when={!archived()}><>
        <ActionLink variant="primary" href={newIssueLink(props.project)}
          onClick={(event) => props.onFollow(event, newIssueLink(props.project))}>New issue</ActionLink>
      </></Show>}
      navigation={<ProjectIssueNavigation project={props.project} mode={props.mode} issueSearch={tabs()} onFollow={props.onFollow} />}
      toolbar={<>
        <Show when={project()?.error}>{(error) => <p role="alert" class="error">{error()}</p>}</Show>
        <Show when={props.personal && !archived()}><SavedIssueViews client={props.client} project={props.project} mode={board() ? "board" : "list"}
          filters={view().filters} onFollow={props.onFollow} /></Show>
        {filterForm()}
        <Show when={labels()?.error}><p class="error" role="alert">Could not load project labels.
          <ActionButton variant="secondary" type="button" onClick={() => void refreshLabels()}>Retry labels</ActionButton></p></Show>
      </>}
      stateAction={collectionState().kind === "error"
        ? <ActionButton variant="secondary" onClick={() => void refetch()}>Retry issues</ActionButton>
        : !archived() ? <ActionLink variant="primary" href={newIssueLink(props.project)}
          onClick={(event) => props.onFollow(event, newIssueLink(props.project))}>Create issue</ActionLink> : undefined}>
      <Show when={board()} fallback={<>
        <Show when={view()} keyed>{(_scope) =>
          <ProjectIssueList client={props.client} project={props.project} issues={visibleIssues()?.data}
            personal={props.personal} loading={false} failed={false} filtered={Boolean(tabs())} archived={archived()}
            reload={() => void refetch()} onFollow={props.onFollow} />
        }</Show>
        <div class="issue-list-actions">
          <PaginationControls after={view().after} nextLabel="Next issues" nextVariant="secondary" busy={issues.loading}
            nextCursor={visibleIssues()?.data?.length === 100 ? visibleIssues()?.data?.at(-1)?.id : undefined}
            onPageChange={(after) => updateView(view().filters, after)} />
        </div>
      </>}>
        <Show when={tabs() || "all"} keyed>{(_query) =>
          <IssueBoard client={props.client} project={props.project} filters={view().filters} onFollow={props.onFollow} />
        }</Show>
      </Show>
    </IssueCollectionScreen>
  </>;
}

function ProjectModelBudget(props: {
  client: CentralClient;
  project: string;
  canManageModelSettings: boolean;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const [version, setVersion] = createSignal(0);
  return <>
    <header class="page-heading">
      <h1 tabindex={-1}>Agent tasks</h1>
      <p>{props.project}</p>
    </header>
    <ProjectTaskTabs project={props.project} current="budget" onFollow={props.onFollow} />
    <ModelBudget client={props.client} project={props.project} view={{ kind: "project" }} refreshVersion={version()} />
    <ModelBudgetSettings project={props.project} modelManager={props.canManageModelSettings ? props.client : undefined}
      onBudgetSaved={() => setVersion((current) => current + 1)} />
  </>;
}

function issueFields(form: FormData, read = field): IssueInput {
  const triage = issueFilters(form);
  return { title: read(form, "title"), description: read(form, "description"), criteria: read(form, "criteria"),
    status: triage.status ?? "backlog", priority: triage.priority ?? "none", dueDate: read(form, "dueDate") || null };
}

function CreateIssue(props: {
  client: CentralClient;
  project: string;
  parentIssue?: string;
  drafts: WorkspaceDrafts["issue"];
  restoringDraft: boolean;
  onFollow: (event: MouseEvent, path: string) => void;
  onCreated: (id: string) => void;
}) {
  const project = props.project;
  const parent = props.parentIssue;
  const key = JSON.stringify([project, parent ?? null]);
  const draft = () => props.drafts.draft.get(key);
  const sending = () => props.drafts.sending.get(key) === true;
  let panel: HTMLElement | undefined;
  const [context, { refetch }] = createResource(() => capture(async () => {
    const [target, parentIssue] = await Promise.all([
      props.client.project(project),
      parent ? props.client.issue(project, parent) : undefined,
    ]);
    return { project: target, parent: parentIssue };
  }));
  const save = action();
  let disposed = false;
  onCleanup(() => { disposed = true; });

  function remember(form: FormData) {
    const generatedId = draft()?.generatedId ?? crypto.randomUUID();
    const next = { ...issueFields(form, rawField), generatedId, customId: rawField(form, "id") };
    props.drafts.draft.set(key, next);
    return next;
  }

  function discard() {
    props.drafts.draft.set(key, undefined);
  }

  function applyTemplate(template: IssueTemplate, mode: TemplateApplyMode) {
    const previous = draft();
    const generatedId = previous?.generatedId ?? crypto.randomUUID();
    const field = (key: "title" | "description" | "criteria") => {
      const current = previous?.[key] ?? "";
      return mode === "fill" && current.trim() ? current : template[key];
    };
    props.drafts.draft.set(key, {
      generatedId, customId: previous?.customId ?? "", dueDate: previous?.dueDate,
      title: field("title"), description: field("description"), criteria: field("criteria"),
      status: mode === "fill" && previous ? previous.status : template.status,
      priority: mode === "fill" && previous ? previous.priority : template.priority,
    });
    queueMicrotask(() => panel?.querySelector<HTMLInputElement>('input[name="title"]')?.focus());
  }

  return <Surface ref={panel} as="section" bordered class="issue-detail issue-create-panel" aria-label="Issue details">
    <Show when={context.loading || props.restoringDraft}><p class="muted" role="status">Loading issue form…</p></Show>
    <Show when={context()?.error}>{(message) => <div class="issue-list-actions">
      <p class="error" role="alert">{message()}</p><ActionButton variant="secondary" type="button" onClick={() => void refetch()}>Retry</ActionButton>
    </div>}</Show>
    <Show when={!props.restoringDraft && context()?.data}>{(selected) => <>
      <p class="issue-create-project">Project <strong>{selected().project.name}</strong></p>
      <Show when={selected().parent}>{(parent) => <p class="issue-create-project">Parent issue <strong>{parent().title}</strong></p>}</Show>
      <IssueTemplatePicker client={props.client} project={project} hasDraft={Boolean(draft())}
        disabled={sending()} onApply={applyTemplate} onFollow={props.onFollow} />
      <IssueFields mode={{ kind: "create", draft: draft(), child: Boolean(parent), remember, discard }}
        busy={sending()} error={save.error()} onSave={(form) => {
        if (sending()) return;
        const submitted = remember(form);
        props.drafts.sending.set(key, true);
        void save.run(async () => {
          try {
            const newId = submitted.customId.trim() || submitted.generatedId;
            const details = issueFields(form);
            const issue = parent
              ? await props.client.createSubIssue(project, newId, parent, details)
              : await props.client.saveIssue(project, newId, details);
            if (draft() === submitted) discard();
            if (!disposed) props.onCreated(issue.id);
          } finally {
            props.drafts.sending.set(key, undefined);
          }
        });
      }} />
    </>}</Show>
  </Surface>;
}

function TriageFields(props: { filters?: boolean; status?: Issue["status"]; priority?: Issue["priority"]; lockStatus?: boolean; disabled?: boolean }) {
  return <>
    <FormField.Select label="Status" name="status" disabled={props.lockStatus || props.disabled}
      value={props.status ?? (props.filters ? "" : "backlog")}>
      <Show when={props.filters}><option value="">All statuses</option></Show>
      <For each={Object.entries(issueStatuses)}>{([key, label]) => <option value={key}>{label}</option>}</For>
    </FormField.Select>
    <Show when={props.lockStatus}><input type="hidden" name="status" value={props.status} /></Show>
    <FormField.Select label="Priority" name="priority" disabled={props.disabled} value={props.priority ?? (props.filters ? "" : "none")}>
      <Show when={props.filters}><option value="">All priorities</option></Show>
      <For each={Object.entries(issuePriorities)}>{([key, label]) => <option value={key}>{label}</option>}</For>
    </FormField.Select>
  </>;
}

type IssueFormMode =
  | { kind: "edit"; issue: Issue }
  | { kind: "create"; draft?: IssueDraft; child: boolean; remember: (data: FormData) => void; discard: () => void };

function IssueFields(props: { mode: IssueFormMode; busy: boolean; error: string; onSave: (data: FormData) => void }) {
  const creation = () => props.mode.kind === "create" ? props.mode : undefined;
  const values = () => props.mode.kind === "edit"
    ? { ...props.mode.issue, dueDate: props.mode.issue.due_date } : props.mode.draft;
  const createLabel = () => creation()?.child ? "Create sub-issue" : "Create issue";
  let title!: HTMLInputElement;
  return <form aria-label={creation() ? createLabel() : "Edit issue"}
    onInput={(event) => { if (!props.busy) creation()?.remember(new FormData(event.currentTarget)); }}
    onSubmit={(event) => props.onSave(formData(event))}>
    <FormField.Input label="Title" name="title" ref={title} value={values()?.title ?? ""} readonly={props.busy}
      required maxlength={512} onInput={(event) => validateByteLimit(event, "Title", 512)} />
    <FormField.TextArea label="Description" name="description" value={values()?.description ?? ""} readonly={props.busy}
      required rows={3} maxlength={32768} onInput={(event) => validateByteLimit(event, "Description", 32768)} />
    <FormField.TextArea label="Completion criteria" name="criteria" value={values()?.criteria ?? ""} readonly={props.busy}
      rows={3} maxlength={16384} onInput={(event) => validateByteLimit(event, "Completion criteria", 16384)} />
    <div class="issue-triage-fields">
      <TriageFields status={values()?.status} priority={values()?.priority} disabled={props.busy}
        lockStatus={props.mode.kind === "edit" && Boolean(props.mode.issue.duplicateOf)} />
      <FormField.Input label="Due date" type="date" name="dueDate" value={values()?.dueDate ?? ""} readonly={props.busy} max="9999-12-31" />
    </div>
    <Show when={creation()}>{(mode) => <>
      <FormField.Input label="Issue ID (optional)" name="id" pattern={idPattern} value={mode().draft?.customId ?? ""}
        readonly={props.busy} maxlength={128} autocapitalize="none" autocomplete="off" autocorrect="off" spellcheck={false} />
      <Show when={mode().draft}>
        <div class="task-draft-actions">
          <p class="muted">Issue draft in this tab.</p>
          <ActionButton variant="tertiary" type="button" disabled={props.busy} onClick={() => { mode().discard(); title.focus(); }}>Discard draft</ActionButton>
        </div>
      </Show>
    </>}</Show>
    <Show when={props.error}><p class="error" role="alert">{props.error}</p></Show>
    <ActionButton variant="primary" type="submit" disabled={props.busy}>{creation() ? createLabel() : "Save issue"}</ActionButton>
  </form>;
}

const issueSections = [
  { id: "overview", label: "Overview" },
  { id: "activity", label: "Activity" },
  { id: "implementation", label: "Implementation" },
  { id: "review", label: "Reviews" },
] satisfies { id: IssueSection; label: string }[];

function IssueView(props: { client: CentralClient; project: string; id: string; section: IssueSection; taskId?: string; sessionId?: string; reviewId?: string; search: string; drafts: WorkspaceDrafts; restoringDraft: boolean; onFollow: (event: MouseEvent, path: string) => void; onNavigate: (path: string) => void }) {
  const taskUpdates = createTaskUpdates(props.client, () => ({ kind: "issue", project: props.project, issue: props.id })).tasks;
  type IssueSnapshot = { data?: Awaited<ReturnType<CentralClient["issue"]>>; error?: string };
  const [issue, { refetch, mutate }] = createResource<IssueSnapshot>(async (_, { value }) => {
    const loaded = await capture(() => props.client.issue(props.project, props.id));
    return { data: loaded.data ?? value?.data, error: loaded.error };
  });
  const active = (section: IssueSection) => props.section === section;
  const [visited, markVisited] = createStore<Partial<Record<IssueSection, boolean>>>({ [props.section]: true });
  createEffect(() => markVisited(props.section, true));
  const implementation = createMemo<string | undefined>((previous) => active("implementation") ? props.taskId : previous);
  const review = createMemo<string | undefined>((previous) => active("review") ? props.reviewId : previous);
  const activitySearch = createMemo<string>((previous) => active("activity") ? props.search : previous ?? "");
  const requestedQuestion = () => new URLSearchParams(props.search).get("question") || undefined;
  function sectionLink(section: IssueSection) {
    const taskId = section === "implementation" ? implementation() : undefined;
    const reviewId = section === "review" ? review() : undefined;
    if (taskId) return implementationLink(props.project, props.id, taskId);
    if (reviewId) return reviewLink(props.project, props.id, reviewId);
    if (section === "activity") return issueSectionLink(props.project, props.id, section) + activitySearch();
    return issueSectionLink(props.project, props.id, section);
  }
  const save = action();
  const triageSave = action();
  const archiveSave = action();
  const [editBase, setEditBase] = createSignal<Issue>();
  const editingIssue = () => editBase() !== undefined;
  const [restored, setRestored] = createSignal(false);
  const triageDisabled = () => triageSave.busy() || save.busy() || editingIssue() || archiveSave.busy();
  const followSave = action();
  const refresh = () => { void refetch(); };
  refreshWhenVisible(refresh, () => !issue.loading && !save.busy() && !triageSave.busy() && !archiveSave.busy() && !followSave.busy());
  function updateTriage(change: Partial<IssueTriage>) {
    const current = issue()?.data;
    if (!current || triageDisabled()) return;
    void triageSave.run(async () => {
      try {
        await props.client.updateIssueTriage(props.project, [{ id: current.id, version: current.version }], change);
      } catch (cause) {
        if (cause instanceof RunRequestError && cause.status === 409) {
          await refetch();
          throw new Error("The issue changed. Check the current values and try again.");
        }
        throw cause;
      }
      await refetch();
    });
  }
  function changeFollowing(follow: boolean) {
    void followSave.run(async () => {
      const following = await props.client.followIssue(props.project, props.id, follow);
      mutate((current) => current?.data ? { data: { ...current.data, following } } : current);
    });
  }
  function changeArchive() {
    const current = issue()?.data;
    if (!current || triageDisabled()) return;
    setRestored(false);
    void archiveSave.run(async () => {
      try {
        const saved = await props.client.setIssueArchived(
          { project: props.project, issue: props.id }, current.version, !current.archived_at,
        );
        await refetch();
        setRestored(saved.archivedAt === null && issue()?.data?.archived_at === null);
      } catch (cause) {
        if (cause instanceof RunRequestError && cause.status === 409) {
          await refetch();
          throw new Error("The issue changed. Review its current state and try again.");
        }
        throw cause;
      }
    });
  }
  return <IssueDetailScreen title={issue()?.data?.title ?? props.id} error={issue()?.error} retry={refresh}
    context={<div class="issue-heading-context">
        <Show when={issue()?.data?.archived_at} fallback={
          <a class="back-link" href={projectLink(props.project)} onClick={(event) => props.onFollow(event, projectLink(props.project))}>‹ Issues</a>
        }>
          <a class="back-link" href={issueArchiveLink(props.project)}
            onClick={(event) => props.onFollow(event, issueArchiveLink(props.project))}>‹ Archived issues</a>
        </Show>
        <Show when={issue()?.data?.issue_key}>{(key) => <span class="muted mono">{key()}</span>}</Show>
        <Show when={issue()?.data}>
          <CopyLink path={issueLink(props.project, props.id)} label="Copy issue link" />
        </Show>
      </div>}>
    <Show when={issue()?.data}>{(current) => <>
      <Show when={current().duplicateOf}>{(original) => {
        const path = () => issueLink(original().project, original().issue);
        return <p class="issue-duplicate-notice">Duplicate of <a href={path()}
          onClick={(event) => props.onFollow(event, path())}>{original().title}</a></p>;
      }}</Show>
      <dl class="issue-properties issue-triage-summary">
        <div><dt>Status</dt><dd>
          <FormField.InlineSelect class="issue-triage-control" label="Change issue status" data-status={current().status}
            value={current().status} disabled={triageDisabled() || Boolean(current().duplicateOf)} onChange={(event) => {
              const status = event.currentTarget.value;
              event.currentTarget.value = current().status;
              if (isIssueStatus(status) && status !== current().status) updateTriage({ status });
            }}>
            <For each={Object.entries(issueStatuses)}>{([key, label]) => <option value={key}>{label}</option>}</For>
          </FormField.InlineSelect>
        </dd></div>
        <div><dt>Priority</dt><dd>
          <FormField.InlineSelect class="issue-triage-control" label="Change issue priority" data-priority={current().priority}
            value={current().priority} disabled={triageDisabled()} onChange={(event) => {
              const priority = event.currentTarget.value;
              event.currentTarget.value = current().priority;
              if (isIssuePriority(priority) && priority !== current().priority) updateTriage({ priority });
            }}>
            <For each={Object.entries(issuePriorities)}>{([key, label]) => <option value={key}>{label}</option>}</For>
          </FormField.InlineSelect>
        </dd></div>
        <div><dt>Due date</dt><dd><Show when={current().due_date} fallback={<span class="muted">No due date</span>}>
          <IssueDueDate issue={current()} />
        </Show></dd></div>
        <div><dt>Assignee</dt><dd class="issue-assignee">
          <IssueAssignee client={props.client} source={{ project: props.project, issue: props.id }}
            assignment={current().assignment} refresh={async () => { await refetch(); }} />
        </dd></div>
      </dl>
      <Show when={triageSave.busy()}><p class="muted" role="status">Updating issue…</p></Show>
      <Show when={triageSave.error()}>{(error) => <p role="alert" class="error">{error()}</p>}</Show>
      <div class="issue-list-actions issue-detail-actions">
        <Show when={current().following !== null}>
          <ActionButton variant="secondary" type="button" disabled={followSave.busy()}
            onClick={() => changeFollowing(!current().following)}>
            {current().following ? "Unfollow issue" : "Follow issue"}
          </ActionButton>
        </Show>
        <ActionButton variant="secondary" type="button" disabled={triageDisabled()} onClick={changeArchive}>
          {current().archived_at ? "Restore issue" : "Archive issue"}
        </ActionButton>
        <span class="muted" role="status">{current().archived_at ? "This issue is archived." : restored() ? "Issue restored." : ""}</span>
      </div>
      <Show when={archiveSave.error()}>{(error) => <p role="alert" class="error">{error()}</p>}</Show>
      <Show when={followSave.error()}>{(error) => <p role="alert" class="error">{error()}</p>}</Show>
      <RouteTabs label="Issue sections" items={issueSections} current={props.section} href={sectionLink} onFollow={props.onFollow} />
      <Show when={visited.overview}>
        <div class="issue-overview" hidden={!active("overview")}>
          <div class="issue-overview-primary">
            <Surface as="section" bordered class="issue-detail" aria-labelledby="description">
            <h2 id="description">Description</h2>
            <Markdown source={current().description} />
            <Show when={current().criteria}><h3>Completion criteria</h3><Markdown source={current().criteria} /></Show>
            <details open={editingIssue()} onToggle={(event) => {
              if (event.currentTarget.open) setEditBase((base) => base ?? current());
              else setEditBase(undefined);
            }}>
              <summary aria-disabled={save.busy() || triageSave.busy() || archiveSave.busy() || undefined}
                onClick={(event) => { if (save.busy() || triageSave.busy() || archiveSave.busy()) event.preventDefault(); }}>Edit issue</summary>
              <Show when={editBase()}>{(base) =>
                <IssueFields mode={{ kind: "edit", issue: base() }} busy={save.busy()} error={save.error()} onSave={(form) => {
                  if (save.busy()) return;
                  const original = base();
                  const edited = issueFields(form, rawField);
                  void save.run(async () => {
                    const latest = await props.client.issue(props.project, props.id);
                    const details = mergeIssueEdits(original, edited, latest);
                    try {
                      const saved = await props.client.saveIssue(props.project, props.id, details, latest.version);
                      if (editBase()) setEditBase(saved);
                      refresh();
                    } catch (cause) {
                      if (cause instanceof RunRequestError && cause.status === 409) {
                        await refetch();
                        throw new Error("The issue changed while saving. Your input is still in the form.");
                      }
                      throw cause;
                    }
                  });
                }} />
              }</Show>
            </details>
            </Surface>
            <IssueRecentWork active={active("overview")} taskRevision={taskUpdates()} client={props.client} project={props.project} issue={props.id}
              onFollow={props.onFollow} />
          </div>
          <aside class="issue-overview-sidebar" aria-label="Issue organization">
            <IssueHierarchyPanel active={active("overview")} client={props.client}
              source={{ project: props.project, issue: props.id }} onFollow={props.onFollow} />
            <IssueLabelEditor client={props.client} source={{ project: props.project, issue: props.id }}
              attached={current().labels} onChanged={async () => { await refetch(); }} />
            <IssueRelations active={active("overview")} client={props.client}
              source={{ project: props.project, issue: props.id }} version={current().version}
              duplicate={Boolean(current().duplicateOf)} onDuplicateChanged={async () => { await refetch(); }} onFollow={props.onFollow} />
          </aside>
        </div>
      </Show>
      <Show when={visited.activity}>
        <div hidden={!active("activity")}>
          <IssueActivity active={active("activity")} taskRevision={taskUpdates()} client={props.client} project={props.project} issue={props.id}
            issueVersion={current().version} assignmentVersion={current().assignment.version}
            canMention={current().following !== null} drafts={props.drafts.comment} search={activitySearch()}
            onNavigate={props.onNavigate} onFollow={props.onFollow} />
        </div>
      </Show>
      <Show when={visited.implementation}>
        <div hidden={!active("implementation")}>
          <IssueImplementationPanel active={active("implementation")} taskRevision={taskUpdates()} client={props.client} project={props.project}
            issue={current()} taskId={implementation()} sessionId={props.sessionId}
            requestedQuestion={active("implementation") && !props.sessionId ? requestedQuestion() : undefined}
            requestedPatchFile={active("implementation") && !props.sessionId ? new URLSearchParams(props.search).get("file") ?? undefined : undefined}
            drafts={props.drafts.implementation} restoringDraft={props.restoringDraft} onFollow={props.onFollow} onNavigate={props.onNavigate} />
        </div>
      </Show>
      <Show when={visited.review}>
        <div hidden={!active("review")}>
          <IssueReviewPanel active={active("review")} taskRevision={taskUpdates()} client={props.client} project={props.project} issue={props.id}
            duplicate={Boolean(current().duplicateOf)}
            requestedQuestion={active("review") ? requestedQuestion() : undefined}
            reviewId={review()} drafts={props.drafts.review} restoringDraft={props.restoringDraft}
            onNavigate={props.onNavigate} onFollow={props.onFollow} />
        </div>
      </Show>
    </>}</Show>
  </IssueDetailScreen>;
}

const root = document.getElementById("app");
if (root) render((): JSX.Element => <WorkspaceApp />, root);
