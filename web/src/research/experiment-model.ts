import type { Arm, Observation, ObservationEvent, RepositoryCheck, Trial } from "./types";

export const armFields = [
  "id", "model", "skill", "revision", "network", "memoryMiB", "timeoutMs", "instructions", "snapshot",
  "repositoryDigest", "documentDigest",
] as const;

export function networkLabel(network: string) {
  if (network === "none") return "Blocked";
  if (network === "allowlisted") return "Allowlisted";
  return network;
}

export function armDifferences(planned: Arm, actual?: Arm) {
  return armFields.filter((field) => planned[field] !== actual?.[field]);
}

function recordedCheck(check?: RepositoryCheck) {
  return Boolean(check && Number.isSafeInteger(check.exitCode) && typeof check.output === "string");
}

export function pinEvidence(arm: Arm, observation?: Observation) {
  const repo = observation?.repository;
  const observedDocument = observation?.documentDigest;
  const repositoryChanged = !!repo && (repo.digest !== arm.repositoryDigest || repo.revision !== arm.revision);
  const documentChanged = !!observedDocument && observedDocument !== arm.documentDigest;
  const repositoryMissing = !!arm.repositoryDigest && (!repo || !recordedCheck(repo.build) || !recordedCheck(repo.test));
  const documentMissing = arm.network === "allowlisted" && (!arm.documentDigest || !observedDocument);
  const network = observation?.sandbox?.network;
  const networkChanged = network !== undefined && network !== arm.network;
  return {
    repositoryChanged, documentChanged, repositoryMissing, documentMissing,
    networkChanged, drifted: repositoryChanged || documentChanged || networkChanged,
    missing: repositoryMissing || documentMissing,
  };
}

export function trialPassed(arm: Arm, trial?: Trial): boolean | undefined {
  if (!trial?.observation?.complete || armDifferences(arm, trial.observation.actual).length) return;
  const evidence = pinEvidence(arm, trial.observation);
  if (evidence.drifted || evidence.missing) return;
  const repo = trial.observation.repository;
  if (trial.status === "passed" && trial.passed === true && (!repo || (repo.build.exitCode === 0 && repo.test.exitCode === 0))) return true;
  if (trial.status === "failed" && trial.passed === false) return false;
}

type CaseResult = {
  id: string;
  repetitions: (Trial | undefined)[][];
  rates: (number | undefined)[];
};

type Effect =
  | { kind: "none" }
  | { kind: "paired"; armIds: [string, string]; difference?: number }
  | { kind: "crossed"; models: [string, string]; blocked?: number; allowed?: number; difference?: number };

function effects(arms: readonly Arm[], cases: readonly CaseResult[]): Effect {
  function averagedDifference(baseline: number, candidate: number) {
    if (!cases.length) return;
    let sum = 0;
    for (const { rates } of cases) {
      const left = rates[baseline];
      const right = rates[candidate];
      if (left === undefined || right === undefined) return;
      sum += right - left;
    }
    return sum / cases.length;
  }
  if (arms.length === 2) {
    return { kind: "paired", armIds: [arms[0].id, arms[1].id], difference: averagedDifference(0, 1) };
  }
  if (arms.length !== 4) return { kind: "none" };
  const models = [...new Set(arms.map(({ model }) => model))];
  const varying = new Set(arms.flatMap((arm) => armDifferences(arms[0], arm)));
  if (models.length !== 2 || [...varying].some((field) => !["id", "model", "network", "documentDigest"].includes(field))) {
    return { kind: "none" };
  }
  const indices = (network: Arm["network"]) => models.map((model) =>
    arms.findIndex((arm) => arm.model === model && arm.network === network));
  const blockedIndices = indices("none");
  const allowedIndices = indices("allowlisted");
  if ([...blockedIndices, ...allowedIndices].includes(-1)) return { kind: "none" };
  const document = arms[allowedIndices[0]].documentDigest;
  if (!document || document !== arms[allowedIndices[1]].documentDigest) return { kind: "none" };
  const blocked = averagedDifference(blockedIndices[0], blockedIndices[1]);
  const allowed = averagedDifference(allowedIndices[0], allowedIndices[1]);
  return {
    kind: "crossed", models: [models[0], models[1]], blocked, allowed,
    difference: blocked === undefined || allowed === undefined ? undefined : allowed - blocked,
  };
}

