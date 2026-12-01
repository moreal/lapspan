{ pika }:
{
  name = "pika-pi-device-vm";

  requiredFeatures.kvm = false;
  qemu.forceAccel = false;

  nodes.central = { lib, pkgs, ... }:
    let
      tls = pkgs.runCommand "pika-pi-test-tls" { nativeBuildInputs = [ pkgs.openssl ]; } ''
        mkdir -p "$out"
        openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
          -subj /CN=central -addext subjectAltName=DNS:central \
          -keyout "$out/server-key.pem" -out "$out/server-cert.pem"
      '';
    in {
      imports = [ pika.nixosModules.central ];

      networking.firewall.allowedTCPPorts = [ 443 ];
      environment.systemPackages = [ pkgs.curl ];
      environment.etc."pika-test-tls.pem".source = "${tls}/server-cert.pem";
      security.pki.certificateFiles = [ "${tls}/server-cert.pem" ];

      services.postgresql = {
        enable = true;
        enableTCPIP = true;
        ensureDatabases = [ "pika" ];
        ensureUsers = [{ name = "pika"; ensureDBOwnership = true; }];
        authentication = lib.mkForce ''
          local all all trust
          host pika pika 127.0.0.1/32 trust
        '';
      };

      services.pika-pi.central = {
        enable = true;
        databaseUrlFile = "/run/pika-test-database";
        adminTokenFile = "/run/pika-test-admin";
        reviewSwarmConfigFile = "${../review-swarms.example.toml}";
      };
      systemd.services.pika-pi-central.environment.PIKA_LEASE_MS = "120000";

      services.nginx = {
        enable = true;
        virtualHosts.central = {
          onlySSL = true;
          sslCertificate = "${tls}/server-cert.pem";
          sslCertificateKey = "${tls}/server-key.pem";
          locations."/".proxyPass = "http://127.0.0.1:8765";
        };
      };

      systemd.tmpfiles.rules = [
        "f /run/pika-test-database 0600 root root - postgresql://pika@127.0.0.1/pika?sslmode=disable"
        "f /run/pika-test-admin 0600 root root - 1111111111111111111111111111111111111111111111111111111111111111"
      ];
    };

  nodes.device = { lib, nodes, pkgs, ... }:
    let
      profiles = [ "orchestrator" "correctness" "tests" ];
    in {
      imports = [ pika.nixosModules.device ];

      environment.systemPackages = [ pkgs.curl ];
      security.pki.certificateFiles = [ nodes.central.environment.etc."pika-test-tls.pem".source ];

      services.pika-pi.device = {
        enable = true;
        centralUrl = "https://central";
        deviceId = "worker";
        enrollmentTokenFile = "/run/pika-test-enrollment";
        capacity = 2;
        piReviewProfiles = profiles;
        allowFixtureReviews = true;
        profiles = lib.genAttrs profiles (_: {
          resources = {
            cpuPercent = 100;
            memoryBytes = 512 * 1024 * 1024;
            maxProcesses = 64;
          };
        });
      };

      systemd.tmpfiles.rules = [
        "f /run/pika-test-enrollment 0600 root root - 2222222222222222222222222222222222222222222222222222222222222222"
      ];
    };

  testScript = ''
    import base64
    import json
    import shlex

    curl = (
        "curl --fail --silent --show-error --connect-timeout 4 --max-time 10 "
        '-H "Authorization: Bearer $(cat /run/pika-test-admin)" '
    )

    def request(path, method="GET", body=None):
        arguments = curl + "-X " + method + " "
        if body is not None:
            arguments += "-H 'Content-Type: application/json' --data " + shlex.quote(json.dumps(body)) + " "
        return arguments + "https://central" + path

    with subtest("Register the project and Device over HTTPS"):
        central.start()
        central.wait_for_unit("postgresql.service")
        central.wait_for_unit("pika-pi-central.service")
        central.wait_for_unit("nginx.service")
        central.wait_until_succeeds(request("/v1/projects"))
        setup_finished = int(central.succeed(
            "systemctl show --value -p ActiveEnterTimestampMonotonic postgresql-setup.service"
        ))
        central_started = int(central.succeed(
            "systemctl show --value -p InactiveExitTimestampMonotonic pika-pi-central.service"
        ))
        assert 0 < setup_finished <= central_started, (setup_finished, central_started)
        central.succeed('test "$(systemctl show --value -p NRestarts pika-pi-central.service)" = 0')
        central.succeed(request("/v1/projects/fixture", "PUT", {"name": "Device VM verification"}))
        catalog = json.loads(central.succeed(request("/v1/projects/fixture/review-workflows")))
        assert "release-check" in catalog["workflows"], catalog
        central.succeed(request("/v1/admin/devices/worker", "PUT", {
            "enrollment_token": "2" * 64,
            "projects": ["fixture"],
            "profiles": ["orchestrator", "correctness", "tests"],
            "capacity": 2,
        }))

    with subtest("Enroll the real NixOS Device and enable delegated controllers"):
        device.start()
        device.wait_for_unit("pika-pi-device.service")
        device.wait_until_succeeds("test -f /var/lib/pika-pi-device/enrolled")
        device.fail('runuser -u nobody -- test -r /run/pika-test-enrollment')
        group = device.succeed("systemctl show -p ControlGroup --value pika-pi-device.service").strip()
        controls = device.succeed("cat " + shlex.quote("/sys/fs/cgroup" + group + "/cgroup.subtree_control"))
        assert set(controls.split()) == {"cpu", "memory", "pids"}, controls

    with subtest("Complete a named review through the packaged Pi profiles"):
        revision = "a" * 40
        patch = "\n".join([
            "diff --git a/src/settings.rs b/src/settings.rs",
            "--- a/src/settings.rs",
            "+++ b/src/settings.rs",
            "@@ -1 +1,2 @@",
            " pub fn settings() {}",
            "+// TODO check failed saves",
            "",
        ])
        status = request("/v1/reviews/vm-check")
        central.succeed(request("/v1/reviews", "POST", {
            "id": "vm-check",
            "project": "fixture",
            "workflow": "release-check",
            "revision": revision,
            "patch": patch,
            "prompt": "Review settings behavior.",
        }))
        progress = []

        def workflow_finished(last):
            code, text = central.execute(status)
            if code == 0:
                observation = json.loads(text)
                attempts = {
                    name: stage["attempts"][-1]["state"] if stage["attempts"] else stage["state"]
                    for name, stage in observation["stages"].items()
                }
                current = {"phase": observation["phase"], "stages": attempts}
                if not progress or current != progress[-1]:
                    log.info("Review progress: " + json.dumps(current, sort_keys=True))
                    progress.append(current)
                if observation["phase"] in ("completed", "failed", "partial"):
                    return True
            if last:
                log.error(device.succeed("journalctl -u pika-pi-device.service -n 25 --no-pager"))
            return False

        retry(workflow_finished, timeout_seconds=300)
        result = json.loads(central.succeed(status))
        assert result["phase"] == "completed", result
        assert result["workflow"] == "release-check", result
        assert result["stageOrder"] == ["plan", "behavior", "regression-coverage", "second-look", "synthesis"], result
        assert len(result["findings"]) == 2, result
        assert {(item["file"], item["line"], item["evidence"]) for item in result["findings"]} == {
            ("src/settings.rs", 2, "// TODO check failed saves"),
        }, result["findings"]
        [plan] = result["stages"]["plan"]["attempts"][0]["output"]["actions"]
        briefs = {worker["slot"]: worker for worker in plan["workers"]}
        assert set(briefs) == {"behavior", "regression-coverage", "second-look"}, briefs
        sessions = set()
        for name, stage in result["stages"].items():
            [attempt] = stage["attempts"]
            assert attempt["state"] == "succeeded" and attempt["key"]["device"] == "worker", attempt
            output = attempt["output"]
            assert output["revision"] == revision and output["usage"]["source"] == "fixture", output
            sessions.add(output["sessionId"])
            if name in briefs:
                assert stage["reportVerdict"] == "accepted", stage
                brief = briefs[name]
                assert all(brief[field] for field in ("scope", "evidence", "verification")), brief
                job = json.loads(central.succeed(request("/v1/jobs/" + stage["id"])))["job"]
                artifact = json.loads(base64.b64decode(job["input"]["artifact"]["content_base64"]))
                assert artifact["prompt"].endswith(
                    f'{brief["scope"]}\n\nEvidence to return: {brief["evidence"]}'
                    f'\nVerification procedure: {brief["verification"]}'
                ), name
        assert len(sessions) == 5, sessions
  '';
}
