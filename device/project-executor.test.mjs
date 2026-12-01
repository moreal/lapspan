import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pollProjectExecutor, projectExecutorConfig } from "./project-executor.mjs";

const config = {
  project: "pika",
  executorId: "fixture-executor",
  central: "https://central.example",
  local: "http://127.0.0.1:3000",
  token: "c".repeat(64),
};
const localRequest = {
  requestId: `central-${"a".repeat(32)}`,
  project: config.project,
  outcome: "Fix an issue.",
  constraints: ["Keep the existing layout."],
  criteria: ["The issue is resolved."],
};
const id = "implementation-123";
const prefix = `/v1/project-executor/${config.project}`;
const localId = `task-${localRequest.requestId}`;
const taskPath = `/v1/tasks/${localId}`;
const privatePath = `/internal/project-tasks/${localId}`;
const instanceId = "f".repeat(32);
const revision = "a".repeat(40);
const resultTree = "b".repeat(40);
const patchSha256 = "c".repeat(64);
const commitSha = "d".repeat(40);
const event = (cursor, phase, state) => ({ cursor, phase, state, commitSha: null, error: null });
const detail = (phase, state, data = {}) => ({
  id: localId,
  project: config.project,
  kind: "implementation",
  taskRequest: localRequest,
  phase,
  state,
  internal: "never sent upstream",
  implementationSessions: [{ token: "private" }],
  ...data,
});

function fixture(handle) {
  const calls = [];
  const errors = [];
  const fetcher = async (input, init) => {
    const url = new URL(input);
    const request = {
      path: url.pathname + url.search,
      method: init.method,
      body: init.body ? JSON.parse(init.body) : undefined,
      authorization: init.headers.authorization,
      instance: init.headers["x-pika-project-instance"],
    };
    calls.push(request);
    assert.equal(init.redirect, "error");
    assert.equal(url.origin, request.path.startsWith(prefix) ? config.central : config.local);
    assert.equal(request.authorization, request.path.startsWith(prefix) ? `Bearer ${config.token}` : undefined);
    if (request.path === "/internal/project-executor/identity") {
      assert.equal(request.instance, undefined);
      return Response.json({ project: config.project, instanceId });
    }
    if (request.path.startsWith(prefix)) {
      assert.equal(request.instance, undefined);
      assert.equal(request.body.localInstance, instanceId);
    } else {
      assert.equal(request.instance, instanceId);
    }
    const reply = await handle(request);
    if (typeof reply === "number") return new Response(null, { status: reply });
    return Response.json(reply);
  };
  return { calls, errors, run: () => pollProjectExecutor(config, new AbortController().signal, {
    fetcher, report: error => errors.push(error),
  }) };
}

test("applies only the exact local request and reconciles an admission whose response was lost", async () => {
  let admitted = false;
  let published;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) {
      assert.deepEqual(request.body, { executorId: config.executorId, localInstance: instanceId });
      return { tasks: [{ id, after: 0, localRequest: { ...localRequest, command: ["ignored"] } }] };
    }
    if (request.path === "/v1/tasks") {
      assert.deepEqual(request.body, localRequest);
      admitted = true;
      throw new Error("private local transport error");
    }
    if (request.path === privatePath) {
      return admitted ? detail("completed", "succeeded", {
        resultDiff: "diff --git a/test b/test\n",
        commitSha, revision, resultTree, patchSha256,
        startedAtMs: 10,
        finishedAtMs: 20,
        implementationReviews: [{
          focus: "tests", approved: true, reason: "A relevant regression test passed.", patchSha256,
          secret: "never sent upstream",
        }],
        implementationVerification: {
          policySha256: patchSha256,
          requiredChecks: ["check"],
          checks: [{
            id: "check", status: "passed", attempt: 1, startedAtMs: 10, durationMs: 3,
            revision, resultTree, patchSha256, output: "never sent upstream",
          }],
        },
      }) : 404;
    }
    if (request.path === `${taskPath}/events?after=0`) {
      return { phase: "completed", state: "succeeded", events: [
        event(1, "queued", "queued"),
        { ...event(10, "completed", "succeeded"), commitSha },
      ] };
    }
    assert.equal(request.path, `${prefix}/${id}/sync`);
    published = request.body;
    return 204;
  });
  await bridge.run();
  assert.deepEqual(bridge.errors, ["Local project service request did not complete."]);
  assert.equal(published, undefined);
  await bridge.run();
  assert.equal(bridge.calls.filter(request => request.path === "/v1/tasks").length, 1);
  assert.equal(bridge.errors.length, 1);
  assert.equal(published.observation.state, "succeeded");
  assert.equal(published.observation.commitSha, commitSha);
  assert.equal(published.observation.implementationReviews[0].approved, true);
  assert.equal(published.observation.implementationVerification.checks[0].status, "passed");
  assert.doesNotMatch(JSON.stringify(published), /never sent upstream|private|implementationSessions/);
  assert.deepEqual(published.events.map(event => event.cursor), [1, 10]);
});

