{
  config,
  host,
  inputs,
  lib,
  name,
  pkgs,
  ...
}:
let
  fleet = host.lapspanResearchFleet;
  roles = [ "proposer" "evaluator" "reviewer" ];
  unitName = role: "lapspan-research-${role}";
  enrollment = role: "${unitName role}-enrollment";
  secretName = role: index: "${unitName role}-model-${toString index}";
  source = ../../../../secrets/hosts + "/${name}/lapspan-research.yaml";
  subscription = model: (model.auth or "api-key") == "pi-codex";
  secret = role: key: {
    sopsFile = source;
    inherit key;
    restartUnits = [ "${unitName role}.service" ];
  };
in
{
  imports = [ inputs.lapspan.nixosModules.research-fleet ];

  sops.secrets = lib.mergeAttrsList (map (role: lib.mergeAttrsList (
    [ { ${enrollment role} = secret role "${role}_enrollment_token"; } ]
    ++ lib.imap0 (index: model: lib.optionalAttrs (!subscription model) {
      ${secretName role index} = secret role "${role}_model_${toString index}_token";
    }) fleet.workers.${role}.models
  )) roles);

  services.lapspan.researchFleet = {
    enable = true;
    inherit (fleet) centralUrl;
    workers = lib.genAttrs roles (role: let
      worker = fleet.workers.${role};
    in {
      enrollmentTokenFile = config.sops.secrets.${enrollment role}.path;
      capacity = worker.capacity or 1;
      enrollmentOnly = worker.enrollmentOnly or false;
      researchProjects = worker.researchProjects or {};
      researchModels = {
        inherit (worker) defaultModel;
        models = lib.imap0 (index: model: {
          configFile = toString (pkgs.writeText "${unitName role}-model-${toString index}.json"
            (builtins.toJSON ({
              inherit (model) endpoint provider id version contextWindow maxTokens;
              auth = model.auth or "api-key";
            } // lib.optionalAttrs (subscription model) {
              inherit (model) allowedProjects;
            })));
        } // (if subscription model then {
          subscription = true;
        } else {
          tokenFile = config.sops.secrets.${secretName role index}.path;
        })) worker.models;
      };
    } // lib.optionalAttrs (worker ? deviceId) {
      inherit (worker) deviceId;
    });
  };
}
