import { sha256Hex, type InputArtifact } from "./input-artifacts";
import type { TaskGroupTargetRequest } from "./central-api";

type TaskIdentity = { project: string; issueId: string; outcome: string } & (
  { kind: "implementation"; inputArtifacts?: InputArtifact[] } |
  { kind: "review"; revision: string; patch: string; workflow?: string; sourceSnapshotSha256?: string; criteria?: string[] }
) | { kind: "implementation-group"; outcome: string; targets: TaskGroupTargetRequest[]; planningProject?: string };

const pendingRequests = new Map<string, string>();

function requestFields(task: TaskIdentity) {
  if (task.kind === "implementation-group") {
    const targets = task.targets.map(({ project, issueId, outcome, constraints, criteria, dependsOn }) =>
      outcome || constraints?.length || criteria?.length || dependsOn?.length
        ? [project, issueId, outcome ?? "", constraints ?? [], criteria ?? [], dependsOn ?? []]
        : [project, issueId]);
    return task.planningProject
      ? [task.kind, task.outcome, targets, task.planningProject]
      : [task.kind, task.outcome, targets];
  }
  const fields: (string | string[] | string[][])[] = [task.project, task.issueId, task.outcome];
  if (task.kind === "review") {
    fields.push(task.kind, task.revision, task.patch);
    if (task.workflow !== undefined) fields.push(task.workflow);
    if (task.criteria?.length) fields.push(task.criteria);
    if (task.sourceSnapshotSha256 !== undefined) fields.push([["sourceSnapshotSha256", task.sourceSnapshotSha256]]);
  } else if (task.kind === "implementation" && task.inputArtifacts?.length) {
    fields.push(task.kind, task.inputArtifacts.map(({ kind, name, sha256 }) => [kind, name, sha256]));
  }
  return fields;
}

export async function beginTaskRequest(task: TaskIdentity) {
  const content = new TextEncoder().encode(JSON.stringify(requestFields(task)));
  const key = `pika-pi.task.${await sha256Hex(content)}`;
  let requestId = pendingRequests.get(key) ?? crypto.randomUUID();
  try {
    requestId = sessionStorage.getItem(key) ?? requestId;
    sessionStorage.setItem(key, requestId);
  } catch {}
  pendingRequests.set(key, requestId);
  return {
    requestId,
    acknowledge() {
      pendingRequests.delete(key);
      try { sessionStorage.removeItem(key); } catch {}
    },
  };
}
