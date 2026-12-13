import assert from "node:assert/strict";
import { chmod, link, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadResearchModels } from "./research-models.mjs";

const endpoint = "https://chatgpt.com/backend-api/codex/responses";
const subscriptionModel = { endpoint, auth: "pi-codex", provider: "openai-codex", id: "codex-fixture",
  version: "subscription", allowedProjects: ["fixture"], contextWindow: 16_384, maxTokens: 256 };
const apiModel = { endpoint: "https://provider.invalid/v1/responses", provider: "fixture", id: "api-fixture",
  version: "v1", contextWindow: 16_384, maxTokens: 256 };
const claims = Buffer.from(JSON.stringify({
  "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" },
})).toString("base64url");
const codexToken = "fixture." + claims + ".fixture";
const apiToken = "fixture-api-key";

async function fixture(t) {
  const state = await mkdtemp(join(tmpdir(), "lapspan-research-models-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const registry = join(state, "models.json");
  const env = { LAPSPAN_DEVICE_RESEARCH_MODELS_FILE: registry };
  const subscription = { configFile: join(state, "codex.json"), subscriptionDir: join(state, "research-subscription") };
  const api = { configFile: join(state, "api.json"), tokenFile: join(state, "research-token") };
  const auth = join(subscription.subscriptionDir, "auth.json");
  await mkdir(subscription.subscriptionDir, { mode: 0o700 });
  await writeFile(auth, JSON.stringify({
    "openai-codex": { type: "oauth", access: codexToken, refresh: "fixture-refresh", expires: Date.now() + 3_600_000 },
  }), { mode: 0o600 });
  await writeFile(subscription.configFile, JSON.stringify(subscriptionModel));
  await writeFile(api.configFile, JSON.stringify(apiModel));
  await writeFile(api.tokenFile, apiToken, { mode: 0o600 });
  async function configure(models = [subscription, api]) {
    await writeFile(registry, JSON.stringify({ defaultModel: subscriptionModel.id, models }));
  }
  await configure();
  return { state, env, subscription, api, auth, configure };
}

function assignment(project) {
  const job = { id: "research-fixture", project, profile: "research-trial" };
  return { job, key: { job: job.id, generation: 1, device: "device", worker: "worker" } };
}

function prompt(model) {
  return { model, input: [{ role: "user", content: "Reply with OK." }], instructions: "Reply with OK.",
    stream: true, max_output_tokens: 64 };
}

test("research broker keeps configured API keys and Codex subscription credentials on the host", async t => {
  const { state, env } = await fixture(t);
  const events = [];
  const provider = t.mock.method(globalThis, "fetch", async (url, request) => {
    const codex = String(url) === endpoint;
    assert.equal(String(url), codex ? endpoint : apiModel.endpoint);
    const headers = new Headers(request.headers);
    assert.equal(headers.get("authorization"), "Bearer " + (codex ? codexToken : apiToken));
    assert.equal(headers.get("chatgpt-account-id"), codex ? "fixture-account" : null);
    assert.equal(request.redirect, "error");
    const body = JSON.parse(request.body);
    assert.equal(body.model, codex ? subscriptionModel.id : apiModel.id);
    assert.equal(body.stream, true);
    assert.equal(body.store, false);
    events.push("provider");
    return new Response([
      { type: "response.output_text.delta", delta: "OK" },
      { type: codex ? "response.done" : "response.completed",
        response: { status: "completed", usage: { input_tokens: 12, output_tokens: 3, input_tokens_details: { cached_tokens: 2 } } } },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  });
  const modelRegistry = await loadResearchModels(state, env);
  assert.equal(modelRegistry.defaultModel, subscriptionModel.id);
  const codex = modelRegistry.models.get(subscriptionModel.id);
  const unauthorized = codex.forLease(assignment("another-project"), async () => assert.fail("Unauthorized billing attempt"));
  const refused = await unauthorized.request(prompt(subscriptionModel.id), AbortSignal.timeout(1_000));
  assert.equal(refused.status, 403);
  assert.equal(provider.mock.callCount(), 0);

  for (const { id, provider, version } of [subscriptionModel, apiModel]) {
    const selected = modelRegistry.models.get(id);
    assert.deepEqual(selected.model, { id, provider, version, api: "openai-responses" });
    const lease = selected.forLease(assignment("fixture"), async (path, body) => {
      assert.match(path, /^projects\/fixture\/model-requests\/[a-f0-9-]+\/(reservation|settlement)$/);
      assert.doesNotMatch(JSON.stringify(body), /fixture-refresh|fixture-account|fixture-api-key/);
      if (path.endsWith("/reservation")) {
        assert.equal(body.model, id);
        assert.equal(body.version, version);
        assert.equal(body.estimate.output, 64);
        events.push("reservation");
      } else {
        assert.deepEqual(body.usage, { input: 10, output: 3, cacheRead: 2, cacheWrite: 0 });
        events.push("settlement");
      }
      return 204;
    });
    assert.deepEqual(lease.descriptor, { id, contextWindow: 16_384, maxTokens: 256, api: "openai-responses" });
    const response = await lease.request(prompt(id), AbortSignal.timeout(3_000));
    assert.equal(response.status, 200);
    const payload = await response.text();
    assert.match(payload, /"type":"response.completed"/);
    assert.doesNotMatch(payload, /fixture-refresh|fixture-account|fixture-api-key/);
  }
  assert.deepEqual(events, ["reservation", "provider", "settlement", "reservation", "provider", "settlement"]);
  assert.deepEqual(await readdir(join(state, "model-settlements")), []);
});

test("research registry rejects ambiguous credentials, unsafe project grants, and production aliases", async t => {
  const { state, env, subscription, api, auth, configure } = await fixture(t);
  const load = (extra = {}) => loadResearchModels(state, { ...env, ...extra });
  for (const { auth, allowedProjects, endpoint } of [
    { auth: "pi-codex", allowedProjects: undefined }, { auth: "pi-codex", allowedProjects: [] },
    { auth: "pi-codex", allowedProjects: ["*"] }, { auth: "pi-codex", allowedProjects: ["fixture", "fixture"] },
    { auth: "pi-codex", allowedProjects: ["fixture"], endpoint: "https://other.example/v1/responses" },
    { auth: "api-key", allowedProjects: undefined },
  ]) {
    await writeFile(subscription.configFile, JSON.stringify({ ...subscriptionModel, auth, allowedProjects,
      endpoint: endpoint ?? subscriptionModel.endpoint }));
    await assert.rejects(load(), /configuration|allowed projects/i);
  }
  await writeFile(subscription.configFile, JSON.stringify(subscriptionModel));
  await configure([{ ...subscription, tokenFile: api.tokenFile }]);
  await assert.rejects(load(), /invalid Device research model entry/i);
  await configure([{ ...subscription, subscriptionDir: "relative-private" }]);
  await assert.rejects(load(), /invalid Device research model entry/i);
  await configure([{ configFile: subscription.configFile, tokenFile: api.tokenFile }]);
  await assert.rejects(load(), /configuration|subscription/i);
  await configure();
  await chmod(auth, 0o644);
  await assert.rejects(load(), /private Pi subscription/i);
  await chmod(auth, 0o600);
  const alias = join(state, "production-alias");
  await symlink(subscription.subscriptionDir, alias);
  await assert.rejects(load({ LAPSPAN_DEVICE_SUBSCRIPTION_DIR: alias }), /separate provider credentials/i);
  const productionSubscription = join(state, "ordinary-subscription");
  await mkdir(productionSubscription, { mode: 0o700 });
  await link(auth, join(productionSubscription, "auth.json"));
  await assert.rejects(load({ LAPSPAN_DEVICE_SUBSCRIPTION_DIR: productionSubscription }), /separate provider credentials/i);
  const productionToken = join(state, "model-token");
  await link(api.tokenFile, productionToken);
  await assert.rejects(load({ CREDENTIALS_DIRECTORY: state }), /separate provider credentials/i);
});
