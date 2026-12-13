import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { exchangeModelFrames, writeFrame } from "./model-pipe.mjs";
import { runResearchTurn } from "./research-turn.ts";
import { openResearchWorkspace } from "./research-workspace.ts";

const digest = "a".repeat(64);
const descriptor = { id: "fixture-model", contextWindow: 32_768, maxTokens: 2_048 };
const arm = { id: "baseline", model: descriptor.id, skill: "fixture-skill-v1", revision: "fixture-revision-v1",
  instructions: "Use the frozen task evidence.", network: "none", memoryMiB: 512, timeoutMs: 10_000 };
const task = { id: "case-one", input: "FIXTURE_TASK", snapshot: "FROZEN_SNAPSHOT", sourceRun: "UNSHARED_SOURCE_ID" };
const base = { kind: "research", project: "project-one", jobId: "job-one", planDigest: digest };
const trial = { ...base, stage: "trial", subject: "loop", trialId: "trial-one", arm, task,
  sandboxResources: { cpuPercent: 100, memoryBytes: 512 * 1024 * 1024, maxProcesses: 128 }, sandboxTimeoutMs: 10_000 };
const plan = { question: "Can the model answer from the frozen input?", subject: "loop", evalSetId: "fixture-set",
  arms: [arm, { ...arm, id: "candidate", model: "fixture-model-v2" }], repetitions: 1, criteria: "Use the fixture evidence.", capNanoUsd: 10_000 };

