# NixOS deployment

## Design catalog

Build the production Storybook catalog with `nix build .#design-catalog`. The
result is a static directory that can be served by any internal HTTP server;
for example, run `nix run nixpkgs#miniserve -- result` for a local preview.
The package uses the same `web/src` tokens, components, patterns, and screens
as the product and contains deterministic fixtures rather than live API data.

The flake exports `nixosModules.central` and `nixosModules.device`. Import the
modules independently on the hosts that run each service. Both services
start at boot, restart on failure, and keep their state across restarts.

The Central and Device modules use the flake's `central` and `device`
packages by default.

## Upgrade an existing Pika Pi deployment

Update the flake input and `services.lapspan` options together with systemd unit
references, secret restart hooks, and `LAPSPAN_*` environment variables in the
host configuration. On each host, set the options for the services already
installed to reuse their current state directories.

```nix
services.lapspan.central.stateDirectory = "pika-pi-central";
services.lapspan.device.stateDirectory = "pika-pi-device";
services.lapspan.project-service.stateDirectory = "pika-pi-project";
```

Reusing these directories preserves enrolled Device identity, subscription
credentials, project task state, and the absolute paths already stored for task
artifacts. Reuse the same PostgreSQL database URL, project and executor IDs, and
any separately configured model gateway subscription directory. Stop the old
units before starting the new ones so each state directory has a single owner.

## Central

Import `inputs.lapspan.nixosModules.central` and set the service options in
the host role.

```nix
services.lapspan.central = {
  enable = true;
  databaseUrlFile = config.sops.secrets.lapspan-database-url.path;
  adminTokenFile = config.sops.secrets.lapspan-admin-token.path;
  operatorTokenFile = config.sops.secrets.lapspan-operator-token.path;
};
```

