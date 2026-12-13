import { For } from "solid-js";

export function SegmentedFilter<Kind extends string | undefined>(props: {
  label: string;
  options: readonly { kind: Kind; label: string }[];
  value: NoInfer<Kind>;
  onChange: (value: Kind) => void;
}) {
  return <div class="ui-segmented-filter" role="group" aria-label={props.label}>
    <For each={props.options}>{option =>
      <button type="button" aria-pressed={props.value === option.kind}
        onClick={() => props.onChange(option.kind)}>{option.label}</button>
    }</For>
  </div>;
}
