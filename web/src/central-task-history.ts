import { createEffect, createMemo, createResource, createSignal } from "solid-js";
import { errorMessage } from "./api";
import type { TaskPage } from "./central-api";

function mergeTasks<T extends { id: string }>(recent: T[], older: T[]) {
  const byId = new Map<string, T>();
  for (const task of [...recent, ...older]) {
    if (!byId.has(task.id)) byId.set(task.id, task);
  }
  return [...byId.values()];
}

export function createTaskHistory<T extends { id: string }>(load: (cursor?: string) => Promise<TaskPage<T>>, name: string) {
  const [older, setOlder] = createSignal<TaskPage<T>>();
  const [loadingOlder, setLoadingOlder] = createSignal(false);
  const [olderError, setOlderError] = createSignal("");
  const [history, { refetch }] = createResource(async () => {
    try { return { page: await load() }; }
    catch (cause) { return { error: errorMessage(cause, `Could not load ${name}.`) }; }
  });
  const recent = createMemo<TaskPage<T> | undefined>((previous) => history()?.page ?? previous);
  const tasks = createMemo(() => mergeTasks(recent()?.tasks ?? [], older()?.tasks ?? []));
  const nextCursor = () => (older() ?? recent())?.nextCursor;

  createEffect<TaskPage<T> | undefined>((previous) => {
    const current = recent();
    if (previous && current && previous !== current) {
      const currentIds = new Set(current.tasks.map(({ id }) => id));
      const shifted = previous.tasks.filter(({ id }) => !currentIds.has(id));
      setOlder((page) => page && { ...page, tasks: mergeTasks(shifted, page.tasks) });
    }
    return current;
  });

  async function loadOlder() {
    const cursor = nextCursor();
    if (!cursor || loadingOlder()) return;
    setLoadingOlder(true);
    setOlderError("");
    setOlder((page) => page ?? { tasks: [], nextCursor: cursor });
    try {
      const page = await load(cursor);
      setOlder((previous) => ({ tasks: mergeTasks(previous?.tasks ?? [], page.tasks), nextCursor: page.nextCursor }));
    } catch (cause) {
      setOlderError(errorMessage(cause, `Could not load older ${name}.`));
    } finally {
      setLoadingOlder(false);
    }
  }

  return { tasks, recent, refetch, nextCursor, loadOlder, loadingOlder, olderError,
    loading: () => history.loading, error: () => history()?.error };
}
