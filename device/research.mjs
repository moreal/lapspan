import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { basename, isAbsolute, normalize } from "node:path";
import { Readable } from "node:stream";
import { createWebFetch } from "../cli/foreground-webfetch.mjs";
import { InputVerificationError } from "../sandbox/inputs.mjs";

const stages = {
  propose: ["turns", "evalSets", "plan", "loopArm", "referencePlan"],
  seal: ["plan", "cases"],
  review: ["plan", "evalSetDigest"],
  trial: ["arm", "task", "trialId", "sandboxResources", "sandboxTimeoutMs"],
  score: ["plan", "task", "expected", "output", "criteria"],
  decide: ["plan", "evidenceDigest", "results"],
};
const researchCohorts = { propose: "candidate", trial: "candidate", seal: "test", score: "test", review: "review", decide: "review" };
const commonFields = ["kind", "stage", "project", "subject", "jobId", "planDigest"];
const armFields = ["id", "model", "skill", "revision", "instructions", "network", "memoryMiB", "timeoutMs", "snapshot", "repositoryDigest", "documentDigest"];
const taskFields = ["id", "input", "sourceRun", "snapshot"];
const subjects = new Set(["implementation", "reviewer", "loop"]);
const digest = /^[a-f0-9]{64}$/;
const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const projectName = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/;
const shellName = /^(?:ba|da|fi|k|tc|z|c)?sh$/;
const mandatoryCapabilities = ["sandbox.bubblewrap", "model.broker", "limit.cpu", "limit.memory", "limit.processes"];
const trialCapabilities = ["sandbox.attempt-resources", "sandbox.attempt-timeout"];
const resourceFields = ["cpuPercent", "memoryBytes", "maxProcesses"];
const maxPayloadBytes = 1_000_000;
const maxSnapshotBytes = 64 * 1024;
const mebibyte = 1024 * 1024;

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

function fields(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every(key => keys.includes(key));
}

function version(value) {
  return typeof value === "string" && Buffer.byteLength(value) >= 1 && Buffer.byteLength(value) <= 128 &&
    !/[\p{White_Space}\p{Cc}]/u.test(value);
}

function frozenSnapshot(value) {
  return value == null || (typeof value === "string" && !value.includes("\0") && Buffer.byteLength(value) <= maxSnapshotBytes);
}

function validDigest(value) {
  return typeof value === "string" && digest.test(value);
}

function trialPinCapabilities(project, { revision, repositoryDigest, documentDigest }) {
  return [
    ...(repositoryDigest === undefined ? [] : ["research.repo." + sha256(`${project}\n${revision}\n${repositoryDigest}`).slice(0, 48)]),
    ...(documentDigest === undefined ? [] : ["research.doc." + sha256(`${project}\n${documentDigest}`).slice(0, 48)]),
  ];
}

function validTrialPins(arm) {
  const { network, revision, snapshot, repositoryDigest, documentDigest } = arm;
  return (repositoryDigest === undefined || (validDigest(repositoryDigest) && commit.test(revision) && snapshot == null)) &&
    (documentDigest === undefined ? network === "none" : network === "allowlisted" && validDigest(documentDigest));
}

export function researchCohort(stage) {
  if (typeof stage === "string" && Object.hasOwn(researchCohorts, stage)) return researchCohorts[stage];
}

export function researchModelCapability(model) {
  return "model.research." + sha256(model).slice(0, 48);
}

export function validResearchProfile(name, profile, platform) {
  const { researchStage, argv, modelBroker, resources, runtimeCheckpoint, implementationGroupPlan,
    reviewSession, reviewWait, reviewTranscript, reviewSnapshotOnly, reviewGroundedSynthesis } = profile;
  if (researchStage === undefined) return !name.startsWith("research-");
  return platform === "linux" && typeof researchStage === "string" &&
    Object.hasOwn(stages, researchStage) && name === "research-" + researchStage &&
    argv.length === 2 && argv[1] === researchStage && modelBroker &&
    Array.isArray(profile.capabilities) && !profile.capabilities.length &&
    resourceFields.every(key => Number.isSafeInteger(resources?.[key]) && resources[key] > 0) &&
    !runtimeCheckpoint && !implementationGroupPlan && !reviewSession && !reviewWait &&
    !reviewTranscript && !reviewSnapshotOnly && !reviewGroundedSynthesis;
}

