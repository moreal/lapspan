import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runProjectTurn } from "./project-turn.ts";
import type { ReviewSessionSnapshot } from "./review-session.ts";

const request = {
  version: 1,
  role: "implementation",
  sessionId: "fixture-implementation-attempt",
  revision: "a".repeat(40),
  prompt: "Change the fixture file.",
  schema: {
    type: "object", additionalProperties: false,
    required: ["status", "summary"],
    properties: { status: { type: "string", enum: ["ready", "waiting"] }, summary: { type: "string" } },
  },
};

const result = { status: "ready", summary: "Updated the fixture." };
const operatorId = "12345678-1234-1234-1234-123456789abc";
function operatorPipe(pipe: ReturnType<typeof modelPipe>, checkpoint: ReviewSessionSnapshot | null,
  saveProjectSession: (value: ReviewSessionSnapshot) => Promise<void> = async () => {}) {
  return { ...pipe, projectSession: { sessionId: operatorId, checkpoint }, saveProjectSession };
}

function call(sequence: number, name: string, args: object) {
  return { id: `fc_${sequence}`, call_id: `call_${sequence}`, type: "function_call", name, arguments: JSON.stringify(args) };
}

function modelPipe(responses: (body: string) => object[]) {
  let sequence = 0;
  return {
    model: { id: "fixture-model", contextWindow: 16_384, maxTokens: 1_024 },
    close() {},
    async fetch(resource: URL | RequestInfo, options?: RequestInit) {
      const req = new Request(resource, options);
      assert.equal(new URL(req.url).pathname, "/v1/responses");
      const output = responses(await req.text());
      const events = output.flatMap((item, output_index) => [
        { type: "response.output_item.added", output_index, item },
        { type: "response.output_item.done", output_index, item },
      ]);
      const finished = { type: "response.completed", response: { id: `resp_${++sequence}`, status: "completed", output } };
      return new Response([...events, finished].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  };
}

test("Pi project turns scope tool selection and return only one typed decision", async (context) => {
  const workspace = await mkdtemp(join(tmpdir(), "pika-project-turn-test-"));
  context.after(() => rm(workspace, { recursive: true, force: true }));
  const previous = process.env.PIKA_PROJECT_WORKSPACE;
  const previousShell = process.env.PIKA_PROJECT_SHELL;
  process.env.PIKA_PROJECT_WORKSPACE = workspace;
  process.env.PIKA_PROJECT_SHELL = "1";
  context.after(() => {
    if (previous === undefined) delete process.env.PIKA_PROJECT_WORKSPACE;
    else process.env.PIKA_PROJECT_WORKSPACE = previous;
    if (previousShell === undefined) delete process.env.PIKA_PROJECT_SHELL;
    else process.env.PIKA_PROJECT_SHELL = previousShell;
  });
  const fixture = join(workspace, "fixture.txt");
  await writeFile(fixture, "private original contents");

  const allowed = { operator: ["complete_project_turn", "read"], reviewer: ["bash", "complete_project_turn", "read"],
    implementation: ["bash", "complete_project_turn", "edit", "read", "write"] };
  for (const [role, tools] of Object.entries(allowed)) {
    let step = 0;
    const pipe = modelPipe((raw) => {
      assert.deepEqual(JSON.parse(raw).tools.map(({ name }: { name: string }) => name).sort(), tools);
      const current = step++;
      if (role === "implementation" && current === 0) {
        return [call(1, "read", { path: "fixture.txt" })];
      }
      if (role === "implementation" && current === 1) {
        assert.match(raw, /private original contents/);
        return [call(2, "write", { path: "fixture.txt", content: "changed" })];
      }
      if (current === (role === "implementation" ? 2 : 0)) return [call(3, "complete_project_turn", result)];
      return [];
    });
    const response = await runProjectTurn({ ...request, role }, role === "operator" ? operatorPipe(pipe, null) : pipe);
    assert.deepEqual(response.result, result);
    assert.equal(response.role, role);
    assert.equal(response.revision, request.revision);
    assert.equal(response.sessionId, request.sessionId);
    assert.doesNotMatch(JSON.stringify(response.messages), /private original contents/);
    if (role === "implementation") {
      assert.equal(await readFile(fixture, "utf8"), "changed");
      assert.deepEqual(response.tools.map(({ name, succeeded }) => ({ name, succeeded })), [
        { name: "read", succeeded: true }, { name: "write", succeeded: true },
      ]);
    }
  }

  process.env.PIKA_PROJECT_SHELL = "0";
  try {
    let step = 0;
    const pipe = modelPipe((raw) => {
      const names = JSON.parse(raw).tools.map(({ name }: { name: string }) => name).sort();
      assert.deepEqual(names, ["complete_project_turn", "read"]);
      if (step++ === 0) return [call(1, "read", { path: "fixture.txt" })];
      if (step === 2) {
        assert.match(raw, /changed/);
        return [call(2, "complete_project_turn", result)];
      }
      return [];
    });
    const review = await runProjectTurn({ ...request, role: "reviewer" }, pipe);
    assert.deepEqual(review.tools.map(({ name }) => name), ["read"]);
  } finally {
    process.env.PIKA_PROJECT_SHELL = "1";
  }

  for (const output of [[], [call(1, "complete_project_turn", { ...result, status: "incorrect" })],
    [call(1, "complete_project_turn", result), call(2, "complete_project_turn", result)]]) {
    let responded = false;
    const pipe = modelPipe(() => {
      if (responded) return [];
      responded = true;
      return output;
    });
    await assert.rejects(runProjectTurn(request, pipe), /Pi.*project turn/);
  }
});

test("a new operator worker restores a checkpoint and records only the current final result", async () => {
  const operator = { ...request, role: "operator", prompt: "Historical turn asks for the destination." };
  const first = { status: "waiting", summary: "Which destination should be used?" };
  const second = { status: "ready", summary: "Use the confirmed destination." };
  let checkpoint: ReviewSessionSnapshot | null = null;
  const save = async (value: ReviewSessionSnapshot) => { checkpoint = value; };
  let calls = 0;
  const opening = modelPipe(() => calls++ === 0 ? [call(1, "complete_project_turn", first)] : []);
  const opened = await runProjectTurn(operator, operatorPipe(opening, null, save));
  assert.deepEqual(opened.result, first);
  assert.equal(opened.sessionId, operator.sessionId);
  assert.equal(checkpoint?.sessionId, operatorId);

  calls = 0;
  const resuming = modelPipe((raw) => {
    assert.match(raw, /Historical turn asks for the destination/);
    assert.match(raw, /Which destination should be used\?/);
    assert.match(raw, /The destination is fixed in this turn/);
    return calls++ === 0 ? [call(2, "complete_project_turn", second)] : [];
  });
  const resumed = await runProjectTurn({ ...operator, sessionId: "resumed-attempt",
    prompt: "The destination is fixed in this turn." }, operatorPipe(resuming, checkpoint, save));
  assert.deepEqual(resumed.result, second);
  assert.equal(resumed.sessionId, "resumed-attempt");
  assert.equal(checkpoint?.sessionId, operatorId);
  assert.equal(calls, 2);

  const latest = checkpoint;
  await assert.rejects(runProjectTurn({ ...operator, sessionId: "invalid-final-attempt" },
    operatorPipe(modelPipe(() => []), latest, save)), /no single final project turn result/);
  assert.equal(checkpoint, latest);
});

test("a bounded operator checkpoint retains the decision when an earlier turn is too large", async () => {
  const operator = { ...request, role: "operator", prompt: "Very long earlier input. ".repeat(25_000) };
  const openingDecision = { status: "waiting", summary: "Confirm the expected destination." };
  const checkpoints: ReviewSessionSnapshot[] = [];
  const save = async (value: ReviewSessionSnapshot) => { checkpoints.push(value); };
  let calls = 0;
  const opening = modelPipe(() => calls++ === 0 ? [call(1, "complete_project_turn", openingDecision)] : []);
  await runProjectTurn(operator, operatorPipe(opening, null, save));
  assert.equal(checkpoints.length, 1);
  assert.ok(Buffer.from(checkpoints[0].bodyBase64, "base64").length <= 512 * 1024);

  calls = 0;
  const resuming = modelPipe((raw) => {
    assert.match(raw, /Confirm the expected destination/);
    assert.doesNotMatch(raw, /Very long earlier input/);
    return calls++ === 0 ? [call(2, "complete_project_turn", result)] : [];
  });
  await runProjectTurn({ ...operator, sessionId: "resumed-compact-attempt", prompt: "The expected destination is X." },
    operatorPipe(resuming, checkpoints[0], save));
  assert.equal(checkpoints.length, 2);

  calls = 0;
  await runProjectTurn({ ...operator, sessionId: "another-large-attempt" },
    operatorPipe(opening, checkpoints[1], save));
  assert.equal(checkpoints.length, 3);
  assert.notEqual(checkpoints[2].sha256, checkpoints[1].sha256);
});
