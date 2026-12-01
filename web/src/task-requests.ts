import { sha256Hex, type InputArtifact } from "./input-artifacts";

type TaskIdentity = { project: string; issueId: string; outcome: string } & (
  { kind: "implementation"; inputArtifacts?: InputArtifact[] } |
  { kind: "review"; revision: string; patch: string; workflow?: string; criteria?: string[] }
) | { kind: "implementation-group"; outcome: string; targets: { project: string; issueId: string }[] };

const pendingRequests = new Map<string, string>();

export async function beginTaskRequest(task: TaskIdentity) {
  const fields: (string | string[] | string[][])[] = task.kind === "implementation-group"
    ? [task.kind, task.outcome, task.targets.map(({ project, issueId }) => [project, issueId])]
    : [task.project, task.issueId, task.outcome];
  if (task.kind === "review") {
    fields.push(task.kind, task.revision, task.patch);
    if (task.workflow !== undefined) fields.push(task.workflow);
    if (task.criteria?.length) fields.push(task.criteria);
  } else if (task.kind === "implementation" && task.inputArtifacts?.length) {
    fields.push(task.kind, task.inputArtifacts.map(({ kind, name, sha256 }) => [kind, name, sha256]));
  }
  const content = new TextEncoder().encode(JSON.stringify(fields));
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
