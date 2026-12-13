import { Show } from "solid-js";
import { Badge, DataTable, Text, textColumn } from "../ui";
import { networkLabel, pinEvidence } from "./experiment-model";
import type { Arm, Observation, RepositoryCheck } from "./types";

const columns = [textColumn("Evidence"), textColumn("Planned"), textColumn("Observed")];

function DigestRow(props: { label: string; planned?: string; observed?: string }) {
  const changed = () => props.observed !== undefined && props.planned !== props.observed;
  return <tr data-drift={changed() || undefined}>
    <th scope="row">{props.label}</th>
    <td><Show when={props.planned} fallback="None">{value => <code>{value()}</code>}</Show></td>
    <td>
      <Show when={props.observed} fallback="Unavailable">{value => <code>{value()}</code>}</Show>
      <Show when={changed()}> <Badge tone="danger">Changed</Badge></Show>
    </td>
  </tr>;
}

function CheckEvidence(props: { label: string; check?: RepositoryCheck }) {
  return <div class="experiment-check">
    <div class="experiment-section-header">
      <Text role="label" as="h4">{props.label}</Text>
      <Show when={props.check} fallback={<Badge tone="waiting">Unavailable</Badge>}>
        {check => <Badge tone={check().exitCode === 0 ? "success" : "danger"}>Exit {check().exitCode}</Badge>}
      </Show>
    </div>
    <Show when={props.check?.output}>{output => <details class="experiment-disclosure">
      <summary>{props.label} output</summary>
      <pre class="experiment-evidence" tabIndex={0}>{output()}</pre>
    </details>}</Show>
  </div>;
}

export function PinnedTrialEvidence(props: { arm: Arm; observation: Observation }) {
  const repository = () => props.arm.repositoryDigest || props.observation.repository;
  const document = () => props.arm.network === "allowlisted" || props.arm.documentDigest || props.observation.documentDigest;
  const network = () => props.observation.sandbox?.network;
  const observedRepo = () => props.observation.repository;
  const evidence = () => pinEvidence(props.arm, props.observation);

  return <Show when={repository() || document()}>
    <details class="experiment-disclosure" open={evidence().missing || evidence().drifted}>
      <summary>Repository and network evidence</summary>
      <DataTable label={`Execution readback for ${props.arm.id}`} columns={columns} scroll="page" density="high">
        <Show when={repository()}>
          <DigestRow label="Repository SHA-256" planned={props.arm.repositoryDigest} observed={observedRepo()?.digest} />
          <DigestRow label="Git revision" planned={props.arm.repositoryDigest ? props.arm.revision : undefined} observed={observedRepo()?.revision} />
        </Show>
        <Show when={document()}>
          <tr data-drift={evidence().networkChanged || undefined}>
            <th scope="row">Network policy</th><td>{networkLabel(props.arm.network)}</td>
            <td>
              <Show when={network()} fallback="Unavailable">{value => networkLabel(value())}</Show>
              <Show when={evidence().networkChanged}> <Badge tone="danger">Changed</Badge></Show>
            </td>
          </tr>
          <DigestRow label="Document SHA-256" planned={props.arm.documentDigest} observed={props.observation.documentDigest} />
        </Show>
      </DataTable>
      <Show when={repository()}>
        <div class="experiment-checks">
          <CheckEvidence label="Build" check={observedRepo()?.build} />
          <CheckEvidence label="Test" check={observedRepo()?.test} />
        </div>
      </Show>
    </details>
  </Show>;
}
