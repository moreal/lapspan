import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const databaseUrl = process.env.PIKA_TEST_IMPLEMENTATION_DATABASE_URL;
assert.ok(databaseUrl, "PIKA_TEST_IMPLEMENTATION_DATABASE_URL must name an isolated loopback database");
const database = new URL(databaseUrl);
assert.ok(["postgres:", "postgresql:"].includes(database.protocol));
assert.ok(["127.0.0.1", "[::1]"].includes(database.hostname), "Use a loopback PostgreSQL database");
assert.ok([...database.searchParams.keys()].every((key) => key === "sslmode"));

const repository = new URL("../", import.meta.url);
const centralBinary = process.env.PIKA_TEST_CENTRAL_BINARY ?? fileURLToPath(new URL("central/target/debug/pika-pi-central", repository));
const localBinary = process.env.PIKA_TEST_SERVICE_BINARY ?? fileURLToPath(new URL("service/target/debug/pika-pi-service", repository));
const executorScript = fileURLToPath(new URL("device/project-executor.mjs", repository));
const project = "implementation.test_" + randomBytes(6).toString("hex");
const requestKey = project.replace(/[._]/g, "-");
const otherProject = project + "-other";
const issue = "configuration";
const executorId = "workbench";
const admin = randomBytes(32).toString("hex");
const operator = randomBytes(32).toString("hex");
const executorToken = randomBytes(32).toString("hex");
const otherToken = randomBytes(32).toString("hex");
const otherInstance = randomBytes(16).toString("hex");
const temporary = await mkdtemp(join(tmpdir(), "pika-central-implementation-"));
const target = join(temporary, "target");
const state = join(temporary, "state");
const assets = join(temporary, "assets");
const runner = join(temporary, "runner.sh");
const startedWorker = join(temporary, "running-worker.pid");
const profiles = join(temporary, "profiles.json");
const filenameConstraint = "Keep the original filename";
const issueDescription = "Keep the checked-out stylesheet valid";
const issueCriterion = "Use exactly one CSS rule";
const taskCriterion = "Apply the selected color";
const privateTranscript = "fixture-private-transcript";
const verifyStyle = process.platform === "darwin";
const processEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PIKA_") && key !== "CREDENTIALS_DIRECTORY"));

let central;
let local;
let bridge;

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "exit");
  child.kill("SIGTERM");
  if (await Promise.race([closed, delay(6_000, false, { ref: false })]) === false) {
    child.kill("SIGKILL");
    await closed;
  }
}

