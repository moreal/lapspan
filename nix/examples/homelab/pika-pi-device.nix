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
  device = host.pikaPiDevice;
  model = device.model or null;
  credentials = ../../../../secrets/hosts + "/${name}/pika-pi.yaml";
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
  imports = [ inputs.pika-pi.nixosModules.device ];

  sops.secrets = {
    pika-pi-enrollment-token = {
      sopsFile = credentials;
      key = "enrollment_token";
      restartUnits = [ "pika-pi-device.service" ];
    };
  } // lib.optionalAttrs (model != null) {
    pika-pi-model-token = {
      sopsFile = credentials;
      key = "model_token";
      restartUnits = [ "pika-pi-device.service" ];
    };
  };

  services.pika-pi.device = {
    enable = true;
    inherit (device) centralUrl;
    capacity = device.capacity or 1;
    enrollmentTokenFile = config.sops.secrets.pika-pi-enrollment-token.path;
    piReviewProfiles = reviewProfiles;
    profiles = lib.genAttrs reviewProfiles (_: { inherit resources; });
  } // lib.optionalAttrs (model != null) {
    modelConfigFile = toString (pkgs.writeText "pika-pi-model.json" (builtins.toJSON {
      inherit (model) endpoint provider id version contextWindow maxTokens;
    }));
    modelTokenFile = config.sops.secrets.pika-pi-model-token.path;
  };
}
