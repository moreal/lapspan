{ config, lib, ... }:
let
  cfg = config.services.pika-pi.central;
in
{
  options.services.pika-pi.central = {
    enable = lib.mkEnableOption "the pika-pi central service";
    package = lib.mkOption {
      type = lib.types.package;
      description = "Package containing bin/pika-pi-central.";
    };
    listenAddress = lib.mkOption {
      type = lib.types.nonEmptyStr;
      default = "127.0.0.1";
      description = "Address on which the HTTP service listens.";
    };
    port = lib.mkOption {
      type = lib.types.port;
      default = 8765;
      description = "HTTP port for the central queue and Device API.";
    };
    databaseUrlFile = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "/run/secrets/pika-pi-database-url";
      description = "Absolute runtime path to a file containing the PostgreSQL connection URL.";
    };
    adminTokenFile = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "/run/secrets/pika-pi-admin-token";
      description = "Absolute runtime path to a file containing the Central API admin token.";
    };
    operatorTokenFile = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      description = "Absolute runtime path to the optional issue workspace operator token.";
    };
    implementationExecutorsFile = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      example = "/run/secrets/pika-pi-implementation-executors";
      description = "Absolute runtime path to the JSON map from project IDs to executorId and token credentials.";
    };
    reviewSwarmConfigFile = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      example = "/etc/pika-pi/review-swarm.toml";
      description = "Absolute path to the operator-managed TOML configuration for the review swarm.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = map (name: {
      assertion = lib.hasPrefix "/" cfg.${name} && !(lib.hasPrefix "/nix/store/" cfg.${name});
      message = "services.pika-pi.central.${name} must be an absolute runtime path outside the Nix store.";
    }) ([ "databaseUrlFile" "adminTokenFile" ]
      ++ lib.optional (cfg.operatorTokenFile != null) "operatorTokenFile"
      ++ lib.optional (cfg.implementationExecutorsFile != null) "implementationExecutorsFile")
    ++ lib.optional (cfg.reviewSwarmConfigFile != null) {
      assertion = lib.hasPrefix "/" cfg.reviewSwarmConfigFile;
      message = "services.pika-pi.central.reviewSwarmConfigFile must be an absolute path.";
    };

    systemd.services.pika-pi-central = {
      description = "pika-pi central service";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" ];
      after = [ "network-online.target" "postgresql.service" ];

      environment = {
        PIKA_LISTEN_ADDRESS = cfg.listenAddress;
        PIKA_PORT = toString cfg.port;
      };

      serviceConfig = {
        ExecStart = "${cfg.package}/bin/pika-pi-central";
        DynamicUser = true;
        StateDirectory = "pika-pi-central";
        StateDirectoryMode = "0700";
        LoadCredential = [
          "database-url:${cfg.databaseUrlFile}"
          "admin-token:${cfg.adminTokenFile}"
        ] ++ lib.optional (cfg.operatorTokenFile != null) "operator-token:${cfg.operatorTokenFile}"
          ++ lib.optional (cfg.implementationExecutorsFile != null) "implementation-executors:${cfg.implementationExecutorsFile}"
          ++ lib.optional (cfg.reviewSwarmConfigFile != null) "review-swarm-config:${cfg.reviewSwarmConfigFile}";
        Restart = "on-failure";
        RestartSec = "5s";
        UMask = "0077";
      };
    };
  };
}
