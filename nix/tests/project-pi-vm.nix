{ pika }:
{
  name = "pika-pi-project-pi-vm";

  requiredFeatures.kvm = false;
  qemu.forceAccel = false;

  nodes.workspace = { lib, pkgs, ... }:
    let
      gatewayConfig = pkgs.writeText "pika-project-pi-test-gateway.json" (builtins.toJSON {
        centralUrl = "http://127.0.0.1:18787";
        upstreamUrl = "http://127.0.0.1:18787/v1/responses";
        executorId = "workspace-pi-runner";
        provider = "fixture";
        model = "fixture-project-pi";
        version = "v1";
        contextWindow = 32768;
        maxOutputTokens = 384;
      });
      checkRuntime = pkgs.closureInfo { rootPaths = [ pkgs.gnugrep ]; };
    in {
      imports = [ pika.nixosModules.project-service ];

      environment.systemPackages = [ pkgs.curl pkgs.git ];
      environment.etc = {
        "pika-fixture-check-executable".text = lib.getExe pkgs.gnugrep;
        "pika-fixture-check-runtime".source = "${checkRuntime}/store-paths";
      };
      users.groups.pika-workspace = {};
      users.users.pika-workspace = {
        isSystemUser = true;
        group = "pika-workspace";
      };

      services.pika-pi.project-service = {
        enable = true;
        user = "pika-workspace";
        project = "workspace-pi-fixture";
        port = 8785;
        checkout = "/var/lib/pika-fixture-checkout";
        implementationBackend = "pi";
        modelGateway = {
          configFile = toString gatewayConfig;
          executorTokenFile = "/run/pika-fixture-executor-token";
          upstreamTokenFile = "/run/pika-fixture-provider-token";
        };
        resources.agentTimeoutMs = 120000;
      };
      systemd.services.pika-pi-project-service = {
        wantedBy = lib.mkForce [];
        environment.PIKA_IMPLEMENTATION_MODEL_GATEWAY_ALLOW_LOOPBACK_HTTP = "1";
        serviceConfig.EnvironmentFile = "/run/pika-fixture-checks.env";
      };
      systemd.services.pika-fixture-project-pi.serviceConfig.ExecStart =
        "${lib.getExe pkgs.python3} ${./project-pi-provider.py}";
      systemd.tmpfiles.rules = [
        "f /run/pika-fixture-executor-token 0400 root root - fixture-project-executor-token"
        "f /run/pika-fixture-provider-token 0400 root root - fixture-project-pi-token"
        "f /var/lib/pika-fixture-host-canary 0444 root root - readable-outside-worker"
      ];
      virtualisation.cores = 2;
      virtualisation.memorySize = 2048;
    };

  testScript = ''
    import collections
    import json
    import shlex

    unit = "pika-pi-project-service.service"
    fixture = "http://127.0.0.1:18787"
    api = "http://127.0.0.1:8785"
    checkout = "/var/lib/pika-fixture-checkout"
    curl = ["curl", "--fail", "--silent", "--show-error", "--connect-timeout", "4", "--max-time", "10"]
    request_id = "central-" + "8" * 32
    resume_token = "b" * 64
    task_path = "/v1/tasks/task-" + request_id
    baseline_content = "body { color: green; }"
    change = "body { color: navy; }"
    outcome = "Change the fixture stylesheet to the selected color."
    answer = "Use navy for the fixture stylesheet."
    headers = []

    def get(url):
        return json.loads(workspace.succeed(shlex.join(curl + [url])))

    def post(path, body):
        return json.loads(workspace.succeed(shlex.join(curl + headers + [
            "-H", "Content-Type: application/json", "--data", json.dumps(body), api + path,
        ])))

    def git(*args):
        return workspace.succeed(shlex.join(["runuser", "-u", "pika-workspace", "--", "git", "-C", checkout, *args])).strip()

    def task_terminal(*states):
        def reached(_last):
            return get(api + task_path)["state"] in states
        retry(reached, timeout_seconds=150)
        return get(api + task_path)

    with subtest("Prepare an isolated project service using the packaged Pi backend"):
        workspace.start()
        workspace.wait_for_unit("multi-user.target")
        workspace.succeed(f"install -d -m 0700 -o pika-workspace {checkout}")
        workspace.succeed(f"printf '%s\\n' {shlex.quote(baseline_content)} > {checkout}/theme.css")
        workspace.succeed(f"chown pika-workspace {checkout}/theme.css")
        git("init", "-q")
        git("config", "user.name", "Workspace Pi Fixture")
        git("config", "user.email", "workspace-pi-fixture@example.test")
        git("add", "theme.css")
        git("commit", "-qm", "Set up the fixture stylesheet")
        baseline = git("rev-parse", "HEAD")
        workspace.succeed("runuser -u pika-workspace -- test -r /var/lib/pika-fixture-host-canary")
        checker = [{
            "id": "stylesheet",
            "argv": [workspace.succeed("cat /etc/pika-fixture-check-executable").strip(), "-Fx", change, "theme.css"],
            "runtimePaths": workspace.succeed("cat /etc/pika-fixture-check-runtime").splitlines(),
            "timeoutMs": 10000,
        }]
        checks_env = "PIKA_IMPLEMENTATION_CHECKS='" + json.dumps(checker) + "'"
        workspace.succeed("printf '%s\\n' " + shlex.quote(checks_env) + " > /run/pika-fixture-checks.env")
        workspace.succeed("systemctl start pika-fixture-project-pi.service")
        workspace.wait_until_succeeds(shlex.join(curl + [fixture + "/health"]))
        workspace.succeed(f"systemctl start {unit}")
        workspace.wait_until_succeeds(shlex.join(curl + [api + "/internal/project-executor/identity"]))
        instance = get(api + "/internal/project-executor/identity")["instanceId"]
        headers = ["-H", f"x-pika-project-instance: {instance}", "-H", f"x-pika-project-resume-token: {resume_token}"]

    with subtest("Persist and answer the project operator's question across a restart"):
        request = {"requestId": request_id, "project": "workspace-pi-fixture", "outcome": outcome,
                   "constraints": ["Keep the stylesheet filename."], "criteria": ["Use one CSS rule in the selected color."]}
        accepted = post("/v1/tasks", request)
        assert "/v1/tasks/" + accepted["id"] == task_path, accepted
        assert post("/v1/tasks", request)["id"] == accepted["id"]
        waiting = task_terminal("waiting", "succeeded", "failed", "cancelled")
        assert waiting["state"] == "waiting", waiting
        assert waiting["question"]["question"] == "Which color should the fixture stylesheet use?", waiting
        waiting_cursor = get(api + task_path + "/events")["events"][-1]["cursor"]
        assert git("rev-parse", "HEAD") == baseline and git("status", "--porcelain") == ""
        workspace.succeed("echo PIKA_PROJECT_IMPLEMENTATION_BACKEND=codex >> /run/pika-fixture-checks.env")
        workspace.succeed(f"systemctl restart {unit}")
        workspace.wait_until_succeeds(shlex.join(curl + [api + "/internal/project-executor/identity"]))
        workspace.succeed(f"tr '\\000' '\\n' </proc/$(systemctl show -p MainPID --value {unit})/environ | grep -Fx PIKA_PROJECT_IMPLEMENTATION_BACKEND=codex")
        assert get(api + "/internal/project-executor/identity")["instanceId"] == instance
        assert get(api + task_path)["question"] == waiting["question"]
        [saved_session] = get(api + task_path)["implementationSessions"]
        assert saved_session["profile"] == "operator" and {"role": "tool", "text": "read: completed"} in saved_session["messages"]
        decision = {"questionId": waiting["question"]["id"], "answer": answer}
        post(task_path + "/answer", decision)
        post(task_path + "/answer", decision)

    with subtest("Apply the reviewed and verified Pi patch as one trusted service commit"):
        result = task_terminal("succeeded", "failed", "cancelled")
        assert result["state"] == "succeeded", result
        assert result["revision"] == baseline and len(result["answers"]) == 1, result
        assert result["implementationBackend"] == "pi", result
        assert result["commitSha"] == git("rev-parse", "HEAD"), result
        assert git("rev-parse", "HEAD^") == baseline and git("status", "--porcelain") == ""
        assert git("show", "HEAD:theme.css") == change
        trailers = git("log", "-1", "--format=%(trailers:key=Assisted-by,valueonly)")
        assert trailers == "Pi:fixture-project-pi", trailers
        assert {review["focus"] for review in result["implementationReviews"]} == {"correctness", "tests"}, result
        assert sorted(session["profile"] for session in result["implementationSessions"]) == [
            "correctness", "implementation", "operator", "operator", "tests"
        ], result
        assert all(review["approved"] and review["patchSha256"] == result["patchSha256"]
                   for review in result["implementationReviews"]), result
        tool_spans = collections.Counter(span["name"] for attempt in result["implementationSpans"]
                                         for span in attempt["toolSpans"] if span["state"] == "succeeded")
        assert tool_spans == {"read": 3, "edit": 1, "command": 3}, result["implementationSpans"]
        assert "pika-fixture-host-canary" not in json.dumps(result)
        [check] = result["implementationVerification"]["checks"]
        assert check["status"] == "passed" and check["id"] == "stylesheet", check
        artifact = get(api + task_path + "/verification-artifacts/" + check["artifact"]["sha256"])
        assert artifact["check"]["resultTree"] == result["resultTree"], artifact
        assert artifact["execution"]["stdout"]["data"] == change + "\n", artifact
        events = get(api + task_path + f"/events?after={waiting_cursor}")["events"]
        assert sum(event["phase"] == "queued" for event in events) == 1, events
        assert events[-1]["state"] == "succeeded", events

        def billed(_last):
            billing = get(fixture + "/fixture/audit")["billing"]
            return bool(billing) and all(entry["settled"] for entry in billing.values())

        retry(billed, timeout_seconds=45)
        audit = get(fixture + "/fixture/audit")
        phases = collections.defaultdict(list)
        for row in audit["steps"]:
            phases[row["phase"]].append(row["step"])
        assert dict(phases) == {
            "operator-ask": ["read", "complete_project_turn", "end"],
            "operator-resume": ["read", "complete_project_turn", "end"],
            "implementation": ["read", "edit", "bash", "complete_project_turn", "end"],
            "review-correctness": ["bash", "complete_project_turn", "end"],
            "review-tests": ["bash", "complete_project_turn", "end"],
        }, audit
        assert len(audit["billing"]) == len(audit["steps"]), audit
        assert all(entry["scope"]["localInstance"] == instance for entry in audit["billing"].values()), audit
        assert len({entry["scope"]["sessionId"] for entry in audit["billing"].values()}) == 5, audit
  '';
}
