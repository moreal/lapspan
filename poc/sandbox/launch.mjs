import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, realpath, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../..", import.meta.url));
const launcher = "/usr/bin/sandbox-exec";

function parseArgs(args) {
  const options = { runtimeDirs: [], runtimeFiles: [], timeoutMs: 120_000 };
  let index = 0;
  while (index < args.length && args[index] !== "--") {
    const option = args[index++];
    const value = args[index++];
    if (!value || value === "--") throw new Error(`Missing value for ${option}`);
    switch (option) {
      case "--artifact": {
        const digest = args[index++];
        if (options.artifact || !/^[a-f0-9]{64}$/.test(digest ?? "")) {
          throw new Error("Expected one artifact source and its lowercase SHA-256");
        }
        options.artifact = { source: resolve(value), digest };
        break;
      }
      case "--runtime-dir":
        options.runtimeDirs.push(value);
        break;
      case "--runtime-file":
        options.runtimeFiles.push(value);
        break;
      case "--sdk-dir":
        options.sdkDir = value;
        break;
      case "--timeout-ms":
        options.timeoutMs = Number(value);
        if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > 2_147_483_647) {
          throw new Error("Expected a supported positive timeout in milliseconds");
        }
        break;
      default:
        throw new Error(`Unknown option ${option}`);
    }
  }
  const [command, ...commandArgs] = args.slice(index + 1);
  if (!command || !isAbsolute(command)) {
    throw new Error("Expected -- followed by an absolute executable path");
  }
  return { ...options, command, commandArgs };
}

function contains(directory, path) {
  const child = relative(directory, path);
  return child === "" || (!isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep));
}

async function trustedDirectory(path, artifact) {
  const directory = await realpath(path);
  const home = await realpath(process.env.HOME || "/var/empty");
  const project = await realpath(projectRoot);
  if (!(await stat(directory)).isDirectory() || contains(directory, home) ||
      contains(directory, project) || (artifact && contains(directory, artifact))) {
    throw new Error(`Refusing overly broad runtime directory: ${directory}`);
  }
  return directory;
}

async function stageArtifact(directory, artifact) {
  let file;
  try {
    file = await open(artifact.source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await file.stat()).isFile()) throw new Error("expected a regular file");
  } catch (error) {
    await file?.close();
    throw new Error(`Invalid artifact source: ${error.message}`);
  }

  const bytes = await file.readFile().finally(() => file.close());
  if (createHash("sha256").update(bytes).digest("hex") !== artifact.digest) {
    throw new Error("Artifact SHA-256 mismatch");
  }
  const input = join(directory, "input");
  await writeFile(input, bytes, { flag: "wx", mode: 0o400 });
  return input;
}

function profile(command, work, input, runtimeDirs, runtimeFiles) {
  const literal = (path) => `(literal ${JSON.stringify(path)})`;
  const subpath = (path) => `(subpath ${JSON.stringify(path)})`;
  const ancestors = [work, command, ...runtimeDirs, ...runtimeFiles].map((path) => `(path-ancestors ${JSON.stringify(path)})`);
  const system = ["/System/Library", "/usr/lib", "/usr/share/icu", "/usr/share/zoneinfo"];
  const devices = ["/dev/null", "/dev/zero", "/dev/random", "/dev/urandom"];
  return [
    "(version 1)",
    "(deny default)",
    '(import "dyld-support.sb")',
    "(allow sysctl-read)",
    `(allow process-exec ${literal(command)})`,
    `(allow file-read* file-map-executable ${[...system, ...runtimeDirs].map(subpath).join(" ")} ${[command, ...runtimeFiles].map(literal).join(" ")})`,
    `(allow file-read* ${devices.map(literal).join(" ")})`,
    '(allow file-write-data (literal "/dev/null"))',
    `(allow file-read-metadata file-test-existence ${ancestors.join(" ")})`,
    `(allow file-read* file-write* ${subpath(work)})`,
    input && `(allow file-read* ${literal(input)})`,
  ].filter(Boolean).join("\n");
}

async function execute(command, commandArgs, work, policy, input, sdkDir, timeoutMs) {
  const env = { HOME: work, TMPDIR: work, PATH: "/usr/bin:/bin", LANG: "C" };
  if (input) env.PIKA_SANDBOX_INPUT = input;
  if (sdkDir) env.PI_SDK_DIR = sdkDir;
  const child = spawn(launcher, ["-p", policy, command, ...commandArgs], {
    cwd: work,
    detached: true,
    env,
    stdio: "inherit",
  });

  let forcedStatus;
  const terminate = (status) => {
    forcedStatus ??= status;
    if (!child.pid) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  };
  const interrupt = () => terminate(130);
  const stop = () => terminate(143);
  const timer = setTimeout(() => terminate(124), timeoutMs);
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", stop);

  try {
    return await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (status, signal) => {
        if (signal && !forcedStatus) {
          reject(new Error(`Sandbox command terminated by ${signal}`));
          return;
        }
        resolve(forcedStatus ?? status ?? 1);
      });
    });
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", stop);
  }
}

async function main(args) {
  if (process.platform !== "darwin") throw new Error("macOS sandbox is unavailable on this host");
  const options = parseArgs(args);
  const command = await realpath(options.command);
  const directory = await mkdtemp("/private/tmp/pika-sandbox-");
  try {
    const input = options.artifact && await stageArtifact(directory, options.artifact);
    const artifactPath = options.artifact && await realpath(options.artifact.source);
    const runtimeDirs = await Promise.all(options.runtimeDirs.map((path) => trustedDirectory(path, artifactPath)));
    const sdkDir = options.sdkDir && await trustedDirectory(options.sdkDir, artifactPath);
    if (sdkDir) runtimeDirs.push(sdkDir);
    const commandArgs = options.commandArgs.map((arg) => {
      if (arg !== "@PIKA_SANDBOX_INPUT@") return arg;
      if (!input) throw new Error("The artifact marker requires --artifact");
      return input;
    });
    const work = join(directory, "work");
    await mkdir(work, { mode: 0o700 });
    const runtimeFiles = await Promise.all(options.runtimeFiles.map(async (path) => {
      const resolved = await realpath(path);
      if (resolved === artifactPath || !(await stat(resolved)).isFile()) {
        throw new Error(`Expected a trusted runtime file: ${path}`);
      }
      return resolved;
    }));
    const policy = profile(command, work, input, runtimeDirs, runtimeFiles);
    return await execute(command, commandArgs, work, policy, input, sdkDir, options.timeoutMs);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(`pika sandbox: ${error.message}`);
  process.exitCode = 1;
}
