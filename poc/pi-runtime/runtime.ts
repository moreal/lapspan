import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { parse as parseToml } from "@iarna/toml";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ResourceLoader } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createReviewTurn, isRecord, parseReview } from "./review.ts";

type Role = "orchestrator" | "reviewer";

type RunRequest = {
  version: 1;
  role: Role;
  prompt: string;
  review?: ReturnType<typeof parseReview>;
  traceId?: string;
  parentSpanId?: string;
};

type Span = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startedAtMs: number;
  durationMs: number;
};

type ToolEvent = {
  id: string;
  name: string;
  request: unknown;
  response: unknown;
  ok: boolean;
  span: Span;
};

type RunResult = {
  version: 1;
  ok: true;
  role: Role;
  sessionId: string;
  piVersion: string;
  skills: string[];
  tools: string[];
  toolCalls: { name: string; ok: boolean }[];
  reply: string;
  usage: {
    source: "fixture";
    currency: "USD";
    modelCalls: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    totalTokens: number;
    cost: number;
  };
  messages: { role: "user" | "assistant" | "tool"; text: string; toolCallId?: string }[];
  span: Span;
  toolEvents: ToolEvent[];
} & ReturnType<ReturnType<typeof createReviewTurn>["output"]>;

function isTraceIdentifier(value: unknown, length: number): value is string {
  return typeof value === "string" && value.length === length &&
    /^[0-9a-f]+$/.test(value) && /[1-9a-f]/.test(value);
}

function startSpan(traceId: string, parentSpanId?: string) {
  const span = {
    traceId,
    spanId: randomBytes(8).toString("hex"),
    ...(parentSpanId ? { parentSpanId } : {}),
    startedAtMs: Date.now(),
  };
  const started = performance.now();
  return { span, finish: (): Span => ({ ...span, durationMs: performance.now() - started }) };
}

const maxPayloadBytes = 16 * 1024;

function capturePayload(value: unknown): unknown {
  try {
    const json = JSON.stringify(value ?? null);
    if (json === undefined) return null;
    const bytes = Buffer.from(json);
    if (bytes.length <= maxPayloadBytes) return JSON.parse(json);
    return {
      truncated: true,
      preview: bytes.subarray(0, (maxPayloadBytes - 128) / 2).toString("utf8"),
    };
  } catch {
    return { unavailable: true };
  }
}

export function parseRequest(value: unknown): RunRequest {
  if (!isRecord(value) || value.version !== 1) {
    throw new Error("Expected a Pi runtime request with version 1");
  }
  const { role, prompt } = value;
  if (role !== "orchestrator" && role !== "reviewer") {
    throw new Error("Expected the orchestrator or reviewer role");
  }
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("Expected a nonempty prompt");
  }
  if (value.command !== undefined && value.command !== "review") {
    throw new Error("Expected the review command");
  }
  const { traceId, parentSpanId } = value;
  if (traceId !== undefined && !isTraceIdentifier(traceId, 32)) {
    throw new Error("Expected a valid traceId");
  }
  if (parentSpanId !== undefined && (traceId === undefined || !isTraceIdentifier(parentSpanId, 16))) {
    throw new Error("Expected a valid parentSpanId with a traceId");
  }
  return {
    version: 1,
    role,
    prompt,
    review: value.command === "review" ? parseReview(value) : undefined,
    traceId,
    parentSpanId,
  };
}

async function readRole(role: Role) {
  const config: unknown = parseToml(await readFile(join(import.meta.dirname, "roles.toml"), "utf8"));
  const roles = isRecord(config) ? config.roles : undefined;
  const profile = isRecord(roles) ? roles[role] : undefined;
  if (!isRecord(profile) ||
      !Array.isArray(profile.skills) ||
      profile.skills.length !== 1 ||
      typeof profile.skills[0] !== "string" ||
      !/^[a-z]+(?:-[a-z]+)*$/.test(profile.skills[0]) ||
      !Array.isArray(profile.tools) ||
      profile.tools.length !== 1 ||
      profile.tools[0] !== "read" ||
      !Array.isArray(profile.review_tools) ||
      !profile.review_tools.every((tool) => typeof tool === "string")) {
    throw new Error(`Invalid offline fixture profile for ${role}`);
  }
  return { skillName: profile.skills[0], tools: [profile.tools[0]], reviewTools: profile.review_tools };
}

const sdkPackage = "@earendil-works/pi-coding-agent";
const expectedPiVersion = "1.7.0";
const fixtureProvider = "pika-fixture";
const fixtureModel = "skill-reader";
const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