function selectedModel(input) {
  if (input.stage === "trial") return input.arm.model;
  if (input.stage === "propose") return input.loopArm?.model;
}

export function researchPayload(job, profile, required) {
  const { input } = job;
  const stage = profile.researchStage;
  if (stage === undefined && input?.kind !== "research") return;
  function invalid() { throw new Error("Central returned an invalid research assignment"); }
  if (stage === undefined || input?.kind !== "research" || input.stage !== stage ||
      job.profile !== "research-" + stage || !fields(input, [...commonFields, ...stages[stage]]) ||
      input.project !== job.project || input.jobId !== job.id || !subjects.has(input.subject) ||
      typeof input.planDigest !== "string" || !digest.test(input.planDigest) ||
      !["research." + stage, ...mandatoryCapabilities].every(value => required?.includes(value))) invalid();
  if (stage === "trial" && (!trialCapabilities.every(value => required.includes(value)) ||
      !fields(input.task, taskFields) || !fields(input.arm, armFields) || typeof input.task.input !== "string" ||
      ![input.arm.model, input.arm.skill, input.arm.revision].every(version) || typeof input.arm.instructions !== "string" ||
      !frozenSnapshot(input.arm.snapshot) || !frozenSnapshot(input.task.snapshot) || !validTrialPins(input.arm) ||
      !trialPinCapabilities(job.project, input.arm).every(value => required.includes(value)))) invalid();
  if (stage === "propose" && input.loopArm != null &&
      (!fields(input.loopArm, armFields) || !version(input.loopArm.model) || !frozenSnapshot(input.loopArm.snapshot) ||
        input.loopArm.repositoryDigest !== undefined || input.loopArm.documentDigest !== undefined)) invalid();
  if (stage === "score" && !fields(input.task, taskFields)) invalid();
  const model = selectedModel(input);
  if (model !== undefined && !required.includes(researchModelCapability(model))) invalid();
  if (Buffer.byteLength(JSON.stringify(input)) > maxPayloadBytes) invalid();
  return input;
}

function validArgv(argv, paths) {
  return Array.isArray(argv) && argv.length > 0 && argv.length <= 32 &&
    argv.every(arg => typeof arg === "string" && Buffer.byteLength(arg) <= 2048 && !/\p{Cc}/u.test(arg)) &&
    isAbsolute(argv[0]) && normalize(argv[0]) === argv[0] && !shellName.test(basename(argv[0])) &&
    paths.some(path => argv[0].startsWith(path + "/"));
}

