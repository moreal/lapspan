{ lapspan }:
{ lib, pkgs, ... }:
let
  project = "workspace-pi-fixture";
  executorId = "workspace-pi-runner";
  executorToken = lib.concatStrings (lib.replicate 64 "c");
  adminToken = lib.concatStrings (lib.replicate 64 "1");
  operatorToken = lib.concatStrings (lib.replicate 64 "2");
  executorTokenFile = "/run/lapspan-fixture-executor-token";
  adminTokenFile = "/run/lapspan-fixture-admin-token";
  operatorTokenFile = "/run/lapspan-fixture-operator-token";
  databaseUrlFile = "/run/lapspan-fixture-database-url";
  executorsFile = "/run/lapspan-fixture-executors.json";
  executors = pkgs.writeText "lapspan-project-fixture-executors.json" (builtins.toJSON {
    ${project} = {
      inherit executorId;
      token = executorToken;
    };
  });
  collector = "http://127.0.0.1:18787";
  telemetry = {
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = "${collector}/v1/traces";
    OTEL_EXPORTER_OTLP_TRACES_PROTOCOL = "http/json";
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = "${collector}/v1/metrics";
    OTEL_EXPORTER_OTLP_METRICS_PROTOCOL = "http/json";
    OTEL_EXPORTER_OTLP_TIMEOUT = "10000";
  };
in
{
  imports = [ lapspan.nixosModules.central lapspan.nixosModules.project-executor ];

  services.postgresql = {
    enable = true;
    ensureDatabases = [ "lapspan" ];
    ensureUsers = [{ name = "lapspan"; ensureDBOwnership = true; }];
    authentication = lib.mkForce ''
      local all all trust
      host lapspan lapspan 127.0.0.1/32 trust
    '';
  };

  services.lapspan.central = {
    enable = true;
    listenAddress = "127.0.0.1";
    port = 8765;
    inherit databaseUrlFile adminTokenFile operatorTokenFile;
    implementationExecutorsFile = executorsFile;
  };

  services.lapspan.project-executor = {
    enable = true;
    inherit project executorId;
    centralUrl = "http://127.0.0.1:8765";
    localUrl = "http://127.0.0.1:8785";
    tokenFile = executorTokenFile;
    allowLoopbackHttp = true;
  };

  systemd.services.lapspan-central = {
    after = [ "postgresql.service" ];
    requires = [ "postgresql.service" ];
    environment = telemetry;
  };
  systemd.services.lapspan-project-executor = {
    wantedBy = lib.mkForce [];
    after = [ "lapspan-central.service" "lapspan-project-service.service" ];
  };
  systemd.services.lapspan-project-service.environment = telemetry // {
    OTEL_SERVICE_NAME = "lapspan-project-service";
  };

  systemd.tmpfiles.rules = [
    "f ${databaseUrlFile} 0400 root root - postgresql://lapspan@127.0.0.1/lapspan?sslmode=disable"
    "f ${adminTokenFile} 0400 root root - ${adminToken}"
    "f ${operatorTokenFile} 0400 root root - ${operatorToken}"
    "f ${executorTokenFile} 0400 root root - ${executorToken}"
    "C ${executorsFile} 0400 root root - ${executors}"
  ];
}
