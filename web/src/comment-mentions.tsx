import { createMemo, createSignal, For, Show } from "solid-js";
import type { CentralClient } from "./central-api";
import type { CommentMention } from "./task-drafts";
import { createSearch } from "./workspace-search-data";
import { ActionButton } from "./ui";

const mentionLimit = 10;

export function CommentMentions(props: {
  client: CentralClient;
  selected: CommentMention[];
  disabled: boolean;
  onChange: (members: CommentMention[]) => void;
}) {
  const [open, setOpen] = createSignal(false);
  const [term, setTerm] = createSignal("");
  let trigger: HTMLButtonElement | undefined;
  let input: HTMLInputElement | undefined;
  const search = createSearch(props.client.workspaceMembers, () => open() && !props.disabled ? term().trim() : undefined);
  const teammates = createMemo(() => search.found()?.filter((member) => !member.isMe));
  const selected = (id: string) => props.selected.some((member) => member.id === id);
  const remove = (id: string) => props.onChange(props.selected.filter((member) => member.id !== id));
  const toggle = ({ id, name }: CommentMention) => {
    if (selected(id)) remove(id);
    else if (props.selected.length < mentionLimit) props.onChange([...props.selected, { id, name }]);
  };

  return <div class="comment-mentions">
    <div class="issue-list-actions">
      <ActionButton ref={trigger} type="button" aria-expanded={open()} disabled={props.disabled} onClick={() => {
        setOpen(!open());
        if (open()) input?.focus();
      }}>Mention teammates</ActionButton>
      <For each={props.selected}>{(member) =>
        <ActionButton variant="tertiary" aria-label={`Remove mention of ${member.name}`} disabled={props.disabled} onClick={() => remove(member.id)}>
          <bdi>@{member.name}</bdi> ×
        </ActionButton>
      }</For>
    </div>
    <Show when={open() && !props.disabled}>
      <label class="ui-field">Find teammates
        <input ref={input} class="ui-input" type="search" maxlength={200} value={term()}
          onInput={(event) => setTerm(event.currentTarget.value)} onKeyDown={(event) => {
            if (event.isComposing) return;
            if (event.key === "Enter") event.preventDefault();
            if (event.key === "Escape") {
              setOpen(false);
              trigger?.focus();
            }
          }} />
      </label>
      <Show when={props.selected.length >= mentionLimit}><p role="status">You can mention up to 10 teammates.</p></Show>
      <Show when={search.state().kind === "loading"}><p class="muted" role="status">Loading teammates…</p></Show>
      <Show when={search.error()}>{(message) => <p class="error" role="alert">{message()}
        <ActionButton variant="tertiary" type="button" onClick={search.retry}>Retry</ActionButton>
      </p>}</Show>
      <Show when={teammates()}>{(members) =>
        <Show when={members().length} fallback={<p class="muted" role="status">No matching teammates.</p>}>
          <ul class="workspace-search-results" aria-label="Teammates to mention">
            <For each={members()}>{(member) => <li>
              <ActionButton variant="secondary" aria-pressed={selected(member.id)}
                disabled={!selected(member.id) && props.selected.length >= mentionLimit} onClick={() => toggle(member)}>
                <bdi>{member.name}</bdi>
                <Show when={member.handle}>{(handle) => <small><bdi>{handle()}</bdi></small>}</Show>
              </ActionButton>
            </li>}</For>
          </ul>
        </Show>
      }</Show>
    </Show>
  </div>;
}