function validDocumentUrl(value) {
  if (typeof value !== "string" || Buffer.byteLength(value) > 2048 || /[?#]/.test(value)) return false;
  const url = URL.parse(value);
  return url?.protocol === "https:" && url.href === value && !url.username && !url.password &&
    !url.hostname.startsWith("[") && !isIP(url.hostname);
}

export async function loadResearchProjects(profile, env = process.env, webFetch = createWebFetch) {
  const path = env.LAPSPAN_DEVICE_RESEARCH_PROJECTS_FILE;
  if (path === undefined) return new Map();
  if (profile?.researchStage !== "trial" || !isAbsolute(path)) throw new Error("Research project registry requires a trial profile and an absolute path");
  const document = JSON.parse(await readFile(path, "utf8"));
  const invalid = () => { throw new Error("Invalid Device research project registry"); };
  if (!document || typeof document !== "object" || Array.isArray(document)) invalid();
  const projects = new Map();
  for (const [project, definition] of Object.entries(document)) {
    if (!projectName.test(project) || !fields(definition, ["repositories", "documents"]) ||
        !definition.repositories || typeof definition.repositories !== "object" || Array.isArray(definition.repositories) ||
        !Array.isArray(definition.documents)) invalid();
    const repositories = new Map();
    for (const [revision, entry] of Object.entries(definition.repositories)) {
      if (!commit.test(revision) || !fields(entry, ["archiveFile", "sha256", "build", "test"]) ||
          typeof entry.archiveFile !== "string" || !isAbsolute(entry.archiveFile) || /\p{Cc}/u.test(entry.archiveFile) ||
          !validDigest(entry.sha256) || ![entry.build, entry.test].every(argv => validArgv(argv, profile.paths))) invalid();
      repositories.set(revision, entry);
    }
    const documents = new Map();
    for (const entry of definition.documents) {
      if (!fields(entry, ["url", "sha256"]) || !validDocumentUrl(entry.url) || !validDigest(entry.sha256) || documents.has(entry.sha256)) invalid();
      documents.set(entry.sha256, entry);
    }
    let fetchDocument;
    if (documents.size) {
      const origins = [...new Set([...documents.values()].map(({ url }) => new URL(url).origin))];
      try { fetchDocument = webFetch({ origins, timeoutMs: 15_000, preserveUtf8Bom: true }); }
      catch { invalid(); }
    }
    projects.set(project, { repositories, documents, fetchDocument });
  }
  return projects;
}

export function researchInputCapabilities(projects) {
  const capabilities = [];
  for (const [project, { repositories, documents }] of projects) {
    for (const [revision, { sha256 }] of repositories) {
      capabilities.push(...trialPinCapabilities(project, { revision, repositoryDigest: sha256 }));
    }
    for (const documentDigest of documents.keys()) capabilities.push(...trialPinCapabilities(project, { documentDigest }));
  }
  return capabilities;
}

async function openArchive(path, signal) {
  signal.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error("Research repository archive is unavailable");
    signal.throwIfAborted();
    return new Response(Readable.toWeb(file.createReadStream()));
  } catch (error) {
    await file.close();
    throw error;
  }
}

export function bindResearchInputs(input, projects) {
  if (input.stage !== "trial") return { request: input };
  const { revision, repositoryDigest, documentDigest } = input.arm;
  const project = projects?.get(input.project);
  const repository = repositoryDigest !== undefined && project?.repositories.get(revision);
  if (repositoryDigest !== undefined && repository?.sha256 !== repositoryDigest) throw new Error("Research repository is unavailable");
  const document = documentDigest !== undefined && project?.documents.get(documentDigest);
  if (documentDigest !== undefined && !document) throw new Error("Research document is unavailable");
  const request = { ...input, ...(repository && { repository: { build: repository.build, test: repository.test } }),
    ...(document && { document: { url: document.url } }) };
  return {
    request,
    ...(repository && { async fetchSource(hash, signal) {
      if (hash !== repositoryDigest) throw new Error("Research repository is unavailable");
      return openArchive(repository.archiveFile, signal);
    } }),
    ...(document && { async fetchDocument(hash, signal) {
      if (hash !== documentDigest) throw new Error("Research document is unavailable");
      const response = await project.fetchDocument(document.url, signal);
      if (response.url !== document.url || response.status !== 200) throw new Error("Research document is unavailable");
      const bytes = Buffer.from(response.body, "utf8");
      if (sha256(bytes) !== hash) throw new InputVerificationError("Research document has an invalid digest");
      return bytes;
    } }),
  };
}

export { loadResearchModels } from "./research-models.mjs";

export function bindResearchModel(input, registry, assignment, put) {
  const selected = selectedModel(input) ?? registry?.defaultModel;
  const broker = registry?.models.get(selected);
  if (!broker) throw new Error("Device cannot serve the research model revision");
  const model = broker.forLease(assignment, put);
  const { api, ...descriptor } = model.descriptor;
  return { ...model, descriptor, researchModel: broker.model, projectRequest: input };
}

export function researchSandboxInput(input) {
  const bytes = Buffer.from(JSON.stringify(input));
  const artifact = { content_base64: bytes.toString("base64"), sha256: sha256(bytes) };
  const { repositoryDigest, documentDigest } = input.stage === "trial" ? input.arm : {};
  return { artifact, ...(repositoryDigest && { sourceSnapshotSha256: repositoryDigest }),
    ...(documentDigest && { researchDocumentSha256: documentDigest }) };
}

export function researchSandboxManifest(profile, resources, { repositoryDigest, documentDigest } = {}) {
  if (!resources || !resourceFields.every(key => Number.isSafeInteger(resources[key]) && resources[key] > 0)) return;
  const runtimeDigest = sha256([...new Set(profile.paths)].sort().join("\n") + "\n");
  const { cpuPercent, memoryBytes, maxProcesses } = resources;
  return { network: documentDigest ? "allowlisted" : "none", workspace: "ephemeral", cpuPercent, memoryBytes, maxProcesses,
    timeoutMs: profile.timeoutMs, runtimeDigest, ...(repositoryDigest && { repositoryDigest }), ...(documentDigest && { documentDigest }) };
}

export function matchesResearchSandbox(input, sandbox) {
  return sandbox && (input.stage !== "trial" || (
    input.arm.network === sandbox.network && input.arm.timeoutMs === sandbox.timeoutMs &&
    input.arm.repositoryDigest === sandbox.repositoryDigest && input.arm.documentDigest === sandbox.documentDigest &&
    input.arm.timeoutMs === input.sandboxTimeoutMs && input.sandboxResources.cpuPercent === 100 &&
    input.sandboxResources.maxProcesses === 128 && input.arm.memoryMiB * mebibyte === input.sandboxResources.memoryBytes &&
    resourceFields.every(key => input.sandboxResources[key] === sandbox[key])
  ));
}

function validRepositoryCheck(check) {
  if (!fields(check, ["exitCode", "output"])) return false;
  const { exitCode, output } = check;
  return Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255 && typeof output === "string" &&
    Buffer.byteLength(output) <= 4096 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(output);
}

function validRepositoryReadback(value, digest, revision) {
  return digest === undefined ? value === undefined : fields(value, ["digest", "revision", "build", "test"]) &&
    value.digest === digest && value.revision === revision && validRepositoryCheck(value.build) && validRepositoryCheck(value.test);
}

export function researchObservation(input, output, sandbox, model, durationMs) {
  if (output.stage !== input.stage || output.planDigest !== input.planDigest || !matchesResearchSandbox(input, sandbox)) return;
  if (input.stage !== "trial") return output;
  const { output: result, events, complete, repository, documentDigest } = output.observation ?? {};
  const { repositoryDigest, documentDigest: verifiedDocumentDigest, ...isolation } = sandbox;
  if (typeof result !== "string" || !Array.isArray(events) || typeof complete !== "boolean" ||
      !validRepositoryReadback(repository, repositoryDigest, input.arm.revision) || documentDigest !== verifiedDocumentDigest ||
      model?.id !== input.arm.model || !Number.isSafeInteger(durationMs) || durationMs < 0 || durationMs > sandbox.timeoutMs) return;
  const actual = { ...input.arm, network: sandbox.network, memoryMiB: sandbox.memoryBytes / mebibyte, timeoutMs: sandbox.timeoutMs,
    model: model.id };
  const snapshot = repositoryDigest === undefined ? input.arm.snapshot ?? input.task.snapshot : undefined;
  const evidence = { input: input.task.input, ...(snapshot != null && { snapshot }) };
  return { stage: output.stage, planDigest: output.planDigest, observation: {
    actual, output: result, events, complete, durationMs, costNanoUsd: 0,
    ...(repository && { repository }), ...(documentDigest && { documentDigest }),
    sandbox: { ...isolation, modelProvider: model.provider, modelVersion: model.version,
      inputDigest: sha256(JSON.stringify(evidence)), instructionsDigest: sha256(actual.instructions) },
  } };
}
