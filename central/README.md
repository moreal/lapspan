# Central queue and Device API

Run `nix build .#central` to build `pika-pi-central`. On NixOS, import the
[Central module](../nix/README.md). For a local launch, set
`PIKA_DATABASE_URL_FILE` and `PIKA_ADMIN_TOKEN_FILE` to readable credential
files, then run `pika-pi-central`. The default address is `127.0.0.1:8765`.

## Browser workspace

Set `PIKA_OPERATOR_TOKEN_FILE` to a file containing a separate 32-byte
hexadecimal token and open `/workspace` through the Central HTTPS origin.
The Nix package includes the web build. When running a Cargo build locally,
build the frontend with `yarn --cwd web build` and set `PIKA_CENTRAL_WEB_ROOT`
to the absolute path of `web/dist`.

The operator token permits project and issue operations, discussion, and
issue-linked reviews. Device administration and direct job operations require
their existing credentials. The browser keeps the operator token in memory
until sign-out or reload. When the operator credential is absent, Central
continues to serve its API and the workspace page is disabled.

The browser accepts a Git revision and a UTF-8 patch for review. Use an
operator credential with Chrome and a temporary Central database to run
`node central/verify-workspace.mjs <origin> <operator-token-file>`.
Set `PIKA_CHROME_EXECUTABLE` if Chrome is installed at another path.

Generate separate admin, enrollment, and Device tokens from 32 random bytes
encoded as hexadecimal, for example with `openssl rand -hex 32`. Send tokens
as `Authorization: Bearer <token>` over HTTPS. The Device generates its own
credential and persists it before requesting enrollment so that an interrupted
enrollment can be retried with the same credential.

| Method and path | Bearer | Request and response |
| --- | --- | --- |
| `PUT /v1/admin/devices/{device}` | Admin | JSON `enrollment_token`, `projects`, `profiles`, `capacity`. Returns 201 for a new grant or 204 for an identical replay. |
| `DELETE /v1/admin/devices/{device}` | Admin | Revokes the grant and returns its active attempts to the queue if retries remain. Returns 204. |
| `POST /v1/devices/{device}/enroll` | Enrollment | JSON `credential`. Returns 204. Re-enrollment after revocation requires a fresh grant and credential. |
| `POST /v1/jobs` | Admin | JSON `id`, `project`, `profile`, `input`, `max_attempts`. Returns the job ID with 201 for a new job or 200 for an identical replay. |
| `GET /v1/jobs/{job}` | Admin | Returns the job, state, and attempt history. |
| `GET /v1/jobs/{job}/events?after=0` | Admin | Returns up to 1,000 events after the supplied cursor. |
| `POST /v1/jobs/{job}/cancel` | Admin | Returns 204 for cancellation or an already cancelled job. |
| `POST /v1/reviews` | Admin | JSON `id`, `project`, `revision`, `patch`, `prompt` and optional `issueId` and `sourceSnapshotSha256`. The snapshot must be registered for the same project and revision. Returns 201 for a new review or 200 for an identical replay. |
| `GET /v1/reviews/{id}` | Admin | Returns review phase, trace ID, findings and stage attempts. |
| `POST /v1/reviews/{id}/cancel` | Admin | Returns 202 after recording cancellation. Central cancels active child jobs and advances the review to `cancelled`. |
| `GET /v1/projects?after={id}` | Admin | Lists projects in ID order. The cursor is optional. |
| `PUT /v1/projects/{project}` | Admin | Registers a project with JSON `name`. Repeating the same registration returns the existing project. |
| `PUT /v1/projects/{project}/review-snapshots/{sha256}` | Admin | Registers an immutable source manifest from up to 32 MiB of raw JSON. The lowercase SHA-256 is computed over the exact request bytes. Returns 201 for a new snapshot or 200 for an identical replay. |
| `GET /v1/projects/{project}/issues?after={id}` | Admin | Lists issues in the project in ID order. |
| `PUT /v1/projects/{project}/issues/{issue}` | Admin | Creates an issue with JSON `title`, `description` and `criteria`. |
| `GET /v1/projects/{project}/issues/{issue}` | Admin | Returns the issue, current `version` and associated reviews. |
| `PATCH /v1/projects/{project}/issues/{issue}` | Admin | Updates all three issue fields when the supplied `version` still matches. Returns 409 on a concurrent edit. |
| `GET /v1/projects/{project}/issues/{issue}/comments?after={cursor}` | Admin | Returns discussion entries in cursor order. |
| `POST /v1/projects/{project}/issues/{issue}/comments` | Admin | JSON `id` and `body`. Replaying the same entry returns it without duplicating it. |
| `POST /v1/devices/{device}/claim` | Device | JSON `worker`, `profiles`, `capacity`. Returns 200 with `job`, `key`, and `lease_for_ms`, or 204 when there is no available assignment. |
| `POST /v1/devices/{device}/renew` | Device | JSON `key` object from the claim response as the top-level body. Returns 204 or 409 when the lease is no longer valid. |
| `POST /v1/devices/{device}/review-snapshots/{sha256}` | Device | The claim's top-level `key`. Returns the exact uploaded manifest when the live lease has the digest in its job input and the Device has access to the job's project and profile. |
| `POST /v1/devices/{device}/complete` | Device | JSON `key` and `result` with `state` (`succeeded`, `failed`, or `blocked`) and `output`. A budget hold uses `reason: "model_budget_exceeded"` and the reservation quote as `requiredNanoUsd`. Returns 204 for acceptance or an identical replay. |
| `POST /v1/devices/{device}/cleanup` | Device | The claim's top-level `key` after confirming the sandbox has stopped. Returns 204 for a matching cancelled or expired attempt and its replays, 409 while the lease is active, and 410 if the record cannot apply. |