function toolResponse(name: string | null, input: object, index: number) {
  const items = name ? [{ id: `fc_${index}`, call_id: `call_${index}`, type: "function_call", name, arguments: JSON.stringify(input) }] : [];
  const events = items.flatMap((item, output_index) => [
    { type: "response.output_item.added", output_index, item },
    { type: "response.output_item.done", output_index, item },
  ]);
  const finished = { type: "response.completed", response: { id: `resp_${index}`, status: "completed", output: items } };
  return new Response([...events, finished].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

const modelResponse = (output: object, index: number) => toolResponse(index === 0 ? "complete_project_turn" : null, output, index);
const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");

function modelPipe(output: object, assertPrompt: (raw: string) => void = () => {}) {
  let index = 0;
  return { model: descriptor, close() {}, async fetch(resource: RequestInfo | URL, options?: RequestInit) {
    const request = new Request(resource, options);
    assert.equal(new URL(request.url).pathname, "/v1/responses");
    const raw = await request.text();
    if (index === 0) assertPrompt(raw);
    assert.deepEqual(JSON.parse(raw).tools.map(({ name }: { name: string }) => name), ["complete_project_turn"]);
    return modelResponse(output, index++);
  } };
}

test("Loop trial uses the frozen input in a fresh model-only turn and preserves abstention", async () => {
  const response = await runResearchTurn(trial, modelPipe({ action: "abstained", output: "Evidence is insufficient." }, (raw) => {
    assert.match(raw, /FIXTURE_TASK/);
    assert.match(raw, /FROZEN_SNAPSHOT/);
    assert.match(raw, /Use the frozen task evidence/);
    assert.doesNotMatch(raw, /UNSHARED_SOURCE_ID|baseline|fixture-skill-v1/);
  }));
  assert.equal(response.stage, "trial");
  assert.equal(response.planDigest, digest);
  assert.ok("observation" in response && response.observation);
  assert.deepEqual(JSON.parse(response.observation.output), { action: "abstained", output: "Evidence is insufficient." });
  assert.equal(response.observation.complete, true);
  assert.ok(response.observation.events.some(({ name, kind }) => name === "complete_project_turn" && kind === "decision"));
  assert.ok(response.observation.events.every(({ startedAtMs, finishedAtMs }) =>
    Number.isSafeInteger(startedAtMs) && startedAtMs > 0 && Number.isSafeInteger(finishedAtMs) && finishedAtMs >= startedAtMs));
  assert.doesNotMatch(JSON.stringify(response.observation.events), /Evidence is insufficient|FROZEN_SNAPSHOT/);
});

test("trial rejects oracle fields, model mismatch, unbound egress, and resources inconsistent with the arm", async () => {
  const pipe = modelPipe({}, () => assert.fail("Invalid tasks must fail before model access"));
  for (const invalid of [
    { ...trial, expected: "PRIVATE_ORACLE" },
    { ...trial, task: { ...task, expected: "PRIVATE_ORACLE" } },
    { ...trial, arm: { ...arm, model: "different-model" } },
    { ...trial, arm: { ...arm, network: "allowlisted" } },
    { ...trial, sandboxTimeoutMs: 1000 },
  ]) await assert.rejects(runResearchTurn(invalid, pipe), /research/i);
});

test("an arm's frozen source replaces the common source exclusively for its own trial", async () => {
  const response = await runResearchTurn({ ...trial, subject: "implementation", project: "project.with.dots",
    arm: { ...arm, snapshot: "ARM_ONLY_SNAPSHOT" } }, modelPipe({ output: "Proposed implementation text." }, (raw) => {
    assert.match(raw, /ARM_ONLY_SNAPSHOT/);
    assert.match(raw, /FIXTURE_TASK/);
    assert.doesNotMatch(raw, /FROZEN_SNAPSHOT|UNSHARED_SOURCE_ID/);
  }));
  assert.ok("observation" in response && response.observation?.output === "Proposed implementation text.");
});

test("a real frozen trial reads and changes source, runs both checks, and measures only pinned documentation", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "lapspan-research-fixture-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const revision = "a".repeat(40);
  const original = "export const answer = 2;\n";
  const archive = JSON.stringify({ version: 1, revision, files: [{ path: "src.mjs", mode: "100644", contentBase64: Buffer.from(original).toString("base64") }] });
  const sourceFile = join(directory, "source");
  const documentFile = join(directory, "document");
  const approvedDocument = "PINNED_RENDERED_DOCUMENT";
  process.env.LAPSPAN_RESEARCH_TEST_SECRET = "do-not-inherit";
  context.after(() => { delete process.env.LAPSPAN_RESEARCH_TEST_SECRET; });
  await writeFile(sourceFile, archive);
  await writeFile(documentFile, approvedDocument);
  const request = { ...trial, subject: "implementation", arm: { ...arm, revision, repositoryDigest: sha256(archive),
    network: "allowlisted", documentDigest: sha256(approvedDocument) }, document: { url: "https://docs.example.invalid/a" },
    repository: {
      build: [process.execPath, "--input-type=module", "-e", "import {answer} from './src.mjs'; console.log('built', answer); console.log('authorization=private_fixture_value'); if (process.env.LAPSPAN_RESEARCH_TEST_SECRET) process.exit(8); process.exit(3)"],
      test: [process.execPath, "--input-type=module", "-e", "import {answer} from './src.mjs'; console.log('tested', answer); if (answer !== 42) process.exit(5)"],
    } };
  let step = 0;
  const pipe = { model: descriptor, close() {}, async fetch(resource: RequestInfo | URL, options?: RequestInit) {
    const raw = await new Request(resource, options).text();
    const stage = step++;
    if (stage === 0) {
      assert.match(raw, /PINNED_RENDERED_DOCUMENT/);
      assert.doesNotMatch(raw, /FROZEN_SNAPSHOT|UNSHARED_SOURCE_ID/);
      return toolResponse("read", { path: "src.mjs" }, stage);
    }
    if (stage === 1) {
      assert.match(raw, /answer = 2/);
      return toolResponse("write", { path: "src.mjs", content: "export const answer = 42;\n" }, stage);
    }
    if (stage === 2) return toolResponse("complete_project_turn", { output: "Changed the answer in source." }, stage);
    return toolResponse(null, {}, stage);
  } };
  const env = { LAPSPAN_SANDBOX_SOURCE_SNAPSHOT: sourceFile, LAPSPAN_RESEARCH_DOCUMENT: documentFile };
  const result = await runResearchTurn(request, pipe, "trial", env);
  assert.ok("observation" in result && result.observation);
  assert.equal(result.observation.complete, true);
  assert.equal(result.observation.documentDigest, request.arm.documentDigest);
  assert.deepEqual(result.observation.repository, { digest: request.arm.repositoryDigest, revision,
    build: { exitCode: 3, output: "built 42" }, test: { exitCode: 0, output: "tested 42" } });
  assert.deepEqual(result.observation.events.slice(-2).map(({ name }) => name), ["build", "test"]);
  assert.equal(await readFile(sourceFile, "utf8"), archive);
  await assert.rejects(runResearchTurn({ ...request, arm: { ...request.arm, documentDigest: digest } }, pipe, "trial", env), /document/i);
  await assert.rejects(runResearchTurn({ ...request, arm: { ...request.arm, repositoryDigest: digest } }, pipe, "trial", env), /mismatch/i);
});

test("frozen checkouts preserve internal symlinks and executable files while rejecting paths outside the checkout", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "lapspan-research-paths-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const revision = "b".repeat(40);
  const source = join(directory, "source");
  const entry = (path: string, mode: string, content: string) => ({ path, mode, contentBase64: Buffer.from(content).toString("base64") });
  const files = [entry("src/value", "100755", "fixture contents"), entry("link", "120000", "src/value")];
  const archive = JSON.stringify({ version: 1, revision, files });
  await writeFile(source, archive);
  const workspace = await openResearchWorkspace(source, sha256(archive), revision);
  context.after(() => workspace.dispose());
  const target = await workspace.path("link", false);
  assert.equal(await readFile(target, "utf8"), "fixture contents");
  assert.equal((await stat(target)).mode & 0o100, 0o100);
  await assert.rejects(workspace.path("link", true), /regular checkout path/i);
  await assert.rejects(workspace.path("../source", false), /inside the frozen research checkout/i);
  await assert.rejects(workspace.path(".git/config", true), /inside the frozen research checkout/i);

  for (const invalid of [entry("escape", "120000", "../../outside"), entry("escape", "120000", "/etc/passwd"),
    entry("escape", "120000", "missing"), { path: "submodule", mode: "160000", objectId: revision },
    entry("../outside", "100644", "escape")]) {
    const untrusted = JSON.stringify({ version: 1, revision, files: [...files, invalid] });
    await writeFile(source, untrusted);
    await assert.rejects(openResearchWorkspace(source, sha256(untrusted), revision), /symlink|submodule|snapshot/i);
  }
});

