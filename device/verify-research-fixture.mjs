import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:https";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const [profilesPath, tlsKey, tlsCert, archivePath, documentPath] = process.argv.slice(2);
const model = "linux-fixture-v1";
const modelCapability = "model.research." + sha256(model).slice(0, 48);
const profile = "research-trial";
const device = "linux-smoke";
const project = "local.research";
const profiles = JSON.parse(await readFile(profilesPath, "utf8"));
const runtimePaths = (await readFile(profiles[profile].runtimePathsFile, "utf8")).trim().split("\n");
const runtimeDigest = sha256([...new Set(runtimePaths)].sort().join("\n") + "\n");
const tls = { key: await readFile(tlsKey), cert: await readFile(tlsCert) };
const archive = await readFile(archivePath);
const revision = JSON.parse(archive).revision;
const repositoryDigest = sha256(archive);
const document = JSON.parse(await readFile(documentPath, "utf8"));
const repositoryCapability = "research.repo." + sha256([project, revision, repositoryDigest].join("\n")).slice(0, 48);
const documentCapabilities = document ? ["research.doc." + sha256([project, document.sha256].join("\n")).slice(0, 48)] : [];
const planDigest = "b".repeat(64);
const enrollment = "a".repeat(64);
const providerToken = "synthetic-research-token";
const timeoutMs = profiles[profile].timeoutMs;
const capabilities = ["research.trial", "sandbox.bubblewrap", "model.broker", "limit.cpu", "limit.memory",
  "limit.processes", "sandbox.attempt-timeout", "sandbox.attempt-resources", modelCapability];
const task = { id: "case-1", input: "LINUX_FIXTURE_INPUT", snapshot: "SHARED_SOURCE", sourceRun: "UNSHARED_SOURCE_RUN" };
const armSnapshot = "ARM_FROZEN_SOURCE";
const implementation = "Proposed fixture change.";
const checkoutOutput = "Changed the frozen checkout and checked the result.";

function trial(id, memoryMiB, checkout = false) {
  const pin = checkout ? { revision, repositoryDigest, ...(document && { documentDigest: document.sha256 }) }
    : { revision: "frozen-revision", snapshot: armSnapshot };
  const arm = { id: "baseline", model, skill: "fixture-skill", ...pin,
    instructions: "Use the frozen source.", network: checkout && document ? "allowlisted" : "none", memoryMiB, timeoutMs };
  return {
    id, profile, project, required_capabilities: checkout ? [...capabilities, repositoryCapability, ...documentCapabilities] : capabilities,
    input: { kind: "research", stage: "trial", project, subject: "implementation", jobId: id, planDigest,
      arm, task, trialId: id, sandboxResources: { cpuPercent: 100, memoryBytes: memoryMiB * 1024 ** 2, maxProcesses: 128 },
      sandboxTimeoutMs: timeoutMs },
  };
}

const jobs = [trial("smoke-ready", 512), trial("smoke-checkout", 512, true), trial("smoke-drift", 640)];
const key = (job) => ({ job: job.id, generation: 1, device, worker: "worker-1" });
const reservations = new Set();
const settlements = new Set();
const completions = new Map();
const cleaned = new Set();
const modelSteps = new Map();
let claims = 0;
let requests = 0;
let enrolledToken;
let failure;

function send(response, code, body) {
  if (body) response.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
  else response.writeHead(code).end();
}

function fixtureResponse(response, index, action) {
  const [name, args] = action ?? [];
  const output = name ? [{ id: "fc_" + index, call_id: "call_" + index, type: "function_call", name,
    arguments: JSON.stringify(args) }] : [];
  const events = output.flatMap((item, output_index) => [
    { type: "response.output_item.added", output_index, item },
    { type: "response.output_item.done", output_index, item },
  ]);
  events.push({ type: "response.completed", response: { id: "resp_" + index, status: "completed", output,
    usage: { input_tokens: 24, output_tokens: 18, input_tokens_details: { cached_tokens: 0 } } } });
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""));
}

function verifySuccess(job, result) {
  const checkout = Boolean(job.input.arm.repositoryDigest);
  assert.equal(result.state, "succeeded", result.output.reason);
  assert.equal(result.output.stage, "trial");
  assert.equal(result.output.planDigest, planDigest);
  const observation = result.output.observation;
  assert.equal(observation.output, checkout ? checkoutOutput : implementation);
  assert.equal(observation.complete, true);
  assert.deepEqual(observation.actual, job.input.arm);
  assert.ok(observation.durationMs > 0 && observation.durationMs <= timeoutMs);
  assert.ok(observation.events.some(({ name }) => name === "complete_project_turn"));
  assert.deepEqual(observation.sandbox, {
    ...job.input.sandboxResources, network: job.input.arm.network, workspace: "ephemeral", timeoutMs, runtimeDigest,
    modelProvider: "fixture", modelVersion: "fixture-version-1", inputDigest: sha256(JSON.stringify({
      input: task.input, ...(!checkout && { snapshot: armSnapshot }),
    })), instructionsDigest: sha256(job.input.arm.instructions),
  });
  if (checkout) {
    assert.deepEqual(observation.repository, { digest: repositoryDigest, revision,
      build: { exitCode: 0, output: "built 42" }, test: { exitCode: 0, output: "tested 42" } });
    assert.equal(observation.documentDigest, document?.sha256);
    assert.deepEqual(observation.events.slice(-2).map(({ name }) => name), ["build", "test"]);
  }
}

