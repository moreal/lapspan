import { createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { errorMessage } from "./api";
import type { CentralClient, WorkspaceActor, WorkspaceNotification } from "./central-api";
import { allNotificationsLink, implementationLink, issueLink, notificationsLink, reviewLink } from "./central-routes";

const states: Record<string, string> = {
  waiting: "Waiting",
  completed: "Completed",
  partial: "Partial results",
  succeeded: "Succeeded",
  failed: "Failed",
  cancelled: "Cancelled",
};

function label(notification: WorkspaceNotification) {
  switch (notification.kind) {
    case "comment": return "New comment";
    case "edited": return "Issue updated";
    case "unblocked": return "Issue unblocked";
    case "assignment": return "Assigned to you";
    case "review": return `Review · ${states[notification.state] ?? notification.state}`;
    case "implementation": return `Implementation · ${states[notification.state] ?? notification.state}`;
  }
}

function destination(notification: WorkspaceNotification) {
  switch (notification.kind) {
    case "review": return reviewLink(notification.projectId, notification.issueId, notification.taskId);
    case "implementation": return implementationLink(notification.projectId, notification.issueId, notification.taskId);
    default: return issueLink(notification.projectId, notification.issueId);
  }
}

export function WorkspaceNotifications(props: {
  mode: "unread" | "all";
  client: CentralClient;
  actor?: WorkspaceActor;
  profileLoading: boolean;
  onFollow: (event: MouseEvent, path: string) => void;
  onOpen: (path: string) => void;
  onRead: () => void;
}) {
  const [after, setAfter] = createSignal(new URLSearchParams(location.search).get("after") ?? "");
  const [marking, setMarking] = createSignal(false);
  const [markError, setMarkError] = createSignal("");
  const unread = () => props.mode === "unread";
  const [result, { refetch }] = createResource(() => props.actor?.kind === "account" ? { unread: unread(), after: after() } : false,
    async (query) => {
      try { return { after: query.after, page: await props.client.notifications(query) }; }
      catch (cause) { return { after: query.after, error: errorMessage(cause, "Could not load notifications.") }; }
    });
  const current = () => result()?.after === after() ? result() : undefined;
  const timer = window.setInterval(() => {
    if (!document.hidden && !result.loading && !after() && props.actor?.kind === "account") void refetch();
  }, 6_000);
  onCleanup(() => window.clearInterval(timer));

  function changePage(cursor = "") {
    const path = unread() ? notificationsLink : allNotificationsLink;
    history.replaceState(history.state, "", cursor ? `${path}?${new URLSearchParams({ after: cursor })}` : path);
    setAfter(cursor);
  }

  async function markRead(id: string, path?: string) {
    if (marking()) return;
    setMarking(true);
    setMarkError("");
    try {
      await props.client.markNotificationRead(id);
      props.onRead();
      if (path) props.onOpen(path);
      else void refetch();
    } catch (cause) {
      setMarkError(errorMessage(cause, "Could not mark the notification as read."));
    } finally {
      setMarking(false);
    }
  }

  function open(event: MouseEvent, notification: WorkspaceNotification, path: string) {
    if (notification.read || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
      props.onFollow(event, path);
      return;
    }
    event.preventDefault();
    void markRead(notification.id, path);
  }

  return <>
    <header class="page-heading"><h1 tabindex={-1}>Notifications</h1></header>
    <nav class="work-inbox-nav" aria-label="Notification views">
      <a href={notificationsLink} aria-current={unread() ? "page" : undefined}
        onClick={(event) => props.onFollow(event, notificationsLink)}>Unread</a>
      <a href={allNotificationsLink} aria-current={unread() ? undefined : "page"}
        onClick={(event) => props.onFollow(event, allNotificationsLink)}>All notifications</a>
    </nav>
    <section class="card issue-detail work-inbox" aria-label="Issue notifications">
      <Show when={props.actor?.kind === "account"} fallback={
        <p class="muted">{props.profileLoading ? "Checking your account…" : "Sign in with Authentik to follow issues and receive notifications."}</p>
      }>
        <Show when={markError()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
        <Show when={current()?.error}>{(message) => <p class="error" role="alert">{message()}
          <button type="button" onClick={() => void refetch()}>Retry</button>
        </p>}</Show>
        <Show when={!current() && result.loading}><p class="muted" role="status">Loading notifications…</p></Show>
        <Show when={current()?.page}>{(page) => <>
          <ul class="work-inbox-list">
            <For each={page().notifications} fallback={<li class="notification-empty muted">
              {unread() ? "You have no unread notifications." : "You have no notifications yet."}
            </li>}>{(notification) => {
              const path = destination(notification);
              return <li class="notification-row">
                <a class="work-inbox-entry" href={path} onClick={(event) => open(event, notification, path)}>
                  <span><strong>{notification.issueTitle}</strong>
                    <small>{notification.projectName} / {notification.issueId}</small></span>
                  <span class="notification-details">
                    <span>{label(notification)}{notification.actorName && <> · <bdi>{notification.actorName}</bdi></>}</span>
                    <time datetime={notification.createdAt}>{new Date(notification.createdAt).toLocaleString()}</time>
                  </span>
                </a>
                <Show when={!notification.read}>
                  <button class="review-action" type="button" disabled={marking()}
                    aria-label={`Mark notification for ${notification.issueTitle} as read`}
                    onClick={() => void markRead(notification.id)}>Mark read</button>
                </Show>
              </li>;
            }}</For>
          </ul>
          <div class="issue-list-actions">
            <Show when={after()}><button type="button" onClick={() => changePage()}>First page</button></Show>
            <Show when={page().nextCursor}>{(cursor) =>
              <button type="button" onClick={() => changePage(cursor())}>Older notifications</button>
            }</Show>
          </div>
        </>}</Show>
      </Show>
    </section>
  </>;
}
