import { For, type JSX } from "solid-js";
import { Badge } from "./ui/badge";
import { badgeToneForPhase } from "./ui/badge-model";
import type { TableColumn, TableDensity } from "./ui/table-model";

export { numericColumn, textColumn } from "./ui/table-model";

export function DataTable(props: {
  label: string;
  columns: readonly TableColumn[];
  density?: TableDensity;
  scroll?: "bounded" | "page";
  children: JSX.Element;
}) {
  const scroll = () => props.scroll ?? "bounded";
  return (
    <div class="data-table-region" data-scroll={scroll()} role="region" aria-label={props.label}
      tabIndex={0}>
      <table class="data-table" data-density={props.density ?? "middle"}>
        <caption class="visually-hidden">{props.label}</caption>
        <thead><tr><For each={props.columns}>{(column) =>
          <th scope="col" classList={{ numeric: column.align === "end" }}>{column.label}</th>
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
  return <Badge class="status-label" tone={badgeToneForPhase(props.phase)} data-phase={props.phase}>{label()}</Badge>;
}
