# Research fleet on a NixOS worker

Import `inputs.lapspan.nixosModules.research-fleet` to run all three
Research cohorts on one Linux worker. Each uses its own systemd service,
Unix user, state directory, and Central Device identity.

| Cohort | Central profiles | Systemd service and Unix user |
| --- | --- | --- |
| Proposer | `research-propose`, `research-trial` | `lapspan-research-proposer` |
| Evaluator | `research-seal`, `research-score` | `lapspan-research-evaluator` |
| Reviewer | `research-review`, `research-decide` | `lapspan-research-reviewer` |

For the homelab, copy [the role example](research-fleet.example.nix) to
`platform/homelab/nixos/roles/lapspan-research-fleet.nix`. Add the role to
the existing worker's inventory and set its `lapspanResearchFleet.centralUrl`
and `lapspanResearchFleet.workers.proposer`, `.evaluator`, and `.reviewer`.
Configure each worker with a `defaultModel` and a `models` array. Set
`enrollmentOnly` to `true` on each worker for a first subscription setup.

Each model entry takes the following fields. Use the values from the Pi model
catalog for the model and token limits.

| Field | Pi subscription setting |
| --- | --- |
| `auth` | `pi-codex` |
| `endpoint` | `https://chatgpt.com/backend-api/codex/responses` |
| `provider` | `openai-codex` |
| `id` | The selected Pi model ID |
| `version` | The immutable rate version registered for this model |
| `contextWindow`, `maxTokens` | The model's context and output limits |
| `allowedProjects` | An array of the project IDs covered by the Device grant |

Set `defaultModel` to one of that worker's configured model IDs. In Central,
register the exact provider, model ID, and version tuple for each model.
Set the rates for input, cached input, cache writes, and output according to
the approved billing policy before starting Research jobs.

Create a separate Central Device grant for each cohort and include only its
profiles and the approved projects. The default IDs are
`<host>-research-proposer`, `<host>-research-evaluator`, and
`<host>-research-reviewer`. A worker's optional `deviceId` can preserve an
existing identity for the same cohort. Put the three distinct enrollment
tokens in the worker's encrypted `lapspan-research.yaml` under
`proposer_enrollment_token`, `evaluator_enrollment_token`, and
`reviewer_enrollment_token`. The role uses the original review Device's
configuration independently.

Validate the homelab configuration and switch the worker after Central is
running the compatible Lapspan revision.

```sh
nix develop --command just check
nix develop --command just deploy lapspan-worker
```

For Pi subscriptions, sign in inside a private worker terminal as each service
user. The enrollment-only services prepare the private state directories. With
the default state directory names, run these commands separately.

```sh
sudo -u lapspan-research-proposer lapspan-device-subscription login /var/lib/lapspan-research-proposer/research-subscription
sudo -u lapspan-research-evaluator lapspan-device-subscription login /var/lib/lapspan-research-evaluator/research-subscription
sudo -u lapspan-research-reviewer lapspan-device-subscription login /var/lib/lapspan-research-reviewer/research-subscription
```

Set the three `enrollmentOnly` values to `false` and redeploy the worker.
Verify all three Devices are polling, with the expected project and profile
grants, before submitting a Research session.

For an API-key model, use `auth = "api-key"`, set its HTTPS Responses endpoint,
and omit `allowedProjects` from its model entry. Store its dedicated provider
key under `<role>_model_<index>_token` in the encrypted YAML, where the index
starts at zero. The role loads a provider key only for API-key entries.

Configure `researchProjects` on the proposer for frozen repositories and
approved documents. Give `lapspan-research-proposer` access to read the frozen
archives. [Configure frozen repositories and documents](README.md#frozen-repositories-and-documents).
