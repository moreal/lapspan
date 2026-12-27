import { Badge } from "./badge";
import { badgeToneForPhase } from "./badge-model";

export type StatusProps = {
  phase: string;
  label?: string;
  kind?: "implementation" | null;
  commitSha?: string | null;
  class?: string;
};

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function statusLabel(props: StatusProps): string {
  if (props.label) return capitalized(props.label);
  if (props.phase === "completed") {
    if (props.kind === "implementation") return props.commitSha ? "Applied" : "Completed";
    return "Review completed";
  }
  return capitalized(props.phase);
}

export function Status(props: StatusProps) {
  return <Badge class={props.class ? `ui-status ${props.class}` : "ui-status"}
    tone={badgeToneForPhase(props.phase)} data-phase={props.phase}>
    {statusLabel(props)}
  </Badge>;
}