test("drains a full event page before publishing terminal state", async () => {
  const synced = [];
  const ownEvents = Array.from({ length: 102 }, (_, index) =>
    index === 101 ? event(index + 10, "completed", "succeeded") : event(index + 10, "reviewed", "running"),
  );
  const bridge = fixture(request => {
    const after = synced.at(-1)?.events.at(-1).cursor ?? 0;
    if (request.path === `${prefix}/poll`) return { tasks: [{ id, after, localRequest }] };
    if (request.path === privatePath) return detail("completed", "succeeded", { commitSha });
    if (request.path === `${taskPath}/events?after=${after}`) {
      return {
        phase: "completed", state: "succeeded",
        events: ownEvents.filter(event => event.cursor > after).slice(0, 100),
      };
    }
    assert.equal(request.path, `${prefix}/${id}/sync`);
    assert.equal(request.body.after, after);
    synced.push(request.body);
    return 204;
  });
  await bridge.run();
  await bridge.run();
  assert.deepEqual(bridge.errors, []);
  assert.equal(synced[0].observation.state, "running");
  assert.equal(synced[0].observation.commitSha, undefined);
  assert.equal(synced[1].observation.state, "succeeded");
  assert.equal(synced[1].observation.commitSha, commitSha);
  assert.equal(synced.reduce((count, update) => count + update.events.length, 0), 102);
});

test("reserves an unadmitted cancellation as a durable local tombstone", async () => {
  let tombstoned = false;
  let synced;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) {
      return { tasks: [{ id, after: 0, localRequest, action: { id: "cancel-1", kind: "cancel" } }] };
    }
    if (request.path === privatePath) {
      return tombstoned ? detail("cancelled", "cancelled", { finishedAtMs: 20 }) : 404;
    }
    if (request.path === `/internal/project-tasks/${localId}/cancel-before-start`) {
      assert.deepEqual(request.body, localRequest);
      tombstoned = true;
      return detail("cancelled", "cancelled", { finishedAtMs: 20 });
    }
    if (request.path === `${taskPath}/events?after=0`) {
      assert.equal(tombstoned, true);
      return { phase: "cancelled", state: "cancelled", events: [event(2, "cancelled", "cancelled")] };
    }
    assert.equal(request.path, `${prefix}/${id}/sync`);
    synced = request.body;
    return 204;
  });
  await bridge.run();
  assert.deepEqual(bridge.errors, []);
  assert.equal(synced.actionId, "cancel-1");
  assert.equal(synced.observation.state, "cancelled");
  assert.equal(bridge.calls.some(request => request.path === "/v1/tasks"), false);
});

test("reports a cancellation only after the local worker finishes cleanup", async () => {
  let cleanupPending = true;
  let synced;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) {
      return { tasks: [{ id, after: 0, localRequest, action: { id: "cancel-1", kind: "cancel" } }] };
    }
    if (request.path === privatePath) {
      return detail("cancelled", "cancelled", { finishedAtMs: 20, cleanupPending });
    }
    if (request.path === `${taskPath}/events?after=0`) {
      return { phase: "cancelled", state: "cancelled", events: [event(2, "cancelled", "cancelled")] };
    }
    assert.equal(request.path, `${prefix}/${id}/sync`);
    synced = request.body;
    return 204;
  });
  await bridge.run();
  assert.equal(synced, undefined);
  cleanupPending = false;
  await bridge.run();
  assert.deepEqual(bridge.errors, []);
  assert.equal(synced.actionId, "cancel-1");
  assert.equal(synced.observation.state, "cancelled");
  assert.equal(synced.observation.cleanupPending, undefined);
});

