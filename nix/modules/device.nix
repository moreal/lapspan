{ optionPath, unitName }:
{ config, lib, pkgs, ... }:
let
  cfg = lib.getAttrFromPath optionPath config;
  optionLabel = lib.concatStringsSep "." optionPath;
  research = import ../profiles/research.nix;
  researchStages = lib.mapAttrsToList (_: profile: profile.researchStage) cfg.profiles;
  hasResearchTrial = builtins.elem "trial" researchStages;
  statePath = "/var/lib/${cfg.stateDirectory}";
  subscriptionPath = "${statePath}/subscription";
  researchSubscriptionPath = "${statePath}/research-subscription";
  limitsFor = profile: lib.filterAttrs (_: value: value != null) profile.resources;
  controllers = lib.filter (controller: lib.any
    (profile: profile.resources.${controller.limit} != null)
    (lib.attrValues cfg.profiles)) [
    { name = "cpu"; limit = "cpuPercent"; }
    { name = "memory"; limit = "memoryBytes"; }
    { name = "pids"; limit = "maxProcesses"; }
  ];
  delegatedControllers = map (controller: controller.name) controllers;
  daemon = "${cfg.package}/bin/lapspan-device";
  boundedDaemon = pkgs.writeShellScript "lapspan-device-delegated" (builtins.readFile ../device-delegated.sh);
  delegate = lib.concatStringsSep " " delegatedControllers;
  validToolchainCapability = label: builtins.stringLength label <= 64
    && builtins.match "toolchain[.][a-z0-9][a-z0-9_-]*([.][a-z0-9][a-z0-9_-]*)*" label != null;
  profilesFile = pkgs.writeText "lapspan-device-profiles.json" (builtins.toJSON (lib.mapAttrs (_: profile: {
    inherit (profile) argv timeoutMs modelBroker deviceTimings;
    runtimePathsFile = "${pkgs.closureInfo { rootPaths = profile.runtimePackages; }}/store-paths";
  } // lib.optionalAttrs (limitsFor profile != {}) {
    resources = limitsFor profile;
  } // lib.optionalAttrs (profile.capabilities != []) {
    inherit (profile) capabilities;
  } // lib.optionalAttrs profile.runtimeCheckpoint {
    inherit (profile) runtimeCheckpoint;
  } // lib.optionalAttrs profile.implementationGroupPlan {
    inherit (profile) implementationGroupPlan;
  } // lib.optionalAttrs profile.reviewSession {
    inherit (profile) reviewSession;
  } // lib.optionalAttrs profile.reviewWait {
    inherit (profile) reviewWait;
  } // lib.optionalAttrs profile.reviewTranscript {
    inherit (profile) reviewTranscript;
  } // lib.optionalAttrs profile.reviewSnapshotOnly {
    inherit (profile) reviewSnapshotOnly;
  } // lib.optionalAttrs profile.reviewGroundedSynthesis {
    inherit (profile) reviewGroundedSynthesis;
  } // lib.optionalAttrs (profile.researchStage != null) {
    inherit (profile) researchStage;
  }) cfg.profiles));
  modelEnvironment = lib.optionalAttrs (cfg.modelConfigFile != null) {
    LAPSPAN_DEVICE_MODEL_CONFIG_FILE = cfg.modelConfigFile;
  } // lib.optionalAttrs cfg.modelSubscription {
    LAPSPAN_DEVICE_SUBSCRIPTION_DIR = subscriptionPath;
  };
  modelCredentials = lib.optional (cfg.modelTokenFile != null) "model-token:${cfg.modelTokenFile}";
  researchModels = lib.imap0 (index: model: model // {
    credential = "research-model-${toString index}";
  }) (if cfg.researchModels == null then [] else cfg.researchModels.models);
  researchCredentials = map (model: "${model.credential}:${model.tokenFile}")
    (lib.filter (model: model.tokenFile != null) researchModels);
  researchModelIndex = pkgs.writeText "lapspan-device-research-models.json" (builtins.toJSON {
    inherit (cfg.researchModels) defaultModel;
    models = map (model: {
      inherit (model) configFile;
    } // (if model.subscription then {
      subscriptionDir = researchSubscriptionPath;
    } else {
      tokenFile = "/run/credentials/${unitName}.service/${model.credential}";
    })) researchModels;
  });
  researchProjectIndex = pkgs.writeText "lapspan-device-research-projects.json" (builtins.toJSON cfg.researchProjects);
  researchPins = lib.concatMap (project: builtins.attrValues project.repositories ++ project.documents)
    (builtins.attrValues cfg.researchProjects);
  runtimeSecretPath = path: lib.hasPrefix "/" path && !(lib.hasPrefix "/nix/store/" path);
  validProject = name: name != "." && name != ".."
    && builtins.match "[A-Za-z0-9_.-]{1,128}" name != null;
  validCommit = value: builtins.match "([a-f0-9]{40}|[a-f0-9]{64})" value != null;
  researchDigest = lib.types.strMatching "[a-f0-9]{64}";
  researchCommand = lib.types.nonEmptyListOf lib.types.str;
  validResearchCommand = argv: lib.hasPrefix "/nix/store/" (builtins.head argv)
    && builtins.length argv <= 32 && lib.all
      (argument: builtins.stringLength argument <= 2048 && builtins.match ".*[[:cntrl:]].*" argument == null)
      argv;
