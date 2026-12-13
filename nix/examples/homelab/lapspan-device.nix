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
  device = host.lapspanDevice;
  model = device.model or null;
  enrollmentOnly = device.enrollmentOnly or false;
  subscription = model != null && (model.auth or "api-key") == "pi-codex";
  credentials = ../../../../secrets/hosts + "/${name}/lapspan.yaml";
  reviewProfiles = [
    "orchestrator"
    "correctness"
    "tests"
  ];
  resources = {
    cpuPercent = 100;
    memoryBytes = 1024 * 1024 * 1024;
    maxProcesses = 96;
  } // (device.resources or { });
in
{
  imports = [ inputs.lapspan.nixosModules.device ];

  sops.secrets = {
    lapspan-enrollment-token = {
      sopsFile = credentials;
      key = "enrollment_token";
      restartUnits = [ "lapspan-device.service" ];
    };
  } // lib.optionalAttrs (model != null && !subscription) {
    lapspan-model-token = {
      sopsFile = credentials;
      key = "model_token";
      restartUnits = [ "lapspan-device.service" ];
    };
  };

  services.lapspan.device = {
    enable = true;
    inherit enrollmentOnly;
    inherit (device) centralUrl;
    capacity = device.capacity or 1;
    enrollmentTokenFile = config.sops.secrets.lapspan-enrollment-token.path;
    piReviewProfiles = reviewProfiles;
    profiles = lib.genAttrs reviewProfiles (_: { inherit resources; });
  } // lib.optionalAttrs (model != null) {
    modelConfigFile = toString (pkgs.writeText "lapspan-model.json" (builtins.toJSON ({
      inherit (model) endpoint provider id version contextWindow maxTokens;
    } // lib.optionalAttrs subscription {
      inherit (model) auth allowedProjects;
    })));
  } // lib.optionalAttrs subscription {
    modelSubscription = true;
  } // lib.optionalAttrs (model != null && !subscription) {
    modelTokenFile = config.sops.secrets.lapspan-model-token.path;
  };
}
