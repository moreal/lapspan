#!/usr/bin/env -S node --experimental-import-meta-resolve
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { deviceReview, deviceReviewUsage, reviewInput, reviewWorkflow, reviewUsage, workspace, workspaceUsage } from "./central-review.mjs";
import { createForegroundTools } from "./foreground.mjs";
import { centralClient } from "../pi-runtime/central-client.mjs";

const usage = `Usage:
  pika-pi submit <issue-id> <markdown-path|-> <request-id>
  pika-pi config <agent> [--skills=name,...]
  pika-pi run [--fixture] <agent> [--skills=name,...] [<markdown-path|->]
  pika-pi resume [--fixture] <session-id> [<markdown-path|->]
  pika-pi session show <session-id>
  pika-pi list [phase]
  pika-pi status <run-id>
  pika-pi cancel <run-id>
  pika-pi answer <run-id> <question-id> <markdown-path|->
  pika-pi watch <run-id> [after-cursor]
  pika-pi task submit <project> <markdown-path|-> <request-id> [--issue=<id>] [--constraint=<text>]... [--criterion=<text>]...
  pika-pi task list [--project=<id>] [--state=<state>]
  pika-pi task status <id>
  pika-pi task watch <id> [after-cursor]
  pika-pi task answer <id> <question-id> <markdown-path|->
  pika-pi task cancel <id>
  pika-pi task --central submit <project> <markdown-path|-> <request-id> [--revision=<sha> --patch=<path|->] [--issue=<id>] [--constraint=<text>]... [--criterion=<text>]...
  pika-pi task --central list [--project=<id>] [--issue=<id>] [--kind=<implementation|review>] [--state=<state>]
  pika-pi task --central <status|watch|answer|cancel> ...
${deviceReviewUsage}
${reviewUsage}
${workspaceUsage}

PIKA_SERVICE_URL defaults to http://127.0.0.1:8765.`;

