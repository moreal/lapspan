import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

const maxModels = 24;

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function absolute(value) {
  return typeof value === "string" && isAbsolute(value);
}

async function fileIdentity(path) {
  if (!path) return;
  const info = await stat(path, { bigint: true }).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info) return `${info.dev}:${info.ino}`;
}

export async function loadResearchModels(state, env = process.env) {
  const path = env.LAPSPAN_DEVICE_RESEARCH_MODELS_FILE;
  if (!path) return;
  if (!absolute(path)) throw new Error("Device research model registry needs an absolute path");
  const raw = await readFile(path, "utf8");
  let document;
  try { document = JSON.parse(raw); }
  catch { throw new Error("Invalid Device research model registry JSON"); }
  if (!record(document) || !Object.keys(document).every(key => key === "defaultModel" || key === "models") ||
      typeof document.defaultModel !== "string" || !Array.isArray(document.models) ||
      !document.models.length || document.models.length > maxModels) {
    throw new Error("Invalid Device research model registry");
  }
  const { loadModelBroker } = await import("./model-broker.mjs");
  const productionToken = env.LAPSPAN_DEVICE_MODEL_TOKEN_FILE ??
    (env.CREDENTIALS_DIRECTORY && join(env.CREDENTIALS_DIRECTORY, "model-token"));
  const productionSubscription = env.LAPSPAN_DEVICE_SUBSCRIPTION_DIR &&
    join(env.LAPSPAN_DEVICE_SUBSCRIPTION_DIR, "auth.json");
  const production = await Promise.all([fileIdentity(productionToken), fileIdentity(productionSubscription)]);
  const models = new Map();
  for (const entry of document.models) {
    if (!record(entry) || !absolute(entry.configFile) ||
        !(absolute(entry.tokenFile) && entry.subscriptionDir === undefined ||
          absolute(entry.subscriptionDir) && entry.tokenFile === undefined) || Object.keys(entry).length !== 2) {
      throw new Error("Invalid Device research model entry");
    }
    const credential = await fileIdentity(entry.tokenFile ?? join(entry.subscriptionDir, "auth.json"));
    if (credential !== undefined && production.includes(credential)) {
      throw new Error("Research requires separate provider credentials");
    }
    const broker = await loadModelBroker(state, {
      LAPSPAN_DEVICE_MODEL_CONFIG_FILE: entry.configFile,
      LAPSPAN_DEVICE_MODEL_TOKEN_FILE: entry.tokenFile,
      LAPSPAN_DEVICE_SUBSCRIPTION_DIR: entry.subscriptionDir,
      LAPSPAN_DEVICE_MODEL_ALLOW_LOOPBACK_HTTP: env.LAPSPAN_DEVICE_MODEL_ALLOW_LOOPBACK_HTTP,
    }, { research: true });
    if (models.has(broker.model.id)) throw new Error("Duplicate research model ID");
    models.set(broker.model.id, broker);
  }
  if (!models.has(document.defaultModel)) throw new Error("Default research model is unavailable");
  return { defaultModel: document.defaultModel, models };
}
