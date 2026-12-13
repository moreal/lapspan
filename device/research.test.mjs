import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { work } from "./daemon.mjs";
import { bindResearchInputs, loadResearchModels, loadResearchProjects, researchInputCapabilities, researchModelCapability,
  researchObservation, researchPayload, researchSandboxInput, researchSandboxManifest } from "./research.mjs";
import { loadProfiles, profileCapabilities, verifyResearchProcessFilter } from "./sandbox.mjs";

const resources = { cpuPercent: 100, memoryBytes: 128 * 1024 * 1024, maxProcesses: 128 };
const paths = ["/nix/store/0123456789abcdefghijklmnopqrstuv-runtime"];
const configured = { argv: [process.execPath, "trial"], modelBroker: true, researchStage: "trial", resources };
const profile = { ...configured, paths, timeoutMs: 5000 };
const arm = { id: "control", model: "fixture-v1", skill: "skill-v1", revision: "revision-v1", instructions: "Use the fixture.", network: "none", memoryMiB: 128, timeoutMs: 5000 };
const key = { device: "research-fixture", worker: "worker-1", job: "research-job", generation: 1 };
const input = { kind: "research", stage: "trial", project: "fixture", subject: "loop", jobId: key.job,
  planDigest: "b".repeat(64), arm, task: { id: "case-1", input: "Decide." }, trialId: "trial-1",
  sandboxResources: resources, sandboxTimeoutMs: arm.timeoutMs };
const brokerModel = { id: arm.model, provider: "fixture", version: "1", api: "openai-responses" };

