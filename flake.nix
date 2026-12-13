{
  description = "Lapspan runtime environments and NixOS modules";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";

  outputs = { self, nixpkgs, ... }:
    let
      systems = [ "aarch64-darwin" "x86_64-darwin" "aarch64-linux" "x86_64-linux" ];
      forSystems = nixpkgs.lib.genAttrs systems;
      linuxSandboxEnv = pkgs: pkgs.lib.optionalAttrs pkgs.stdenv.isLinux (
        let
          cgroupJoin = pkgs.runCommandCC "lapspan-cgroup-join" { } ''
            mkdir -p "$out/bin"
            "$CC" -std=c17 -O2 -Wall -Wextra -Werror ${./sandbox/cgroup-join.c} -o "$out/bin/lapspan-cgroup-join"
          '';
        in {
          LAPSPAN_BWRAP = "${pkgs.bubblewrap}/bin/bwrap";
          LAPSPAN_CGROUP_JOIN = "${cgroupJoin}/bin/lapspan-cgroup-join";
          LAPSPAN_SANDBOX_PROBE = "${pkgs.coreutils}/bin/true";
          LAPSPAN_SANDBOX_PROBE_CLOSURE = "${pkgs.closureInfo { rootPaths = [ pkgs.coreutils ]; }}/store-paths";
        });
      sandboxWrapperFlags = pkgs: env: pkgs.lib.escapeShellArgs (pkgs.lib.flatten (pkgs.lib.mapAttrsToList
        (name: value: [ "--set" name value ]) env));
      foregroundSandboxEnv = pkgs:
        let
          bash = if pkgs.stdenv.isDarwin then pkgs.bash.overrideAttrs (previous: {
            configureFlags = (previous.configureFlags or []) ++ [
              "--disable-job-control"
              "--disable-net-redirections"
              "ac_cv_lib_dl_dlopen=no"
              "ac_cv_func_dlopen=no"
              "ac_cv_func_dlclose=no"
              "ac_cv_func_dlsym=no"
            ];
          }) else pkgs.bash;
          shellPackages = [ bash ] ++ pkgs.lib.optionals pkgs.stdenv.isLinux (
            with pkgs; [ coreutils diffutils findutils gnugrep gnused ]
          );
        in {
          LAPSPAN_FOREGROUND_BASH = "${bash}/bin/bash";
          LAPSPAN_FOREGROUND_CURL = pkgs.lib.getExe pkgs.curl;
          LAPSPAN_FOREGROUND_SHELL_CLOSURE = "${pkgs.closureInfo { rootPaths = shellPackages; }}/store-paths";
          LAPSPAN_FOREGROUND_EGRESS_CLOSURE = "${pkgs.closureInfo { rootPaths = [ (pkgs.lib.getBin pkgs.curl) ]; }}/store-paths";
        } // linuxSandboxEnv pkgs // pkgs.lib.optionalAttrs pkgs.stdenv.isLinux {
          LAPSPAN_FOREGROUND_CAT = "${pkgs.coreutils}/bin/cat";
          LAPSPAN_FOREGROUND_SHELL_PATH = pkgs.lib.makeBinPath shellPackages;
        };
      definitions = {
        orchestrator = ./nix/profiles/orchestrator.nix;
        correctness = ./nix/profiles/correctness.nix;
        tests = ./nix/profiles/tests.nix;
      };
      research = import ./nix/profiles/research.nix;
      mkDeviceModule =
        { optionPath ? [ "services" "lapspan" "device" ], unitName ? "lapspan-device" }:
        { config, lib, pkgs, ... }: let
          packages = self.packages.${pkgs.stdenv.hostPlatform.system};
          cfg = lib.getAttrFromPath optionPath config;
          hasResearchRepositories = lib.any (project: project.repositories != {}) (lib.attrValues cfg.researchProjects);
        in {
          imports = [ (import ./nix/modules/device.nix { inherit optionPath unitName; }) ];
          options = lib.setAttrByPath optionPath {
            piReviewProfiles = lib.mkOption {
              type = lib.types.listOf (lib.types.enum [ "orchestrator" "correctness" "tests" ]);
              default = [];
              description = "Packaged Pi review profiles run by this Device.";
            };
            piResearchProfiles = lib.mkOption {
              type = lib.types.listOf (lib.types.enum research.stages);
              default = [];
              description = "Packaged Pi research stages run by this Device.";
            };
            allowFixtureReviews = lib.mkEnableOption "deterministic model responses for packaged review tests";
          };
          config = {
            environment.systemPackages = lib.mkIf cfg.enable [ packages.device-subscription ];
            assertions = lib.optional cfg.enable {
              assertion = cfg.enrollmentOnly || cfg.allowFixtureReviews || lib.all (profile: cfg.profiles.${profile}.modelBroker) cfg.piReviewProfiles;
              message = "Packaged Pi review profiles require the model broker. Configure the Device model credentials or set allowFixtureReviews for a test Device.";
            };
          } // lib.setAttrByPath optionPath {
            package = lib.mkDefault packages.device;
            profiles = lib.genAttrs cfg.piReviewProfiles (profile: {
              argv = [ (lib.getExe packages.${profile}) "--device-review" ];
              runtimePackages = [ packages.${profile} ];
              modelBroker = lib.mkDefault (cfg.modelConfigFile != null);
              implementationGroupPlan = lib.mkDefault (profile == "orchestrator" && cfg.profiles.${profile}.modelBroker);
              reviewSession = lib.mkDefault (profile == "orchestrator" && cfg.profiles.${profile}.modelBroker);
              reviewWait = lib.mkDefault (profile == "orchestrator" && cfg.profiles.${profile}.reviewSession);
              reviewTranscript = lib.mkDefault (profile != "orchestrator" && cfg.profiles.${profile}.modelBroker);
              reviewSnapshotOnly = lib.mkDefault true;
              reviewGroundedSynthesis = lib.mkDefault (profile == "orchestrator");
              deviceTimings = true;
            }) // lib.listToAttrs (map (stage: lib.nameValuePair "research-${stage}" {
              argv = [ (lib.getExe packages.research-runtime) stage ];
              runtimePackages = [ packages.research-runtime ]
                ++ lib.optionals (stage == "trial" && hasResearchRepositories)
                  (with pkgs; [ bash coreutils diffutils findutils gnugrep gnused ]);
              timeoutMs = lib.mkDefault research.timeoutMs;
              resources = lib.mapAttrs (_: value: lib.mkDefault value) research.resources;
              modelBroker = true;
              researchStage = stage;
            }) cfg.piResearchProfiles);
          };
        };
    in {
      nixosModules = {
        central = { lib, pkgs, ... }: {
          imports = [ ./nix/modules/central.nix ];
          services.lapspan.central.package = lib.mkDefault self.packages.${pkgs.stdenv.hostPlatform.system}.central;
        };
        project-executor = { lib, pkgs, ... }: {
          imports = [ ./nix/modules/project-executor.nix ];
          services.lapspan.project-executor.package = lib.mkDefault self.packages.${pkgs.stdenv.hostPlatform.system}.project-executor;
        };
        project-service = { config, lib, pkgs, ... }: let
          packages = self.packages.${pkgs.stdenv.hostPlatform.system};
        in {
          imports = [ ./nix/modules/project-service.nix ];
          environment.systemPackages = lib.mkIf config.services.lapspan.project-service.enable [ packages.device-subscription ];
          services.lapspan.project-service = {
            package = lib.mkDefault packages.project-service;
            webPackage = lib.mkDefault packages.web;
            snapshotExecutable = lib.mkDefault "${packages.lapspan}/bin/lapspan-review-snapshot";
          };
        };
        device = mkDeviceModule {};
        research-fleet = import ./nix/modules/research-fleet.nix { inherit mkDeviceModule; };
      };

      checks = nixpkgs.lib.genAttrs [ "aarch64-linux" "x86_64-linux" ] (system:
        let pkgs = import nixpkgs { inherit system; };
        in {
          device-research-profiles = import ./nix/tests/device-research-profiles.nix { lapspan = self; inherit pkgs; };
          device-research-vm = pkgs.testers.runNixOSTest (import ./device/verify-research-vm.nix { lapspan = self; });
          research-fleet = import ./nix/tests/research-fleet.nix { lapspan = self; inherit pkgs; };
          device-vm = pkgs.testers.runNixOSTest (import ./nix/tests/device-vm.nix { lapspan = self; });
          device-cancel-vm = pkgs.testers.runNixOSTest (import ./nix/tests/device-vm.nix {
            lapspan = self;
            cancellationOnly = true;
          });
          project-service-vm = pkgs.testers.runNixOSTest (import ./nix/tests/project-service-vm.nix { lapspan = self; });
          project-pi-vm = pkgs.testers.runNixOSTest (import ./nix/tests/project-pi-vm.nix { lapspan = self; });
          project-pi-parallel-vm = pkgs.testers.runNixOSTest (import ./nix/tests/project-pi-vm.nix {
            lapspan = self;
            parallelReview = true;
          });
          project-pi-parallel-restart-vm = pkgs.testers.runNixOSTest (import ./nix/tests/project-pi-vm.nix {
            lapspan = self;
            parallelReview = true;
            restartDuringReview = true;
          });
        });

      devShells = forSystems (system:
        let pkgs = import nixpkgs { inherit system; };
        in {
          default = pkgs.mkShell ({
            packages = with pkgs; [ nodejs_24 yarn-berry_4 cargo rustc rustfmt clippy git sqlite ];
            LAPSPAN_TEST_DEVICE_NODE_CLOSURE = "${pkgs.closureInfo { rootPaths = [ pkgs.nodejs_24 ]; }}/store-paths";
          } // foregroundSandboxEnv pkgs);
        });
      packages = forSystems (system:
        let
          pkgs = import nixpkgs { inherit system; };
          src = pkgs.lib.fileset.toSource {
            root = ./pi-runtime;
            fileset = pkgs.lib.fileset.unions [
              ./pi-runtime/config.ts
              ./pi-runtime/delegation.ts
              ./pi-runtime/sessions.ts
              ./pi-runtime/runtime.ts
              ./pi-runtime/telemetry.ts
              ./pi-runtime/model-requests.ts
              ./pi-runtime/model-budget.ts
              ./pi-runtime/model-pipe.mjs
              ./pi-runtime/central-client.mjs
              ./pi-runtime/review.ts
              ./pi-runtime/review-session.ts
              ./pi-runtime/device-review.ts
              ./pi-runtime/group-plan.ts
              ./pi-runtime/project-trajectory.ts
              ./pi-runtime/project-turn.ts
              ./pi-runtime/project-entry.mjs
              ./pi-runtime/research-turn.ts
              ./pi-runtime/research-entry.mjs
              ./pi-runtime/research-workspace.ts
              ./pi-runtime/source-snapshot.ts
              ./pi-runtime/roles.toml
              ./pi-runtime/package.json
              ./pi-runtime/yarn.lock
              ./pi-runtime/.yarnrc.yml
              ./pi-runtime/skills
            ];
          };
          package = builtins.fromJSON (builtins.readFile ./pi-runtime/package.json);
          yarn = pkgs.yarn-berry_4-fetcher;
          yarnOfflineCache = yarn.fetchYarnBerryDeps {
            yarnLock = ./pi-runtime/yarn.lock;
            hash = "sha256-sGts9YKUAUjMqEw9Vtf7xmGFVEJXQ8lDVWxxM958llM=";
          };
          runtimeFor = { nodejs, piSdkVersion }:
            assert package.dependencies."@earendil-works/pi-coding-agent" == piSdkVersion;
            pkgs.stdenvNoCC.mkDerivation {
              pname = "lapspan-runtime";
              version = "1";
              inherit src yarnOfflineCache;
              nativeBuildInputs = [ nodejs yarn.yarnBerryConfigHook ];
              env.YARN_ENABLE_SCRIPTS = "0";
              dontBuild = true;
              installPhase = ''
                runHook preInstall
                mkdir -p "$out"
                cp -R node_modules skills config.ts delegation.ts sessions.ts runtime.ts telemetry.ts model-requests.ts model-budget.ts model-pipe.mjs central-client.mjs review.ts review-session.ts device-review.ts group-plan.ts project-trajectory.ts project-turn.ts project-entry.mjs research-turn.ts research-entry.mjs research-workspace.ts source-snapshot.ts roles.toml package.json "$out/"
                runHook postInstall
              '';
            };
          roleSettings = (builtins.fromTOML (builtins.readFile ./pi-runtime/roles.toml)).roles;
          rolePackage = profile: definition:
            let
              settings = import definition { inherit pkgs; };
              runtime = runtimeFor settings.runtime;
              node = settings.runtime.nodejs;
              inherit (settings) role description;
              executable = "${node}/bin/node";
              manifest = pkgs.writeText "lapspan-${profile}.json" (builtins.toJSON {
                version = 1;
                inherit profile role executable description;
                definitionPath = "nix/profiles/${profile}.nix";
                definitionSource = builtins.readFile definition;
                flakeSource = builtins.readFile ./flake.nix;
                flakeLockSource = builtins.readFile ./flake.lock;
                nodeVersion = node.version;
                piSdkVersion = settings.runtime.piSdkVersion;
                inherit system;
                inherit (roleSettings.${role}) skills;
                sessionTools = roleSettings.${role}.tools;
                reviewTools = roleSettings.${role}.review_tools;
                tools = roleSettings.${role}.tools ++ roleSettings.${role}.review_tools;
                args = [ "--experimental-import-meta-resolve" "bin/lapspan-runtime" ];
                runtime = "${runtime}";
              });
            in pkgs.runCommand "lapspan-${profile}" {
              meta.mainProgram = "lapspan-runtime";
            } ''
              mkdir -p "$out/bin" "$out/share/lapspan"
              substitute ${./nix/role-entry.mjs} "$out/bin/lapspan-runtime" \
                --replace-fail '@executable@' '${executable}' \
                --replace-fail '@profile@' '${profile}' \
                --replace-fail '@role@' '${role}' \
                --replace-fail '@runtime@' '${runtime}'
              chmod +x "$out/bin/lapspan-runtime"
              substitute ${manifest} "$out/share/lapspan/runtime.json" \
                --replace-fail '"bin/lapspan-runtime"' "\"$out/bin/lapspan-runtime\""
            '';
          cliSettings = import definitions.orchestrator { inherit pkgs; };
          cliRuntime = runtimeFor cliSettings.runtime;
          research-runtime = pkgs.runCommand "lapspan-research-runtime" {
            nativeBuildInputs = [ pkgs.makeWrapper ];
            meta.mainProgram = "lapspan-research-turn";
          } ''
            mkdir -p "$out/bin"
            makeWrapper ${cliSettings.runtime.nodejs}/bin/node "$out/bin/lapspan-research-turn" \
              --add-flags "--experimental-import-meta-resolve ${cliRuntime}/research-entry.mjs"
          '';
          device-subscription = pkgs.runCommand "lapspan-device-subscription" {
            nativeBuildInputs = [ pkgs.makeWrapper ];
            meta.mainProgram = "lapspan-device-subscription";
          } ''
            mkdir -p "$out/bin" "$out/lib" "$out/libexec"
            cp ${./pi-runtime/device-subscription.mjs} "$out/lib/device-subscription.mjs"
            cp ${./pi-runtime/device-codex-credential.mjs} "$out/lib/device-codex-credential.mjs"
            ln -s ${cliRuntime}/node_modules "$out/lib/node_modules"
            makeWrapper ${cliSettings.runtime.nodejs}/bin/node "$out/bin/lapspan-device-subscription" \
              --add-flags "$out/lib/device-subscription.mjs" \
              --set-default NODE_EXTRA_CA_CERTS ${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt
            makeWrapper ${cliSettings.runtime.nodejs}/bin/node "$out/libexec/lapspan-device-codex-credential" \
              --add-flags "$out/lib/device-codex-credential.mjs" \
              --set-default NODE_EXTRA_CA_CERTS ${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt
          '';
          webYarnOfflineCache = yarn.fetchYarnBerryDeps {
            yarnLock = ./web/yarn.lock;
            missingHashes = ./web/missing-hashes.json;
            hash = "sha256-3drT2R8bZGYvQsvaGa/toHT5NCCMrSs0HSBpVnE6Xes=";
          };
          webAssets = pkgs.stdenvNoCC.mkDerivation {
            pname = "lapspan-web";
            version = "1";
            src = pkgs.lib.fileset.toSource {
              root = ./web;
              fileset = pkgs.lib.fileset.unions [
                ./web/src ./web/.storybook ./web/index.html ./web/central.html ./web/vite.config.ts
                ./web/vitest.config.ts ./web/tsconfig.json ./web/package.json ./web/yarn.lock ./web/.yarnrc.yml
                ./web/compositions.test.mjs
              ];
            };
            yarnOfflineCache = webYarnOfflineCache;
            missingHashes = ./web/missing-hashes.json;
            nativeBuildInputs = [ pkgs.nodejs_24 pkgs.yarn-berry_4 yarn.yarnBerryConfigHook ];
            buildPhase = ''
              runHook preBuild
              yarn build
              runHook postBuild
            '';
            installPhase = ''
              runHook preInstall
              mkdir -p "$out"
              cp -R dist/. "$out/"
              runHook postInstall
            '';
          };
          designCatalog = pkgs.stdenvNoCC.mkDerivation {
            pname = "lapspan-design-catalog";
            version = "1";
            src = pkgs.lib.fileset.toSource {
              root = ./web;
              fileset = pkgs.lib.fileset.unions [
                ./web/src ./web/.storybook ./web/vite.config.ts
                ./web/tsconfig.json ./web/package.json ./web/yarn.lock ./web/.yarnrc.yml
                ./web/compositions.test.mjs
              ];
            };
            yarnOfflineCache = webYarnOfflineCache;
            missingHashes = ./web/missing-hashes.json;
            nativeBuildInputs = [ pkgs.nodejs_24 pkgs.yarn-berry_4 yarn.yarnBerryConfigHook ];
            buildPhase = ''
              runHook preBuild
              yarn build-storybook
              runHook postBuild
            '';
            installPhase = ''
              runHook preInstall
              mkdir -p "$out"
              cp -R storybook-static/. "$out/"
              runHook postInstall
            '';
          };
          centralBinary = pkgs.rustPlatform.buildRustPackage {
            pname = "lapspan-central";
            version = "0.1.0";
            src = pkgs.lib.fileset.toSource {
              root = ./.;
              fileset = pkgs.lib.fileset.unions [
                ./central/Cargo.toml
                ./central/Cargo.lock
                ./central/migrations
                ./central/src
                ./central/tests
                ./domain/Cargo.toml
                ./domain/src
                ./queue/Cargo.toml
                ./queue/migrations
                ./queue/src
              ];
            };
            cargoRoot = "central";
            buildAndTestSubdir = "central";
            cargoLock.lockFile = ./central/Cargo.lock;
            nativeBuildInputs = [ pkgs.pkg-config ];
            buildInputs = [ pkgs.openssl ];
            meta.mainProgram = "lapspan-central";
          };
          central = pkgs.runCommand "${centralBinary.name}-with-web" {
            nativeBuildInputs = [ pkgs.makeWrapper ];
            passthru.unwrapped = centralBinary;
            inherit (centralBinary) meta;
          } ''
            mkdir -p "$out/bin"
            makeWrapper ${pkgs.lib.getExe centralBinary} "$out/bin/lapspan-central" \
              --set-default LAPSPAN_CENTRAL_WEB_ROOT ${webAssets}
          '';
          projectPi = pkgs.runCommand "lapspan-project-runtime" { nativeBuildInputs = [ pkgs.makeWrapper ]; } ''
            mkdir -p "$out/bin" "$out/lib/lapspan/pi-runtime" "$out/lib/lapspan/sandbox" "$out/lib/lapspan/cli"
            cp ${./pi-runtime/project-broker.mjs} "$out/lib/lapspan/pi-runtime/project-broker.mjs"
            cp ${./pi-runtime/model-pipe.mjs} "$out/lib/lapspan/pi-runtime/model-pipe.mjs"
            cp ${./sandbox/cgroup.mjs} "$out/lib/lapspan/sandbox/cgroup.mjs"
            cp ${./cli/foreground-egress.mjs} "$out/lib/lapspan/cli/foreground-egress.mjs"
            cp ${./cli/foreground-webfetch.mjs} "$out/lib/lapspan/cli/foreground-webfetch.mjs"
            makeWrapper ${cliSettings.runtime.nodejs}/bin/node "$out/bin/lapspan-project-turn" \
              --add-flags "--experimental-import-meta-resolve ${cliRuntime}/project-entry.mjs" \
              --set LAPSPAN_PROJECT_BASH ${pkgs.bash}/bin/bash
            makeWrapper ${cliSettings.runtime.nodejs}/bin/node "$out/bin/lapspan-project-broker" \
              --add-flags "$out/lib/lapspan/pi-runtime/project-broker.mjs"
          '';
          projectPiClosure = pkgs.closureInfo { rootPaths = [ projectPi pkgs.bash pkgs.git pkgs.coreutils ]; };
          projectPiEgressClosure = pkgs.closureInfo { rootPaths = [ pkgs.curl ]; };
          projectService = pkgs.rustPlatform.buildRustPackage {
            pname = "lapspan-service";
            version = "0.1.0";
            passthru.projectPi = projectPi;
            src = pkgs.lib.fileset.toSource {
              root = ./.;
              fileset = pkgs.lib.fileset.unions [
                ./service/Cargo.toml
                ./service/Cargo.lock
                ./service/src
                ./domain/Cargo.toml
                ./domain/src
              ];
            };
            cargoRoot = "service";
            buildAndTestSubdir = "service";
            cargoLock.lockFile = ./service/Cargo.lock;
            nativeBuildInputs = [ pkgs.makeWrapper ];
            nativeCheckInputs = [ pkgs.git pkgs.sqlite ];
            postInstall = ''
              wrapProgram "$out/bin/lapspan-service" \
                --set-default LAPSPAN_IMPLEMENTATION_MODEL_GATEWAY_SUBSCRIPTION_HELPER ${device-subscription}/libexec/lapspan-device-codex-credential \
                --set-default LAPSPAN_PROJECT_PI_RUNTIME ${projectPi}/bin/lapspan-project-turn \
                --set-default LAPSPAN_PROJECT_PI_BROKER ${projectPi}/bin/lapspan-project-broker \
                --set-default LAPSPAN_PROJECT_PI_RUNTIME_CLOSURE ${projectPiClosure}/store-paths \
                ${pkgs.lib.optionalString pkgs.stdenv.isLinux "--set-default LAPSPAN_PROJECT_PI_EGRESS_CLOSURE ${projectPiEgressClosure}/store-paths --set-default LAPSPAN_BWRAP ${pkgs.bubblewrap}/bin/bwrap --set-default LAPSPAN_CGROUP_JOIN ${(linuxSandboxEnv pkgs).LAPSPAN_CGROUP_JOIN}"} \
                --prefix PATH : ${pkgs.lib.makeBinPath [ pkgs.git pkgs.sqlite ]}
            '' + pkgs.lib.optionalString pkgs.stdenv.isDarwin ''
              install -Dm644 ${./nix/examples/macos/lapspan-project-service.plist} \
                "$out/share/lapspan/lapspan-project-service.plist"
            '';
            meta.mainProgram = "lapspan-service";
          };
          deviceDelegated = pkgs.writeShellScript "lapspan-device-delegated" (builtins.readFile ./nix/device-delegated.sh);
          researchProcessFilter = pkgs.runCommandCC "lapspan-research-process-filter" {} ''
            mkdir -p "$out"
            "$CC" -std=c17 -O2 -Wall -Wextra -Werror ${./sandbox/research-process-filter.c} -o make-filter
            ./make-filter > "$out/filter.bpf"
          '';
          device = pkgs.runCommand "lapspan-device" {
            nativeBuildInputs = [ pkgs.makeWrapper ];
            meta.mainProgram = "lapspan-device";
          } ''
            mkdir -p "$out/bin" "$out/lib/lapspan/"{cli,device,sandbox,pi-runtime}
            ln -s ${deviceDelegated} "$out/bin/lapspan-device-delegated"
            cp ${./device/daemon.mjs} "$out/lib/lapspan/device/daemon.mjs"
            cp ${./device/cleanup-outbox.mjs} "$out/lib/lapspan/device/cleanup-outbox.mjs"
            cp ${./device/model-broker.mjs} "$out/lib/lapspan/device/model-broker.mjs"
            cp ${./device/runtime-checkpoints.mjs} "$out/lib/lapspan/device/runtime-checkpoints.mjs"
            cp ${./device/research.mjs} "$out/lib/lapspan/device/research.mjs"
            cp ${./device/research-models.mjs} "$out/lib/lapspan/device/research-models.mjs"
            cp ${./cli/foreground-webfetch.mjs} "$out/lib/lapspan/cli/foreground-webfetch.mjs"
            cp ${./device/lease.mjs} "$out/lib/lapspan/device/lease.mjs"
            cp ${./device/sandbox.mjs} "$out/lib/lapspan/device/sandbox.mjs"
            cp ${./pi-runtime/model-pipe.mjs} "$out/lib/lapspan/pi-runtime/model-pipe.mjs"
            cp ${./pi-runtime/telemetry.ts} "$out/lib/lapspan/pi-runtime/telemetry.ts"
            cp ${./pi-runtime/device-subscription.mjs} "$out/lib/lapspan/pi-runtime/device-subscription.mjs"
            ln -s ${cliRuntime}/node_modules "$out/lib/lapspan/pi-runtime/node_modules"
            cp ${./sandbox/cgroup.mjs} "$out/lib/lapspan/sandbox/cgroup.mjs"
            cp ${./sandbox/launch.mjs} "$out/lib/lapspan/sandbox/launch.mjs"
            cp ${./sandbox/inputs.mjs} "$out/lib/lapspan/sandbox/inputs.mjs"
            makeWrapper ${pkgs.nodejs_24}/bin/node "$out/bin/lapspan-device" \
              --add-flags "$out/lib/lapspan/device/daemon.mjs" \
              --set-default NODE_EXTRA_CA_CERTS ${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt \
              ${pkgs.lib.optionalString pkgs.stdenv.isLinux "--set-default LAPSPAN_BWRAP ${pkgs.bubblewrap}/bin/bwrap"} \
              ${sandboxWrapperFlags pkgs (removeAttrs (linuxSandboxEnv pkgs) [ "LAPSPAN_BWRAP" ] // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
                LAPSPAN_DEVICE_RESEARCH_PROCESS_FILTER = "${researchProcessFilter}/filter.bpf";
              })}
          '';
          limaDeviceRuntime = modelBroker:
            let
              roles = builtins.mapAttrs rolePackage definitions;
              profiles = pkgs.writeText "lapspan-lima-profiles.json" (builtins.toJSON
                (builtins.mapAttrs (_: role: {
                  argv = [ (pkgs.lib.getExe role) "--device-review" ];
                  inherit modelBroker;
                  deviceTimings = true;
                  timeoutMs = 120000;
                  runtimePathsFile = "${pkgs.closureInfo { rootPaths = [ role ]; }}/store-paths";
                  resources = {
                    cpuPercent = 100;
                    memoryBytes = 536870912;
                    maxProcesses = 64;
                  };
                }) roles));
              name = "lapspan-lima-device-runtime" + pkgs.lib.optionalString modelBroker "-metered";
            in pkgs.runCommand name { meta.mainProgram = "lapspan-device"; } ''
              mkdir -p "$out/bin" "$out/share/lapspan"
              ln -s ${device}/bin/lapspan-device "$out/bin/lapspan-device"
              ln -s ${device}/bin/lapspan-device-delegated "$out/bin/lapspan-device-delegated"
              ln -s ${profiles} "$out/share/lapspan/profiles.json"
            '';
          project-executor = pkgs.runCommand "lapspan-project-executor" {
            nativeBuildInputs = [ pkgs.makeWrapper ];
            meta.mainProgram = "lapspan-project-executor";
          } ''
            mkdir -p "$out/bin" "$out/lib/lapspan/device"
            cp ${./device/project-executor.mjs} "$out/lib/lapspan/device/project-executor.mjs"
            makeWrapper ${pkgs.nodejs_24}/bin/node "$out/bin/lapspan-project-executor" \
              --add-flags "$out/lib/lapspan/device/project-executor.mjs" \
              --set-default NODE_EXTRA_CA_CERTS ${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt
          '';
          installForegroundFiles = pkgs.lib.concatMapStringsSep "\n" (file: ''
            cp ${file} "$out/lib/lapspan/${baseNameOf (dirOf file)}/${baseNameOf file}"
          '') [
            ./cli/foreground-egress.mjs
            ./cli/foreground-shell.mjs
            ./cli/foreground-webfetch.mjs
            ./device/sandbox.mjs
            ./device/runtime-checkpoints.mjs
            ./device/research.mjs
            ./device/research-models.mjs
            ./device/lease.mjs
            ./sandbox/cgroup.mjs
            ./sandbox/inputs.mjs
            ./sandbox/launch.mjs
          ];
          limaForegroundRuntime = pkgs.runCommand "lapspan-lima-foreground-runtime" {
            nativeBuildInputs = [ pkgs.makeWrapper ];
            meta.mainProgram = "lapspan-foreground-lima-guest";
          } ''
            mkdir -p "$out/bin" "$out/lib/lapspan/"{cli,device,sandbox,pi-runtime}
            ln -s ${deviceDelegated} "$out/bin/lapspan-device-delegated"
            ${installForegroundFiles}
            cp ${./cli/foreground-lima-guest.mjs} "$out/lib/lapspan/cli/foreground-lima-guest.mjs"
            cp ${./pi-runtime/model-pipe.mjs} "$out/lib/lapspan/pi-runtime/model-pipe.mjs"
            makeWrapper ${pkgs.nodejs_24}/bin/node "$out/bin/lapspan-foreground-lima-guest" \
              --add-flags "$out/lib/lapspan/cli/foreground-lima-guest.mjs" \
              --set-default LAPSPAN_BWRAP ${pkgs.bubblewrap}/bin/bwrap \
              ${sandboxWrapperFlags pkgs (removeAttrs (foregroundSandboxEnv pkgs) [ "LAPSPAN_BWRAP" ])}
          '';
          cli = pkgs.runCommand "lapspan-cli" {
            nativeBuildInputs = [ pkgs.makeWrapper ];
            meta.mainProgram = "lapspan";
          } ''
            mkdir -p "$out/bin" "$out/lib/lapspan/cli" "$out/lib/lapspan/device" "$out/lib/lapspan/sandbox"
            cp ${./cli/lapspan.mjs} "$out/lib/lapspan/cli/lapspan.mjs"
            cp ${./cli/central-review.mjs} "$out/lib/lapspan/cli/central-review.mjs"
            cp ${./cli/review-snapshot.mjs} "$out/lib/lapspan/cli/review-snapshot.mjs"
            cp ${./cli/project-review-snapshot.mjs} "$out/lib/lapspan/cli/project-review-snapshot.mjs"
            cp ${./cli/foreground.mjs} "$out/lib/lapspan/cli/foreground.mjs"
            cp ${./cli/foreground-lima.mjs} "$out/lib/lapspan/cli/foreground-lima.mjs"
            ${installForegroundFiles}
            ln -s ${cliRuntime} "$out/lib/lapspan/pi-runtime"
            makeWrapper ${cliSettings.runtime.nodejs}/bin/node "$out/bin/lapspan" \
              --add-flags "--experimental-import-meta-resolve $out/lib/lapspan/cli/lapspan.mjs" \
              --prefix PATH : ${pkgs.lib.makeBinPath [ pkgs.git ]} \
              ${sandboxWrapperFlags pkgs (foregroundSandboxEnv pkgs)}
            makeWrapper ${cliSettings.runtime.nodejs}/bin/node "$out/bin/lapspan-review-snapshot" \
              --add-flags "$out/lib/lapspan/cli/project-review-snapshot.mjs" \
              --prefix PATH : ${pkgs.lib.makeBinPath [ pkgs.git ]}
          '';
        in {
          default = rolePackage "orchestrator" definitions.orchestrator;
          lapspan = cli;
          inherit central device device-subscription project-executor research-runtime;
          project-service = projectService;
          web = webAssets;
          design-catalog = designCatalog;
        }
          // pkgs.lib.optionalAttrs pkgs.stdenv.isLinux {
            lima-device-runtime = limaDeviceRuntime false;
            lima-device-runtime-metered = limaDeviceRuntime true;
            lima-foreground-runtime = limaForegroundRuntime;
          }
          // builtins.mapAttrs rolePackage definitions);
    };
}
