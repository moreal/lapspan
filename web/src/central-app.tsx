import { createEffect, createMemo, createResource, createSignal, For, Match, onCleanup, Show, Switch, type JSX } from "solid-js";
import { createStore } from "solid-js/store";
import { render } from "solid-js/web";
import { TextField } from "@kobalte/core/text-field";
import { centralClient, isImplementationReviewId, workspaceActorLabel, type CentralClient, type Issue, type IssueInput, type IssueTemplate, type TaskPage, type WorkspaceTask } from "./central-api";
import { errorMessage, RunRequestError } from "./api";
import { IssueReviewPanel } from "./central-review-panel";
import { IssueImplementationPanel } from "./central-implementation-panel";
import { ModelBudget } from "./central-budget";
import { ModelBudgetSettings } from "./model-budget-settings";
import { DeviceInventory, RuntimeProjects } from "./central-devices";
import { IssueBoard } from "./issue-board";
import { IssueDependencyFilter } from "./issue-dependency-filter";
import { IssueHierarchyPanel } from "./issue-hierarchy";
import { IssueDueDate } from "./issue-due-date";
import { IssueActivity } from "./issue-activity";
import { IssueRecentWork } from "./issue-recent-work";
import { IssueRelations } from "./issue-relations";
import { IssueTemplatePicker, ProjectIssueTemplates, type TemplateApplyMode } from "./issue-templates";
import { IssueLabelEditor } from "./issue-labels";
import { createWorkspaceDrafts, type IssueDraft, type WorkspaceDrafts } from "./task-drafts";
import { Markdown } from "./markdown";
import { MyIssues } from "./my-issues";
import { ProjectIssueList } from "./project-issue-list";
import { SavedIssueViews } from "./saved-issue-views";
import { IssueProjectPicker } from "./issue-project-picker";
import { isIssuePriority, isIssueStatus, issueAssigneeFilters, issueDueFilters, issueFilters, issuePriorities, issueQuery, issueSorts, issueStatuses, type IssueTriage } from "./issue-triage";
import { attentionLink, boardLink, devicesLink, implementationLink, issueArchiveLink, issueLink, issueSectionLink, issueTemplatesLink, myIssuesLink, newIssueLink, notificationsLink, projectLink, reviewLink, runtimeLink, taskGroupsLink, workspaceRoot, workspaceRoute, type IssueSection } from "./central-routes";
import { TaskGroupList, TaskGroupView } from "./central-task-groups";
import { TraceViewerProvider } from "./trace-reference";
import { WorkspaceSearch } from "./workspace-search";
import { WorkInbox } from "./work-inbox";
import { WorkspaceNotifications } from "./workspace-notifications";
import "./styles.css";

