import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startFakeBoat } from "./fixtures/fake-boat.mjs";

const script = fileURLToPath(new URL("trial-external-agent.mjs", import.meta.url));
const boatToken = "boat_fixture_token_marker";
const keyToken = "management_fixture_token_marker";
const directory = await mkdtemp(join(tmpdir(), "lapspan-trial-check-"));
const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("LAPSPAN_")));
const complete = async ({ home, repo, nextMessage }) => {
  await writeFile(join(repo, "color.txt"), "blue\n");
  await nextMessage();
  await writeFile(join(repo, "note.txt"), "plum\n");
  await writeFile(join(home, "lapspan/result.json"), '{"status":"ready","summary":"Done."}');
};
const waiting = ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
const fake = await startFakeBoat({ agent: complete, boatToken, keyToken });

try {
  const files = { boat: join(directory, "boat-token"), keys: join(directory, "key-token") };
  await writeFile(files.boat, boatToken, { mode: 0o600 });
  await writeFile(files.keys, keyToken, { mode: 0o600 });
  const start = (args, env = {}) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "pipe"], env: { ...inherited,
      LAPSPAN_EXTERNAL_AGENT_BOAT_TOKEN_FILE: files.boat, LAPSPAN_EXTERNAL_AGENT_MODEL_KEY_ADMIN_TOKEN_FILE: files.keys,
      LAPSPAN_EXTERNAL_AGENT_ALLOW_LOOPBACK_HTTP: "1", LAPSPAN_TRIAL_BOAT_URL: fake.boatUrl, LAPSPAN_TRIAL_MODEL_KEYS_URL: fake.keysUrl, ...env } });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
    return { child, finished: once(child, "close").then(([code]) => ({ code, output })) };
  };
  const trial = (name, ...extra) => ["--model", "openrouter:fixture/model", "--output", join(directory, name), ...extra];
  const removed = () => assert.deepEqual([fake.liveSandboxes().length, fake.liveKeys().length], [0, 0]);

  const plan = await start(trial("plan")).finished;
  assert.equal(plan.code, 0, plan.output);
  assert.match(plan.output, /Nothing was called/);
  assert.equal(fake.calls.length, 0);
  await assert.rejects(access(join(directory, "plan")));
  const outside = await start(trial("outside", "--start-paid-session"), { LAPSPAN_EXTERNAL_AGENT_ALLOW_LOOPBACK_HTTP: "0" }).finished;
  assert.equal(outside.code, 2);
  assert.equal(fake.calls.length, 0);
  console.log("PASS nothing is called without the paid session option");

  const done = await start(trial("done", "--start-paid-session")).finished;
  assert.equal(done.code, 0, done.output);
  const report = JSON.parse(await readFile(join(directory, "done/report.json"), "utf8"));
  assert.ok(report.checks.length >= 9 && report.checks.every(({ result }) => result === "pass"), done.output);
  assert.equal(report.modelUsd, 0.42);
  removed();
  console.log("PASS a complete trial records each answer and removes the sandbox and the key");

  Object.assign(fake.options, { agent: waiting, refuseRunningDelete: true });
  const stopping = start(trial("stopped", "--start-paid-session"));
  while (!fake.calls.some(({ name }, index) => name === "POST /sandboxes/:id/steer" && index > 0 && fake.liveSandboxes().length)) await delay(20);
  stopping.child.kill("SIGINT");
  const stopped = await stopping.finished;
  assert.equal(stopped.code, 1, stopped.output);
  assert.match(stopped.output, /are removed/);
  removed();
  console.log("PASS an interrupted trial stops and removes its session");

  fake.fault("POST /sandboxes", { kind: "after" });
  const lost = await start(trial("lost", "--start-paid-session")).finished;
  assert.equal(lost.code, 1, lost.output);
  removed();
  console.log("PASS a lost creation response still removes the sandbox");

  const killing = start(trial("killed", "--start-paid-session"));
  while (!fake.liveSandboxes().length) await delay(20);
  await delay(100);
  killing.child.kill("SIGKILL");
  await killing.finished;
  assert.equal(fake.liveSandboxes().length, 1);
  const cleaned = await start(["--cleanup", join(directory, "killed")]).finished;
  assert.equal(cleaned.code, 0, cleaned.output);
  removed();
  console.log("PASS cleanup removes the session of a killed trial");

  const written = (await Promise.all((await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && !entry.name.endsWith("-token"))
    .map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")))).join("\n");
  const output = [plan, outside, done, stopped, lost, cleaned].map((run) => run.output).join("\n");
  for (const secret of [boatToken, keyToken, ...fake.secrets]) assert.ok(!written.includes(secret) && !output.includes(secret));
  console.log("PASS no credential is printed or saved");
} finally {
  await fake.close();
  await rm(directory, { recursive: true, force: true });
}
