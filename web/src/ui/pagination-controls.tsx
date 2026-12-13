import { Show } from "solid-js";
import { ActionButton } from "./action";
import type { ActionVariant } from "./action-model";

export type PaginationControlsProps<Cursor extends string | object> = {
  after?: Cursor | null;
  nextCursor?: Cursor | null;
  onPageChange: (after: Cursor | undefined) => void;
  nextLabel: string;
  nextVariant?: Extract<ActionVariant, "secondary" | "tertiary">;
  nextFirst?: boolean;
  disabled?: boolean;
  busy?: boolean;
};

export function PaginationControls<Cursor extends string | object>(props: PaginationControlsProps<Cursor>) {
  const first = () => <Show when={props.after}>
    <ActionButton variant="tertiary" disabled={props.disabled} busy={props.busy}
      onClick={() => props.onPageChange(undefined)}>First page</ActionButton>
  </Show>;
  const next = () => <Show when={props.nextCursor}>{(cursor) =>
    <ActionButton variant={props.nextVariant ?? "tertiary"} disabled={props.disabled} busy={props.busy}
      onClick={() => props.onPageChange(cursor())}>{props.nextLabel}</ActionButton>
  }</Show>;
  return <Show when={props.nextFirst} fallback={<>{first()}{next()}</>}>
    {next()}{first()}
  </Show>;
}
