import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { exchangeModelFrames } from "../pi-runtime/model-pipe.mjs";
import { InputVerificationError, sourceSnapshotLimit, stageInput } from "../sandbox/inputs.mjs";

const macLauncher = fileURLToPath(new URL("../sandbox/launch.mjs", import.meta.url));
const artifactPath = "/input/artifact";
const snapshotPath = "/input/source-snapshot";
const maxOutput = 256 * 1024;
const storePath = /^\/nix\/store\/[0-9a-z]{32}-[A-Za-z0-9+._?=-]+$/;
const resourceMaximums = { cpuPercent: 6_400, memoryBytes: Number.MAX_SAFE_INTEGER, maxProcesses: 65_535 };

function stringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && !item.includes("\0"));
}

function validateResources(resources, name, platform) {
  if (resources === undefined) return;
  if (platform !== "linux") throw new Error(`Device profile resources require Linux cgroup v2: ${name}`);
  if (resources === null || typeof resources !== "object" || Array.isArray(resources)) {
    throw new Error(`Invalid Device profile resources: ${name}`);
  }
  const fields = Object.entries(resources);
  if (!fields.length || fields.some(([key, value]) => !Object.hasOwn(resourceMaximums, key) ||
    !Number.isSafeInteger(value) || value < 1 || value > resourceMaximums[key])) {
    throw new Error(`Invalid Device profile resources: ${name}`);
  }
}

export async function loadProfiles(path, platform = process.platform) {
  const document = JSON.parse(await readFile(path, "utf8"));
  if (document === null || typeof document !== "object" || Array.isArray(document) || !Object.keys(document).length) {
    throw new Error("Device profiles must be a nonempty object");
  }
  const profiles = new Map();
  const supported = new Set(["argv", "timeoutMs", "runtimePathsFile", "runtimeDirs", "runtimeFiles", "modelBroker", "deviceTimings", "resources"]);
  for (const [name, value] of Object.entries(document)) {
    const { argv, timeoutMs = 120_000, runtimePathsFile, runtimeDirs = [], runtimeFiles = [],
      modelBroker = false, deviceTimings = false, resources } = value ?? {};
    if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(name) ||
        !stringArray(argv) || !argv.length || !isAbsolute(argv[0]) ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000 ||
        typeof modelBroker !== "boolean" || typeof deviceTimings !== "boolean") {
      throw new Error(`Invalid Device profile: ${name}`);
    }
    if (Object.keys(value).some((key) => !supported.has(key))) throw new Error(`Unsupported sandbox setting: ${name}`);
    validateResources(resources, name, platform);
    await access(argv[0]);
    if (platform === "linux") {
      if (!stringArray(runtimeDirs) || !stringArray(runtimeFiles) || runtimeDirs.length || runtimeFiles.length ||
          typeof runtimePathsFile !== "string" || !isAbsolute(runtimePathsFile)) {
        throw new Error(`Linux profile requires a Nix runtime closure: ${name}`);
      }
      const paths = await readStoreClosure(runtimePathsFile);
      if (!paths.some((path) => argv[0] === path || argv[0].startsWith(path + "/"))) {
        throw new Error(`Profile executable is outside its Nix runtime closure: ${name}`);
      }
      profiles.set(name, { argv, timeoutMs, paths, modelBroker, deviceTimings, ...(resources && { resources }) });
    } else {
      if (runtimePathsFile || !stringArray(runtimeDirs) || !runtimeDirs.every(isAbsolute) ||
          !stringArray(runtimeFiles) || !runtimeFiles.every(isAbsolute)) {
        throw new Error(`Invalid macOS runtime paths: ${name}`);
      }
      profiles.set(name, { argv, timeoutMs, runtimeDirs, runtimeFiles, modelBroker, deviceTimings });
    }
  }
  return profiles;
}

async function readStoreClosure(path) {
  const paths = (await readFile(path, "utf8")).trim().split("\n");
  if (paths.length > 500 || !paths.every((entry) => storePath.test(entry))) throw new Error("Invalid Nix runtime closure");
  return paths;
}

function linuxCommand(bwrap, profile, input, snapshot, resources) {
  const args = ["--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session",
    "--cap-drop", "ALL", "--clearenv", "--proc", "/proc", "--dev", "/dev",
    "--size", "67108864", "--tmpfs", "/work", "--chdir", "/work",
    "--setenv", "HOME", "/work", "--setenv", "TMPDIR", "/work", "--setenv", "LANG", "C",
    "--setenv", "PATH", profile.paths.map((path) => path + "/bin").join(":")];
  if (resources) args.push("--unshare-cgroup");
  for (const path of profile.paths) args.push("--ro-bind", path, path);
  if (input) args.push("--ro-bind", input.source, artifactPath, "--setenv", "PIKA_SANDBOX_INPUT", artifactPath);
  if (snapshot) args.push("--ro-bind", snapshot.source, snapshotPath, "--setenv", "PIKA_SANDBOX_SOURCE_SNAPSHOT", snapshotPath);
  return [bwrap, ...args, "--", ...profile.argv];
}

