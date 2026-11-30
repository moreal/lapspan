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
      description = "HTTP port for the UI and API.";
    };
    databaseUrlFile = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "/run/secrets/pika-pi-database-url";
      description = "Absolute runtime path to a file containing the PostgreSQL connection URL.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [ {
      assertion = lib.hasPrefix "/" cfg.databaseUrlFile && !(lib.hasPrefix "/nix/store/" cfg.databaseUrlFile);
      message = "services.pika-pi.central.databaseUrlFile must be an absolute runtime path outside the Nix store.";
    } ];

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
        LoadCredential = "database-url:${cfg.databaseUrlFile}";
        Restart = "on-failure";
        RestartSec = "5s";
        UMask = "0077";
      };
    };
  };
}