async function loadPi(installed: string | undefined) {
  const sdkEntry = installed
    ? pathToFileURL(await realpath(resolve(installed, "dist/index.js"))).href
    : import.meta.resolve(sdkPackage);
  const sdkRoot = dirname(dirname(fileURLToPath(sdkEntry)));
  const manifest = JSON.parse(await readFile(join(sdkRoot, "package.json"), "utf8"));
  if (!isRecord(manifest) || manifest.name !== sdkPackage || manifest.version !== expectedPiVersion) {
    throw new Error(`Expected ${sdkPackage} ${expectedPiVersion}`);
  }

  const sdk: typeof import("@earendil-works/pi-coding-agent") = await import(sdkEntry);
  const piAi: typeof import("@earendil-works/pi-ai") =
    await import(import.meta.resolve("@earendil-works/pi-ai", sdkEntry));
  const events: typeof import("@earendil-works/pi-ai/utils/event-stream") =
    await import(import.meta.resolve("@earendil-works/pi-ai/utils/event-stream", sdkEntry));
  const { Type }: typeof import("typebox") = await import(import.meta.resolve("typebox", sdkEntry));
  return { sdk, piAi, events, Type };
}

export async function runSession(
  request: RunRequest,
  options: { sdkDir?: string; artifactPath?: string } = {},
): Promise<RunResult> {
  const turnSpan = startSpan(request.traceId ?? randomBytes(16).toString("hex"), request.parentSpanId);
  const { sdk, piAi, events, Type } = await loadPi(options.sdkDir ?? process.env.PI_SDK_DIR);
  const { skillName, tools, reviewTools } = await readRole(request.role);
  const review = request.review;
  const turn = review
    ? createReviewTurn(review, Type, sdk.defineTool, options.artifactPath ?? process.env.PIKA_SANDBOX_INPUT)
    : undefined;
  const customReviewTools = turn?.tools ?? [];
  if (customReviewTools.some((tool) => !reviewTools.includes(tool.name))) {
    throw new Error("Review tools are missing from the role policy");
  }
  const skills = sdk.loadSkillsFromDir({
    dir: join(import.meta.dirname, "skills", skillName),
    source: "pika-pi",
  });
  const [skill] = skills.skills;
  if (skills.diagnostics.length || skills.skills.length !== 1 ||
      skill.name !== skillName || skill.disableModelInvocation) {
    throw new Error(`Expected one model-visible skill named ${skillName}`);
  }

  const scratch = options.artifactPath ? process.cwd() : tmpdir();
  const cwd = await mkdtemp(join(scratch, "pika-pi-"));
  try {
    const resourceLoader: ResourceLoader = {
      getExtensions: () => ({ extensions: [], errors: [], runtime: sdk.createExtensionRuntime() }),
      getSkills: () => skills,
      getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => undefined,
      getSystemPromptSource: () => undefined,
      getAppendSystemPrompt: () => [],
      getAppendSystemPromptSources: () => [],
      extendResources: () => {},
      reload: async () => {},
    };
    const modelRuntime = await sdk.ModelRuntime.create({
      authPath: join(cwd, "auth.json"),
      modelsPath: null,
      modelsStorePath: join(cwd, "models-cache.json"),
      refreshOnCreate: false,
      allowModelNetwork: false,
    });

    const visibleSkills: string[] = [];
    const visibleTools: string[] = [];
    modelRuntime.registerProvider(fixtureProvider, {
      api: fixtureProvider,
      baseUrl: "https://fixture.invalid",
      apiKey: "offline-fixture",
      models: [{
        id: fixtureModel,
        name: "Offline skill reader",
        reasoning: false,
        input: ["text"],
        cost: zeroCost,
        contextWindow: 8_192,
        maxTokens: 1_024,
      }],
      streamSimple(model, context) {
        const results = context.messages.filter((message) => message.role === "toolResult");
        const result = results.at(-1);
        if (result?.isError) throw new Error(piAi.contentText(result.content));
        if (!result) {
          const system = context.messages.find((message) => message.role === "system");
          const prompt = system ? piAi.getSystemMessageText(system) : "";
          const skillBlock = /<available_skills>([\s\S]*?)<\/available_skills>/.exec(prompt)?.[1] ?? "";
          visibleSkills.push(...Array.from(skillBlock.matchAll(/<name>([^<]+)<\/name>/g), (match) => match[1]));
          visibleTools.push(...(system?.toolsAdded?.map((tool) => tool.name) ?? []));
          if (visibleSkills.length !== 1 || visibleSkills[0] !== skill.name) {
            throw new Error("The model did not receive its role's skill");
          }
        }
        const user = context.messages.findLast((message) => message.role === "user");
        const call = turn
          ? turn.call(results.length, piAi.contentText(user?.content ?? ""))
          : !result ? {
            type: "toolCall",
            id: "load-skill",
            name: "read",
            arguments: { path: skill.filePath },
          } as const : undefined;
        const content: AssistantMessage["content"] = call
          ? [call]
          : [{ type: "text", text: piAi.contentText(result?.content ?? "") }];
        const stopReason = call ? "toolUse" : "stop";

        const stream = events.createAssistantMessageEventStream();
        const message: AssistantMessage = {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          content,
          stopReason,
          usage: { ...zeroUsage, cost: { ...zeroCost, total: 0 } },
          timestamp: Date.now(),
        };
        stream.push({ type: "start", partial: { ...message, content: [] } });
        stream.push({ type: "done", reason: stopReason, message });
        return stream;
      },
    });

    const model = modelRuntime.getModel(fixtureProvider, fixtureModel);
    if (!model) throw new Error("Pi failed to register the fixture model");
    async function allowSkill(path: string) {
      if (path !== skill.filePath) throw new Error("The file is outside the role's skill");
    }
    const read = sdk.createReadToolDefinition(cwd, {
      operations: {
        access: allowSkill,
        async readFile(path) {
          await allowSkill(path);
          return await readFile(path);
        },
      },
    });
    const { session } = await sdk.createAgentSession({
      cwd,
      agentDir: cwd,
      modelRuntime,
      model,
      thinkingLevel: "off",
      sessionManager: sdk.SessionManager.inMemory(cwd),
      settingsManager: sdk.SettingsManager.inMemory({ retry: { enabled: false } }),
      resourceLoader,
      tools: [...tools, ...customReviewTools.map((tool) => tool.name)],
      customTools: [sdk.defineTool(read), ...customReviewTools],
    });

    const toolCalls: RunResult["toolCalls"] = [];
    const toolEvents: ToolEvent[] = [];
    const pendingTools = new Map<string, { request: unknown; timing: ReturnType<typeof startSpan> }>();
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "tool_execution_start") {
        const parent = event.parentToolCallId ? pendingTools.get(event.parentToolCallId) : undefined;
        pendingTools.set(event.toolCallId, {
          request: capturePayload(event.args),
          timing: startSpan(turnSpan.span.traceId, parent?.timing.span.spanId ?? turnSpan.span.spanId),
        });
      } else if (event.type === "tool_execution_end") {
        toolCalls.push({ name: event.toolName, ok: !event.isError });
        const pending = pendingTools.get(event.toolCallId);
        if (pending) {
          toolEvents.push({
            id: event.toolCallId,
            name: event.toolName,
            request: pending.request,
            response: capturePayload(event.result),
            ok: !event.isError,
            span: pending.timing.finish(),
          });
          pendingTools.delete(event.toolCallId);
        }
      }
    });

    try {
      const prompt = review?.role === "orchestrator" && review.phase === "synthesize"
        ? JSON.stringify({ prompt: request.prompt, reports: review.reports })
        : request.prompt;
      await session.prompt(prompt, { expandPromptTemplates: false });
      const reply = session.messages.at(-1);
      if (reply?.role !== "assistant" || reply.stopReason !== "stop") {
        throw new Error(reply?.role === "assistant" ? reply.errorMessage ?? "Pi turn failed" : "Pi returned no assistant reply");
      }
      const usage: RunResult["usage"] = {
        source: "fixture", currency: "USD", modelCalls: 0, ...zeroUsage, cost: 0,
      };
      for (const message of session.messages) {
        if (message.role !== "assistant") continue;
        usage.modelCalls++;
        usage.input += message.usage.input;
        usage.output += message.usage.output;
        usage.cacheRead += message.usage.cacheRead;
        usage.cacheWrite += message.usage.cacheWrite;
        usage.totalTokens += message.usage.totalTokens;
        usage.cost += message.usage.cost.total;
      }
      const messages = session.messages.flatMap((message): RunResult["messages"] => {
        switch (message.role) {
          case "user":
            return [{ role: "user", text: request.prompt }];
          case "assistant": {
            const content = piAi.contentText(message.content);
            const calls = message.content.flatMap((item): RunResult["messages"] => item.type === "toolCall"
              ? [{ role: "assistant", text: `Called ${item.name}`, toolCallId: item.id }]
              : []);
            return [
              ...(content ? [{ role: "assistant" as const, text: content }] : []),
              ...calls,
            ];
          }
          case "toolResult":
            return [{
              role: "tool",
              text: `${message.toolName}: ${message.isError ? "failed" : "completed"}`,
              toolCallId: message.toolCallId,
            }];
          default:
            return [];
        }
      });
      return {
        version: 1,
        ok: true,
        role: request.role,
        sessionId: session.sessionId,
        piVersion: expectedPiVersion,
        skills: visibleSkills,
        tools: visibleTools,
        toolCalls,
        reply: piAi.contentText(reply.content),
        messages,
        span: turnSpan.finish(),
        toolEvents,
        usage,
        ...turn?.output(),
      };
    } finally {
      unsubscribe();
      session.dispose();
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
