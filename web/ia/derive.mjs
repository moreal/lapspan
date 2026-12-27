import { pathToFileURL } from "node:url";
import { analyze } from "./paths.mjs";
import { concepts, subjects } from "./domain.mjs";
import sections from "./candidates/project-sections.json" with { type: "json" };
import workspace from "./workspace.json" with { type: "json" };

export function states({ fields, valid }) {
  const all = Object.entries(fields).reduce(
    (rows, [name, values]) => rows.flatMap(row => values.map(value => ({ ...row, [name]: value }))), [{}]);
  return all.filter(valid);
}

export const allowed = (subject, state) =>
  Object.entries(subject.actions).filter(([, action]) => action.refusal(state) === null).map(([id]) => id);

const offered = (action, state) => action.currentButton ? action.currentButton(state) : action.refusal(state) === null;

export function gaps(subject) {
  return Object.entries(subject.actions).flatMap(([action, rule]) => {
    const rows = states(subject);
    const refused = rows.filter(state => offered(rule, state) && rule.refusal(state) !== null);
    const hidden = rows.filter(state => !offered(rule, state) && rule.refusal(state) === null);
    return refused.length || hidden.length
      ? [{ action, opensForm: rule.opensForm ?? false, refused: refused.length, hidden: hidden.length,
        reasons: [...new Set(refused.map(state => rule.refusal(state)))] }] : [];
  });
}

export function requiredFields(subject, decide) {
  const names = Object.keys(subject.fields);
  const rows = states(subject).map(state => [state, decide(state)]);
  const sufficient = [];
  for (let mask = 0; mask < 2 ** names.length; mask++) {
    const picked = names.filter((_, index) => mask & (1 << index));
    if (sufficient.length && picked.length > sufficient[0].length) continue;
    const seen = new Map();
    if (rows.every(([state, decision]) => {
      const key = picked.map(name => state[name]).join("|");
      if (!seen.has(key)) seen.set(key, decision);
      return seen.get(key) === decision;
    })) {
      if (sufficient.length && picked.length < sufficient[0].length) sufficient.length = 0;
      sufficient.push(picked);
    }
  }
  return sufficient;
}

const nextLabels = {
  answer: "Needs an answer", raise_budget: "Needs budget", fix_runtime: "Needs runtime setup",
  submit_plan: "Plan ready to submit", revise_plan: "Plan needs changes",
  check_cleanup: "Cleanup incomplete",
};

export function proposedLabel(subject, state) {
  const { step } = subject.next(state);
  if (step === "decide_after_failure") return `${subject.currentLabel(state)}, needs a decision`;
  return nextLabels[step] ?? subject.currentLabel(state);
}

export function ambiguousLabels(subject, label = state => subject.currentLabel(state)) {
  const groups = new Map();
  for (const state of states(subject)) {
    const { who, step } = subject.next(state);
    const key = label(state);
    groups.set(key, (groups.get(key) ?? new Set()).add(who === "person" ? step : "no step"));
  }
  return [...groups].filter(([, steps]) => steps.size > 1).map(([name, steps]) => ({ label: name, steps: [...steps].sort() }));
}

const detailNode = { implementation: "implementation_task", review: "review_detail", research_session: "research_session",
  experiment: "research_experiment" };
const actionNode = { implementation: "implementation_task", review: "review_detail", budget: "budget",
  executor: "executor_setup", device: "review_worker_setup", research_session: "research_session" };

export function personSteps() {
  return Object.entries(subjects).filter(([, subject]) => !subject.proposed && !subject.shownOnlyOnRuntime).flatMap(([id, subject]) => {
    const steps = new Map();
    for (const state of states(subject)) {
      const { who, step, at } = subject.next(state);
      if (who === "person") steps.set(`${step}@${at}`, { subject: id, step, at });
    }
    return [...steps.values()].map(row => ({ ...row, seen: detailNode[id], resolved: actionNode[row.at],
      listed: row.step === "answer" }));
  });
}

export function withAttention(graph) {
  const targets = [...new Set(personSteps().map(row => row.resolved))];
  return { ...graph, edges: [...graph.edges, ...targets.map(to =>
    ({ from: ["work_inbox"], to, action: "필요한 조치", kind: "hop", when: "any", source: "proposal", condition: "사람을 기다리는 항목" }))] };
}

