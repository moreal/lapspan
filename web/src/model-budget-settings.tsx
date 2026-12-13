import { FormField } from "./ui/form-field";
import { createSignal, onCleanup, Show, type JSX } from "solid-js";
import { errorMessage, RunRequestError } from "./api";
import { usdPerMillionToNanoUsdPerToken, usdToNanoUsd } from "./budget";
import { centralClient, type CentralClient } from "./central-api";
import { ModelRateCatalog } from "./model-rate-catalog";
import { ActionButton, Surface } from "./ui";

const identifierPattern = "(?!\\.{1,2}$)[A-Za-z0-9_.\\-]{1,128}";
const modelPattern = "[A-Za-z0-9_.:\\/@\\-]{1,256}";

function budgetAction(
  modelManager: () => CentralClient | undefined,
  save: (client: CentralClient, field: (name: string) => string, signal: AbortSignal) => Promise<string>,
) {
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [saved, setSaved] = createSignal("");
  const submit: JSX.EventHandler<HTMLFormElement, SubmitEvent> = async (event) => {
    event.preventDefault();
    if (busy()) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const field = (name: string) => String(data.get(name) ?? "").trim();
    const token = form.querySelector<HTMLInputElement>('input[name="adminToken"]');
    if (token) token.value = "";
    setBusy(true);
    setSaved("");
    setError("");
    try {
      setSaved(await save(modelManager() ?? centralClient(field("adminToken")), field, controller.signal));
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorMessage(cause, "Could not save the model settings."));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, saved, submit };
}

function AdminToken(props: { disabled: boolean }) {
  return <FormField.Input label="Central admin token" name="adminToken" type="password" autocomplete="off" required disabled={props.disabled} />;
}

export function ModelBudgetSettings(props: { project: string; modelManager?: CentralClient; onBudgetSaved: () => void }) {
  const modelManager = () => props.modelManager;
  const [uncapped, setUncapped] = createSignal(false);
  const [rateRevision, setRateRevision] = createSignal(0);
  const budget = budgetAction(modelManager, async (client, field, signal) => {
    const limit = field("uncapped") ? null : usdToNanoUsd(field("budgetUsd"));
    await client.setModelBudget(props.project, limit, signal);
    props.onBudgetSaved();
    return "Project budget saved.";
  });
  const rate = budgetAction(modelManager, async (client, field, signal) => {
    const provider = field("provider");
    const model = field("model");
    const version = field("version");
    try {
      await client.registerModelRate({ provider, model, version, nanoUsdPerToken: {
        input: usdPerMillionToNanoUsdPerToken(field("input")),
        output: usdPerMillionToNanoUsdPerToken(field("output")),
        cacheRead: usdPerMillionToNanoUsdPerToken(field("cacheRead")),
        cacheWrite: usdPerMillionToNanoUsdPerToken(field("cacheWrite")),
      } }, signal);
    } catch (cause) {
      if (cause instanceof RunRequestError && cause.status === 409) {
        throw new Error("This rate version already has different prices. Use a new rate version.");
      }
      throw cause;
    }
    setRateRevision((revision) => revision + 1);
    return `Model rate saved for ${model} (${version}).`;
  });

  return <Show when={window.isSecureContext} fallback={<p>Open the workspace over HTTPS to manage model settings.</p>}>
    <Surface as="section" bordered class="issue-detail" aria-labelledby="model-limit-settings">
      <h2 id="model-limit-settings">Project spending limit</h2>
      <form aria-label="Set project budget" onSubmit={budget.submit} autocomplete="off">
        <FormField.Input label="Budget limit (USD)" description="Enter 0 to hold paid model requests for this project." name="budgetUsd" inputmode="decimal" maxlength={20}
            required={!uncapped()} disabled={uncapped() || budget.busy()} />
        <FormField.Checkbox label="No spending limit" name="uncapped" checked={uncapped()} disabled={budget.busy()}
          onChange={(event) => setUncapped(event.currentTarget.checked)} />
        <Show when={!modelManager()}><AdminToken disabled={budget.busy()} /></Show>
        <Show when={budget.error()}><p class="error" role="alert">{budget.error()}</p></Show>
        <Show when={budget.saved()}><p role="status">{budget.saved()}</p></Show>
        <div><ActionButton variant="primary" type="submit" disabled={budget.busy()}>Save project budget</ActionButton></div>
      </form>
    </Surface>
    <Show when={modelManager()}>{(client) => <ModelRateCatalog client={client()} revision={rateRevision()} />}</Show>
    <Surface as="section" bordered class="issue-detail" aria-labelledby="model-rate-settings">
      <h2 id="model-rate-settings">Register a model rate</h2>
      <p class="muted">Use the provider, model and rate version configured on the Device or project executor. Set prices in USD per million tokens.</p>
      <form aria-label="Register a model rate" onSubmit={rate.submit} autocomplete="off">
        <FormField.Input label="Provider ID" name="provider" required pattern={identifierPattern} disabled={rate.busy()} />
        <FormField.Input label="Model ID" name="model" required pattern={modelPattern} disabled={rate.busy()} />
        <FormField.Input label="Rate version" name="version" required pattern={identifierPattern} disabled={rate.busy()} />
        <FormField.Input label="Uncached input" name="input" inputmode="decimal" required maxlength={11} disabled={rate.busy()} />
        <FormField.Input label="Output" name="output" inputmode="decimal" required maxlength={11} disabled={rate.busy()} />
        <FormField.Input label="Cache read" name="cacheRead" inputmode="decimal" required maxlength={11} disabled={rate.busy()} />
        <FormField.Input label="Cache write" name="cacheWrite" inputmode="decimal" required maxlength={11} disabled={rate.busy()} />
        <Show when={!modelManager()}><AdminToken disabled={rate.busy()} /></Show>
        <Show when={rate.error()}><p class="error" role="alert">{rate.error()}</p></Show>
        <Show when={rate.saved()}><p role="status">{rate.saved()}</p></Show>
        <div><ActionButton variant="primary" type="submit" disabled={rate.busy()}>Save model rate</ActionButton></div>
      </form>
    </Surface>
  </Show>;
}
