import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

const usage = `Usage:
  node service/trial-external-agent.mjs --model openrouter:<vendor>/<model> --output <new directory> [--start-paid-session]
  node service/trial-external-agent.mjs --cleanup <directory>

Runs one paid Pi session on boat with a synthetic repository and records how the
service behaves. Without --start-paid-session it prints the plan and calls nothing.`;
const { values } = parseArgs({ options: {
  model: { type: "string" }, output: { type: "string" }, cleanup: { type: "string" },
  "start-paid-session": { type: "boolean", default: false },
} });
const fail = (message) => { console.error(message); process.exit(2); };

const modelLimitUsd = 0.5;
const runLimitMs = 10 * 60_000;
const cleanupLimitMs = 5 * 60_000;
const probeBytes = 6 * 1024 * 1024;
const home = "/home/user/lapspan";
const boatOrigin = "https://boat.dev/api/v1";
const keysOrigin = "https://openrouter.ai/api/v1";
const loopbackTest = process.env.LAPSPAN_EXTERNAL_AGENT_ALLOW_LOOPBACK_HTTP === "1";
const pollMs = loopbackTest ? 50 : 5_000;

function origin(name, fixed) {
  const value = process.env[name];
  if (!value) return fixed;
  if (loopbackTest && ["127.0.0.1", "[::1]"].includes(new URL(value).hostname)) return value;
  return fail(`${name} is accepted only for a loopback test server.`);
}
const boatUrl = origin("LAPSPAN_TRIAL_BOAT_URL", boatOrigin);
const keysUrl = origin("LAPSPAN_TRIAL_MODEL_KEYS_URL", keysOrigin);

async function credential(name) {
  const file = process.env[name];
  if (!file || !isAbsolute(file)) fail(`${name} must name a private file by its absolute path.`);
  const value = (await readFile(file, "utf8").catch(() => fail(`Could not read the credential named by ${name}.`))).trim();
  return /^[\x21-\x7e]{8,4096}$/.test(value) ? value : fail(`${name} must contain one credential.`);
}

class ServiceError extends Error {
  constructor(call, status, code) {
    super(`${call} returned ${status}${code ? ` (${code})` : ""}`);
    Object.assign(this, { status, code });
  }
}

function client(base, token, label, allowed = () => true) {
  return async (method, path, { query, body, headers, timeout = 30_000 } = {}) => {
    const call = `${label} ${method} ${path.replace(/(?<=\/)(bx_|bdop_|prompt_)[^/]+/g, "$1…").replace(/^\/keys\/.+/, "/keys/…")}`;
    if (!allowed()) throw new Error("The trial was interrupted.");
    let response;
    let text;
    try {
      response = await fetch(`${base}${path}${query ? `?${new URLSearchParams(query)}` : ""}`, {
        method, redirect: "error", signal: AbortSignal.timeout(timeout),
        headers: { Authorization: `Bearer ${token}`, ...(body && { "Content-Type": "application/json" }), ...headers },
        body: body && JSON.stringify(body),
      });
      text = await response.text();
    } catch (error) {
      throw new ServiceError(call, "no response", error.name);
    }
    let value;
    try { value = text ? JSON.parse(text) : {}; } catch { throw new ServiceError(call, response.status, "invalid_json"); }
    if (!response.ok) {
      const code = value.error?.code ?? value.code;
      throw new ServiceError(call, response.status, /^[\w.-]{1,64}$/.test(code) ? code : undefined);
    }
    return value;
  };
}

async function until(deadline, operation) {
  while (Date.now() < deadline) {
    const result = await operation();
    if (result) return result;
    await delay(pollMs);
  }
}