test("seal hides the oracle from its receipt and scoring blinds the treatment and source", async () => {
  const expected = "PRIVATE_ORACLE";
  const seal = await runResearchTurn({ ...base, stage: "seal", subject: "loop", plan, cases: [{ ...task, expected }] },
    modelPipe({ approved: true, reason: `Criteria can be evaluated using ${expected}.` }, (raw) => assert.match(raw, /PRIVATE_ORACLE/)));
  assert.deepEqual(seal, { stage: "seal", planDigest: digest, approved: true, reason: "The private evaluation cases can be scored against the frozen criteria." });
  const result = await runResearchTurn({ ...base, stage: "score", subject: "loop", plan, task, expected,
    output: "BLINDED_CANDIDATE", criteria: plan.criteria }, modelPipe({ passed: false, reason: `Differs from ${expected}.` }, (raw) => {
    assert.match(raw, /FROZEN_SNAPSHOT/);
    assert.match(raw, /PRIVATE_ORACLE/);
    assert.match(raw, /BLINDED_CANDIDATE/);
    assert.doesNotMatch(raw, /UNSHARED_SOURCE_ID|fixture-model-v2|fixture-skill-v1/);
  }));
  assert.deepEqual(result, { stage: "score", planDigest: digest, passed: false, reason: "The output did not meet the sealed criteria." });
});

test("proposal can answer without a plan and refuses invented runtime versions", async () => {
  const proposal = { ...base, stage: "propose", subject: "loop", turns: [{ id: "turn", role: "user",
    text: "Can the Loop use FIXTURE evidence?", atMs: 10 }], evalSets: [{ id: "fixture-set", name: "Frozen cases" }] };
  const reply = await runResearchTurn(proposal, modelPipe({ text: "Which two model versions are available?", plan: "" }));
  assert.deepEqual(reply, { stage: "propose", planDigest: digest, text: "Which two model versions are available?" });
  await assert.rejects(runResearchTurn(proposal, modelPipe({ text: "Try this plan.", plan: JSON.stringify(plan) })), /research proposal/i);
  const grounded = await runResearchTurn({ ...proposal, plan }, modelPipe({ text: "Try this plan.", plan: JSON.stringify(plan) }));
  assert.deepEqual(grounded, { stage: "propose", planDigest: digest, text: "Try this plan.", plan });
  const named = { ...proposal, turns: [{ ...proposal.turns[0], text: "Compare `fixture-model` and `fixture-model-v2` using skill fixture-skill-v1 and revision fixture-revision-v1." }] };
  const active = await runResearchTurn({ ...named, plan: null, loopArm: arm }, modelPipe({ text: "Try this plan.", plan: JSON.stringify(plan) },
    (raw) => assert.match(raw, /Use the frozen task evidence/)));
  assert.deepEqual(active, grounded);
});

test("plan review rejects arms that the text-fixture runtime cannot distinguish or execute", async () => {
  const pipe = modelPipe({}, () => assert.fail("Unsupported arms should be rejected before model access"));
  const request = { ...base, stage: "review", subject: "loop", evalSetDigest: digest };
  for (const [candidate, reason] of [
    [{ ...arm, id: "candidate" }, /distinct execution settings/],
    [{ ...plan.arms[1], revision: "fixture-revision-v2" }, /separate arm snapshots/],
    [{ ...plan.arms[1], skill: "fixture-skill-v2" }, /distinct frozen instructions/],
  ] as const) {
    const held = await runResearchTurn({ ...request, plan: { ...plan, arms: [arm, candidate] } }, pipe);
    assert.ok("approved" in held && held.approved === false);
    assert.match(held.reason, reason);
  }
});

