import type { BudgetSummary, CentralClient, Issue, WorkspaceTask } from "../central-api";

export type InsightsClient = Pick<CentralClient, "issues" | "workspaceTasks" | "budget" | "implementation">;

export type Snapshot = {
  issues: Issue[];
  tasks: WorkspaceTask[];
  budget?: BudgetSummary;
  warnings: string[];
};

export type Feature = {
  root: Issue;
  issues: Issue[];
  tasks: WorkspaceTask[];
  done: number;
};

const issuePageSize = 100;
const taskPageSize = 50;

function newestFirst(a: WorkspaceTask, b: WorkspaceTask) {
  return b.createdAtMs - a.createdAtMs;
}

async function loadPages<T extends { id: string }>(
  name: string,
  signal: AbortSignal | undefined,
  read: (after?: string) => Promise<{ rows: T[]; next?: string }>,
) {
  const rows = new Map<string, T>();
  const cursors = new Set<string>();
  let after: string | undefined;
  let warning: string | undefined;

  while (!signal?.aborted) {
    try {
      const page = await read(after);
      for (const row of page.rows) {
        if (!rows.has(row.id)) rows.set(row.id, row);
      }
      if (!page.next) break;
      if (cursors.has(page.next)) {
        warning = `Central repeated a cursor. The ${name} list may be incomplete.`;
        break;
      }
      cursors.add(page.next);
      after = page.next;
    } catch {
      warning = after ? `Could not load the remaining ${name}.` : `Could not load ${name}.`;
      break;
    }
  }

  return { rows: [...rows.values()], warning };
}

export async function loadSnapshot(
  client: InsightsClient, project: string, previous?: Snapshot, signal?: AbortSignal,
): Promise<Snapshot> {
  const [issues, tasks, budget] = await Promise.all([
    loadPages("active issues", signal, async (after) => {
      const rows = await client.issues(project, { filters: {}, after });
      return { rows, next: rows.length === issuePageSize ? rows.at(-1)?.id : undefined };
    }),
    loadPages("issue-linked runs", signal, async (after) => {
      const page = await client.workspaceTasks({ project, after, limit: taskPageSize }, false);
      return { rows: page.tasks, next: page.nextCursor ?? undefined };
    }),
    client.budget(project).catch(() => undefined),
  ]);

  const warnings: string[] = [];
  if (issues.warning) warnings.push(issues.warning);
  if (tasks.warning) warnings.push(tasks.warning);
  if (!budget) warnings.push("Could not load project model usage.");

  if (previous && (issues.warning || tasks.warning || !budget)) {
    warnings.push("Showing last known data for unavailable results.");
  }
  const active = issues.warning && previous?.issues.length ? previous.issues : issues.rows;
  const linked = tasks.warning && previous?.tasks.length ? previous.tasks : tasks.rows.sort(newestFirst);
  const issueIds = new Set(active.map(({ id }) => id));
  if (active.some((issue) => issue.parent_issue_id && !issueIds.has(issue.parent_issue_id))) {
    warnings.push("Active issues whose parents are outside this view are shown as separate features.");
  }
  const unmatched = linked.filter((task) => !issueIds.has(task.issueId)).length;
  if (unmatched === 1) warnings.push("1 run is outside the active issue map.");
  if (unmatched > 1) warnings.push(`${unmatched} runs are outside the active issue map.`);

  return { issues: active, tasks: linked, budget: budget ?? previous?.budget, warnings };
}

export function features(issues: Issue[], tasks: WorkspaceTask[]): Feature[] {
  const issuesById = new Map(issues.map((issue) => [issue.id, issue]));
  const childrenByParent = new Map<string, Issue[]>();
  const roots: Issue[] = [];
  for (const issue of issuesById.values()) {
    const parent = issue.parent_issue_id;
    if (!parent || !issuesById.has(parent)) {
      roots.push(issue);
    } else {
      const children = childrenByParent.get(parent);
      if (children) children.push(issue);
      else childrenByParent.set(parent, [issue]);
    }
  }

  const groups: Feature[] = [];
  const featureByIssue = new Map<string, Feature>();
  function collect(root: Issue) {
    const feature: Feature = { root, issues: [], tasks: [], done: 0 };
    const pending = [root];
    while (pending.length > 0) {
      const issue = pending.pop()!;
      if (featureByIssue.has(issue.id)) continue;
      featureByIssue.set(issue.id, feature);
      feature.issues.push(issue);
      if (issue.status === "done") feature.done++;
      const children = childrenByParent.get(issue.id);
      if (children) {
        for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]);
      }
    }
    groups.push(feature);
  }

  for (const root of roots) collect(root);
  for (const issue of issuesById.values()) {
    if (featureByIssue.has(issue.id)) continue;
    const ancestors = new Set<string>();
    let root = issue;
    while (!ancestors.has(root.id)) {
      ancestors.add(root.id);
      root = issuesById.get(root.parent_issue_id!)!;
    }
    collect(root);
  }

  const seenTasks = new Set<string>();
  for (const task of tasks) {
    if (seenTasks.has(task.id)) continue;
    seenTasks.add(task.id);
    featureByIssue.get(task.issueId)?.tasks.push(task);
  }
  for (const feature of groups) feature.tasks.sort(newestFirst);
  return groups;
}