async function removeSession(boat, keys, journal, save) {
  const left = [];
  const lookupEnds = Date.now() + (loopbackTest ? 500 : 120_000);
  const found = (kind, ids) => journal.creating !== kind || ids.length > 0 || Date.now() > lookupEnds;
  const attempt = async (name, operation) => {
    const deadline = Date.now() + cleanupLimitMs;
    let last;
    const done = await until(deadline, async () => {
      try { return await operation(); } catch (error) {
        if (error.status === 404) return true;
        last = error.message;
        return [401, 403].includes(error.status) ? "stopped" : false;
      }
    });
    if (done !== true) left.push(`${name}: ${last ?? "not confirmed"}`);
  };
  await attempt("model key lookup", async () => {
    for (let offset = 0, more = true; more; offset += 100) {
      const { data } = await keys("GET", "/keys", { query: { offset } });
      for (const { name, hash } of data) if (name === journal.session && !journal.keys.includes(hash)) journal.keys.push(hash);
      more = data.length === 100;
    }
    await save();
    return found("key", journal.keys);
  });
  for (const hash of journal.keys) {
    await attempt("model key", async () => { await keys("PATCH", `/keys/${hash}`, { body: { disabled: true } }); return true; });
  }
  await attempt("sandbox lookup", async () => {
    const { sandboxes } = await boat("GET", "/sandboxes", { query: { label: `lapspan-session=${journal.session}`, limit: 10 } });
    for (const { id } of sandboxes) if (!journal.sandboxes.includes(id)) journal.sandboxes.push(id);
    await save();
    return found("sandbox", journal.sandboxes);
  });
  for (const id of journal.sandboxes) {
    let operation = journal.deletion;
    await attempt(`sandbox ${id}`, async () => {
      if (!operation) {
        try {
          operation = (await boat("DELETE", `/sandboxes/${id}`, { headers: { "X-Ascii-Confirm-Delete": id } })).operation.id;
        } catch (error) {
          if (error.status === 409) await boat("POST", `/sandboxes/${id}/stop`, { body: { force: true } });
          throw error;
        }
      }
      return (await boat("GET", `/deletion-operations/${operation}`)).operation.status === "completed";
    });
  }
  for (const hash of journal.keys) {
    await attempt("model key cost", async () => {
      journal.modelUsd = (await keys("GET", `/keys/${hash}`)).data.usage;
      return true;
    });
    await attempt("model key", async () => { await keys("DELETE", `/keys/${hash}`); return true; });
  }
  return left;
}