To run the integration test, set `PIKA_CENTRAL_TEST_DATABASE` to the URL of
a fresh PostgreSQL database and run `cargo test --locked --manifest-path
central/Cargo.toml --test http -- --ignored` from the repository root.

## Review swarm

The review workflow first schedules the Pi `orchestrator`, which requests the
named `review` swarm and supplies a scope for each reviewer slot. Central
validates the entire request before scheduling `correctness` and `tests`. The
orchestrator synthesizes the successful reports, and Central verifies the
submitted findings against those reports. A review with one failed worker
can complete in phase `partial` with evidence from the successful worker.
The database retains the review ID, stage IDs, outputs and cancellation state
across Central restarts.

Central can load the review swarm definition from an operator-managed TOML
file. Set `PIKA_REVIEW_SWARM_CONFIG_FILE` for a local launch or set
`services.pika-pi.central.reviewSwarmConfigFile` on NixOS.

```toml
[workflows.review]
coordinator = "orchestrator"
workers = [{ slot = "correctness", agent = "correctness" }, { slot = "tests", agent = "tests" }]
concurrency = 1
aggregation = "review-findings"
projects = ["pika-pi"]
```

List both supported reviewers in their scheduling order. Concurrency is
either one or two reviewer jobs per run. An omitted `projects` field allows
reviews in any project. An empty list rejects new reviews in every project.
Central uses the definition it accepted at submission
for the lifetime of each review, including after a restart. With defaults,
both reviewers can run in parallel.

Update the Device's packaged `orchestrator` profile before upgrading Central.
Reviews already accepted by an older Central keep their original planner
protocol on restart. Finish or cancel reviews using the named planner before
rolling Central back to a version that predates it.

## Review tasks

The Central workspace and CLI use `/v1/tasks` to submit, list, read, watch,
and cancel reviews. Existing review IDs also work on the task detail and
event endpoints.

```sh
pika-pi task --central submit my-project review.md review-001 \
  --revision="$revision" --patch=changes.patch --issue="$issue_id" \
  --criterion='The review cites the affected behavior'
pika-pi task --central list --project=my-project --state=running
pika-pi task --central watch task-review-001 0
pika-pi task --central status task-review-001
```

The CLI uses `PIKA_CENTRAL_URL` and `PIKA_ADMIN_TOKEN_FILE` and attaches an
immutable source snapshot when it can read the submitted revision from Git.
The browser submits the patch and links the task to the current issue.
Use a registered project and a request ID unique within the Central instance.
An identical request ID and payload return the original task. List pagination
uses `after` and `nextCursor` values, and the CLI follows each page.
The event feed records workflow phase changes with persistent cursors. Task
detail includes individual worker attempts, findings, source references, and
the trace ID. During planning, use the planner attempt to see lease activity.

An optional `sourceSnapshotSha256` binds a review request to a previously
uploaded snapshot for its project and Git revision. Central attaches the
snapshot to both reviewer jobs and verifies the digest in their results.

A source manifest contains `version` (1), `revision` (the full Git commit
ID), and `files`. Each entry has a repository-relative UTF-8 `path` and a Git
`mode`. Modes `100644`, `100755`, and `120000` carry `contentBase64` with
the Git blob bytes. Mode `160000` carries the referenced commit `objectId`.
The `correctness` and `tests` jobs receive the snapshot digest and echo it in
their review results. Requests that omit the digest support patch-only review.

Cancelling a review revokes its active leases and prevents new assignments.
Central waits for the affected Devices to confirm sandbox cleanup. When
confirmation is missing, the review finalizes after the affected lease
deadline and at least two seconds after revocation. The status reports that
cleanup is unconfirmed. A matching late confirmation updates the record
without changing the cancelled outcome.

## Implementation tasks

An issue can own implementation tasks as well as patch reviews. Use the issue's
Implementation panel or submit Markdown with the CLI.

```sh
pika-pi task --central submit app instructions.md request-123 --issue=issue-7
pika-pi task --central list --project=app --kind=implementation
pika-pi task --central watch implementation-request-123 0
```

The request ID is stable for retries within the implementation task kind. Central
stores the issue requirements at submission. It returns an error when a project
has no configured implementation executor. Existing patch reviews still use
`--revision` and `--patch`.

