import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { startFakeBoat } from "./fixtures/fake-boat.mjs";

const root = new URL("../", import.meta.url);
const service = process.env.LAPSPAN_TEST_SERVICE ?? fileURLToPath(new URL("service/target/debug/lapspan-service", root));
const assets = fileURLToPath(new URL("web/dist", root));
const boatToken = "boat_fixture_token_marker";
const keyToken = "management_fixture_token_marker";
const terminal = ["succeeded", "failed", "cancelled", "waiting"];
const only = process.argv.slice(2);

const runner = `#!/bin/sh
set -eu
if [ "$#" -eq 1 ] && [ "$1" = --version ]; then echo 'codex-cli 0.172.0'; exit 0; fi
while [ "$#" -gt 0 ]; do
  case "$1" in
    default_permissions=lapspan_inspect) mode=read-only;;
    default_permissions=lapspan_implement) mode=workspace-write;;
    --output-last-message) output="$2"; shift;;
  esac
  shift
done
prompt=$(cat)
[ "$mode" = read-only ]
case "$output" in
  */operator.json)
    printf '%s\\n' '{"action":"delegate","summary":"Scoped.","scope":"Change theme.css only.","question":"","reason":"","workflow":"","evidence":"Report the color.","verification":"Read the file."}' > "$output"
    exit 0;;
esac
printf 'review\\n' >> "$LAPSPAN_FIXTURE_REVIEWS"
if git diff --cached | grep -q 'orange'; then
  printf '%s\\n' '{"approved":false,"reason":"Orange fails the contrast requirement."}' > "$output"
else
  printf '%s\\n' '{"approved":true,"reason":"The color is correct."}' > "$output"
fi
`;

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const paint = (color, extra = {}) => async ({ home, repo, say }) => {
  await writeFile(join(repo, "theme.css"), `body { color: ${color}; }\n`);
  say(`Painted ${color}.`);
  await writeResult(home, { status: "ready", summary: `Used ${color}.`, ...extra });
};
const writeResult = (home, result) =>
  writeFile(join(home, "lapspan/result.json"), JSON.stringify({ question: "", reason: "", ...result }));
const untilAborted = ({ signal }) => new Promise((resolve, reject) =>
  signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));

