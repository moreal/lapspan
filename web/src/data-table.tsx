import { For, type JSX } from "solid-js";

export function DataTable(props: {
  label: string;
  columns: string[];
  numeric?: string[];
  children: JSX.Element;
}) {
  return (
    <div class="inventory-scroll" role="region" aria-label={props.label} tabIndex={0}>
      <table class="data-table">
        <caption class="visually-hidden">{props.label}</caption>
        <thead><tr><For each={props.columns}>{(column) =>
          <th scope="col" classList={{ numeric: props.numeric?.includes(column) }}>{column}</th>
        }</For></tr></thead>
        <tbody>{props.children}</tbody>
      </table>
    </div>
  );
}

export function StatusLabel(props: { phase: string; label?: string; kind?: "implementation" | null; commitSha?: string | null }) {
  const label = () => {
    if (props.label) return props.label;
    if (props.phase === "completed") {
      if (props.kind === "implementation") return props.commitSha ? "Applied" : "Completed";
      return "Review completed";
    }
    return props.phase;
  };
  return <span class="status-label" data-phase={props.phase}>{label()}</span>;
}
