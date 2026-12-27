import { createEffect, For, Show } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import type { AttentionItem, CentralClient } from "./central-api";
import { StatusLabel } from "./data-table";
import { InboxTaskQuestion } from "./inbox-task-question";
import { attentionAction, attentionDetailLink, attentionReason, stepLabel, stepPhase } from "./next-step";
import { ActionLink } from "./ui";

const kinds: Record<AttentionItem["kind"], string> = {
  implementation: "Implementation", review: "Review", research_session: "Research", experiment: "Experiment",
};

export function AttentionList(props: {
  client: CentralClient;
  items: AttentionItem[];
  onAnswered: (item: AttentionItem, hadFocus: boolean) => void;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const [snapshot, setSnapshot] = createStore({ items: props.items });
  createEffect(() => setSnapshot("items", reconcile(props.items)));
  return <ul class="work-inbox-list">
    <For each={snapshot.items}>{(item) => <li>
      <a class="work-inbox-entry" href={attentionDetailLink(item)} onClick={(event) => props.onFollow(event, attentionDetailLink(item))}>
        <span><strong class="task-preview">{item.title}</strong>
          <small>{item.projectName}{"issueTitle" in item ? ` / ${item.issueTitle}` : ""}</small></span>
        <span class="work-inbox-meta">
          <span>{kinds[item.kind]}</span>
          <StatusLabel phase={stepPhase(item.step, item.phase)} label={stepLabel(item.step, item.phase)} />
        </span>
      </a>
      <Show when={attentionAction(item)}>{(action) => <div class="attention-step">
        <span class="muted">{attentionReason(item)}</span>
        <ActionLink variant="secondary" href={action().href} onClick={(event) => props.onFollow(event, action().href)}>{action().label}</ActionLink>
      </div>}</Show>
      <Show when={item.step === "answer" && "issueId" in item && item}>{(task) =>
        <InboxTaskQuestion client={props.client} task={task()} onAnswered={(hadFocus) => props.onAnswered(item, hadFocus)} />
      }</Show>
    </li>}</For>
  </ul>;
}
