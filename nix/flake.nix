{
  description = "Pika Pi bootstrap role environments";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";

  outputs = { nixpkgs, ... }:
    let
      systems = [ "aarch64-darwin" "x86_64-darwin" "aarch64-linux" "x86_64-linux" ];
      forSystems = nixpkgs.lib.genAttrs systems;
      definitions = {
        orchestrator = ./profiles/orchestrator.nix;
        correctness = ./profiles/correctness.nix;
        tests = ./profiles/tests.nix;
      };
    in {
      nixosModules = {
        central = import ./modules/central.nix;
        device = import ./modules/device.nix;
      };

      devShells = forSystems (system:
        let pkgs = import nixpkgs { inherit system; };
        in {
          default = pkgs.mkShell {
            packages = with pkgs; [ nodejs_24 yarn-berry_4 cargo rustc rustfmt clippy git sqlite ];
          };
        });
      packages = forSystems (system:
        let
          pkgs = import nixpkgs { inherit system; };
          src = pkgs.lib.fileset.toSource {
            root = ../poc/pi-runtime;
            fileset = pkgs.lib.fileset.unions [
              ../poc/pi-runtime/runtime.ts
              ../poc/pi-runtime/review.ts
              ../poc/pi-runtime/roles.toml
              ../poc/pi-runtime/package.json
              ../poc/pi-runtime/yarn.lock
              ../poc/pi-runtime/.yarnrc.yml
              ../poc/pi-runtime/skills
            ];
          };
          package = builtins.fromJSON (builtins.readFile ../poc/pi-runtime/package.json);
          yarn = pkgs.yarn-berry_4-fetcher;
          yarnOfflineCache = yarn.fetchYarnBerryDeps {
            yarnLock = ../poc/pi-runtime/yarn.lock;
            hash = "sha256-eeO1VrT8WiI2bdZD13k3+Tfvbn15iBdkPA3PjNaM+EQ=";
          };
          runtimeFor = { nodejs, piSdkVersion }:
            assert package.dependencies."@earendil-works/pi-coding-agent" == piSdkVersion;
            pkgs.stdenvNoCC.mkDerivation {
              pname = "pika-pi-runtime";
              version = "1";
              inherit src yarnOfflineCache;
              nativeBuildInputs = [ nodejs yarn.yarnBerryConfigHook ];
              env.YARN_ENABLE_SCRIPTS = "0";
              dontBuild = true;
              installPhase = ''
                runHook preInstall
                mkdir -p "$out"
                cp -R node_modules skills runtime.ts review.ts roles.toml package.json "$out/"
                runHook postInstall
              '';
            };
          roleSettings = (builtins.fromTOML (builtins.readFile ../poc/pi-runtime/roles.toml)).roles;
          rolePackage = profile: definition:
            let
              settings = import definition { inherit pkgs; };
              runtime = runtimeFor settings.runtime;
              node = settings.runtime.nodejs;
              inherit (settings) role description;
              executable = "${node}/bin/node";
              manifest = pkgs.writeText "pika-pi-${profile}.json" (builtins.toJSON {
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
                args = [ "--experimental-import-meta-resolve" "bin/pika-pi-runtime" ];
                runtime = "${runtime}";
              });
            in pkgs.runCommand "pika-pi-${profile}" {
              meta.mainProgram = "pika-pi-runtime";
            } ''
              mkdir -p "$out/bin" "$out/share/pika-pi"
              substitute ${./role-entry.mjs} "$out/bin/pika-pi-runtime" \
                --replace-fail '@executable@' '${executable}' \
                --replace-fail '@profile@' '${profile}' \
                --replace-fail '@role@' '${role}' \
                --replace-fail '@runtime@' '${runtime}'
              chmod +x "$out/bin/pika-pi-runtime"
              substitute ${manifest} "$out/share/pika-pi/runtime.json" \
                --replace-fail '"bin/pika-pi-runtime"' "\"$out/bin/pika-pi-runtime\""
            '';
        in { default = rolePackage "orchestrator" definitions.orchestrator; }
          // builtins.mapAttrs rolePackage definitions);
    };
}
