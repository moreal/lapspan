# Information architecture

What exists, which states it passes through, and who acts next are defined in
code. The workspace shows what that model says.

- `domain/src/next_step.rs` decides who acts next. Central serves the decision
  and the screens display it.
- `web/ia/domain.mjs` describes concepts, states and action rules for analysis.
- `web/ia/derive.mjs` checks that model and scores ways to group the screens.
- `web/ia/workspace.json` lists the current routes.

## Structure

```text
All projects
  Agent tasks [items that wait on a person]  Needs attention · Queued · All tasks · Groups
  Notifications [unread]
  My issues
  Runtime                                    connection state of each project

Projects
  <selected project>
    Issues        List · Board · Archive · Activity · Templates
      issue       Overview · Activity · Implementation · Reviews
    Agent tasks   All tasks · By feature · Costs · Budget
    Research      sessions, conversation, plan
    Runtime       project executor, devices, workers
```

Wide screens show the project sections in the sidebar. Narrow screens show
them as tabs above the page. Paths keep their earlier names, such as
`/-/insights/runs` for Agent tasks and `/-/devices` for Runtime.

## Words

| Word | Meaning |
| --- | --- |
| Issue | What someone wants to achieve |
| Task | One request handed to an agent, either an implementation or a review |
| Attempt | One execution of a task |
| Event | A model call, tool use or decision within an attempt |

Do not use "run" or "work" as a noun for a task or an attempt. Say which kind
of session you mean, such as research session or cloud session.

## Next steps

A status names the step a person has to take before it names an internal
phase. **Needs attention** lists every item with such a step.

| Step | Status | Where it is resolved |
| --- | --- | --- |
| Answer a question | Needs an answer | In the list or on the task |
| Set the budget or a model rate | Needs budget | Budget |
| Connect an executor or worker | Needs runtime setup | Runtime |
| Decide after a failure | Failed, needs a decision / Partial results, needs a decision | The task |
| Submit a research plan | Plan ready to submit | The research session |
| Check a cloud session that is not removed | Cleanup incomplete | The implementation task |
| Change a research plan | Plan needs changes | The research session or experiment |

Questions come first, then work that is stopped, then finished work that needs
a decision. Newer items come first within each group. A failed task leaves the
list after a rerun or follow-up starts, or when its issue is closed or
archived. A review that belongs to an implementation does not ask for its own
decision.

## Why four project sections

There are 877 ways to group the seven places that belong to a project. The
score counts the choices a person reads, related places that end up apart, and
unrelated places that end up together. With 2,000 random weightings, the four
sections had a median rank of 4. Merging Research and Runtime scored better in
most weightings. They stay separate because a person looks for executor and
worker problems from tasks, not from research. That last point is a judgment,
not a result of the model.

The model does not measure how often each state occurs or how hard a step
feels.

## Checks

```sh
node web/ia/derive.mjs
node web/ia/report.mjs
cd web && node --test ia-domain.test.mjs ia.test.mjs
```

When a rule changes, change `domain/src/next_step.rs` first, then
`domain.mjs`. Tests compare the modeled phases with Central and the modeled
status names with the workspace.
