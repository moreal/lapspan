import { createEffect, createSignal, onCleanup } from "solid-js";
import { errorMessage } from "./api";
import type { CentralClient } from "./central-api";

type SearchState = { kind: "idle" | "loading" }
  | { kind: "error"; message: string }
  | ({ kind: "ready" } & Awaited<ReturnType<CentralClient["searchWorkspace"]>>);

export function createWorkspaceSearch(load: CentralClient["searchWorkspace"], query: () => string,
  kind?: Parameters<CentralClient["searchWorkspace"]>[2]) {
  const [attempt, setAttempt] = createSignal(0);
  const [state, setState] = createSignal<SearchState>({ kind: "idle" });

  createEffect(() => {
    attempt();
    const term = query().trim();
    if (!term) {
      setState({ kind: "idle" });
      return;
    }
    const controller = new AbortController();
    setState({ kind: "loading" });
    const timer = window.setTimeout(async () => {
      try {
        const result = await load(term, controller.signal, kind);
        if (!controller.signal.aborted) setState({ kind: "ready", ...result });
      } catch (cause) {
        if (!controller.signal.aborted) setState({ kind: "error", message: errorMessage(cause, "Search is unavailable.") });
      }
    }, 200);
    onCleanup(() => { window.clearTimeout(timer); controller.abort(); });
  });

  return {
    state,
    retry: () => setAttempt((current) => current + 1),
    found: () => { const current = state(); return current.kind === "ready" ? current : undefined; },
    error: () => { const current = state(); return current.kind === "error" ? current.message : undefined; },
  };
}
