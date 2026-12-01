# pika-pi service

The Rust command stores a run in SQLite and advances one persisted phase per invocation. A Pi orchestrator requests two reviews. Embedded Hatchet dispatches them to two workers on one logical Device. Each worker reads a hash-checked copy of the patch inside a macOS sandbox. A new Pi orchestrator turn receives both reports and commits the final review.

Run from the repository root on macOS. Use a standalone Node.js 22.19+ binary, Pi SDK 1.7.0, Rust, and the system sqlite3. Invoke the verifier with that binary. The sandbox grants read access to the declared runtime and SDK directories, so a Homebrew Node linked to other packages can fail at startup. Run from an environment that permits applying a macOS sandbox policy.

```sh
nix develop
yarn --cwd pi-runtime install --immutable
yarn --cwd hatchet install --immutable
cargo build --locked --manifest-path service/Cargo.toml
node service/verify.mjs /absolute/path/to/pi-coding-agent
```

The verifier builds the input from an actual Rust source file and checks the two distinct worker IDs, genuine Pi tool events, persisted results across Rust process invocations, and final evidence. The verifier represents the source as an addition against an empty file. The provider is deterministic and uses no external model endpoint.

The Rust command accepts `submit DATABASE RUN_ID REVISION PATCH_SHA256 PROMPT`, `status DATABASE RUN_ID`, and `advance DATABASE RUN_ID`. The service operator supplies the absolute launcher argument arrays as JSON in `PIKA_ORCHESTRATOR`, `PIKA_WORKER`, and `PIKA_HATCHET`. See the verifier for a concrete configuration. These are trusted launch settings. Use one advancing process per run.

The embedded engine and Device membership exist for this invocation. The Rust phase checkpoint survives normal process exits. A crash before the dispatch checkpoint can redo review work. Production scheduling, arbitrary checkpoint replay, standalone sandbox parity across operating systems, and live model usage accounting remain outside this integration proof.

## Browser task interface with Nix environments

The local Rust service serves the SolidJS build and accepts Git patch reviews through its JSON API. It stores each submitted patch and run in the supplied state directory. Startup picks up phases saved before the previous service process exited. The interface uses a deterministic review fixture that reports concrete changed lines and checks for tests in the supplied patch.

From the repository root, enter the pinned development shell with `nix develop`. It provides Node.js 24, Yarn 4, Rust, Git, and SQLite. The Pi runtime, Hatchet, and web each use a Yarn lockfile and the `pnpm` node linker.

Build the three role outputs independently from the repository root. The flake ships a launcher manifest for each role. Nix builds the Pi runtime from its Yarn lockfile using a hash-pinned offline cache. After changing Pi runtime dependencies, update the cache hash in `flake.nix` along with `pi-runtime/yarn.lock`. The service grants the sandbox read access to the selected output's transitive Nix store paths. It does not grant access to the whole Nix store.

```sh
orchestrator=$(nix build --no-link --print-out-paths .#orchestrator)
correctness=$(nix build --no-link --print-out-paths .#correctness)
tests=$(nix build --no-link --print-out-paths .#tests)
yarn --cwd hatchet install --immutable
yarn --cwd web install --immutable
yarn --cwd web build
cargo build --locked --manifest-path service/Cargo.toml

state=$(mktemp -d)
node service/nix-profiles.mjs "$orchestrator" "$correctness" "$tests" > "$state/profiles.json"
PIKA_PROJECT_ROOT="$PWD" PIKA_BOOTSTRAP_SOURCE=domain/src/lib.rs \
  service/target/debug/pika-pi-service serve \
  127.0.0.1:8765 "$state" "$PWD/web/dist" "$state/profiles.json"
```

Open http://127.0.0.1:8765 or run `node service/verify-web.mjs` to submit the repository's Rust domain patch and check the result. Use the same state directory when restarting. Keep the three Nix outputs rooted for servers that must survive Nix garbage collection. The server is loopback-only, uses local state and an embedded Hatchet engine, and requires macOS sandbox policy support.

The patch review swarm saves each finished reviewer independently. After a
restart, the service reuses saved reviewer results and sends only unfinished
slots to Hatchet under their original job IDs. New runs are scoped to the
configured project. Task event replay includes
`review_progress` events with completed and failed reviewer counts. If one
reviewer fails, the lead still receives the successful report and the failed
profile. Run `node service/verify-review-recovery.mjs` after building the service
to verify recovery after a real service process kill. Set
`PIKA_TEST_HATCHET_BRIDGE` to the absolute path of `hatchet/review-bridge.cjs`
to run the same check through the embedded engine.

Use **Refine issue** on a saved issue to generate a requirements draft from the issue and optional context. The deterministic Pi fixture runs inside the orchestrator sandbox. Drafts and edits remain separate from the original issue. Adopting a draft creates a requirements version and a submitted run stores a snapshot of that version. The fixture uses the submitted context and has no repository access.


