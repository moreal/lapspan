import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const [central, adminFile, packagesFile] = process.argv.slice(2);
const packages = JSON.parse(await readFile(packagesFile, "utf8"));
const admin = (await readFile(adminFile, "utf8")).trim();
const mode = process.platform;
const project = "review-verification-" + randomBytes(8).toString("hex");
const enrollment = randomBytes(32).toString("hex");
const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const location = await mkdtemp(join(tmpdir(), "pika-device-pi-"));
const profilesFile = join(location, "profiles.json");
const enrollmentFile = join(location, "enrollment-token");
const patchFile = join(location, "review.patch");
const names = ["correctness", "tests"];
const run = promisify(execFile);

async function profile(name) {
  const root = packages[name];
  const manifest = JSON.parse(await readFile(join(root, "share/pika-pi/runtime.json"), "utf8"));
  const closure = (await run("nix", ["--extra-experimental-features", "nix-command", "path-info", "--recursive", root])).stdout.trim();
  const argv = [manifest.executable, ...manifest.args, "--device-review"];
  if (mode === "linux") {
    const runtimePathsFile = join(location, name + "-closure");
    await writeFile(runtimePathsFile, closure + "\n");
    return { argv, runtimePathsFile, deviceTimings: true };
  }
  const runtimeDirs = [];
  const runtimeFiles = [];
  for (const path of closure.split("\n")) {
    const info = await stat(path);
    (info.isDirectory() ? runtimeDirs : runtimeFiles).push(path);
  }
  return { argv, runtimeDirs, runtimeFiles, deviceTimings: true };
}

async function cli(group, ...args) {
  const receiver = process.env.PIKA_TEST_SUBMISSION_TRACES_ENDPOINT;
  const output = await run(join(packages["pika-pi"], "bin/pika-pi"), [group, ...args], {
    env: { ...process.env, PIKA_CENTRAL_URL: central, PIKA_CENTRAL_ALLOW_LOOPBACK_HTTP: "1", PIKA_ADMIN_TOKEN_FILE: adminFile,
      ...(receiver && group === "review" && args[0] === "submit"
        ? { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: receiver, OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
          OTEL_EXPORTER_OTLP_HEADERS: process.env.PIKA_TEST_SUBMISSION_TRACES_HEADERS } : {}),
    },
  });
  return JSON.parse(output.stdout);
}

const jobCli = (...args) => cli("device-review", ...args);
const workflowCli = (...args) => cli("review", ...args);

