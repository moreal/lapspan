// Request and response shapes were checked against docs.boat.dev and openrouter.ai/docs on 2026-12-27.
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";

const idCharacters = "23456789abcdefghjkmnpqrstuvwxyz";
const inlineLimit = 5 * 1024 * 1024;
const createFields = ["type", "ttlSeconds", "labels", "env", "noEnv", "network"];

class Refusal extends Error {
  constructor(status, code, details, headers) {
    super(code);
    Object.assign(this, { status, code, details, headers });
  }
}

function check(condition, status, code, details) {
  if (!condition) throw new Refusal(status, code, details);
}

function onlyFields(value, fields) {
  check(value && typeof value === "object" && Object.keys(value).every((key) => fields.includes(key)), 400, "invalid_json");
}

export async function startFakeBoat({ agent, boatToken, keyToken }) {
  const root = await mkdtemp(join(tmpdir(), "lapspan-fake-boat-"));
  const sandboxes = new Map();
  const idempotency = new Map();
  const deletions = new Map();
  const keys = new Map();
  const uploads = new Map();
  const usage = new Map();
  const calls = [];
  const secrets = [];
  let faults = [];

  const options = {
    agent, labelDelayMs: 0, keyListDelayMs: 0, deletionPolls: 1, refuseRunningDelete: false,
    stopFails: false, steer: "native", keyUsage: 0.42, sandboxDollars: 0.0123,
  };

  const mapped = (sandbox, path) => {
    const absolute = normalize(path.startsWith("/") ? path : join("/home/user", path));
    check(absolute.startsWith("/home/user/"), 400, "invalid_path");
    return join(sandbox.home, absolute.slice("/home/user/".length));
  };
  const summary = (sandbox) => ({ id: sandbox.id, name: "Sandbox", state: sandbox.state, labels: sandbox.labels });
  const turnView = (turn) => ({
    id: turn.id, promptId: turn.id, sandboxId: turn.sandbox, status: turn.status,
    done: ["finished", "failed", "interrupted"].includes(turn.status), conversationId: turn.conversation,
  });
  const activeTurn = (sandbox) => sandbox.turns.find((turn) => !turnView(turn).done);

  function runTurn(sandbox, conversation, prompt, model) {
    const turn = {
      id: `prompt_${randomUUID()}`, sandbox: sandbox.id, conversation, prompt, status: "running",
      controller: new AbortController(), messages: [], waiting: [], at: Date.now(),
    };
    sandbox.turns.push(turn);
    sandbox.state = "running";
    const say = (content, data = {}) => sandbox.events.push({
      id: `response_${randomUUID()}`, type: "response", timestamp: Date.now(), taskId: turn.id,
      conversationId: conversation, data: { content, tools: [], is_streaming: false, is_reverted: false, ...data },
    });
    turn.next = () => turn.messages.length ? Promise.resolve(turn.messages.shift())
      : new Promise((resolve) => turn.waiting.push(resolve));
    Promise.resolve().then(() => options.agent({
      prompt, model, home: sandbox.home, repo: join(sandbox.home, "lapspan/repo"), env: sandbox.env, say,
      signal: turn.controller.signal, nextMessage: turn.next,
      attempt: [...sandboxes.values()].length,
    })).then(() => { if (turn.status === "running") turn.status = "finished"; },
      () => { if (turn.status === "running") turn.status = "failed"; })
      .finally(() => { if (!activeTurn(sandbox)) sandbox.state = "idle"; });
    return turn;
  }

  function interrupt(sandbox) {
    for (const turn of sandbox.turns.filter((turn) => turn.status === "running")) {
      turn.status = "interrupted";
      turn.controller.abort();
    }
    sandbox.state = "idle";
  }

  function shell(sandbox, command, seconds) {
    return new Promise((resolve) => {
      const child = spawn("/bin/sh", ["-c", command], {
        cwd: sandbox.home, env: { PATH: process.env.PATH, HOME: sandbox.home, GIT_CONFIG_NOSYSTEM: "1" },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      const timer = setTimeout(() => child.kill("SIGKILL"), seconds * 1000);
      child.on("close", (exitCode) => { clearTimeout(timer); resolve({ exitCode, stdout, stderr }); });
    });
  }

  async function createSandbox(body, headers) {
    onlyFields(body, createFields);
    const key = headers["idempotency-key"];
    const digest = createHash("sha256").update(JSON.stringify(body)).digest("hex");
    const saved = key && idempotency.get(key);
    if (saved) {
      check(saved.digest === digest, 409, "idempotency_key_reused");
      return { status: 202, body: { ok: true, type: "sandbox.created", status: "provisioning", sandbox: summary(saved.sandbox) } };
    }
    check(body.noEnv === true && Number.isInteger(body.ttlSeconds), 400, "invalid_json");
    check(body.network?.mode === "allow" && body.network.allow?.length > 0 && body.network.inbound === "boat-only", 400, "invalid_network_policy");
    check(Object.entries(body.labels ?? {}).every(([name, value]) => /^[A-Za-z0-9][A-Za-z0-9._/-]{0,62}$/.test(name) &&
      Buffer.byteLength(value) <= 256), 400, "invalid_json");
    const id = `bx_${Array.from({ length: 8 }, () => idCharacters[randomInt(idCharacters.length)]).join("")}`;
    const sandbox = {
      id, labels: body.labels, env: body.env, network: body.network, home: join(root, id), state: "ready",
      turns: [], events: [], createdAt: Date.now(),
    };
    await mkdir(sandbox.home, { recursive: true });
    sandboxes.set(id, sandbox);
    usage.set(body.labels["lapspan-session"], options.sandboxDollars);
    if (key) idempotency.set(key, { digest, sandbox });
    return { status: 202, body: { ok: true, type: "sandbox.created", status: "provisioning", sandbox: summary(sandbox) } };
  }

  function onlyQuery(query, names) {
    check([...query.keys()].every((name) => names.includes(name)), 400, "invalid_query");
  }

  async function boat(method, path, query, headers, body) {
    if (path === "/sandboxes" && method === "POST") return createSandbox(body, headers);
    if (path === "/sandboxes" && method === "GET") {
      onlyQuery(query, ["label", "limit", "cursor", "sort", "state"]);
      const wanted = query.getAll("label").map((label) => label.split("="));
      const found = [...sandboxes.values()].filter((sandbox) => !sandbox.deleted &&
        Date.now() - sandbox.createdAt >= options.labelDelayMs &&
        wanted.every(([name, value]) => sandbox.labels[name] === value));
      return { status: 200, body: { ok: true, type: "sandbox.list", sandboxes: found.map(summary),
        pageInfo: { nextCursor: null, hasMore: false, limit: 100 } } };
    }
    if (path === "/usage" && method === "GET") {
      onlyQuery(query, ["groupBy", "since", "until"]);
      check(query.get("groupBy")?.startsWith("label:"), 400, "invalid_query");
      return { status: 200, body: { ok: true, type: "usage.by_label", groupBy: query.get("groupBy"), hasMore: false,
        groups: [...usage].map(([value, dollars]) => ({ value, sandboxes: 1, seconds: 1, dollars, hours: 0.1 })) } };
    }
    const deletion = /^\/deletion-operations\/(bdop_[a-f0-9]{32})$/.exec(path);
    if (deletion && method === "GET") {
      const operation = deletions.get(deletion[1]);
      check(operation, 404, "not_found");
      if (operation.polls > 0) operation.polls--;
      else operation.status = "completed";
      return { status: 200, body: { ok: true, type: "deletion.operation",
        operation: { id: deletion[1], kind: "sandbox", targetId: operation.target, reason: "explicit", status: operation.status,
          attemptCount: 1, requestedAt: new Date().toISOString(), completedAt: null } } };
    }
    const match = /^\/sandboxes\/(bx_[23456789abcdefghjkmnpqrstuvwxyz]{8})(\/.*)?$/.exec(path);
    const sandbox = match && sandboxes.get(match[1]);
    check(sandbox && !sandbox.deleted, 404, "not_found");
    const action = match[2] ?? "";
    if (action === "" && method === "DELETE") {
      check(headers["x-ascii-confirm-delete"] === sandbox.id, 409, "confirmation_required");
      check(!(options.refuseRunningDelete && !["archived"].includes(sandbox.state)), 409, "sandbox_running");
      interrupt(sandbox);
      sandbox.deleted = true;
      await rm(sandbox.home, { recursive: true, force: true });
      const id = `bdop_${randomBytes(16).toString("hex")}`;
      deletions.set(id, { target: sandbox.id, status: "processing", polls: options.deletionPolls });
      return { status: 202, body: { ok: true, type: "sandbox.deleting", operation: { id, kind: "sandbox", targetId: sandbox.id,
        reason: "explicit", status: "pending", attemptCount: 0, requestedAt: new Date().toISOString(), completedAt: null } } };
    }
    if (action === "/stop" && method === "POST") {
      onlyFields(body, ["requireDiskRetention", "force", "exact"]);
      if (!options.stopFails) { interrupt(sandbox); sandbox.state = "archived"; }
      return { status: 202, body: { ok: true, type: "sandbox.stopping", id: sandbox.id, status: "archiving", sandbox: summary(sandbox) } };
    }
    if (action === "/files" && method === "PUT") {
      onlyFields(body, ["path", "content", "encoding"]);
      const bytes = Buffer.from(body.content, body.encoding === "base64" ? "base64" : "utf8");
      check(bytes.length <= inlineLimit, 413, "file_too_large");
      const target = mapped(sandbox, body.path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes);
      return { status: 200, body: { ok: true, type: "file.written", success: true, path: body.path, encoding: body.encoding, size: bytes.length } };
    }
    if (action === "/files" && method === "GET") {
      onlyQuery(query, ["path", "encoding"]);
      const target = mapped(sandbox, query.get("path"));
      const bytes = await readFile(target).catch(() => { throw new Refusal(404, "not_found"); });
      check(bytes.length <= inlineLimit, 413, "file_too_large", { maxBytes: inlineLimit, sizeBytes: bytes.length });
      const encoding = query.get("encoding") ?? "utf8";
      return { status: 200, body: { ok: true, type: "file.read", success: true, path: query.get("path"), encoding,
        size: bytes.length, content: bytes.toString(encoding) } };
    }
    if (action === "/files/upload-url" && method === "POST") {
      onlyFields(body, ["path", "ttlSeconds"]);
      const token = randomBytes(16).toString("hex");
      uploads.set(token, mapped(sandbox, body.path));
      return { status: 200, body: { ok: true, type: "file.upload_url", method: "PUT", path: body.path,
        url: `${origin}/signed/${token}`, expiresAt: new Date(Date.now() + 900_000).toISOString() } };
    }
    if (action === "/commands" && method === "POST") {
      onlyFields(body, ["command", "cwd", "env", "stdin", "user", "timeoutSeconds", "detached", "stream"]);
      check(Number.isInteger(body.timeoutSeconds) && body.timeoutSeconds >= 1 && body.timeoutSeconds <= 600, 400, "invalid_timeout");
      const result = await shell(sandbox, body.command, body.timeoutSeconds);
      return { status: 200, body: { ok: true, type: "command.finished", success: result.exitCode === 0, commandId: randomUUID(),
        ...result, timedOut: false } };
    }
    if (action === "/prompt" && method === "POST") {
      onlyFields(body, ["prompt", "provider", "model", "new", "conversationId", "reasoningEffort", "fast", "speed"]);
      check(typeof body.prompt === "string" && body.prompt && body.provider === "pi", 400, "invalid_json");
      const turn = runTurn(sandbox, randomUUID(), body.prompt, body.model);
      return { status: 202, body: { ok: true, type: "prompt.queued", id: sandbox.id, promptId: turn.id,
        conversationId: turn.conversation, promptRun: { ...turnView(turn), status: "queued" }, status: "queued", provider: "pi", model: body.model } };
    }
    const prompt = /^\/prompts\/(prompt_[a-f0-9-]+)$/.exec(action);
    if (prompt && method === "GET") {
      const turn = sandbox.turns.find(({ id }) => id === prompt[1]);
      check(turn, 404, "not_found");
      return { status: 200, body: { ok: true, type: "prompt.run", id: sandbox.id, promptRun: turnView(turn) } };
    }
    if (action === "/events" && method === "GET") {
      onlyQuery(query, ["limit", "cursor", "sort", "type", "conversation", "tools"]);
      const types = query.get("type")?.split(",");
      const events = [
        ...sandbox.turns.map((turn) => ({ id: turn.id, type: "prompt", timestamp: turn.at, taskId: turn.id,
          conversationId: turn.conversation, data: { prompt: turn.prompt, status: turn.status, is_reverted: false } })),
        ...sandbox.events,
      ].filter((event) => (!types || types.includes(event.type)) &&
        (!query.has("conversation") || event.conversationId === query.get("conversation")));
      if (query.get("sort") !== "asc") events.reverse();
      const limit = Number(query.get("limit") ?? 100);
      return { status: 200, body: { ok: true, type: "events.list", id: sandbox.id, events: events.slice(0, limit),
        pageInfo: { nextCursor: null, hasMore: false, limit } } };
    }
    if (action === "/interrupt" && method === "POST") {
      interrupt(sandbox);
      return { status: 200, body: { ok: true, type: "sandbox.interrupted", id: sandbox.id, status: "interrupted" } };
    }
    if (action === "/steer" && method === "POST") {
      onlyFields(body, ["message", "conversation"]);
      check(typeof body.message === "string" && body.message, 400, "invalid_json");
      const turn = activeTurn(sandbox);
      if (options.steer !== "late") check(turn, 409, "no_running_turn", { reason: "turn_ended" });
      if (options.steer === "native") {
        const waiting = turn.waiting.shift();
        if (waiting) waiting(body.message); else turn.messages.push(body.message);
      } else {
        for (const running of sandbox.turns.filter(({ status }) => status === "running")) {
          running.status = options.steer === "late" ? "finished" : "interrupted";
          running.controller.abort();
        }
        runTurn(sandbox, body.conversation, body.message);
      }
      return { status: 200, body: { ok: true, type: "prompt.steered", id: sandbox.id, conversationId: body.conversation,
        promptId: `prompt_${randomUUID()}`, native: options.steer === "native", mode: options.steer, status: "steered" } };
    }
    throw new Refusal(404, "not_found");
  }

  function modelKeys(method, path, query, body) {
    if (path === "/keys" && method === "GET") {
      const offset = Number(query.get("offset") ?? 0);
      const visible = [...keys.values()].filter((key) => Date.now() - key.createdAt >= options.keyListDelayMs).reverse();
      return { status: 200, body: { data: visible.slice(offset, offset + 100).map(keyView) } };
    }
    if (path === "/keys" && method === "POST") {
      onlyFields(body, ["name", "limit", "limit_reset", "expires_at", "include_byok_in_limit"]);
      check(body.name && body.limit > 0 && /T\d\d:\d\d:\d\dZ$/.test(body.expires_at), 400, "invalid_request");
      const secret = `sk-or-v1-${randomBytes(32).toString("hex")}`;
      secrets.push(secret);
      const key = { hash: randomBytes(32).toString("hex"), name: body.name, limit: body.limit, disabled: false, createdAt: Date.now() };
      keys.set(key.hash, key);
      return { status: 201, body: { key: secret, data: keyView(key) } };
    }
    const key = keys.get(/^\/keys\/([a-f0-9]{64})$/.exec(path)?.[1]);
    check(key, 404, "not_found");
    if (method === "PATCH") {
      onlyFields(body, ["disabled"]);
      key.disabled = body.disabled;
    } else if (method === "DELETE") {
      keys.delete(key.hash);
      return { status: 200, body: { deleted: true } };
    } else check(method === "GET", 404, "not_found");
    return { status: 200, body: { data: keyView(key) } };
  }
  const keyView = ({ hash, name, limit, disabled }) => ({ hash, name, limit, disabled, usage: options.keyUsage });

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const signed = /^\/signed\/([a-f0-9]{32})$/.exec(url.pathname);
    if (signed && request.method === "PUT") {
      const target = uploads.get(signed[1]);
      calls.push({ name: "PUT signed upload", at: Date.now() });
      if (!target || request.headers.authorization) return response.writeHead(403).end();
      await mkdir(dirname(target), { recursive: true });
      await writeFile(`${target}.partial`, raw);
      await rename(`${target}.partial`, target);
      return response.writeHead(200).end();
    }
    const service = url.pathname.startsWith("/boat/") ? "boat" : "keys";
    const path = url.pathname.replace(/^\/(boat|router)/, "");
    const name = `${request.method} ${path.replace(/bx_[a-z0-9]{8}/, ":id").replace(/bdop_[a-f0-9]+/, ":op")
      .replace(/prompt_[a-f0-9-]+/, ":prompt").replace(/^\/keys\/[a-f0-9]+/, "/keys/:hash")}`;
    calls.push({ name, at: Date.now() });
    const fault = faults.find((entry) => entry.name === name && entry.times > 0);
    if (fault) fault.times--;
    const send = ({ status, body, headers = {} }) => {
      const text = JSON.stringify(body);
      if (fault?.kind === "partial") {
        response.writeHead(status, { "content-type": "application/json", "content-length": text.length + 100 });
        response.write(text.slice(0, text.length / 2));
        setTimeout(() => response.destroy(), 20);
        return;
      }
      response.writeHead(status, { "content-type": "application/json", ...headers }).end(text);
    };
    try {
      await fault?.before?.();
      if (fault?.kind === "before") return request.socket.destroy();
      if (fault?.status) throw new Refusal(fault.status, fault.code, undefined, fault.headers);
      check(request.headers.authorization === `Bearer ${service === "boat" ? boatToken : keyToken}`, 401, "unauthorized");
      const body = raw.length ? JSON.parse(raw) : undefined;
      const result = service === "boat"
        ? await boat(request.method, path, url.searchParams, request.headers, body)
        : modelKeys(request.method, path, url.searchParams, body);
      await fault?.after?.();
      if (fault?.kind === "after") return request.socket.destroy();
      send(result);
    } catch (error) {
      if (!(error instanceof Refusal)) console.error("fake boat:", error);
      const { status = 500, code = "internal", details, headers } = error;
      send({ status, headers, body: { ok: false, type: "sandbox.error", status, code, message: code,
        error: { code, message: code, status, ...(details ? { details } : {}) }, requestId: "req_fixture" } });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  return {
    boatUrl: `${origin}/boat`, keysUrl: `${origin}/router`, options, calls, secrets,
    count: (name) => calls.filter((call) => call.name === name).length,
    fault: (name, fault) => { const entry = { name, times: 1, ...fault }; faults.push(entry); return entry; },
    liveSandboxes: () => [...sandboxes.values()].filter((sandbox) => !sandbox.deleted),
    allSandboxes: () => [...sandboxes.values()],
    liveKeys: () => [...keys.values()],
    reset: () => { faults = []; calls.length = 0; },
    writeResult: async (home, result) => {
      await writeFile(join(home, "lapspan/result.json"), JSON.stringify({ question: "", reason: "", ...result }));
    },
    exists: (path) => lstat(path).then(() => true, () => false),
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    },
  };
}
