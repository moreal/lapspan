import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";

test("CLI exports separate turns, agent and tool spans without session content", async (context) => {
  const cwd = await mkdtemp(join(tmpdir(), "pika-telemetry-"));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  const config = join(cwd, ".pika-pi");
  const skill = join(config, "SKILL.md");
  await mkdir(config);
  await writeFile(join(config, "config.toml"), '[skills]\nsample = "SKILL.md"\n[agents.telemetry-test]\nskills = ["sample"]\n');
  await writeFile(skill, "---\nname: sample\ndescription: Example\n---\nPRIVATE_SKILL_BODY\n");

  const received: { path: string; body: string; header: string | undefined }[] = [];
  const collector = createServer(async (request, response) => {
    received.push({ path: request.url ?? "", body: await text(request), header: request.headers.authorization });
    response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
  });
  await new Promise<void>((resolve, reject) => collector.once("error", reject).listen(0, "127.0.0.1", resolve));
  const closeCollector = () => new Promise<void>((resolve) => collector.close(() => resolve()));
  context.after(() => collector.listening ? closeCollector() : undefined);
  const address = collector.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OTEL_")));
  async function cli(...args: string[]) {
    const packaged = process.env.PIKA_TEST_CLI;
    const command = packaged ?? process.execPath;
    const launcherArgs = packaged ? [] : ["--experimental-import-meta-resolve", join(import.meta.dirname, "../cli/pika-pi.mjs")];
    const child = spawn(command, [...launcherArgs, ...args, "-"], {
      cwd,
      env: {
        ...env,
        PIKA_SESSIONS_DIR: join(cwd, "sessions"),
        OTEL_EXPORTER_OTLP_ENDPOINT: `${origin}/collector`,
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `${origin}/metrics`,
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
        OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer%20PRIVATE_HEADER",
        OTEL_EXPORTER_OTLP_TIMEOUT: "400",
      },
    });
    child.stdin.end("PRIVATE_PROMPT");
    const exit = new Promise((resolve, reject) => child.once("error", reject).once("close", resolve));
    const [stdout, stderr, status] = await Promise.all([text(child.stdout), text(child.stderr), exit]);
    return { stdout, stderr, status };
  }

  const first = await cli("run", "--fixture", "telemetry-test");
  assert.equal(first.status, 0, first.stderr);
  const { sessionId } = JSON.parse(first.stdout);
  const second = await cli("resume", "--fixture", sessionId);
  assert.equal(second.status, 0, second.stderr);
  await rm(skill);
  const failure = await cli("resume", "--fixture", sessionId);
  assert.equal(failure.status, 1);

  const traces = received.filter(({ path }) => path === "/collector/v1/traces");
  const metrics = received.filter(({ path }) => path === "/metrics");
  assert.equal(traces.length, 3);
  assert.equal(metrics.length, 3);
  const traceIds = new Set<string>();
  for (const [index, { body }] of traces.entries()) {
    const [{ scopeSpans: [{ spans }] }] = JSON.parse(body).resourceSpans;
    const root = spans.find(({ name }: { name: string }) => name === "pika.turn");
    const agent = spans.find(({ name }: { name: string }) => name === "pika.agent");
    assert.match(root.traceId, /^[0-9a-f]{32}$/);
    assert.equal(root.parentSpanId, undefined);
    assert.equal(agent.parentSpanId, root.spanId);
    assert.equal(agent.traceId, root.traceId);
    assert.ok(root.attributes.some(({ key, value }) => key === "pika.session.id" && value.stringValue === sessionId));
    traceIds.add(root.traceId);
    if (index === 2) {
      assert.equal(root.status.code, 2);
      assert.equal(agent.status.code, 2);
    } else {
      const tool = spans.find(({ name }: { name: string }) => name === "pika.tool");
      assert.equal(tool.parentSpanId, agent.spanId);
      assert.equal(tool.traceId, root.traceId);
    }
  }
  assert.equal(traceIds.size, 3);
  for (const { body, header } of received) {
    assert.equal(header, "Bearer PRIVATE_HEADER");
    assert.doesNotMatch(body, /PRIVATE_|SKILL\.md/);
  }
  for (const { body } of metrics) {
    assert.ok(!body.includes(sessionId));
    const [{ scopeMetrics: [{ metrics: data }] }] = JSON.parse(body).resourceMetrics;
    assert.equal(data[0].name, "pika.agent.duration");
    assert.equal(data[0].histogram.dataPoints[0].count, "1");
  }
  await closeCollector();
  await writeFile(skill, "---\nname: sample\ndescription: Example\n---\nAvailable.\n");
  const offline = await cli("resume", "--fixture", sessionId);
  assert.equal(offline.status, 0, offline.stderr);
});
