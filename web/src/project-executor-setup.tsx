import { downloadNixModule, nixString } from "./nixos-download";

function executorModule(settings: {
  project: string;
  centralUrl: string;
  executorId: string;
  checkout: string;
  user: string;
}): string {
  return `{ config, inputs, pkgs, ... }:
let
  project = ${nixString(settings.project)};
  centralUrl = ${nixString(settings.centralUrl)};
  executorId = ${nixString(settings.executorId)};
  executorTokenFile = "/run/secrets/pika-pi-project-executor-token";
  model = builtins.fromJSON (builtins.readFile ./pika-pi-model.json);
in
{
  imports = [
    inputs.pika-pi.nixosModules.project-service
    inputs.pika-pi.nixosModules.project-executor
  ];

  services.pika-pi.project-service = {
    enable = true;
    inherit project;
    checkout = ${nixString(settings.checkout)};
    user = ${nixString(settings.user)};
    implementationBackend = "pi";
    projectPiResourceLimits = true;
    modelGateway = {
      configFile = toString (pkgs.writeText "pika-pi-project-model.json" (builtins.toJSON {
        inherit centralUrl executorId;
        inherit (model) upstreamUrl provider model version contextWindow maxOutputTokens;
      }));
      inherit executorTokenFile;
      upstreamTokenFile = "/run/secrets/pika-pi-project-model-token";
    };
  };

  services.pika-pi.project-executor = {
    enable = true;
    inherit project centralUrl executorId;
    localUrl = "http://127.0.0.1:\${toString config.services.pika-pi.project-service.port}";
    tokenFile = executorTokenFile;
  };

  systemd.services.pika-pi-project-executor = {
    wants = [ "pika-pi-project-service.service" ];
    after = [ "pika-pi-project-service.service" ];
  };
}
`;
}

export function ProjectExecutorSetup(props: { project: string; centralUrl: string }) {
  return <>
    <form class="executor-setup" aria-label="NixOS executor configuration" onSubmit={(event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const executorId = String(fields.get("executorId"));
      const module = executorModule({
        project: props.project,
        centralUrl: props.centralUrl,
        executorId,
        checkout: String(fields.get("checkout")),
        user: String(fields.get("user")),
      });
      downloadNixModule(`pika-pi-executor-${props.project}.nix`, module);
    }}>
      <label class="field">Executor ID
        <input class="input" name="executorId" required pattern="(?!(?:\.|\.\.)$)[A-Za-z0-9_.\-]{1,128}" />
      </label>
      <label class="field">Git checkout path
        <input class="input" name="checkout" required pattern="/[^\u0000-\u001F\u007F]+" placeholder="/var/lib/pika-pi/workspace" />
      </label>
      <label class="field">Checkout owner
        <input class="input" name="user" required pattern="(?!root$)[^\s:]+" placeholder="pika-pi" />
      </label>
      <div><button class="review-action" type="submit">Download executor NixOS module</button></div>
    </form>
    <ol class="runtime-steps">
      <li>Import the downloaded module on the NixOS host. Make the <code>pika-pi</code> flake input available through <code>specialArgs.inputs</code>. The checkout must already exist and be writable by its unprivileged owner.</li>
      <li>Put <code>pika-pi-model.json</code> next to the module with <code>upstreamUrl</code>, <code>provider</code>, <code>model</code>, <code>version</code>, <code>contextWindow</code>, and <code>maxOutputTokens</code>.</li>
      <li>Generate an executor token with <code>openssl rand -hex 32</code>. Set the project ID, executor ID, and token in Central’s <code>services.pika-pi.central.implementationExecutorsFile</code>. On the checkout host, provide this token at <code>/run/secrets/pika-pi-project-executor-token</code> and the model token at <code>/run/secrets/pika-pi-project-model-token</code>.</li>
      <li>Deploy Central, then the checkout host. Register the model rate and set the project budget in Central. The connection status above updates when Central receives a poll.</li>
    </ol>
  </>;
}
