import { Show, type JSX } from "solid-js";

export function EmptyState(props: {
  title: string;
  description?: string;
  action?: JSX.Element;
  compact?: boolean;
}) {
  return <div class="empty-state" data-compact={props.compact || undefined}>
    <Show when={!props.compact}>
      <span class="empty-mark" aria-hidden="true"><i /><i /><i /></span>
    </Show>
    <strong>{props.title}</strong>
    <Show when={props.description}><p>{props.description}</p></Show>
    {props.action}
  </div>;
}
