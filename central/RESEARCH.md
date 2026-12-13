# Research sessions and experiments

Open **Research** in a project. The operator can create a session, save evaluation cases, and edit the current plan while waiting for a worker. The first saved arm is the baseline. All arms run against the same cases and repetition count. Changing a plan creates a revision. Previously registered experiments keep the exact plan they reviewed.

## First experiment

1. Set up the [three Device grants](../nix/README.md#research-devices) and model rates. Enroll a proposer and trial runner, an evaluator for sealing and scoring, and an independent reviewer for review and decision. Give each a different Device identity. The [NixOS research fleet](../nix/RESEARCH-FLEET.md) can run all three under separate system users on one host. The proposer must be able to serve the model that might become the active Loop.
2. Create an evaluation set. Import an implementation task ID or supply the input and a frozen text snapshot. Check the snapshot before saving. Enter an expected result for the evaluator. Keep credentials and private production data out of the inputs, instructions and snapshots.
3. Choose an implementation, reviewer or Loop session. Ask a question and include the relevant evidence. For the first comparison provide explicit model IDs, revision labels and skill versions, or use the plan editor. Later suggestions may use configurations from the most recent completed study of the same subject.
4. Change one condition, keep other settings fixed and define the acceptance criteria. For source comparisons use distinct repository archives pinned to the Git commit and archive SHA-256, or attach two frozen source texts. A skill label identifies instructions embedded in the arm. It does not install or fetch a skill.
5. Submit for independent review. With automatic registration enabled, Central also polls for new implementation completions and sends follow-up proposals to Loop. This option is off initially. Proposals and pre-registration reviews consume project budget. Registered trials, scoring and decisions also have an experiment cap. Reaching a cap can hold an experiment.
6. Inspect the per-case changes, recorded output, sandbox readback and paired execution events. Compare the baseline with each candidate and check for missing evidence before acting on an aggregate.

The workspace updates when focused and every five seconds while visible. A session waiting in the proposing or review stage needs a matching enrolled research worker. Check profile grants, the selected model ID, pricing and Device availability. The first registration requires both a seal and independent review for the current policy and plan. If the review has already finished, save a new revision to request a new review.

## What runs

The Device launches each trial in a fresh Linux sandbox with resource limits and a brokered model. The source import uses the operator-visible request, issue context and starting revision where available. A trajectory preview cannot reconstruct the working tree.

**Managed repository.** [Register an immutable archive and checks on the trial Device](../nix/README.md#frozen-repositories-and-documents). In each arm select the repository source, then supply the full commit and the archive SHA-256. Central routes the job only to a Device advertising that project and pin. The repository replaces any case-level text snapshot. The worker verifies and materializes the archive in a temporary checkout. Implementation trials may edit that copy. The original checkout, admin credentials and private grading data are never mounted there. Submodules must be resolved before producing a supported archive.

The operator chooses the build and test argument vectors on the Device. Pin the checking executable and assertions outside candidate-writable source when the candidate could edit its own tests. Each command records an exit code and up to 4096 bytes of sanitized output. A nonzero check fails the trial even if a model would have approved it. Missing or mismatched evidence holds the experiment. The checkout is discarded after the trial.

**Allowlisted document.** The default is blocked networking. To compare documentation access, configure an exact public HTTPS URL and a SHA-256 digest on the Device. Supply that digest on the allowlisted arm. The Device fetches and verifies the document before staging it read-only. The trial has no direct socket access. A change in the document bytes requires a new pin. Use the same document on both models when estimating a model-by-document interaction.

**Scoring.** Candidates receive the selected input and source, never the private expectation. Only the seal and score jobs receive expected outputs. Scoring omits model and arm identities. The reviewer receives the paired score matrix. Inspect both command outcomes and the independent model evaluation in the experiment view.

Plans support up to 64 cases, 8 arms, 10 repetitions and 512 trials total. The seal envelope is bounded to 950 KB. Provider context limits may be smaller. All research inputs and outputs are project data in PostgreSQL. Configure retention and protect database backups accordingly.

## Loop activation

A Loop candidate can change the active model or instructions only after a complete independent decision with at least one per-case gain and no per-case loss. The frozen source and sandbox controls must remain unchanged. The first comparison uses its reviewed baseline. Subsequent activations must match the incumbent. Rollback restores the prior version or the built-in proposer. Adoption for other subjects is recorded as a finding and does not write a commit.

## API and checks

The authenticated workspace uses GET and POST on `/v1/projects/{project}/research` and GET on `/v1/projects/{project}/research/sources/{task}`. Commands and response fields are in [the browser contract](../web/src/research/types.ts). Central never sends the expected answer field back in the workspace response.

With a fresh disposable PostgreSQL database in `LAPSPAN_CENTRAL_TEST_DATABASE`, run from the repository root

```sh
cargo test --locked --manifest-path central/Cargo.toml --test research -- --ignored
```

This exercises two Central instances, queue claims, billing, stale receipts, independent scores, activation and rollback with simulated Device responses. The Pi and Device suites check the worker boundary separately.