function macCommand(profile, input, snapshot) {
  const args = [macLauncher, "--cleanup-fd", "3", "--timeout-ms", String(profile.timeoutMs)];
  for (const path of profile.runtimeDirs) args.push("--runtime-dir", path);
  for (const path of profile.runtimeFiles) args.push("--runtime-file", path);
  if (input) args.push("--artifact", input.source, input.digest);
  if (snapshot) args.push("--source-snapshot", snapshot.source, snapshot.digest);
  return [process.execPath, ...args, "--", ...profile.argv];
}

export async function createSandbox(state, env = process.env, signal = new AbortController().signal, resources) {
  signal.throwIfAborted();
  if (resources && process.platform !== "linux") throw new Error("Device sandbox resources require Linux cgroup v2");
  let command;
  let probe;
  if (process.platform === "linux") {
    const bwrap = env.PIKA_BWRAP ?? "";
    const executable = env.PIKA_SANDBOX_PROBE ?? "";
    if (!isAbsolute(bwrap) || !isAbsolute(executable) || !env.PIKA_SANDBOX_PROBE_CLOSURE) {
      throw new Error("Linux requires bubblewrap and a Nix sandbox probe");
    }
    const paths = await readStoreClosure(env.PIKA_SANDBOX_PROBE_CLOSURE);
    command = (profile, input, snapshot) => linuxCommand(bwrap, profile, input, snapshot, resources);
    probe = { argv: [executable], paths, timeoutMs: 5_000 };
  } else if (process.platform === "darwin") {
    command = macCommand;
    probe = { argv: ["/usr/bin/true"], runtimeDirs: [], runtimeFiles: [], timeoutMs: 5_000 };
  } else {
    throw new Error("No Device sandbox is available on this host");
  }
  signal.throwIfAborted();
  function launch(argv, timeout, lifetime, probeOnly, model, confirmScopeCleanup) {
    const execute = (scoped) => runProcess(scoped, timeout, lifetime, probeOnly, model);
    return resources ? resources.run(argv, execute, lifetime, confirmScopeCleanup) : execute(argv);
  }
  const result = await launch(command(probe), probe.timeoutMs, signal, true);
  signal.throwIfAborted();
  if (result.status !== 0 || result.reason) {
    const details = result.stderr.trim() || result.reason || `exit ${result.status}`;
    throw new Error(`Device sandbox startup check failed (${details})`);
  }

  const scratch = join(state, "attempts");
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  return async (profile, input, signal, model, confirmCleanup, fetchSource) => {
    if (profile.resources && !resources) throw new Error("Device profile requires a bounded sandbox");
    const timings = {};
    let start = performance.now();
    function mark(phase) {
      const end = performance.now();
      timings[phase] = { startedAtMs: performance.timeOrigin + start, durationMs: end - start };
      start = end;
    }
    function resultWithTimings(result) {
      if (profile.deviceTimings) result.output.deviceTimings = timings;
      return result;
    }
    const bytes = decodeArtifact(input);
    mark("verify");
    if (!bytes) {
      confirmCleanup?.();
      return resultWithTimings(failed("invalid_input_artifact"));
    }
    const snapshotDigest = input.sourceSnapshotSha256;
    if (snapshotDigest !== undefined && (typeof snapshotDigest !== "string" || !/^[a-f0-9]{64}$/.test(snapshotDigest))) {
      confirmCleanup?.();
      return resultWithTimings(failed("invalid_source_snapshot"));
    }
    const directory = await mkdtemp(join(scratch, "work-"));
    let terminated = true;
    mark("prepare");
    try {
      const source = join(directory, "artifact");
      await writeFile(source, bytes, { flag: "wx", mode: 0o400 });
      const snapshot = snapshotDigest && { source: join(directory, "source-snapshot"), digest: snapshotDigest };
      if (snapshot) {
        const error = await transferSource(snapshot, fetchSource, signal);
        if (error) return resultWithTimings(failed(error));
      }
      mark("transfer");
      const invocation = model ? { ...profile, argv: [...profile.argv, "--model-broker"] } : profile;
      const argv = command(invocation, { source, digest: input.artifact.sha256 }, snapshot);
      signal.throwIfAborted();
      terminated = false;
      const result = await launch(argv, profile.timeoutMs, signal, false, model, () => { terminated = true; });
      if (!resources) terminated = result.terminated;
      signal.throwIfAborted();
      if (result.budgetDenial) {
        const { requiredNanoUsd } = result.budgetDenial;
        return resultWithTimings(requiredNanoUsd === null ? failed("model_budget_exceeded") : {
          state: "blocked", output: { reason: "model_budget_exceeded", requiredNanoUsd },
        });
      }
      if (result.reason) return resultWithTimings(failed(result.reason));
      if (result.status !== 0) return resultWithTimings(failed("sandbox_command_failed"));
      let output;
      try { output = JSON.parse(result.stdout); }
      catch { return resultWithTimings(failed("invalid_output")); }
      if (output === null || typeof output !== "object" || Array.isArray(output)) return resultWithTimings(failed("invalid_output"));
      delete output.modelRecovery;
      const recovery = model?.recovery?.();
      if (recovery) output.modelRecovery = recovery;
      return resultWithTimings({ state: "succeeded", output });
    } finally {
      await rm(directory, { force: true, recursive: true });
      if (terminated) confirmCleanup?.();
    }
  };
}

