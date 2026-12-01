import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const states = new Map([
  ["queued", "queued"],
  ["delegated", "running"],
  ["reviewed", "running"],
  ["waiting", "waiting"],
  ["completed", "succeeded"],
  ["failed", "failed"],
  ["error", "failed"],
  ["cancelled", "cancelled"],
]);
const terminal = new Set(["succeeded", "failed", "cancelled"]);
const requestIdPattern = /^central-[0-9a-f]{32}$/;
const instancePattern = /^[0-9a-f]{32}$/;
const taskIdPattern = /^implementation-[A-Za-z0-9._-]{1,113}$/;
const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const digestPattern = /^[0-9a-f]{64}$/;
const pageSize = 100;

function origin(value, label, loopbackOnly, allowHttp) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid ${label} origin.`);
  }
  const loopback = /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]+)?\/?$/.test(value);
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
      (loopbackOnly ? !loopback : url.protocol !== "https:" && !(allowHttp && loopback))) {
    throw new Error(`Invalid ${label} origin.`);
  }
  return url.origin;
}

export async function projectExecutorConfig(env) {
  const project = env.PIKA_PROJECT_EXECUTOR_PROJECT;
  const executorId = env.PIKA_PROJECT_EXECUTOR_ID;
  if (typeof project !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(project) || project === "." || project === ".." ||
      typeof executorId !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(executorId) ||
      executorId === "." || executorId === "..") {
    throw new Error("Invalid project or project executor identifier.");
  }
  const central = origin(env.PIKA_CENTRAL_URL, "Central", false,
    env.PIKA_PROJECT_EXECUTOR_ALLOW_LOOPBACK_HTTP === "1");
  const local = origin(env.PIKA_PROJECT_EXECUTOR_LOCAL_URL, "local service", true, false);
  if (central === local) throw new Error("Central and the local service need distinct origins.");
  let token;
  try {
    token = (await readFile(env.PIKA_PROJECT_EXECUTOR_TOKEN_FILE, "utf8")).trim();
  } catch {
    throw new Error("Could not read the project executor credential.");
  }
  if (!/^[0-9a-f]{64}$/i.test(token)) throw new Error("Invalid project executor credential.");
  return { project, executorId, central, local, token };
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value, maxBytes) {
  return typeof value === "string" && Buffer.byteLength(value) <= maxBytes;
}

function natural(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function taskRequest(value, project) {
  if (!object(value) || value.project !== project || typeof value.requestId !== "string" ||
      !requestIdPattern.test(value.requestId) || !Array.isArray(value.constraints) ||
      !Array.isArray(value.criteria)) {
    throw new Error("Invalid project task request.");
  }
  const { requestId, outcome, constraints, criteria } = value;
  const instructions = [outcome, ...constraints, ...criteria];
  if (instructions.some(entry => typeof entry !== "string" || !entry.trim()) ||
      instructions.reduce((bytes, entry) => bytes + Buffer.byteLength(entry), 0) > 16_384) {
    throw new Error("Invalid project task instructions.");
  }
  return { requestId, project, outcome, constraints, criteria };
}

function taskAction(value) {
  if (value == null) return undefined;
  if (!object(value) || typeof value.id !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(value.id)) {
    throw new Error("Invalid project task action.");
  }
  const { id, kind, questionId, answer } = value;
  if (kind === "cancel") return { id, kind };
  if (kind === "answer" && typeof questionId === "string" &&
      /^[A-Za-z0-9-]{1,100}$/.test(questionId) && text(answer, 16_384) && answer.trim()) {
    return { id, kind, questionId, answer };
  }
  throw new Error("Invalid project task action.");
}

async function json(response, maxBytes, scope) {
  if (!response.body) throw new Error(`Invalid ${scope} JSON response.`);
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error("Body exceeds its limit.");
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes)));
  } catch {
    await reader.cancel().catch(() => {});
    throw new Error(`Invalid ${scope} JSON response.`);
  } finally {
    reader.releaseLock();
  }
}

function client(base, scope, signal, fetcher, trustedHeaders = {}) {
  return async (path, body, statuses = [200], maxBytes = 4 * 1024 * 1024) => {
    const headers = { accept: "application/json", ...trustedHeaders };
    if (body !== undefined) headers["content-type"] = "application/json";
    let response;
    try {
      response = await fetcher(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      });
    } catch {
      throw new Error(`${scope} request did not complete.`);
    }
    if (!statuses.includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`${scope} returned HTTP ${response.status}.`);
    }
    if (!response.ok || response.status === 204 || maxBytes === 0) {
      await response.body?.cancel().catch(() => {});
      return { status: response.status };
    }
    return { status: response.status, document: await json(response, maxBytes, scope) };
  };
}

function phaseAndState(value) {
  if (!object(value) || !states.has(value.phase) || states.get(value.phase) !== value.state) {
    throw new Error("Invalid local task state.");
  }
  return { phase: value.phase, state: value.state };
}

function localDetail(document, localId, request) {
  if (!object(document) || document.id !== localId || document.project !== request.project) {
    throw new Error("Local task identity does not match the Central request.");
  }
  const saved = taskRequest(document.taskRequest, request.project);
  if (Object.keys(document.taskRequest).length !== Object.keys(saved).length ||
      JSON.stringify(saved) !== JSON.stringify(request)) {
    throw new Error("Local task identity does not match the Central request.");
  }
  phaseAndState(document);
  return document;
}

function verificationCheck(value) {
  if (!object(value) || !text(value.id, 100) ||
      !["running", "interrupted", "passed", "failed", "timed_out"].includes(value.status) ||
      !natural(value.attempt) || value.attempt === 0 || !natural(value.startedAtMs) ||
      ![value.revision, value.resultTree].every(hash => typeof hash === "string" && shaPattern.test(hash)) ||
      typeof value.patchSha256 !== "string" || !digestPattern.test(value.patchSha256)) {
    throw new Error("Invalid local verification check.");
  }
  const { id, status, attempt, startedAtMs, revision, resultTree, patchSha256, durationMs } = value;
  return {
    id, status, attempt, startedAtMs, revision, resultTree, patchSha256,
    ...(natural(durationMs) ? { durationMs } : {}),
  };
}

function observation(detail) {
  const result = phaseAndState(detail);
  for (const key of ["commitSha", "revision", "resultTree", "patchSha256"]) {
    const value = detail[key];
    if (typeof value === "string" && (key === "patchSha256" ? digestPattern : shaPattern).test(value)) {
      result[key] = value;
    }
  }
  for (const key of ["startedAtMs", "finishedAtMs"]) {
    if (natural(detail[key])) result[key] = detail[key];
  }
  if (text(detail.resultDiff, 512 * 1024)) result.resultDiff = detail.resultDiff;
  if (text(detail.error, 16_384)) result.error = detail.error;
  if (detail.state === "waiting") {
    const question = detail.question;
    if (!object(question) || typeof question.id !== "string" || !/^[A-Za-z0-9-]{1,100}$/.test(question.id) ||
        !text(question.question, 4_096) || !text(question.reason, 4_096)) {
      throw new Error("Invalid local clarification question.");
    }
    result.question = { id: question.id, question: question.question, reason: question.reason };
  }
  if (Array.isArray(detail.implementationReviews)) {
    result.implementationReviews = detail.implementationReviews.map(review => {
      if (!object(review) || !["correctness", "tests"].includes(review.focus) ||
          typeof review.approved !== "boolean" || !text(review.reason, 16_384) ||
          typeof review.patchSha256 !== "string" || !digestPattern.test(review.patchSha256)) {
        throw new Error("Invalid local implementation review.");
      }
      const { focus, approved, reason, patchSha256 } = review;
      return { focus, approved, reason, patchSha256 };
    });
  }
  if (detail.implementationVerification != null) {
    const value = detail.implementationVerification;
    if (!object(value) || typeof value.policySha256 !== "string" || !digestPattern.test(value.policySha256) ||
        !Array.isArray(value.requiredChecks) || !value.requiredChecks.every(id => text(id, 100)) ||
        !Array.isArray(value.checks)) {
      throw new Error("Invalid local verification evidence.");
    }
    result.implementationVerification = {
      policySha256: value.policySha256,
      requiredChecks: value.requiredChecks,
      checks: value.checks.map(verificationCheck),
    };
  }
  return result;
}

function eventPage(document, after) {
  const latest = phaseAndState(document);
  if (!Array.isArray(document.events) || document.events.length > pageSize) {
    throw new Error("Invalid local task event page.");
  }
  const events = document.events.map(value => {
    const event = phaseAndState(value);
    if (!natural(value.cursor) || value.cursor <= after) {
      throw new Error("Invalid local task event cursor.");
    }
    after = event.cursor = value.cursor;
    event.commitSha = typeof value.commitSha === "string" && shaPattern.test(value.commitSha) ? value.commitSha : null;
    event.error = text(value.error, 16_384) ? value.error : null;
    if (value.kind === "verification_progress") {
      event.kind = value.kind;
      event.verification = verificationCheck(value.verification);
    }
    if (value.kind === "review_progress") {
      if (!natural(value.resultsCompleted) || !natural(value.resultsFailed)) {
        throw new Error("Invalid local review progress.");
      }
      event.kind = value.kind;
      event.resultsCompleted = value.resultsCompleted;
      event.resultsFailed = value.resultsFailed;
    }
    return event;
  });
  return { latest, events };
}

async function syncTask(raw, config, central, local, prefix) {
  if (!object(raw) || typeof raw.id !== "string" || !taskIdPattern.test(raw.id) || !natural(raw.after)) {
    throw new Error("Invalid Central project task assignment.");
  }
  const { id, after } = raw;
  const request = taskRequest(raw.localRequest, config.project);
  const action = taskAction(raw.action);
  const localId = `task-${request.requestId}`;
  const path = `/v1/tasks/${localId}`;
  const privatePath = `/internal/project-tasks/${localId}`;
  const publish = fields => central(`${prefix}/${id}/sync`, {
    executorId: config.executorId, localInstance: config.localInstance, after, ...fields,
  }, [200, 204], 0);

  let current = await local(privatePath, undefined, [200, 404]);
  if (current.status === 404) {
    if (after !== 0) throw new Error("Previously observed local task is missing.");
    if (action?.kind === "cancel") {
      current = await local(`${privatePath}/cancel-before-start`, request, [200, 202]);
    } else {
      const admission = await local("/v1/tasks", request, [200, 202, 400, 404], 0);
      if (admission.status === 400 || admission.status === 404) {
        await publish({
          events: [],
          observation: {
            state: "failed",
            phase: "failed",
            error: "The configured project service rejected this task before admission.",
          },
          rejected: true,
        });
        return;
      }
      current = await local(privatePath);
    }
  }
  const detail = localDetail(current.document, localId, request);

  let actionId;
  if (action) {
    if (action.kind === "cancel" && detail.state === "cancelled") {
      actionId = action.id;
    } else {
      const body = action.kind === "cancel" ? {} : { questionId: action.questionId, answer: action.answer };
      const response = await local(`${path}/${action.kind}`, body, [200, 202, 409], 0);
      if (response.status !== 409) {
        const confirmed = localDetail((await local(privatePath)).document, localId, request);
        const applied = action.kind === "cancel"
          ? confirmed.state === "cancelled"
          : Array.isArray(confirmed.answers) && confirmed.answers.some(entry =>
            entry?.id === action.questionId && entry.answer === action.answer);
        if (!applied) throw new Error("Local action response did not confirm the action.");
        actionId = action.id;
      }
    }
  }

  const response = await local(`${path}/events?after=${after}`);
  const { latest, events } = eventPage(response.document, after);
  if (events.length === pageSize) {
    const firstTerminal = events.findIndex(event => terminal.has(event.state));
    const delivered = firstTerminal === -1 ? events : events.slice(0, firstTerminal);
    const last = delivered.at(-1);
    if (!last) throw new Error("Local terminal events exceed one page.");
    await publish({ events: delivered, observation: phaseAndState(last) });
    return;
  }

  const fresh = localDetail((await local(privatePath)).document, localId, request);
  if (fresh.phase !== latest.phase || fresh.state !== latest.state) return;
  if (fresh.state === "cancelled" && fresh.cleanupPending === true) return;
  await publish({
    events,
    observation: observation(fresh),
    ...(actionId ? { actionId } : {}),
  });
}

export async function pollProjectExecutor(config, signal, { fetcher = fetch, report = console.error } = {}) {
  const central = client(config.central, "Central", signal, fetcher, { authorization: `Bearer ${config.token}` });
  const localClient = headers => client(config.local, "Local project service", signal, fetcher, headers);
  const { document: identity } = await localClient()("/internal/project-executor/identity", undefined, [200], 512);
  if (!object(identity) || identity.project !== config.project ||
      typeof identity.instanceId !== "string" || !instancePattern.test(identity.instanceId)) {
    throw new Error("Local project executor identity does not match the configured project.");
  }
  const localInstance = identity.instanceId;
  const local = localClient({ "x-pika-project-instance": localInstance });
  const prefix = `/v1/project-executor/${config.project}`;
  const { document } = await central(`${prefix}/poll`, { executorId: config.executorId, localInstance });
  if (!object(document) || !Array.isArray(document.tasks) || document.tasks.length > 100) {
    throw new Error("Invalid Central project task poll response.");
  }
  for (const task of document.tasks) {
    if (signal.aborted) break;
    try {
      await syncTask(task, { ...config, localInstance }, central, local, prefix);
    } catch (error) {
      if (!signal.aborted) report(error.message);
    }
  }
}

async function main() {
  const config = await projectExecutorConfig(process.env);
  const controller = new AbortController();
  const { signal } = controller;
  process.once("SIGINT", () => controller.abort());
  process.once("SIGTERM", () => controller.abort());
  while (!signal.aborted) {
    try {
      await pollProjectExecutor(config, signal);
    } catch (error) {
      if (!signal.aborted) console.error(error.message);
    }
    await delay(750, undefined, { signal }).catch(() => {});
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
