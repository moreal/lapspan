# Working principles for Lapspan

Apply these defaults to work in this repository within the current request, role and permissions. Include the relevant principles and acceptance checks in delegated briefs. Reviewers verify evidence independently and stay read-only.

## Own the outcome

- Start with the person using the system, their task, and the observable outcome. Inspect the current branch, uncommitted work and actual callers. Preserve concurrent work. Distinguish a prototype, a committed change, a deployment and a verified production result.
- Make reversible decisions and run the experiments yourself. Give the user a recommendation with evidence and the tradeoff. Ask about unresolved goals, consequential choices or required authorization. Never assign the user a benchmark, layout exercise or routine verification.
- When parallel work is available and useful, the lead sets the decision criteria and assigns disjoint scopes. Workers return changes, revision, checks and gaps. The lead reviews the diff and reproduces the deciding check. If working alone, use the same checks.
- Start with the smallest change that proves the outcome. Trace failures to the cause. Keep policy in pure domain code and effects at boundaries. Pin existing behavior before refactoring. Avoid new layers without a concrete caller.
- Turn recurring corrections into tests, tooling or a change to these defaults. Keep one source of truth. Scale verification to the risk of the change.

## Design the workflow before styling it

For changes to navigation, grouping, information hierarchy or the steps of a task, run this process by default, even when the user only asks for a feature. For a visual-only change, verify the affected states directly.

1. Identify the entry points, target information, available actions and recovery path. Trace the actual product, including permissions, missing data, first visits, returning users and deep links. Define the regression that would rule out a candidate before comparing alternatives.
2. Model the current flow and alternatives outside production code. Use the workspace graph and commands below. Compare all feasible placements when bounded. Otherwise record the search limits. Keep fixtures, task order, available information and viewport constant. Do not assume a recent item, prior selection or privileged account.
3. Separate screen or tab hops from opening a picker, revealing details, scrolling and backtracking. Prioritize correctness and reachability. Check competing costs such as visible controls, competing text, lost context and recovery. A hidden action or a wrong answer invalidates a shorter route. Treat density as a proxy. Never invent user effort ratings.
4. Run the strongest candidates yourself in isolated previews or Storybook. Exercise narrow and wide screens, keyboard and touch, long and empty data, loading, errors and repeated navigation as applicable. Remove experiment controls from the measured viewport. Verify that the destination contains the expected evidence. Use synthetic data and keep production credentials out of fixtures.
5. Recommend a default, explain the losing tradeoff, and retain a regression check. Implement within the requested scope. When asked for discussion or a prototype, keep the product unchanged. Confirm accepted changes in the real workspace as well as the catalog.

Use shared semantic tokens and components for visuals. Keep the issue list visible by default and allow a focused reading mode. Preserve selection, filters, scroll and focus on return. Keep review verdicts tied to the right patch and distinguish approval from actual application.

## Reproducible checks

- From the root run `node web/ia/report.mjs` for the modeled routes. Compare a proposed graph with `node web/ia/report.mjs path/to/candidate.json`. The model is a source-backed snapshot. Recheck affected links, conditions and source references before relying on it. Update the model alongside accepted navigation changes. Keep proposed links out of the current baseline.
- Run `cd web && node --test *.test.mjs` for the web suite, including route regressions. For frontend changes run `yarn build` in web. For catalog and interaction changes also run `yarn build-storybook` and `yarn test-storybook`. Use the isolated workspace checks in central/README.md for integrated flows.
- Report the outcome, evidence, limitations and any decision the user needs to know. A passing model or a fixture alone cannot establish deployed behavior. Keep design drafts and unrelated work out of source commits.
