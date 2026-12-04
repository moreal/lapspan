import { createSignal, Show } from "solid-js";
import { budgetLink } from "./central-routes";
import { downloadNixModule, nixString } from "./nixos-download";
import { createRuntimeToken } from "./runtime-token";

const identifierPattern = "(?!(?:\\.|\\.)$)[A-Za-z0-9_.\\-]{1,128}";

interface ExecutorModel {
  upstreamUrl: string;
  provider: string;
  model: string;
  version: string;
  contextWindow: number;
  maxOutputTokens: number;
}

function executorModule(settings: {
  project: string;
  centralUrl: string;
  executorId: string;
  checkout: string;
  user: string;
  model?: ExecutorModel;
}): string {
  const model = settings.model;
  const modelValue = model ? `{
    upstreamUrl = ${nixString(model.upstreamUrl)};
    provider = ${nixString(model.provider)};
    model = ${nixString(model.model)};
    version = ${nixString(model.version)};
    contextWindow = ${model.contextWindow};
    maxOutputTokens = ${model.maxOutputTokens};
  }` : "builtins.fromJSON (builtins.readFile ./pika-pi-model.json)";
  return `{ config, inputs, pkgs, ... }:
let
  project = ${nixString(settings.project)};
  centralUrl = ${nixString(settings.centralUrl)};
  executorId = ${nixString(settings.executorId)};
  executorTokenFile = "/run/secrets/pika-pi-project-executor-token";
  model = ${modelValue};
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

export function ProjectExecutorSetup(props: {
  project: string;
  centralUrl: string;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const [executorId, setExecutorId] = createSignal("");
  const [includeModel, setIncludeModel] = createSignal(false);
  const [token, setToken] = createSignal("");
  const [formError, setFormError] = createSignal("");
  const validId = new RegExp(`^${identifierPattern}$`);
  const centralGrant = () => JSON.stringify({ [props.project]: { executorId: executorId(), token: token() } }, null, 2);

  return <>
    <form class="executor-setup" aria-label="NixOS executor configuration" onSubmit={(event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const field = (name: string) => String(fields.get(name) ?? "").trim();
      setFormError("");
      let model: ExecutorModel | undefined;
      if (includeModel()) {
        const upstream = URL.parse(field("upstreamUrl"));
        if (!upstream || upstream.protocol !== "https:" || upstream.pathname !== "/v1/responses" ||
          upstream.username || upstream.password || upstream.href.includes("?") || upstream.href.includes("#")) {
          setFormError("Enter an HTTPS /v1/responses endpoint without credentials, query parameters or a fragment.");
          return;
        }
        const contextWindow = Number(field("contextWindow"));
        const maxOutputTokens = Number(field("maxOutputTokens"));
        if (maxOutputTokens > contextWindow) {
          setFormError("Maximum output tokens must fit within the context window.");
          return;
        }
        model = {
          upstreamUrl: upstream.href, provider: field("provider"), model: field("model"),
          version: field("version"), contextWindow, maxOutputTokens,
        };
      }
      const module = executorModule({
        project: props.project,
        centralUrl: props.centralUrl,
        executorId: executorId(),
        checkout: String(fields.get("checkout")),
        user: String(fields.get("user")),
        model,
      });
      downloadNixModule(`pika-pi-executor-${props.project}.nix`, module);
    }}>
      <label class="field">Executor ID
        <input class="input" name="executorId" required pattern={identifierPattern} value={executorId()}
          onInput={(event) => setExecutorId(event.currentTarget.value)} />
      </label>
      <label class="field">Git checkout path
        <input class="input" name="checkout" required pattern="/[^\u0000-\u001F\u007F]+" placeholder="/var/lib/pika-pi/workspace" />
      </label>
      <label class="field">Checkout owner
        <input class="input" name="user" required pattern="(?!root$)[^\s:]+" placeholder="pika-pi" />
      </label>
      <label class="executor-model-option">
        <input type="checkbox" checked={includeModel()} onChange={(event) => {
          setIncludeModel(event.currentTarget.checked);
          setFormError("");
        }} />
        Include model settings in the module
      </label>
      <Show when={includeModel()}>
        <label class="field">Responses API endpoint
          <input class="input" name="upstreamUrl" type="url" required placeholder="https://provider.example.org/v1/responses" />
        </label>
        <label class="field">Provider ID<input class="input" name="provider" required pattern={identifierPattern} /></label>
        <label class="field">Model ID<input class="input" name="model" required pattern="[A-Za-z0-9\/:@_.\-]{1,256}" /></label>
        <label class="field">Rate version<input class="input" name="version" required pattern={identifierPattern} /></label>
        <label class="field">Context window<input class="input" name="contextWindow" type="number" min={16} max={1_000_000_000} required /></label>
        <label class="field">Maximum output tokens<input class="input" name="maxOutputTokens" type="number" min={16} max={1_000_000_000} required /></label>
      </Show>
      <Show when={formError()}>{(error) => <p class="error" role="alert">{error()}</p>}</Show>
      <div><button class="review-action" type="submit">Download executor NixOS module</button></div>
    </form>
    <div class="executor-setup">
      <h3>Executor credential</h3>
      <p class="field-description">Save the same token in Central and on the checkout host. The module reads credentials from runtime secret files.</p>
      <Show when={token()} fallback={
        <button class="review-action" type="button" disabled={!validId.test(executorId())} onClick={() => setToken(createRuntimeToken())}>
          Generate executor token
        </button>
      }>
        <label class="field">Host token
          <input class="input mono" readOnly value={token()} onFocus={(event) => event.currentTarget.select()} />
        </label>
        <Show when={validId.test(executorId())}>
          <label class="field">Central executor configuration
            <textarea class="input mono" readOnly rows={6} value={centralGrant()} onFocus={(event) => event.currentTarget.select()} />
          </label>
        </Show>
        <button class="review-action" type="button" onClick={() => setToken("")}>Clear generated token</button>
      </Show>
    </div>
    <ol class="runtime-steps">
      <li>Import the downloaded module on the NixOS host. Make the <code>pika-pi</code> flake input available through <code>specialArgs.inputs</code>. The checkout must already exist and be writable by its unprivileged owner.</li>
      <li>For modules downloaded without model settings, put <code>pika-pi-model.json</code> next to the module with <code>upstreamUrl</code>, <code>provider</code>, <code>model</code>, <code>version</code>, <code>contextWindow</code>, and <code>maxOutputTokens</code>.</li>
      <li>Merge the project entry into Central’s <code>services.pika-pi.central.implementationExecutorsFile</code>. On the checkout host, provide the executor token at <code>/run/secrets/pika-pi-project-executor-token</code> and the model token at <code>/run/secrets/pika-pi-project-model-token</code>.</li>
      <li>Deploy Central, then the checkout host. In <a href={budgetLink(props.project)}
        onClick={(event) => props.onFollow(event, budgetLink(props.project))}>Model settings</a>, register the model rate and set the project budget. The connection status above updates when Central receives a poll.</li>
    </ol>
  </>;
}
