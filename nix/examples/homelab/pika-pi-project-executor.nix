{
  config,
  host,
  inputs,
  name,
  pkgs,
  ...
}:
let
  project = host.pikaPiExecutor;
  credentials = ../../../../secrets/hosts + "/${name}/pika-pi.yaml";
  executorToken = config.sops.secrets.pika-pi-project-executor-token.path;
  gatewayConfig = pkgs.writeText "pika-pi-project-model.json" (builtins.toJSON {
    inherit (project) centralUrl executorId;
    inherit (project.model) upstreamUrl provider model version contextWindow maxOutputTokens;
  });
in
{
  imports = [
    inputs.pika-pi.nixosModules.project-service
    inputs.pika-pi.nixosModules.project-executor
  ];

  sops.secrets = {
    pika-pi-project-executor-token = {
      sopsFile = credentials;
      key = "executor_token";
      restartUnits = [ "pika-pi-project-service.service" "pika-pi-project-executor.service" ];
    };
    pika-pi-project-model-token = {
      sopsFile = credentials;
      key = "model_token";
      restartUnits = [ "pika-pi-project-service.service" ];
    };
  };

  services.pika-pi.project-service = {
    enable = true;
    inherit (project) project checkout user;
    implementationBackend = "pi";
    projectPiResourceLimits = true;
    modelGateway = {
      configFile = toString gatewayConfig;
      executorTokenFile = executorToken;
      upstreamTokenFile = config.sops.secrets.pika-pi-project-model-token.path;
    };
  };

  services.pika-pi.project-executor = {
    enable = true;
    inherit (project) centralUrl executorId project;
    localUrl = "http://127.0.0.1:${toString config.services.pika-pi.project-service.port}";
    tokenFile = executorToken;
  };

  systemd.services.pika-pi-project-executor = {
    wants = [ "pika-pi-project-service.service" ];
    after = [ "pika-pi-project-service.service" ];
  };
}
