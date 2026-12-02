{ pika }:
let
  webAddress = "11.0.0.251";
in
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
      allowedTool = pkgs.writeShellScriptBin "pika-fixture-tool-allowed" ''
        printf '%s\n' pika-fixture-tool-allowed
      '';
      otherTool = pkgs.writeShellScriptBin "pika-fixture-tool-other" ''
        printf '%s\n' pika-fixture-tool-other
      '';
      webFixtureTLS = pkgs.runCommand "pika-project-pi-test-tls" { nativeBuildInputs = [ pkgs.openssl ]; } ''
        mkdir -p "$out"
        openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
          -keyout "$out/key.pem" -out "$out/cert.pem" -subj /CN=allowed.pika.test \
          -addext subjectAltName=DNS:allowed.pika.test,DNS:narrowed.pika.test
      '';
      webFixtureCA = pkgs.writeText "pika-project-pi-test-ca.cjs" ''
        const { syncBuiltinESMExports } = require("node:module");
        const https = require("node:https");
        const { readFileSync } = require("node:fs");
        const certificate = readFileSync("${webFixtureTLS}/cert.pem", "utf8");
        const fixtureHosts = new Set(["allowed.pika.test", "narrowed.pika.test"]);
        const request = https.request;
        https.request = (options, ...args) => request(
          fixtureHosts.has(options?.hostname) ? { ...options, ca: [certificate] } : options,
          ...args,
        );
        syncBuiltinESMExports();
      '';
      projectPi = pika.packages.${pkgs.stdenv.hostPlatform.system}.project-service.projectPi;
      projectBroker = pkgs.writeShellScript "pika-project-pi-test-broker" ''
        export NODE_OPTIONS=--require=${webFixtureCA}
        exec ${projectPi}/bin/pika-pi-project-broker "$@"
      '';
      trustedPiProfiles = pkgs.writeText "pika-project-pi-test-profiles.toml" ''
        [roles.implementation]
        tools = ["read", "edit", "bash", "webfetch"]
        network = "allowlisted"
        webOrigins = ["https://allowed.pika.test:18443", "https://narrowed.pika.test:18443"]
        toolchains = ["fixture-allowed", "fixture-other"]

        [roles.implementation.resources]
        cpuPercent = 75
        memoryBytes = 536870912
        maxProcesses = 64
      '';
    in {
      imports = [ pika.nixosModules.project-service ];

      environment.systemPackages = [ pkgs.curl pkgs.findutils pkgs.git pkgs.iproute2 ];
      environment.etc = {
        "pika-fixture-check-executable".text = lib.getExe pkgs.gnugrep;
        "pika-fixture-check-runtime".source = "${checkRuntime}/store-paths";
        "pika-fixture-tool-allowed".text = lib.getExe allowedTool;
        "pika-fixture-tool-other".text = lib.getExe otherTool;
        "pika-fixture-web-ca.pem".source = "${webFixtureTLS}/cert.pem";
        "resolv.conf".text = "nameserver 127.0.0.1\n";
      };
      networking.resolvconf.enable = false;
      services.resolved.enable = lib.mkForce false;
      services.dnsmasq = {
        enable = true;
        resolveLocalQueries = false;
        settings = {
          interface = "lo";
          listen-address = "127.0.0.1";
          bind-interfaces = true;
          no-resolv = true;
          local = "/pika.test/";
          host-record = "allowed.pika.test,narrowed.pika.test,${webAddress}";
        };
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
        projectPiProfilesFile = toString trustedPiProfiles;
        projectPiToolchains = {
          fixture-allowed = [ allowedTool ];
          fixture-other = [ otherTool ];
        };
        projectPiResourceLimits = true;
        modelGateway = {
          configFile = toString gatewayConfig;
          executorTokenFile = "/run/pika-fixture-executor-token";
          upstreamTokenFile = "/run/pika-fixture-provider-token";
        };
        resources.agentTimeoutMs = 240000;
      };
      systemd.services.pika-pi-project-service = {
        wantedBy = lib.mkForce [];
        environment = {
          PIKA_IMPLEMENTATION_MODEL_GATEWAY_ALLOW_LOOPBACK_HTTP = "1";
          PIKA_PROJECT_PI_BROKER = toString projectBroker;
        };
        serviceConfig.EnvironmentFile = "/run/pika-fixture-checks.env";
      };
      systemd.services.pika-fixture-project-pi.serviceConfig.ExecStart =
        "${lib.getExe pkgs.python3} ${./project-pi-provider.py} --tls-address ${webAddress} --tls-cert ${webFixtureTLS}/cert.pem --tls-key ${webFixtureTLS}/key.pem"
        + " --toolchains ${lib.getExe allowedTool} ${lib.getExe otherTool}";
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
    next_request_id = "central-" + "9" * 32
    next_task_path = "/v1/tasks/task-" + next_request_id
    operator_session_path = "/v1/projects/workspace-pi-fixture/operator-session"
    baseline_content = "body { color: green; }"
    change = "body { color: navy; }"
    outcome = "Change the fixture stylesheet to the selected color."
    answer = "Use navy for the fixture stylesheet."
    ask_decision = {
        "action": "ask",
        "summary": "The color needs a decision.",
        "scope": "",
        "evidence": "",
        "verification": "",
        "question": "Which color should the fixture stylesheet use?",
        "reason": "The requested outcome depends on the selected color.",
        "workflow": "",
    }
    delegate_decision = {
        "action": "delegate",
        "summary": "The color is selected.",
        "scope": "Change only the existing screen rule in theme.css.",
        "evidence": "Return the exact added CSS rule and the theme.css path as evidence.",
        "verification": "Compare the staged CSS rule with the selected color and report the result.",
        "question": "",
        "reason": "",
        "workflow": "",
    }
    memory_marker = "pika-private-operator-context-31fc2e"
    skill_marker = "pika-selected-skill-body-f9c731"
    profile_path = ".pika-pi/config.toml"
    selected_skill_file = ".pika-pi/skills/plan-style/SKILL.md"
    role_policy = """
    [skills]
    plan-style = "skills/plan-style/SKILL.md"
    unselected = "skills/unselected/SKILL.md"

    [projectService.roles.operator]
    instructions = "pika-committed-operator-instruction-f9c731"
    tools = ["read"]
    skills = ["plan-style"]

    [projectService.roles.implementation]
    tools = ["read", "edit", "bash", "webfetch"]
    network = "allowlisted"
    webOrigins = ["https://allowed.pika.test:18443"]
    toolchains = ["fixture-allowed"]

    [projectService.roles.implementation.resources]
    cpuPercent = 50
    memoryBytes = 402653184
    maxProcesses = 32

    [projectService.roles.reviewer]
    tools = ["bash"]
    """
    selected_skill = f"""---
    name: plan-style
    description: Use the explicit planning procedure pika-selected-skill-descriptor-f9c731.
    ---
    Use the planning checklist marker {skill_marker}.
    """
    unselected_skill = """---
    name: unselected
    description: pika-unselected-project-skill-582baa
    ---
    This catalog item is not selected by any role.
    """
    headers = []

    def get(url):
        return json.loads(workspace.succeed(shlex.join(curl + [url])))

    def post(path, body):
        return json.loads(workspace.succeed(shlex.join(curl + headers + [
            "-H", "Content-Type: application/json", "--data", json.dumps(body), api + path,
        ])))

    def git(*args):
        return workspace.succeed(shlex.join(["runuser", "-u", "pika-workspace", "--", "git", "-C", checkout, *args])).strip()

    def write_project_file(path, content):
        destination = shlex.quote(checkout + "/" + path)
        parent = shlex.quote(checkout + "/" + path.rsplit("/", 1)[0])
        script = f"mkdir -p {parent} && printf '%s' {shlex.quote(content)} > {destination}"
        workspace.succeed(shlex.join(["runuser", "-u", "pika-workspace", "--", "sh", "-eu", "-c", script]))

    def task_terminal(path, *states):
        def reached(_last):
            return get(api + path)["state"] in states
        retry(reached, timeout_seconds=150)
        return get(api + path)

    def project_headers(token):
        return ["-H", f"x-pika-project-instance: {instance}", "-H", f"x-pika-project-resume-token: {token}"]

    def create_issue(title, goal, criteria):
        return post("/api/issues", {"title": title, "goal": goal, "criteria": criteria})["id"]

    def restart_with_backend(backend):
        workspace.succeed("sed -i '/^PIKA_PROJECT_IMPLEMENTATION_BACKEND=/d' /run/pika-fixture-checks.env")
        workspace.succeed(f"echo PIKA_PROJECT_IMPLEMENTATION_BACKEND={backend} >> /run/pika-fixture-checks.env")
        workspace.succeed(f"systemctl restart {unit}")
        workspace.wait_until_succeeds(shlex.join(curl + [api + "/internal/project-executor/identity"]))
        workspace.succeed(f"tr '\\000' '\\n' </proc/$(systemctl show -p MainPID --value {unit})/environ | grep -Fx PIKA_PROJECT_IMPLEMENTATION_BACKEND={backend}")
        assert get(api + "/internal/project-executor/identity")["instanceId"] == instance

    with subtest("Prepare an isolated project service using the packaged Pi backend"):
        workspace.start()
        workspace.wait_for_unit("multi-user.target")
        workspace.succeed(f"install -d -m 0700 -o pika-workspace {checkout}")
        workspace.succeed(f"printf '%s\\n' {shlex.quote(baseline_content)} > {checkout}/theme.css")
        workspace.succeed(f"printf '%s\\n' {shlex.quote(memory_marker)} > {checkout}/operator-context.txt")
        workspace.succeed(f"chown pika-workspace {checkout}/theme.css {checkout}/operator-context.txt")
        write_project_file(profile_path, role_policy)
        write_project_file(selected_skill_file, selected_skill)
        write_project_file(".pika-pi/skills/unselected/SKILL.md", unselected_skill)
        git("init", "-q")
        git("config", "user.name", "Workspace Pi Fixture")
        git("config", "user.email", "workspace-pi-fixture@example.test")
        git("add", "theme.css", "operator-context.txt", ".pika-pi")
        git("commit", "-qm", "Set up the fixture stylesheet")
        baseline = git("rev-parse", "HEAD")
        workspace.succeed("runuser -u pika-workspace -- test -r /var/lib/pika-fixture-host-canary")
        for name in ("pika-fixture-tool-allowed", "pika-fixture-tool-other"):
            executable = workspace.succeed("cat /etc/" + name).strip()
            assert workspace.succeed(shlex.join(["runuser", "-u", "pika-workspace", "--", executable])).strip() == name
        checker = [{
            "id": "stylesheet",
            "argv": [workspace.succeed("cat /etc/pika-fixture-check-executable").strip(), "-Fx", change, "theme.css"],
            "runtimePaths": workspace.succeed("cat /etc/pika-fixture-check-runtime").splitlines(),
            "timeoutMs": 10000,
        }]
        checks_env = "PIKA_IMPLEMENTATION_CHECKS='" + json.dumps(checker) + "'"
        workspace.succeed("printf '%s\\n' " + shlex.quote(checks_env) + " > /run/pika-fixture-checks.env")
        workspace.succeed("ip address add ${webAddress}/32 dev lo")
        workspace.wait_for_unit("dnsmasq.service")
        workspace.succeed("systemctl start pika-fixture-project-pi.service")
        workspace.wait_until_succeeds(shlex.join(curl + [fixture + "/health"]))
        for host in ("allowed", "narrowed"):
            assert workspace.succeed(shlex.join(curl + [
                "--noproxy", "*", "--cacert", "/etc/pika-fixture-web-ca.pem", f"https://{host}.pika.test:18443/health",
            ])).strip() == "fixture HTTPS ready"
        workspace.succeed(f"systemctl start {unit}")
        workspace.wait_until_succeeds(shlex.join(curl + [api + "/internal/project-executor/identity"]))
        instance = get(api + "/internal/project-executor/identity")["instanceId"]
        headers = project_headers(resume_token)

    with subtest("Persist and answer the project operator's question across a restart"):
        issue = create_issue("Choose the screen color", outcome, "Use the chosen screen color.")
        request = {"requestId": request_id, "project": "workspace-pi-fixture", "issueId": issue, "outcome": outcome,
                   "constraints": ["Keep the stylesheet filename."], "criteria": ["Use one CSS rule in the selected color."]}
        accepted = post("/v1/tasks", request)
        assert "/v1/tasks/" + accepted["id"] == task_path, accepted
        assert post("/v1/tasks", request)["id"] == accepted["id"]
        waiting = task_terminal(task_path, "waiting", "succeeded", "failed", "cancelled")
        assert waiting["state"] == "waiting", waiting
        assert waiting["issueId"] == issue and memory_marker not in json.dumps(waiting), waiting
        assert waiting["question"]["question"] == ask_decision["question"], waiting
        assert [turn["decision"] for turn in waiting["operatorTurns"]] == [ask_decision], waiting
        waiting_cursor = get(api + task_path + "/events")["events"][-1]["cursor"]
        assert git("rev-parse", "HEAD") == baseline and git("status", "--porcelain") == ""
        restart_with_backend("codex")
        resumed = get(api + task_path)
        assert resumed["question"] == waiting["question"]
        assert resumed["operatorTurns"] == waiting["operatorTurns"]
        [saved_session] = resumed["implementationSessions"]
        assert saved_session["profile"] == "operator" and {"role": "tool", "text": "read: completed"} in saved_session["messages"]
        decision = {"questionId": waiting["question"]["id"], "answer": answer}
        post(task_path + "/answer", decision)
        post(task_path + "/answer", decision)

    with subtest("Enforce network policy and the narrowed toolchain in the real Pi implementation"):
        attempt = f"/var/lib/pika-pi-project/task-{request_id}-implementation/implementation"
        ready = attempt + "/.fixture-attempt-ready"
        release = attempt + "/.fixture-attempt-release"

        def bash_running(_last):
            progress = get(api + task_path)
            assert progress["state"] not in ("succeeded", "failed", "cancelled"), progress
            return workspace.execute("test -f " + shlex.quote(ready))[0] == 0

        retry(bash_running, timeout_seconds=210)
        running = get(api + task_path)
        assert [turn["decision"] for turn in running["operatorTurns"]] == [ask_decision, delegate_decision], running
        control = workspace.succeed(f"systemctl show -p ControlGroup --value {unit}").strip()
        cgroup_root = "/sys/fs/cgroup" + control
        [attempt_group] = workspace.succeed(shlex.join([
            "find", cgroup_root, "-mindepth", "1", "-type", "d", "-name", "pika-tool-*",
        ])).splitlines()
        assert attempt_group.startswith(cgroup_root + "/"), attempt_group
        quota, period = map(int, workspace.succeed("cat " + shlex.quote(attempt_group + "/cpu.max")).split())
        assert quota > 0 and quota * 100 == period * 50, (quota, period)
        assert workspace.succeed("cat " + shlex.quote(attempt_group + "/memory.max")).strip() == "402653184"
        assert workspace.succeed("cat " + shlex.quote(attempt_group + "/memory.swap.max")).strip() == "0"
        assert workspace.succeed("cat " + shlex.quote(attempt_group + "/pids.max")).strip() == "32"
        processes = workspace.succeed("cat " + shlex.quote(attempt_group + "/cgroup.procs")).split()
        scoped = {}
        for pid in processes:
            status, command = workspace.execute(f"tr '\\000' '\\n' </proc/{pid}/cmdline")
            if status != 0:
                continue
            arguments = command.splitlines()
            if any(argument.endswith("/project-entry.mjs") for argument in arguments):
                scoped["pi"] = workspace.succeed(f"cat /proc/{pid}/cgroup").strip()
            elif arguments and arguments[0].rsplit("/", 1)[-1] == "bash":
                scoped["bash"] = workspace.succeed(f"cat /proc/{pid}/cgroup").strip()
        assert scoped == {"pi": "0::" + attempt_group.removeprefix("/sys/fs/cgroup"),
                          "bash": "0::" + attempt_group.removeprefix("/sys/fs/cgroup")}, scoped
        workspace.succeed("touch " + shlex.quote(release))

    with subtest("Apply the reviewed and verified Pi patch as one trusted service commit"):
        result = task_terminal(task_path, "succeeded", "failed", "cancelled")
        assert result["state"] == "succeeded", result
        assert result["revision"] == baseline and len(result["answers"]) == 1, result
        assert result["implementationBackend"] == "pi", result
        assert [turn["decision"] for turn in result["operatorTurns"]] == [ask_decision, delegate_decision], result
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
        assert tool_spans == {"read": 5, "edit": 1, "command": 3, "webfetch": 1}, result["implementationSpans"]
        assert "pika-fixture-host-canary" not in json.dumps(result)
        assert memory_marker not in json.dumps(result) and skill_marker not in json.dumps(result)
        workspace.fail("test -e " + shlex.quote(attempt_group))
        [check] = result["implementationVerification"]["checks"]
        assert check["status"] == "passed" and check["id"] == "stylesheet", check
        artifact = get(api + task_path + "/verification-artifacts/" + check["artifact"]["sha256"])
        assert artifact["check"]["resultTree"] == result["resultTree"], artifact
        assert artifact["execution"]["stdout"]["data"] == change + "\n", artifact
        events = get(api + task_path + f"/events?after={waiting_cursor}")["events"]
        assert sum(event["phase"] == "queued" for event in events) == 1, events
        assert events[-1]["state"] == "succeeded", events

    with subtest("Restore the same private Pi history for a different issue on the project"):
        restart_with_backend("pi")
        assert get(api + task_path)["operatorTurns"] == result["operatorTurns"]
        headers = project_headers("c" * 64)
        next_outcome = "Decide whether the stylesheet also needs a print rule."
        next_issue = create_issue("Choose a print rule", next_outcome, "Preserve the accepted screen rule.")
        assert next_issue != issue
        next_request = {
            "requestId": next_request_id, "project": "workspace-pi-fixture", "issueId": next_issue,
            "outcome": next_outcome, "constraints": ["Keep the accepted screen color intact."],
            "criteria": ["Confirm the intended print color before changing the stylesheet."],
        }
        next_accepted = post("/v1/tasks", next_request)
        assert "/v1/tasks/" + next_accepted["id"] == next_task_path, next_accepted
        next_waiting = task_terminal(next_task_path, "waiting", "succeeded", "failed", "cancelled")
        assert next_waiting["state"] == "waiting", next_waiting
        assert next_waiting["issueId"] == next_issue and next_waiting["revision"] == result["commitSha"], next_waiting
        assert next_waiting["operatorSessionId"] == result["operatorSessionId"], next_waiting
        assert next_waiting["question"]["question"] == "Which color should the fixture print rule use?", next_waiting
        assert git("rev-parse", "HEAD") == result["commitSha"] and git("status", "--porcelain") == ""
        operator_session = get(api + operator_session_path)
        original_decisions = [turn["decision"] for turn in operator_session["turns"] if turn["taskId"] == result["id"]]
        assert original_decisions == [ask_decision, delegate_decision], operator_session
        for path in [next_task_path, next_task_path + "/events", operator_session_path]:
            assert memory_marker not in json.dumps(get(api + path)), path

        def billed(_last):
            billing = get(fixture + "/fixture/audit")["billing"]
            return bool(billing) and all(entry["settled"] for entry in billing.values())

        retry(billed, timeout_seconds=45)
        audit = get(fixture + "/fixture/audit")
        phases = collections.defaultdict(list)
        for row in audit["steps"]:
            phases[row["phase"]].append(row)
        assert {phase: [row["step"] for row in rows] for phase, rows in phases.items()} == {
            "operator-ask": ["read", "read", "read", "complete_project_turn", "end"],
            "operator-resume": ["read", "complete_project_turn", "end"],
            "implementation": ["read", "edit", "webfetch", "webfetch", "bash", "complete_project_turn", "end"],
            "review-correctness": ["bash", "complete_project_turn", "end"],
            "review-tests": ["bash", "complete_project_turn", "end"],
            "operator-next-issue": ["read", "complete_project_turn", "end"],
        }, audit
        assert audit["webRequests"] == [["allowed.pika.test:18443", "/tool"], ["allowed.pika.test:18443", "/bash"]], audit
        original_read_id = phases["operator-ask"][0]["callId"]
        for phase in ("operator-resume", "operator-next-issue"):
            assert {row["restoredReadId"] for row in phases[phase]} == {original_read_id}, audit
        assert len(audit["billing"]) == len(audit["steps"]), audit
        assert audit["requestsReceived"] == {"provider": len(audit["steps"]), "metering": 2 * len(audit["billing"])}, audit
        assert all(entry["scope"]["localInstance"] == instance for entry in audit["billing"].values()), audit
        requests = collections.defaultdict(set)
        for entry in audit["billing"].values():
            scope = entry["scope"]
            requests[scope["localRequestId"]].add(scope["sessionId"])
        assert {request: len(sessions) for request, sessions in requests.items()} == {request_id: 5, next_request_id: 1}, audit

    def verify_invalid_profile(digit, label):
        invalid_request_id = "central-" + digit * 32
        invalid_path = "/v1/tasks/task-" + invalid_request_id
        revision = git("rev-parse", "HEAD")
        response = post("/v1/tasks", {
            "requestId": invalid_request_id, "project": "workspace-pi-fixture", "outcome": label,
        })
        assert response["revision"] == revision, response
        failed = task_terminal(invalid_path, "waiting", "succeeded", "failed", "cancelled")
        assert failed["state"] == "failed" and failed.get("error"), failed
        assert not failed.get("implementationSessions"), failed
        assert git("rev-parse", "HEAD") == revision and git("status", "--porcelain") == ""
        assert get(fixture + "/fixture/audit") == audit

    with subtest("Reject a committed policy that widens operator tools before calling the model"):
        git("switch", "-c", "widen-tools", result["commitSha"])
        write_project_file(profile_path, role_policy.replace('tools = ["read"]', 'tools = ["read", "write"]'))
        git("add", profile_path)
        git("commit", "-qm", "Fixture tries to widen operator tools")
        verify_invalid_profile("4", "Exercise unauthorized operator write access.")

    with subtest("Reject a committed policy that widens the trusted resource ceiling before calling the model"):
        git("switch", "-c", "widen-resources", result["commitSha"])
        write_project_file(profile_path, role_policy.replace("cpuPercent = 50", "cpuPercent = 76"))
        git("add", profile_path)
        git("commit", "-qm", "Fixture exceeds the trusted CPU limit")
        verify_invalid_profile("5", "Exercise a CPU limit above the trusted ceiling.")

    with subtest("Reject a committed policy that widens the trusted web origins before calling the model"):
        git("switch", "-c", "widen-web-origins", result["commitSha"])
        write_project_file(profile_path, role_policy.replace(
            'webOrigins = ["https://allowed.pika.test:18443"]',
            'webOrigins = ["https://allowed.pika.test:18443", "https://outside.pika.test:18443"]',
        ))
        git("add", profile_path)
        git("commit", "-qm", "Fixture adds an origin outside the trusted ceiling")
        verify_invalid_profile("7", "Exercise a web origin outside the trusted ceiling.")

    with subtest("Reject a committed policy that adds a toolchain outside the trusted role grant"):
        git("switch", "-c", "widen-toolchains", result["commitSha"])
        write_project_file(profile_path, role_policy.replace(
            'toolchains = ["fixture-allowed"]', 'toolchains = ["fixture-allowed", "fixture-ungranted"]',
        ))
        git("add", profile_path)
        git("commit", "-qm", "Fixture adds a toolchain outside the trusted ceiling")
        verify_invalid_profile("2", "Exercise a toolchain outside the trusted ceiling.")

    with subtest("Reject a committed toolchain policy without an effective Bash tool"):
        git("switch", "-c", "toolchains-without-bash", result["commitSha"])
        write_project_file(profile_path, role_policy.replace(
            'tools = ["read", "edit", "bash", "webfetch"]', 'tools = ["read", "edit", "webfetch"]',
        ))
        git("add", profile_path)
        git("commit", "-qm", "Fixture selects a toolchain without Bash")
        verify_invalid_profile("3", "Exercise an active toolchain with Bash removed.")

    with subtest("Reject a tracked symlink as a selected skill before calling the model"):
        git("switch", "-c", "symlink-skill", result["commitSha"])
        write_project_file(".pika-pi/skills/alternate/SKILL.md", selected_skill)
        workspace.succeed(shlex.join(["runuser", "-u", "pika-workspace", "--", "ln", "-sfn",
                                      "../alternate/SKILL.md", checkout + "/" + selected_skill_file]))
        git("add", selected_skill_file, ".pika-pi/skills/alternate/SKILL.md")
        git("commit", "-qm", "Fixture replaces the selected skill with a symlink")
        assert git("ls-tree", "HEAD", selected_skill_file).startswith("120000 blob ")
        verify_invalid_profile("6", "Exercise a selected skill tracked as a symlink.")
  '';
}
