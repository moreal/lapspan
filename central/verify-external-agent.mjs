import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startFakeBoat } from "../service/fixtures/fake-boat.mjs";

const databaseUrl = process.env.LAPSPAN_TEST_IMPLEMENTATION_DATABASE_URL;
assert.ok(databaseUrl, "LAPSPAN_TEST_IMPLEMENTATION_DATABASE_URL must name an isolated loopback database");
assert.ok(["127.0.0.1", "[::1]"].includes(new URL(databaseUrl).hostname), "Use a loopback PostgreSQL database");

const path = (name) => fileURLToPath(new URL(`../${name}`, import.meta.url));
const centralBinary = process.env.LAPSPAN_TEST_CENTRAL_BINARY ?? path("central/target/debug/lapspan-central");
const serviceBinary = process.env.LAPSPAN_TEST_SERVICE_BINARY ?? path("service/target/debug/lapspan-service");
const project = `external.test_${randomBytes(6).toString("hex")}`;
const prefix = project.replace(/[._]/g, "-");
const issue = "color";
const executorId = "workbench";
const [admin, operator, executorToken] = Array.from({ length: 3 }, () => randomBytes(32).toString("hex"));
const boatToken = "boat_fixture_token_marker";
const keyToken = "management_fixture_token_marker";
const reservation = 6_000_000_000;
const sessionCost = 432_300_000;
const temporary = await mkdtemp(join(tmpdir(), "lapspan-central-external-"));
const target = join(temporary, "target");
const inherited = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !key.startsWith("LAPSPAN_") && key !== "CREDENTIALS_DIRECTORY"));
const children = {};
let output = "";