function report(response) {
  if (failure) return send(response, 500, { error: failure });
  if (completions.size !== jobs.length || cleaned.size !== jobs.length) return send(response, 425);
  assert.equal(reservations.size, requests);
  assert.equal(settlements.size, requests);
  const observation = completions.get("smoke-checkout").output.observation;
  return send(response, 200, { successfulTrial: true, mismatchRejected: true, settlements: settlements.size,
    confirmedCleanups: cleaned.size, sandbox: observation.sandbox, repository: observation.repository,
    documentDigest: observation.documentDigest });
}

createServer(tls, async (request, response) => {
  try {
    const path = request.url;
    if (path === "/smoke") return report(response);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const body = raw ? JSON.parse(raw) : {};
    if (path === "/v1/responses") {
      if (request.headers.authorization !== "Bearer " + providerToken) throw new Error("invalid fixture provider authentication");
      assert.equal(body.model, model);
      assert.equal(body.store, false);
      assert.ok(reservations.size > requests);
      assert.doesNotMatch(raw, /SHARED_SOURCE|UNSHARED_SOURCE_RUN|synthetic-research-token/);
      const id = jobs[claims - 1].id;
      const step = modelSteps.get(id) ?? 0;
      modelSteps.set(id, step + 1);
      let action;
      if (id === "smoke-ready") {
        assert.deepEqual(body.tools.map(({ name }) => name), ["complete_project_turn"]);
        if (!step) {
          assert.match(raw, /LINUX_FIXTURE_INPUT/);
          assert.match(raw, /ARM_FROZEN_SOURCE/);
          action = ["complete_project_turn", { output: implementation }];
        }
      } else {
        assert.equal(id, "smoke-checkout");
        assert.doesNotMatch(raw, /ARM_FROZEN_SOURCE/);
        const tools = body.tools.map(({ name }) => name).sort();
        assert.deepEqual(tools, ["complete_project_turn", "edit", "list_repository", "read", "write"]);
        if (step === 0) {
          assert.match(raw, /LINUX_FIXTURE_INPUT/);
          if (document) {
            assert.ok(raw.includes(document.url));
            assert.ok(raw.includes(document.marker));
          }
          action = ["list_repository", { cursor: 0 }];
        } else if (step === 1) {
          for (const path of ["src.mjs", "build.mjs", "test.mjs", "expected.mjs"]) assert.ok(raw.includes(path));
          action = ["read", { path: "src.mjs" }];
        } else if (step === 2) {
          assert.match(raw, /answer = 2/);
          action = ["write", { path: "src.mjs", content: "export const answer = 42;\n" }];
        } else if (step === 3) {
          action = ["complete_project_turn", { output: checkoutOutput }];
        }
      }
      fixtureResponse(response, ++requests, action);
      return;
    }
    if (path === "/v1/devices/" + device + "/enroll") {
      if (request.headers.authorization !== "Bearer " + enrollment || !/^[a-f0-9]{64}$/.test(body.credential)) {
        throw new Error("invalid fixture enrollment");
      }
      enrolledToken = body.credential;
      return send(response, 204);
    }
    if (!enrolledToken || request.headers.authorization !== "Bearer " + enrolledToken) {
      throw new Error("invalid fixture Device authentication");
    }
    if (path.endsWith("/setup-status") || path.endsWith("/renew")) return send(response, 204);
    if (path.endsWith("/claim")) {
      assert.deepEqual(body.profiles, [profile]);
      assert.ok([...capabilities, repositoryCapability, ...documentCapabilities].every(capability =>
        body.profile_capabilities[profile].includes(capability)));
      const job = jobs[claims];
      if (!job || claims !== completions.size) return send(response, 204);
      claims++;
      return send(response, 200, { key: key(job), lease_for_ms: timeoutMs + 30_000, job });
    }
    if (path.endsWith("/reservation")) {
      assert.equal(body.model, model);
      const job = jobs[claims - 1];
      assert.notEqual(job.id, "smoke-drift");
      assert.deepEqual(body.key, key(job));
      reservations.add(path.split("/").at(-2));
      return send(response, 204);
    }
    if (path.endsWith("/settlement")) {
      const id = path.split("/").at(-2);
      assert.ok(reservations.has(id));
      assert.equal(body.usage?.output, 18);
      settlements.add(id);
      return send(response, 204);
    }
    if (path.endsWith("/complete")) {
      const job = jobs.find(job => job.id === body.key.job);
      assert.ok(job);
      if (job.id === "smoke-drift") {
        assert.equal(body.result.state, "failed");
        assert.equal(body.result.output.reason, "research_sandbox_mismatch");
      } else verifySuccess(job, body.result);
      completions.set(body.key.job, body.result);
      return send(response, 204);
    }
    if (path.endsWith("/cleanup")) {
      assert.ok(jobs.some(({ id }) => body.job === id));
      cleaned.add(body.job);
      return send(response, 204);
    }
    throw new Error("Unexpected fixture route " + path);
  } catch (error) {
    failure ??= error.message;
    console.error(error.message);
    send(response, 500);
  }
}).listen(18787, "127.0.0.1");
