{ config, lib, ... }:
let
  cfg = config.services.pika-pi.device;
in
{
  options.services.pika-pi.device = {
    enable = lib.mkEnableOption "the pika-pi Device daemon";
    package = lib.mkOption {
      type = lib.types.package;
      description = "Package containing bin/pika-pi-device and its Linux execution backend.";
    };
    centralUrl = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "https://pika-pi.example.org";
      description = "HTTPS URL of the central service.";
    };
    deviceId = lib.mkOption {
      type = lib.types.nonEmptyStr;
      default = config.networking.hostName;
      description = "Stable identifier for this Device.";
    };
    capacity = lib.mkOption {
      type = lib.types.ints.positive;
      default = 1;
      description = "Maximum concurrent attempts on this Device.";
    };
    enrollmentTokenFile = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "/run/secrets/pika-pi-enrollment-token";
      description = "Absolute runtime path to the Device enrollment token.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = lib.hasPrefix "https://" cfg.centralUrl && cfg.centralUrl != "https://";
        message = "services.pika-pi.device.centralUrl must be an HTTPS URL.";
      }
      {
        assertion = lib.hasPrefix "/" cfg.enrollmentTokenFile && !(lib.hasPrefix "/nix/store/" cfg.enrollmentTokenFile);
        message = "services.pika-pi.device.enrollmentTokenFile must be an absolute runtime path outside the Nix store.";
      }
    ];

    systemd.services.pika-pi-device = {
      description = "pika-pi Device daemon";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" ];
      after = [ "network-online.target" ];

      environment = {
        PIKA_CENTRAL_URL = cfg.centralUrl;
        PIKA_DEVICE_ID = cfg.deviceId;
        PIKA_DEVICE_CAPACITY = toString cfg.capacity;
      };

      serviceConfig = {
        ExecStart = "${cfg.package}/bin/pika-pi-device";
        DynamicUser = true;
        StateDirectory = "pika-pi-device";
        StateDirectoryMode = "0700";
        LoadCredential = "enrollment-token:${cfg.enrollmentTokenFile}";
        Restart = "on-failure";
        RestartSec = "5s";
        UMask = "0077";
      };
    };
  };
}
