{ lapspan, pkgs }:
let
  inherit (pkgs) lib;
  roles = {
    proposer = [ "propose" "trial" ];
    evaluator = [ "score" "seal" ];
    reviewer = [ "decide" "review" ];
  };
  names = builtins.attrNames roles;
  unitName = role: "lapspan-research-${role}";
  enrollment = role: "/run/secrets/research-${role}-enrollment";
  modelToken = role: "/run/secrets/research-${role}-model";
  evaluateFleet = modules: (import (pkgs.path + "/nixos/lib/eval-config.nix") {
    inherit pkgs;
    system = pkgs.stdenv.hostPlatform.system;
    modules = [
      lapspan.nixosModules.research-fleet
      {
        system.stateVersion = "26.05";
        networking.hostName = "lab";
        services.lapspan.researchFleet = {
          enable = true;
          centralUrl = "https://central.example.org";
          workers = lib.genAttrs names (role: {
            enrollmentTokenFile = enrollment role;
            researchModels = {
              defaultModel = "fixture";
              models = [{
                configFile = "/etc/research-model.json";
                tokenFile = modelToken role;
              }];
            };
          });
        };
      }
    ] ++ modules;
  }).config;
  evaluate = overrides: evaluateFleet [
    lapspan.nixosModules.device
    {
      services.lapspan.device = {
        enable = true;
        enrollmentOnly = true;
        centralUrl = "https://central.example.org";
        deviceId = "legacy";
        enrollmentTokenFile = "/run/secrets/legacy-enrollment";
      };
    }
    overrides
  ];
  standalone = evaluateFleet [];
  valid = evaluate {};
  fleetFailure = config: lib.any (item: !item.assertion
    && lib.hasPrefix "Lapspan Research fleet" item.message) config.assertions;
  validDeviceAssertions = config: lib.all (item: item.assertion
    || !(lib.hasPrefix "Device " item.message
      || lib.hasPrefix "services.lapspan.device." item.message)) config.assertions;
  rejected = overrides: fleetFailure (evaluate { services.lapspan.researchFleet.workers = overrides; });
  services = map (role: valid.systemd.services.${unitName role}) names;
  profileFiles = map (service: service.environment.LAPSPAN_DEVICE_PROFILES_FILE) services;
  modelFiles = map (service: service.environment.LAPSPAN_DEVICE_RESEARCH_MODELS_FILE) services;
  piModel = {
    auth = "pi-codex";
    endpoint = "https://chatgpt.com/backend-api/codex/responses";
    provider = "openai-codex";
    id = "fixture";
    version = "fixture-rate";
    contextWindow = 64000;
    maxTokens = 4096;
    allowedProjects = [ "fixture" ];
  };
  sample = import ../research-fleet.example.nix {
    inherit lib pkgs;
    inputs = { inherit lapspan; };
    name = "lab";
    config.sops.secrets = lib.genAttrs (map (role: "${unitName role}-enrollment") names)
      (name: { path = "/run/secrets/${name}"; });
    host.lapspanResearchFleet = {
      centralUrl = "https://central.example.org";
      workers = lib.genAttrs names (_: { defaultModel = piModel.id; models = [ piModel ]; });
    };
  };
  subscription = evaluate {
    services.lapspan.researchFleet.workers = lib.mapAttrs (_: worker: {
      enrollmentTokenFile = lib.mkForce worker.enrollmentTokenFile;
      researchModels.models = lib.mkForce worker.researchModels.models;
    }) sample.services.lapspan.researchFleet.workers;
  };
  subscriptionServices = map (role: subscription.systemd.services.${unitName role}) names;
  subscriptionModelFiles = map (service: service.environment.LAPSPAN_DEVICE_RESEARCH_MODELS_FILE) subscriptionServices;
  sampleBrokerFiles = map
    (role: (builtins.head sample.services.lapspan.researchFleet.workers.${role}.researchModels.models).configFile)
    names;
  validRole = role: let
    unit = unitName role;
    service = valid.systemd.services.${unit};
    device = valid.services.lapspan.researchFleet.workers.${role};
    user = valid.users.users.${unit};
  in
    user.isSystemUser && user.group == unit && builtins.hasAttr unit valid.users.groups
    && service.serviceConfig.User == unit && service.serviceConfig.Group == unit
    && service.serviceConfig.StateDirectory == unit
    && service.serviceConfig.StateDirectoryMode == "0700"
    && service.serviceConfig.UMask == "0077"
    && service.serviceConfig.NoNewPrivileges
    && service.serviceConfig.ProtectSystem == "strict"
    && service.serviceConfig.Delegate == "cpu memory pids"
    && service.serviceConfig.LoadCredential == [
      "enrollment-token:${enrollment role}"
      "research-model-0:${modelToken role}"
    ]
    && service.environment.LAPSPAN_CENTRAL_URL == "https://central.example.org"
    && service.environment.LAPSPAN_DEVICE_ID == "lab-research-${role}"
    && builtins.attrNames device.profiles == map (stage: "research-${stage}") roles.${role};
  disabled = evaluate { services.lapspan.researchFleet.enable = lib.mkForce false; };
