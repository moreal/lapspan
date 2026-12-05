export const badgeTones = ["neutral", "waiting", "info", "success", "danger"] as const;
export type BadgeTone = typeof badgeTones[number];

const phaseTones: Readonly<Record<string, BadgeTone>> = {
  queued: "waiting",
  waiting: "waiting",
  planning: "waiting",
  delegated: "info",
  reviewed: "info",
  running: "info",
  claimed: "info",
  partial: "info",
  completed: "success",
  passed: "success",
  succeeded: "success",
  applied: "success",
  failed: "danger",
  error: "danger",
  interrupted: "danger",
};

export function badgeToneForPhase(phase: string): BadgeTone {
  return phaseTones[phase] ?? "neutral";
}
