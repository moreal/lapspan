type TaskIdentity = { project: string; issueId: string; outcome: string } & (
  { kind: "implementation" } | { kind: "review"; revision: string; patch: string }
);

const pendingRequests = new Map<string, string>();

export async function beginTaskRequest(task: TaskIdentity) {
  const fields = [task.project, task.issueId, task.outcome];
  if (task.kind === "review") fields.push(task.kind, task.revision, task.patch);
  const content = new TextEncoder().encode(JSON.stringify(fields));
  const digest = await crypto.subtle.digest("SHA-256", content);
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const key = `pika-pi.task.${hex}`;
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