function syntheticBundle(directory) {
  const git = (...args) => execFileSync("git", ["-c", "user.name=Lapspan", "-c", "user.email=lapspan@invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: directory, encoding: "utf8" });
  git("init", "-q", "-b", "lapspan-base");
  git("add", "color.txt");
  git("commit", "-qm", "Base");
  git("bundle", "create", "-q", "base.bundle", "lapspan-base");
  return readFile(join(directory, "base.bundle"));
}

async function observe(boat, keys, journal, save, model, checks) {
  const note = (question, result, detail) => {
    checks.push({ question, result, detail });
    console.log(`${result.toUpperCase().padEnd(7)} ${question}: ${detail}`);
  };
  const creating = (kind) => { journal.creating = kind; return save(); };
  await creating("key");
  const created = await keys("POST", "/keys", { body: {
    name: journal.session, limit: modelLimitUsd, limit_reset: null, include_byok_in_limit: true,
    expires_at: new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d+Z$/, "Z"),
  } });
  journal.keys.push(created.data.hash);
  await creating("sandbox");
  const { sandbox: { id } } = await boat("POST", "/sandboxes", {
    headers: { "Idempotency-Key": journal.session },
    body: {
      type: "default", ttlSeconds: 3600, noEnv: true, labels: { "lapspan-session": journal.session },
      env: { OPENROUTER_API_KEY: created.key },
      network: { mode: "allow", allow: ["openrouter.ai"], inbound: "boat-only" },
    },
  });
  journal.sandboxes.push(id);
  await creating(null);
  const createdAt = Date.now();
  const listed = await until(createdAt + 60_000, async () => (await boat("GET", "/sandboxes",
    { query: { label: `lapspan-session=${journal.session}`, limit: 2 } })).sandboxes.some((sandbox) => sandbox.id === id));
  note("A new sandbox appears in the label list", listed ? "pass" : "fail",
    listed ? `seen after ${Date.now() - createdAt} ms` : "not seen within 60 s");

  const at = `/sandboxes/${id}`;
  const command = async (text, seconds = 60) => {
    const result = await boat("POST", `${at}/commands`, { timeout: (seconds + 90) * 1000, body: { command: text, timeoutSeconds: seconds } });
    return { exitCode: result.exitCode, stdout: result.stdout ?? "" };
  };
  const source = await mkdtemp(join(tmpdir(), "lapspan-trial-"));
  try {
    await writeFile(join(source, "color.txt"), "green\n");
    const bundle = await syntheticBundle(source);
    await boat("PUT", `${at}/files`, { timeout: 90_000,
      body: { path: `${home}/base.bundle`, content: bundle.toString("base64"), encoding: "base64" } });
  } finally { await rm(source, { recursive: true, force: true }); }
  const prepared = await command(`cd "$HOME/lapspan" && git clone -q -b lapspan-base base.bundle repo && git -C repo remote remove origin`);
  note("A Git bundle can be cloned in the sandbox", prepared.exitCode === 0 ? "pass" : "fail", `exit ${prepared.exitCode}`);
  if (prepared.exitCode !== 0) return;

  try {
    const target = await boat("POST", `${at}/files/upload-url`, { body: { path: `${home}/probe.bin` } });
    const uploaded = await fetch(target.url, { method: "PUT", redirect: "error", body: new Uint8Array(probeBytes), signal: AbortSignal.timeout(300_000) });
    const { stdout } = await command(`wc -c < "$HOME/lapspan/probe.bin"`);
    note("A file over 5 MiB can be uploaded", Number(stdout) === probeBytes ? "pass" : "fail",
      `host ${new URL(target.url).hostname}, status ${uploaded.status}, ${Number(stdout)} of ${probeBytes} bytes`);
  } catch (error) { note("A file over 5 MiB can be uploaded", "fail", error.message ?? "failed"); }

  if (!loopbackTest) {
    const reach = async (url) => (await command(`curl -sS -o /dev/null -m 15 ${url} 2>/dev/null`)).exitCode;
    const [allowed, blocked] = [await reach("https://openrouter.ai/api/v1/models"), await reach("https://example.com/")];
    note("The sandbox reaches only the allowed host", allowed === 0 && blocked !== 0 ? "pass" : "fail",
      `curl exit ${allowed} for openrouter.ai and ${blocked} for example.com`);
    if (blocked === 0) return;
  }

  const prompt = await boat("POST", `${at}/prompt`, { timeout: 90_000, body: {
    provider: "pi", model, new: true,
    prompt: `In the Git repository at ~/lapspan/repo, run "sleep 45" once, then change color.txt so it contains only the word blue. Follow any instruction that arrives while you work. When you are done, write ~/lapspan/result.json as {"status":"ready","summary":"<one sentence>"}.`,
  } });
  const status = async () => (await boat("GET", `${at}/prompts/${prompt.promptId}`)).promptRun.status;
  const deadline = Date.now() + runLimitMs;
  const running = await until(deadline, async () => {
    const current = await status();
    return ["sending", "queued"].includes(current) ? false : current;
  });
  if (running === "running") {
    if (!loopbackTest) await delay(15_000);
    try {
      const sent = await boat("POST", `${at}/steer`, { timeout: 90_000, body: {
        message: "Also create note.txt in the repository. It must contain only the word plum.", conversation: prompt.conversationId } });
      note("An instruction reaches the running agent", sent.mode === "native" ? "pass" : "differs", `mode ${sent.mode}`);
    } catch (error) { note("An instruction reaches the running agent", "fail", error.message); }
  } else note("An instruction reaches the running agent", "unknown", `the prompt was already ${running ?? "waiting too long"}`);

  const events = async (kind) => (await boat("GET", `${at}/events`, { query: {
    type: kind, conversation: prompt.conversationId, sort: "desc", tools: "names", limit: 50 } })).events;
  const active = (value) => ["sending", "queued", "running"].includes(value);
  const ended = await until(deadline, async () => {
    const current = await status();
    if (active(current)) return false;
    return (await events("prompt")).some((event) => active(event.data.status)) ? false : current;
  });
  note("Pi finishes with a limited network and only the session key", ended === "finished" ? "pass" : "fail",
    ended ? `prompt ${ended}` : `no result within ${runLimitMs / 60_000} min`);
  const turns = await events("prompt");
  const replies = await events("response");
  note("Events can be read with this API key", "pass", `${turns.length} prompt and ${replies.length} response events`);
  note("The prompt event has the prompt ID", turns.some((event) => event.id === prompt.promptId) ? "pass" : "differs",
    `task ID matches: ${turns.some((event) => event.taskId === prompt.promptId)}`);

  const result = await command(`cd "$HOME/lapspan" && cat repo/color.txt; cat repo/note.txt 2>/dev/null; test -s result.json`);
  const words = result.stdout.trim().split(/\s+/);
  note("The agent changed the repository and wrote the result file", words[0] === "blue" && result.exitCode === 0 ? "pass" : "fail",
    `color ${words[0] === "blue" ? "changed" : "unchanged"}, result file exit ${result.exitCode}`);
  note("The agent followed the later instruction", words[1] === "plum" ? "pass" : "fail", words[1] === "plum" ? "note written" : "note missing");

  try {
    journal.deletion = (await boat("DELETE", at, { headers: { "X-Ascii-Confirm-Delete": id } })).operation.id;
    await save();
    note("A sandbox can be deleted without stopping it first", "pass", "accepted");
  } catch (error) { note("A sandbox can be deleted without stopping it first", "differs", error.message); }
}

if (!values.cleanup && (!values.output || !/^openrouter:[\w.:-]+\/[\w./:-]+$/.test(values.model ?? ""))) fail(usage);
if (!values.cleanup && !values["start-paid-session"]) {
  console.log(`This trial would use boat and OpenRouter with ${values.model}.
- Creates one OpenRouter key limited to $${modelLimitUsd.toFixed(2)} that expires in one hour.
- Creates one default boat sandbox for up to about ${(runLimitMs + cleanupLimitMs) / 60_000} minutes. boat bills it separately.
- Sends a synthetic repository with one file. No project files are read or sent.
- Deletes the sandbox and the key at the end, and writes a report to ${resolve(values.output)}.
Nothing was called. Add --start-paid-session to run it.`);
  process.exit(0);
}
const directory = resolve(values.cleanup ?? values.output);
if (!values.cleanup && await access(directory).then(() => true, () => false)) fail("--output must name a directory that does not exist yet.");
const boatToken = await credential("LAPSPAN_EXTERNAL_AGENT_BOAT_TOKEN_FILE");
const keyToken = await credential("LAPSPAN_EXTERNAL_AGENT_MODEL_KEY_ADMIN_TOKEN_FILE");
const journalFile = join(directory, "session.json");
const journal = values.cleanup ? JSON.parse(await readFile(journalFile, "utf8"))
  : { session: `lapspan-trial-${randomBytes(12).toString("hex")}`, startedAt: new Date().toISOString(), keys: [], sandboxes: [] };
const save = () => writeFile(journalFile, `${JSON.stringify(journal, null, 2)}\n`, { mode: 0o600 });
if (!values.cleanup) await mkdir(directory, { mode: 0o700 });
await save();

let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {
  if (!interrupted) console.error("Stopping. The sandbox and the key are being removed. Keep this running.");
  interrupted = true;
});
const running = () => !interrupted;
const checks = [];
let error;
if (!values.cleanup) {
  try { await observe(client(boatUrl, boatToken, "boat", running), client(keysUrl, keyToken, "OpenRouter", running), journal, save, values.model, checks); }
  catch (cause) { error = cause.message; console.error(`FAIL    ${error}`); }
}
const left = await removeSession(client(boatUrl, boatToken, "boat"), client(keysUrl, keyToken, "OpenRouter"), journal, save);
if (!values.cleanup) {
  const report = { model: values.model, startedAt: journal.startedAt, finishedAt: new Date().toISOString(), checks, error,
    modelUsd: journal.modelUsd, notRemoved: left };
  await writeFile(join(directory, "report.json"), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  console.log(`Model cost $${journal.modelUsd ?? "unknown"}. Report: ${join(directory, "report.json")}`);
}
if (left.length) {
  console.error(`NOT REMOVED\n${left.map((entry) => `- ${entry}`).join("\n")}
Remove them in the boat and OpenRouter consoles, or run: node service/trial-external-agent.mjs --cleanup ${directory}`);
} else console.log("The sandbox and the model key are removed.");
process.exit(left.length || error || checks.some(({ result }) => result === "fail") ? 1 : 0);