let child;
try {
  const profiles = ["orchestrator", ...names];
  const entries = await Promise.all(profiles.map(async (name) => [name, await profile(name)]));
  await writeFile(profilesFile, JSON.stringify(Object.fromEntries(entries)));
  await writeFile(enrollmentFile, enrollment, { mode: 0o600 });
  await writeFile(patchFile, [
    "diff --git a/src/settings.rs b/src/settings.rs",
    "--- a/src/settings.rs",
    "+++ b/src/settings.rs",
    "@@ -1 +1,2 @@",
    " pub fn settings() {}",
    "+// TODO check failed saves",
    "",
  ].join("\n"));

  const registered = await fetch(new URL("/v1/admin/devices/" + project, central), {
    method: "PUT",
    headers: { authorization: "Bearer " + admin, "content-type": "application/json" },
    body: JSON.stringify({ enrollment_token: enrollment, projects: [project], profiles, capacity: 2 }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(registered.status, 201, await registered.text());

  const jobs = await Promise.all(names.map(async (name) => {
    const id = project + "-" + name;
    const arguments_ = ["submit", project, name, revision, patchFile, id];
    assert.deepEqual(await jobCli(...arguments_), { id });
    assert.deepEqual(await jobCli(...arguments_), { id });
    return [name, id];
  }));

  child = spawn(join(packages.device, "bin/pika-pi-device"), [], {
    env: { ...process.env, PIKA_CENTRAL_URL: central, PIKA_DEVICE_ALLOW_LOOPBACK_HTTP: "1",
      PIKA_DEVICE_ID: project, PIKA_DEVICE_CAPACITY: "2", STATE_DIRECTORY: join(location, "device"),
      PIKA_DEVICE_PROFILES_FILE: profilesFile, PIKA_ENROLLMENT_TOKEN_FILE: enrollmentFile },
    stdio: "inherit",
  });

  for (const [name, id] of jobs) {
    let job;
    for (let attempt = 0; attempt < 80; attempt++) {
      assert.equal(child.exitCode, null, "Device stopped before completing its review");
      job = await jobCli("status", id);
      if (job.state === "succeeded" || job.state === "failed") break;
      await sleep(100);
    }
    assert.equal(job.state, "succeeded", JSON.stringify(job.attempts));
    assert.equal(job.attempts.length, 1);
    const output = job.attempts[0].output;
    assert.equal(output.revision, revision);
    assert.equal(output.artifactSha256, job.job.input.artifact.sha256);
    assert.equal(output.piVersion, "1.7.0");
    assert.equal(output.usage.source, "fixture");
    assert.equal(output.report.profile, name);
    assert.equal(output.report.evidence[0].file, "src/settings.rs");
    assert.equal(output.report.evidence[0].line, 2);
    assert.deepEqual(output.toolCalls, [{ name: "review_patch", ok: true }]);
    assert.equal(output.toolEvents[0].span.parentSpanId, output.span.spanId);
    const events = await jobCli("events", id);
    assert.deepEqual(events.map(({ kind }) => kind), ["queued", "leased", "succeeded"]);
    assert.deepEqual(await jobCli("events", id, String(events[1].cursor)), events.slice(2));
  }

  const workflow = project + "-swarm";
  const submission = ["submit", project, revision, patchFile, "Check settings behavior and coverage.", workflow];
  const traceFile = process.env.PIKA_TEST_TRACE_FILE;
  if (traceFile) assert.ok(child.kill("SIGSTOP"), "Could not pause the test Device");
  try {
    assert.deepEqual(await workflowCli(...submission), { id: workflow });
    assert.deepEqual(await workflowCli(...submission), { id: workflow });
    if (traceFile) {
      let state;
      for (let attempt = 0; attempt < 50 && state !== "queued"; attempt++) {
        state = (await workflowCli("status", workflow)).stages?.plan?.state;
        if (state !== "queued") await sleep(100);
      }
      assert.equal(state, "queued");
      await sleep(250);
    }
  } finally {
    if (traceFile) child.kill("SIGCONT");
  }
  let status;
  for (let attempt = 0; attempt < 80; attempt++) {
    assert.equal(child.exitCode, null, "Device stopped before completing the workflow");
    status = await workflowCli("status", workflow);
    if (["completed", "partial", "failed"].includes(status.phase)) break;
    await sleep(150);
  }
  assert.equal(status.phase, "completed", JSON.stringify({ phase: status.phase, error: status.error }));
  assert.equal(status.findings.length, 2);
  assert.ok(status.findings.every(({ file, line, severity }) => file === "src/settings.rs" && line === 2 && severity === "warning"));
  assert.equal(new Set(Object.values(status.stages).map((stage) => stage.attempts[0].output.sessionId)).size, 4);
  const plan = status.stages.plan.attempts[0].output;
  const synthesis = status.stages.synthesis.attempts[0].output;
  assert.equal(plan.actions.length, 1);
  assert.equal(plan.actions[0].type, "swarm");
  assert.equal(plan.actions[0].workflow, "review");
  assert.deepEqual(plan.actions[0].workers.map(({ slot }) => slot).sort(), [...names].sort());
  const swarm = plan.toolEvents.find((event) => event.name === "swarm" && event.ok);
  assert.ok(swarm);
  for (const name of names) {
    const turn = status.stages[name].attempts[0].output;
    assert.equal(turn.span.traceId, status.traceId);
    assert.equal(turn.span.parentSpanId, swarm.span.spanId);
  }
  assert.equal(synthesis.span.parentSpanId, plan.span.spanId);
  if (traceFile) {
    let spans;
    for (let attempt = 0; attempt < 50 && !spans; attempt++) {
      const file = await readFile(traceFile, "utf8");
      const traces = file.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
      spans = traces.flatMap((entry) => entry.resourceSpans)
        .flatMap((resource) => resource.scopeSpans)
        .flatMap((scope) => scope.spans)
        .filter((span) => span.traceId === status.traceId);
      if (!spans.some(({ name }) => name === "pika.review")) {
        spans = undefined;
        await sleep(100);
      }
    }
    assert.ok(spans, "Central did not send the completed review to OTLP");
    assert.doesNotMatch(JSON.stringify(spans), /TODO check failed saves|Check settings behavior|src\/settings\.rs|artifactSha256/);
    const root = spans.find(({ name }) => name === "pika.review");
    assert.ok(root);
    assert.match(root.parentSpanId, /^[a-f0-9]{16}$/);
    if (process.env.PIKA_TEST_SUBMISSION_TRACES_ENDPOINT) {
      const submitted = spans.find(({ name }) => name === "pika.review.submit");
      assert.ok(submitted);
      assert.equal(submitted.parentSpanId, undefined);
      assert.equal(root.parentSpanId, submitted.spanId);
    }
    assert.equal(new Set(spans.map(({ spanId }) => spanId)).size, spans.length);
    const stageOf = (span) => span.attributes.find(({ key }) => key === "pika.stage")?.value.stringValue;
    const spanFor = (name, stage) => spans.find((s) => s.name === name && stageOf(s) === stage);
    for (const [stage, job] of Object.entries(status.stages)) {
      const wait = spanFor("pika.queue.wait", stage);
      const attempt = spanFor("pika.device.attempt", stage);
      const agent = spanFor("pika.agent", stage);
      assert.ok(wait && attempt && agent, stage);
      assert.equal(wait.endTimeUnixNano, attempt.startTimeUnixNano);
      assert.equal(attempt.startTimeUnixNano, String(BigInt(job.attempts[0].started_at_ms) * 1_000_000n));
      assert.equal(agent.parentSpanId, attempt.spanId);
      assert.equal(agent.spanId, job.attempts[0].output.span.spanId);
      assert.equal(wait.parentSpanId, attempt.parentSpanId);
      const startup = ["pika.input.verify", "pika.sandbox.prepare", "pika.input.transfer"]
        .map((name) => spanFor(name, stage));
      let previousEnd = 0n;
      for (const span of startup) {
        assert.ok(span, `Missing sandbox startup span for ${stage}`);
        assert.equal(span.parentSpanId, attempt.spanId);
        assert.ok(BigInt(span.startTimeUnixNano) >= previousEnd);
        previousEnd = BigInt(span.endTimeUnixNano);
        assert.ok(previousEnd >= BigInt(span.startTimeUnixNano));
      }
      assert.ok(BigInt(agent.startTimeUnixNano) >= previousEnd);
      if (names.includes(stage)) {
        assert.equal(attempt.parentSpanId, job.attempts[0].output.span.parentSpanId);
        assert.equal(spans.find(({ spanId }) => spanId === attempt.parentSpanId)?.name, "pika.swarm");
      }
    }
    assert.equal(spanFor("pika.device.attempt", "plan").parentSpanId, root.spanId);
    assert.equal(plan.span.parentSpanId, root.spanId);
    const planWait = spanFor("pika.queue.wait", "plan");
    assert.ok(BigInt(planWait.endTimeUnixNano) - BigInt(planWait.startTimeUnixNano) >= 200_000_000n);
  }
  console.log("PASS: packaged CLI and Device handled named swarm scheduling, synthesis and stored review evidence");
} finally {
  try {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
  } finally {
    await rm(location, { force: true, recursive: true });
  }
}