async function temporary(context) {
  const path = await mkdtemp(join(tmpdir(), "lapspan-device-research-"));
  context.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("research profiles require the stage gate, Linux cgroups, and a fixed runtime command", async (context) => {
  const file = join(await temporary(context), "profiles.json");
  for (const candidate of [
    { ...configured, researchStage: undefined },
    { ...configured, researchStage: "score" },
    { ...configured, modelBroker: false },
    { ...configured, reviewSession: true },
    { ...configured, resources: { cpuPercent: 100 } },
    { ...configured, argv: [process.execPath, "score"] },
  ]) {
    await writeFile(file, JSON.stringify({ "research-trial": candidate }));
    await assert.rejects(loadProfiles(file, "linux"), /Invalid Device research profile/);
  }
  await writeFile(file, JSON.stringify({ normal: configured }));
  await assert.rejects(loadProfiles(file, "linux"), /Invalid Device research profile/);
  await writeFile(file, JSON.stringify({ "research-trial": configured }));
  await assert.rejects(loadProfiles(file, "darwin"), /Invalid Device research profile/);
  await writeFile(file, JSON.stringify({
    "research-trial": configured,
    "research-score": { ...configured, researchStage: "score", argv: [process.execPath, "score"] },
  }));
  await assert.rejects(loadProfiles(file, "linux"), /independent research stages/i);
  assert.ok(profileCapabilities(profile, "linux").includes("research.trial"));
  assert.equal(researchModelCapability("fixture-v1").length, 63);
});

test("repository trials cannot use a missing or mutable process filter", async context => {
  const file = join(await temporary(context), "filter.bpf");
  await writeFile(file, "fixture");
  await assert.rejects(verifyResearchProcessFilter({}), /immutable Linux process filter/);
  await assert.rejects(verifyResearchProcessFilter({ LAPSPAN_DEVICE_RESEARCH_PROCESS_FILTER: file }), /immutable Linux process filter/);
});

test("trial assignments cannot cross profiles, omit requirements, or contain scoring data", async (context) => {
  const capability = researchModelCapability(arm.model);
  const allowed = [...profileCapabilities(profile, "linux", { attemptTimeout: true, attemptResources: true }), capability];
  const config = { device: key.device, capacity: 1, url: new URL("https://fixture.invalid"),
    researchModels: { defaultModel: arm.model, models: new Map([[arm.model, { model: brokerModel, forLease() {
      return { descriptor: { api: "openai-responses", id: arm.model, maxTokens: 100, contextWindow: 1000 } };
    } }]]) } };
  let assignment;
  let shutdown;
  let claims;
  let completions;
  let executions;
  const sandboxes = new Map([
    ["research-trial", { profile, capabilities: allowed, execute: async (_profile, sandboxInput, _signal, model, onCleanup, fetchSource) => {
      executions++;
      assert.equal(fetchSource, undefined);
      assert.deepEqual(model.projectRequest, input);
      assert.equal(model.descriptor.api, undefined);
      assert.equal(model.descriptor.id, arm.model);
      assert.deepEqual(JSON.parse(Buffer.from(sandboxInput.artifact.content_base64, "base64")), input);
      onCleanup();
      return { state: "succeeded", output: {} };
    } }],
    ["normal", { profile: {}, capabilities: [], execute: () => assert.fail("ordinary sandbox ran a research job") }],
  ]);
  context.mock.method(globalThis, "fetch", (url, init) => {
    const data = JSON.parse(init.body);
    if (url.pathname.endsWith("/claim")) {
      claims.push(data);
      return Response.json({ key, lease_for_ms: 30_000, job: { id: key.job, project: "fixture", ...assignment } });
    }
    completions.push(data.result);
    shutdown.abort();
    return new Response(null, { status: 204 });
  });
  for (const [job, error] of [
    [{ profile: "normal", input }, /invalid research assignment/i],
    [{ profile: "research-trial", input: { ...input, stage: "score" }, required_capabilities: allowed }, /invalid research assignment/i],
    [{ profile: "research-trial", input, required_capabilities: allowed.filter(value => value !== "limit.cpu") }, /invalid research assignment/i],
    [{ profile: "research-trial", input, required_capabilities: allowed.filter(value => value !== capability) }, /invalid research assignment/i],
    [{ profile: "research-trial", input: { ...input, task: { ...input.task, expected: "oracle" } }, required_capabilities: allowed }, /invalid research assignment/i],
    [{ profile: "research-trial", input: { ...input, expected: "oracle" }, required_capabilities: allowed }, /invalid research assignment/i],
    [{ profile: "research-trial", input, required_capabilities: allowed }, undefined],
  ]) {
    assignment = job;
    shutdown = new AbortController();
    claims = [];
    completions = [];
    executions = 0;
    const cleanups = [];
    const run = work(config, key.worker, sandboxes, "fixture-token", undefined, async value => cleanups.push(value),
      AbortSignal.any([shutdown.signal, AbortSignal.timeout(1000)]));
    if (error) await assert.rejects(run, error);
    else await run;
    assert.deepEqual(cleanups, [key]);
    assert.ok(claims[0].profile_capabilities["research-trial"].includes(capability));
    assert.equal(completions.length, Number(!error));
    assert.equal(executions, Number(!error));
  }
});

test("trial result uses measured isolation and replaces sandbox-provided attestation", () => {
  const sandbox = researchSandboxManifest(profile, resources);
  const output = { stage: "trial", planDigest: input.planDigest, observation: {
    actual: { ...arm, model: "forged" }, durationMs: 9999, costNanoUsd: 9999, output: "result",
    complete: true, events: [{ name: "evaluate" }], sandbox: { network: "forged" },
  } };
  const observed = researchObservation(input, output, sandbox, brokerModel, 44);
  assert.deepEqual(observed.observation.actual, arm);
  assert.equal(observed.observation.durationMs, 44);
  assert.equal(observed.observation.costNanoUsd, 0);
  assert.equal(observed.observation.sandbox.network, "none");
  assert.equal(observed.observation.sandbox.workspace, "ephemeral");
  assert.equal(observed.observation.sandbox.memoryBytes, resources.memoryBytes);
  assert.match(observed.observation.sandbox.runtimeDigest, /^[0-9a-f]{64}$/);
  assert.equal(researchObservation(input, output, researchSandboxManifest(profile, { ...resources, memoryBytes: 4096 }), brokerModel, 44), undefined);
  assert.equal(researchObservation(input, output, sandbox, { ...brokerModel, id: "other" }, 44), undefined);
  assert.equal(researchObservation({ ...input, arm: { ...arm, network: "allowlisted" } }, output, sandbox, brokerModel, 44), undefined);
  assert.equal(researchObservation(input, output, sandbox, brokerModel, 5001), undefined);
});

test("a frozen arm snapshot overrides the case snapshot without losing its identity", () => {
  const allowed = [...profileCapabilities(profile, "linux", { attemptTimeout: true, attemptResources: true }), researchModelCapability(arm.model)];
  const candidate = { ...input, arm: { ...arm, snapshot: "candidate snapshot" }, task: { ...input.task, snapshot: "baseline snapshot" } };
  const job = { id: key.job, profile: "research-trial", project: input.project, input: candidate };
  assert.deepEqual(researchPayload(job, profile, allowed), candidate);
  const readback = researchSandboxManifest(profile, resources);
  const result = researchObservation(candidate, { stage: "trial", planDigest: input.planDigest,
    observation: { output: "result", events: [], complete: true } }, readback, brokerModel, 44);
  assert.equal(result.observation.actual.snapshot, candidate.arm.snapshot);
  assert.equal(result.observation.sandbox.inputDigest, createHash("sha256").update(JSON.stringify({
    input: candidate.task.input, snapshot: candidate.arm.snapshot,
  })).digest("hex"));
  const oversized = { ...candidate, arm: { ...candidate.arm, snapshot: "x".repeat(65_537) } };
  assert.throws(() => researchPayload({ ...job, input: oversized }, profile, allowed), /invalid research assignment/i);
});

test("trial source and document pins are project-scoped and bound to configured inputs only", async context => {
  const root = await temporary(context);
  const registry = join(root, "projects.json");
  const archiveFile = join(root, "repository.tar");
  const archive = Buffer.from("frozen repository bytes");
  const documentBody = "approved fixture text";
  const hash = value => createHash("sha256").update(value).digest("hex");
  const revision = "a".repeat(40);
  const repositoryDigest = hash(archive);
  const documentDigest = hash(documentBody);
  const url = "https://docs.example.com/reference";
  const build = [paths[0] + "/bin/build", "--frozen"];
  const test = [paths[0] + "/bin/test", "--frozen"];
  const pinned = { ...input, arm: { ...arm, network: "allowlisted", revision, repositoryDigest, documentDigest } };
  const config = { repositories: { [revision]: { archiveFile, sha256: repositoryDigest, build, test } },
    documents: [{ url, sha256: documentDigest }] };
  await writeFile(archiveFile, archive);
  await writeFile(registry, JSON.stringify({ fixture: config }));
  const env = { LAPSPAN_DEVICE_RESEARCH_PROJECTS_FILE: registry };
  const seen = [];
  let body = documentBody;
  const projects = await loadResearchProjects(profile, env, ({ origins }) => async supplied => {
    seen.push([origins, supplied]);
    return { url: supplied, status: 200, body };
  });
  const offered = researchInputCapabilities(projects);
  assert.deepEqual(offered, ["research.repo." + hash(`fixture\n${revision}\n${repositoryDigest}`).slice(0, 48),
    "research.doc." + hash(`fixture\n${documentDigest}`).slice(0, 48)]);
  const allowed = [...profileCapabilities(profile, "linux", { attemptTimeout: true, attemptResources: true }),
    researchModelCapability(arm.model), ...offered];
  const job = { id: key.job, profile: "research-trial", project: input.project, input: pinned };
  assert.deepEqual(researchPayload(job, profile, allowed), pinned);
  assert.throws(() => researchPayload(job, profile, allowed.slice(0, -1)), /invalid research assignment/i);
  assert.throws(() => researchPayload({ ...job, input: { ...pinned, arm: { ...pinned.arm, network: "none" } } }, profile, allowed), /invalid research assignment/i);
  assert.throws(() => bindResearchInputs({ ...pinned, project: "other" }, projects), /unavailable/);
  const bound = bindResearchInputs(pinned, projects);
  assert.deepEqual(bound.request, { ...pinned, repository: { build, test }, document: { url } });
  const sandboxInput = researchSandboxInput(pinned);
  assert.equal(sandboxInput.sourceSnapshotSha256, repositoryDigest);
  assert.equal(sandboxInput.researchDocumentSha256, documentDigest);
  const lifetime = AbortSignal.timeout(1000);
  const response = await bound.fetchSource(repositoryDigest, lifetime);
  assert.equal(Buffer.compare(Buffer.from(await response.arrayBuffer()), await readFile(archiveFile)), 0);
  assert.equal((await bound.fetchDocument(documentDigest, lifetime)).toString(), documentBody);
  assert.deepEqual(seen, [[["https://docs.example.com"], url]]);
  await assert.rejects(bound.fetchSource("b".repeat(64), lifetime), /unavailable/);
  await assert.rejects(bound.fetchDocument("b".repeat(64), lifetime), /unavailable/);
  body = "changed upstream";
  await assert.rejects(bound.fetchDocument(documentDigest, lifetime), /invalid/);
  for (const unsafe of ["http://docs.example.com/reference", "https://docs.example.com/reference?token=1",
    "https://docs.example.com/reference#hash", "https://operator:secret@docs.example.com/reference", "https://127.0.0.1/reference",
    "https://[::1]/reference"]) {
    await writeFile(registry, JSON.stringify({ fixture: { ...config, documents: [{ url: unsafe, sha256: documentDigest }] } }));
    await assert.rejects(loadResearchProjects(profile, env), /invalid/i);
  }
  await writeFile(registry, JSON.stringify({ fixture: { ...config,
    repositories: { [revision]: { archiveFile, sha256: repositoryDigest, build: ["/bin/sh"], test } } } }));
  await assert.rejects(loadResearchProjects(profile, env), /invalid/i);
});

test("trial evidence requires authenticated pinned inputs and both build and test results", () => {
  const revision = "a".repeat(40);
  const repositoryDigest = "c".repeat(64);
  const documentDigest = "d".repeat(64);
  const pinned = { ...input, task: { ...input.task, snapshot: "unused case snapshot" },
    arm: { ...arm, network: "allowlisted", revision, repositoryDigest, documentDigest } };
  const sandbox = researchSandboxManifest(profile, resources, { repositoryDigest, documentDigest });
  const repository = { digest: repositoryDigest, revision,
    build: { exitCode: 0, output: "built" }, test: { exitCode: 1, output: "failed" } };
  const output = { stage: "trial", planDigest: input.planDigest,
    observation: { output: "result", events: [], complete: true, repository, documentDigest } };
  const observed = researchObservation(pinned, output, sandbox, brokerModel, 44);
  assert.deepEqual(observed.observation.repository, repository);
  assert.equal(observed.observation.documentDigest, documentDigest);
  assert.equal(observed.observation.sandbox.network, "allowlisted");
  assert.equal(observed.observation.sandbox.documentDigest, undefined);
  assert.equal(observed.observation.sandbox.inputDigest, createHash("sha256")
    .update(JSON.stringify({ input: pinned.task.input })).digest("hex"));
  assert.equal(researchObservation(pinned, output, researchSandboxManifest(profile, resources, { repositoryDigest }), brokerModel, 44), undefined);
  for (const altered of [{ ...repository, revision: "f".repeat(40) }, { ...repository, build: undefined },
    { ...repository, test: { exitCode: 1, output: "\u001b[31m" } }, { ...repository, test: { exitCode: 0, output: "x".repeat(4097) } }]) {
    assert.equal(researchObservation(pinned, { ...output, observation: { ...output.observation, repository: altered } },
      sandbox, brokerModel, 44), undefined);
  }
  assert.equal(researchObservation(pinned, { ...output, observation: { ...output.observation, documentDigest: undefined } },
    sandbox, brokerModel, 44), undefined);
});

test("research model registry uses only independently configured Responses API credentials", async context => {
  const root = await temporary(context);
  const registry = join(root, "models.json");
  const configFile = join(root, "model.json");
  const tokenFile = join(root, "token");
  const model = { endpoint: "https://provider.invalid/v1/responses", provider: "fixture", id: arm.model, version: "1",
    maxTokens: 128, contextWindow: 4096 };
  const config = { defaultModel: arm.model, models: [{ configFile, tokenFile }] };
  await writeFile(registry, JSON.stringify(config));
  await writeFile(configFile, JSON.stringify(model));
  await writeFile(tokenFile, "research-token");
  const env = { LAPSPAN_DEVICE_RESEARCH_MODELS_FILE: registry, LAPSPAN_DEVICE_MODEL_CONFIG_FILE: "/unused/production-config",
    LAPSPAN_DEVICE_MODEL_TOKEN_FILE: "/unused/production-token", LAPSPAN_DEVICE_SUBSCRIPTION_DIR: "/unused/subscription" };
  const selected = await loadResearchModels(root, env);
  assert.deepEqual(selected.models.get(arm.model).model, brokerModel);
  assert.equal(selected.defaultModel, arm.model);
  await writeFile(configFile, JSON.stringify({ ...model, endpoint: "https://provider.invalid/v1/chat/completions" }));
  await assert.rejects(loadResearchModels(root, env), /research.*Responses/i);
  await writeFile(configFile, JSON.stringify(model));
  await writeFile(registry, JSON.stringify({ ...config, models: [...config.models, ...config.models] }));
  await assert.rejects(loadResearchModels(root, env), /duplicate research model/i);
});
