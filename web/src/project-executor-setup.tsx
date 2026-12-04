import { createResource, createSignal, Show } from "solid-js";
import { errorMessage } from "./api";
import { budgetLink } from "./central-routes";
import type { CentralClient, ProjectExecutorPresence } from "./central-api";
import { ModelRateFields } from "./model-rate-fields";
import { downloadNixModule, nixString } from "./nixos-download";
import { createRuntimeToken } from "./runtime-token";
import { ProjectExecutorCredential, type ExecutorCredentialAction } from "./project-executor-credential";

const identifierPattern = "(?!\\.{1,2}$)[A-Za-z0-9_.\\-]{1,128}";
const validId = new RegExp(`^${identifierPattern}$`);

interface ExecutorModel {
  upstreamUrl: string;
  provider: string;
  model: string;
  version: string;
  contextWindow: number;
  maxOutputTokens: number;
}

type GrantResult = {
  grant?: Awaited<ReturnType<CentralClient["executorGrant"]>>;
  error?: string;
};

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
  client: CentralClient;
  presence?: ProjectExecutorPresence;
  canManageGrants: boolean;
  modelManager?: CentralClient;
  onGrantChanged: () => void;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const [draftId, setDraftId] = createSignal("");
  const [pendingId, setPendingId] = createSignal<string>();
  const [includeModel, setIncludeModel] = createSignal(false);
  const [token, setToken] = createSignal("");
  const [formError, setFormError] = createSignal("");
  const [grantResult, { refetch: refreshGrant }] = createResource<GrantResult, string>(() => props.project, async (project, { value }) => {
    try {
      return { grant: await props.client.executorGrant(project) };
    } catch (cause) {
      return { grant: value?.grant, error: errorMessage(cause, "Could not load executor registration.") };
    }
  });
  const grant = () => grantResult()?.grant;
  const lockedId = () => grant()?.executorId ?? pendingId();
  const executorId = () => lockedId() ?? draftId();
  const registrationOpen = () => grant() === null && props.presence?.state === "unconfigured";
  const credentialAction = (): ExecutorCredentialAction | undefined => {
    const stored = grant();
    if (stored?.canReplaceToken && props.presence?.state === "awaiting_connection") {
      return { kind: "replace", version: stored.version };
    }
    if (registrationOpen()) return { kind: "register", executorId: executorId() };
  };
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
          readOnly={Boolean(lockedId())} onInput={(event) => setDraftId(event.currentTarget.value)} />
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
        <ModelRateFields client={props.modelManager} onRateSelected={() => setFormError("")} />
        <label class="field">Context window<input class="input" name="contextWindow" type="number" min={16} max={1_000_000_000} required /></label>
        <label class="field">Maximum output tokens<input class="input" name="maxOutputTokens" type="number" min={16} max={1_000_000_000} required /></label>
      </Show>
      <Show when={formError()}>{(error) => <p class="error" role="alert">{error()}</p>}</Show>
      <div><button class="review-action" type="submit">Download executor NixOS module</button></div>
    </form>
    <Show when={grantResult()?.error}>{(error) =>
      <p class="error" role="alert">{error()} <button type="button" onClick={() => void refreshGrant()}>Retry</button></p>
    }</Show>
    <ProjectExecutorCredential project={props.project} action={credentialAction()}
      visible={registrationOpen() || Boolean(pendingId() || grant())}
      grantManager={props.canManageGrants ? props.client : undefined} validExecutorId={validId.test(executorId())}
      onRegistrationPending={setPendingId} onGrantChanged={() => {
        props.onGrantChanged();
        void refreshGrant();
      }} />
    <Show when={grant() === null && !pendingId()}>
      <details class="executor-setup">
        <summary>File-based executor configuration</summary>
        <p class="field-description">Merge the project entry into Central’s <code>implementationExecutorsFile</code> and deploy Central before starting the checkout host.</p>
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
      </details>
    </Show>
    <ol class="runtime-steps">
      <li>Import the downloaded module on the NixOS host with a current <code>pika-pi</code> flake input in <code>specialArgs.inputs</code>. The checkout must already exist and be writable by its unprivileged owner.</li>
      <li>For modules downloaded without model settings, put <code>pika-pi-model.json</code> next to the module with <code>upstreamUrl</code>, <code>provider</code>, <code>model</code>, <code>version</code>, <code>contextWindow</code>, and <code>maxOutputTokens</code>.</li>
      <li>On the checkout host, provide the registered executor token at <code>/run/secrets/pika-pi-project-executor-token</code> and the model token at <code>/run/secrets/pika-pi-project-model-token</code>.</li>
      <li>Deploy the checkout host. In <a href={budgetLink(props.project)}
        onClick={(event) => props.onFollow(event, budgetLink(props.project))}>Model settings</a>, register the model rate and set the project budget. The connection status above updates when Central receives a poll.</li>
    </ol>
  </>;
}