function median(durations: number[]) {
  if (!durations.length) return;
  durations.sort((left, right) => left - right);
  const middle = Math.floor(durations.length / 2);
  return durations.length % 2 ? durations[middle] : (durations[middle - 1] + durations[middle]) / 2;
}

export function experimentResults(arms: readonly Arm[], repetitions: number, caseIds: readonly string[], trials: readonly Trial[]) {
  const byCell = new Map<string, Trial | null>();
  const key = (caseId: string, repetition: number, armId: string) => JSON.stringify([caseId, repetition, armId]);
  const usage = new Map(arms.map(({ id }) => [id, { id, cost: 0n, reports: 0, durations: [] as number[] }]));
  let recordedCost = 0n;
  let costReports = 0;
  const recorded = new Set<string>();
  for (const trial of trials) {
    const cell = key(trial.caseId, trial.repetition, trial.armId);
    byCell.set(cell, byCell.has(cell) ? null : trial);
    if (!trial.observation || recorded.has(trial.id)) continue;
    recorded.add(trial.id);
    const arm = usage.get(trial.armId);
    const { costNanoUsd, durationMs } = trial.observation;
    if (arm && Number.isSafeInteger(durationMs) && durationMs >= 0) arm.durations.push(durationMs);
    if (Number.isSafeInteger(costNanoUsd) && costNanoUsd >= 0) {
      const amount = BigInt(costNanoUsd);
      recordedCost += amount;
      costReports++;
      if (arm) {
        arm.cost += amount;
        arm.reports++;
      }
    }
  }
  let drifted = 0;
  let firstDrift: { caseId: string; repetition: number } | undefined;
  let unverified = 0;
  const cases = caseIds.map((id): CaseResult => {
    const attempts = Array.from({ length: repetitions }, (_, index) =>
      arms.map(({ id: armId }) => byCell.get(key(id, index + 1, armId)) ?? undefined));
    const rates = arms.map((arm, armIndex) => {
      const outcomes = attempts.map((row, repetition) => {
        const trial = row[armIndex];
        const outcome = trialPassed(arm, trial);
        if (outcome === undefined) {
          if (trial?.observation && (armDifferences(arm, trial.observation.actual).length || pinEvidence(arm, trial.observation).drifted)) {
            drifted++;
            firstDrift ??= { caseId: id, repetition: repetition + 1 };
          } else {
            unverified++;
          }
        }
        return outcome;
      });
      if (outcomes.some((outcome) => outcome === undefined)) return undefined;
      return outcomes.filter(Boolean).length / repetitions;
    });
    return { id, repetitions: attempts, rates };
  });
  const armUsage = [...usage.values()].map(({ durations, ...arm }) => ({ ...arm, medianMs: median(durations) }));
  return { cases, effects: effects(arms, cases), recordedCost, costReports, armUsage, drifted, firstDrift, unverified };
}

type Alignment = { baseline?: ObservationEvent; candidate?: ObservationEvent };

export function alignEvents(baseline: readonly ObservationEvent[], candidate: readonly ObservationEvent[]): Alignment[] {
  const key = ({ kind, name, parent }: ObservationEvent) => JSON.stringify([kind, name, parent]);
  const left = baseline.map(key);
  const right = candidate.map(key);
  const lengths = Array.from({ length: left.length + 1 }, () => new Uint16Array(right.length + 1));
  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      lengths[i][j] = left[i] === right[j] ? 1 + lengths[i + 1][j + 1] : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    }
  }
  const rows: Alignment[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    if (i < left.length && j < right.length && left[i] === right[j]) {
      rows.push({ baseline: baseline[i++], candidate: candidate[j++] });
    } else if (i < left.length && (j === right.length || lengths[i + 1][j] >= lengths[i][j + 1])) {
      rows.push({ baseline: baseline[i++] });
    } else {
      rows.push({ candidate: candidate[j++] });
    }
  }
  return rows;
}
