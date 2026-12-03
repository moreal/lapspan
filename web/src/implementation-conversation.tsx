import { createMemo, For, Show } from "solid-js";
import type { ImplementationDetail } from "./central-api";
import { Markdown } from "./markdown";
import { TaskAnswerForm } from "./task-answer-form";

export function ImplementationConversation(props: {
  task: ImplementationDetail;
  canAnswer: boolean;
  busy: boolean;
  onAnswer: (questionId: string, answer: string) => void;
}) {
  const turns = createMemo(() => {
    const history = props.task.clarifications ?? [];
    const pending = props.task.question;
    if (pending && !history.some((entry) => entry.id === pending.id)) return [...history, { ...pending, answer: null }];
    return history;
  });
  const activeQuestion = () => props.canAnswer ? props.task.question?.id : undefined;

  return <section class="implementation-conversation" aria-labelledby="implementation-conversation-title">
    <h3 id="implementation-conversation-title" tabIndex={-1}
      ref={(heading) => queueMicrotask(() => heading.focus())}>Conversation</h3>
    <ol class="implementation-messages">
      <li class="implementation-user-message"><strong>Task request</strong><Markdown source={props.task.outcome} /></li>
      <For each={turns()}>{(turn) => <>
        <Show when={turn.question !== null ? turn.question : undefined}>{(question) =>
          <li><strong>Project operator</strong><Markdown source={question()} /><p class="muted">{turn.reason}</p></li>}
        </Show>
        <Show when={turn.answer !== null ? turn.answer : undefined}>{(answer) =>
          <li class="implementation-user-message"><strong>{turn.question === null ? "Earlier answer" : "Answer"}</strong><Markdown source={answer()} /></li>}
        </Show>
      </>}</For>
    </ol>
    <Show when={activeQuestion()} keyed>{(id) =>
      <Show when={props.task.answerPending !== true && !turns().some((turn) => turn.id === id && turn.answer !== null)}
        fallback={<p role="status" class="muted">Answer saved. Waiting for the executor to resume.</p>}>
        <TaskAnswerForm label="Answer implementation question" busy={props.busy} onAnswer={(answer) => props.onAnswer(id, answer)} />
      </Show>
    }</Show>
  </section>;
}