async function request(path, method = "GET", body) {
  const base = process.env.PIKA_SERVICE_URL ?? "http://127.0.0.1:8765";
  const response = await fetch(new URL(path, base), { method, signal: AbortSignal.timeout(10_000),
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);
  return result;
}

function print(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}

function readMarkdown(path) {
  return text(path === "-" ? process.stdin : createReadStream(path));
}

async function answerRun(send, path, questionId, markdownPath) {
  return send(path, "POST", { questionId, answer: await readMarkdown(markdownPath) });
}

async function watchRun(send, path, start = "0") {
  if (!/^\d+$/.test(start) || !Number.isSafeInteger(Number(start))) {
    throw new Error("Expected a non-negative event cursor.");
  }
  const terminal = new Set(["completed", "succeeded", "failed", "cancelled", "error"]);
  const failed = new Set(["failed", "cancelled", "error"]);
  let cursor = Number(start);
  while (true) {
    const page = await send(`${path}?after=${cursor}`);
    for (const event of page.events) {
      print(event);
      cursor = event.cursor;
      const state = event.state ?? event.phase;
      if (terminal.has(state)) {
        if (failed.has(state)) process.exitCode = 1;
        return;
      }
    }
    const state = page.state ?? page.phase;
    if (page.events.length === 0 && terminal.has(state)) {
      if (failed.has(state)) process.exitCode = 1;
      return;
    }
    await delay(750);
  }
}

function taskOptions(args, single, repeated = {}) {
  const options = {};
  for (const arg of args) {
    const equals = arg.indexOf("=");
    const name = arg.slice(2, equals);
    const value = arg.slice(equals + 1);
    if (!arg.startsWith("--") || equals < 3 || !value.trim()) throw new Error(usage);
    if (Object.hasOwn(repeated, name)) {
      (options[repeated[name]] ??= []).push(value);
    } else if (Object.hasOwn(single, name) && !Object.hasOwn(options, single[name])) {
      options[single[name]] = value;
    } else {
      throw new Error(usage);
    }
  }
  return options;
}

async function task(inputs) {
  const remote = inputs[0] === "--central";
  const [action, ...args] = remote ? inputs.slice(1) : inputs;
  const send = remote ? await centralClient(process.env) : request;
  const tasks = "/v1/tasks";
  if (action === "submit" && args.length >= 3) {
    const [project, path, requestId, ...flags] = args;
    const single = remote ? { issue: "issueId", revision: "revision", patch: "patchPath" } : { issue: "issueId" };
    const { revision, patchPath, ...options } = taskOptions(flags, single, { constraint: "constraints", criterion: "criteria" });
    if (Boolean(revision) !== Boolean(patchPath) || (path === "-" && patchPath === "-")) throw new Error(usage);
    if (revision && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) throw new Error("Expected a full Git revision");
    const outcome = await readMarkdown(path);
    if (!outcome.trim()) throw new Error("Expected a nonempty task outcome.");
    const input = { requestId, project, outcome, ...options };
    if (revision && patchPath) {
      const { reviewSubmissionTrace } = await import("../pi-runtime/telemetry.ts");
      const trace = reviewSubmissionTrace(`task-${requestId}`, process.env);
      let status = "failed";
      try {
        const review = await reviewInput(send, project, revision, patchPath, process.env);
        const submitted = await send(tasks, "POST", { ...input, review }, trace.traceparent);
        status = "succeeded";
        print(submitted);
      } finally {
        await trace.finish(status);
      }
    } else {
      print(await send(tasks, "POST", input));
    }
    return;
  }
  if (action === "list") {
    const filters = new URLSearchParams(taskOptions(args, { project: "project", state: "state", ...(remote && { issue: "issue", kind: "kind" }) }));
    const results = [];
    while (true) {
      const page = await send(filters.size ? `${tasks}?${filters}` : tasks);
      results.push(...page.tasks);
      if (!remote || !page.nextCursor) break;
      if (page.nextCursor === filters.get("after")) throw new Error("Central repeated a task list cursor");
      filters.set("after", page.nextCursor);
    }
    print(results);
    return;
  }
  if (args.length === 0) throw new Error(usage);
  const [id, ...parameters] = args;
  const path = `${tasks}/${encodeURIComponent(id)}`;
  if (action === "watch" && parameters.length <= 1) {
    await watchRun(send, `${path}/events`, parameters[0]);
  } else if (action === "answer" && parameters.length === 2) {
    print(await answerRun(send, `${path}/answer`, ...parameters));
  } else if (action === "cancel" && parameters.length === 0) {
    print(await send(`${path}/cancel`, "POST"));
  } else if (action === "status" && parameters.length === 0) {
    print(await send(path));
  } else {
    throw new Error(usage);
  }
}

async function conversation(turn, sessionId) {
  if (!process.stdin.isTTY) throw new Error("Pass a Markdown path or '-' when reading a prompt outside a terminal");
  const { interactiveTrace } = await import("../pi-runtime/telemetry.ts");
  const trace = interactiveTrace();
  const terminal = createInterface({
    input: process.stdin, output: process.stderr, terminal: true, prompt: "pika> ",
  });
  const lifetime = new AbortController();
  let outcome = "succeeded";
  let open = true;
  terminal.once("close", () => { open = false; });
  const interrupt = () => {
    lifetime.abort();
    terminal.close();
  };
  terminal.on("SIGINT", interrupt);
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  process.stderr.write("Enter a prompt or type /exit to leave.\n");
  try {
    const lines = terminal[Symbol.asyncIterator]();
    terminal.prompt();
    for await (const line of lines) {
      const command = line.trim();
      if (command === "/exit" || lifetime.signal.aborted) break;
      if (command) {
        const openTools = createForegroundTools(lifetime.signal);
        const result = await turn(line, sessionId, { openTools, signal: lifetime.signal, traceParent: trace.parent });
        if (!sessionId) {
          sessionId = result.sessionId;
          process.stderr.write(`Session ${sessionId}\n`);
        }
        const reply = stripVTControlCharacters(result.reply).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
        process.stdout.write(reply + "\n");
      }
      if (open) terminal.prompt();
    }
  } catch (error) {
    outcome = "failed";
    if (!lifetime.signal.aborted) throw error;
  } finally {
    terminal.close();
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    await trace.finish(sessionId, lifetime.signal.aborted ? "cancelled" : outcome);
  }
}

async function foregroundTurn(turn) {
  const lifetime = new AbortController();
  const interrupt = () => lifetime.abort();
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    const openTools = createForegroundTools(lifetime.signal);
    return await turn({ openTools, signal: lifetime.signal });
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

async function main([command, ...args]) {
  if (command === "project" || command === "issue") {
    print(await workspace(command, args));
    return;
  }
  if (command === "review") {
    print(await reviewWorkflow(args));
    return;
  }
  if (command === "device-review") {
    print(await deviceReview(args));
    return;
  }
  if (command === "task") {
    await task(args);
    return;
  }
  if (command === "session" && args[0] === "show" && args.length === 2) {
    const { inspectSession } = await import("../pi-runtime/sessions.ts");
    print(await inspectSession(args[1]));
    return;
  }
  if (command === "config" || command === "run") {
    const run = command === "run";
    const fixture = run && args[0] === "--fixture";
    const [agent, ...options] = fixture ? args.slice(1) : args;
    const selection = options[0]?.startsWith("--skills=") ? options.shift().slice("--skills=".length) : undefined;
    if (!agent || options.length > (run ? 1 : 0)) throw new Error(usage);
    const { resolveAgent } = await import("../pi-runtime/config.ts");
    const profile = await resolveAgent({
      agent, cwd: process.cwd(), skills: selection === undefined ? undefined : selection ? selection.split(",") : [],
    });
    if (!run) {
      print(profile);
      return;
    }
    const { startSession, resumeSession } = await import("../pi-runtime/sessions.ts");
    const source = fixture ? "fixture" : "provider";
    if (options.length === 0) {
      await conversation((prompt, sessionId, execution) => sessionId
        ? resumeSession(sessionId, prompt, fixture, execution)
        : startSession(profile, prompt, source, execution));
      return;
    }
    const prompt = await readMarkdown(options[0]);
    if (!prompt.trim()) throw new Error("Expected a nonempty prompt");
    print(await foregroundTurn((execution) => startSession(profile, prompt, source, execution)));
    return;
  }
  if (command === "resume") {
    const fixture = args[0] === "--fixture";
    const inputs = fixture ? args.slice(1) : args;
    if (inputs.length < 1 || inputs.length > 2) throw new Error(usage);
    const [sessionId, path] = inputs;
    const { resumeSession, validateSessionId } = await import("../pi-runtime/sessions.ts");
    validateSessionId(sessionId);
    if (path === undefined) {
      await conversation((prompt, id, execution) => resumeSession(id, prompt, fixture, execution), sessionId);
      return;
    }
    const prompt = await readMarkdown(path);
    if (!prompt.trim()) throw new Error("Expected a nonempty prompt");
    print(await foregroundTurn((execution) => resumeSession(sessionId, prompt, fixture, execution)));
    return;
  }
  if (command === "submit" && args.length === 3) {
    const [issueId, path, requestId] = args;
    const prompt = await readMarkdown(path);
    const run = await request("/api/implementations", "POST", { issueId, prompt, requestId });
    print({ id: run.id, phase: run.phase });
    return;
  }
  if (command === "list" && args.length <= 1) {
    const { runs } = await request("/api/inventory");
    print(args.length ? runs.filter(({ phase }) => phase === args[0]) : runs);
    return;
  }
  if (command === "answer" && args.length === 3) {
    const [id, questionId, path] = args;
    print(await answerRun(request, `/api/run-answers/${encodeURIComponent(id)}`, questionId, path));
    return;
  }
  if (command === "cancel" && args.length === 1) {
    print(await request(`/api/run-cancellations/${encodeURIComponent(args[0])}`, "POST"));
    return;
  }
  if (command === "status" && args.length === 1) {
    print(await request(`/api/runs/${encodeURIComponent(args[0])}`));
    return;
  }
  if (command === "watch" && args.length >= 1 && args.length <= 2) {
    const [id, start] = args;
    await watchRun(request, `/api/run-events/${encodeURIComponent(id)}`, start);
    return;
  }
  if (command === "--help" || command === "-h") {
    process.stdout.write(usage + "\n");
    return;
  }
  throw new Error(usage);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`pika-pi: ${error.message}\n`);
  process.exitCode = 1;
}