**Review patch** accepts natural-language review instructions at `/runs/new`. The service captures tracked changes against Git HEAD, the latest commit patch when the worktree is clean, or the configured bootstrap source when the repository has no commits. The agent receives a staged snapshot rather than access to the host repository. Patch reviews use the deterministic review workflow.

A saved session has its own page. New sessions keep bounded tool input and output alongside the visible conversation, session span, and tool spans. Delegated reviewers share the run trace and link back to the corresponding delegation span. These spans are stored locally. Earlier recordings retain their original level of detail.

### Implement an issue

Set `PIKA_CODEX_EXECUTABLE` to the absolute path of an authenticated Codex
CLI before serving the web UI. Configure `PIKA_PROJECT_ROOT` as the clean
Git worktree that you authorize pika-pi to update. It must have a baseline
commit. Keep the service state directory outside that worktree.

Set `PIKA_IMPLEMENTATION_MODEL` to the supported exact Codex model ID,
`gpt-6.2-sol`. **Run issue** submits implementation work against the baseline. Codex edits
a private checkout and reports its verification. Two independent Codex
reviews inspect the same candidate patch in separate read-only checkouts.
After both reviews approve the patch and all configured required checks pass,
the service creates a local commit on the saved branch and records its SHA.
A moved baseline, dirty target, rejected review, or failed required check stops
application. If signing fails, the reviewed patch
remains staged and the run reports the error. Inspect the diff, review
decisions, verification attempts, and sessions in **Implementation run**.

Set `PIKA_IMPLEMENTATION_CHECKS` on the service to a JSON array of required
checks. For example, a repository with a required manifest can use:

```sh
export PIKA_IMPLEMENTATION_CHECKS='[{"id":"manifest","argv":["/usr/bin/grep","-q","edition","Cargo.toml"],"timeoutMs":2000}]'
```

Each check runs in its own private copy of the exact candidate tree. The service
records the base revision, candidate tree, patch digest, duration, and outcome.
A restart retains completed checks and retries an interrupted check in a fresh
copy. The service binds submitted tasks to the required check configuration.

Use absolute executables. On macOS a checker runs as a single sandboxed process.
On Linux set `PIKA_BWRAP` to the absolute Bubblewrap executable and set each
check's `runtimePaths` to the Nix store closure for its executable and tools.
Checks have a private home and temporary directory. Direct network access is
disabled. Check output stays out of task results.

### Submit and follow tasks from the CLI

The local service represents the checkout named by `PIKA_PROJECT_ROOT`.
Set `PIKA_PROJECT_ID` on the service to name that project. The default ID is
`local`. Set `PIKA_SERVICE_URL` on the CLI if the service listens at an
address other than `http://127.0.0.1:8765`.

```sh
pika-pi task submit local instructions.md change-settings \
  --constraint='Keep the existing settings format' \
  --criterion='A failed write reaches the caller'
pika-pi task list --project=local --state=waiting
pika-pi task status task-change-settings
pika-pi task watch task-change-settings 0
pika-pi task answer task-change-settings "$question_id" answer.md
pika-pi task cancel task-change-settings
```

Use `--issue=<id>` to attach a task to an existing issue and include its
accepted requirements. The service stores the Markdown outcome, constraints,
and criteria at acceptance. Repeating the same request ID and content
returns the same task. The CLI prints the ID returned by the service.

The CLI and browser use the local `/v1/tasks` endpoints for status,
answers, and cancellation. `task watch` prints persisted events as JSON
lines. To reconnect, pass the cursor from the last event you received.
When work needs input, the task stores its question and reason. An answer
resumes the same task from its saved baseline. Once it finishes, its status
contains the verified commit and review results.

Only one local service can own a state directory at a time. Use the task API
for operations on its database. When the service exits during implementation,
the supervisor ends the previous implementation and review process groups
before another service can reopen the queue. Recovery keeps the task ID. It
verifies the saved candidate against its base revision, digest, and result
tree, then reuses each completed independent review. If the service stopped
before saving a candidate, it starts that implementation attempt again in a
fresh private checkout. The legacy macOS patch-review launcher manages its own
detached sandbox processes.

Run `node service/verify-answers.mjs` after building the service and web
app to verify submission, cursor replay, cancellation, and recovery after
forcing the service process to exit during a review. The verifier uses a
temporary checkout and a deterministic runner.

### Central reviews on an issue

Set `PIKA_CENTRAL_URL` to the Central HTTPS origin, `PIKA_CENTRAL_PROJECT` to the
registered project ID and `PIKA_ADMIN_TOKEN_FILE` to a file readable by the
service. The issue page then offers **Start Central review**. The local service
captures the configured project's Git patch and submits it with the issue ID.
The issue shows its review history, stage attempts and findings. The browser
uses the local service and the Central credential stays on the server.
On first review submission, the service registers the project and issue in
Central if needed. Later submissions keep the issue fields edited in Central.
