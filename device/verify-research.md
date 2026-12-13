# Verify the Linux research Device

Run from the repository root on an `aarch64-linux` or `x86_64-linux` Nix host. The check runs the NixOS Device unit as its service user in a disposable VM. The VM uses software emulation if KVM is unavailable.

```sh
nix build --no-link "path:$PWD#checks.$(nix eval --impure --raw --expr builtins.currentSystem).device-research-vm"
```

The Device uses synthetic credentials and a local TLS Responses fixture. The check verifies a fresh checkout from a frozen Git tree, candidate edits, real build and test processes, host credential and network isolation, ptrace denial, and rejection of a memory limit the Device cannot match.

To also verify the HTTPS document broker against a pinned public file, build the opt-in driver and run it outside the Nix build sandbox. The guest needs outbound HTTPS to `raw.githubusercontent.com`. Model calls still go to the local fixture. Use a disk-backed temporary directory for the VM’s read-only Nix store image.

```sh
driver=$(nix build --impure --no-link --print-out-paths --expr '
  let
    lapspan = builtins.getFlake ("path:" + toString ./.);
    pkgs = import lapspan.inputs.nixpkgs { system = builtins.currentSystem; };
  in (pkgs.testers.runNixOSTest (import ./device/verify-research-vm.nix {
    inherit lapspan;
    withPublicDocument = true;
  })).driver
')
vm_state=$(mktemp -d /var/tmp/lapspan-research.XXXXXXXX)
TMPDIR="$vm_state" XDG_RUNTIME_DIR="$vm_state" "$driver/bin/nixos-test-driver"
```
