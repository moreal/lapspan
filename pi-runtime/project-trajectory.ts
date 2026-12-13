import { constants, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { isRecord } from "./review.ts";

type State = "succeeded" | "failed" | "cancelled";
export type ProjectTrajectoryEvent = {
  kind: "tool" | "decision" | "context" | "compaction" | "recovery";
  startedAtMs: number;
  finishedAtMs: number;
  state: State;
  name?: string;
  input?: string;
  output?: string;
  diff?: string;
  reason?: string;
  nextAction?: string;
  contextTokens?: number;
  contextWindow?: number;
  beforeTokens?: number;
  afterTokens?: number;
};
type Event = Omit<ProjectTrajectoryEvent, "startedAtMs" | "finishedAtMs" | "state">;
type Completion = Partial<Omit<Event, "kind">>;

const maxEvents = 32;
const maxEventsBytes = 24 * 1024;
const maxPreviewInput = 64 * 1024;
const maxWriteDiffBytes = 16 * 1024;
const sensitiveName = /(?:^|[/\\.\s_-])(?:env|aws|netrc|npmrc|pypirc|git-credentials|ssh|kube|secrets?|credentials?|tokens?|jwt|api[-_ ]?keys?|pass(?:word|phrase|wd)s?|auth|shadow|id_(?:rsa|dsa|ecdsa|ed25519)|pem|key|pfx|p12|jks)(?=[/\\.\s_-]|$)/i;
const sensitiveText = [
  /-----BEGIN [^-\r\n]*PRIVATE KEY-----|\b(?:basic|bearer)\s+[a-z0-9_.=-]{8,}/i,
  /(?:[a-z0-9_-]*(?:secret|token|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|credential|authorization|cookie|signature)[a-z0-9_-]*)\s*["'`]?\s*[:=]\s*\S/i,
  /\b(?:sk-(?:proj-)?[a-z0-9_-]{8,}|(?:gh[pousr]_|github_pat_|xox[baprs]-|ya29\.|AIza)[a-z0-9_-]{8,}|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,})\b/i,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/]+@/i,
];

export function count(value: number | null | undefined) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function createProjectTrajectory(content: boolean) {
  const events: ProjectTrajectoryEvent[] = [];
  let truncated = false;
  const secrets = content ? Object.entries(process.env).flatMap(([name, value]) =>
    sensitiveName.test(name) && value && value.length >= 4 ? [value] : []) : [];

  function preview(value: unknown): string | undefined {
    if (!content || typeof value !== "string" || value.length > maxPreviewInput) return;
    const text = value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").toWellFormed().trim();
    if (!text || sensitiveText.some((pattern) => pattern.test(text)) || secrets.some((secret) => text.includes(secret))) return;
    const chars = Array.from(text);
    return chars.length > 512 ? chars.slice(0, 511).join("") + "…" : text;
  }

  function begin(event: Event, startedAtMs = Date.now()) {
    if (events.length >= maxEvents) {
      truncated = true;
      return;
    }
    const entry: ProjectTrajectoryEvent = { ...event, startedAtMs, finishedAtMs: startedAtMs, state: "cancelled" };
    events.push(entry);
    return (state: State, completion: Completion = {}, finishedAtMs = Date.now()) => {
      Object.assign(entry, completion, { state, finishedAtMs: Math.max(startedAtMs, finishedAtMs) });
    };
  }

  function snapshot() {
    const retained: ProjectTrajectoryEvent[] = [];
    let bytes = 2;
    for (const event of events.toSorted((a, b) => a.startedAtMs - b.startedAtMs)) {
      bytes += Buffer.byteLength(JSON.stringify(event)) + Number(retained.length > 0);
      if (bytes > maxEventsBytes) {
        truncated = true;
        break;
      }
      retained.push(event);
    }
    return {
      ...(retained.length > 0 && { trajectoryEvents: retained }),
      ...(truncated && { trajectoryTruncated: true as const }),
    };
  }

  return { begin, snapshot, preview };
}

