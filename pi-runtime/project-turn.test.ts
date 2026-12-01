import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runProjectTurn } from "./project-turn.ts";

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
    const response = await runProjectTurn({ ...request, role }, pipe);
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
