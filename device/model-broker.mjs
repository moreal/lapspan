import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { deviceModelMetricExporter } from "../pi-runtime/telemetry.ts";

const identifier = /^(?!\.{1,2}$)[a-zA-Z0-9_.-]{1,128}$/;
const journalFile = /^[0-9a-f-]{36}\.json$/;
const maxProviderEvent = 256 * 1024;
const maxCheckpoint = 512 * 1024;
const reviewJob = /^review-workflow-[a-f0-9]{64}[a-z][a-z0-9-]{0,39}$/;
const sseHeaders = { "content-type": "text/event-stream" };

function brokerError(status, message, headers) {
  return Response.json({ error: { message, type: "model_broker_error" } }, { status, headers });
}

function budgetError(body) {
  const { error, requiredNanoUsd } = body ?? {};
  const valid = typeof error === "string" && typeof requiredNanoUsd === "string" &&
    /^(?:0|[1-9][0-9]{0,18})$/.test(requiredNanoUsd) && BigInt(requiredNanoUsd) <= 9_223_372_036_854_775_807n;
  return brokerError(402, "Project budget cannot reserve this model request",
    valid ? { "x-pika-required-nano-usd": requiredNanoUsd } : undefined);
}

function options(body, id, limit) {
  if (body.model !== id || !Array.isArray(body.messages) || !body.messages.length) return;
  const tools = body.tools;
  if (tools !== undefined && (!Array.isArray(tools) || tools.some((tool) => tool?.type !== "function"))) return;
  const requested = body.max_completion_tokens ?? body.max_tokens ?? limit;
  if (!Number.isSafeInteger(requested) || requested < 1 || requested > limit) return;
  return {
    model: id, messages: body.messages,
    ...(tools ? { tools } : {}),
    ...(body.tool_choice !== undefined ? { tool_choice: body.tool_choice } : {}),
    ...(body.max_completion_tokens !== undefined ? { max_completion_tokens: requested } : { max_tokens: requested }),
    stream: true, stream_options: { include_usage: true },
  };
}

function parseProviderEvent(data) {
  try { return JSON.parse(data); } catch { return; }
}

function reportedUsage(usage) {
  const input = usage?.prompt_tokens;
  const output = usage?.completion_tokens;
  const cacheRead = usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens ?? usage?.cached_tokens ?? 0;
  const cacheWrite = usage?.prompt_tokens_details?.cache_write_tokens ?? 0;
  if (![input, output, cacheRead, cacheWrite].every((count) => Number.isSafeInteger(count) && count >= 0 && count <= 1_000_000_000)) return;
  return { input: Math.max(0, input - cacheRead - cacheWrite), output, cacheRead, cacheWrite };
}