The service passes `LAPSPAN_LISTEN_ADDRESS` and `LAPSPAN_PORT`. The process reads
the database URL and administrator token from the systemd credentials directory.
Provision PostgreSQL separately and grant the service role permission to create
tables in its schema. Use `sslmode=verify-full` for a remote database with a
trusted certificate. The default listener is `127.0.0.1:8765`. Configure HTTPS
and client access through the deployment's reverse proxy. The Central binary
serves the [queue and Device API](../central/README.md).
Set `services.lapspan.central.reviewSwarmConfigFile` to load an optional
[review swarm catalog](../central/README.md#review-swarm) at startup.
For a declarative catalog, set `reviewSwarmConfigFile = "${./review-swarms.example.toml}";`
using your own copy of the
[example](./review-swarms.example.toml). Restart Central to load changes.
Set `resumeSession = true` on a workflow to continue its Pi lead conversation
across Device assignments. This workflow requires the `review.session` Device
capability for lead jobs. The packaged `orchestrator` advertises it when the
metered model broker is enabled.
Set `durableWaits = true` alongside `resumeSession = true` to let the lead
wait for reviewers or a deadline and resume on any compatible Device. These
lead jobs also require `review.wait`, which the current packaged `orchestrator`
advertises with the metered model broker enabled. For a custom profile whose
runtime supports durable waits, set `reviewWait = true` and `reviewSession = true`
on that profile.
The lead can wait for a worker slot, a deadline, or whichever arrives first.
The task detail exposes the active condition in `waitingOn`. After 16 wake
rounds, the lead continues to synthesis when the remaining reviewers finish.
Set `recordWorkerTranscripts = true` on a workflow to retain eligible reviewer
conversations from successful and failed attempts for inspection in the attempt
history. The packaged metered reviewer profiles advertise the required
`review.transcript` capability. A custom compatible reviewer can enable it by
setting `reviewTranscript = true` on its model-broker profile.
The packaged Pi review profiles support snapshot-only reviews. Set
`reviewSnapshotOnly = true` on a compatible custom profile to advertise
`review.snapshot-only`.
Set `groundedSynthesis = true` on a workflow to group findings by reviewed
evidence and report disagreements and verification limits. The packaged
orchestrator advertises `review.grounded-synthesis`. A compatible custom
orchestrator can enable it with `reviewGroundedSynthesis = true`.

Omit `operatorTokenFile` for an API-only instance. Set it to enable the
[browser workspace](../central/README.md#browser-workspace) at `/workspace`.
To export [workflow traces](../central/README.md#workflow-traces), configure
`systemd.services.lapspan-central.environment.OTEL_EXPORTER_OTLP_ENDPOINT`
and set `OTEL_EXPORTER_OTLP_PROTOCOL` to `http/json` in that environment.
For collector authentication, load the OTLP header setting from a runtime
environment file through `serviceConfig.EnvironmentFile`.
To link from the workspace to your trace viewer, set
`services.lapspan.central.traceViewerUrl = "https://jaeger.example.org/trace/{traceId}";`
using the viewer URL reachable from your browser. The workspace substitutes one
trace ID placeholder in the path, query, or fragment. The URL may use HTTPS or
loopback HTTP and must omit credentials.

## Device

Import `inputs.lapspan.nixosModules.device` in the Device host role. Set
the Central HTTPS origin, enrollment secret and the profiles this host runs.

```nix
services.lapspan.device = {
  enable = true;
  centralUrl = "https://lapspan.example.org";
  enrollmentTokenFile = config.sops.secrets.lapspan-enrollment-token.path;
  piReviewProfiles = [ "orchestrator" "correctness" "tests" ];
  modelConfigFile = "/etc/lapspan/review-model.json";
  modelTokenFile = config.sops.secrets.lapspan-model-token.path;
};
```

Register the Device ID with the same profiles and enrollment token using the
[Central API](../central/README.md). `piReviewProfiles` selects the packaged
Pi SDK review roles. These require a [metered model provider](../device/README.md#metered-provider).
Set `services.lapspan.device.enrollmentOnly = true` to enroll the host before
its model and worker profiles are ready. This runs the Device service once
and saves its credential without polling Central for jobs. When the host is
ready, disable enrollment-only mode and redeploy with the same state directory.

For a test Device, set `allowFixtureReviews = true` to permit deterministic
review responses when the model broker is disabled. A named swarm's worker slots use the profile named by
their `agent` field. To run several slots at once, give the project's Devices
enough total capacity for the workflow's concurrency. For a custom runner,
set `profiles.<id>.argv`,
`profiles.<id>.runtimePackages` and optionally `profiles.<id>.timeoutMs`.
By default the Device ID is the host name and capacity is one. The daemon
requests independent attempts up to that capacity and saves its credential
under systemd's state directory. The Linux package runs each profile in
bubblewrap using unprivileged user namespaces and a read-only Nix runtime
closure. [Runner and artifact contract](../device/README.md)

Set any of the three resource limits on a packaged or custom profile.

```nix
services.lapspan.device.profiles.orchestrator.resources = {
  cpuPercent = 100;
  memoryBytes = 536870912;
  maxProcesses = 64;
};
```

Limits apply to each attempt independently on Linux cgroup v2. CPU is
measured against one logical CPU, memory is measured in bytes with swap
disabled, and the task count includes threads. The service delegates only
the controllers needed by its profiles and runs the daemon in a separate
subgroup. The limits apply to the sandbox process tree. The daemon and its
model broker stay outside the attempt cgroup.

To export metrics from a metered Device, configure the Collector's HTTP
metrics endpoint on the Device service.

```nix
systemd.services.lapspan-device.environment = {
  OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = "https://collector.example.org/v1/metrics";
  OTEL_EXPORTER_OTLP_METRICS_PROTOCOL = "http/json";
};
```

If the Collector requires authentication, set
`OTEL_EXPORTER_OTLP_METRICS_HEADERS` through the service's
`serviceConfig.EnvironmentFile` at a runtime path.

### Research Devices

Use Linux Devices with cgroup v2 for research. Create separate project-scoped
grants and enrollment credentials for three Device roles. One runs `propose`
and `trial`, one runs `seal` and `score`, and one runs `review` and `decide`.
Give each Device only the profiles it serves. The following example configures
the worker that proposes research and runs trials.
[Run the three roles on a single NixOS worker](RESEARCH-FLEET.md).

```nix
services.lapspan.device = {
  enable = true;
  centralUrl = "https://lapspan.example.org";
  deviceId = "lab-trial";
  enrollmentTokenFile = config.sops.secrets.lapspan-lab-trial-enrollment.path;
  piResearchProfiles = [ "propose" "trial" ];
  researchModels = {
    defaultModel = "research-baseline";
    models = [
      {
        configFile = "/etc/lapspan/research-baseline.json";
        tokenFile = config.sops.secrets.lapspan-research-baseline-token.path;
      }
      {
        configFile = "/etc/lapspan/research-candidate.json";
        tokenFile = config.sops.secrets.lapspan-research-candidate-token.path;
      }
    ];
  };
};
```

The stage names are `propose`, `seal`, `review`, `trial`, `score`, and
`decide`. Each stage enables one Central profile named `research-<stage>`.
Use the [Device broker configuration](../device/README.md#metered-provider)
for each research model, with a Responses endpoint. Each configuration needs
a unique model ID. Match `defaultModel` to one of those IDs and enter the
intended model IDs in trial plans. Configure the prices for those models in
Central before scheduling metered work.

Keep provider keys in runtime secret files. Systemd loads them as credentials
for the Device, which supplies model calls through the metered pipe. For Pi
Codex subscriptions, set `subscription = true` in the research model entry
and omit `tokenFile`. Use `auth = "pi-codex"`, `provider = "openai-codex"`,
`endpoint = "https://chatgpt.com/backend-api/codex/responses"`, and explicit
`allowedProjects` in its broker JSON. Sign in as the Device service user with
`lapspan-device-subscription login /var/lib/lapspan-device/research-subscription`.
The directory uses the configured Device state directory and needs mode
`0700` and Device ownership. Keep the research sign-in separate from the
review broker's `subscription` directory.

The packaged stages default to 15 minutes, one logical CPU, 8 GiB memory,
and 128 processes and threads per attempt. Size the host for those
per-attempt limits and its configured capacity.

#### Frozen repositories and documents

Export a full committed Git tree with the bundled `lapspan-review-snapshot`
command. Retain the full commit ID and record the SHA-256 of the JSON file.
The Device requires the same digest in the plan and in its project registry.

```sh
lapspan-review-snapshot "$checkout" "$revision" > source.json
sha256sum source.json
```

Install the JSON at a runtime path outside protected home directories, where
the `lapspan-device` account can read it. Keep private archives out of the Nix
store and restrict read access to the service account and the archive owner.
The Git snapshot format captures tracked files at a commit. Supply offline
build dependencies through the frozen tree or the Nix closure as required.

Configure the archives and approved HTTPS documents for the project on the
trial Device. The example uses fixture commit and digest values.

```nix
services.lapspan.device.researchProjects.my-project = {
  repositories."0123456789abcdef0123456789abcdef01234567" = {
    archiveFile = "/srv/lapspan-research/my-project/source.json";
    sha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    build = [ "${pkgs.nodejs_24}/bin/node" "scripts/build.mjs" ];
    test = [ "${pkgs.nodejs_24}/bin/node" "scripts/test.mjs" ];
  };
  documents = [{
    url = "https://docs.example.org/reference.txt";
    sha256 = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
  }];
};
```

The configured command vectors run in a fresh private materialization of the
commit. Use fixed build and test executables from the read-only trial Nix
closure. The Device adds Bash and standard file utilities to repository trial
profiles. Extend `services.lapspan.device.profiles.research-trial.runtimePackages`
for a project's approved build tools and dependencies. The sandbox has no
host network or checkout mounts. Trial builds write to their private
workspaces.

For an allowlisted arm, Central sends the document digest. The Device
matches it to the exact configured HTTPS URL, fetches bounded UTF-8 text
through the existing web policy, and checks the body digest before staging
it. Use a URL with a path and without credentials, queries or fragments.
Each document must be served directly, without redirects. If the bytes
change, create a new pin and plan revision.
Each trial Device can advertise up to 24 model IDs, repository pins and
document pins combined.

To verify a trial's recorded runtime digest, hash the actual deployed
profile's closure list. The closure includes any configured repository tools.

```sh
profiles=$(systemctl show --property=Environment --value lapspan-device.service \
  | tr ' ' '\n' | sed -n 's/^LAPSPAN_DEVICE_PROFILES_FILE=//p')
runtime_paths=$(jq -r '.["research-trial"].runtimePathsFile' "$profiles")
LC_ALL=C sort -u "$runtime_paths" | sha256sum
```

The Nix checks verify the generated profiles and credential references and
exercise a pinned repository trial as the NixOS service user against a
fixture model provider.

```sh
nix build .#checks.x86_64-linux.device-research-profiles
nix build .#checks.x86_64-linux.device-research-vm
```

### gVisor and containerd evaluation

In a disposable Linux VM, put containerd 2.3.3 and gVisor 20261123.2 on
the command search path. Use a static BusyBox binary and run the verifier
as root. It starts a private containerd instance and an isolated BusyBox
task, explicitly cancels the task, and checks for leftover runtime state.

```sh
sudo env PATH="/opt/gvisor:/opt/containerd/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  bash sandbox/verify-gvisor.sh /usr/bin/busybox
```

The verifier uses the Systrap platform with networking disabled and runs
without KVM. [gVisor release](https://github.com/gvisor/gvisor/releases/tag/release-20261123.2) ·
[containerd release](https://github.com/containerd/containerd/releases/tag/v2.3.3)

For a repeatable measurement, enter the project's Linux Nix development shell
and pass the four Nix store binaries to the benchmark. Use a guest with enough
memory for four simultaneous toolchains.

```sh
sudo env PATH="/opt/gvisor:/opt/containerd/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  bash sandbox/benchmark-gvisor.sh /usr/bin/busybox \
  "$(command -v node)" "$(command -v git)" "$(command -v sqlite3)" "$(command -v rustc)"
```

The benchmark alternates one fresh sandbox and four concurrent fresh sandboxes
for five rounds. Startup time runs from `ctr run` to the workload's first
marker, with the guest, private containerd, and toolchain already present.
Every sandbox executes Node.js, stages and reads a Git file, queries SQLite,
and compiles a Rust object. Once the tools finish, the benchmark records
proportional resident memory for the live sandbox processes and private daemon.
It cancels the workloads and checks that tasks, containers, and runtime processes
are gone. The memory sample describes the waiting workloads after the probe and
excludes guest-wide memory and peak compilation memory.

On an aarch64 Lima VZ guest with 2 vCPUs, 3 GiB RAM, and Linux 6.17,
all 25 sandboxes completed the tool probe and the cleanup checks passed.

| Measurement | Median | Range |
| --- | ---: | ---: |
| Fresh single-sandbox startup | 5,045 ms | 5,037–5,056 ms |
| Fresh startup with four concurrent sandboxes, per sandbox | 5,099 ms | 5,060–5,380 ms |
| Four waiting sandboxes and private containerd, PSS | 135.3 MiB | 133.1–136.1 MiB |
| Cancel and verify cleanup for four sandboxes | 173 ms | 169–181 ms |

### Kata with containerd

Use a disposable Linux KVM host with containerd, Python 3.11 or newer,
and the Kata QEMU shim and its guest assets. Copy the installed QEMU
configuration to a benchmark-specific file. Set `shared_fs = "virtio-fs"`
in `[hypervisor.qemu]` and `internetworking_model = "none"` in `[runtime]`.
Keep `disable_new_netns = false`, VM templating off, and VM cache disabled.
Use one vCPU and the same guest memory as the direct Firecracker run.
[Kata containerd documentation](https://github.com/kata-containers/kata-containers/blob/main/docs/how-to/containerd-kata.md)

```sh
sudo env PATH="/opt/kata/bin:/opt/containerd/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  bash sandbox/benchmark-containerd.sh kata ./configuration-qemu.toml /usr/bin/busybox \
  "$(command -v node)" "$(command -v git)" "$(command -v sqlite3)" "$(command -v rustc)"
```

The script uses a private containerd socket and reports the Kata shim version
and configuration digest. Each sample requires a QEMU process, virtiofsd, and
a Kata shim for every sandbox, and checks that the workload has only a loopback
interface. It includes the waiting runtime processes and private containerd in
PSS and verifies their removal on cancellation.

### Direct Firecracker

Use a Linux host with read/write access to `/dev/kvm`, Firecracker, e2fsprogs,
and Python 3.11 or newer. Provide a Firecracker guest kernel for the host
architecture with built-in virtio block, devtmpfs, tmpfs, and ext4.
Use the same static BusyBox and Nix store toolchain as the gVisor benchmark.
[Firecracker kernel and root filesystem guide](https://github.com/firecracker-microvm/firecracker/blob/main/docs/rootfs-and-kernel-setup.md)

```sh
python3 sandbox/benchmark-firecracker.py ./vmlinux /usr/bin/busybox \
  "$(command -v node)" "$(command -v git)" "$(command -v sqlite3)" "$(command -v rustc)"
```

The script builds a read-only ext4 image from the four toolchain closures
before timing starts. Set `TMPDIR` to a disk-backed location with room for
two copies of the closures and filesystem overhead if `/var/tmp` is too
small. Each microVM has one vCPU, 512 MiB of memory by default, and no
network device. Five rounds each start one microVM followed by four
concurrent microVMs. Startup runs from launching Firecracker to the first
guest serial marker. The guest runs the same tool probe as gVisor, then waits
while the script samples the Firecracker processes' PSS and times killing
and reaping them.

### Compare the three Linux backends

On one disposable KVM host with all three runtimes installed, pass the same
BusyBox and Nix toolchain paths to the comparison runner. Kata's configured
guest memory also sets the Firecracker memory. Include the runtime binaries
and the Linux Nix tools on `PATH`.

```sh
set -o pipefail
sudo env PATH="/opt/gvisor:/opt/kata/bin:/opt/firecracker:/opt/containerd/bin:/run/current-system/sw/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  python3 sandbox/benchmark-compare.py ./configuration-qemu.toml \
  ./vmlinux /usr/bin/busybox "$(command -v node)" "$(command -v git)" \
  "$(command -v sqlite3)" "$(command -v rustc)" | tee sandbox-comparison.jsonl
```

Each backend gets six rounds of one fresh sandbox followed by four concurrent
sandboxes. The six possible backend orders give each backend each position
twice. The JSON lines include per-round load and runtime configuration, raw
samples, and summary medians and ranges. A failed workload or cleanup ends the
comparison without a summary.

On 2026-12-02, the comparison ran on a disposable Debian 13 x86_64 VM with
6 vCPUs and 8 GiB RAM on Proxmox VE 9.2 with nested AMD KVM. The VM ran
Linux 6.12.101, gVisor 20261123.2, containerd 2.3.3, Kata 4.4.0 (Go runtime
and QEMU), and Firecracker 1.18.0 with the upstream 6.18.62 guest kernel.
Kata and Firecracker each used one vCPU and 512 MiB per sandbox. Each backend
completed all 30 Node.js, Git, SQLite, and Rust probes and passed cleanup.

| Backend | Single startup, ms | Four concurrent, per sandbox, ms | Four waiting sandboxes, PSS MiB | Cancel and clean up four, ms |
| --- | ---: | ---: | ---: | ---: |
| gVisor + containerd | 5,049 (5,041–5,106) | 5,061 (5,047–5,081) | 184.7 (183.0–191.8) | 221 (218–228) |
| Kata + containerd | 4,177 (4,168–4,220) | 7,508 (7,155–7,615) | 1,762.1 (1,760.3–1,765.1) | 259 (198–338) |
| Firecracker | 984 (915–990) | 1,032 (949–1,132) | 1,061.2 (1,054.8–1,068.8) | 114 (79–114) |

Values show the median and observed range. Startup ends at the first workload
marker. PSS includes the private containerd daemon for gVisor and Kata and
samples the waiting processes after the tool probe. These measurements
describe this nested-KVM host and the tested runtime configurations.
[Raw samples and runtime metadata](../sandbox/benchmark-results/2026-12-02-proxmox.jsonl)

## macOS Device VM

On macOS with Lima 2.3, create a VZ Device using the pinned Debian 13 guest.
The instance disables host filesystem mounts, host loopback, SSH agent
forwarding, and proxy environment propagation. The packaged Device runs under
systemd with a two-CPU quota, a 2 GiB memory limit, no swap, and 256 tasks across
the service. Each `orchestrator`, `correctness`, and `tests` attempt also has its
own one-CPU quota, 512 MiB memory limit, and 64-task limit.

Register the Device ID, allowed projects and profiles on Central. Put the
enrollment token in a local file, then create and install the VM from the same
lapspan release revision.

```sh
git archive --format=tar.gz --output=/tmp/lapspan-release.tar.gz HEAD
sh nix/lima/device-vm.sh create lapspan-device
sh nix/lima/device-vm.sh install lapspan-device /tmp/lapspan-release.tar.gz \
  https://central.example.org lapspan-device 2 ./enrollment-token ./model.json ./model-token
```

`install` runs the metered Pi profiles. The guest builds the pinned Linux
packages. The installer sends credentials over the guest's pinned SSH
connection and installs them as systemd credentials. Reinstall uses the same
guest, Central origin, and Device identity. `install-fixture` uses deterministic
review responses for integration tests and takes only the enrollment token file.

The launcher uses `~/.local/state/lapspan/lima` by default. Set `LAPSPAN_LIMA_HOME`
to use a different isolated Lima directory. Inspect the service and stop the VM
with `limactl` using that Lima directory.

```sh
export LIMA_HOME="${LAPSPAN_LIMA_HOME:-$HOME/.local/state/lapspan/lima}"
limactl shell lapspan-device systemctl status lapspan-device.service
limactl stop lapspan-device
```

In a disposable fixture VM, install `nix/lima/verify-cgroups.py` as
`/usr/local/libexec/lapspan-device-verify-cgroups` with root ownership and mode
`0755`. Allow the guest login to invoke that fixed path as root through
passwordless sudo with either the `watch` or `clean` argument. Register the Device
with capacity 2 and grant it access to a project matching its Device ID. Run
`node device/verify-lima.mjs CENTRAL_ORIGIN ADMIN_TOKEN_FILE INSTANCE DEVICE_ID`
on the host with the same `LIMA_HOME`. The verifier checks concurrent attempts,
cgroup limits and cleanup, and isolation from the host's filesystem and SSH agent.

See [Lima VZ](https://lima-vm.io/docs/config/vmtype/vz/) and
[Lima plain mode](https://lima-vm.io/docs/config/plain/) for the guest boundary.

## macOS foreground tools

Install Lima and create a dedicated VZ guest for macOS CLI profiles that
request CPU, memory, or process limits. Build the guest and CLI from the same
lapspan revision.

```sh
git archive --format=tar.gz --output=/tmp/lapspan-release.tar.gz HEAD
sh nix/lima/foreground-vm.sh create
sh nix/lima/foreground-vm.sh install foreground /tmp/lapspan-release.tar.gz
```

The CLI uses `~/.local/state/lapspan/foreground-lima` and the `foreground`
instance by default. Override them with `LAPSPAN_FOREGROUND_LIMA_HOME` and
`LAPSPAN_FOREGROUND_LIMA_INSTANCE`. The instance mounts no host directories.
The CLI transfers only declared tool inputs, including committed files for
read-only workspaces. Model credentials, sessions, and the live checkout stay
on the Mac. The guest applies the resource limits to each tool and its child
processes. Bash and WebFetch share the guest's HTTPS policy.

## Local project service

On macOS, use the LaunchAgent included in the `.#project-service` package.
It runs the local service in the logged-in user's `launchd` session.
[Install the macOS LaunchAgent](../service/README.md#run-at-login-on-macos)

### NixOS

Import `nixosModules.project-service` on the Linux machine that owns the
checkout. The service uses a loopback HTTP endpoint. The checkout and Codex
home must be separate runtime directories owned by the configured account.
For local-only tasks, keep the Codex authentication in the private home directory.
Use an installed Codex CLI 0.172.0 or later. The pinned nixpkgs Codex 0.146.0
does not enforce the required temporary-directory read restriction on macOS.
[Codex CLI release](https://github.com/openai/codex/releases/tag/rust-v0.172.0)

```nix
services.lapspan.project-service = {
  enable = true;
  user = "builder";
  project = "app";
  checkout = "/srv/projects/app";
  codexHome = "/srv/lapspan-codex";
  codexExecutable = "/opt/lapspan-codex/bin/codex";
  resources = {
    cpuPercent = 200;
    memoryBytes = 4 * 1024 * 1024 * 1024;
    maxTasks = 256;
    agentTimeoutMs = 1800000;
  };
};
```

These defaults cap the combined CPU, memory, threads, and processes of the
service and its workers. Startup checks the effective unit's cgroup v2 controls
before accepting tasks. Each Codex process has its own deadline. The state
database lives under `/var/lib/lapspan-project` and stays there across restarts.
Point the project executor at `http://127.0.0.1:8765`. For local Pi patch
reviews and issue refinement, set `profilesFile` to the generated launcher
profiles. [Local service settings](../service/README.md)

Set `services.lapspan.project-service.traceViewerUrl` to a viewer URL template
to show the same trace links in the local workspace.

## Project executor

For review Devices and project executors using a Pi subscription, run
`lapspan-device-subscription models` on the runtime host to list the model IDs,
context windows, and output limits packaged with Pi. Check access after
signing in with the account the runtime will use.

To use a Pi subscription for implementation, set the model gateway's
`subscriptionDirectory` in place of `upstreamTokenFile`. Use a private
directory outside the project's checkout and service database. Create it
with mode `0700` and ownership matching the checkout owner. As that account,
authorize the subscription with
`lapspan-device-subscription login /var/lib/lapspan-executor-subscription`.
After configuring the gateway, run `sudo systemctl start
lapspan-project-model-check.service`. **Runtime** shows the result
for that project alongside its executor connection status.

In the gateway JSON, set `provider` to `openai-codex`, `upstreamUrl` to
`https://chatgpt.com/backend-api/codex/responses`, and `authentication` to
`{"type":"pi-codex","project":"app"}`, using the assigned Central project ID.
The executor setup screen can generate this module. Central reservations
and usage accounting still apply. Only implementation work scoped to the
configured project can use this sign-in.

Run the local implementation service for the project on a loopback address.
Register the executor from the project's workspace or configure the executor ID
and token in Central's `services.lapspan.central.implementationExecutorsFile`.
Set
`services.lapspan.central.implementationConcurrency` to limit admitted tasks
across all project executors. It defaults to 8 and accepts values from 1 to
1024. Set `services.lapspan.central.executionConcurrency` to cap implementation
reservations and Device leases together. It defaults to 32 and accepts the same
range. See
[implementation task admission](../central/README.md#implementation-task-admission)
for how Central counts waiting tasks and disconnected executors. On the
machine with the checkout, enable the outbound connector.

```nix
services.lapspan.project-executor = {
  enable = true;
  centralUrl = "https://central.example.org";
  project = "app";
  executorId = "app-builder";
  localUrl = "http://127.0.0.1:8765";
  tokenFile = "/run/secrets/lapspan-app-executor";
};
```

Import `inputs.lapspan.nixosModules.project-executor`. The module reads the token
through a systemd credential. Central and the local service can run on separate
machines.

To generate a standalone NixOS module, open the project's **Devices and
workers** page and select **Connect project executor**. Enter the executor ID,
checkout path, and checkout owner. The download includes the local project
service and its connector with the project and Central origin filled in.
Select **Include model settings in the module** to configure the Responses
endpoint and its model in the download. Otherwise, supply
`lapspan-model.json` beside the module. **Register executor** saves the grant
in Central and displays the host token. Sign in as a Device Manager or supply
a Central administrator token to register the grant. Save the host token
before leaving the page. Use **Replace executor token** to recover a lost
token or rotate one already in use. Install the replacement in the existing
host's secret file and restart both the project service and the executor.
Preserve the project service's state directory so the same executor can
resume its work. The setup page shows where to store the executor token and
how to configure the model authentication method.

For deployments that manage grants in NixOS, expand **File-based executor
configuration** to generate a token and the matching Central configuration.

For the homelab inventory, copy [the project executor role](examples/homelab/lapspan-project-executor.nix)
to `platform/homelab/nixos/roles/lapspan-project-executor.nix`. Add the role to
the checkout host and set its `lapspanExecutor` fields. Set `centralUrl`,
`executorId`, `project`, `checkout`, and `user`. The `model` object must contain
`upstreamUrl`, `provider`, `model`, `version`, `contextWindow`, and
`maxOutputTokens`. For Pi subscription authentication, also include
`authentication = { type = "pi-codex"; project = "<project>"; };` in the
model object. The checkout must exist and be writable by `user`.
The role creates the private subscription directory for that user. Set
`lapspanExecutor.poll = false` to deploy the project service and run the model
check before the executor accepts work. Set it to `true` after the check passes.

Store `executor_token` in that host's SOPS file
`secrets/hosts/<host>/lapspan.yaml`. Include `model_token` when using provider
API authentication. Add the matching executor ID and token to
Central's executor map. Check the connection under **Project executor** on
the project's **Runtime** page.

### Submit from macOS to a Linux project worker

For background Pi work that needs Bash or cgroup limits, put the checkout,
project service, and project executor on a Linux guest. Set the project
service's `implementationBackend = "pi"` and enable
`projectPiResourceLimits` when the role policy requests numeric limits.
On the Mac, use `lapspan task --central submit` against the same Central
workspace. The checkout, worker scratch space, and final Git apply are on
the Linux guest. The CLI reads status and results through Central.

### Model gateway for Central-assigned tasks

Configure the gateway on the same host as the local project service. Use the
same executor ID, Central HTTPS origin, and executor credential as the
connector. Use a separate credential for the upstream model provider.

```nix
services.lapspan.project-service.modelGateway = {
  configFile = "/etc/lapspan/app-model-gateway.json";
  executorTokenFile = "/run/secrets/lapspan-app-executor";
  upstreamTokenFile = "/run/secrets/lapspan-app-responses-token";
};
```

Supply the [gateway JSON settings](../service/README.md#model-gateway-for-central-assigned-tasks)
at `configFile`. Keep both token files at absolute runtime paths outside the
Nix store. The module loads them into the project-service unit with systemd
`LoadCredential`. Restart the service after replacing a token file.

Register the configured provider, model, and rate version in Central before
submitting work. Set the project's budget there. Roll out Central, the
project executor, and the project service together for budget waits and
resumption. [Central model budgets](../central/README.md#model-usage-and-project-budgets)

The [project-service VM check](tests/project-service-vm.nix) exercises these
credentials through the systemd unit and verifies reservation and settlement
against a loopback model and Central API fixture.

The [project Pi VM check](tests/project-pi-vm.nix) runs the packaged Pi
runtime, project executor, Central, and PostgreSQL in one NixOS VM. It
submits an issue through Central, answers a saved question after a restart,
then checks live tool activity, the reviewed Git commit and its summary,
verification artifacts, model costs, and the OTLP trace. The streaming model
and OTLP receiver run inside the fixture.

```sh
nix build .#checks.aarch64-linux.project-pi-vm
```

The parallel variant saves an operator skill and tighter implementation
limits with the task. It restarts the services, inspects the Pi and Bash
processes in the restricted cgroup, and verifies that two named reviewers
inspect separate read-only copies of the same candidate at the same time.

```sh
nix build .#checks.aarch64-linux.project-pi-parallel-vm
```

The restart variant kills the service after one reviewer has approved the
candidate. It checks that only the unfinished reviewer is retried, that
the approval and candidate stay bound to their original session and patch,
and that OTLP links the replacement attempt to the interrupted one.

```sh
nix build .#checks.aarch64-linux.project-pi-parallel-restart-vm
```

## Foreground cgroup limits

Linux `lapspan` can apply CPU, memory, and task limits to individual tool
sandboxes. Run the CLI in a delegated cgroup v2 subtree. The CLI supervisor
belongs in a child cgroup so the delegated parent can enable controllers and
create sibling tool cgroups. The packaged join helper needs `openat2`.
[Linux cgroup v2 documentation](https://docs.kernel.org/admin-guide/cgroup-v2.html)

For a one-shot foreground run, the following transient service keeps every
CLI and tool process under the current user. Make the Nix-built CLI available
on your path and configure the desired limits in the user TOML first.

```sh
sudo systemd-run --wait --pipe --collect \
  --uid="$(id -u)" --gid="$(id -g)" --working-directory="$PWD" \
  --property="Delegate=cpu memory pids" --property="DelegateSubgroup=control" \
  "$(command -v sh)" -ec '
    relative=$(sed -n "s/^0:://p" /proc/self/cgroup)
    LAPSPAN_CGROUP_ROOT=/sys/fs/cgroup$(dirname "$relative")
    printf "%s\n" "+cpu +memory +pids" > "$LAPSPAN_CGROUP_ROOT/cgroup.subtree_control"
    export LAPSPAN_CGROUP_ROOT
    exec "$@"
  ' sh "$(command -v lapspan)" run orchestrator brief.md
```

The wrapper supplies `LAPSPAN_CGROUP_JOIN`. The host model and HTTP brokers
run alongside the supervisor. Tool cgroups are created and removed per
invocation. Limits are rejected before the model starts if a controller is
unavailable or the process cannot join its delegated subtree.
[systemd resource control](https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html)

## Homelab

Copy the [Device role](examples/homelab/lapspan-device.nix) to
`platform/homelab/nixos/roles/lapspan-device.nix` in the homelab checkout.
Add a published lapspan revision as the `lapspan` input in the homelab root
flake and update its lockfile.

```nix
inputs.lapspan.url = "git+ssh://git@github.com/moreal/lapspan.git?rev=<commit>";
```

Add a Device under `vms` in `platform/homelab/inventory/hosts.json`.
Use an available VMID and matching IP address, and replace the example
Central origin with the deployment's HTTPS origin.

```json
"lapspan-device": {
  "type": "nixos",
  "vmid": 207,
  "ip": "192.168.50.207",
  "cores": 2,
  "memory": 4096,
  "disk": 40,
  "roles": ["lapspan-device"],
  "lapspanDevice": {
    "centralUrl": "https://lapspan.example.org",
    "capacity": 2,
    "resources": {
      "cpuPercent": 100,
      "memoryBytes": 1073741824,
      "maxProcesses": 96
    }
  }
}
```

Generate the host SSH key with `just host-keygen lapspan-device` through the
homelab development shell. In the workspace, open the project's
**Runtime** page and choose **Register Device** to generate the
enrollment token. Use the host name, matching capacity, and the `orchestrator`,
`correctness`, and `tests` profiles. Use SOPS to store the `enrollment_token`
field in `secrets/hosts/lapspan-device/lapspan.yaml`. For a Device shared by multiple
projects, use the [Central API](../central/README.md).

The role defaults to one CPU, 1 GiB of memory, and 96 processes and threads
per review attempt. Allow room in the VM for the daemon and the OS when
choosing the capacity and per-attempt limits.

Add the review provider's public model configuration under `lapspanDevice.model`. Use the
[Device broker fields](../device/README.md#metered-provider) and put its
token in the encrypted `model_token` field alongside `enrollment_token`.
SOPS restarts the Device service when that model token changes.

Include the new role, lockfile, inventory entry, and encrypted credentials
in the homelab checkout before running `nix develop --command just check`.
Validate OpenTofu with `just tofu-check` and `just tofu-test` in the same
development shell. Provision the host through the homelab OpenTofu workflow,
then run `just nixos-install lapspan-device`. The Device connects to Central
through the VM's existing private egress path.

The Device VM integration check starts isolated NixOS Central and Device
guests and registers the Device over HTTPS. The packaged Pi profiles complete
a named review through a local streaming provider fixture. The check verifies
the findings and the settled tokens and cost in Central. Run it from the
lapspan checkout with a Linux builder for the target architecture.

```sh
nix build .#checks.x86_64-linux.device-vm
```

The focused cancellation check cancels a review while both packaged Pi
reviewers are active. It checks process cleanup and verifies that both
cancelled attempts appear under the same swarm trace.

```sh
nix build .#checks.x86_64-linux.device-cancel-vm
```

### External cloud agent for implementation tasks

A project can let Central tasks run their implementation role with Pi in a boat
sandbox. This is off by default. Each session sends all files tracked at the base
commit to boat, and the model provider receives the code the agent reads. Reviews,
required checks and the commit stay on this host.

```nix
services.lapspan.project-service.externalAgent = {
  model = "openrouter:<vendor>/<model>";
  boatTokenFile = "/run/secrets/lapspan-app-boat";
  modelKeyAdminTokenFile = "/run/secrets/lapspan-app-openrouter-keys";
  denyPaths = [ "secrets/**" ];
};
```

It requires `modelGateway`, because Central reserves $6.00 for each session by
default before anything is created. Change `modelLimitCents` and
`sandboxLimitCents` to reserve a different amount. Create a boat API key that may
manage sandboxes and network rules, and an OpenRouter management key. Neither is
passed to the sandbox, which gets its own model key with the session limit.

To turn it on:

1. Deploy Central first, then the project service and project executor.
2. Run the [one-time trial](../service/README.md#try-the-real-services-once) with
   the same credentials and model.
3. Set the project's budget in Central, then set `externalAgent` and deploy.
4. Open the project's **Runtime** page and check that **Cloud sessions** appears.

To turn it off or roll back, finish or cancel the running tasks and wait until
**Cloud sessions** shows none that is running or cleaning up. Then remove
`externalAgent`. The service needs its credentials to remove a session, so
removing them earlier can leave a sandbox that still adds cost. If **Needs
attention** shows **Cleanup incomplete**, open the task to see the sandbox ID and
the last error, and remove the sandbox in the boat console if the retries keep
failing.

### Re-enroll a revoked Device

Keep the same Device ID and preserve the configured systemd state directory.
The default is `/var/lib/lapspan-device`. Use the administrator credential for
the Central requests in this procedure.

1. Revoke the current Device grant with `DELETE /v1/admin/devices/{device}`.
   Central requeues active attempts if they have retries left.
2. Generate a fresh enrollment token with `openssl rand -hex 32`. Use
   `PUT /v1/admin/devices/{device}` to create a grant with the new token,
   allowed projects, profiles, and capacity.
3. Replace `enrollment_token` in the host's encrypted
   `secrets/hosts/<name>/lapspan.yaml` file. Run `just deploy <name>` from the
   homelab checkout with the updated role and lapspan flake input. SOPS restarts
   `lapspan-device.service` when the decrypted enrollment token changes.
4. Check that `GET /v1/admin/devices/{device}/workers` reports
   `enrolled: true` and lists a worker with a recent `last_seen_at_ms`.

[Central Device API](../central/README.md)