in
assert !(fleetFailure valid);
assert !(fleetFailure standalone);
assert !(builtins.hasAttr "lapspan-device" standalone.systemd.services);
assert validDeviceAssertions valid;
assert lib.all validRole names;
assert !(fleetFailure subscription);
assert validDeviceAssertions subscription;
assert builtins.attrNames sample.sops.secrets == map (role: "${unitName role}-enrollment") names;
assert map (service: service.serviceConfig.LoadCredential) subscriptionServices
  == map (role: [ "enrollment-token:/run/secrets/${unitName role}-enrollment" ]) names;
assert lib.all (role: !(builtins.hasAttr (unitName role) disabled.systemd.services)) names;
assert valid.systemd.services.lapspan-device.serviceConfig.User == "lapspan-device";
assert valid.systemd.services.lapspan-device.environment.LAPSPAN_DEVICE_ID == "legacy";
assert rejected {
  reviewer.deviceId = "lab-research-evaluator";
};
assert rejected {
  reviewer.deviceId = "legacy";
};
assert rejected {
  reviewer.stateDirectory = "lapspan-research-proposer";
};
assert rejected {
  evaluator.enrollmentTokenFile = lib.mkForce (enrollment "proposer");
};
assert rejected {
  evaluator.enrollmentTokenFile = lib.mkForce "/run/secrets/legacy-enrollment";
};
assert rejected {
  evaluator.researchModels.models = lib.mkForce [{
    configFile = "/etc/research-model.json";
    tokenFile = modelToken "reviewer";
  }];
};
assert rejected {
  reviewer.piResearchProfiles = lib.mkForce [ "propose" "trial" ];
};
pkgs.runCommand "lapspan-research-fleet" { nativeBuildInputs = [ pkgs.jq ]; } ''
  jq -es --argjson expected ${lib.escapeShellArg (builtins.toJSON (map (role: map (stage: "research-${stage}") roles.${role}) names))} \
    'map(keys) == $expected' ${lib.escapeShellArgs profileFiles}
  jq -es --argjson units ${lib.escapeShellArg (builtins.toJSON (map unitName names))} '
    map(.models[0].tokenFile) == ($units | map("/run/credentials/" + . + ".service/research-model-0"))
  ' ${lib.escapeShellArgs modelFiles}
  jq -es --argjson units ${lib.escapeShellArg (builtins.toJSON (map unitName names))} '
    map(.models[0]) |
    map(.subscriptionDir) == ($units | map("/var/lib/" + . + "/research-subscription"))
    and all(.[]; has("tokenFile") | not)
  ' ${lib.escapeShellArgs subscriptionModelFiles}
  jq -es --argjson expected ${lib.escapeShellArg (builtins.toJSON piModel)} 'all(.[]; . == $expected)' ${lib.escapeShellArgs sampleBrokerFiles}
  touch "$out"
''