function hasGeneratedOutput(delta) {
  if (!delta) return false;
  const nonempty = (value) => typeof value === "string" && value.length > 0;
  const functionOutput = (call) => nonempty(call?.name) || nonempty(call?.arguments);
  return [delta.content, delta.refusal, delta.reasoning, delta.reasoning_content, delta.reasoning_text].some(nonempty) ||
    functionOutput(delta.function_call) ||
    (Array.isArray(delta.tool_calls) && delta.tool_calls.some((call) => functionOutput(call?.function)));
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function inspectCheckpointOutput() {
  const calls = new Map();
  let valid = true;
  let text = false;
  let finish;
  let argumentLength = 0;

  function addCall(call) {
    if (!object(call) || !Number.isSafeInteger(call.index) || call.index < 0 || call.index >= 64 ||
        (call.type !== undefined && call.type !== "function") || call.custom !== undefined ||
        (call.function !== undefined && !object(call.function))) return false;
    const { id } = call;
    const { name, arguments: args } = call.function ?? {};
    const previous = calls.get(call.index) ?? { id: undefined, name: undefined, args: "" };
    if (id != null && (typeof id !== "string" || id.length < 1 || id.length > 256 || /[^!-~]/.test(id) ||
        (previous.id && previous.id !== id))) return false;
    if (name != null && (typeof name !== "string" || name.length < 1 || name.length > 64 || /[^a-zA-Z0-9_-]/.test(name) ||
        (previous.name && previous.name !== name))) return false;
    if (args != null && typeof args !== "string") return false;
    argumentLength += args?.length ?? 0;
    if (argumentLength > maxCheckpoint) return false;
    calls.set(call.index, { id: id ?? previous.id, name: name ?? previous.name, args: previous.args + (args ?? "") });
    return true;
  }

  return {
    observe(event) {
      if (!valid) return;
      if (!object(event) || (event.choices !== undefined && (!Array.isArray(event.choices) || event.choices.length > 1))) {
        valid = false;
        return;
      }
      const choice = event.choices?.[0];
      if (choice === undefined) return;
      if (!object(choice) || (choice.index !== undefined && choice.index !== 0) ||
          (choice.delta != null && !object(choice.delta))) {
        valid = false;
        return;
      }
      const delta = choice.delta ?? {};
      if ((finish && hasGeneratedOutput(delta)) || (delta.content != null && typeof delta.content !== "string") ||
          delta.function_call != null || delta.refusal ||
          (delta.tool_calls != null && (!Array.isArray(delta.tool_calls) || !delta.tool_calls.every(addCall)))) {
        valid = false;
        return;
      }
      text ||= typeof delta.content === "string" && Boolean(delta.content.trim());
      if (choice.finish_reason != null) {
        if ((choice.finish_reason !== "stop" && choice.finish_reason !== "tool_calls") ||
            (finish && finish !== choice.finish_reason)) {
          valid = false;
          return;
        }
        finish = choice.finish_reason;
      }
    },
    complete() {
      if (!valid) return false;
      if (finish === "stop") return text && calls.size === 0;
      if (finish !== "tool_calls" || !calls.size) return false;
      const ids = new Set();
      for (let index = 0; index < calls.size; index++) {
        const call = calls.get(index);
        if (!call?.id || !call.name || !object(parseProviderEvent(call.args)) || ids.has(call.id)) return false;
        ids.add(call.id);
      }
      return true;
    },
  };
}

function inspectProviderStream(checkpointing = false) {
  const decoder = new TextDecoder();
  const checkpoint = checkpointing ? inspectCheckpointOutput() : undefined;
  let buffer = "";
  let skipLF = false;
  let data = [];
  let dataSize = 0;
  let eventError = false;
  let failed = false;
  let valid = true;
  let terminal = false;
  let usage = null;
  let firstOutput;
  let lastOutput;

  function observe(payload, observedAt) {
    failed ||= eventError;
    if (payload.trim() === "[DONE]") {
      terminal = true;
      return;
    }
    const event = parseProviderEvent(payload);
    checkpoint?.observe(event);
    const choice = event?.choices?.[0];
    usage = reportedUsage(event?.usage ?? choice?.usage) ?? usage;
    failed ||= Boolean(event?.error) || choice?.finish_reason === "error";
    terminal ||= typeof choice?.finish_reason === "string" && choice.finish_reason.length > 0;
    if (hasGeneratedOutput(choice?.delta)) {
      firstOutput ??= observedAt;
      lastOutput = observedAt;
    }
  }

  return {
    get terminal() { return terminal; },
    observe(chunk, observedAt) {
      const decoded = decoder.decode(chunk, { stream: true });
      if (decoded) {
        buffer += skipLF && decoded.startsWith("\n") ? decoded.slice(1) : decoded;
        skipLF = decoded.endsWith("\r");
      }
      const lines = buffer.split(/\r\n|[\r\n]/);
      buffer = lines.pop();
      if (buffer.length > maxProviderEvent) throw new Error("Model provider event exceeds its limit");
      for (const line of lines) {
        if (line.length > maxProviderEvent) throw new Error("Model provider event exceeds its limit");
        if (line === "") {
          if (data.length) observe(data.join("\n"), observedAt);
          failed ||= eventError;
          data = [];
          dataSize = 0;
          eventError = false;
        } else if (line.startsWith("data:")) {
          dataSize += line.length;
          if (dataSize > maxProviderEvent) throw new Error("Model provider event exceeds its limit");
          data.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
        } else if (line.startsWith("event:")) {
          eventError = line.slice(6).trim() === "error";
        }
      }
    },
    finish() {
      buffer += decoder.decode();
      valid &&= buffer === "" && !data.length && !eventError;
      failed ||= eventError;
      if (buffer.startsWith("data:")) data.push(buffer.slice(5));
      if (data.length) {
        const pending = parseProviderEvent(data.join("\n"));
        usage = reportedUsage(pending?.usage ?? pending?.choices?.[0]?.usage) ?? usage;
      }
      return { succeeded: terminal && !failed, checkpointable: valid && checkpoint?.complete(), usage, firstOutput, lastOutput };
    },
  };
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function isUtf8(bytes) {
  try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); return true; }
  catch { return false; }
}

