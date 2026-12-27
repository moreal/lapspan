import { For, Show, createEffect, createMemo, createSignal, on, type JSX } from "solid-js";
import { ActionButton, ActionLink, Badge, EmptyState, Field, Surface, Text, TextArea } from "../ui";
import { AgentAvatar } from "../ui/agent-avatar";
import { ConversationFrame } from "../patterns/conversation";
import type { NextStep } from "../central-api";
import { formatNanoUsd } from "../budget";
import { byteLimitMessage } from "../display-values";
import { PlanEditor } from "./plan-editor";
import { changedFactors } from "./plan-editor-model";
import { planSummary, priorPlanRevisions, researchStatus, subjectNames } from "./session-model";
import type { Plan, ResearchCommand, ResearchSession, ResearchState, Turn } from "./types";

type SessionViewProps = {
  session: ResearchSession;
  state: ResearchState;
  pending?: ResearchCommand["kind"];
  commandConflict: boolean;
  send: (command: ResearchCommand) => Promise<ResearchState | undefined>;
  experimentPath: (id: string) => string;
  follow: (event: MouseEvent, path: string) => void;
};

const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const turnNames: Record<Turn["role"], string> = { loop: "Loop", user: "You", system: "Research" };
const money = (nanoUsd: number) => formatNanoUsd(String(nanoUsd));

export function ResearchStatus(props: { status: string; step?: NextStep }) {
  const presentation = () => researchStatus(props.status, props.step);
  return <Badge tone={presentation().tone}>{presentation().label}</Badge>;
}

function Pair(props: { label: string; children: JSX.Element }) {
  return <div class="research-pair"><dt>{props.label}</dt><dd>{props.children}</dd></div>;
}

export function SessionConversation(props: SessionViewProps & { onOpenPlan: () => void }) {
  const [text, setText] = createSignal("");
  const [localError, setLocalError] = createSignal("");
  const experiments = createMemo(() => props.state.experiments.filter((experiment) => experiment.sessionId === props.session.id));
  const workerBusy = () => props.session.status === "proposing" || props.session.status === "reviewing";
  let scrollRegion: HTMLDivElement | undefined;
  let followLatest = false;
  let draftRequest: { text: string; nonce: string; revision: number } | undefined;

  createEffect(on(() => [props.session.turns.length, experiments().length], () => {
    if (followLatest) queueMicrotask(() => {
      if (scrollRegion?.isConnected && scrollRegion.clientHeight) scrollRegion.scrollTop = scrollRegion.scrollHeight;
    });
  }, { defer: true }));

  async function post(event: SubmitEvent) {
    event.preventDefault();
    const message = text().trim();
    if (!message || workerBusy() || props.pending) return;
    const error = byteLimitMessage("Message", message, 8192);
    setLocalError(error);
    if (error) return;
    if (!draftRequest || draftRequest.text !== message) {
      draftRequest = { text: message, nonce: crypto.randomUUID(), revision: props.session.revision };
    }
    const submitted = text();
    const result = await props.send({ kind: "turn", sessionId: props.session.id, ...draftRequest });
    if (!result && props.commandConflict) draftRequest = undefined;
    if (result) {
      draftRequest = undefined;
      if (text() === submitted) setText("");
      followLatest = true;
      if (scrollRegion?.clientHeight) scrollRegion.scrollTop = scrollRegion.scrollHeight;
    }
  }

  return <>
    <div class="research-panel-header research-spread">
      <div>
        <Text as="h2" role="section" tabindex={-1} data-research-focus>{props.session.title}</Text>
        <Text role="meta" tone="secondary">{subjectNames[props.session.subject]}</Text>
      </div>
      <ResearchStatus status={props.session.status} step={props.state.nextSteps[props.session.id]} />
    </div>
    <div ref={scrollRegion} class="research-conversation-scroll" onScroll={(event) => {
      const region = event.currentTarget;
      followLatest = region.scrollHeight - region.scrollTop - region.clientHeight <= 48;
    }}>
      <ConversationFrame label="Conversation with Loop">
        <Show when={props.session.turns.length} fallback={
          <EmptyState compact title="No messages yet" description="Ask Loop about the research question or open the plan to define the experiment." />
        }>
          <ol aria-label="Session messages" aria-live="polite" aria-relevant="additions">
            <For each={props.session.turns}>{(turn) => <li>
              <article class="pattern-message research-message" data-role={turn.role}>
                <Show when={turn.role === "loop"}><AgentAvatar agent="loop" size="row" /></Show>
                <div class="research-message-body">
                  <header class="research-message-header">
                    <Text as="strong" role="label">{turnNames[turn.role]}</Text>
                    <Show when={Number.isFinite(turn.atMs) && Math.abs(turn.atMs) <= 8.64e15}>
                      <time class="research-meta" dateTime={new Date(turn.atMs).toISOString()}>{timeFormat.format(turn.atMs)}</time>
                    </Show>
                  </header>
                  <p class="pattern-message-content">{turn.text}</p>
                </div>
              </article>
            </li>}</For>
          </ol>
        </Show>
        <Show when={props.session.plan}>{(plan) => <Surface class="research-proposal research-stack" bordered>
          <div class="research-spread">
            <Text role="label" tone="brand">Experiment plan</Text>
            <Badge>Revision {props.session.revision}</Badge>
          </div>
          <Text as="h3" role="section">{plan().question}</Text>
          <ActionButton onClick={props.onOpenPlan}>View current plan</ActionButton>
        </Surface>}</Show>
        <Show when={experiments().length}>
          <ul class="research-receipts" aria-label="Experiments from this conversation">
            <For each={experiments()}>{(experiment) => <li>
              <Surface class="research-stack" bordered padding="compact">
                <div class="research-spread">
                  <Text as="strong" role="label">{experiment.id} · Revision {experiment.revision}</Text>
                  <ResearchStatus status={experiment.status} step={props.state.nextSteps[experiment.id]} />
                </div>
                <Show when={experiment.finding}>{(finding) => <Text>{finding().summary}</Text>}</Show>
                <ActionLink href={props.experimentPath(experiment.id)}
                  onClick={(event) => props.follow(event, props.experimentPath(experiment.id))}>View experiment</ActionLink>
              </Surface>
            </li>}</For>
          </ul>
        </Show>
      </ConversationFrame>
    </div>
    <form class="research-composer research-stack" onSubmit={(event) => void post(event)}>
      <Show when={workerBusy()}>
        <Text as="p" role="meta" tone="secondary" aria-live="polite">
          {props.session.status === "proposing"
            ? "Loop needs a proposal worker to respond. You can draft or edit the plan while you wait."
            : "Review is pending. Test and Review need separate research workers."}
        </Text>
      </Show>
      <Field value={text()} onChange={(value) => { setText(value); setLocalError(""); }}>
        <Field.Label>Message Loop</Field.Label>
        <TextArea rows={2} placeholder="Ask a question about the evidence or plan" readOnly={workerBusy()}
          onKeyDown={(event: KeyboardEvent & { currentTarget: HTMLTextAreaElement }) => {
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }} />
      </Field>
      <Show when={localError()}><p class="pattern-inline-error" role="alert">{localError()}</p></Show>
      <div class="research-actions">
        <ActionButton type="submit" variant="primary" busy={props.pending === "turn"} busyLabel="Sending…"
          disabled={workerBusy() || !text().trim() || Boolean(props.pending && props.pending !== "turn")}>Send</ActionButton>
      </div>
    </form>
  </>;
}

