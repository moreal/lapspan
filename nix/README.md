# NixOS deployment

The flake exports `nixosModules.central` and `nixosModules.device`. Import the
modules independently on the hosts that run each service. Both services
start at boot, restart on failure, and keep their state across restarts.

The Central and Device modules use the flake's `central` and `device`
packages by default.

## Central

Import `inputs.pika-pi.nixosModules.central` and set the service options in
the host role.

```nix
services.pika-pi.central = {
  enable = true;
  databaseUrlFile = config.sops.secrets.pika-pi-database-url.path;
  adminTokenFile = config.sops.secrets.pika-pi-admin-token.path;
  operatorTokenFile = config.sops.secrets.pika-pi-operator-token.path;
};
```

The service passes `PIKA_LISTEN_ADDRESS` and `PIKA_PORT`. The process reads
the database URL and administrator token from the systemd credentials directory.
Provision PostgreSQL separately and grant the service role permission to create
tables in its schema. Use `sslmode=verify-full` for a remote database with a
trusted certificate. The default listener is `127.0.0.1:8765`. Configure HTTPS
and client access through the deployment's reverse proxy. The Central binary
serves the [queue and Device API](../central/README.md).
Set `services.pika-pi.central.reviewSwarmConfigFile` to load an optional
[review swarm definition](../central/README.md#review-swarm) at startup.
Omit `operatorTokenFile` for an API-only instance. Set it to enable the
[browser workspace](../central/README.md#browser-workspace) at `/workspace`.
To export [review traces](../central/README.md#review-traces), configure
`systemd.services.pika-pi-central.environment.OTEL_EXPORTER_OTLP_ENDPOINT`
and set `OTEL_EXPORTER_OTLP_PROTOCOL` to `http/json` in that environment.
For collector authentication, load the OTLP header setting from a runtime
environment file through `serviceConfig.EnvironmentFile`.

## Device

Import `inputs.pika-pi.nixosModules.device` in the Device host role. Set
the Central HTTPS origin, enrollment secret and the profiles this host runs.

```nix
services.pika-pi.device = {
  enable = true;
  centralUrl = "https://pika-pi.example.org";
  enrollmentTokenFile = config.sops.secrets.pika-pi-enrollment-token.path;
  piReviewProfiles = [ "orchestrator" "correctness" "tests" ];
};
```

Register the Device ID with the same profiles and enrollment token using the
[Central API](../central/README.md). `piReviewProfiles` selects the packaged
Pi SDK review roles. For a custom runner, set `profiles.<id>.argv`,
`profiles.<id>.runtimePackages` and optionally `profiles.<id>.timeoutMs`.
By default the Device ID is the host name and capacity is one. The daemon
requests independent attempts up to that capacity and saves its credential
under systemd's state directory. The Linux package runs each profile in
bubblewrap using unprivileged user namespaces and a read-only Nix runtime
closure. [Runner and artifact contract](../device/README.md)

Set any of the three resource limits on a packaged or custom profile.

```nix
services.pika-pi.device.profiles.orchestrator.resources = {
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
systemd.services.pika-pi-device.environment = {
  OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = "https://collector.example.org/v1/metrics";
  OTEL_EXPORTER_OTLP_METRICS_PROTOCOL = "http/json";
};
```

If the Collector requires authentication, set
`OTEL_EXPORTER_OTLP_METRICS_HEADERS` through the service's
`serviceConfig.EnvironmentFile` at a runtime path.

## macOS Device VM

On macOS with Lima 2.3, create a VZ Device using the pinned Debian 13 guest.
The instance disables host filesystem mounts, host loopback, SSH agent
forwarding, and proxy environment propagation. The packaged Device runs under
systemd with a two-CPU quota, a 2 GiB memory limit, no swap, and 256 tasks across
the service. Each `orchestrator`, `correctness`, and `tests` attempt also has its
own one-CPU quota, 512 MiB memory limit, and 64-task limit.

Register the Device ID, allowed projects and profiles on Central. Put the
enrollment token in a local file, then create and install the VM from the same
pika-pi release revision.

```sh
git archive --format=tar.gz --output=/tmp/pika-pi-release.tar.gz HEAD
sh nix/lima/device-vm.sh create pika-device
sh nix/lima/device-vm.sh install pika-device /tmp/pika-pi-release.tar.gz \
  https://central.example.org pika-device 2 ./enrollment-token ./model.json ./model-token
```

`install` runs the metered Pi profiles. The guest builds the pinned Linux
packages. The installer sends credentials over the guest's pinned SSH
connection and installs them as systemd credentials. Reinstall uses the same
guest, Central origin, and Device identity. `install-fixture` uses deterministic
review responses for integration tests and takes only the enrollment token file.

The launcher uses `~/.local/state/pika-pi/lima` by default. Set `PIKA_LIMA_HOME`
to use a different isolated Lima directory. Inspect the service and stop the VM
with `limactl` using that Lima directory.

```sh
export LIMA_HOME="${PIKA_LIMA_HOME:-$HOME/.local/state/pika-pi/lima}"
limactl shell pika-device systemctl status pika-pi-device.service
limactl stop pika-device
```

In a disposable fixture VM, install `nix/lima/verify-cgroups.py` as
`/usr/local/libexec/pika-pi-device-verify-cgroups` with root ownership and mode
`0755`. Allow the guest login to invoke that fixed path as root through
passwordless sudo with either the `watch` or `clean` argument. Register the Device
with capacity 2 and grant it access to a project matching its Device ID. Run
`node device/verify-lima.mjs CENTRAL_ORIGIN ADMIN_TOKEN_FILE INSTANCE DEVICE_ID`
on the host with the same `LIMA_HOME`. The verifier checks concurrent attempts,
cgroup limits and cleanup, and isolation from the host's filesystem and SSH agent.

See [Lima VZ](https://lima-vm.io/docs/config/vmtype/vz/) and
[Lima plain mode](https://lima-vm.io/docs/config/plain/) for the guest boundary.

## Project executor

Run the local implementation service for the project on a loopback address.
Configure Central's `services.pika-pi.central.implementationExecutorsFile` with
the executor ID and token for each project. On the machine with the checkout,
enable the outbound connector.

```nix
services.pika-pi.project-executor = {
  enable = true;
  centralUrl = "https://central.example.org";
  project = "app";
  executorId = "app-builder";
  localUrl = "http://127.0.0.1:8765";
  tokenFile = "/run/secrets/pika-app-executor";
};
```

Import `inputs.pika-pi.nixosModules.project-executor`. The module reads the token
through a systemd credential. Central and the local service can run on separate
machines.

## Foreground cgroup limits

Linux `pika-pi` can apply CPU, memory, and task limits to individual tool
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
    PIKA_CGROUP_ROOT=/sys/fs/cgroup$(dirname "$relative")
    printf "%s\n" "+cpu +memory +pids" > "$PIKA_CGROUP_ROOT/cgroup.subtree_control"
    export PIKA_CGROUP_ROOT
    exec "$@"
  ' sh "$(command -v pika-pi)" run orchestrator brief.md
```

The wrapper supplies `PIKA_CGROUP_JOIN`. The host model and HTTP brokers
run alongside the supervisor. Tool cgroups are created and removed per
invocation. Limits are rejected before the model starts if a controller is
unavailable or the process cannot join its delegated subtree.
[systemd resource control](https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html)

## Homelab

The homelab role is `platform/homelab/nixos/roles/pika-pi-device.nix`.
Add a published pika-pi revision as the `pika-pi` input in the homelab root
flake and update its lockfile.

```nix
inputs.pika-pi.url = "git+ssh://git@github.com/moreal/pika-pi.git?rev=<commit>";
```

Add a Device under `vms` in `platform/homelab/inventory/hosts.json`.
Use an available VMID and matching IP address, and replace the example
Central origin with the deployment's HTTPS origin.

```json
"pika-device": {
  "type": "nixos",
  "vmid": 206,
  "ip": "192.168.50.206",
  "cores": 2,
  "memory": 4096,
  "disk": 40,
  "roles": ["pika-pi-device"],
  "pikaPiDevice": {
    "centralUrl": "https://pika-pi.example.org",
    "capacity": 2
  }
}
```

Generate the host SSH key with `just host-keygen pika-device` through the
homelab development shell. Use sops to store the `enrollment_token` field
in `secrets/hosts/pika-device/pika-pi.yaml`. Register the same token, host
name, capacity, and `orchestrator`, `correctness`, and `tests` profiles
using the [Central API](../central/README.md).

Include the new role, lockfile, inventory entry, and encrypted credentials
in the homelab checkout before running `nix develop --command just check`.
Validate OpenTofu with `just tofu-check` and `just tofu-test` in the same
development shell. Provision the host through the homelab OpenTofu workflow,
then run `just nixos-install pika-device`. The Device connects to Central
through the VM's existing private egress path.
