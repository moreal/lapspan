{ lapspan }:
{
  name = "lapspan-project-service-vm";

  requiredFeatures.kvm = false;
  qemu.forceAccel = false;

  nodes.workspace = { lib, pkgs, ... }:
    let
      gatewayFixture = pkgs.writeText "lapspan-test-model-gateway.py" (builtins.readFile ./project-model-gateway.py);
      gatewayConfig = pkgs.writeText "lapspan-test-model-gateway.json" (builtins.toJSON {
        centralUrl = "http://127.0.0.1:18786";
        upstreamUrl = "http://127.0.0.1:18786/v1/responses";
        executorId = "workspace-runner";
        provider = "fixture";
        model = "fixture-responses";
        version = "v1";
        contextWindow = 4096;
        maxOutputTokens = 64;
      });
      fixture = pkgs.writeShellScript "lapspan-test-codex" ''
        set -eu
        if [ "$#" -eq 1 ] && [ "$1" = --version ]; then
          echo 'codex-cli 0.172.0'
          exit 0
        fi
        gateway=
        while [ "$#" -gt 0 ]; do
          case "$1" in
            default_permissions=lapspan_inspect) mode=read-only ;;
            default_permissions=lapspan_implement) mode=workspace-write ;;
            model_providers.lapspan-implementation-gateway.base_url=*)
              gateway=$(printf '%s' "$1" | ${pkgs.coreutils}/bin/cut -d '"' -f 2)
              ;;
            --output-last-message) output="$2"; shift ;;
          esac
          shift
        done
        ${pkgs.coreutils}/bin/cat >/dev/null
        case "$output" in
          */operator.json)
            test "$mode" = read-only
            if [ -n "$gateway" ]; then
              test -z "$(${pkgs.coreutils}/bin/printenv LAPSPAN_IMPLEMENTATION_MODEL_GATEWAY_EXECUTOR_TOKEN_FILE LAPSPAN_IMPLEMENTATION_MODEL_GATEWAY_UPSTREAM_TOKEN_FILE || true)"
              ${lib.getExe pkgs.curl} --fail --silent --show-error --max-time 15 --output /dev/null \
                -H "Authorization: Bearer $LAPSPAN_IMPLEMENTATION_MODEL_GATEWAY_BEARER" \
                -H 'Content-Type: application/json' \
                --data '{"model":"fixture-responses","stream":true,"input":"test request"}' "$gateway/responses"
              printf '%s\n' '{"action":"ask","summary":"The gateway responded.","scope":"","question":"Keep the stylesheet?","reason":"The operator completed the metered request.","workflow":""}' > "$output"
              exit 0
            fi
            printf '%s\n' '{"action":"delegate","summary":"The change is scoped.","scope":"Update the fixture stylesheet.","question":"","reason":""}' > "$output"
            ;;
          *)
            if [ "$mode" = workspace-write ]; then
              printf '%s\n' "$$" > "$CODEX_HOME/agent.pid"
              ${lib.getExe' pkgs.util-linux "setsid"} --fork ${pkgs.bash}/bin/bash -c '
                printf "%s\n" "$$" > "$CODEX_HOME/detached.pid"
                exec ${pkgs.coreutils}/bin/sleep 300
              '
              ${pkgs.bubblewrap}/bin/bwrap --unshare-user --unshare-net \
                --ro-bind /nix/store /nix/store --bind "$CODEX_HOME" /probe --chdir /probe \
                ${pkgs.bash}/bin/bash -c '
                  printf "%s\n" "$$" > child.pid
                  while [ ! -f release-child ]; do ${pkgs.coreutils}/bin/sleep 1; done
                '
              printf '%s\n' 'body { color: navy; }' > theme.css
              printf '%s\n' '{"status":"ready","summary":"Updated the fixture stylesheet.","question":"","reason":""}' > "$output"
            else
              test "$mode" = read-only
              ${pkgs.git}/bin/git diff --cached -- theme.css | ${pkgs.gnugrep}/bin/grep -Fq '+body { color: navy; }'
              printf '%s\n' '{"approved":true,"reason":"The staged stylesheet matches the requested color."}' > "$output"
            fi
            ;;
        esac
      '';
    in {
      imports = [ lapspan.nixosModules.project-service ];

      environment.systemPackages = [ pkgs.curl pkgs.git ];
      environment.etc = {
        "lapspan-fixture-close-terminal.py".source = ../../service/close-submitting-terminal.py;
        "lapspan-fixture-cli".source = lib.getExe lapspan.packages.${pkgs.stdenv.hostPlatform.system}.lapspan;
        "lapspan-fixture-python".source = lib.getExe pkgs.python3;
      };
      users.groups.lapspan-workspace = {};
      users.users.lapspan-workspace = {
        isSystemUser = true;
        group = "lapspan-workspace";
      };

      services.lapspan.project-service = {
        enable = true;
        user = "lapspan-workspace";
        project = "workspace-fixture";
        port = 8785;
        checkout = "/var/lib/lapspan-fixture-checkout";
        codexHome = "/var/lib/lapspan-fixture-codex";
        codexExecutable = toString fixture;
        modelGateway = {
          configFile = toString gatewayConfig;
          executorTokenFile = "/run/lapspan-fixture-executor-token";
          upstreamTokenFile = "/run/lapspan-fixture-provider-token";
        };
        resources = {
          cpuPercent = 50;
          memoryBytes = 512 * 1024 * 1024;
          maxTasks = 96;
          agentTimeoutMs = 120000;
        };
      };
      systemd.services.lapspan-project-service = {
        wantedBy = lib.mkForce [];
        environment.LAPSPAN_IMPLEMENTATION_MODEL_GATEWAY_ALLOW_LOOPBACK_HTTP = "1";
      };
      systemd.services.lapspan-fixture-model-gateway.serviceConfig.ExecStart =
        "${lib.getExe pkgs.python3} ${gatewayFixture} /run/lapspan-fixture-model-audit";
      systemd.tmpfiles.rules = [
        "f /run/lapspan-fixture-executor-token 0400 root root - fixture-executor-token"
        "f /run/lapspan-fixture-provider-token 0400 root root - fixture-provider-token"
      ];
    };

  testScript = ''
    import json
    import shlex

    unit = "lapspan-project-service.service"
    api = "http://127.0.0.1:8785"
    checkout = "/var/lib/lapspan-fixture-checkout"
    codex = "/var/lib/lapspan-fixture-codex"
    curl = "curl --fail --silent --show-error --connect-timeout 4 --max-time 10 "
    service_pid = f"systemctl show -p MainPID --value {unit}"
    cli = "/etc/lapspan-fixture-cli"
    cli_env = "env LAPSPAN_SERVICE_URL=" + shlex.quote(api)
    project_git = f"runuser -u lapspan-workspace -- git -C {checkout} "

    with subtest("Start the project API with kernel-enforced limits"):
        workspace.start()
        workspace.wait_for_unit("multi-user.target")
        workspace.succeed(f"install -d -m 0700 -o lapspan-workspace {checkout} {codex}")
        workspace.succeed("runuser -u lapspan-workspace -- sh -eu -c " + shlex.quote(f"""
            cd {checkout}
            git init -q
            git config user.name 'Fixture'
            git config user.email 'fixture@example.test'
            echo 'body {{ color: green; }}' > theme.css
            git add theme.css
            git commit -qm 'Create fixture baseline'
        """))
        workspace.succeed(f"systemctl start {unit}")
        workspace.wait_for_unit(unit)
        identity = curl + api + "/internal/project-executor/identity"
        workspace.wait_until_succeeds(identity)
        assert json.loads(workspace.succeed(identity))["project"] == "workspace-fixture"
        group = workspace.succeed(f"systemctl show -p ControlGroup --value {unit}").strip()
        assert group.endswith("/" + unit), group
        cgroup = shlex.quote("/sys/fs/cgroup" + group)
        quota, period = map(int, workspace.succeed(f"cat {cgroup}/cpu.max").split())
        assert quota * 100 == period * 50, (quota, period)
        assert int(workspace.succeed(f"cat {cgroup}/memory.max")) == 512 * 1024 * 1024
        assert int(workspace.succeed(f"cat {cgroup}/memory.swap.max")) == 0
        assert int(workspace.succeed(f"cat {cgroup}/pids.max")) == 96

    with subtest("Finish a CLI task after terminal close and reap descendants from the unit cgroup"):
        main_pid = int(workspace.succeed(service_pid))
        assert main_pid > 0
        baseline = workspace.succeed(project_git + "rev-parse HEAD").strip()
        markdown = "/tmp/lapspan-fixture-task.md"
        workspace.succeed(f"printf '%s\\n' 'Update the fixture stylesheet to navy.' > {markdown}")
        task_id = "task-cgroup-fixture"
        submit = [
            "/etc/lapspan-fixture-python", "/etc/lapspan-fixture-close-terminal.py", cli, "workspace-fixture",
            markdown, "cgroup-fixture", task_id, "--constraint=Keep the stylesheet filename.",
            "--criterion=The foreground is navy.",
        ]
        cursor = int(workspace.succeed(
            cli_env + " LAPSPAN_TEST_PTY_TIMEOUT=90 " + shlex.join(submit), timeout=105
        ))
        assert cursor > 0, cursor
        task_url = api + "/v1/tasks/" + task_id
        status = curl + task_url
        running = json.loads(workspace.succeed(status))
        assert running["state"] == "running", running
        assert int(workspace.succeed(service_pid)) == main_pid
        assert workspace.succeed(project_git + "rev-parse HEAD").strip() == baseline
        workspace.wait_until_succeeds(f"test -s {codex}/agent.pid && test -s {codex}/child.pid && test -s {codex}/detached.pid")
        pids = map(int, workspace.succeed(f"cat {codex}/agent.pid {codex}/child.pid {codex}/detached.pid").split())
        agent, child, detached = pids
        assert len({agent, child, detached}) == 3
        for pid in (agent, child, detached):
            assert workspace.succeed(f"cat /proc/{pid}/cgroup").strip() == "0::" + group
        workspace.succeed(f"touch {codex}/release-child")

        def task_finished(last):
            result = json.loads(workspace.succeed(status))
            return result["state"] in ("succeeded", "failed", "cancelled")

        retry(task_finished, timeout_seconds=90)
        result = json.loads(workspace.succeed(status))
        assert result["state"] == "succeeded", result
        commit = workspace.succeed(project_git + "rev-parse HEAD").strip()
        assert commit != baseline and result["commitSha"] == commit, result
        assert int(workspace.succeed(service_pid)) == main_pid
        workspace.fail(f"test -e /proc/{detached}")
        assert workspace.succeed(f"cat {checkout}/theme.css").strip() == "body { color: navy; }"

        replay = cli_env + " " + shlex.join(["timeout", "30s", cli, "task", "watch", task_id, str(cursor)])
        events = [json.loads(line) for line in workspace.succeed(replay).splitlines()]
        assert all(event["cursor"] > cursor for event in events), events
        assert events[-1]["phase"] == "completed", events
        event_history = curl + shlex.quote(task_url + f"/events?after={cursor}")
        assert json.loads(workspace.succeed(event_history))["events"] == events

    with subtest("Keep the task result and event replay after the service restarts"):
        workspace.succeed(f"systemctl restart {unit}")
        workspace.wait_until_succeeds(identity)
        assert int(workspace.succeed(service_pid)) not in (0, main_pid)
        result = json.loads(workspace.succeed(status))
        assert result["state"] == "succeeded" and result["commitSha"] == commit, result
        assert json.loads(workspace.succeed(event_history))["events"] == events

    with subtest("Load private gateway credentials and meter a Central-assigned task"):
        workspace.fail("runuser -u lapspan-workspace -- test -r /run/lapspan-fixture-executor-token")
        workspace.fail("runuser -u lapspan-workspace -- test -r /run/lapspan-fixture-provider-token")
        workspace.succeed("systemctl start lapspan-fixture-model-gateway.service")
        workspace.wait_until_succeeds(curl + "http://127.0.0.1:18786/health")
        instance = json.loads(workspace.succeed(identity))["instanceId"]
        request_id = "central-" + "7" * 32
        resume_token = "a" * 64
        body = shlex.quote(json.dumps({
            "requestId": request_id,
            "project": "workspace-fixture",
            "outcome": "Check the project model budget.",
        }))
        workspace.succeed(curl + f"-H 'x-pika-project-instance: {instance}' "
            f"-H 'x-pika-project-resume-token: {resume_token}' "
            "-H 'Content-Type: application/json' --data " + body + " " + api + "/v1/tasks")
        metered_status = curl + api + "/v1/tasks/task-" + request_id

        def metered_ready(last):
            result = json.loads(workspace.succeed(metered_status))
            return result["state"] in ("waiting", "failed", "cancelled")

        retry(metered_ready, timeout_seconds=60)
        result = json.loads(workspace.succeed(metered_status))
        assert result["state"] == "waiting", result
        assert result["question"]["question"] == "Keep the stylesheet?", result
        audit = [json.loads(line) for line in workspace.succeed("cat /run/lapspan-fixture-model-audit").splitlines()]
        assert [row["event"] for row in audit] == ["reservation", "provider", "settlement"], audit
        reservation, provider, settlement = [row["body"] for row in audit]
        assert reservation["provider"] == "fixture" and reservation["version"] == "v1", reservation
        assert reservation["model"] == provider["model"] == "fixture-responses", audit
        assert provider["max_output_tokens"] == 64 and provider["store"] is False, provider
        assert reservation["localInstance"] == settlement["localInstance"] == instance, audit
        assert settlement["usage"] == {"input": 4, "output": 3, "cacheRead": 2, "cacheWrite": 0}, settlement

    with subtest("Reject startup when a systemd override relaxes the CPU limit"):
        workspace.succeed(f"systemctl stop {unit}")
        dropin = f"/run/systemd/system/{unit}.d"
        workspace.succeed(f"mkdir -p {dropin}")
        workspace.succeed(f"printf '[Service]\\nCPUQuota=100%%\\n' > {dropin}/90-unbounded.conf")
        workspace.succeed("systemctl daemon-reload")
        workspace.fail(f"systemctl start {unit}")
        workspace.succeed(f"journalctl -u {unit} --no-pager | grep -F 'lapspan project cgroup limits are unavailable'")
        workspace.fail(curl + api + "/internal/project-executor/identity")
  '';
}