Set `PIKA_IMPLEMENTATION_EXECUTORS_FILE` on Central to a private JSON file that
maps project IDs to `{ "executorId": "machine-id", "token": "64 hexadecimal characters" }`.
Use a different token for each project. The executor makes outbound requests to
Central and talks to the project's local service over numeric loopback. Keep the
executor token in the connector process; the local service needs its own project,
checkout, Codex and verification settings.

Central binds an executor to its first local service database identity. Preserve
that database across restarts. A new owner needs a new executor ID and only receives
new tasks. A task already dispatched to the prior owner stays with that owner.
Central records cancellation requests until the local service reports what happened.

See the [NixOS settings](../nix/README.md#project-executor) and
[local implementation service settings](../service/README.md#implement-an-issue).

## Review traces

Set `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`
in the Central process environment to export traces when reviews reach a
terminal phase. Use `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to supply the full
traces URL. `OTEL_EXPORTER_OTLP_HEADERS` and
`OTEL_EXPORTER_OTLP_TRACES_HEADERS` configure collector credentials.

The API's `traceId` identifies the exported workflow. The trace contains
queue waits, budget waits, Device attempts (including failed, expired, or cancelled
attempts), and Pi agent and tool spans from accepted results. Reviewer
attempts share the `pika.swarm` parent span in new reviews. The queue and lease times
come from PostgreSQL. The Pi timestamps come from the Device clock.

`pika-pi review submit` sends a W3C `traceparent` from its submission span.
Central records valid context from administrators on the first submission
and forwards it through the queued review stages. Retrying the same review
keeps its original context. Configure the CLI and Central to export to the
same collector to see both sides of the submission.

Central sends timing, state, role, and identifiers. Patches, prompts,
findings, and tool inputs and results stay out of the trace payload.
Delivery uses a bounded in-memory buffer. A collector outage leaves
workflow processing and persisted results available.

## Device review checkpoints

Central keeps completed, settled model responses for review workflows for up
to 24 hours. A metered Device with a live lease can store a response backed by
that lease's settled model request. A later lease for the same job can replay
that response when the request matches. Each response is limited to 512 KiB,
with up to 64 responses and 8 MiB per job. Oversized or interrupted provider
streams go through a fresh provider call on the next attempt.

Reassignment starts a new sandbox and replays matching responses in call
order. The new attempt's `pika.model.recovery` span links to the producing
attempts without exporting request or response content.

## Model usage and project budgets

Central stores immutable rates keyed by provider, model, and version. Amounts
are integers in nano-USD (one dollar equals one billion nano-USD). The four
token fields are independent categories. `input` counts only uncached input.

| Method and path | Bearer | Request |
| --- | --- | --- |
| `PUT /v1/admin/model-rates` | Admin | `provider`, `model`, `version` and `nanoUsdPerToken` with `input`, `output`, `cacheRead`, `cacheWrite`. |
| `PUT /v1/projects/{project}/budget` | Admin | `limitNanoUsd` as an integer or explicit `null` for an uncapped project. |
| `PUT /v1/projects/{project}/model-requests/{id}/reservation` | Admin | `run`, `provider`, `model`, `version` and `estimate` with the four token fields. A request that exceeds the budget returns 402 with `requiredNanoUsd` as a decimal string. |
| `PUT /v1/projects/{project}/model-requests/{id}/settlement` | Admin | `usage` with the four token fields, or explicit `null` when usage was unreported. |
| `GET /v1/projects/{project}/budget?run={run}` | Admin or operator | Project-wide spent, reserved and available amounts. Omitting `run` also aggregates usage across the project. Monetary and token totals are decimal strings. |

An unreported request keeps its reservation until exact usage can be
settled. Actual cost can exceed the estimate. The remaining balance then
reflects the difference and subsequent reservations are rejected once
the project's limit is exhausted.

In the browser workspace, open a project to see its budget and aggregate
usage. Enter a run ID to scope usage to that run. Selecting a review on
an issue also shows the usage recorded under the review ID.

An enrolled Device uses
`PUT /v1/devices/{device}/projects/{project}/model-requests/{id}/reservation`
and the corresponding `/settlement` path. Both requests carry the queue lease
`key`. Central derives the job or parent review ID from the assigned job.
If a client sends `run`, it must match that ID.
New reservations require an active lease. The same Device credential and
attempt key can settle its reservation after the lease ends. An administrator
can reconcile reservations through the project settlement endpoint.

To manage Central issues with the CLI, set `PIKA_CENTRAL_URL` and
`PIKA_ADMIN_TOKEN_FILE`. Issue JSON contains `title`, `description` and
`criteria`. For `issue edit`, include the current `version` as well.

```sh
pika-pi project register my-project 'My project'
pika-pi issue create my-project save-errors issue.json
pika-pi issue comment my-project save-errors note-1 'Keep the form editable.'
pika-pi review submit my-project "$revision" changes.patch 'Check save errors.' review-001 save-errors
pika-pi issue status my-project save-errors
```

New issue-linked reviews require the issue to exist in the specified project.
Reviews created before workspace storage was introduced remain available by ID.