test("independent review allows revision comparison when every revision has its own frozen source", async () => {
  const request = { ...base, stage: "review", subject: "loop", evalSetDigest: digest };
  const baseline = { ...arm, snapshot: "BASELINE_SOURCE" };
  const candidate = { ...arm, id: "candidate", revision: "fixture-revision-v2", snapshot: "CANDIDATE_SOURCE" };
  const reviewed = await runResearchTurn({ ...request, plan: { ...plan, arms: [baseline, candidate] } },
    modelPipe({ approved: true, reason: "The revisions have distinct frozen sources." }, (raw) => {
      assert.match(raw, /BASELINE_SOURCE/);
      assert.match(raw, /CANDIDATE_SOURCE/);
    }));
  assert.ok("approved" in reviewed && reviewed.approved);
  const held = await runResearchTurn({ ...request, plan: { ...plan, arms: [baseline, { ...candidate, snapshot: baseline.snapshot }] } },
    modelPipe({}, () => assert.fail("Different revision labels share actual source")));
  assert.ok("approved" in held && held.approved === false);
});

test("independent verdict requires paired evidence and a registered non-baseline candidate", async () => {
  const results = [{ caseId: task.id, armId: "baseline", repetition: 1, passed: false, reason: "Criteria missed." },
    { caseId: task.id, armId: "candidate", repetition: 1, passed: true, reason: "Criteria met." }];
  const request = { ...base, stage: "decide", subject: "loop", plan, results, evidenceDigest: "b".repeat(64) };
  await assert.rejects(runResearchTurn({ ...request, results: results.slice(1) }, modelPipe({ decision: "adopt", summary: "Better.", candidateArmId: "candidate" })), /research decision/i);
  await assert.rejects(runResearchTurn(request, modelPipe({ decision: "adopt", summary: "Better.", candidateArmId: "baseline" })), /research decision/i);
  const verdict = await runResearchTurn(request, modelPipe({ decision: "adopt", summary: "The candidate passed the paired case.", candidateArmId: "candidate" }));
  assert.equal(verdict.stage, "decide");
  assert.ok("candidateArmId" in verdict && verdict.candidateArmId === "candidate");
});

test("fixed research entry runs a real Pi turn over the hosted model pipe", async () => {
  const entry = fileURLToPath(new URL("./research-entry.mjs", import.meta.url));
  const request = { ...base, stage: "review", subject: "loop", plan, evalSetDigest: digest };
  const child = spawn(process.execPath, ["--experimental-import-meta-resolve", entry, "review", "--model-broker"], { stdio: ["pipe", "pipe", "pipe"] });
  const closed = once(child, "close");
  let index = 0;
  const { stdout } = await exchangeModelFrames(child, { descriptor, projectRequest: request,
    request(body: object) {
      assert.doesNotMatch(JSON.stringify(body), /oracle|PRIVATE_ORACLE/i);
      return modelResponse({ approved: true, reason: "Arms isolate the registered model change." }, index++);
    } }, AbortSignal.timeout(15_000), 256 * 1024, () => assert.fail("unexpected budget denial"));
  assert.deepEqual(await closed, [0, null]);
  assert.deepEqual(JSON.parse(stdout), { stage: "review", planDigest: digest, approved: true, reason: "Arms isolate the registered model change." });

  const wrong = spawn(process.execPath, ["--experimental-import-meta-resolve", entry, "score", "--model-broker"], { stdio: ["pipe", "pipe", "pipe"] });
  const wrongClosed = once(wrong, "close");
  await writeFrame(wrong.stdin, { kind: "hello", model: descriptor, projectRequest: request });
  assert.deepEqual(await wrongClosed, [1, null]);
  assert.equal(wrong.stdout.read(), null);
});

test("proactive proposals can reuse approved configurations without inventing a model", async () => {
  const request = { ...base, stage: "propose", subject: "loop", referencePlan: plan,
    turns: [{ id: "event", role: "system", text: "A completed task regressed.", atMs: 1 }],
    evalSets: [{ id: plan.evalSetId, name: "Frozen cases" }] };
  const newPlan = { ...plan, question: "Can the previously reviewed conditions reproduce the regression?" };
  const reply = await runResearchTurn(request, modelPipe({ text: "Compare again.", plan: JSON.stringify(newPlan) }, raw => {
    assert.match(raw, /referencePlan/);
    assert.doesNotMatch(raw, /currentPlan/);
  }));
  assert.deepEqual(reply.plan, newPlan);
});