function PlanFacts(props: {
  plan: Plan;
  digest?: string;
  summary: ReturnType<typeof planSummary>;
  policyCapNanoUsd?: number;
}) {
  return <>
    <dl class="research-facts">
      <Pair label="Subject">{subjectNames[props.plan.subject]}</Pair>
      <Pair label="Evaluation set">{props.summary.evalSet?.name ?? "Unavailable"}</Pair>
      <Pair label="Conditions">{props.plan.arms.length}</Pair>
      <Pair label="Changed factors">{changedFactors(props.plan.arms).join(", ") || "None"}</Pair>
      <Pair label="Repeat each case">{props.plan.repetitions}</Pair>
      <Pair label="Planned trials">{props.summary.trialCount ?? "Unavailable"}</Pair>
      <Pair label="Plan cost cap">{money(props.plan.capNanoUsd)}</Pair>
      <Show when={props.policyCapNanoUsd}>{(cap) => <Pair label="Policy cost cap">{money(cap())}</Pair>}</Show>
    </dl>
    <Show when={props.policyCapNanoUsd !== undefined && props.summary.overLimit}>
      <p class="research-hold">The plan exceeds the per-experiment policy limit.</p>
    </Show>
    <details class="research-plan-controls">
      <summary>Conditions and evidence versions</summary>
      <div class="research-stack">
        <For each={props.plan.arms}>{(arm, index) => <div class="research-stack">
          <Text as="h4" role="label">{index() === 0 ? "Baseline" : "Candidate"} · {arm.id}</Text>
          <dl class="research-facts">
            <Pair label="Model">{arm.model}</Pair>
            <Pair label="Skill">{arm.skill}</Pair>
            <Pair label={arm.repositoryDigest ? "Git revision" : "Input version"}><code>{arm.revision}</code></Pair>
            <Show when={arm.repositoryDigest}>{digest => <Pair label="Repository SHA-256"><code>{digest()}</code></Pair>}</Show>
            <Pair label="Network">{arm.network === "none" ? "Blocked" : "Allowlisted"}</Pair>
            <Show when={arm.documentDigest}>{digest => <Pair label="Document SHA-256"><code>{digest()}</code></Pair>}</Show>
            <Pair label="Memory">{arm.memoryMiB} MiB</Pair>
            <Pair label="Time limit">{arm.timeoutMs} ms</Pair>
            <Show when={!arm.repositoryDigest}>
              <Pair label="Frozen source snapshot">{arm.snapshot ? "Included" : "None"}</Pair>
            </Show>
          </dl>
          <Text as="strong" role="label">Instructions</Text>
          <p class="pattern-message-content">{arm.instructions}</p>
        </div>}</For>
        <dl class="research-facts">
          <Pair label="Evaluation set ID"><code>{props.plan.evalSetId}</code></Pair>
          <Show when={props.summary.evalSet?.digest}>{(digest) =>
            <Pair label="Set fingerprint"><code>{digest()}</code></Pair>
          }</Show>
          <Show when={props.digest}>{(digest) => <Pair label="Plan fingerprint"><code>{digest()}</code></Pair>}</Show>
        </dl>
      </div>
    </details>
  </>;
}