test("acknowledges an answer only after the project service confirms it", async () => {
  let answered = false;
  let synced;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) {
      return { tasks: [{ id, after: 1, localRequest, action: {
        id: "answer-1", kind: "answer", questionId: "question-1", answer: "Use the current layout.",
      } }] };
    }
    if (request.path === privatePath) {
      return answered ? detail("queued", "queued", { answers: [{ id: "question-1", answer: "Use the current layout." }] }) : detail("waiting", "waiting", {
        question: { id: "question-1", question: "Which layout?", reason: "Both are available." },
      });
    }
    if (request.path === `${taskPath}/answer`) {
      assert.deepEqual(request.body, { questionId: "question-1", answer: "Use the current layout." });
      answered = true;
      return detail("queued", "queued", { answers: [{ id: "question-1", answer: "Use the current layout." }] });
    }
    if (request.path === `${taskPath}/events?after=1`) {
      return { phase: "queued", state: "queued", events: [event(2, "queued", "queued")] };
    }
    assert.equal(request.path, `${prefix}/${id}/sync`);
    synced = request.body;
    return 204;
  });
  await bridge.run();
  assert.deepEqual(bridge.errors, []);
  assert.equal(synced.actionId, "answer-1");
  assert.equal(synced.observation.state, "queued");
  assert.equal(synced.observation.answers, undefined);
});

test("rejects only an explicit local admission error and never reports its response data", async () => {
  let synced;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) return { tasks: [{ id, after: 0, localRequest }] };
    if (request.path === privatePath) return 404;
    if (request.path === "/v1/tasks") return 400;
    assert.equal(request.path, `${prefix}/${id}/sync`);
    synced = request.body;
    return 204;
  });
  await bridge.run();
  assert.deepEqual(bridge.errors, []);
  assert.equal(synced.rejected, true);
  assert.deepEqual(synced.events, []);
  assert.equal(synced.observation.state, "failed");
});

test("does not recreate a previously observed task on an empty local database", async () => {
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) return { tasks: [{ id, after: 1, localRequest }] };
    assert.equal(request.path, privatePath);
    return 404;
  });
  await bridge.run();
  assert.deepEqual(bridge.errors, ["Previously observed local task is missing."]);
  assert.equal(bridge.calls.length, 3);
});

test("does not treat a run with extra stored request authority as the Central task", async () => {
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) return { tasks: [{ id, after: 0, localRequest }] };
    assert.equal(request.path, privatePath);
    return detail("queued", "queued", { taskRequest: { ...localRequest, issueId: "local-issue" } });
  });
  await bridge.run();
  assert.deepEqual(bridge.errors, ["Local task identity does not match the Central request."]);
  assert.equal(bridge.calls.length, 3);
});

test("does not poll Central when the local project identity differs", async () => {
  let calls = 0;
  await assert.rejects(pollProjectExecutor(config, new AbortController().signal, {
    fetcher: async (input, init) => {
      calls++;
      assert.equal(input, config.local + "/internal/project-executor/identity");
      assert.equal(init.headers.authorization, undefined);
      return Response.json({ project: "different-project", instanceId });
    },
  }), /identity does not match/);
  assert.equal(calls, 1);
});

test("validates configured trust origins before loading the executor credential", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pika-project-executor-"));
  try {
    const tokenFile = join(directory, "token");
    await writeFile(tokenFile, `${config.token}\n`);
    const env = {
      PIKA_CENTRAL_URL: config.central,
      PIKA_PROJECT_EXECUTOR_PROJECT: config.project,
      PIKA_PROJECT_EXECUTOR_ID: config.executorId,
      PIKA_PROJECT_EXECUTOR_TOKEN_FILE: tokenFile,
      PIKA_PROJECT_EXECUTOR_LOCAL_URL: config.local,
    };
    assert.deepEqual(await projectExecutorConfig(env), config);
    await assert.rejects(projectExecutorConfig({ ...env, PIKA_CENTRAL_URL: "http://127.0.0.1:3001" }), /Central origin/);
    await assert.rejects(projectExecutorConfig({ ...env, PIKA_PROJECT_EXECUTOR_LOCAL_URL: "http://localhost:3000" }), /local service origin/);
    await assert.rejects(projectExecutorConfig({ ...env, PIKA_PROJECT_EXECUTOR_LOCAL_URL: "http://127.1:3000" }), /local service origin/);
    await assert.rejects(projectExecutorConfig({ ...env, PIKA_PROJECT_EXECUTOR_LOCAL_URL: "http://127.0.0.1:3000/path" }), /local service origin/);
    const loopback = await projectExecutorConfig({
      ...env, PIKA_CENTRAL_URL: "http://127.0.0.1:3001", PIKA_PROJECT_EXECUTOR_ALLOW_LOOPBACK_HTTP: "1",
    });
    assert.equal(loopback.central, "http://127.0.0.1:3001");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
