import { batch, createSignal, onCleanup, onMount } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { errorMessage, RunRequestError } from "../api";
import { refreshWhenVisible } from "../visible-refresh";
import type { EvalCase, ResearchCommand, ResearchState } from "./types";

export type ResearchRequest = (path: string, init?: RequestInit) => Promise<unknown>;

function readState(value: unknown): ResearchState {
  if (value && typeof value === "object" && "sessions" in value && Array.isArray(value.sessions) &&
      "experiments" in value && Array.isArray(value.experiments) && "evalSets" in value && Array.isArray(value.evalSets) &&
      "nextSteps" in value && value.nextSteps && typeof value.nextSteps === "object" &&
      "autoRegister" in value && typeof value.autoRegister === "boolean" &&
      "capNanoUsd" in value && Number.isSafeInteger(value.capNanoUsd)) {
    return value as ResearchState;
  }
  throw new Error("Central returned an invalid research response.");
}

export function createResearchResource(request: ResearchRequest, project: string) {
  const path = `/v1/projects/${encodeURIComponent(project)}/research`;
  const [store, setStore] = createStore<{ state?: ResearchState }>({});
  const [loading, setLoading] = createSignal(true);
  const [loadError, setLoadError] = createSignal("");
  const [denied, setDenied] = createSignal(false);
  const [pending, setPending] = createSignal<ResearchCommand["kind"]>();
  const [commandError, setCommandError] = createSignal("");
  const [commandConflict, setCommandConflict] = createSignal(false);
  let reading: AbortController | undefined;
  let active = true;

  const isDenied = (error: unknown) => error instanceof RunRequestError && (error.status === 401 || error.status === 403);
  function accept(value: unknown) {
    const state = readState(value);
    batch(() => {
      setStore("state", reconcile(state));
      setDenied(false);
      setLoadError("");
    });
    return state;
  }

  async function refresh() {
    if (reading || pending()) return;
    const controller = new AbortController();
    reading = controller;
    setLoading(true);
    try {
      const response = await request(path, { signal: controller.signal });
      if (reading === controller) accept(response);
    } catch (error) {
      if (reading !== controller) return;
      if (isDenied(error)) {
        setStore("state", undefined);
        setDenied(true);
        setLoadError("You don’t have access to research in this project.");
      } else {
        setLoadError(errorMessage(error, "Research could not be loaded."));
      }
    } finally {
      if (reading === controller) {
        reading = undefined;
        setLoading(false);
      }
    }
  }

  async function send(command: ResearchCommand): Promise<ResearchState | undefined> {
    if (!store.state || pending()) return;
    reading?.abort();
    reading = undefined;
    setLoading(false);
    setPending(command.kind);
    setCommandError("");
    setCommandConflict(false);
    let shouldRefresh = false;
    try {
      const response = await request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(command),
      });
      if (active) return accept(response);
    } catch (error) {
      if (!active) return;
      const conflict = error instanceof RunRequestError && error.status === 409;
      shouldRefresh = conflict || isDenied(error);
      setCommandConflict(conflict);
      setCommandError(conflict ? "Research changed. Review the latest plan before submitting again."
        : errorMessage(error, "The research update could not be saved."));
    } finally {
      if (active) {
        setPending(undefined);
        if (shouldRefresh) void refresh();
      }
    }
  }

  async function loadSource(run: string): Promise<EvalCase> {
    const value = await request(`${path}/sources/${encodeURIComponent(run)}`);
    if (value && typeof value === "object" &&
        "id" in value && typeof value.id === "string" &&
        "input" in value && typeof value.input === "string") return value as EvalCase;
    throw new Error("Central returned an invalid source run.");
  }

  onMount(() => {
    void refresh();
    refreshWhenVisible(() => void refresh(), () => !loading() && !denied() && !pending());
  });
  onCleanup(() => {
    active = false;
    reading?.abort();
    reading = undefined;
  });
  return { state: () => store.state, loading, pending, loadError, commandError, commandConflict, denied, refresh, send, loadSource,
    clearCommandError: () => setCommandError("") };
}
