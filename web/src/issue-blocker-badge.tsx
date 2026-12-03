import { Show } from "solid-js";

export function IssueBlockerBadge(props: { count: number }) {
  return <Show when={props.count > 0}>
    <span class="issue-blocker-badge">{props.count} {props.count === 1 ? "blocker" : "blockers"}</span>
  </Show>;
}