function checkpointBytes(body, generation) {
  if (!Number.isSafeInteger(body?.generation) || body.generation < 1 || body.generation >= generation ||
      typeof body.bodyBase64 !== "string" || body.bodyBase64.length > Math.ceil(maxCheckpoint / 3) * 4) return;
  const bytes = Buffer.from(body.bodyBase64, "base64");
  if (!bytes.length || bytes.length > maxCheckpoint || bytes.toString("base64") !== body.bodyBase64 || !isUtf8(bytes)) return;
  try {
    const stream = inspectProviderStream(true);
    stream.observe(bytes, 0);
    const result = stream.finish();
    if (result.succeeded && result.checkpointable && result.usage) return bytes;
  } catch {}
}

async function checkpointRequest(send, signal) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    let result;
    try { result = await send(); }
    catch { result = { status: 503 }; }
    signal.throwIfAborted();
    const status = result?.status ?? result;
    if (attempt > 0 || !(status === 408 || status === 429 || status >= 500)) return result;
    await sleep(100, undefined, { signal });
  }
}

function agentRole(profile) {
  if (profile === "orchestrator") return "orchestrator";
  if (profile === "correctness" || profile === "tests") return "reviewer";
}

function settlementPath(project, id) {
  if (!identifier.test(project) || !identifier.test(id)) throw new Error("Invalid model settlement scope");
  return `projects/${project}/model-requests/${id}`;
}

async function loadModelProvider(env) {
  const path = env.PIKA_DEVICE_MODEL_CONFIG_FILE;
  if (!path) return;
  const raw = await readFile(path, "utf8");
  let config;
  try { config = JSON.parse(raw); }
  catch { throw new Error("Invalid Device model configuration JSON"); }
  if (!object(config)) throw new Error("Invalid Device model configuration");
  const { endpoint, provider, id, version, contextWindow, maxTokens } = config;
  const url = typeof endpoint === "string" && URL.parse(endpoint);
  const loopback = ["127.0.0.1", "[::1]"].includes(url?.hostname) && env.PIKA_DEVICE_MODEL_ALLOW_LOOPBACK_HTTP === "1";
  if (!url || (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
      url.username || url.password || url.hash || url.search || !url.pathname.endsWith("/chat/completions") ||
      ![provider, version].every((value) => typeof value === "string" && identifier.test(value)) ||
      typeof id !== "string" || !/^[A-Za-z0-9_.:/@-]{1,256}$/.test(id) ||
      !Number.isSafeInteger(contextWindow) || !Number.isSafeInteger(maxTokens) || maxTokens < 1 ||
      contextWindow < maxTokens || contextWindow > 1_000_000_000) {
    throw new Error("Invalid Device model configuration");
  }
  const tokenPath = env.PIKA_DEVICE_MODEL_TOKEN_FILE ??
    (env.CREDENTIALS_DIRECTORY && join(env.CREDENTIALS_DIRECTORY, "model-token"));
  if (!tokenPath) throw new Error("Device model token file is required");
  const token = (await readFile(tokenPath, "utf8")).trim();
  if (!/^[!-~]{1,4096}$/.test(token)) throw new Error("Invalid Device model token");
  return {
    url, provider, id, version, contextWindow, maxTokens,
    containsCredential: (text) => text.includes(token),
    request: (payload, signal) => fetch(url, { method: "POST", redirect: "error", signal,
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(payload) }),
  };
}

function isProviderStream(response) {
  return response.ok && response.body && response.headers.get("content-type")?.includes("text/event-stream");
}

export async function checkDeviceModel(signal, env = process.env) {
  const model = await loadModelProvider(env);
  if (!model) throw new Error("Device model configuration is required");
  const payload = options({
    model: model.id, max_completion_tokens: Math.min(64, model.maxTokens),
    messages: [{ role: "user", content: "Reply with OK." }],
  }, model.id, model.maxTokens);

  let response;
  try { response = await model.request(payload, signal); }
  catch {
    signal.throwIfAborted();
    throw new Error("Model provider is unavailable");
  }
  if (!isProviderStream(response)) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) {
      throw new Error(`Model provider rejected authentication or access (HTTP ${response.status})`);
    }
    throw new Error(`Model provider did not return a stream (HTTP ${response.status})`);
  }

  const observer = inspectProviderStream();
  try {
    for await (const chunk of response.body) observer.observe(chunk, performance.now());
  } catch {
    signal.throwIfAborted();
    throw new Error("Model provider stream was interrupted or invalid");
  }
  const { succeeded, usage, firstOutput } = observer.finish();
  if (!succeeded) throw new Error("Model provider did not complete a response");
  if (!usage) throw new Error("Model provider did not report usage");
  if (firstOutput === undefined && usage.output === 0) throw new Error("Model provider did not generate output");
}

