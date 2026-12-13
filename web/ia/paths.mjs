const visits = ["first", "retained", "recent"];
const viewports = ["desktop", "mobile"];
const conditions = new Set(["any", "unselected", "recent", "retained", ...viewports]);

function adjacency({ nodes, groups = {}, edges, starts, targets }) {
  const outgoing = new Map(Object.keys(nodes).map(id => [id, []]));
  for (const ids of [starts, targets]) {
    if (!ids.length || ids.some(id => !outgoing.has(id)) || new Set(ids).size !== ids.length) {
      throw new Error("Invalid or duplicate start or target");
    }
  }
  for (const edge of edges) {
    const sources = edge.from?.flatMap(id => Object.hasOwn(groups, id) ? groups[id] : [id]);
    if (!outgoing.has(edge.to) || !sources?.length ||
        sources.some(id => !outgoing.has(id)) || !conditions.has(edge.when) ||
        !["hop", "expand", "open", "input", "auto"].includes(edge.kind) || !edge.source || !edge.action) {
      throw new Error(`Invalid edge: ${JSON.stringify(edge)}`);
    }
    for (const id of sources) outgoing.get(id).push(edge);
  }
  for (const [id, links] of outgoing) {
    if (links.some(link => link.kind === "auto") &&
        (links.length !== 1 || edges.some(edge => edge.to === id))) {
      throw new Error(`Automatic entry must be the only step from an external start: ${id}`);
    }
  }
  return outgoing;
}

function shortestPaths(outgoing, start, visit, viewport) {
  const enabled = new Set(["any", viewport, visit]);
  if (visit !== "retained") enabled.add("unselected");
  const paths = new Map([[start, []]]);
  for (const [node, path] of paths) {
    for (const edge of outgoing.get(node)) {
      if (enabled.has(edge.when) && !paths.has(edge.to)) paths.set(edge.to, [...path, edge]);
    }
  }
  return paths;
}

export function analyze(graph) {
  const outgoing = adjacency(graph);
  const rows = [];
  for (const viewport of viewports) {
    for (const visit of visits) {
      for (const start of graph.starts) {
        const paths = shortestPaths(outgoing, start, visit, viewport);
        for (const target of graph.targets) {
          if (target !== start) rows.push({ viewport, visit, start, target, path: paths.get(target) ?? null });
        }
      }
    }
  }
  return rows;
}

export function analyzeScenarios(graph) {
  return [graph, ...(graph.scenarios ?? [])].flatMap(({ starts, targets }) =>
    analyze({ ...graph, starts, targets }));
}

function indexPaths(rows) {
  return new Map(rows.map(({ viewport, visit, start, target, path }) =>
    [JSON.stringify([viewport, visit, start, target]), path]));
}

function steps(path) {
  return path?.map(({ to, action, kind, condition }) => [to, action, kind, condition]);
}

export function compare(baseline, candidate) {
  const before = indexPaths(baseline);
  const after = indexPaths(candidate);
  const changes = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const previous = before.get(key) ?? null;
    const next = after.get(key) ?? null;
    if (JSON.stringify(steps(previous)) === JSON.stringify(steps(next))) continue;
    const [viewport, visit, start, target] = JSON.parse(key);
    changes.push({ viewport, visit, start, target, previous, next, lost: previous !== null && next === null });
  }
  return changes;
}
