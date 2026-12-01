import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createSandbox, loadProfiles } from "./sandbox.mjs";

const runFile = promisify(execFile);
const defaultExecutable = process.execPath;
const candidate = process.env.PIKA_SANDBOX_PROBE ?? process.execPath;
const nixClosure = /^\/nix\/store\/[a-z0-9]{32}-[^/]+/.exec(candidate)?.[0];
const declaredClosure = "/nix/store/0123456789abcdefghijklmnopqrstuv-test-runtime";

async function temporary(context) {
  const path = await mkdtemp(join(tmpdir(), "pika-device-resources-"));
  context.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("Device rejects malformed resource profiles before opening a runtime", async (context) => {
  const path = join(await temporary(context), "profiles.json");
  for (const resources of [
    null, {}, [], "cpu", { cpuPercent: 0 }, { cpuPercent: 6_401 }, { cpuPercent: 1.5 },
    { memoryBytes: 0 }, { memoryBytes: Number.MAX_SAFE_INTEGER + 1 }, { memoryBytes: "1024" },
    { maxProcesses: 0 }, { maxProcesses: 65_536 }, { maxProcesses: null }, { unsupported: 1 },
  ]) {
    await writeFile(path, JSON.stringify({ review: { argv: ["/not/an/executable"], resources } }));
    await assert.rejects(loadProfiles(path, "linux"), /Invalid Device profile resources: review/);
  }
  const valid = { cpuPercent: 100, memoryBytes: 268_435_456, maxProcesses: 8 };
  await writeFile(path, JSON.stringify({ review: { argv: ["/not/an/executable"], resources: valid } }));
  await assert.rejects(loadProfiles(path, "darwin"), /resources require Linux cgroup v2: review/);
});

test("profiles without resource limits retain their existing configuration shape", async (context) => {
  const path = join(await temporary(context), "profiles.json");
  await writeFile(path, JSON.stringify({ review: { argv: [defaultExecutable] } }));
  const profile = (await loadProfiles(path, "darwin")).get("review");
  assert.deepEqual(profile, {
    argv: [defaultExecutable], timeoutMs: 120_000, runtimeDirs: [], runtimeFiles: [], modelBroker: false, deviceTimings: false,
  });
});

test("valid Linux resource profiles are parsed and keep the exact limits", { skip: !nixClosure }, async (context) => {
  const directory = await temporary(context);
  const path = join(directory, "profiles.json");
  const runtimePathsFile = join(directory, "store-paths");
  const resources = { cpuPercent: 6400, memoryBytes: Number.MAX_SAFE_INTEGER, maxProcesses: 65535 };
  await writeFile(runtimePathsFile, nixClosure + "\n");
  await writeFile(path, JSON.stringify({ review: { argv: [candidate], runtimePathsFile, resources } }));
  const profile = (await loadProfiles(path, "linux")).get("review");
  assert.deepEqual(profile.resources, resources);
  assert.deepEqual(profile.paths, [nixClosure]);
});

test("invalid bounded profiles stop the Device before it saves an identity or enrolls", async (context) => {
  const directory = await temporary(context);
  const state = join(directory, "state");
  const profiles = join(directory, "profiles.json");
  await writeFile(profiles, JSON.stringify({ review: { argv: [defaultExecutable], resources: {} } }));
  const daemon = fileURLToPath(new URL("./daemon.mjs", import.meta.url));
  const env = {
    ...process.env,
    PIKA_CENTRAL_URL: "https://device-startup.invalid",
    PIKA_DEVICE_ID: "device-resource-fixture",
    PIKA_DEVICE_CAPACITY: "1",
    STATE_DIRECTORY: state,
    PIKA_DEVICE_PROFILES_FILE: profiles,
  };
  await assert.rejects(runFile(process.execPath, [daemon], { env, timeout: 5_000 }), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /Device profile resources(?:: review| require Linux cgroup v2: review)/);
    return true;
  });
  await assert.rejects(readFile(join(state, "identity.json")), { code: "ENOENT" });
  await assert.rejects(readFile(join(state, "enrolled")), { code: "ENOENT" });
});

test("bounded attempts acknowledge canceled lease cleanup only after scoped termination", {
  skip: process.platform !== "linux",
}, async (context) => {
  const directory = await temporary(context);
  const probePaths = join(directory, "store-paths");
  const probe = declaredClosure + "/bin/true";
  await writeFile(probePaths, declaredClosure + "\n");
  const env = { PIKA_BWRAP: "/bin/bwrap", PIKA_SANDBOX_PROBE: probe, PIKA_SANDBOX_PROBE_CLOSURE: probePaths };
  const profile = { argv: [probe], paths: [declaredClosure], timeoutMs: 5_000, resources: { maxProcesses: 8 } };
  const payload = Buffer.from("test");
  const input = { artifact: {
    content_base64: payload.toString("base64"), sha256: createHash("sha256").update(payload).digest("hex"),
  } };
  for (const proved of [true, false]) {
    const lease = new AbortController();
    let started;
    const executing = new Promise((resolve) => { started = resolve; });
    let confirmed = false;
    let acknowledged = 0;
    const isolation = {
      async run(argv, _execute, signal, confirmCleanup) {
        assert.equal(argv[0], env.PIKA_BWRAP);
        assert.ok(argv.includes("--unshare-cgroup"));
        if (!confirmCleanup) return { status: 0, stderr: "" };
        started();
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        if (proved) {
          confirmed = true;
          confirmCleanup();
        }
        throw signal.reason;
      },
    };
    const sandbox = await createSandbox(directory, env, new AbortController().signal, isolation);
    const outcome = assert.rejects(sandbox(profile, input, lease.signal, undefined, () => {
      assert.ok(confirmed);
      acknowledged++;
    }), { name: "AbortError" });
    await executing;
    lease.abort();
    await outcome;
    assert.equal(acknowledged, Number(proved));
    assert.deepEqual(await readdir(join(directory, "attempts")), []);
  }
});
