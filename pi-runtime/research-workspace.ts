import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { createProjectTrajectory } from "./project-trajectory.ts";
import { isRecord } from "./review.ts";
import { loadSourceSnapshot } from "./source-snapshot.ts";

type Check = { exitCode: number; output: string };
const documentLimit = 48 * 1024;
const evidenceLimit = 4096;

function validCommand(value: unknown): value is [string, ...string[]] {
  return Array.isArray(value) && value.length > 0 && value.length <= 32 &&
    value.every((argument) => typeof argument === "string" && !argument.includes("\0") && Buffer.byteLength(argument) <= 4096) &&
    isAbsolute(value[0]);
}

export function researchCommands(value: unknown) {
  if (!isRecord(value) || Object.keys(value).length !== 2 || !validCommand(value.build) || !validCommand(value.test)) {
    throw new Error("Invalid authorized research repository commands");
  }
  return { build: value.build, test: value.test };
}

export async function loadResearchDocument(value: unknown, staged: string | undefined, digest: string | undefined) {
  if (digest === undefined && value === undefined && staged === undefined) return;
  if (!digest || !staged || !isAbsolute(staged) || !isRecord(value) || Object.keys(value).length !== 1 || typeof value.url !== "string") {
    throw new Error("Missing or unexpected pinned research document");
  }
  const url = URL.parse(value.url);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("Invalid research document URL");
  const file = await open(staged, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > documentLimit) throw new Error("Invalid pinned research document size");
    const bytes = await file.readFile();
    if (bytes.length > documentLimit || createHash("sha256").update(bytes).digest("hex") !== digest) {
      throw new Error("Pinned research document digest mismatch");
    }
    return { url: url.href, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), digest };
  } finally {
    await file.close();
  }
}

function outputPreview(buffers: Buffer[]) {
  const { preview } = createProjectTrajectory(true);
  const lines = Buffer.concat(buffers).toString("utf8").replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\u007f-\u009f]/g, "").split("\n");
  const retained: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    const sanitized = preview(line);
    if (!sanitized) continue;
    bytes += Buffer.byteLength(sanitized) + Number(retained.length > 0);
    if (bytes > evidenceLimit) break;
    retained.push(sanitized);
  }
  return retained.join("\n");
}

function runCheck([executable, ...args]: [string, ...string[]], root: string, privateHome: string,
  timeoutMs: number, path?: string): Promise<Check> {
  const child = spawn(executable, args, { cwd: root, detached: true, stdio: ["ignore", "pipe", "pipe"],
    env: { HOME: privateHome, TMPDIR: privateHome, LANG: "C", ...(path && { PATH: path }) } });
  const buffers: Buffer[] = [];
  let bytes = 0;
  let timedOut = false;
  const killGroup = () => {
    if (child.pid === undefined) return;
    try { process.kill(-child.pid, "SIGKILL"); }
    catch (error) { if (!isRecord(error) || error.code !== "ESRCH") child.kill("SIGKILL"); }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup();
    child.stdout.destroy();
    child.stderr.destroy();
  }, timeoutMs);
  const capture = (data: Buffer) => {
    const length = Math.min(data.length, evidenceLimit * 2 - bytes);
    if (length <= 0) return;
    bytes += length;
    buffers.push(data.subarray(0, length));
  };
  return new Promise((accept, reject) => {
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    child.once("error", () => {
      clearTimeout(timer);
      reject(new Error("Could not start an approved research repository check"));
    });
    child.once("exit", killGroup);
    child.once("close", (code) => {
      clearTimeout(timer);
      accept({ exitCode: timedOut ? 124 : code ?? 128, output: outputPreview(buffers) });
    });
  });
}

export async function openResearchWorkspace(staged: string, digest: string, revision: string) {
  const snapshot = await loadSourceSnapshot(staged, digest, revision);
  const directory = await mkdtemp(join(tmpdir(), "lapspan-research-"));
  try {
    const root = join(directory, "source");
    const checkHome = join(directory, "home");
    await mkdir(root, { mode: 0o700 });
    await mkdir(checkHome, { mode: 0o700 });
    await snapshot.materialize(root);
    return {
      root,
      list(cursor: number) { return snapshot.list(cursor, 8192); },
      async path(input: string, writable: boolean) {
        input = input.replace(/^\.\//, "");
        const parts = input.split("/");
        if (!input || isAbsolute(input) || /[\\\x00-\x1f\x7f]/.test(input) ||
            parts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git" || part.startsWith("~"))) {
          throw new Error("Use a relative path inside the frozen research checkout");
        }
        if (writable) {
          let ancestor = root;
          for (const part of parts) {
            ancestor = join(ancestor, part);
            const metadata = await lstat(ancestor).catch((error) => {
              if (error.code !== "ENOENT") throw error;
            });
            if (!metadata) break;
            if (metadata.isSymbolicLink()) throw new Error("Research edits require a regular checkout path");
          }
        } else {
          const path = await realpath(join(root, input));
          const local = relative(await realpath(root), path);
          if (local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local)) throw new Error("Read escaped the frozen research checkout");
          return path;
        }
        return join(root, input);
      },
      async check(command: [string, ...string[]], timeoutMs: number) {
        return await runCheck(command, root, checkHome, timeoutMs, process.env.PATH);
      },
      async dispose() { await rm(directory, { recursive: true, force: true }); },
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