const idPattern = "[A-Za-z0-9_\\-][A-Za-z0-9_.\\-]{0,127}";
const questionBadgeLimit = 9;
const projectIssueViews = {
  list: { label: "List", link: projectLink },
  board: { label: "Board", link: boardLink },
  archive: { label: "Archive", link: issueArchiveLink },
};
type ProjectIssueView = keyof typeof projectIssueViews;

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
  const [signIn] = createResource(async () => {
    const result = await capture(browser.signInMethods);
    if (result.data?.oidc) {
      const session = await capture(browser.login);
      if (!session.error) setClient(() => browser);
    }
    return result;
  });
  const destinationQuery = new URLSearchParams(window.location.search);
  const oidcFailed = destinationQuery.get("sign_in") === "failed";
  destinationQuery.delete("sign_in");
  const next = window.location.pathname + (destinationQuery.size ? `?${destinationQuery}` : "");
  const oidcLogin = `/v1/operator/oidc/start?${new URLSearchParams({ next })}`;
  return <Show when={client()} fallback={
    <main class="page central-login">
      <header class="page-heading"><h1>Central workspace</h1></header>
      <section class="card" aria-label="Operator sign-in">
        <Show when={signIn()?.error}>{(error) => <p class="error" role="alert">{error()}</p>}</Show>
        <Show when={signIn()?.data?.oidc}>
          <Show when={oidcFailed}><p class="error" role="alert">Sign-in failed. Try again or check your operator access.</p></Show>
          <a class="review-action" href={oidcLogin}>Sign in with Authentik</a>
        </Show>
        <Show when={signIn()?.data?.token}>
          <form aria-label="Sign in" onSubmit={(event) => {
            event.preventDefault();
            void login.run(async () => {
              const connection = centralClient(token().trim());
              await connection.login();
              setToken("");
              setClient(() => connection);
            });
          }}>
            <TextField class="field" required value={token()} onChange={setToken}>
              <TextField.Label>Operator token</TextField.Label>
              <TextField.Input class="input" type="password" autocomplete="off" />
            </TextField>
            <Show when={login.error()}>{(error) => <p class="error" role="alert">{error()}</p>}</Show>
            <button class="review-action" type="submit" disabled={login.busy()}>Sign in</button>
          </form>
        </Show>
      </section>
    </main>
  }>{(connection) => <TraceViewerProvider load={connection().traceViewer}>
    <Workspace client={connection()} signOutError={login.error()} onSignOut={() => {
      void login.run(async () => {
        await connection().logout();
        setClient(undefined);
      });
    }} />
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

function Workspace(props: { client: CentralClient; onSignOut: () => void; signOutError: string }) {
  const drafts = createWorkspaceDrafts();
  const [route, setRoute] = createSignal(readWorkspaceRoute());
  const [projectPage, setProjectPage] = createSignal("");
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [profile] = createResource(() => capture(props.client.profile));
  const personalAccount = () => profile()?.data?.kind === "account";
  const [unread, { refetch: updateUnread }] = createResource(personalAccount, () => capture(props.client.unreadNotifications));
  const unreadCount = () => unread()?.data ?? 0;
  const [questions, { refetch: updateQuestions }] = createResource<TaskPage<WorkspaceTask> | undefined>(async (_, { value }) => {
    try {
      return await props.client.workspaceTasks({ limit: questionBadgeLimit }, true);
    } catch {
      return value;
    }
  });
  const questionCount = () => questions()?.tasks.length ?? 0;
  const questionBadge = () => questions()?.nextCursor ? `${questionBadgeLimit}+` : String(questionCount());
  const workInboxLabel = () => {
    const count = questionCount();
    if (!count) return undefined;
    const waiting = questions()?.nextCursor ? `More than ${questionBadgeLimit}` : count;
    return `Work inbox, ${waiting} ${count === 1 ? "task needs" : "tasks need"} an answer`;
  };
  const refreshWorkspaceCounts = () => {
    if (document.hidden) return;
    if (personalAccount() && !unread.loading) void updateUnread();
    if (!questions.loading) void updateQuestions();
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
  const runtime = () => route().project ? devicesLink(route().project) : runtimeLink;
  const newIssueParent = () => route().newIssue && route().project
    ? new URLSearchParams(route().search).get("parent") || undefined : undefined;
  const firstProjects = () => setProjectPage("");
  const nextProjects = () => setProjectPage(projects()?.data?.at(-1)?.id ?? "");

  function navigate(path: string, replace = false) {
    const destination = workspaceRoute(new URL(path, window.location.origin).pathname);
    if (replace || destination.newIssue && route().newIssue) {
      window.history.replaceState(destination.newIssue ? window.history.state : null, "", path);
    } else {
      window.history.pushState(destination.newIssue ? { issueCreationStartedHere: true } : null, "", path);
    }
    const next = readWorkspaceRoute();
    setRoute(next);
    setMenuOpen(false);
    if (!next.review && !next.implementation) queueMicrotask(() => document.querySelector<HTMLElement>("main h1")?.focus());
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

  return <div class="console-shell">
    <a class="skip-link" href="#main-content">Skip to content</a>
    <aside class="console-sidebar" classList={{ "workspace-menu-open": menuOpen() }}>
      <a class="brand" href={workspaceRoot} onClick={(event) => follow(event, workspaceRoot)}>
        <span class="brand-mark" aria-hidden="true">π</span>pika-pi
      </a>
      <WorkspaceSearch client={props.client} location={route()} navigate={navigate} />
      <a class="review-action workspace-create-issue" href={newIssueLink(route().project)} aria-current={route().newIssue ? "page" : undefined}
        onClick={(event) => follow(event, newIssueLink(route().project))}>New issue</a>
      <button class="workspace-menu-toggle" type="button" aria-controls="workspace-sidebar-links" aria-expanded={menuOpen()}
        onClick={() => setMenuOpen(!menuOpen())}>Workspace menu</button>
      <div class="workspace-sidebar-links" id="workspace-sidebar-links">
        <nav class="workspace-nav" aria-label="Workspace">
          <div class="nav-group">
            <a href={attentionLink} aria-current={route().work ? "page" : undefined} aria-label={workInboxLabel()}
              onClick={(event) => follow(event, attentionLink)}>Work inbox
              <Show when={questionCount() > 0}><span class="workspace-nav-count" aria-hidden="true">{questionBadge()}</span></Show>
            </a>
            <a href={notificationsLink} aria-current={route().notifications ? "page" : undefined}
              onClick={(event) => follow(event, notificationsLink)}>Notifications
              <Show when={unreadCount() > 0}>
                <span class="workspace-nav-count" aria-label={`${unreadCount()} unread notifications`}>
                  {unreadCount() > 99 ? "99+" : unreadCount()}
                </span>
              </Show>
            </a>
            <a href={myIssuesLink} aria-current={route().myIssues ? "page" : undefined}
              onClick={(event) => follow(event, myIssuesLink)}>My issues</a>
            <a href={taskGroupsLink} aria-current={route().taskGroups ? "page" : undefined}
              onClick={(event) => follow(event, taskGroupsLink)}>Task groups</a>
            <a href={runtime()} aria-current={route().devices ? "page" : undefined}
              onClick={(event) => follow(event, runtime())}>Devices and workers</a>
          </div>
          <div class="nav-group workspace-project-links"><span class="nav-label">Projects</span>
            <For each={projects()?.data}>{(project) => <a href={projectLink(project.id)}
              aria-current={route().project === project.id && !route().devices && !route().issue && !route().newIssue ? "page" : undefined}
              onClick={(event) => follow(event, projectLink(project.id))}>{project.name}</a>}</For>
            <Show when={projects()?.data?.length === 100}>
              <button type="button" onClick={nextProjects}>Next projects</button>
            </Show>
            <Show when={projectPage()}><button type="button" onClick={firstProjects}>First page</button></Show>
          </div>
        </nav>
        <div class="workspace-account" aria-label="Workspace account">
          <Show when={profile()?.data}>{(actor) => <bdi class="workspace-account-name">{workspaceActorLabel(actor())}</bdi>}</Show>
          <button type="button" onClick={props.onSignOut}>Sign out</button>
        </div>
        <Show when={props.signOutError}><p class="error" role="alert">{props.signOutError}</p></Show>
      </div>
    </aside>
    <main id="main-content" class="page central-workspace">
      <Switch>
        <Match when={route().newIssue}>
          <header class="page-heading issue-create-heading">
            <h1 tabindex={-1}>{newIssueParent() ? "New sub-issue" : "New issue"}</h1>
            <button class="review-action" type="button" onClick={cancelIssueCreation}>Cancel</button>
          </header>
          <Show when={route().project && JSON.stringify([route().project, newIssueParent()])} keyed fallback={
            <IssueProjectPicker client={props.client} projects={projects()?.data} onFollow={follow} onPick={navigate} />
          }>{(_key) => <CreateIssue client={props.client} project={route().project} parentIssue={newIssueParent()} drafts={drafts.issue} onFollow={follow}
            onCreated={(id) => navigate(issueLink(route().project, id), true)} />}</Show>
        </Match>
        <Match when={route().templates}>
          <Show when={route().project} keyed>{(project) =>
            <ProjectIssueTemplates client={props.client} project={project}
              projectName={projects()?.data?.find(({ id }) => id === project)?.name} onFollow={follow} />
          }</Show>
        </Match>
        <Match when={route().notifications}>
          <Show when={route().notifications} keyed>{(mode) =>
            <WorkspaceNotifications mode={mode} client={props.client} actor={profile()?.data}
              profileLoading={profile.loading} onFollow={follow} onOpen={navigate} onRead={() => void updateUnread()} />
          }</Show>
        </Match>
        <Match when={route().myIssues}>
          <MyIssues client={props.client} actor={profile()?.data} profileLoading={profile.loading} onFollow={follow} />
        </Match>
        <Match when={route().work}>
          <Show when={route().work} keyed>{(mode) => <WorkInbox mode={mode} search={route().search} client={props.client} projects={projects()?.data}
            onFollow={follow} onFilterChange={replaceView} onAnswered={() => void updateQuestions()} />}</Show>
        </Match>
        <Match when={route().taskGroups}>
          <Show when={route().taskGroup} keyed fallback={
            <TaskGroupList client={props.client} projects={projects()?.data} onFollow={follow} onOpen={navigate} />
          }>{(id) => <TaskGroupView client={props.client} id={id} onFollow={follow} />}</Show>
        </Match>
        <Match when={route().devices}>
          <Show when={route().project} keyed fallback={
            <RuntimeProjects projects={projects()?.data} error={projects()?.error} paged={Boolean(projectPage())}
              onFirst={firstProjects} onNext={nextProjects} onFollow={follow} />
          }>{(project) => <DeviceInventory client={props.client} project={project} setup={route().runtimeSetup}
            setupDevice={route().runtimeDevice}
            canManageDeviceGrants={profile()?.data?.canManageDeviceGrants === true}
            canManageModelSettings={profile()?.data?.canManageModelSettings === true} onFollow={follow} />}</Show>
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
          <section class="card issue-detail" aria-label="Register a project">
            <h2>New project</h2>
            <form onSubmit={(event) => {
              const form = formData(event);
              void projectSave.run(async () => {
                const project = await props.client.register(field(form, "id"), field(form, "name"));
                void refreshProjects();
                navigate(projectLink(project.id));
              });
            }}>
              <label class="field">Project ID<input class="input" name="id" required pattern={idPattern} /></label>
              <label class="field">Project name<input class="input" name="name" required maxlength={256} /></label>
              <Show when={projectSave.error()}>{(error) => <p role="alert" class="error">{error()}</p>}</Show>
              <button class="review-action" disabled={projectSave.busy()} type="submit">Register project</button>
            </form>
          </section>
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
              drafts={drafts} />
          }</Show>
        </Match>
      </Switch>
    </main>
  </div>;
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
  const [issues, { refetch }] = createResource(() => board() ? false : view(),
    (query) => capture(() => props.client.issues(props.project, { ...query, archived: archived() })));
  const routePath = () => projectIssueViews[props.mode].link(props.project);
  const tabs = () => issueQuery(view().filters);
  const updateView = (filters: ReturnType<typeof issueFilters>, after?: string) => {
    props.onReplaceView(`${routePath()}${issueQuery(filters, after)}`);
  };
  const resetFilters = (event: MouseEvent & { currentTarget: HTMLButtonElement }) => {
    event.currentTarget.form?.reset();
    updateView({});
  };
  const filterForm = () => <form class="issue-filters" aria-label="Filter issues" onSubmit={(event) => updateView(issueFilters(formData(event)))}>
    <label class="field">Search issues<input class="input" type="search" name="q" value={view().filters.q ?? ""} maxlength={200} placeholder="Title, description or issue key" /></label>
    <TriageFields filters status={view().filters.status} priority={view().filters.priority} />
    <IssueDependencyFilter blocked={view().filters.blocked} />
    <label class="field">Assignee<select class="input" name="assignee" value={view().filters.assignee ?? ""}>
      <option value="">Any assignee</option>
      <For each={Object.entries(issueAssigneeFilters)}>{([key, label]) =>
        <option value={key} disabled={key === "me" && !props.personal}>{label}</option>
      }</For>
    </select></label>
    <label class="field">Label<select class="input" name="label">
      <option value="" selected={!view().filters.label}>All labels</option>
      <Show when={labels()?.data?.some(({ id }) => id === view().filters.label) ? undefined : view().filters.label}>{(label) =>
        <option value={label()} selected>Selected label</option>}
      </Show>
      <For each={labels()?.data}>{(label) => <option value={label.id} selected={view().filters.label === label.id}>{label.name}</option>}</For>
    </select></label>
    <label class="field">Due date<select class="input" name="due" value={view().filters.due ?? ""}>
      <option value="">Any due date</option>
      <For each={Object.entries(issueDueFilters)}>{([key, label]) => <option value={key}>{label}</option>}</For>
    </select></label>
    <label class="field">Sort by<select class="input" name="sort" value={view().filters.sort ?? "id"}>
      <For each={Object.entries(issueSorts)}>{([key, label]) => <option value={key}>{label}</option>}</For>
    </select></label>
    <div class="issue-list-actions">
      <button class="review-action" type="submit">Apply filters</button>
      <button class="issue-clear-filters" type="button" onClick={resetFilters}>Clear</button>
    </div>
  </form>;
  return <>
    <header class="page-heading issue-create-heading">
      <h1 tabindex={-1}>{project()?.data?.name ?? props.project}</h1>
      <Show when={!archived()}>
        <div class="issue-list-actions">
          <a class="review-action" href={issueTemplatesLink(props.project)}
            onClick={(event) => props.onFollow(event, issueTemplatesLink(props.project))}>Issue templates</a>
          <a class="review-action" href={devicesLink(props.project)}
            onClick={(event) => props.onFollow(event, devicesLink(props.project))}>Devices and workers</a>
        </div>
      </Show>
    </header>
    <Show when={project()?.error}>{(error) => <p role="alert" class="error">{error()}</p>}</Show>
    <section class="card issue-detail issue-collection" aria-labelledby="issue-list">
      <div class="issue-create-heading">
        <h2 id="issue-list">{archived() ? "Archived issues" : "Issues"}</h2>
        <Show when={!archived()}>
          <a class="review-action" href={newIssueLink(props.project)}
            onClick={(event) => props.onFollow(event, newIssueLink(props.project))}>New issue</a>
        </Show>
      </div>
      <nav class="issue-view-tabs" aria-label="Issue view">
        <For each={Object.entries(projectIssueViews)}>{([mode, view]) => {
          const path = () => view.link(props.project) + tabs();
          return <a aria-current={mode === props.mode ? "page" : undefined} href={path()}
            onClick={(event) => props.onFollow(event, path())}>{view.label}</a>;
        }}</For>
      </nav>
      <Show when={props.personal && !archived()}>
        <SavedIssueViews client={props.client} project={props.project} mode={board() ? "board" : "list"}
          filters={view().filters} onFollow={props.onFollow} />
      </Show>
      <Show when={archived()} fallback={filterForm()}>
        <details>
          <summary>{tabs() ? "Filters applied" : "Filters"}</summary>
          {filterForm()}
        </details>
      </Show>
      <Show when={labels()?.error}><p class="error" role="alert">Could not load project labels.
        <button type="button" onClick={() => void refreshLabels()}>Retry labels</button></p></Show>
      <Show when={board()} fallback={<>
        <Show when={issues()?.error}>{(error) => <p role="alert" class="error">{error()} <button type="button" onClick={() => void refetch()}>Retry</button></p>}</Show>
        <Show when={view()} keyed>{(_scope) =>
          <ProjectIssueList client={props.client} project={props.project} issues={issues()?.data}
            loading={issues.loading} failed={Boolean(issues()?.error)} filtered={Boolean(tabs())} archived={archived()}
            reload={() => void refetch()} onFollow={props.onFollow} />
        }</Show>
        <div class="issue-list-actions">
          <Show when={view().after}><button type="button" onClick={() => updateView(view().filters)}>First page</button></Show>
          <Show when={!issues.loading && issues()?.data?.length === 100 && issues()?.data?.at(-1)?.id}>{(cursor) =>
            <button type="button" onClick={() => updateView(view().filters, cursor())}>Next issues</button>
          }</Show>
        </div>
      </>}>
        <Show when={tabs() || "all"} keyed>{(_query) =>
          <IssueBoard client={props.client} project={props.project} filters={view().filters} onFollow={props.onFollow} />
        }</Show>
      </Show>
    </section>
    <Show when={!archived()}>
      <ModelBudget client={props.client} project={props.project} view={{ kind: "project" }} onManage={props.onFollow} />
    </Show>
  </>;
}

function ProjectModelBudget(props: {
  client: CentralClient;
  project: string;
  canManageModelSettings: boolean;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const [version, setVersion] = createSignal(0);
  const back = () => projectLink(props.project);
  return <>
    <header class="page-heading">
      <a class="back-link" href={back()} onClick={(event) => props.onFollow(event, back())}>‹ Issues</a>
      <h1 tabindex={-1}>Model settings</h1>
      <p>{props.project}</p>
    </header>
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
  onFollow: (event: MouseEvent, path: string) => void;
  onCreated: (id: string) => void;
}) {
  const project = props.project;
  const parent = props.parentIssue;
  const key = JSON.stringify([project, parent ?? null]);
  const draft = () => props.drafts.get(key);
  let generatedId = draft()?.generatedId;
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
    generatedId ??= crypto.randomUUID();
    const next = { ...issueFields(form, rawField), generatedId, customId: rawField(form, "id") };
    props.drafts.set(key, next);
    return next;
  }

  function discard() {
    generatedId = undefined;
    props.drafts.set(key, undefined);
  }

  function applyTemplate(template: IssueTemplate, mode: TemplateApplyMode) {
    const previous = draft();
    generatedId ??= crypto.randomUUID();
    const field = (key: "title" | "description" | "criteria") => {
      const current = previous?.[key] ?? "";
      return mode === "fill" && current.trim() ? current : template[key];
    };
    props.drafts.set(key, {
      generatedId, customId: previous?.customId ?? "", dueDate: previous?.dueDate,
      title: field("title"), description: field("description"), criteria: field("criteria"),
      status: mode === "fill" && previous ? previous.status : template.status,
      priority: mode === "fill" && previous ? previous.priority : template.priority,
    });
    queueMicrotask(() => panel?.querySelector<HTMLInputElement>('input[name="title"]')?.focus());
  }

  return <section ref={panel} class="card issue-detail issue-create-panel" aria-label="Issue details">
    <Show when={context.loading}><p class="muted" role="status">Loading project…</p></Show>
    <Show when={context()?.error}>{(message) => <div class="issue-list-actions">
      <p class="error" role="alert">{message()}</p><button type="button" onClick={() => void refetch()}>Retry</button>
    </div>}</Show>
    <Show when={context()?.data}>{(selected) => <>
      <p class="issue-create-project">Project <strong>{selected().project.name}</strong></p>
      <Show when={selected().parent}>{(parent) => <p class="issue-create-project">Parent issue <strong>{parent().title}</strong></p>}</Show>
      <IssueTemplatePicker client={props.client} project={project} hasDraft={Boolean(draft())}
        disabled={save.busy()} onApply={applyTemplate} onFollow={props.onFollow} />
      <IssueFields mode={{ kind: "create", draft: draft(), child: Boolean(parent), remember, discard }}
        busy={save.busy()} error={save.error()} onSave={(form) => {
        if (save.busy()) return;
        const submitted = remember(form);
        void save.run(async () => {
          const newId = submitted.customId.trim() || submitted.generatedId;
          const details = issueFields(form);
          const issue = parent
            ? await props.client.createSubIssue(project, newId, parent, details)
            : await props.client.saveIssue(project, newId, details);
          if (draft() === submitted) discard();
          if (!disposed) props.onCreated(issue.id);
        });
      }} />
    </>}</Show>
  </section>;
}

function TriageFields(props: { filters?: boolean; status?: Issue["status"]; priority?: Issue["priority"]; lockStatus?: boolean }) {
  return <>
    <label class="field">Status<select class="input" name="status" disabled={props.lockStatus}
      value={props.status ?? (props.filters ? "" : "backlog")}>
      <Show when={props.filters}><option value="">All statuses</option></Show>
      <For each={Object.entries(issueStatuses)}>{([key, label]) => <option value={key}>{label}</option>}</For>
    </select></label>
    <Show when={props.lockStatus}><input type="hidden" name="status" value={props.status} /></Show>
    <label class="field">Priority<select class="input" name="priority" value={props.priority ?? (props.filters ? "" : "none")}>
      <Show when={props.filters}><option value="">All priorities</option></Show>
      <For each={Object.entries(issuePriorities)}>{([key, label]) => <option value={key}>{label}</option>}</For>
    </select></label>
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
    onInput={(event) => creation()?.remember(new FormData(event.currentTarget))}
    onSubmit={(event) => props.onSave(formData(event))}>
    <label class="field">Title<input class="input" name="title" ref={title} value={values()?.title ?? ""} required maxlength={512} /></label>
    <label class="field">Description<textarea class="input" name="description" value={values()?.description ?? ""} required rows={3} /></label>
    <label class="field">Completion criteria<textarea class="input" name="criteria" value={values()?.criteria ?? ""} rows={3} /></label>
    <div class="issue-triage-fields">
      <TriageFields status={values()?.status} priority={values()?.priority}
        lockStatus={props.mode.kind === "edit" && Boolean(props.mode.issue.duplicateOf)} />
      <label class="field">Due date<input class="input" type="date" name="dueDate" value={values()?.dueDate ?? ""} max="9999-12-31" /></label>
    </div>
    <Show when={creation()}>{(mode) => <>
      <label class="field">Issue ID (optional)<input class="input" name="id" pattern={idPattern} value={mode().draft?.customId ?? ""} /></label>
      <Show when={mode().draft}>
        <div class="task-draft-actions">
          <p class="muted">Issue draft kept while you navigate in this tab.</p>
          <button type="button" disabled={props.busy} onClick={() => { mode().discard(); title.focus(); }}>Discard draft</button>
        </div>
      </Show>
    </>}</Show>
    <Show when={props.error}><p class="error" role="alert">{props.error}</p></Show>
    <button class="review-action" type="submit" disabled={props.busy}>{creation() ? createLabel() : "Save issue"}</button>
  </form>;
}

const issueSections = [
  { id: "overview", label: "Overview" },
  { id: "activity", label: "Activity" },
  { id: "implementation", label: "Implementation" },
  { id: "review", label: "Reviews" },
] satisfies { id: IssueSection; label: string }[];

function IssueView(props: { client: CentralClient; project: string; id: string; section: IssueSection; taskId?: string; sessionId?: string; reviewId?: string; search: string; drafts: WorkspaceDrafts; onFollow: (event: MouseEvent, path: string) => void; onNavigate: (path: string) => void }) {
  const [issue, { refetch, mutate }] = createResource(() => capture(() => props.client.issue(props.project, props.id)));
  const active = (section: IssueSection) => props.section === section;
  const [visited, markVisited] = createStore<Partial<Record<IssueSection, boolean>>>({ [props.section]: true });
  createEffect(() => markVisited(props.section, true));
  const implementation = createMemo<string | undefined>((previous) => active("implementation") ? props.taskId : previous);
  const review = createMemo<string | undefined>((previous) => active("review") ? props.reviewId : previous);
  const activitySearch = createMemo<string>((previous) => active("activity") ? props.search : previous ?? "");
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
  const [editingIssue, setEditingIssue] = createSignal(false);
  const [restored, setRestored] = createSignal(false);
  const triageDisabled = () => triageSave.busy() || save.busy() || editingIssue() || archiveSave.busy();
  const assignmentSave = action();
  const followSave = action();
  const refresh = () => { void refetch(); };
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
  function updateAssignment(assign: boolean) {
    void assignmentSave.run(async () => {
      try {
        const assignment = await props.client.assignIssue(props.project, props.id, assign);
        mutate((current) => current?.data ? { data: { ...current.data, assignment } } : current);
      } catch (cause) {
        if (cause instanceof RunRequestError && cause.status === 409) {
          refresh();
          throw new Error("The assignee changed. Check the current assignee and try again.");
        }
        throw cause;
      }
    });
  }
  return <>
    <header class="page-heading">
      <div class="issue-heading-context">
        <Show when={issue()?.data?.archived_at} fallback={
          <a class="back-link" href={projectLink(props.project)} onClick={(event) => props.onFollow(event, projectLink(props.project))}>‹ Issues</a>
        }>
          <a class="back-link" href={issueArchiveLink(props.project)}
            onClick={(event) => props.onFollow(event, issueArchiveLink(props.project))}>‹ Archived issues</a>
        </Show>
        <Show when={issue()?.data?.issue_key}>{(key) => <span class="muted mono">{key()}</span>}</Show>
      </div>
      <h1 tabindex={-1}>{issue()?.data?.title ?? props.id}</h1>
    </header>
    <Show when={issue()?.error}>{(error) => <p class="error" role="alert">{error()} <button type="button" onClick={refresh}>Retry</button></p>}</Show>
    <Show when={issue()?.data}>{(current) => <>
      <Show when={current().duplicateOf}>{(original) => {
        const path = () => issueLink(original().project, original().issue);
        return <p class="issue-duplicate-notice">Duplicate of <a href={path()}
          onClick={(event) => props.onFollow(event, path())}>{original().title}</a></p>;
      }}</Show>
      <dl class="issue-properties issue-triage-summary">
        <div><dt>Status</dt><dd>
          <select class="input issue-triage-control" aria-label="Change issue status" data-status={current().status}
            value={current().status} disabled={triageDisabled() || Boolean(current().duplicateOf)} onChange={(event) => {
              const status = event.currentTarget.value;
              event.currentTarget.value = current().status;
              if (isIssueStatus(status) && status !== current().status) updateTriage({ status });
            }}>
            <For each={Object.entries(issueStatuses)}>{([key, label]) => <option value={key}>{label}</option>}</For>
          </select>
        </dd></div>
        <div><dt>Priority</dt><dd>
          <select class="input issue-triage-control" aria-label="Change issue priority" data-priority={current().priority}
            value={current().priority} disabled={triageDisabled()} onChange={(event) => {
              const priority = event.currentTarget.value;
              event.currentTarget.value = current().priority;
              if (isIssuePriority(priority) && priority !== current().priority) updateTriage({ priority });
            }}>
            <For each={Object.entries(issuePriorities)}>{([key, label]) => <option value={key}>{label}</option>}</For>
          </select>
        </dd></div>
        <div><dt>Due date</dt><dd><Show when={current().due_date} fallback={<span class="muted">No due date</span>}>
          <IssueDueDate issue={current()} />
        </Show></dd></div>
        <div><dt>Assignee</dt><dd class="issue-assignee">
          <bdi>{current().assignment.assigneeName ?? "Unassigned"}</bdi>
          <Show when={current().assignment.canAssign && (!current().assignment.assigneeName || current().assignment.assignedToMe)}>
            <button class="review-action" type="button" disabled={assignmentSave.busy()} onClick={() => updateAssignment(!current().assignment.assignedToMe)}>
              {current().assignment.assignedToMe ? "Unassign me" : "Assign to me"}
            </button>
          </Show>
        </dd></div>
      </dl>
      <Show when={triageSave.busy()}><p class="muted" role="status">Updating issue…</p></Show>
      <Show when={triageSave.error()}>{(error) => <p role="alert" class="error">{error()}</p>}</Show>
      <div class="issue-list-actions issue-detail-actions">
        <Show when={current().following !== null}>
          <button class="review-action" type="button" disabled={followSave.busy()}
            onClick={() => changeFollowing(!current().following)}>
            {current().following ? "Unfollow issue" : "Follow issue"}
          </button>
        </Show>
        <button type="button" disabled={triageDisabled()} onClick={changeArchive}>
          {current().archived_at ? "Restore issue" : "Archive issue"}
        </button>
        <span class="muted" role="status">{current().archived_at ? "This issue is archived." : restored() ? "Issue restored." : ""}</span>
      </div>
      <Show when={archiveSave.error()}>{(error) => <p role="alert" class="error">{error()}</p>}</Show>
      <Show when={followSave.error()}>{(error) => <p role="alert" class="error">{error()}</p>}</Show>
      <Show when={assignmentSave.error()}>{(error) => <p role="alert" class="error">{error()}</p>}</Show>
      <nav class="issue-view-tabs" aria-label="Issue sections">
        <For each={issueSections}>{(section) => {
          const path = () => sectionLink(section.id);
          return <a href={path()} aria-current={active(section.id) ? "page" : undefined}
            onClick={(event) => props.onFollow(event, path())}>{section.label}</a>;
        }}</For>
      </nav>
      <Show when={visited.overview}>
        <div class="issue-overview" hidden={!active("overview")}>
          <section class="card issue-detail" aria-labelledby="description">
            <h2 id="description">Description</h2>
            <Markdown source={current().description} />
            <Show when={current().criteria}><h3>Completion criteria</h3><Markdown source={current().criteria} /></Show>
            <details open={editingIssue()} onToggle={(event) => setEditingIssue(event.currentTarget.open)}>
              <summary aria-disabled={triageSave.busy() || archiveSave.busy() || undefined}
                onClick={(event) => { if (triageSave.busy() || archiveSave.busy()) event.preventDefault(); }}>Edit issue</summary>
              <IssueFields mode={{ kind: "edit", issue: current() }} busy={save.busy()} error={save.error()} onSave={(form) => {
                void save.run(async () => {
                  await props.client.saveIssue(props.project, props.id, issueFields(form), current().version);
                  refresh();
                });
              }} />
            </details>
          </section>
          <IssueRecentWork active={active("overview")} client={props.client} project={props.project} issue={props.id}
            onFollow={props.onFollow} />
          <IssueHierarchyPanel active={active("overview")} client={props.client}
            source={{ project: props.project, issue: props.id }} onFollow={props.onFollow} />
          <IssueLabelEditor client={props.client} source={{ project: props.project, issue: props.id }}
            attached={current().labels} onChanged={async () => { await refetch(); }} />
          <IssueRelations active={active("overview")} client={props.client}
            source={{ project: props.project, issue: props.id }} version={current().version}
            duplicate={Boolean(current().duplicateOf)} onDuplicateChanged={async () => { await refetch(); }} onFollow={props.onFollow} />
        </div>
      </Show>
      <Show when={visited.activity}>
        <div hidden={!active("activity")}>
          <IssueActivity active={active("activity")} client={props.client} project={props.project} issue={props.id}
            issueVersion={current().version} assigneeName={current().assignment.assigneeName}
            search={activitySearch()} onNavigate={props.onNavigate} onFollow={props.onFollow} />
        </div>
      </Show>
      <Show when={visited.implementation}>
        <div hidden={!active("implementation")}>
          <IssueImplementationPanel active={active("implementation")} client={props.client} project={props.project}
            issue={current()} taskId={implementation()} sessionId={props.sessionId}
            drafts={props.drafts.implementation} onFollow={props.onFollow} onNavigate={props.onNavigate} />
        </div>
      </Show>
      <Show when={visited.review}>
        <div hidden={!active("review")}>
          <IssueReviewPanel active={active("review")} client={props.client} project={props.project} issue={props.id}
            duplicate={Boolean(current().duplicateOf)}
            reviewId={review()} drafts={props.drafts.review} onNavigate={props.onNavigate} onFollow={props.onFollow} />
        </div>
      </Show>
    </>}</Show>
  </>;
}

const root = document.getElementById("app");
if (root) render((): JSX.Element => <WorkspaceApp />, root);