function safeWorkspacePath(cwd: string, path: string) {
  const local = relative(cwd, path);
  return local.length > 0 && local !== ".." && !isAbsolute(local) && !local.startsWith(`..${sep}`) &&
    !local.split(sep).includes(".git") && !sensitiveName.test(local);
}

function canPreviewPath(cwd: string, path: string, creating: boolean) {
  if (!path || path.startsWith("~") || path.startsWith("@") || path.includes("\0")) return false;
  const absolute = resolve(cwd, path);
  if (!safeWorkspacePath(cwd, absolute)) return false;
  try {
    const root = realpathSync(cwd);
    const real = realpathSync(absolute);
    return Boolean(safeWorkspacePath(root, real));
  } catch (error) {
    return creating && isRecord(error) && error.code === "ENOENT";
  }
}

export function projectToolPreview(cwd: string, name: string, args: unknown, preview: ReturnType<typeof createProjectTrajectory>["preview"]) {
  if (!isRecord(args)) return { input: undefined, canPreviewResult: false };
  if (name === "bash") {
    const input = preview(args.command);
    const sensitiveCommand = typeof args.command === "string" &&
      (sensitiveName.test(args.command) || /\b(?:printenv|export|set|declare|typeset|curl|wget|ssh|security|keychain)\b|(?:\/proc\/|\/dev\/fd\/)/i.test(args.command));
    return { input: sensitiveCommand ? undefined : input, canPreviewResult: Boolean(input) && !sensitiveCommand };
  }
  if (name === "webfetch" && typeof args.url === "string") {
    const url = URL.parse(args.url);
    if (!url || url.username || url.password || url.search || url.hash || sensitiveName.test(url.pathname)) {
      return { input: undefined, canPreviewResult: false };
    }
    const input = preview(url.href);
    return { input, canPreviewResult: Boolean(input) };
  }
  if (typeof args.path !== "string" || args.path.includes("\0") || args.path.startsWith("~") || args.path.startsWith("@")) {
    return { input: undefined, canPreviewResult: false };
  }
  if (/^\/lapspan-project-skills\/[a-z0-9_-]{1,64}\/SKILL\.md$/.test(args.path) && name === "read") {
    return { input: preview(args.path), canPreviewResult: false };
  }
  const absolute = resolve(cwd, args.path);
  const path = safeWorkspacePath(cwd, absolute) ? preview(relative(cwd, absolute)) : undefined;
  if (!path) return { input: undefined, canPreviewResult: false };
  const offset = typeof args.offset === "number" ? count(args.offset) : undefined;
  const limit = typeof args.limit === "number" ? count(args.limit) : undefined;
  return { input: preview(JSON.stringify({ path, offset, limit })), canPreviewResult: canPreviewPath(cwd, args.path, name === "write") };
}

export function projectToolResult(result: unknown, preview: ReturnType<typeof createProjectTrajectory>["preview"]) {
  if (!isRecord(result)) return {};
  const text = Array.isArray(result.content) ? result.content.flatMap((block: unknown) =>
    isRecord(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n") : undefined;
  const output = preview(text);
  const diff = isRecord(result.details) ? preview(result.details.patch) : undefined;
  return { ...(output !== undefined && { output }), ...(diff !== undefined && { diff }) };
}

export async function readPreviousWrite(cwd: string, absolute: string, content: string) {
  if (Buffer.byteLength(content) > maxWriteDiffBytes || !canPreviewPath(cwd, absolute, true)) return;
  try {
    const root = realpathSync(cwd);
    const parent = realpathSync(dirname(absolute));
    if (!safeWorkspacePath(root, resolve(parent, basename(absolute)))) return;
    const file = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > maxWriteDiffBytes) return;
      const buffer = Buffer.alloc(maxWriteDiffBytes + 1);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead !== info.size) return;
      const data = buffer.subarray(0, bytesRead);
      if (data.includes(0)) return;
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    } finally {
      await file.close();
    }
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return "";
  }
}
