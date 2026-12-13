import { createSignal, For, Show } from "solid-js";
import { BrandMark, productName } from "../brand-mark";
import { workspaceRoute, type InsightsView } from "../central-routes";
import { TraceViewerProvider } from "../trace-reference";
import { ActionButton, Text } from "../ui";
import { demoClient, demoNow, demoProject } from "./fixture";
import { ProjectInsights, type ExplorerState } from "./project-insights";
import type { ImplementationAttempt } from "../central-api";

export function InsightsPreview(props: { initial?: InsightsView; showTheme?: boolean }) {
  const memory = new Map<string, ExplorerState>();
  const [view, setView] = createSignal<InsightsView>(props.initial ?? "features");
  const [session, setSession] = createSignal<{ id: string; attempt?: ImplementationAttempt }>();
  let dialog!: HTMLDialogElement;
  async function follow(event: MouseEvent, path: string) {
    event.preventDefault();
    const route = workspaceRoute(path);
    if (route.insights) setView(route.insights);
    if (route.implementationSession && route.implementation) {
      const task = await demoClient.implementation(route.implementation, { project: demoProject, issueId: route.issue });
      setSession({ id: route.implementationSession, attempt: task.implementationSpans?.find(a => a.sessionId === route.implementationSession) });
      dialog.showModal();
    }
  }
  return <TraceViewerProvider load={async () => undefined}>
    <main class="ins-preview">
      <Show when={props.showTheme}>
        <header class="ins-brand"><BrandMark /><strong>{productName}</strong>
          <ActionButton variant="tertiary" onClick={() => {
            const root = document.documentElement;
            const dark = root.dataset.theme === "dark" ||
              (root.dataset.theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
            root.dataset.theme = dark ? "light" : "dark";
          }}>Toggle theme</ActionButton>
        </header>
      </Show>
      <ProjectInsights memory={memory} project={demoProject} client={demoClient} previewTime={demoNow} view={view()} onFollow={follow} />
      <dialog ref={dialog} class="ins-session" aria-label="Sample session">
        <Text role="section">Sample session</Text>
        <p>{session()?.id}</p>
        <For each={session()?.attempt?.toolSpans} fallback={<p>No completed tools recorded in this sample.</p>}>
          {tool => <p>{tool.name} · {tool.state} · {tool.finishedAtMs - tool.startedAtMs} ms</p>}
        </For>
        <ActionButton onClick={() => dialog.close()}>Close</ActionButton>
      </dialog>
    </main>
  </TraceViewerProvider>;
}
