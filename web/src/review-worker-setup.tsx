import { createSignal, Show } from "solid-js";
import { budgetLink, deviceSetupLink } from "./central-routes";
import { downloadText } from "./text-download";

const identifierPattern = "(?!\\.{1,2}$)[A-Za-z0-9_.\\-]{1,128}";
const modelPattern = "[A-Za-z0-9_.:\\/@\\-]{1,256}";

export function ReviewWorkerSetup(props: {
  project: string;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const [error, setError] = createSignal("");
  const [exported, setExported] = createSignal(false);
  const enrollment = () => deviceSetupLink(props.project);
  const budget = () => budgetLink(props.project);

  return <section class="card issue-detail" aria-labelledby="review-model-heading">
    <h2 id="review-model-heading">Review model configuration</h2>
    <p>Choose a Chat Completions model for the Device’s bundled review profiles.</p>
    <p class="muted">For a new host, <a href={enrollment()} onClick={(event) => props.onFollow(event, enrollment())}>register a Device</a> first.</p>
    <form aria-label="Review model configuration" onInput={() => { setError(""); setExported(false); }} onSubmit={(event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const field = (name: string) => String(fields.get(name) ?? "").trim();
      const endpoint = URL.parse(field("endpoint"));
      if (!endpoint || endpoint.protocol !== "https:" || !endpoint.pathname.endsWith("/chat/completions") ||
        endpoint.username || endpoint.password || endpoint.href.includes("?") || endpoint.href.includes("#")) {
        setError("Enter an HTTPS endpoint ending in /chat/completions without credentials, a query or a fragment.");
        return;
      }
      const contextWindow = Number(field("contextWindow"));
      const maxTokens = Number(field("maxTokens"));
      if (maxTokens > contextWindow) {
        setError("Maximum output tokens must fit within the context window.");
        return;
      }
      const config = {
        endpoint: endpoint.href,
        provider: field("provider"),
        id: field("model"),
        version: field("version"),
        contextWindow,
        maxTokens,
      };
      downloadText("review-model.json", JSON.stringify(config, null, 2) + "\n", "application/json");
      setExported(true);
    }}>
      <label class="field">Chat Completions endpoint<input class="input" name="endpoint" type="url" required
        placeholder="https://provider.example.org/v1/chat/completions" /></label>
      <label class="field">Provider ID<input class="input" name="provider" required pattern={identifierPattern} /></label>
      <label class="field">Model ID<input class="input" name="model" required pattern={modelPattern} /></label>
      <label class="field">Rate version<input class="input" name="version" required pattern={identifierPattern} /></label>
      <label class="field">Context window<input class="input" name="contextWindow" type="number" required min={1} max={1_000_000_000} /></label>
      <label class="field">Maximum output tokens<input class="input" name="maxTokens" type="number" required min={1} max={1_000_000_000} /></label>
      <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
      <div><button class="review-action" type="submit">Download review model JSON</button></div>
      <Show when={exported()}><p role="status">Review model configuration ready to install on the host.</p></Show>
    </form>
    <h3>Start the workers</h3>
    <ol class="runtime-steps">
      <li>On NixOS, set <code>modelConfigFile</code> to the downloaded JSON on the Device. The enrollment module reads <code>/etc/pika-pi/review-model.json</code> by default.</li>
      <li>Save the provider token in the Device’s secret store and set <code>modelTokenFile</code> to its runtime path. In homelab, use the Device host’s <code>model_token</code> SOPS field.</li>
      <li>Use <a href={budget()} onClick={(event) => props.onFollow(event, budget())}>Model settings</a> to register the matching provider, model and rate version and set the project’s budget.</li>
      <li>Set <code>enrollmentOnly</code> to <code>false</code> and apply the host configuration. Check <code>systemctl status pika-pi-device</code> and confirm the workers appear below.</li>
    </ol>
    <details>
      <summary>Using a standalone Device daemon</summary>
      <p>Point <code>PIKA_DEVICE_MODEL_CONFIG_FILE</code> at the JSON and <code>PIKA_DEVICE_MODEL_TOKEN_FILE</code> at the token file. Enable <code>modelBroker</code> in each model-backed profile.</p>
    </details>
  </section>;
}
