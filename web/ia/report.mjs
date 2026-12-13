import { readFile } from "node:fs/promises";
import { analyzeScenarios, compare } from "./paths.mjs";
import workspace from "./workspace.json" with { type: "json" };

function describe(path) {
  if (!path) return "unreachable";
  const hops = path.filter(edge => edge.kind === "hop").length;
  const actions = path.map(edge => edge.condition ? `${edge.action} (${edge.condition})` : edge.action).join(" → ");
  const count = path.filter(edge => edge.kind !== "auto").length;
  return `${hops} hops / ${count} actions · ${actions}`;
}

function scenario({ viewport, visit, start, target }) {
  return `${viewport} ${visit} · ${start} → ${target}`;
}

const baseline = analyzeScenarios(workspace);
const candidate = process.argv[2];
if (candidate) {
  const changes = compare(baseline, analyzeScenarios(JSON.parse(await readFile(candidate, "utf8"))));
  for (const change of changes) {
    console.log(scenario(change), describe(change.previous), "⇒", describe(change.next));
  }
  const lost = changes.filter(change => change.lost);
  console.log(`${changes.length} changed, ${lost.length} lost`);
  if (lost.length) process.exitCode = 1;
} else {
  console.log(`Fewest actions at ${workspace.revision}. Data and permission prerequisites are assumed.`);
  for (const row of baseline) {
    console.log(scenario(row), describe(row.path));
  }
}
