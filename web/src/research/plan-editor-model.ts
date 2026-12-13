import type { Arm } from "./types";

export const maxTrials = 512;
export const maxArms = 8;
export const maxRepetitions = 10;
const digest = /^[0-9a-f]{64}$/;
const gitCommit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export const armFactors = {
  model: "Model",
  skill: "Skill version",
  revision: "Code or snapshot revision",
  snapshot: "Frozen source snapshot",
  repositoryDigest: "Managed repository",
  instructions: "Instructions",
  network: "Network",
  documentDigest: "Pinned document",
  memoryMiB: "Memory limit",
  timeoutMs: "Timeout",
} satisfies Record<Exclude<keyof Arm, "id">, string>;

export function planTrialCount(cases: number | undefined, arms: number, repetitions: number) {
  if (cases === undefined || !Number.isSafeInteger(repetitions) || repetitions < 1) return undefined;
  return cases * arms * repetitions;
}

export function changedFactors(arms: readonly Arm[]) {
  const baseline = arms[0];
  return (Object.keys(armFactors) as (keyof typeof armFactors)[])
    .filter((key) => arms.some((arm) => arm[key] !== baseline[key]))
    .map((key) => armFactors[key]);
}

export function sourceSnapshotIssue(arms: readonly Arm[]) {
  for (const [index, arm] of arms.entries()) {
    for (const other of arms.slice(index + 1)) {
      if (arm.revision === other.revision) continue;
      const differentRepositories = arm.repositoryDigest && other.repositoryDigest && arm.repositoryDigest !== other.repositoryDigest;
      const differentSnapshots = arm.snapshot?.trim() && other.snapshot?.trim() && arm.snapshot !== other.snapshot;
      if (!differentRepositories && !differentSnapshots) {
        return `Arms ${arm.id} and ${other.id} use different source revisions. Attach distinct source snapshots or distinct managed repositories to both arms.`;
      }
    }
  }
}

export function armResourceIssue(arm: Arm) {
  if (arm.repositoryDigest !== undefined) {
    if (!digest.test(arm.repositoryDigest)) return "needs a managed repository digest with 64 lowercase hexadecimal characters.";
    if (!gitCommit.test(arm.revision)) return "needs a full Git commit in lowercase hexadecimal.";
    if (arm.snapshot !== undefined) return "cannot use both a source snapshot and a managed repository.";
  }
  if (arm.network === "allowlisted" && !digest.test(arm.documentDigest ?? "")) {
    return "needs a pinned document digest with 64 lowercase hexadecimal characters.";
  }
  if (arm.network === "none" && arm.documentDigest !== undefined) {
    return "needs the Allowlisted network option to use a pinned document.";
  }
}

export function planBudget(nanoUsd: bigint) {
  if (nanoUsd < 1n || nanoUsd > 9_000_000_000_000n) {
    throw new Error("Enter a positive USD budget of $9,000 or less.");
  }
  return Number(nanoUsd);
}
