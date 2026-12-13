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
  project = host.lapspanExecutor;
  subscription = (project.model.authentication.type or "api-key") == "pi-codex";
  subscriptionDirectory = project.model.subscriptionDirectory or "/var/lib/lapspan-executor-subscription";
  polling = project.poll or true;
  credentials = ../../../../secrets/hosts + "/${name}/lapspan.yaml";
  executorToken = config.sops.secrets.lapspan-project-executor-token.path;
  gatewayConfig = pkgs.writeText "lapspan-project-model.json" (builtins.toJSON ({
    inherit (project) centralUrl executorId;
    inherit (project.model) upstreamUrl provider model version contextWindow maxOutputTokens;
  } // lib.optionalAttrs subscription {
    inherit (project.model) authentication;
  }));
in
{
  imports = [
    inputs.lapspan.nixosModules.project-service
    inputs.lapspan.nixosModules.project-executor
  ];

  sops.secrets = {
    lapspan-project-executor-token = {
      sopsFile = credentials;
      key = "executor_token";
      restartUnits = [ "lapspan-project-service.service" ]
        ++ lib.optional polling "lapspan-project-executor.service";
    };
  } // lib.optionalAttrs (!subscription) {
    lapspan-project-model-token = {
      sopsFile = credentials;
      key = "model_token";
      restartUnits = [ "lapspan-project-service.service" ];
    };
  };

  services.lapspan.project-service = {
    enable = true;
    inherit (project) project checkout user;
    port = project.port or 8766;
    implementationBackend = "pi";
    projectPiResourceLimits = true;
    modelGateway = {
      configFile = toString gatewayConfig;
      executorTokenFile = executorToken;
    } // (if subscription then {
      inherit subscriptionDirectory;
    } else {
      upstreamTokenFile = config.sops.secrets.lapspan-project-model-token.path;
    });
  };

  systemd.tmpfiles.settings.lapspan-subscription = lib.mkIf subscription {
    ${subscriptionDirectory}.d = {
      inherit (project) user;
      mode = "0700";
    };
  };

  services.lapspan.project-executor = {
    enable = polling;
    inherit (project) centralUrl executorId project;
    localUrl = "http://127.0.0.1:${toString config.services.lapspan.project-service.port}";
    tokenFile = executorToken;
  };

  systemd.services.lapspan-project-executor = lib.mkIf polling {
    wants = [ "lapspan-project-service.service" ];
    after = [ "lapspan-project-service.service" ];
  };
}