async function fixture(options = {}) {
  const temporary = await mkdtemp(join(tmpdir(), "lapspan-external-"));
  const target = join(temporary, "target");
  const state = join(temporary, "state");
  const reviews = join(temporary, "reviews");
  await mkdir(target);
  await writeFile(join(temporary, "runner"), runner, { mode: 0o700 });
  await writeFile(join(temporary, "profiles.json"), "{}");
  await writeFile(join(temporary, "boat-token"), boatToken, { mode: 0o600 });
  await writeFile(join(temporary, "key-token"), keyToken, { mode: 0o600 });
  await writeFile(reviews, "");
  const git = (...args) => execFileSync("git", args, { cwd: target, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  for (const [key, value] of [["user.name", "Private Author"], ["user.email", "author@example.org"], ["commit.gpgsign", "false"]]) git("config", key, value);
  await writeFile(join(target, "theme.css"), "body { color: green; }\n");
  await options.prepare?.(target, git);
  git("add", ".");
  git("commit", "-qm", "Private history message");
  const baseline = git("rev-parse", "HEAD");
  const fake = await startFakeBoat({ agent: options.agent ?? paint("teal"), boatToken, keyToken });
  await writeFile(join(temporary, "external.json"), JSON.stringify({
    project: "colors", backend: "boat", model: "openrouter:fixture/model", boatUrl: fake.boatUrl, modelKeysUrl: fake.keysUrl,
    timing: { pollMs: 60, absenceMs: 300, stepLimitMs: 20_000, retryMs: 150 }, ...options.settings,
  }));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let server;
  let log = "";
  const world = {
    fake, git, target, state, baseline, base, temporary,
    reviewCount: async () => (await readFile(reviews, "utf8")).split("\n").length - 1,
    log: () => log,
    async start() {
      server = spawn(service, ["serve", `127.0.0.1:${port}`, state, assets, join(temporary, "profiles.json")], {
        env: { ...process.env, LAPSPAN_PROJECT_ROOT: target, LAPSPAN_PROJECT_ID: "colors", LAPSPAN_IMPLEMENTATION_MODEL: "gpt-6.2-sol",
          LAPSPAN_CODEX_EXECUTABLE: join(temporary, "runner"), LAPSPAN_FIXTURE_REVIEWS: reviews,
          LAPSPAN_IMPLEMENTATION_CHECKS: JSON.stringify(options.checks ?? []),
          LAPSPAN_EXTERNAL_AGENT_CONFIG_FILE: join(temporary, "external.json"),
          LAPSPAN_EXTERNAL_AGENT_BOAT_TOKEN_FILE: join(temporary, "boat-token"),
          LAPSPAN_EXTERNAL_AGENT_MODEL_KEY_ADMIN_TOKEN_FILE: join(temporary, "key-token"),
          LAPSPAN_EXTERNAL_AGENT_ALLOW_LOOPBACK_HTTP: "1", ...options.env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      for (const stream of [server.stdout, server.stderr]) stream.on("data", (chunk) => { log += chunk; });
      await waitFor(() => fetch(base).then((response) => response.ok).catch(() => false), "service start");
    },
    async stop(signal = "SIGTERM") {
      if (!server || server.exitCode !== null || server.signalCode !== null) return;
      const stopped = once(server, "exit");
      server.kill(signal);
      await stopped;
    },
    async request(path, status, body) {
      const response = await fetch(base + path, body === undefined ? undefined : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return result;
    },
    async submit(outcome = "Change the text color.", requestId = "paint") {
      await world.request("/v1/tasks", 202, { requestId, project: "colors", outcome, externalAgent: "boat" });
      return `/v1/tasks/task-${requestId}`;
    },
    task: (path) => fetch(base + path).then((response) => response.json()),
    settled: (path) => waitFor(async () => {
      const task = await world.task(path).catch(() => undefined);
      return terminal.includes(task?.state) && task;
    }, "task end"),
    session: (path, ready) => waitFor(async () => {
      const task = await world.task(path).catch(() => undefined);
      const session = task?.externalSessions?.at(-1);
      return session && ready(session) && session;
    }, "session state"),
    async close() {
      await world.stop();
      await fake.close();
      await rm(temporary, { recursive: true, force: true });
    },
  };
  await world.start();
  return world;
}

async function waitFor(operation, label) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const result = await operation();
    if (result) return result;
    await delay(40);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function clean(world) {
  await waitFor(() => world.fake.liveSandboxes().length === 0 && world.fake.liveKeys().length === 0, "cleanup");
}

async function secretsStayed(world) {
  const files = [];
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path); else if (entry.isFile()) files.push(path);
    }
  };
  await walk(world.state);
  const inventory = await (await fetch(`${world.base}/api/inventory`)).text();
  const texts = [["log", world.log()], ["inventory", inventory],
    ...await Promise.all(files.map(async (path) => [path, (await readFile(path)).toString("latin1")]))];
  for (const [name, text] of texts) {
    for (const secret of [boatToken, keyToken, ...world.fake.secrets]) assert.ok(!text.includes(secret), `${name} holds a credential`);
  }
}

function applied(world, task, color) {
  assert.equal(task.state, "succeeded", task.error);
  assert.equal(world.git("rev-list", "--count", `${world.baseline}..HEAD`), "1");
  assert.equal(world.git("show", "HEAD:theme.css"), `body { color: ${color}; }`);
  assert.equal(task.commitSha, world.git("rev-parse", "HEAD"));
  assert.match(world.git("log", "-1", "--format=%B"), /Assisted-by: Pi:openrouter:fixture\/model/);
}

function untouched(world) {
  assert.equal(world.git("rev-parse", "HEAD"), world.baseline);
  assert.equal(world.git("status", "--porcelain"), "");
}

const scenarios = {
  async "completes through review and commits once"() {
    let seen;
    const world = await fixture({
      agent: async (turn) => {
        seen = { prompt: turn.prompt, model: turn.model, network: undefined, history: execFileSync("git", ["log", "--format=%an %ae %s"], { cwd: turn.repo, encoding: "utf8" }),
          files: await readdir(turn.repo), env: turn.env };
        const log = "check output\n";
        await writeFile(join(turn.home, "lapspan/artifacts/check.log"), log);
        execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b.c", "commit", "-q", "--allow-empty", "-m", "Agent commit"], { cwd: turn.repo });
        await paint("teal", { artifacts: [{ name: "check.log", sha256: createHash("sha256").update(log).digest("hex") }] })(turn);
      },
      prepare: (target) => writeFile(join(target, ".gitignore"), "private.txt\n"),
    });
    await writeFile(join(world.target, "private.txt"), "untracked secret\n");
    try {
      const path = await world.submit();
      const task = await world.settled(path);
      applied(world, task, "teal");
      assert.equal(await world.reviewCount(), 2);
      assert.deepEqual(seen.files.sort(), [".git", ".gitignore", "theme.css"]);
      assert.equal(seen.history.trim(), "lapspan lapspan@invalid Base");
      assert.equal(seen.model, "openrouter:fixture/model");
      assert.deepEqual(Object.keys(seen.env), ["OPENROUTER_API_KEY"]);
      assert.match(seen.prompt, /Change the text color\./);
      assert.match(seen.prompt, /Change theme\.css only\./);
      const [session] = task.externalSessions;
      assert.deepEqual([session.step, session.outcome, session.attempt], ["released", "candidate", 1]);
      assert.equal(session.modelCostNanoUsd, "420000000");
      assert.equal(session.sandboxCostNanoUsd, "12300000");
      assert.deepEqual(world.fake.allSandboxes()[0].network, { mode: "allow", allow: ["openrouter.ai"], inbound: "boat-only" });
      assert.deepEqual(task.externalArtifacts.map(({ name, bytes }) => [name, bytes]), [["check.log", 13]]);
      assert.equal(await readFile(join(world.state, "external-sessions", session.id, "artifacts/check.log"), "utf8"), "check output\n");
      assert.deepEqual(task.implementationSpans.map(({ role, state }) => `${role} ${state}`).sort(),
        ["correctness succeeded", "implementation succeeded", "operator succeeded", "tests succeeded"]);
      await clean(world);
      await secretsStayed(world);
    } finally { await world.close(); }
  },

  async "an ordinary task stays local"() {
    const world = await fixture();
    try {
      await world.request("/v1/tasks", 202, { requestId: "local", project: "colors", outcome: "Change the color." });
      const task = await world.settled("/v1/tasks/task-local");
      assert.equal(task.state, "failed");
      assert.equal(task.externalSessions, undefined);
      assert.equal(world.fake.calls.length, 0);
      await world.request("/v1/tasks", 400, { requestId: "other", project: "colors", outcome: "Change it.", externalAgent: "amp" });
    } finally { await world.close(); }
  },

  async "a lost create reply reuses the same sandbox"() {
    const world = await fixture();
    try {
      world.fake.fault("POST /sandboxes", { kind: "after" });
      world.fake.fault("POST /sandboxes", { kind: "partial" });
      const task = await world.settled(await world.submit());
      applied(world, task, "teal");
      assert.equal(world.fake.count("POST /sandboxes"), 3);
      assert.equal(world.fake.allSandboxes().length, 1);
      await clean(world);
    } finally { await world.close(); }
  },

  async "a lost key reply deletes the unknown key"() {
    const world = await fixture();
    try {
      world.fake.options.keyListDelayMs = 200;
      world.fake.fault("POST /keys", { kind: "after" });
      const task = await world.settled(await world.submit());
      applied(world, task, "teal");
      assert.equal(world.fake.count("POST /keys"), 2);
      await clean(world);
    } finally { await world.close(); }
  },

  async "a lost prompt reply is never sent again to the same sandbox"() {
    const world = await fixture({ agent: async (turn) => {
      if (turn.attempt === 1) return untilAborted(turn);
      return paint("teal")(turn);
    } });
    try {
      world.fake.fault("POST /sandboxes/:id/prompt", { kind: "after" });
      const task = await world.settled(await world.submit());
      applied(world, task, "teal");
      const sandboxes = world.fake.allSandboxes();
      assert.deepEqual(sandboxes.map(({ turns }) => turns.length), [1, 1]);
      assert.deepEqual(sandboxes.map(({ deleted }) => deleted), [true, true]);
      const second = world.fake.calls.map(({ name }) => name).lastIndexOf("POST /sandboxes");
      assert.ok(world.fake.calls.slice(0, second).some(({ name }) => name === "GET /deletion-operations/:op"));
      assert.deepEqual(task.externalSessions.map(({ outcome, start }) => [outcome, start]), [["lost", "first"], ["candidate", "recovery"]]);
      await clean(world);
    } finally { await world.close(); }
  },

  async "a second lost session fails the task"() {
    const world = await fixture();
    try {
      world.fake.fault("POST /sandboxes/:id/prompt", { kind: "after", times: 2 });
      const task = await world.settled(await world.submit());
      assert.equal(task.state, "failed");
      assert.match(task.error, /lost twice/);
      assert.equal(world.fake.allSandboxes().length, 2);
      untouched(world);
      await clean(world);
    } finally { await world.close(); }
  },

  async "service refusals stop without retrying"() {
    for (const [name, status, code] of [["POST /sandboxes", 402, "payment_required"], ["POST /keys", 401, "unauthorized"], ["POST /sandboxes/:id/prompt", 409, "provider_not_configured"]]) {
      const world = await fixture();
      try {
        world.fake.fault(name, { status, code, times: 5 });
        const task = await world.settled(await world.submit());
        assert.equal(task.state, "failed");
        assert.match(task.error, new RegExp(`refused the session \\(${code}\\)`));
        assert.equal(world.fake.count(name), 1);
        untouched(world);
        await clean(world);
      } finally { await world.close(); }
    }
  },

  async "rate limits wait for Retry-After"() {
    const world = await fixture();
    try {
      world.fake.fault("POST /sandboxes/:id/prompt", { status: 429, code: "rate_limited", headers: { "retry-after": "1" } });
      world.fake.fault("POST /sandboxes", { status: 503, code: "no_ready_machine" });
      const task = await world.settled(await world.submit());
      applied(world, task, "teal");
      const prompts = world.fake.calls.filter(({ name }) => name === "POST /sandboxes/:id/prompt");
      assert.equal(prompts.length, 2);
      assert.ok(prompts[1].at - prompts[0].at >= 1000);
      assert.equal(world.fake.allSandboxes()[0].turns.length, 1);
    } finally { await world.close(); }
  },

  async "cancelling while the agent runs cleans up first"() {
    const world = await fixture({ agent: untilAborted });
    try {
      const path = await world.submit();
      await world.session(path, ({ step }) => step === "running");
      world.fake.options.deletionPolls = 8;
      const cancelled = await world.request(`${path}/cancel`, 200, {});
      assert.equal(cancelled.state, "cancelled");
      const cleaning = await world.session(path, ({ step }) => step === "cleaning");
      assert.equal(cleaning.outcome, "cancelled");
      await clean(world);
      const names = world.fake.calls.map(({ name }) => name);
      assert.ok(names.indexOf("PATCH /keys/:hash") < names.indexOf("POST /sandboxes/:id/interrupt"));
      assert.ok(names.indexOf("POST /sandboxes/:id/interrupt") < names.indexOf("DELETE /sandboxes/:id"));
      await world.session(path, ({ step }) => step === "released");
      untouched(world);
      assert.equal((await world.task(path)).implementationSpans.at(-1).state, "cancelled");
    } finally { await world.close(); }
  },

  async "a result that arrives after cancellation is discarded"() {
    const world = await fixture();
    try {
      let path;
      world.fake.fault("GET /sandboxes/:id/files", { after: () => world.request(`${path}/cancel`, 200, {}) });
      path = await world.submit();
      const task = await world.settled(path);
      assert.equal(task.state, "cancelled");
      await clean(world);
      await delay(200);
      assert.equal((await world.task(path)).state, "cancelled");
      untouched(world);
    } finally { await world.close(); }
  },

  async "cleanup problems stay visible until they are resolved"() {
    const world = await fixture({ agent: untilAborted });
    try {
      Object.assign(world.fake.options, { refuseRunningDelete: true, stopFails: true });
      const path = await world.submit();
      await world.session(path, ({ step }) => step === "running");
      await world.request(`${path}/cancel`, 200, {});
      const stuck = await world.session(path, ({ lastError }) => lastError === "sandbox_running");
      assert.equal(stuck.step, "cleaning");
      assert.ok(stuck.sandboxId && stuck.retryAtMs && stuck.cleanupSinceMs);
      assert.equal(world.fake.liveKeys()[0].disabled, true);
      world.fake.options.stopFails = false;
      await clean(world);
      await world.session(path, ({ step }) => step === "released");
    } finally { await world.close(); }
  },

  async "passing the time limit stops the agent"() {
    const world = await fixture({ agent: untilAborted, settings: { runSeconds: 1 } });
    try {
      const task = await world.settled(await world.submit());
      assert.equal(task.state, "failed");
      assert.match(task.error, /time limit/);
      assert.equal(world.fake.allSandboxes().length, 1);
      await clean(world);
      untouched(world);
    } finally { await world.close(); }
  },

  async "a question waits for a person and the answer starts over"() {
    const world = await fixture({ agent: async (turn) => {
      if (!turn.prompt.includes("Use navy")) return writeResult(turn.home, { status: "waiting", summary: "Unclear.", question: "Navy or teal?", reason: "It changes the result." });
      return paint("navy")(turn);
    } });
    try {
      const path = await world.submit();
      const waiting = await world.settled(path);
      assert.equal(waiting.state, "waiting", waiting.error);
      assert.equal(waiting.question.question, "Navy or teal?");
      await clean(world);
      await world.request(`${path}/answer`, 202, { questionId: waiting.question.id, answer: "Use navy" });
      const task = await waitFor(async () => {
        const current = await world.task(path);
        return ["succeeded", "failed"].includes(current.state) && current;
      }, "answered task");
      applied(world, task, "navy");
      assert.deepEqual(task.externalSessions.map(({ outcome }) => outcome), ["question", "candidate"]);
    } finally { await world.close(); }
  },

  async "requested changes go back to one new session"() {
    const prompts = [];
    const world = await fixture({ agent: async (turn) => {
      prompts.push({ text: turn.prompt, file: await readFile(join(turn.repo, "theme.css"), "utf8") });
      return paint(prompts.length === 1 ? "orange" : "teal")(turn);
    } });
    try {
      const task = await world.settled(await world.submit());
      applied(world, task, "teal");
      assert.equal(prompts[1].file, "body { color: orange; }\n");
      assert.match(prompts[1].text, /Orange fails the contrast requirement/);
      assert.equal(await world.reviewCount(), 4);
      assert.equal(task.implementationReviewRounds.length, 1);
      assert.notEqual(task.implementationReviewRounds[0].patchSha256, task.patchSha256);
      assert.match(task.implementationReviewRounds[0].resultDiff, /orange/);
      assert.match(task.resultDiff, /-body \{ color: green/);
      assert.ok(task.implementationReviews.every(({ patchSha256, approved }) => approved && patchSha256 === task.patchSha256));
      await clean(world);
    } finally { await world.close(); }
  },

  async "a repair that cannot finish leaves the earlier candidate"() {
    let turns = 0;
    const world = await fixture({ agent: async (turn) => {
      if (++turns > 1) throw new Error("agent crashed");
      return paint("orange")(turn);
    } });
    try {
      const task = await world.settled(await world.submit());
      assert.equal(task.state, "failed");
      assert.match(task.error, /stopped before it finished/);
      assert.match(task.resultDiff, /orange/);
      assert.ok(task.implementationReviews.some(({ approved }) => !approved));
      assert.deepEqual([task.implementationReviewRounds, task.implementationRepair], [[], null]);
      untouched(world);
    } finally { await world.close(); }
  },

  async "a second rejection ends the task with the last patch"() {
    const world = await fixture({ agent: async (turn) => {
      await writeFile(join(turn.repo, "note.txt"), String(turn.attempt));
      return paint("orange")(turn);
    } });
    try {
      const task = await world.settled(await world.submit());
      assert.equal(task.state, "failed");
      assert.match(task.error, /requested changes/);
      assert.equal(world.fake.allSandboxes().length, 2);
      assert.match(task.resultDiff, /\+2/);
      assert.ok(task.implementationReviews.some(({ approved }) => !approved));
      untouched(world);
    } finally { await world.close(); }
  },

  async "instructions reach the running agent once"() {
    const world = await fixture({ agent: async (turn) => paint(await turn.nextMessage())(turn) });
    try {
      const path = await world.submit();
      await world.request(`${path}/follow-up`, 409, { requestId: "early", message: "navy" });
      await world.session(path, ({ step }) => step === "running");
      await world.request(`${path}/follow-up`, 202, { requestId: "one", message: "navy" });
      await world.request(`${path}/follow-up`, 202, { requestId: "one", message: "navy" });
      await world.request(`${path}/follow-up`, 409, { requestId: "one", message: "teal" });
      const task = await world.settled(path);
      applied(world, task, "navy");
      assert.equal(world.fake.count("POST /sandboxes/:id/steer"), 1);
      assert.deepEqual(task.externalSessions[0].followUps.map(({ requestId, state }) => [requestId, state]), [["one", "steered"]]);
      await world.request(`${path}/follow-up`, 409, { requestId: "late", message: "teal" });
    } finally { await world.close(); }
  },

  async "a late instruction delays the result until its turn ends"() {
    const world = await fixture({ agent: async (turn) => {
      if (turn.prompt === "navy") { await delay(400); return paint("navy")(turn); }
      return untilAborted(turn);
    } });
    try {
      world.fake.options.steer = "late";
      const path = await world.submit();
      await world.session(path, ({ step }) => step === "running");
      await world.request(`${path}/follow-up`, 202, { requestId: "one", message: "navy" });
      const task = await world.settled(path);
      applied(world, task, "navy");
      assert.equal(task.externalSessions[0].followUps[0].state, "late");
    } finally { await world.close(); }
  },

  async "an unanswered instruction is not sent again"() {
    const world = await fixture({ agent: async (turn) => paint(await turn.nextMessage())(turn) });
    try {
      world.fake.fault("POST /sandboxes/:id/steer", { kind: "after" });
      const path = await world.submit();
      await world.session(path, ({ step }) => step === "running");
      await world.request(`${path}/follow-up`, 202, { requestId: "one", message: "navy" });
      const task = await world.settled(path);
      applied(world, task, "navy");
      assert.equal(world.fake.count("POST /sandboxes/:id/steer"), 1);
      assert.equal(task.externalSessions[0].followUps[0].state, "unconfirmed");
    } finally { await world.close(); }
  },

  async "unusable results never become a candidate"() {
    const cases = {
      "no result": async ({ repo }) => writeFile(join(repo, "theme.css"), "changed\n"),
      "malformed result": async ({ home }) => writeFile(join(home, "lapspan/result.json"), "{}"),
      "linked result": async ({ home }) => symlink("/etc/hostname", join(home, "lapspan/result.json")),
      "no change": ({ home }) => writeResult(home, { status: "ready", summary: "Nothing." }),
      "large patch": async (turn) => {
        await writeFile(join(turn.repo, "large.txt"), "x".repeat(79).concat("\n").repeat(8000));
        return paint("teal")(turn);
      },
      "model key in the patch": async (turn) => {
        await writeFile(join(turn.repo, "key.txt"), turn.env.OPENROUTER_API_KEY);
        return paint("teal")(turn);
      },
      "removed repository": async ({ home, repo }) => {
        await rm(join(repo, ".git"), { recursive: true });
        return writeResult(home, { status: "ready", summary: "Done." });
      },
      "failed prompt": async () => { throw new Error("agent crashed"); },
    };
    await Promise.all(Object.entries(cases).map(async ([name, agent]) => {
      const world = await fixture({ agent });
      try {
        const task = await world.settled(await world.submit());
        assert.equal(task.state, "failed", name);
        assert.match(task.error ?? "", name === "failed prompt" ? /stopped before it finished/ : /result that cannot be used/, `${name}: ${task.error}`);
        assert.equal(task.resultDiff, undefined, name);
        assert.equal(await world.reviewCount(), 0, name);
        untouched(world);
        await clean(world);
        await secretsStayed(world);
      } finally { await world.close(); }
    }));
  },

  async "unsafe artifacts are refused without losing the patch"() {
    const world = await fixture({ agent: async (turn) => {
      const directory = join(turn.home, "lapspan/artifacts");
      const sha = (value) => createHash("sha256").update(value).digest("hex");
      await symlink("/etc/passwd", join(directory, "linked"));
      await writeFile(join(directory, "wrong"), "one");
      await writeFile(join(directory, "key"), turn.env.OPENROUTER_API_KEY);
      await writeFile(join(directory, "large"), Buffer.alloc(6 * 1024 * 1024));
      return paint("teal", { artifacts: [
        { name: "../../escape", sha256: sha("") }, { name: "linked", sha256: sha("") }, { name: "wrong", sha256: sha("two") },
        { name: "key", sha256: sha(turn.env.OPENROUTER_API_KEY) }, { name: "large", sha256: sha("") }, { name: "missing", sha256: sha("") },
      ] })(turn);
    } });
    try {
      const task = await world.settled(await world.submit());
      applied(world, task, "teal");
      assert.equal(task.externalArtifacts.length, 6);
      assert.ok(task.externalArtifacts.every(({ rejected }) => rejected));
      await clean(world);
      await secretsStayed(world);
    } finally { await world.close(); }
  },

  async "protected source never leaves the host"() {
    const cases = [
      { settings: { denyPaths: ["**/*.pem"] }, message: /may not leave the host/,
        prepare: async (target) => { await mkdir(join(target, "certs")); await writeFile(join(target, "certs/a.pem"), "x"); } },
      { message: /Git LFS/, prepare: async (target, git) => {
          for (const step of ["clean", "smudge", "process"]) git("config", `filter.lfs.${step}`, step === "process" ? "" : "cat");
          git("config", "filter.lfs.required", "false");
          await writeFile(join(target, ".gitattributes"), "*.bin filter=lfs\n");
          await writeFile(join(target, "a.bin"), "x");
        } },
      { message: /submodules/, prepare: async (target, git) => { await mkdir(join(target, "module")); git("commit", "-q", "--allow-empty", "-m", "first");
        git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD")},module`); } },
    ];
    await Promise.all(cases.map(async ({ message, ...options }) => {
      const world = await fixture(options);
      try {
        const task = await world.settled(await world.submit());
        assert.equal(task.state, "failed");
        assert.match(task.error, message);
        assert.equal(world.fake.calls.length, 0);
      } finally { await world.close(); }
    }));
  },

  async "a moved target branch is not overwritten"() {
    let world;
    world = await fixture({ agent: async (turn) => {
      world.git("commit", "-q", "--allow-empty", "-m", "Concurrent work");
      return paint("teal")(turn);
    } });
    try {
      const task = await world.settled(await world.submit());
      assert.equal(task.state, "failed");
      assert.match(task.error, /target revision changed/);
      assert.equal(world.git("log", "-1", "--format=%s"), "Concurrent work");
      await clean(world);
    } finally { await world.close(); }
  },

  async "a large base commit uses a signed upload"() {
    const world = await fixture({ prepare: (target) => {
      const bytes = Buffer.alloc(6 * 1024 * 1024);
      for (let index = 0; index < bytes.length; index += 32) createHash("sha256").update(String(index)).digest().copy(bytes, index);
      return writeFile(join(target, "data.bin"), bytes);
    } });
    try {
      const task = await world.settled(await world.submit());
      applied(world, task, "teal");
      assert.equal(world.fake.count("PUT signed upload"), 1);
    } finally { await world.close(); }
  },
};

const kills = ["POST /keys", "POST /sandboxes", "PUT /sandboxes/:id/files", "POST /sandboxes/:id/commands", "POST /sandboxes/:id/prompt",
  "GET /sandboxes/:id/prompts/:prompt", "GET /sandboxes/:id/files", "PATCH /keys/:hash", "DELETE /sandboxes/:id", "GET /usage", "DELETE /keys/:hash"];
for (const name of kills) {
  for (const moment of ["before", "after"]) {
    scenarios[`killed ${moment} ${name} takes effect`] = async () => {
      const world = await fixture();
      try {
        let killed;
        world.fake.fault(name, { kind: moment, [moment]: () => (killed = world.stop("SIGKILL")) });
        const path = await world.submit();
        await waitFor(() => Boolean(killed), "kill");
        await killed;
        await world.start();
        const task = await world.settled(path);
        applied(world, task, "teal");
        const sandboxes = world.fake.allSandboxes();
        assert.ok(sandboxes.length <= 2 && sandboxes.every(({ turns }) => turns.length <= 1), JSON.stringify(sandboxes.map(({ turns }) => turns.length)));
        if (!name.endsWith("/prompt")) assert.equal(sandboxes.length, 1);
        await clean(world);
        await secretsStayed(world);
      } finally { await world.close(); }
    };
  }
}

if (process.env.LAPSPAN_FOREGROUND_BASH && process.env.LAPSPAN_FOREGROUND_SHELL_CLOSURE && process.env.LAPSPAN_BWRAP) {
  scenarios["a failed required check goes back to one new session"] = async () => {
    const prompts = [];
    const runtimePaths = (await readFile(process.env.LAPSPAN_FOREGROUND_SHELL_CLOSURE, "utf8")).trim().split("\n");
    const world = await fixture({
      agent: async (turn) => { prompts.push(turn.prompt); return paint(prompts.length === 1 ? "pink" : "teal")(turn); },
      checks: [{ id: "styles", timeoutMs: 5000, runtimePaths, argv: [process.env.LAPSPAN_FOREGROUND_BASH, "-c",
        'read -r line < theme.css; case "$line" in *teal*) exit 0;; esac; echo "Unexpected color: $line"; exit 1'] }],
    });
    try {
      const task = await world.settled(await world.submit());
      applied(world, task, "teal");
      assert.match(prompts[1], /Unexpected color: body \{ color: pink/);
      assert.equal(task.implementationReviewRounds[0].failedCheck, "styles");
      assert.deepEqual(task.implementationVerification.checks.map(({ status }) => status), ["passed"]);
      assert.equal(await world.reviewCount(), 4);
    } finally { await world.close(); }
  };
} else {
  console.log("SKIP required checks: set LAPSPAN_FOREGROUND_BASH, LAPSPAN_FOREGROUND_SHELL_CLOSURE and LAPSPAN_BWRAP");
}

const queue = Object.entries(scenarios).filter(([name]) => only.length === 0 || only.some((part) => name.includes(part)));
assert.ok(queue.length > 0, "No scenario matches.");
let failed = 0;
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let next = queue.shift(); next; next = queue.shift()) {
    const [name, scenario] = next;
    try {
      await scenario();
      console.log(`PASS ${name}`);
    } catch (error) {
      failed++;
      console.error(`FAIL ${name}\n${error.stack}`);
    }
  }
}));
process.exitCode = failed ? 1 : 0;