const paint = (color) => async ({ home, repo, say }) => {
  await writeFile(join(repo, "theme.css"), `body { color: ${color}; }\n`);
  say(`Painted ${color}.`);
  await writeFile(join(home, "lapspan/result.json"),
    JSON.stringify({ status: "ready", summary: `Used ${color}.`, question: "", reason: "" }));
};
const untilAborted = ({ signal }) => new Promise((resolve, reject) =>
  signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitFor(label, operation) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const result = await operation();
    if (result) return result;
    await delay(60);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function file(name, value, mode = 0o600) {
  const target = join(temporary, name);
  await writeFile(target, value, { mode });
  return target;
}

function launch(name, command, args, env) {
  const child = spawn(command, args, { env: { ...inherited, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
  children[name] = child;
}

async function stop(name, signal = "SIGTERM") {
  const child = children[name];
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "exit");
  child.kill(signal);
  await closed;
}

const git = (...args) => execFileSync("git", args, { cwd: target, encoding: "utf8" }).trim();
const fake = await startFakeBoat({ agent: paint("teal"), boatToken, keyToken });

try {
  await mkdir(target);
  await mkdir(join(temporary, "assets"));
  for (const page of ["index.html", "central.html"]) await file(`assets/${page}`, "<title>Fixture</title>");
  await file("target/theme.css", "body { color: green; }\n");
  git("init", "-q", "-b", "main");
  for (const [key, value] of [["user.name", "Fixture"], ["user.email", "fixture@example.org"], ["commit.gpgsign", "false"]]) git("config", key, value);
  git("add", ".");
  git("commit", "-qm", "Baseline");
  const runner = await file("runner", `#!/bin/sh
set -eu
if [ "$#" -eq 1 ] && [ "$1" = --version ]; then echo 'codex-cli 0.172.0'; exit 0; fi
while [ "$#" -gt 0 ]; do
  case "$1" in --output-last-message) output="$2"; shift;; esac
  shift
done
cat > /dev/null
case "$output" in
  */operator.json) printf '%s\\n' '{"action":"delegate","summary":"Scoped.","scope":"Change theme.css only.","question":"","reason":"","workflow":"","evidence":"Report the color.","verification":"Read the file."}' > "$output"; exit 0;;
esac
if git diff --cached | grep -q orange; then
  printf '%s\\n' '{"approved":false,"reason":"Orange fails the contrast requirement."}' > "$output"
else
  printf '%s\\n' '{"approved":true,"reason":"The color is correct."}' > "$output"
fi
`, 0o700);
  const [centralPort, servicePort] = [await freePort(), await freePort()];
  const centralOrigin = `http://127.0.0.1:${centralPort}`;
  const serviceOrigin = `http://127.0.0.1:${servicePort}`;
  const executorTokenFile = await file("executor-token", executorToken);
  const centralEnv = {
    OTEL_SDK_DISABLED: "true", LAPSPAN_LISTEN_ADDRESS: "127.0.0.1", LAPSPAN_PORT: String(centralPort),
    LAPSPAN_DATABASE_URL_FILE: await file("database-url", databaseUrl),
    LAPSPAN_ADMIN_TOKEN_FILE: await file("admin-token", admin),
    LAPSPAN_OPERATOR_TOKEN_FILE: await file("operator-token", operator),
    LAPSPAN_CENTRAL_WEB_ROOT: join(temporary, "assets"),
    LAPSPAN_IMPLEMENTATION_EXECUTORS_FILE: await file("executors.json", JSON.stringify({ [project]: { executorId, token: executorToken } })),
  };
  const serviceEnv = {
    LAPSPAN_PROJECT_ID: project, LAPSPAN_PROJECT_ROOT: target, LAPSPAN_CODEX_EXECUTABLE: runner, LAPSPAN_IMPLEMENTATION_CHECKS: "[]",
    LAPSPAN_IMPLEMENTATION_MODEL_GATEWAY_CONFIG_FILE: await file("gateway.json", JSON.stringify({
      centralUrl: centralOrigin, executorId, upstreamUrl: "http://127.0.0.1:9/v1/responses",
      provider: "fixture", model: "fixture/model", version: "v1", contextWindow: 100_000, maxOutputTokens: 1024,
    })),
    LAPSPAN_IMPLEMENTATION_MODEL_GATEWAY_EXECUTOR_TOKEN_FILE: executorTokenFile,
    LAPSPAN_IMPLEMENTATION_MODEL_GATEWAY_UPSTREAM_TOKEN_FILE: await file("upstream-token", randomBytes(32).toString("hex")),
    LAPSPAN_IMPLEMENTATION_MODEL_GATEWAY_ALLOW_LOOPBACK_HTTP: "1",
    LAPSPAN_EXTERNAL_AGENT_CONFIG_FILE: await file("external.json", JSON.stringify({
      project, backend: "boat", model: "openrouter:fixture/model", boatUrl: fake.boatUrl, modelKeysUrl: fake.keysUrl,
      timing: { pollMs: 60, absenceMs: 300, stepLimitMs: 20_000, retryMs: 150 },
    })),
    LAPSPAN_EXTERNAL_AGENT_BOAT_TOKEN_FILE: await file("boat-token", boatToken),
    LAPSPAN_EXTERNAL_AGENT_MODEL_KEY_ADMIN_TOKEN_FILE: await file("key-token", keyToken),
    LAPSPAN_EXTERNAL_AGENT_ALLOW_LOOPBACK_HTTP: "1",
  };
  const request = async (path, { body, method = body === undefined ? "GET" : "POST", expect = 200, token = operator } = {}) => {
    const response = await fetch(centralOrigin + path, {
      method, headers: { Authorization: `Bearer ${token}`, ...(body !== undefined && { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, expect, `${method} ${path}: ${text}`);
    return text ? JSON.parse(text) : undefined;
  };
  const startCentral = async () => {
    launch("central", centralBinary, [], centralEnv);
    await waitFor("Central", () => fetch(`${centralOrigin}/v1/operator/session`, { headers: { Authorization: `Bearer ${operator}` } })
      .then(({ status }) => status === 204, () => false));
  };
  const startExecutor = () => launch("executor", process.execPath, [path("device/project-executor.mjs")], {
    LAPSPAN_CENTRAL_URL: centralOrigin, LAPSPAN_PROJECT_EXECUTOR_ALLOW_LOOPBACK_HTTP: "1", LAPSPAN_PROJECT_EXECUTOR_PROJECT: project,
    LAPSPAN_PROJECT_EXECUTOR_ID: executorId, LAPSPAN_PROJECT_EXECUTOR_LOCAL_URL: serviceOrigin,
    LAPSPAN_PROJECT_EXECUTOR_TOKEN_FILE: executorTokenFile,
  });
  const submit = async (name) => {
    const { id } = await request("/v1/tasks", { expect: 202, body: {
      requestId: `${prefix}-${name}`, project, issueId: issue, outcome: "Change the text color.", externalAgent: "boat",
    } });
    return `/v1/tasks/${id}`;
  };
  const settled = (task) => waitFor("task end", async () => {
    const detail = await request(task);
    return ["succeeded", "failed", "cancelled"].includes(detail.state) && detail;
  });
  const session = (task, ready) => waitFor("session state", async () => {
    const current = (await request(task)).externalSessions.at(-1);
    return current && ready(current) && current;
  });
  const budget = async () => (await request(`/v1/projects/${project}/budget`, { token: admin })).budget;
  const setLimit = (limitNanoUsd) => request(`/v1/projects/${project}/budget`, {
    method: "PUT", token: admin, expect: 204, body: { limitNanoUsd },
  });
  const spent = async (sessions) => {
    const { estimatedSpentNanoUsd, reservedNanoUsd } = await waitFor("settled budget", async () => {
      const current = await budget();
      return current.reservedNanoUsd === "0" && current;
    });
    assert.deepEqual([estimatedSpentNanoUsd, reservedNanoUsd], [String(sessions * sessionCost), "0"]);
  };

  await startCentral();
  await request(`/v1/projects/${project}`, { method: "PUT", expect: 201, body: { name: project } });
  await request(`/v1/projects/${project}/issues/${issue}`, { method: "PUT", expect: 201, body: { title: "Color", description: "Keep one rule.", criteria: "" } });

  const repaired = await submit("repair");
  const poll = `/v1/project-executor/${project}/poll`;
  const oldInstance = { executorId, localInstance: randomBytes(16).toString("hex") };
  assert.deepEqual((await request(`${poll}?projectTaskSkills=true&projectTaskSandbox=true&projectTaskFollowUp=true`,
    { token: executorToken, body: oldInstance })).tasks, []);
  const blocked = await request(repaired);
  assert.deepEqual(blocked.queueBlock, { reason: "executor_upgrade", features: ["externalAgent"] });
  execFileSync("psql", [databaseUrl, "-qc", `DELETE FROM pika_implementation_executor_bindings WHERE project='${project}'`]);
  console.log("PASS an executor without the feature is not given the task");

  let attempts = 0;
  let holdRepair;
  const repairMayFinish = new Promise((resolve) => { holdRepair = resolve; });
  fake.options.agent = async (turn) => {
    if (++attempts === 1) return paint("orange")(turn);
    await repairMayFinish;
    return paint("teal")(turn);
  };
  launch("service", serviceBinary, ["serve", `127.0.0.1:${servicePort}`, join(temporary, "state"), join(temporary, "assets"),
    await file("profiles.json", "{}")], serviceEnv);
  await waitFor("service", () => fetch(serviceOrigin).then(({ ok }) => ok, () => false));
  startExecutor();
  await session(repaired, ({ attempt, step }) => attempt === 2 && step === "running");
  const repairing = await waitFor("repair evidence", async () => {
    const task = await request(repaired);
    return task.implementationRepair && task;
  });
  assert.equal(repairing.resultDiff, undefined);
  assert.equal(repairing.implementationRepair.round, 1);
  assert.match(repairing.implementationRepair.feedback[0].reason, /contrast/);
  assert.equal((await budget()).reservedNanoUsd, String(reservation));
  const presence = await request(`/v1/projects/${project}/executor`);
  assert.deepEqual([presence.externalAgent.agent, presence.externalAgent.modelLimitNanoUsd], ["pi", "5000000000"]);
  holdRepair();
  const task = await settled(repaired);
  assert.equal(task.state, "succeeded", task.error);
  assert.equal(git("show", "HEAD:theme.css"), "body { color: teal; }");
  assert.equal(task.implementationRepair, null);
  assert.equal(task.implementationReviewRounds.length, 1);
  assert.equal(task.implementationReviewRounds[0].implementationSummary, "Used orange.");
  assert.ok(!JSON.stringify(task).includes("resultDiff\":null"));
  assert.match(task.resultDiff, /teal/);
  await waitFor("released sessions", async () => (await request(repaired)).externalSessions.every(({ step }) => step === "released"));
  assert.deepEqual((await request(repaired)).externalSessions.map(({ start, outcome, reservedNanoUsd }) => [start, outcome, reservedNanoUsd]),
    [["first", "candidate", String(reservation)], ["repair", "candidate", String(reservation)]]);
  await spent(2);
  const { sessions } = await request(`/v1/projects/${project}/external-sessions`);
  assert.deepEqual(sessions.map(({ issueKey, title, attempt }) => [issueKey, title, attempt]).sort(),
    [1, 2].map((attempt) => [`${project}-1`, "Change the text color.", attempt]));
  console.log("PASS Central shows both sessions, the rejected candidate and the settled cost");

  await setLimit(2 * sessionCost + reservation - 1);
  fake.options.agent = paint("navy");
  const created = fake.count("POST /sandboxes");
  const unpaid = await submit("budget");
  const held = await waitFor("budget hold", async () => {
    const task = await request(unpaid);
    return task.budgetHold && task;
  });
  assert.equal(held.state, "waiting");
  assert.equal(held.budgetHold.requiredNanoUsd, String(reservation));
  assert.equal(fake.count("POST /sandboxes"), created);
  await setLimit(2 * sessionCost + reservation);
  assert.equal((await settled(unpaid)).state, "succeeded");
  await spent(3);
  await setLimit(null);
  console.log("PASS a session starts only when the project budget covers its limit");

  fake.options.agent = async (turn) => paint(await turn.nextMessage())(turn);
  const steered = await submit("steer");
  const instruction = { requestId: "first", message: "plum" };
  await request(`${steered}/follow-up`, { body: instruction, expect: 409 });
  await session(steered, ({ step }) => step === "running");
  await stop("central");
  await delay(200);
  await startCentral();
  await request(`${steered}/follow-up`, { body: instruction, expect: 202 });
  await request(`${steered}/follow-up`, { body: instruction, expect: 202 });
  await request(`${steered}/follow-up`, { body: { ...instruction, message: "gray" }, expect: 409 });
  assert.equal((await settled(steered)).state, "succeeded");
  assert.equal(git("show", "HEAD:theme.css"), "body { color: plum; }");
  assert.equal(fake.count("POST /sandboxes/:id/steer"), 1);
  await waitFor("delivery state", async () => (await request(steered)).externalFollowUps[0].state === "steered");
  await request(`${steered}/follow-up`, { body: { requestId: "late", message: "gray" }, expect: 409 });
  await spent(4);
  console.log("PASS an instruction reaches the running agent once after Central restarts");

  fake.options.agent = untilAborted;
  Object.assign(fake.options, { stopFails: true, refuseRunningDelete: true });
  const cancelled = await submit("cancel");
  await session(cancelled, ({ step }) => step === "running");
  await request(`${cancelled}/cancel`, { method: "POST", body: {}, expect: 202 });
  const cleaning = await session(cancelled, ({ step, lastError }) => step === "cleaning" && lastError === "sandbox_running");
  assert.ok(cleaning.sandboxId && cleaning.cleanupSinceMs && !cleaning.cleanupIncomplete);
  assert.notEqual((await request(cancelled)).state, "cancelled");
  execFileSync("psql", [databaseUrl, "-qc", `UPDATE pika_external_sessions SET report=jsonb_set(report,'{cleanupSinceMs}','1')
    WHERE project='${project}' AND NOT released`]);
  const inbox = await request(`/v1/workspace/attention?project=${project}`);
  assert.deepEqual(inbox.items.map(({ id, step }) => [`/v1/tasks/${id}`, step]), [[cancelled, "check_cleanup"]]);
  fake.options.stopFails = false;
  assert.equal((await settled(cancelled)).state, "cancelled");
  await session(cancelled, ({ step }) => step === "released");
  await spent(5);
  assert.deepEqual((await request(`/v1/workspace/attention?project=${project}`)).items, []);
  console.log("PASS cancellation waits for cleanup and a stuck cleanup reaches the inbox");

  await request(`/v1/project-executor/${project}/external-sessions/unknown/report`, { method: "PUT", token: operator, expect: 401, body: {
    executorId, localInstance: oldInstance.localInstance, localRequestId: `central-${"0".repeat(32)}`, revision: 1,
    session: Object.fromEntries(Object.entries(cleaning).filter(([key]) => key !== "id")),
  } });
  const rows = ["pika_external_sessions", "pika_external_follow_ups", "pika_implementation_tasks", "pika_implementation_task_events",
    "pika_implementation_executor_bindings"].map((table) => execFileSync("psql", [databaseUrl, "-Atc", `SELECT row_to_json(t) FROM ${table} t`],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })).join("\n");
  for (const secret of [boatToken, keyToken, executorToken, ...fake.secrets]) {
    assert.ok(!rows.includes(secret) && !output.includes(secret), "A credential reached Central or a log");
  }
  assert.ok(!rows.includes("Painted"), "Agent messages stay on the executor host");
  assert.equal(fake.liveSandboxes().length + fake.liveKeys().length, 0);
  console.log("PASS credentials and agent messages stay on the executor host");
} catch (error) {
  console.error(output.split("\n").slice(-40).join("\n"));
  throw error;
} finally {
  await Promise.all(Object.keys(children).map((name) => stop(name)));
  await fake.close();
  await rm(temporary, { recursive: true, force: true });
}
