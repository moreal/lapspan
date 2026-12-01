import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { centralClient as client } from "../pi-runtime/central-client.mjs";
import { reviewSnapshot } from "./review-snapshot.mjs";

export const deviceReviewUsage = `  pika-pi device-review submit <project> <correctness|tests> <revision> <patch-path|-> <job-id>
  pika-pi device-review status <job-id>
  pika-pi device-review events <job-id> [after-cursor]
  pika-pi device-review cancel <job-id>`;

export const reviewUsage = `  pika-pi review submit <project> <revision> <patch-path|-> <instructions> <review-id> [issue-id] [--workflow=<name>]
  pika-pi review status <review-id>
  pika-pi review cancel <review-id>`;

export const workspaceUsage = `  pika-pi project list [after-id]
  pika-pi project register <project> <name>
  pika-pi issue list <project> [after-id]
  pika-pi issue status <project> <issue>
  pika-pi issue create <project> <issue> <json-path|->
  pika-pi issue edit <project> <issue> <json-path|->
  pika-pi issue comment <project> <issue> <comment-id> <text>
  pika-pi issue comments <project> <issue> [after-cursor]`;

const maxArtifact = 1024 * 1024;
const identifier = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/;
const centralIdentifier = /^(?!\.{1,2}$)[a-zA-Z0-9_.-]{1,128}$/;

export function reviewWorkflowOption(value) {
  if (value === undefined) return {};
  if (!centralIdentifier.test(value)) {
    throw new Error("Expected a review workflow name containing only letters, digits, '.', '_' or '-'.");
  }
  return { workflow: value };
}

async function readInput(path) {
  const chunks = [];
  let length = 0;
  for await (const chunk of path === "-" ? process.stdin : createReadStream(path)) {
    length += chunk.length;
    if (length > maxArtifact) throw new Error("Input exceeds 1 MiB");
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

async function readPatch(path) {
  const patch = await readInput(path);
  if (!patch.trim()) throw new Error("Expected a nonempty Git patch");
  return patch;
}

export async function reviewInput(request, project, revision, path, env) {
  const patch = await readPatch(path);
  const snapshot = await reviewSnapshot(revision, env);
  if (!snapshot) return { revision, patch };
  if (!centralIdentifier.test(project)) throw new Error("Expected a project identifier");
  const sourceSnapshotSha256 = createHash("sha256").update(snapshot).digest("hex");
  const projectPath = `/v1/projects/${encodeURIComponent(project)}`;
  await request.putJsonBytes(`${projectPath}/review-snapshots/${sourceSnapshotSha256}`, snapshot);
  return { revision, patch, sourceSnapshotSha256 };
}

export async function deviceReview([command, ...args], env = process.env) {
  if (command === "submit" && args.length === 5) {
    const [project, profile, revision, path, id] = args;
    if (!identifier.test(project) || !identifier.test(id) || !["correctness", "tests"].includes(profile) ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) {
      throw new Error("Expected a project, review profile, full Git revision and job ID");
    }
    const patch = await readPatch(path);
    const bytes = Buffer.from(JSON.stringify({
      version: 1, role: "reviewer", command: "review", profile, revision, patch,
      prompt: "Review the declared patch and cite the matching file and line for each finding.",
    }));
    if (bytes.length > maxArtifact) throw new Error("Review request exceeds the Device artifact size limit");
    const input = { artifact: {
      content_base64: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex"),
    } };
    const request = await client(env);
    return request("/v1/jobs", "POST", { id, project, profile, input, max_attempts: 3 });
  }

  const [id] = args;
  if (!identifier.test(id ?? "")) throw new Error(deviceReviewUsage);
  const path = "/v1/jobs/" + encodeURIComponent(id);
  if (command === "status" && args.length === 1) return (await client(env))(path);
  if (command === "cancel" && args.length === 1) {
    await (await client(env))(path + "/cancel", "POST");
    return { id, state: "cancelled" };
  }
  if (command === "events" && args.length <= 2) {
    const after = args[1] ?? "0";
    if (!/^\d+$/.test(after) || !Number.isSafeInteger(Number(after))) {
      throw new Error("Expected a non-negative event cursor");
    }
    return (await client(env))(`${path}/events?after=${after}`);
  }
  throw new Error(deviceReviewUsage);
}

export async function reviewWorkflow([command, ...args], env = process.env) {
  if (command === "submit") {
    const workflowFlag = args.at(-1);
    const workflow = workflowFlag?.startsWith("--workflow=")
      ? reviewWorkflowOption(args.pop().slice("--workflow=".length))
      : {};
    const [project, revision, path, prompt, id, issueId] = args;
    if ((args.length !== 5 && args.length !== 6) || !identifier.test(id) ||
        (issueId !== undefined && !centralIdentifier.test(issueId))) throw new Error(reviewUsage);
    const { reviewSubmissionTrace } = await import("../pi-runtime/telemetry.ts");
    const trace = reviewSubmissionTrace(id, env);
    let outcome = "failed";
    try {
      const request = await client(env);
      const input = await reviewInput(request, project, revision, path, env);
      const submitted = await request("/v1/reviews", "POST",
        { id, project, ...input, prompt, issueId, ...workflow }, trace.traceparent);
      outcome = "succeeded";
      return submitted;
    } finally {
      await trace.finish(outcome);
    }
  }
  const [id] = args;
  if (args.length !== 1 || !identifier.test(id)) throw new Error(reviewUsage);
  const path = "/v1/reviews/" + encodeURIComponent(id);
  if (command === "status") return (await client(env))(path);
  if (command === "cancel") {
    await (await client(env))(path + "/cancel", "POST");
    return { id, accepted: true };
  }
  throw new Error(reviewUsage);
}

export async function workspace(group, [command, project, issue, ...args], env = process.env) {
  const projects = "/v1/projects";
  const cursor = (value) => {
    if (value === undefined) return "";
    if (!identifier.test(value)) throw new Error(workspaceUsage);
    return "?after=" + encodeURIComponent(value);
  };
  const request = async (...args) => (await client(env))(...args);
  if (group === "project" && command === "list" && issue === undefined) {
    return request(projects + cursor(project));
  }
  if (!identifier.test(project ?? "")) throw new Error(workspaceUsage);
  const projectPath = projects + "/" + encodeURIComponent(project);
  if (group === "project") {
    if (command === "register" && issue !== undefined && args.length === 0) {
      return request(projectPath, "PUT", { name: issue });
    }
    throw new Error(workspaceUsage);
  }
  const issues = projectPath + "/issues";
  if (command === "list" && args.length === 0) return request(issues + cursor(issue));
  if (!identifier.test(issue ?? "")) throw new Error(workspaceUsage);
  const path = issues + "/" + encodeURIComponent(issue);
  if (command === "status" && args.length === 0) return request(path);
  if ((command === "create" || command === "edit") && args.length === 1) {
    return request(path, command === "create" ? "PUT" : "PATCH", JSON.parse(await readInput(args[0])));
  }
  if (command === "comment" && args.length === 2) {
    return request(path + "/comments", "POST", { id: args[0], body: args[1] });
  }
  if (command === "comments" && args.length <= 1) {
    const after = args[0] ?? "0";
    if (!/^\d+$/.test(after) || !Number.isSafeInteger(Number(after))) throw new Error(workspaceUsage);
    return request(path + "/comments?after=" + after);
  }
  throw new Error(workspaceUsage);
}
