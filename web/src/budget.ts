export interface BudgetHold {
  id: string;
  requiredNanoUsd: string;
}

const maxNanoUsd = 9_223_372_036_854_775_807n;
const nanosPerDollar = 1_000_000_000n;
const dollars = new Intl.NumberFormat("en-US");

export function isBudgetHold(value: unknown): value is BudgetHold {
  if (value === null || typeof value !== "object" || !("id" in value) || !("requiredNanoUsd" in value)) return false;
  const { id, requiredNanoUsd } = value;
  if (typeof id !== "string" || id.length !== 32 || !/^[0-9a-f]{32}$/.test(id) ||
      typeof requiredNanoUsd !== "string" || !/^(?:0|[1-9][0-9]{0,18})$/.test(requiredNanoUsd)) return false;
  const amount = BigInt(requiredNanoUsd);
  return amount.toString() === requiredNanoUsd && amount <= maxNanoUsd;
}

export function formatNanoUsd(nanoUsd: string): string {
  const amount = BigInt(nanoUsd);
  const absolute = amount < 0n ? -amount : amount;
  const whole = dollars.format(absolute / nanosPerDollar);
  const fraction = (absolute % nanosPerDollar).toString().padStart(9, "0").replace(/0+$/, "").padEnd(2, "0");
  return `${amount < 0n ? "−" : ""}$${whole}.${fraction}`;
}

export function budgetHoldMessage(hold: BudgetHold): string {
  return `The next model request needs ${formatNanoUsd(hold.requiredNanoUsd)} in available project budget.`;
}
