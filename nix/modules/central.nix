{ config, lib, ... }:
let
  cfg = config.services.lapspan.central;
in
{
  options.services.lapspan.central = {
    enable = lib.mkEnableOption "the lapspan central service";
    package = lib.mkOption {
      type = lib.types.package;
      description = "Package containing bin/lapspan-central.";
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
    stateDirectory = lib.mkOption {
      type = lib.types.strMatching "[A-Za-z0-9_-][A-Za-z0-9._-]*";
      default = "lapspan-central";
      description = "Name of the systemd state directory under /var/lib.";
    };
    databaseUrlFile = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "/run/secrets/lapspan-database-url";
      description = "Absolute runtime path to a file containing the PostgreSQL connection URL.";
    };
    adminTokenFile = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "/run/secrets/lapspan-admin-token";
      description = "Absolute runtime path to a file containing the Central API admin token.";
    };
    operatorTokenFile = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      description = "Absolute runtime path to the optional issue workspace operator token.";
    };
    oidcConfigFile = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      description = "Absolute path to the public workspace OpenID Connect configuration in JSON.";
    };
    oidcClientSecretFile = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      description = "Absolute runtime path to the OpenID Connect client secret.";
    };
    traceViewerUrl = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      example = "https://jaeger.example.org/trace/{traceId}";
      description = "Optional absolute HTTPS or loopback HTTP trace viewer URL template with one {traceId} placeholder.";
    };
    implementationExecutorsFile = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      example = "/run/secrets/lapspan-implementation-executors";
      description = "Absolute runtime path to the JSON map from project IDs to executorId and token credentials.";
    };
    implementationConcurrency = lib.mkOption {
      type = lib.types.ints.between 1 1024;
      default = 8;
      description = "Maximum number of admitted implementation tasks across all Central project executors.";
    };
    executionConcurrency = lib.mkOption {
      type = lib.types.ints.between 1 1024;
      default = 32;
      description = "Maximum combined number of implementation slots and Device leases across Central instances.";
    };
    executionResourcePolicyFile = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      example = "/etc/lapspan/execution-resources.json";
      description = "Absolute path to the operator-managed Central execution resource policy.";
    };
    reviewSwarmConfigFile = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      example = "/etc/lapspan/review-swarm.toml";
      description = "Absolute path to the operator-managed TOML catalog of named review swarms.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = map (name: {
      assertion = lib.hasPrefix "/" cfg.${name} && !(lib.hasPrefix "/nix/store/" cfg.${name});
      message = "services.lapspan.central.${name} must be an absolute runtime path outside the Nix store.";
    }) ([ "databaseUrlFile" "adminTokenFile" ]
      ++ lib.optional (cfg.operatorTokenFile != null) "operatorTokenFile"
      ++ lib.optional (cfg.implementationExecutorsFile != null) "implementationExecutorsFile"
      ++ lib.optional (cfg.oidcClientSecretFile != null) "oidcClientSecretFile")
    ++ [{
      assertion = (cfg.oidcConfigFile == null) == (cfg.oidcClientSecretFile == null)
        && (cfg.oidcConfigFile == null || lib.hasPrefix "/" cfg.oidcConfigFile);
      message = "Set both Central OIDC files using absolute paths.";
    }]
    ++ lib.optional (cfg.reviewSwarmConfigFile != null) {
      assertion = lib.hasPrefix "/" cfg.reviewSwarmConfigFile;
      message = "services.lapspan.central.reviewSwarmConfigFile must be an absolute path.";
    }
    ++ lib.optional (cfg.executionResourcePolicyFile != null) {
      assertion = lib.hasPrefix "/" cfg.executionResourcePolicyFile;
      message = "services.lapspan.central.executionResourcePolicyFile must be an absolute path.";
    };

    systemd.services.lapspan-central = {
      description = "lapspan central service";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" ];
      after = [ "network-online.target" "postgresql.target" ];

      environment = {
        LAPSPAN_LISTEN_ADDRESS = cfg.listenAddress;
        LAPSPAN_PORT = toString cfg.port;
        LAPSPAN_EXECUTION_CONCURRENCY = toString cfg.executionConcurrency;
        LAPSPAN_IMPLEMENTATION_CONCURRENCY = toString cfg.implementationConcurrency;
      } // lib.optionalAttrs (cfg.traceViewerUrl != null) {
        LAPSPAN_TRACE_VIEWER_URL = lib.replaceStrings [ "%" ] [ "%%" ] cfg.traceViewerUrl;
      };

      serviceConfig = {
        ExecStart = "${cfg.package}/bin/lapspan-central";
        DynamicUser = true;
        StateDirectory = cfg.stateDirectory;
        StateDirectoryMode = "0700";
        LoadCredential = [
          "database-url:${cfg.databaseUrlFile}"
          "admin-token:${cfg.adminTokenFile}"
        ] ++ lib.optional (cfg.operatorTokenFile != null) "operator-token:${cfg.operatorTokenFile}"
          ++ lib.optionals (cfg.oidcConfigFile != null && cfg.oidcClientSecretFile != null) [
            "oidc-config:${cfg.oidcConfigFile}"
            "oidc-client-secret:${cfg.oidcClientSecretFile}"
          ]
          ++ lib.optional (cfg.implementationExecutorsFile != null) "implementation-executors:${cfg.implementationExecutorsFile}"
          ++ lib.optional (cfg.executionResourcePolicyFile != null) "execution-resource-policy:${cfg.executionResourcePolicyFile}"
          ++ lib.optional (cfg.reviewSwarmConfigFile != null) "review-swarm-config:${cfg.reviewSwarmConfigFile}";
        Restart = "on-failure";
        RestartSec = "5s";
        UMask = "0077";
      };
    };
  };
}
