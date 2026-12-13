{ lapspan, pkgs }:
let
  inherit (pkgs) lib;
  revision = "0123456789abcdef0123456789abcdef01234567";
  digest = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  repository = {
    archiveFile = "/srv/lapspan-research/source.json";
    sha256 = digest;
    build = [ "${pkgs.nodejs_24}/bin/node" "build.mjs" ];
    test = [ "${pkgs.nodejs_24}/bin/node" "test.mjs" ];
  };
  document = {
    url = "https://docs.example.org/release.txt";
    sha256 = digest;
  };
  evaluate = overrides: (import (pkgs.path + "/nixos/lib/eval-config.nix") {
    inherit pkgs;
    system = pkgs.stdenv.hostPlatform.system;
    modules = [
      lapspan.nixosModules.device
      {
        system.stateVersion = "26.05";
        services.lapspan.device = {
          enable = true;
          centralUrl = "https://central.example.org";
          enrollmentTokenFile = "/run/secrets/enrollment-token";
          piResearchProfiles = [ "propose" "trial" ];
          researchModels = {
            defaultModel = "research-base";
            models = [
              { configFile = "/etc/lapspan/research-base.json"; tokenFile = "/run/secrets/research-base-token"; }
              { configFile = "/etc/lapspan/research-candidate.json"; subscription = true; }
            ];
          };
          researchProjects.fixture = {
            repositories.${revision} = repository;
            documents = [ document ];
          };
        };
      }
      overrides
    ];
  }).config;
  valid = evaluate {};
  validScoring = evaluate {
    services.lapspan.device = {
      piResearchProfiles = lib.mkForce [ "seal" "score" ];
      researchProjects = lib.mkForce {};
    };
  };
  validReview = evaluate {
    services.lapspan.device = {
      piResearchProfiles = lib.mkForce [ "review" "decide" ];
      researchProjects = lib.mkForce {};
    };
  };
  mixed = evaluate {
    services.lapspan.device.piResearchProfiles = lib.mkForce [ "propose" "trial" "score" ];
  };
  noResearchModels = evaluate {
    services.lapspan.device.researchModels = lib.mkForce null;
  };
  unbounded = evaluate {
    services.lapspan.device.profiles.research-trial.resources.maxProcesses = lib.mkForce null;
  };
  unpinnedCheckout = evaluate {
    services.lapspan.device.researchProjects.fixture.repositories = lib.mkForce { HEAD = repository; };
  };
  tooManyPins = evaluate {
    services.lapspan.device.researchProjects.fixture.documents = lib.mkForce
      (builtins.genList (index: {
        url = "https://docs.example.org/${toString index}";
        sha256 = builtins.hashString "sha256" (toString index);
      }) 23);
  };
  doubleAuth = evaluate {
    services.lapspan.device.researchModels.models = lib.mkForce [{
      configFile = "/etc/lapspan/research-candidate.json";
      subscription = true;
      tokenFile = "/run/secrets/research-candidate-token";
    }];
  };
  accepted = config: !(lib.any (item: !item.assertion &&
    (lib.hasPrefix "Device " item.message || lib.hasPrefix "services.lapspan.device." item.message))
    config.assertions);
  service = valid.systemd.services.lapspan-device;
  profileFiles = map (config: config.systemd.services.lapspan-device.environment.LAPSPAN_DEVICE_PROFILES_FILE)
    [ valid validScoring validReview ];
in
assert accepted valid;
assert accepted validScoring;
assert accepted validReview;
assert !(accepted mixed);
assert !(accepted noResearchModels);
assert !(accepted unbounded);
assert !(accepted unpinnedCheckout);
assert !(accepted tooManyPins);
assert !(accepted doubleAuth);
assert !(validScoring.systemd.services.lapspan-device.environment ? LAPSPAN_DEVICE_RESEARCH_PROJECTS_FILE);
assert builtins.elem pkgs.bash valid.services.lapspan.device.profiles.research-trial.runtimePackages;
assert !(builtins.elem pkgs.bash valid.services.lapspan.device.profiles.research-propose.runtimePackages);
assert service.serviceConfig.Delegate == "cpu memory pids";
assert service.serviceConfig.LoadCredential == [
  "enrollment-token:/run/secrets/enrollment-token"
  "research-model-0:/run/secrets/research-base-token"
];
pkgs.runCommand "lapspan-device-research-profiles" { nativeBuildInputs = [ pkgs.jq ]; } ''
  jq -es '
    add | (keys == ["research-decide", "research-propose", "research-review", "research-score", "research-seal", "research-trial"]) and
    all(to_entries[];
      .key == ("research-" + .value.researchStage) and
      .value.argv == ["${lib.getExe lapspan.packages.${pkgs.stdenv.hostPlatform.system}.research-runtime}", .value.researchStage] and
      .value.modelBroker == true and
      .value.timeoutMs == 900000 and
      .value.resources == {cpuPercent: 100, memoryBytes: 8589934592, maxProcesses: 128})
  ' ${lib.escapeShellArgs profileFiles}
  jq -e '
    .defaultModel == "research-base" and
    .models == [
      {configFile: "/etc/lapspan/research-base.json", tokenFile: "/run/credentials/lapspan-device.service/research-model-0"},
      {configFile: "/etc/lapspan/research-candidate.json", subscriptionDir: "/var/lib/lapspan-device/research-subscription"}
    ]
  ' ${service.environment.LAPSPAN_DEVICE_RESEARCH_MODELS_FILE}
  jq -e --argjson expected ${lib.escapeShellArg (builtins.toJSON {
    fixture = { repositories.${revision} = repository; documents = [ document ]; };
  })} '. == $expected' ${service.environment.LAPSPAN_DEVICE_RESEARCH_PROJECTS_FILE}
  touch "$out"
''
