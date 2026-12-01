import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const daemon = fileURLToPath(new URL("./daemon.mjs", import.meta.url));
const token = "2".repeat(64);
const supported = process.platform === "darwin" || (process.platform === "linux" &&
  process.env.PIKA_BWRAP && process.env.PIKA_SANDBOX_PROBE && process.env.PIKA_SANDBOX_PROBE_CLOSURE);

async function startDevice(context, enrollmentStatuses) {
  const directory = await mkdtemp(join(tmpdir(), "pika-enrollment-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const state = join(directory, "state");
  const profiles = join(directory, "profiles.json");
  const enrollment = join(directory, "enrollment-token");
  await writeFile(profiles, JSON.stringify({ review: { argv: [process.execPath] } }));
  await writeFile(enrollment, token, { mode: 0o600 });

  const requests = [];
  let submitted = 0;
  const server = createServer(async (request, reply) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ path: request.url, auth: request.headers.authorization, body: JSON.parse(Buffer.concat(chunks)) });
    const status = request.url.endsWith("/enroll") ? enrollmentStatuses[submitted++] ?? 400 : 401;
    if (status === "timeout") return;
    if (status === "disconnect") request.socket.destroy();
    else reply.writeHead(status).end();
  });
  context.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PIKA_DEVICE_")));
  const result = run(process.execPath, [daemon], { timeout: 10_000, env: {
    ...env,
    PIKA_CENTRAL_URL: `http://127.0.0.1:${server.address().port}`,
    PIKA_DEVICE_ALLOW_LOOPBACK_HTTP: "1",
    PIKA_DEVICE_ID: "worker",
    STATE_DIRECTORY: state,
    PIKA_DEVICE_PROFILES_FILE: profiles,
    PIKA_ENROLLMENT_TOKEN_FILE: enrollment,
  } });
  return { result, state, requests };
}

for (const failure of ["disconnect", "timeout"]) {
  test(`Device keeps its credential after enrollment ${failure} and a temporary refusal`, { skip: !supported }, async context => {
    const { result, state, requests } = await startDevice(context, [failure, 503, 204]);
    await assert.rejects(result, { code: 1, stderr: /Central refused Device claims \(HTTP 401\)/ });
    const identity = JSON.parse(await readFile(join(state, "identity.json"), "utf8"));
    assert.match(identity.token, /^[a-f0-9]{64}$/);
    assert.equal(await readFile(join(state, "enrolled"), "utf8"), "");
    assert.deepEqual(requests.map(({ path, auth }) => ({ path, auth })), [
      ...Array(3).fill({ path: "/v1/devices/worker/enroll", auth: `Bearer ${token}` }),
      { path: "/v1/devices/worker/claim", auth: `Bearer ${identity.token}` },
    ]);
    assert.deepEqual(requests.slice(0, 3).map(({ body }) => body), Array(3).fill({ credential: identity.token }));
  });
}

test("Device stops immediately when Central rejects its enrollment token", { skip: !supported }, async context => {
  const { result, state, requests } = await startDevice(context, [401]);
  await assert.rejects(result, { code: 1, stderr: /Central refused Device enrollment \(HTTP 401\)/ });
  assert.equal(requests.length, 1);
  await assert.rejects(readFile(join(state, "enrolled")), { code: "ENOENT" });
});

test("Device stops after three transient enrollment failures", { skip: !supported }, async context => {
  const { result, state, requests } = await startDevice(context, [408, 429, 503]);
  await assert.rejects(result, { code: 1, stderr: /Central refused Device enrollment \(HTTP 503\)/ });
  assert.equal(requests.length, 3);
  await assert.rejects(readFile(join(state, "enrolled")), { code: "ENOENT" });
});
