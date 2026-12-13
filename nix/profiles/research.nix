rec {
  cohorts = [ [ "propose" "trial" ] [ "seal" "score" ] [ "review" "decide" ] ];
  stages = builtins.concatLists cohorts;
  maxModelAndPinCapabilities = 24;
  timeoutMs = 900000;
  resources = {
    cpuPercent = 100;
    memoryBytes = 8 * 1024 * 1024 * 1024;
    maxProcesses = 128;
  };
}