export const structures = { current: workspace, sections, attention: withAttention(sections) };

export function stepCosts(graph, { inbox = false } = {}) {
  const steps = personSteps();
  const seen = [...new Set(steps.map(row => row.seen))];
  const resolved = [...new Set(steps.map(row => row.resolved))];
  const rows = analyze({ ...graph, starts: [...new Set([...graph.starts, ...seen])],
    targets: [...new Set([...seen, ...resolved, "work_inbox"])] }).filter(row => row.visit === "first");
  const costs = new Map(rows.map(row => [`${row.viewport}|${row.start}|${row.target}`, row.path?.length ?? Infinity]));
  return steps.map(row => {
    let total = 0;
    for (const viewport of ["desktop", "mobile"]) {
      const cost = (from, to) => from === to ? 0 : costs.get(`${viewport}|${from}|${to}`);
      for (const start of graph.starts) {
        const known = cost(start, row.seen) + cost(row.seen, row.resolved);
        const listed = cost(start, "work_inbox") + cost("work_inbox", row.resolved);
        total += inbox || row.listed ? Math.min(known, listed) : known;
      }
    }
    return total;
  });
}

export function placeRelations() {
  const pairs = new Set();
  const connect = (a, b) => {
    const [from, to] = [concepts[a]?.place, concepts[b]?.place].sort();
    if (from && to && from !== to) pairs.add(`${from}|${to}`);
  };
  for (const [id, { parent, uses = [] }] of Object.entries(concepts)) for (const other of [parent, ...uses]) connect(id, other);
  for (const { subject, at } of personSteps()) connect(subject, at);
  return [...pairs].sort().map(pair => pair.split("|"));
}

const places = [...new Set(Object.values(concepts).map(({ place }) => place).filter(Boolean))];

export function partitions([first, ...rest]) {
  if (!first) return [[]];
  return partitions(rest).flatMap(groups => [[[first], ...groups],
    ...groups.map((group, index) => groups.with(index, [first, ...group]))]);
}

const sum = values => values.reduce((total, value) => total + value, 0);

export function scoreGrouping(groups, relations = placeRelations()) {
  const section = Object.fromEntries(groups.flatMap((group, index) => group.map(place => [place, index])));
  const split = relations.filter(([a, b]) => section[a] !== section[b]).length;
  const pairs = sum(groups.map(group => group.length * (group.length - 1) / 2));
  return { choices: places.map(place => groups.length + (groups[section[place]].length > 1 ? groups[section[place]].length : 0)),
    split, mixed: pairs - (relations.length - split) };
}

export const groupings = {
  recommended: [["issues", "templates"], ["tasks", "analysis", "budget"], ["research"], ["runtime"]],
  fiveSections: [["issues"], ["tasks", "analysis"], ["research"], ["runtime"], ["budget", "templates"]],
  separate: places.map(place => [place]),
};

const name = groups => groups.map(group => [...group].sort().join("+")).sort().join(" / ");

function random(seed) {
  return () => {
    seed = seed + 0x6D2B79F5 | 0;
    let value = Math.imul(seed ^ seed >>> 15, 1 | seed);
    value = value + Math.imul(value ^ value >>> 7, 61 | value) ^ value;
    return ((value ^ value >>> 14) >>> 0) / 4294967296;
  };
}

export function groupingSensitivity({ samples = 2000, seed = 1, relations = placeRelations() } = {}) {
  const draw = random(seed);
  const scored = partitions(places).map(groups => ({ name: name(groups), ...scoreGrouping(groups, relations) }));
  const position = Object.fromEntries(Object.entries(groupings).map(([id, groups]) =>
    [id, scored.findIndex(row => row.name === name(groups))]));
  const wins = new Map();
  const ranks = Object.fromEntries(Object.keys(groupings).map(id => [id, []]));
  let ahead = 0;
  for (let sample = 0; sample < samples; sample++) {
    const raw = places.map(() => -Math.log(1 - draw()));
    const total = sum(raw);
    const [split, mixed] = [2 * draw(), 2 * draw()];
    const costs = scored.map(row => sum(row.choices.map((value, index) => value * raw[index] / total)) + split * row.split + mixed * row.mixed);
    const winner = scored[costs.indexOf(Math.min(...costs))].name;
    wins.set(winner, (wins.get(winner) ?? 0) + 1);
    for (const [id, index] of Object.entries(position)) ranks[id].push(costs.filter(cost => cost < costs[index]).length + 1);
    if (costs[position.recommended] < costs[position.fiveSections]) ahead++;
  }
  return { count: scored.length, wins: [...wins].sort((a, b) => b[1] - a[1]).map(([key, value]) => [key, value / samples]),
    medianRank: Object.fromEntries(Object.entries(ranks).map(([id, values]) => [id, values.sort((a, b) => a - b)[samples >> 1]])),
    recommendedAheadOfFive: ahead / samples };
}