in
{
  options = lib.setAttrByPath optionPath {
    enable = lib.mkEnableOption "the lapspan Device daemon";
    enrollmentOnly = lib.mkEnableOption "Device enrollment without starting workers";
    package = lib.mkOption {
      type = lib.types.package;
      description = "Package containing bin/lapspan-device and its Linux execution backend.";
    };
    centralUrl = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "https://lapspan.example.org";
      description = "HTTPS URL of the central service.";
    };
    deviceId = lib.mkOption {
      type = lib.types.nonEmptyStr;
      default = config.networking.hostName;
      description = "Stable identifier for this Device.";
    };
    capacity = lib.mkOption {
      type = lib.types.ints.between 1 256;
      default = 1;
      description = "Maximum concurrent attempts on this Device.";
    };
    stateDirectory = lib.mkOption {
      type = lib.types.strMatching "[A-Za-z0-9_-][A-Za-z0-9._-]*";
      default = unitName;
      description = "Name of the systemd state directory under /var/lib containing Device identity and subscription credentials.";
    };
    enrollmentTokenFile = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "/run/secrets/lapspan-enrollment-token";
      description = "Absolute runtime path to the Device enrollment token.";
    };
    modelConfigFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Optional JSON configuration for the Device's model broker.";
    };
    modelTokenFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Absolute runtime path to the Device model provider token.";
    };
    modelSubscription = lib.mkEnableOption "the Device's private Pi ChatGPT subscription sign-in for review models";
    researchModels = lib.mkOption {
      type = lib.types.nullOr (lib.types.submodule {
        options = {
          defaultModel = lib.mkOption {
            type = lib.types.nonEmptyStr;
            description = "ID of the default model in the dedicated research model pool.";
          };
          models = lib.mkOption {
            type = lib.types.addCheck (lib.types.nonEmptyListOf (lib.types.submodule {
              options = {
                configFile = lib.mkOption {
                  type = lib.types.nonEmptyStr;
                  description = "Absolute path to a Device Responses model broker JSON configuration.";
                };
                tokenFile = lib.mkOption {
                  type = lib.types.nullOr lib.types.nonEmptyStr;
                  default = null;
                  description = "Absolute runtime path to the research-only provider key outside the Nix store.";
                };
                subscription = lib.mkEnableOption "Pi Codex credentials from the Device's private research subscription directory";
              };
            })) (models: builtins.length models <= research.maxModelAndPinCapabilities);
            description = "Up to 24 Responses models reserved for research, authenticated with API keys or a private Pi Codex subscription.";
          };
        };
      });
      default = null;
      description = "Dedicated metered model pool for research stages.";
    };
    researchProjects = lib.mkOption {
      default = {};
      description = "Frozen Git archives and digest-pinned HTTPS documents available to research trials, keyed by project ID.";
      type = lib.types.attrsOf (lib.types.submodule {
        options = {
          repositories = lib.mkOption {
            default = {};
            description = "Trusted frozen repository inputs keyed by full Git commit ID.";
            type = lib.types.attrsOf (lib.types.submodule {
              options = {
                archiveFile = lib.mkOption {
                  type = lib.types.strMatching "/.+";
                  description = "Absolute path to the frozen Git snapshot JSON readable by the Device service.";
                };
                sha256 = lib.mkOption { type = researchDigest; description = "SHA-256 digest of the frozen archive bytes."; };
                build = lib.mkOption { type = researchCommand; description = "Fixed build command argv with an executable in the trial closure."; };
                test = lib.mkOption { type = researchCommand; description = "Fixed test command argv with an executable in the trial closure."; };
              };
            });
          };
          documents = lib.mkOption {
            default = [];
            description = "Exact HTTPS documents the Device may fetch for this project.";
            type = lib.types.listOf (lib.types.submodule {
              options = {
                url = lib.mkOption {
                  type = lib.types.strMatching "https://[^@/?#[:space:]]+/[^?#[:space:]]*";
                  description = "Canonical HTTPS URL with a path and without credentials, query, or fragment.";
                };
                sha256 = lib.mkOption { type = researchDigest; description = "SHA-256 digest of the expected UTF-8 response body."; };
              };
            });
          };
        };
      });
    };
    profiles = lib.mkOption {
      type = lib.types.attrsOf (lib.types.submodule {
        options = {
          argv = lib.mkOption {
            type = lib.types.nonEmptyListOf lib.types.str;
            description = "Trusted command and fixed arguments for this sandbox profile.";
          };
          runtimePackages = lib.mkOption {
            type = lib.types.nonEmptyListOf lib.types.package;
            description = "Nix packages whose closures are made visible inside the sandbox.";
          };
          timeoutMs = lib.mkOption {
            type = lib.types.ints.between 1 3600000;
            default = 120000;
            description = "Maximum duration of each attempt in milliseconds.";
          };
          capabilities = lib.mkOption {
            type = lib.types.listOf lib.types.str;
            default = [];
            example = [ "toolchain.rust" "toolchain.node" ];
            description = "Extra toolchain capability labels advertised for this sandbox profile.";
          };
          resources = {
            cpuPercent = lib.mkOption {
              type = lib.types.nullOr (lib.types.ints.between 1 6400);
              default = null;
              description = "Maximum CPU time for each attempt as a percentage of one logical CPU.";
            };
            memoryBytes = lib.mkOption {
              type = lib.types.nullOr (lib.types.ints.between 1 9007199254740991);
              default = null;
              description = "Maximum memory in bytes for each attempt. Swap is disabled when this is set.";
            };
            maxProcesses = lib.mkOption {
              type = lib.types.nullOr (lib.types.ints.between 1 65535);
              default = null;
              description = "Maximum number of tasks, including processes and threads, for each attempt.";
            };
          };
          modelBroker = lib.mkOption {
            type = lib.types.bool;
            default = false;
            description = "Connect this profile to the Device's metered model pipe.";
          };
          researchStage = lib.mkOption {
            type = lib.types.nullOr (lib.types.enum research.stages);
            default = null;
            description = "Research stage served by this dedicated Linux sandbox profile.";
          };
          runtimeCheckpoint = lib.mkOption {
            type = lib.types.bool;
            default = false;
            description = "Enable the runtime checkpoint pipe for jobs that require it.";
          };
          implementationGroupPlan = lib.mkEnableOption "implementation group planning through the metered model pipe";
          reviewSession = lib.mkOption {
            type = lib.types.bool;
            default = false;
            description = "Enable cross-Device Pi review sessions through the metered model pipe.";
          };
          reviewWait = lib.mkEnableOption "durable review waits for this Pi review session runtime";
          reviewTranscript = lib.mkEnableOption "private reviewer transcript recording through the metered model pipe";
          reviewSnapshotOnly = lib.mkEnableOption "review of a pinned source snapshot without a patch";
          reviewGroundedSynthesis = lib.mkEnableOption "review synthesis grounded in declared reviewer evidence";
          deviceTimings = lib.mkOption {
            type = lib.types.bool;
            default = false;
            description = "Include Device input and workspace timings in attempt results.";
          };
        };
      });
      default = {};
      description = "Sandbox profiles available on this Device, keyed by the Central profile ID.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = lib.hasPrefix "https://" cfg.centralUrl && cfg.centralUrl != "https://";
        message = "${optionLabel}.centralUrl must be an HTTPS URL.";
      }
      {
        assertion = runtimeSecretPath cfg.enrollmentTokenFile;
        message = "${optionLabel}.enrollmentTokenFile must be an absolute runtime path outside the Nix store.";
      }
      {
        assertion = cfg.enrollmentOnly || cfg.profiles != {};
        message = "${optionLabel}.profiles must define at least one sandbox profile.";
      }
      {
        assertion = (cfg.modelConfigFile == null && cfg.modelTokenFile == null && !cfg.modelSubscription
          || cfg.modelConfigFile != null && ((cfg.modelTokenFile != null) != cfg.modelSubscription))
          && (cfg.modelConfigFile == null || lib.hasPrefix "/" cfg.modelConfigFile)
          && (cfg.modelTokenFile == null || runtimeSecretPath cfg.modelTokenFile);
        message = "Device model configuration requires exactly one of modelTokenFile or modelSubscription.";
      }
      {
        assertion = cfg.enrollmentOnly || cfg.modelConfigFile != null || !(lib.any
          (profile: profile.modelBroker && profile.researchStage == null) (lib.attrValues cfg.profiles));
        message = "Device profiles using the model broker require modelConfigFile.";
      }
      {
        assertion = cfg.enrollmentOnly || cfg.researchModels != null || lib.all (stage: stage == null) researchStages;
        message = "Device research profiles require researchModels.";
      }
      {
        assertion = builtins.length (lib.filter
          (cohort: lib.any (stage: builtins.elem stage cohort) researchStages) research.cohorts) <= 1;
        message = "Device research profiles must select one independent role: propose and trial, seal and score, or review and decide.";
      }
      {
        assertion = lib.all (model: lib.hasPrefix "/" model.configFile
          && ((model.tokenFile != null) != model.subscription)
          && (model.tokenFile == null || (runtimeSecretPath model.tokenFile
            && model.tokenFile != cfg.modelTokenFile && model.tokenFile != cfg.enrollmentTokenFile))) researchModels;
        message = "Device research model configurations must be absolute paths and require either a private subscription or a dedicated provider key outside the Nix store.";
      }
      {
        assertion = cfg.researchProjects == {} || (hasResearchTrial && lib.all validProject (builtins.attrNames cfg.researchProjects));
        message = "Device researchProjects requires the trial profile and must be keyed by valid project IDs.";
      }
      {
        assertion = lib.all (project:
          lib.all validCommit (builtins.attrNames project.repositories)
          && lib.all (repository: validResearchCommand repository.build && validResearchCommand repository.test)
            (builtins.attrValues project.repositories)) (builtins.attrValues cfg.researchProjects);
        message = "Device research repositories require full lowercase Git commit IDs and bounded build and test argv with Nix store executables.";
      }
      {
        assertion = builtins.length researchModels + builtins.length researchPins <= research.maxModelAndPinCapabilities;
        message = "Device research model IDs and project pins may occupy at most ${toString research.maxModelAndPinCapabilities} capability slots combined.";
      }
    ] ++ lib.mapAttrsToList (name: profile: {
      assertion = lib.all validToolchainCapability profile.capabilities
        && builtins.length (lib.unique profile.capabilities) == builtins.length profile.capabilities
        && builtins.length profile.capabilities + builtins.length (builtins.attrNames (limitsFor profile))
          + (if profile.modelBroker || profile.runtimeCheckpoint then 2 else 1)
          + (if profile.implementationGroupPlan then 1 else 0)
          + (if profile.reviewSession then 1 else 0)
          + (if profile.reviewWait then 1 else 0)
          + (if profile.reviewTranscript then 1 else 0)
          + (if profile.reviewSnapshotOnly then 1 else 0)
          + (if profile.reviewGroundedSynthesis then 1 else 0) <= 32;
      message = "Device profile ${name} must use unique toolchain.* capability labels and declare at most 32 total capabilities including its built-ins.";
    }) cfg.profiles ++ lib.mapAttrsToList (name: profile: {
      assertion = !(profile.modelBroker && profile.runtimeCheckpoint);
      message = "Device profile ${name} must choose either the model broker or the runtime checkpoint pipe.";
    }) cfg.profiles ++ lib.mapAttrsToList (name: profile: {
      assertion = !profile.implementationGroupPlan || profile.modelBroker;
      message = "Device profile ${name} must enable the model broker to plan implementation groups.";
    }) cfg.profiles ++ lib.mapAttrsToList (name: profile: {
      assertion = !profile.reviewSession || profile.modelBroker;
      message = "Device profile ${name} must enable the model broker to continue Pi review sessions.";
    }) cfg.profiles ++ lib.mapAttrsToList (name: profile: {
      assertion = !profile.reviewWait || profile.reviewSession;
      message = "Device profile ${name} must enable Pi review sessions to support durable review waits.";
    }) cfg.profiles ++ lib.mapAttrsToList (name: profile: {
      assertion = !profile.reviewTranscript || (profile.modelBroker && !profile.reviewSession);
      message = "Device profile ${name} must use the model broker in reviewer mode to record transcripts.";
    }) cfg.profiles ++ lib.mapAttrsToList (name: profile: {
      assertion = if profile.researchStage == null then !lib.hasPrefix "research-" name
        else name == "research-${profile.researchStage}"
          && pkgs.stdenv.hostPlatform.isLinux
          && builtins.length profile.argv == 2
          && builtins.elemAt profile.argv 1 == profile.researchStage
          && builtins.length (builtins.attrNames (limitsFor profile)) == 3
          && profile.modelBroker && profile.capabilities == []
          && !profile.runtimeCheckpoint && !profile.implementationGroupPlan
          && !profile.reviewSession && !profile.reviewWait && !profile.reviewTranscript
          && !profile.reviewSnapshotOnly && !profile.reviewGroundedSynthesis;
      message = "Device profile ${name} must pair its research stage with its fixed worker command, dedicated model broker, and all three Linux resource limits.";
    }) cfg.profiles;

    users.groups.${unitName} = {};
    users.users.${unitName} = {
      isSystemUser = true;
      group = unitName;
    };

    systemd.services.${unitName} = {
      description = "lapspan Device daemon";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" ];
      after = [ "network-online.target" ];

      environment = {
        NODE_EXTRA_CA_CERTS = "/etc/ssl/certs/ca-certificates.crt";
        LAPSPAN_CENTRAL_URL = cfg.centralUrl;
        LAPSPAN_DEVICE_ID = cfg.deviceId;
        LAPSPAN_DEVICE_CAPACITY = toString cfg.capacity;
      } // lib.optionalAttrs (!cfg.enrollmentOnly) {
        LAPSPAN_DEVICE_PROFILES_FILE = toString profilesFile;
      } // lib.optionalAttrs (!cfg.enrollmentOnly) modelEnvironment
        // lib.optionalAttrs (!cfg.enrollmentOnly && cfg.researchModels != null) {
          LAPSPAN_DEVICE_RESEARCH_MODELS_FILE = toString researchModelIndex;
        }
        // lib.optionalAttrs (!cfg.enrollmentOnly && cfg.researchProjects != {}) {
          LAPSPAN_DEVICE_RESEARCH_PROJECTS_FILE = toString researchProjectIndex;
        };

      serviceConfig = {
        ExecStart = if cfg.enrollmentOnly then "${daemon} --enroll-only"
          else if delegatedControllers == [] then daemon else "${boundedDaemon} ${daemon} ${delegate}";
        User = unitName;
        Group = unitName;
        NoNewPrivileges = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        StateDirectory = cfg.stateDirectory;
        StateDirectoryMode = "0700";
        LoadCredential = [ "enrollment-token:${cfg.enrollmentTokenFile}" ]
          ++ lib.optionals (!cfg.enrollmentOnly) (modelCredentials ++ researchCredentials);
        Restart = "on-failure";
        RestartSec = "5s";
        UMask = "0077";
      } // lib.optionalAttrs cfg.enrollmentOnly {
        Type = "oneshot";
        RemainAfterExit = true;
      } // lib.optionalAttrs (!cfg.enrollmentOnly && delegatedControllers != []) {
        Delegate = delegate;
        DelegateSubgroup = "daemon";
      };
    };

    systemd.services."${unitName}-model-check" = lib.mkIf (cfg.modelConfigFile != null) {
      description = "Check the lapspan Device model provider";
      environment = {
        NODE_EXTRA_CA_CERTS = "/etc/ssl/certs/ca-certificates.crt";
        LAPSPAN_CENTRAL_URL = cfg.centralUrl;
        LAPSPAN_DEVICE_ID = cfg.deviceId;
        STATE_DIRECTORY = statePath;
      } // modelEnvironment;
      serviceConfig = {
        Type = "oneshot";
        ExecStart = "${daemon} --check-model";
        User = unitName;
        Group = unitName;
        LoadCredential = modelCredentials;
        NoNewPrivileges = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        TimeoutStartSec = "20s";
      } // lib.optionalAttrs cfg.modelSubscription {
        ReadWritePaths = [ "-${subscriptionPath}" ];
      };
    };
  };
}
