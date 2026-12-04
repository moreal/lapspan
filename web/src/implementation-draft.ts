import { createSignal } from "solid-js";

export interface ImplementationDraft {
  outcome?: string;
  constraints?: string;
  criteria?: string;
  files?: File[];
}

export function createImplementationDrafts() {
  const [drafts, setDrafts] = createSignal(new Map<string, ImplementationDraft>());
  return {
    get: (key: string) => drafts().get(key),
    set(key: string, value: ImplementationDraft | undefined) {
      setDrafts((current) => {
        const next = new Map(current);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      });
    },
  };
}

export type ImplementationDrafts = ReturnType<typeof createImplementationDrafts>;