async function transferSource(snapshot, fetchSource, signal) {
  const transfer = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  try {
    const response = await fetchSource?.(snapshot.digest, transfer);
    if (!response?.ok || !response.body) {
      await response?.body?.cancel();
      return "source_snapshot_unavailable";
    }
    await stageInput(Readable.fromWeb(response.body), snapshot.source, snapshot.digest,
      { limit: sourceSnapshotLimit, signal: transfer });
  } catch (error) {
    signal.throwIfAborted();
    return error instanceof InputVerificationError ? "invalid_source_snapshot" : "source_snapshot_unavailable";
  }
}

function decodeArtifact(input) {
  const { content_base64: encoded, sha256 } = input?.artifact ?? {};
  if (typeof encoded !== "string" || encoded.length > 1_398_104 || typeof sha256 !== "string") return null;
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length > 1024 * 1024 || bytes.toString("base64") !== encoded ||
      createHash("sha256").update(bytes).digest("hex") !== sha256) return null;
  return bytes;
}

function failed(reason) {
  return { state: "failed", output: { reason } };
}

async function runProcess([executable, ...args], timeoutMs, signal, probe = false, model) {
  const mac = process.platform === "darwin";
  const child = spawn(executable, args, {
    cwd: dirname(executable), env: { LANG: "C" }, detached: true,
    stdio: [model ? "pipe" : "ignore", "pipe", probe ? "pipe" : "ignore", mac ? "pipe" : "ignore"],
  });
  const chunks = [];
  let outputSize = 0;
  let stderr = "";
  let cleanupReceipt = "";
  let reason;
  let hardStop;
  let budgetDenial;
  const modelLifetime = model && new AbortController();
  function killGroup(signalName) {
    if (!child.pid) return;
    try { process.kill(-child.pid, signalName); }
    catch (error) { if (error.code !== "ESRCH") child.kill(signalName); }
  }
  function stop(cause) {
    if (reason) return;
    reason = cause;
    modelLifetime?.abort();
    killGroup("SIGTERM");
    hardStop = setTimeout(() => killGroup("SIGKILL"), 500);
  }
  const abort = () => stop("cancelled");
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  const timer = setTimeout(() => stop("sandbox_timeout"), timeoutMs);
  child.stdin?.on("error", () => {});
  const modelOutput = model && exchangeModelFrames(child, model, modelLifetime.signal, maxOutput, (requiredNanoUsd) => {
    budgetDenial = { requiredNanoUsd };
  }).then((output) => {
    if (budgetDenial) stop("model_budget_exceeded");
    return output;
  }, () => {
    stop(budgetDenial ? "model_budget_exceeded" : "invalid_model_protocol");
    return { stdout: "" };
  });
  if (!model) child.stdout.on("data", (chunk) => {
    outputSize += chunk.length;
    if (outputSize > maxOutput) stop("output_limit");
    else chunks.push(chunk);
  });
  child.stderr?.on("data", (chunk) => { stderr = (stderr + chunk).slice(0, 2048); });
  child.stdio[3]?.on("data", (chunk) => { cleanupReceipt = (cleanupReceipt + chunk).slice(0, 2); });
  try {
    const { status, exitSignal } = await new Promise((resolve) => {
      child.once("error", () => { reason ??= "sandbox_unavailable"; });
      child.once("exit", (_status, exitSignal) => {
        if (mac && exitSignal) {
          for (const stream of child.stdio) stream?.destroy();
        }
      });
      child.once("close", (status, exitSignal) => {
        modelLifetime?.abort();
        resolve({ status, exitSignal });
      });
    });
    const confirmedByLauncher = !exitSignal && cleanupReceipt === "1";
    const terminated = !child.pid || !mac || confirmedByLauncher;
    const output = modelOutput && !signal.aborted ? await modelOutput : { stdout: Buffer.concat(chunks).toString("utf8") };
    return { status, reason, stderr, budgetDenial, terminated, ...output };
  } finally {
    clearTimeout(timer);
    clearTimeout(hardStop);
    modelLifetime?.abort();
    signal.removeEventListener("abort", abort);
  }
}