export function relationSensitivity(samples = 200) {
  const relations = placeRelations();
  const has = (a, b) => relations.some(([x, y]) => x === a && y === b);
  const pairs = [...places].sort().flatMap((a, index, all) => all.slice(index + 1).map(b => [a, b]));
  return pairs.map(([a, b]) => {
    const changed = has(a, b) ? relations.filter(([x, y]) => x !== a || y !== b) : [...relations, [a, b]];
    const { recommendedAheadOfFive, wins } = groupingSensitivity({ samples, relations: changed });
    return { change: `${has(a, b) ? "-" : "+"} ${a}|${b}`, recommendedAheadOfFive, winner: wins[0][0] };
  });
}

function report() {
  console.log("## States and actions");
  for (const subject of Object.values(subjects)) {
    const rows = states(subject);
    const person = rows.filter(state => subject.next(state).who === "person").length;
    console.log(`${subject.title}${subject.proposed ? " (proposed)" : ""}: ${rows.length} states, ${person} wait for a person`);
    for (const [id, action] of Object.entries(subject.actions)) {
      const reasons = Map.groupBy(rows, state => action.refusal(state));
      console.log(`  ${id}: ${reasons.get(null)?.length ?? 0} allowed; ${[...reasons].filter(([reason]) => reason)
        .map(([reason, blocked]) => `${reason} ${blocked.length}`).join(", ")}`);
    }
    for (const gap of subject.proposed ? [] : gaps(subject)) console.log("  gap", JSON.stringify(gap));
    console.log("  fields for the next step:", requiredFields(subject, state => subject.next(state).step).map(set => set.join("+")).join(" or "));
    console.log("  fields for actions:", requiredFields(subject, state => allowed(subject, state).join()).map(set => set.join("+")).join(" or "));
    if (subject.currentLabel) {
      console.log("  ambiguous labels now:", JSON.stringify(ambiguousLabels(subject)));
      console.log("  ambiguous labels proposed:", JSON.stringify(ambiguousLabels(subject, state => proposedLabel(subject, state))));
    }
  }
  console.log("\n## Steps for a person (18 starts per step: 9 screens x 2 widths)");
  const [current, proposed, attention] = [stepCosts(structures.current), stepCosts(structures.sections),
    stepCosts(structures.attention, { inbox: true })];
  personSteps().forEach((row, index) => console.log(`${row.subject} ${row.step} at ${row.at}: listed ${row.listed}, ${current[index]} / ${proposed[index]} / ${attention[index]}`));
  console.log("total current / sections / sections + attention", sum(current), sum(proposed), sum(attention));
  console.log("\n## Groupings");
  console.log("relations", placeRelations().map(pair => pair.join("-")).join(", "));
  for (const [id, groups] of Object.entries(groupings)) {
    const { choices, split, mixed } = scoreGrouping(groups);
    console.log(id, { sections: groups.length, meanChoices: +(sum(choices) / choices.length).toFixed(2), split, mixed });
  }
  const { count, wins, medianRank, recommendedAheadOfFive } = groupingSensitivity();
  console.log(`${count} groupings, median rank`, medianRank, "recommended ahead of five sections", recommendedAheadOfFive);
  for (const [key, share] of wins.slice(0, 8)) {
    const row = scoreGrouping(partitions(places).find(groups => name(groups) === key));
    console.log(`${(share * 100).toFixed(1)}%`, key, { split: row.split, mixed: row.mixed, meanChoices: +(sum(row.choices) / 7).toFixed(2) });
  }
  console.log("\nOne relation removed or added");
  for (const row of relationSensitivity()) console.log(row.change, row.recommendedAheadOfFive, row.winner);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) report();