function RevisionHistory(props: Pick<SessionViewProps, "session" | "state" | "experimentPath" | "follow">) {
  const revisions = createMemo(() => priorPlanRevisions(props.session, props.state));
  return <Show when={revisions().length}>
    <Surface as="section" aria-label="Plan revision history" bordered padding="compact" class="research-stack">
      <Text as="h3" role="section">Plan revision history</Text>
      <For each={revisions()}>{(revision) => {
        const summary = createMemo(() => planSummary({ ...props.session, ...revision }, props.state));
        return <details class="research-plan-controls">
          <summary>Revision {revision.revision}</summary>
          <div class="research-stack">
            <Text as="h4" role="section">{revision.plan.question}</Text>
            <PlanFacts plan={revision.plan} digest={revision.digest} summary={summary()} />
            <Text as="h4" role="label">Decision criteria</Text>
            <p class="pattern-message-content">{revision.plan.criteria}</p>
            <Show when={summary().experiment}>{(experiment) =>
              <ActionLink href={props.experimentPath(experiment().id)}
                onClick={(event) => props.follow(event, props.experimentPath(experiment().id))}>View registered experiment</ActionLink>
            }</Show>
          </div>
        </details>;
      }}</For>
    </Surface>
  </Show>;
}

export function SessionPlan(props: SessionViewProps & { onOpenEvalSets: () => void }) {
  const [editing, setEditing] = createSignal(false);
  const summary = createMemo(() => planSummary(props.session, props.state));
  const step = () => props.state.nextSteps[props.session.id];

  return <>
    <div class="research-panel-header research-spread">
      <Text as="h2" role="section" tabindex={-1} data-research-focus>Experiment plan</Text>
      <Show when={props.session.revision}><Badge>Revision {props.session.revision}</Badge></Show>
    </div>
    <div class="research-plan-scroll research-stack">
      <Show when={props.session.plan}>{(plan) => <>
        <Text as="h3" role="section">{plan().question}</Text>
        <Surface class="research-stack" bordered padding="compact">
          <PlanFacts plan={plan()} digest={props.session.digest} summary={summary()} policyCapNanoUsd={props.state.capNanoUsd} />
        </Surface>
        <Surface class="research-stack" bordered padding="compact">
          <Text as="h3" role="section">Decision criteria</Text>
          <Text>{plan().criteria}</Text>
          <div class="research-actor"><AgentAvatar agent="test" size="inline" /><Text role="meta">Test seals evaluation criteria and scores the trials.</Text></div>
          <div class="research-actor"><AgentAvatar agent="review" size="inline" /><Text role="meta">Review independently assesses the plan and result.</Text></div>
        </Surface>
      </>}</Show>
      <PlanEditor plan={props.session.plan} revision={props.session.revision} subject={props.session.subject}
        evalSets={props.state.evalSets}
        busy={props.pending === "plan"}
        disabled={props.session.status === "reviewing" || Boolean(props.pending && props.pending !== "plan")}
        onEditingChange={setEditing} onOpenEvalSets={props.onOpenEvalSets}
        onSave={async (plan, revision) => Boolean(await props.send({ kind: "plan", sessionId: props.session.id, revision, plan }))} />
      <Show when={summary().experiment} fallback={
        <Show when={props.session.plan && step()}>
          <Show when={summary().overLimit || step() === "submit_plan"} fallback={
            <Text as="p" role="meta" tone="secondary">This revision was already reviewed. Save a new revision before submitting again.</Text>
          }>
          <ActionButton variant="primary" wide busy={props.pending === "submit"} busyLabel="Submitting plan…"
            disabled={editing() || !summary().evalSet || summary().overLimit || Boolean(props.pending && props.pending !== "submit")}
            onClick={() => void props.send({ kind: "submit", sessionId: props.session.id, revision: props.session.revision })}>
            Submit for independent review
          </ActionButton>
          <Show when={!summary().evalSet}>
            <Text as="p" role="meta" tone="secondary">Choose an available evaluation set before submitting.</Text>
          </Show>
          </Show>
        </Show>
      }>{(experiment) =>
        <ActionLink variant="primary" wide href={props.experimentPath(experiment().id)}
          onClick={(event) => props.follow(event, props.experimentPath(experiment().id))}>View registered plan</ActionLink>
      }</Show>
      <RevisionHistory session={props.session} state={props.state} experimentPath={props.experimentPath} follow={props.follow} />
    </div>
  </>;
}