async function waitFor(label, operation, child) {
  const limit = Date.now() + 20_000;
  while (Date.now() < limit) {
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      throw new Error(`${label}: child exited with ${child.exitCode ?? child.signalCode}`);
    }
    const result = await operation();
    if (result) return result;
    await delay(75);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function git(...args) {
  return execFileSync("git", args, { cwd: target, encoding: "utf8" }).trimEnd();
}

function client(origin, defaultToken) {
  return async (path, { method = "GET", body, expect = 200, token = defaultToken, headers = {} } = {}) => {
    const response = await fetch(origin + path, {
      method,
      headers: {
        ...(token && { Authorization: `Bearer ${token}` }),
        ...(body !== undefined && { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(response.status, expect, `${method} ${path}`);
    const content = await response.text();
    return content ? JSON.parse(content) : undefined;
  };
}

function post(body, expect, token) {
  return { method: "POST", body, expect, token };
}

async function credential(name, value) {
  const path = join(temporary, name);
  await writeFile(path, value, { mode: 0o600 });
  return path;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
}

function distinctCursors(events, after = 0) {
  for (const { cursor } of events) {
    assert.ok(Number.isSafeInteger(cursor) && cursor > after);
    after = cursor;
  }
}

try {
  await Promise.all([mkdir(target), mkdir(assets)]);
  await Promise.all([
    writeFile(join(assets, "central.html"), "<title>Central implementation fixture</title>"),
    writeFile(join(assets, "index.html"), "<title>Local implementation fixture</title>"),
    writeFile(profiles, "{}"),
    writeFile(join(target, "theme.css"), "body { color: gray; }\n"),
    writeFile(runner, `#!/bin/sh
set -eu
while [ "$#" -gt 0 ]; do
  case "$1" in
    --sandbox) mode="$2"; shift;;
    --output-last-message) output="$2"; shift;;
  esac
  shift
done
prompt=$(cat)
if printf '%s' "$prompt" | grep -q 'Stop a running implementation'; then
  printf '%s\\n' "$$" > "$PIKA_TEST_CANCEL_PID"
  sleep 45
  exit 1
fi
printf '%s' "$prompt" | grep -q '${filenameConstraint}'
printf '%s' "$prompt" | grep -q '${issueDescription}'
printf '%s' "$prompt" | grep -q '${issueCriterion}'
printf '%s' "$prompt" | grep -q '${taskCriterion}'
printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"${privateTranscript}"}}'
if [ "$mode" = read-only ]; then
  git diff --cached -- theme.css | grep -q 'color: indigo'
  printf '%s\\n' '{"approved":true,"reason":"The staged stylesheet matches the answer."}' > "$output"
elif printf '%s' "$prompt" | grep -q 'Use indigo'; then
  printf 'body { color: indigo; }\\n' > theme.css
  printf '%s\\n' '{"status":"ready","summary":"Updated the stylesheet.","question":"","reason":""}' > "$output"
else
  printf '%s\\n' '{"status":"waiting","summary":"A color choice is needed.","question":"Indigo or teal?","reason":"The answer changes the stylesheet."}' > "$output"
fi
`, { mode: 0o700 }),
  ]);
  git("init", "-q");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.org");
  git("config", "commit.gpgsign", "false");
  git("add", "theme.css");
  git("commit", "-qm", "Create fixture baseline", "-m", "Assisted-by: Codex:gpt-6.2-sol");
  const baseline = git("rev-parse", "HEAD");

  const centralPort = await freePort();
  let localPort = await freePort();
  while (localPort === centralPort) localPort = await freePort();
  const centralOrigin = `http://127.0.0.1:${centralPort}`;
  const localOrigin = `http://127.0.0.1:${localPort}`;
  const centralRequest = client(centralOrigin, operator);
  const localRequest = client(localOrigin);
  const centralEnv = {
    ...processEnv, OTEL_SDK_DISABLED: "true", PIKA_LISTEN_ADDRESS: "127.0.0.1", PIKA_PORT: String(centralPort),
    PIKA_DATABASE_URL_FILE: await credential("database-url", databaseUrl),
    PIKA_ADMIN_TOKEN_FILE: await credential("admin-token", admin),
    PIKA_OPERATOR_TOKEN_FILE: await credential("operator-token", operator),
    PIKA_CENTRAL_WEB_ROOT: assets,
    PIKA_IMPLEMENTATION_EXECUTORS_FILE: await credential("executors.json", JSON.stringify({
      [project]: { executorId, token: executorToken },
      [otherProject]: { executorId, token: otherToken },
    })),
  };
  const bridgeEnv = {
    ...processEnv, PIKA_CENTRAL_URL: centralOrigin,
    PIKA_PROJECT_EXECUTOR_ALLOW_LOOPBACK_HTTP: "1",
    PIKA_PROJECT_EXECUTOR_PROJECT: project, PIKA_PROJECT_EXECUTOR_ID: executorId,
    PIKA_PROJECT_EXECUTOR_LOCAL_URL: localOrigin,
    PIKA_PROJECT_EXECUTOR_TOKEN_FILE: await credential("executor-token", executorToken),
  };
  const checks = verifyStyle ? [{ id: "stylesheet", argv: ["/bin/bash", "-c",
    'IFS= read -r line < theme.css && [[ $line == "body { color: indigo; }" ]]'], timeoutMs: 2_000 }] : [];
  const localEnv = {
    ...processEnv, PIKA_PROJECT_ID: project, PIKA_PROJECT_ROOT: target,
    PIKA_CODEX_EXECUTABLE: runner, PIKA_IMPLEMENTATION_MODEL: "gpt-6.2-sol",
    PIKA_IMPLEMENTATION_CHECKS: JSON.stringify(checks), PIKA_TEST_CANCEL_PID: startedWorker,
  };
  async function startCentral() {
    central = spawn(centralBinary, [], { env: centralEnv, stdio: ["ignore", "ignore", "inherit"] });
    await waitFor("Central startup", () => centralRequest("/v1/operator/session", { expect: 204 }).then(() => true).catch(() => false), central);
  }
  async function startLocal() {
    local = spawn(localBinary, ["serve", `127.0.0.1:${localPort}`, state, assets, profiles], {
      env: localEnv, stdio: ["ignore", "ignore", "inherit"],
    });
    await waitFor("local service startup", () => localRequest("/v1/tasks").then(() => true).catch(() => false), local);
  }
  function startBridge() {
    bridge = spawn(process.execPath, [executorScript], { env: bridgeEnv, stdio: ["ignore", "ignore", "inherit"] });
  }

  await startCentral();
  await startLocal();
  const localIdentity = await localRequest("/internal/project-executor/identity");
  assert.equal(localIdentity.project, project);
  assert.match(localIdentity.instanceId, /^[0-9a-f]{32}$/);
  for (const projectId of [project, otherProject]) {
    await centralRequest(`/v1/projects/${projectId}`, { method: "PUT", expect: 201, body: { name: projectId } });
    await centralRequest(`/v1/projects/${projectId}/issues/${issue}`, { method: "PUT", expect: 201, body: {
      title: "Set the color", description: issueDescription, criteria: issueCriterion,
    } });
  }

  const input = {
    project, issueId: issue, requestId: requestKey + "-work", outcome: "# Update the stylesheet\n\nChoose a foreground color.",
    constraints: [filenameConstraint], criteria: [taskCriterion],
  };
  const accepted = await centralRequest("/v1/tasks", post(input, 202));
  assert.equal(accepted.id, `implementation-${input.requestId}`);
  assert.equal(accepted.state, "queued");
  assert.equal(accepted.kind, "implementation");
  assert.deepEqual(accepted.taskRequest, input);
  assert.equal(accepted.issueRequirements.criteria, issueCriterion);
  assert.deepEqual(await centralRequest("/v1/tasks", post(input, 200)), accepted);
  await centralRequest("/v1/tasks", post({ ...input, outcome: "Different work" }, 409));
  assert.deepEqual((await localRequest("/v1/tasks")).tasks, []);
  const taskPath = `/v1/tasks/${accepted.id}`;
  const eventPath = `${taskPath}/events`;
  const initial = (await centralRequest(eventPath)).events;
  assert.deepEqual(initial.map(({ state }) => state), ["queued"]);
  assert.equal(git("rev-parse", "HEAD"), baseline);
  const otherPoll = `/v1/project-executor/${otherProject}/poll`;
  const otherPollRequest = { executorId, localInstance: otherInstance };
  await centralRequest(otherPoll, post(otherPollRequest, 401, executorToken));
  assert.deepEqual(await centralRequest(otherPoll, post(otherPollRequest, 200, otherToken)), { tasks: [] });
  await centralRequest(taskPath, { token: executorToken, expect: 401 });
  await centralRequest(`/v1/project-executor/${otherProject}/${accepted.id}/sync`, post({
    executorId, localInstance: otherInstance, after: 0, events: [], observation: { phase: "queued", state: "queued" },
  }, 404, otherToken));
  await stop(central);
  await startCentral();
  assert.deepEqual(await centralRequest(taskPath), accepted);
  assert.deepEqual((await centralRequest(eventPath)).events, initial);
  console.log("PASS Central persisted the queued task and rejected request conflicts and cross-project access");

  startBridge();
  const waiting = await waitFor("Central clarification", async () => {
    const task = await centralRequest(taskPath);
    if (task.state === "failed") throw new Error(task.error);
    return task.state === "waiting" && task;
  }, bridge);
  assert.equal(waiting.question.question, "Indigo or teal?");
  await centralRequest(`/v1/project-executor/${project}/poll`, post(otherPollRequest, 409, executorToken));
  assert.equal(git("rev-parse", "HEAD"), baseline);
  const beforeAnswer = (await centralRequest(`${eventPath}?after=${initial.at(-1).cursor}`)).events;
  assert.equal(beforeAnswer.at(-1).state, "waiting");
  distinctCursors(beforeAnswer, initial.at(-1).cursor);
  await stop(bridge);
  await centralRequest(`${taskPath}/answer`, post({ questionId: "stale", answer: "Use teal" }, 409));
  const answer = { questionId: waiting.question.id, answer: "Use indigo" };
  await centralRequest(`${taskPath}/answer`, post(answer, 202));
  await centralRequest(`${taskPath}/answer`, post(answer, 202));
  await centralRequest(`${taskPath}/answer`, post({ ...answer, answer: "Use teal" }, 409));
  await Promise.all([stop(central), stop(local)]);
  await Promise.all([startCentral(), startLocal()]);
  assert.deepEqual(await localRequest("/internal/project-executor/identity"), localIdentity);
  assert.deepEqual((await centralRequest(taskPath)).question, waiting.question);
  const waitingCursor = beforeAnswer.at(-1).cursor;
  const answerEvents = (await centralRequest(`${eventPath}?after=${waitingCursor}`)).events;
  assert.deepEqual(answerEvents.map(({ kind, questionId }) => [kind, questionId]), [["answer_accepted", answer.questionId]]);
  startBridge();
  const completed = await waitFor("Central implementation completion", async () => {
    const task = await centralRequest(taskPath);
    if (task.state === "failed") throw new Error(task.error);
    return task.state === "succeeded" && task;
  }, bridge);
  assert.equal(completed.revision, baseline);
  assert.equal(completed.commitSha, git("rev-parse", "HEAD"));
  assert.equal(completed.resultTree, git("rev-parse", "HEAD^{tree}"));
  assert.equal(completed.patchSha256, createHash("sha256").update(completed.resultDiff).digest("hex"));
  assert.equal(git("show", "HEAD:theme.css"), "body { color: indigo; }");
  assert.equal(completed.question, undefined);
  assert.deepEqual(completed.implementationReviews.map(({ focus, approved, patchSha256 }) => [focus, approved, patchSha256]), [
    ["correctness", true, completed.patchSha256], ["tests", true, completed.patchSha256],
  ]);
  if (verifyStyle) {
    assert.deepEqual(completed.implementationVerification.requiredChecks, ["stylesheet"]);
    const [check] = completed.implementationVerification.checks;
    assert.equal(check.status, "passed");
    assert.equal(check.resultTree, completed.resultTree);
  }
  const events = (await centralRequest(`${eventPath}?after=${waitingCursor}`)).events;
  distinctCursors(events, waitingCursor);
  assert.deepEqual(events.slice(0, answerEvents.length), answerEvents);
  assert.equal(events.at(-1).state, "succeeded");
  assert.equal(events.at(-1).commitSha, completed.commitSha);
  if (verifyStyle) {
    assert.deepEqual(events.filter(({ kind }) => kind === "verification_progress").map(({ verification }) => verification.status), ["running", "passed"]);
  }
  assert.deepEqual((await centralRequest(`${eventPath}?after=${events.at(-1).cursor}`)).events, []);
  const [localTask] = (await localRequest("/v1/tasks")).tasks;
  const result = await localRequest(`/v1/tasks/${localTask.id}`);
  assert.equal(result.commitSha, completed.commitSha);
  assert.equal(result.answers.length, 1);
  assert.ok(JSON.stringify(result).includes(privateTranscript));
  assert.ok(!JSON.stringify(completed).includes(privateTranscript));
  assert.ok(!JSON.stringify(events).includes(privateTranscript));
  const filter = new URLSearchParams({ project, issue });
  assert.deepEqual((await centralRequest(`/v1/tasks?${filter}`)).tasks.map(({ id, kind, state }) => [id, kind, state]), [
    [completed.id, "implementation", "succeeded"],
  ]);
  console.log("PASS bridge resumed the durable answer, replayed progress by cursor, and mirrored the reviewed commit and evidence");

  const cancellation = await centralRequest("/v1/tasks", post({ ...input, requestId: requestKey + "-cancel", outcome: "Stop a running implementation." }, 202));
  const cancellationPath = `/v1/tasks/${cancellation.id}`;
  const pid = await waitFor("local worker", () => readFile(startedWorker, "utf8").then(Number).catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }), bridge);
  await waitFor("Central running state", async () => (await centralRequest(cancellationPath)).state === "running", bridge);
  assert.ok(alive(pid));
  await stop(bridge);
  assert.equal((await centralRequest(`${cancellationPath}/cancel`, post({}, 202))).cancelRequested, true);
  assert.ok(alive(pid));
  startBridge();
  const cancelled = await waitFor("Central cancellation", async () => {
    const task = await centralRequest(cancellationPath);
    if (task.state === "failed") throw new Error(task.error);
    return task.state === "cancelled" && task;
  }, bridge);
  assert.equal(cancelled.commitSha, undefined);
  await waitFor("local worker cancellation", () => !alive(pid));
  const cancellationEvents = (await centralRequest(`${cancellationPath}/events`)).events;
  assert.equal(cancellationEvents.filter(({ kind }) => kind === "cancellation_requested").length, 1);
  assert.equal(cancellationEvents.at(-1).state, "cancelled");
  assert.equal(git("rev-parse", "HEAD"), completed.commitSha);
  assert.equal(git("status", "--porcelain"), "");
  console.log("PASS Central relayed cancellation after bridge restart and the local worker stopped without changing Git");

  await stop(bridge);
  await rm(startedWorker);
  const undelivered = await centralRequest("/v1/tasks", post({
    ...input, requestId: requestKey + "-cancel-before-start", outcome: "Stop a running implementation before it starts.",
  }, 202));
  const undeliveredPath = `/v1/tasks/${undelivered.id}`;
  const { tasks: assignments } = await centralRequest(`/v1/project-executor/${project}/poll`, post({
    executorId, localInstance: localIdentity.instanceId,
  }, 200, executorToken));
  const [assignment] = assignments;
  assert.deepEqual(assignments.map(({ id }) => id), [undelivered.id]);
  assert.equal(assignment.after, 0);
  await centralRequest(`/v1/project-executor/${project}/${undelivered.id}/sync`, post({
    executorId, localInstance: localIdentity.instanceId, after: 0,
    events: [{ cursor: 1, phase: "completed", state: "succeeded" }],
    observation: { phase: "completed", state: "succeeded" },
  }, 400, executorToken));
  const unstartedLocalId = `task-${assignment.localRequest.requestId}`;
  const unstartedLocalPath = `/internal/project-tasks/${unstartedLocalId}`;
  const headers = { "x-pika-project-instance": localIdentity.instanceId };
  await localRequest(unstartedLocalPath, { expect: 404, headers });
  const requested = await centralRequest(`${undeliveredPath}/cancel`, post({}, 202));
  assert.equal(requested.cancelRequested, true);
  assert.equal(requested.state, "queued");
  startBridge();
  await waitFor("cancellation before local admission", async () =>
    (await centralRequest(undeliveredPath)).state === "cancelled", bridge);
  const tombstone = await localRequest(unstartedLocalPath, { headers });
  assert.equal(tombstone.state, "cancelled");
  assert.equal(tombstone.id, unstartedLocalId);
  assert.equal(tombstone.startedAtMs, undefined);
  const late = await localRequest("/v1/tasks", { ...post(assignment.localRequest, 200), headers });
  assert.equal(late.id, unstartedLocalId);
  assert.equal(late.state, "cancelled");
  const unstartedEvents = (await localRequest(`/v1/tasks/${unstartedLocalId}/events`)).events;
  assert.deepEqual(unstartedEvents.map(({ state }) => state), ["cancelled"]);
  await assert.rejects(readFile(startedWorker), { code: "ENOENT" });
  assert.equal(git("rev-parse", "HEAD"), completed.commitSha);
  assert.equal(git("status", "--porcelain"), "");
  console.log("PASS cancellation after polling persisted before local admission and rejected a delayed duplicate submission");
} finally {
  await stop(bridge);
  await Promise.all([stop(central), stop(local)]);
  await rm(temporary, { force: true, recursive: true });
}
