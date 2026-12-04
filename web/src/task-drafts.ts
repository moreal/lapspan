import { createSignal } from "solid-js";
import type { IssueInput } from "./central-api";

export interface IssueDraft extends IssueInput {
  generatedId: string;
  customId: string;
}

export interface ImplementationDraft {
  outcome?: string;
  constraints?: string;
  criteria?: string;
  files?: File[];
}

export interface ReviewDraft {
  revision?: string;
  workflow?: string;
  sourceOnly?: boolean;
  sourceSnapshot?: string;
  prompt?: string;
  criteria?: string;
  patch?: File;
}

function createDraftStore<T>() {
  const [drafts, setDrafts] = createSignal(new Map<string, T>());
  return {
    get: (key: string) => drafts().get(key),
    set(key: string, value: T | undefined) {
      setDrafts((current) => {
        const next = new Map(current);
        if (value !== undefined) next.set(key, value);
        else next.delete(key);
        return next;
      });
    },
  };
}

export function createWorkspaceDrafts() {
  return { issue: createDraftStore<IssueDraft>(), implementation: createDraftStore<ImplementationDraft>(), review: createDraftStore<ReviewDraft>() };
}

export type WorkspaceDrafts = ReturnType<typeof createWorkspaceDrafts>;
