{ mkDeviceModule }:
{ config, lib, ... }:
let
  cfg = config.services.lapspan.researchFleet;
  research = import ../profiles/research.nix;
  roleLeaders = {
    proposer = "propose";
    evaluator = "seal";
    reviewer = "review";
  };
  roleStages = lib.mapAttrs (_: stage:
    lib.findFirst (builtins.elem stage) (throw "Unknown Research stage ${stage}") research.cohorts
  ) roleLeaders;
  unitName = role: "lapspan-research-${role}";
  workers = map (role: cfg.workers.${role}) (builtins.attrNames roleStages);
  legacy = config.services.lapspan.device or {};
  devices = workers ++ lib.optional (legacy.enable or false) legacy;
  distinct = values: builtins.length values == builtins.length (lib.unique values);
  credentialsFor = device: lib.unique (
    [ device.enrollmentTokenFile ]
    ++ lib.optional (device.modelTokenFile != null) device.modelTokenFile
    ++ lib.filter (path: path != null) (map (model: model.tokenFile)
      (if device.researchModels == null then [] else device.researchModels.models))
  );
in
{
  imports = lib.mapAttrsToList (role: _: mkDeviceModule {
    optionPath = [ "services" "lapspan" "researchFleet" "workers" role ];
    unitName = unitName role;
  }) roleStages;

  options.services.lapspan.researchFleet = {
    enable = lib.mkEnableOption "the three independent Lapspan Research Device services";
    centralUrl = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "https://lapspan.example.org";
      description = "HTTPS Central origin shared by the three Research Devices.";
    };
  };

  config = lib.mkMerge [
    {
      services.lapspan.researchFleet.workers = lib.mapAttrs (_: _: { inherit (cfg) enable; }) roleStages;
    }
    (lib.mkIf cfg.enable {
      services.lapspan.researchFleet.workers = lib.mapAttrs (role: stages: {
        inherit (cfg) centralUrl;
        deviceId = lib.mkDefault "${config.networking.hostName}-research-${role}";
        piResearchProfiles = stages;
      }) roleStages;

      assertions = [
        {
          assertion = distinct (map (device: device.deviceId) devices);
          message = "Lapspan Research fleet Devices must have distinct Device IDs.";
        }
        {
          assertion = distinct (map (device: device.stateDirectory) devices);
          message = "Lapspan Research fleet Devices must use distinct systemd state directories.";
        }
        {
          assertion = distinct (lib.concatMap credentialsFor devices);
          message = "Lapspan Research fleet Devices must use separate enrollment and model credential files.";
        }
      ] ++ lib.mapAttrsToList (role: stages:
        let
          worker = cfg.workers.${role};
          profiles = map (stage: "research-${stage}") stages;
        in {
          assertion = worker.enable && worker.centralUrl == cfg.centralUrl
            && worker.piReviewProfiles == [] && worker.modelConfigFile == null
            && builtins.attrNames worker.profiles == lib.sort builtins.lessThan profiles;
          message = "Lapspan Research fleet ${role} must serve only its assigned Research cohort on the shared Central.";
        }
      ) roleStages;
    })
  ];
}
