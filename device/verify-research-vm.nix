{ lapspan, withPublicDocument ? false }:
let
  archive = ./verify-research-archive.json;
  revision = (builtins.fromJSON (builtins.readFile archive)).revision;
  archiveDigest = builtins.hashFile "sha256" archive;
  document = if withPublicDocument then {
    url = "https://raw.githubusercontent.com/NixOS/nixpkgs/2ced669bc364aaadc953d5891c0d3edb6f521a00/COPYING";
    sha256 = "c9cf0650a6820b589f96a92060e0eb937102b808f48cd5e3f35dcba449ea0a41";
    marker = "Permission is hereby granted";
  } else null;
in
{
  name = if document == null then "lapspan-research-device" else "lapspan-research-device-document";
  requiredFeatures.kvm = false;
  qemu.forceAccel = false;

  nodes.device = { config, lib, pkgs, ... }:
    let
      model = pkgs.writeText "lapspan-research-fixture-model.json" (builtins.toJSON {
        endpoint = "https://127.0.0.1:18787/v1/responses";
        provider = "fixture";
        id = "linux-fixture-v1";
        version = "fixture-version-1";
        contextWindow = 32768;
        maxTokens = 2048;
      });
      profiles = config.systemd.services.lapspan-device.environment.LAPSPAN_DEVICE_PROFILES_FILE;
      expectedDocument = pkgs.writeText "lapspan-research-fixture-document.json" (builtins.toJSON document);
      traceProbe = pkgs.runCommandCC "lapspan-research-trace-probe" {} ''
        mkdir -p "$out/bin"
        cat > check.c <<'C'
        #include <errno.h>
        #include <stddef.h>
        #include <sys/ptrace.h>
        int main(void) {
          return ptrace(PTRACE_TRACEME, 0, NULL, NULL) == -1 && errno == EPERM ? 0 : 1;
        }
        C
        "$CC" -std=c17 -O2 -Wall -Wextra -Werror check.c -o "$out/bin/lapspan-research-trace-probe"
      '';
      tls = pkgs.runCommand "lapspan-research-fixture-tls" { nativeBuildInputs = [ pkgs.openssl ]; } ''
        mkdir -p "$out"
        openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
          -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1 \
          -keyout "$out/key.pem" -out "$out/cert.pem"
        chmod 644 "$out/key.pem"
      '';
    in {
      imports = [ lapspan.nixosModules.device ];
      virtualisation.memorySize = 2048;
      virtualisation.cores = 2;
      virtualisation.useNixStoreImage = true;
      virtualisation.restrictNetwork = document == null;

      environment.systemPackages = [ pkgs.curl pkgs.jq ];
      security.pki.certificateFiles = [ "${tls}/cert.pem" ];
      services.lapspan.device = {
        enable = true;
        centralUrl = "https://127.0.0.1:18787";
        deviceId = "linux-smoke";
        enrollmentTokenFile = "/run/lapspan-test-research-enrollment";
        piResearchProfiles = [ "trial" ];
        researchModels = {
          defaultModel = "linux-fixture-v1";
          models = [{
            configFile = toString model;
            tokenFile = "/run/lapspan-test-research-provider";
          }];
        };
        researchProjects."local.research" = {
          repositories."${revision}" = {
            archiveFile = "/run/lapspan-test-research-source";
            sha256 = archiveDigest;
            build = [ "${pkgs.nodejs_24}/bin/node" "build.mjs" ];
            test = [ "${pkgs.nodejs_24}/bin/node" "test.mjs" ];
          };
          documents = lib.optional (document != null) { inherit (document) url sha256; };
        };
        profiles.research-trial = {
          runtimePackages = lib.mkAfter [ traceProbe ];
          timeoutMs = 180000;
          resources.memoryBytes = 512 * 1024 * 1024;
        };
      };
      systemd.tmpfiles.rules = [
        "f /run/lapspan-test-research-enrollment 0600 root root - aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        "f /run/lapspan-test-research-provider 0600 root root - synthetic-research-token"
        "C /run/lapspan-test-research-source 0644 root root - ${archive}"
      ];
      systemd.services.lapspan-device = {
        after = [ "lapspan-research-fixture.service" ];
        requires = [ "lapspan-research-fixture.service" ];
      };
      systemd.services.lapspan-research-fixture = {
        serviceConfig = {
          DynamicUser = true;
          ExecStart = "${pkgs.nodejs_24}/bin/node ${./verify-research-fixture.mjs} ${profiles} ${tls}/key.pem ${tls}/cert.pem ${archive} ${expectedDocument}";
        };
      };
    };

  testScript = ''
    device.start()
    device.wait_for_unit("lapspan-device.service", timeout=240)
    try:
        device.wait_until_succeeds(
            'code=$(curl --silent --show-error --output /tmp/lapspan-smoke.json --write-out "%{http_code}" https://127.0.0.1:18787/smoke) && test "$code" != 425',
            timeout=390,
        )
    finally:
        _, journal = device.execute("journalctl -b -u lapspan-device -u lapspan-research-fixture --no-pager | tail -n 45")
        print(journal)
    print(device.succeed("jq -c . /tmp/lapspan-smoke.json"))
    device.succeed("jq -e '.successfulTrial and .mismatchRejected and .repository.build.exitCode == 0 and .repository.test.exitCode == 0 and .settlements > 0 and .confirmedCleanups == 3' /tmp/lapspan-smoke.json")
    ${if withPublicDocument then ''
      device.succeed("jq -e '.sandbox.network == \"allowlisted\" and .documentDigest == \"${document.sha256}\"' /tmp/lapspan-smoke.json")
    '' else ''
      device.succeed("jq -e '.sandbox.network == \"none\" and (.documentDigest | not)' /tmp/lapspan-smoke.json")
    ''}
    device.succeed("sha256sum /run/lapspan-test-research-source | grep -q '^${archiveDigest} '")
    device.succeed("systemctl show lapspan-device.service --property=User,Group,NoNewPrivileges,ProtectSystem,PrivateTmp,Delegate")
    device.succeed("systemctl show lapspan-device.service --property=User --value | grep -qx lapspan-device")
    device.succeed("systemctl show lapspan-device.service --property=NoNewPrivileges --value | grep -qx yes")
    device.succeed("systemctl show lapspan-device.service --property=PrivateTmp --value | grep -qx yes")
    device.succeed("pid=$(systemctl show lapspan-device.service --property=MainPID --value); test \"$(ps -o euid= -p $pid | tr -d ' ')\" -eq \"$(id -u lapspan-device)\"; test \"$(id -u lapspan-device)\" -ne 0")
  '';
}