export async function loadModelBroker(state, env = process.env) {
  const model = await loadModelProvider(env);
  if (!model) return;
  const { url, provider, id, version, contextWindow, maxTokens } = model;
  const journal = join(state, "model-settlements");
  await mkdir(journal, { recursive: true, mode: 0o700 });
  const exportMetrics = deviceModelMetricExporter(env);

  async function submit(put, filename, record) {
    const { key, usage, telemetry } = record;
    const status = await put(settlementPath(record.project, record.id) + "/settlement",
      { key, usage, ...(telemetry === undefined ? {} : { telemetry }) }, AbortSignal.timeout(4_000));
    if (status !== 204) throw new Error("Central did not accept model settlement");
    await rm(filename, { force: true });
  }

  async function flush(put) {
    for (const name of await readdir(journal)) {
      if (!journalFile.test(name)) continue;
      const filename = join(journal, name);
      let record;
      try { record = JSON.parse(await readFile(filename, "utf8")); }
      catch (error) { if (error.code === "ENOENT") continue; throw error; }
      await submit(put, filename, record);
    }
  }

  return {
    flush,
    forLease({ job, key }, put, getCheckpoint) {
      const checkpointing = getCheckpoint && reviewJob.test(job.id ?? "");
      const generations = new Set();
      let ordinal = 0;
      let replays = 0;
      let recoveryStartedAtMs;
      let recoveryStarted;
      let recoveryDuration = 0;
      let setupFailure;
      return {
        descriptor: { id, contextWindow, maxTokens },
        containsProviderCredential: model.containsCredential,
        setupFailure: () => setupFailure,
        recovery() {
          if (replays) return {
            generations: [...generations].sort((left, right) => left - right), replays,
            startedAtMs: recoveryStartedAtMs, durationMs: recoveryDuration,
          };
        },
        async request(body, signal) {
          setupFailure = undefined;
          const payload = options(body, id, maxTokens);
          if (!payload) return brokerError(400, "Invalid Device model request");
          const output = payload.max_completion_tokens ?? payload.max_tokens;
          const input = Math.ceil(Buffer.byteLength(JSON.stringify({ messages: payload.messages, tools: payload.tools })) / 4);
          if (input > contextWindow) return brokerError(400, "Device model request exceeds the context window");
          const checkpoint = checkpointing
            ? "model-checkpoints/" + createHash("sha256").update(canonicalJson({ endpoint: url.href, provider, id, version, ordinal: ++ordinal, payload })).digest("hex")
            : undefined;
          if (checkpoint) {
            const startedAtMs = Date.now();
            const started = performance.now();
            const found = await checkpointRequest(() => getCheckpoint(checkpoint, key, signal), signal);
            if (found?.status === 200) {
              const bytes = checkpointBytes(found.body, key.generation);
              if (!bytes) return brokerError(503, "Central returned an invalid model checkpoint");
              replays++;
              generations.add(found.body.generation);
              recoveryStartedAtMs ??= startedAtMs;
              recoveryStarted ??= started;
              recoveryDuration = performance.now() - recoveryStarted;
              return new Response(bytes, { headers: sseHeaders });
            }
            if (found?.status !== 404) return brokerError(503, "Central could not verify the model checkpoint");
          }
          const requestId = randomUUID();
          const requestPath = settlementPath(job.project, requestId);
          await flush(put);
          const result = await put(requestPath + "/reservation", {
            key, provider, model: id, version, estimate: { input, output, cacheRead: 0, cacheWrite: 0 },
          }, signal, true);
          const status = result?.status ?? result;
          if (status === 402) return budgetError(result.body);
          if (status === 404 && result.body?.code === "model_rate_missing") {
            setupFailure = "model_rate_missing";
            return brokerError(503, "No rate is registered for the configured model version");
          }
          if (status !== 204) return brokerError(503, "Central did not authorize the model request");
          const filename = join(journal, requestId + ".json");
          const settle = async (usage, telemetry) => {
            const record = { id: requestId, project: job.project, key, usage, telemetry };
            const pending = filename + ".pending";
            await writeFile(pending, JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true });
            await rename(pending, filename);
            await submit(put, filename, record);
          };
          const startedAtMs = Date.now();
          const started = performance.now();
          const complete = async (outcome, usage, firstOutput, lastOutput) => {
            const span = { startedAtMs, durationMs: performance.now() - started };
            const firstOutputMs = firstOutput === undefined ? undefined : firstOutput - started;
            const generationMs = lastOutput > firstOutput ? lastOutput - firstOutput : undefined;
            try {
              await settle(usage, {
                ...span, outcome, ...(firstOutputMs === undefined ? {} : { firstOutputMs }),
                ...(generationMs === undefined ? {} : { lastOutputMs: lastOutput - started }),
              });
            } finally {
              void exportMetrics?.({
                provider, model: id, span, outcome, usage, firstOutputMs,
                outputTokensPerSecond: usage && generationMs !== undefined
                  ? usage.output * 1_000 / generationMs : undefined,
              }, agentRole(job.profile)).catch(() => {});
            }
          };
          let response;
          try {
            response = await model.request(payload, signal);
          } catch {
            await complete(signal.aborted ? "cancelled" : "failed", null);
            return brokerError(502, "Model provider is unavailable");
          }
          if (!isProviderStream(response)) {
            await response.body?.cancel().catch(() => {});
            await complete(signal.aborted ? "cancelled" : "failed", null);
            if (response.status === 401 || response.status === 403) {
              setupFailure = "model_provider_unauthorized";
              return brokerError(502, "The model provider rejected authentication or access");
            }
            return brokerError(502, "Model provider did not return a stream");
          }
          const stream = Readable.toWeb(Readable.from(async function* () {
            const observer = inspectProviderStream(Boolean(checkpoint));
            let chunks = checkpoint ? [] : undefined;
            let captured = 0;
            let terminalAt;
            let observed;
            let outcome = "cancelled";
            try {
              for await (const chunk of response.body) {
                if (!chunk.length) continue;
                observer.observe(chunk, performance.now());
                if (chunks) {
                  captured += chunk.length;
                  if (captured > maxCheckpoint) {
                    if (terminalAt !== undefined) yield* chunks.slice(terminalAt);
                    chunks = undefined;
                  } else {
                    if (observer.terminal) terminalAt ??= chunks.length;
                    chunks.push(chunk);
                    if (terminalAt !== undefined) continue;
                  }
                }
                yield chunk;
              }
              observed = observer.finish();
              outcome = observed.succeeded ? "succeeded" : "failed";
            } catch (error) {
              outcome = signal.aborted ? "cancelled" : "failed";
              throw error;
            } finally {
              observed ??= observer.finish();
              await complete(outcome, observed.usage, observed.firstOutput, observed.lastOutput);
            }
            if (chunks && terminalAt !== undefined) {
              if (observed.succeeded && observed.checkpointable && observed.usage && !signal.aborted) {
                const bytes = Buffer.concat(chunks, captured);
                if (isUtf8(bytes)) {
                  const bodyBase64 = bytes.toString("base64");
                  await checkpointRequest(() => put(checkpoint, { key, modelRequestId: requestId, bodyBase64 }, signal), signal);
                }
              }
              yield* chunks.slice(terminalAt);
            }
          }(), { objectMode: false }));
          return new Response(stream, { headers: sseHeaders });
        },
      };
    },
  };
}
