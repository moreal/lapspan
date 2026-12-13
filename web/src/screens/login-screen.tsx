import { For, Show, type JSX } from "solid-js";
import { BrandMark, productName } from "../brand-mark";
import { ActionButton, ActionLink, Field, Input, Surface, Text } from "../ui";
import { supportsPasskeys, type SignInMethods } from "../local-access";
import { loginMethods } from "./screen-model";

export function LoginScreen(props: {
  methods?: SignInMethods;
  loading?: boolean;
  oidcHref: string;
  oidcFailed?: boolean;
  token: string;
  busy?: boolean;
  error?: string;
  onTokenChange: (value: string) => void;
  onPasskey?: () => void;
  onRetry?: () => void;
  onSubmit: JSX.EventHandler<HTMLFormElement, SubmitEvent>;
}) {
  const methods = () => loginMethods(props.methods);
  const locked = () => props.methods?.local === "locked";
  return <main class="screen-login">
    <BrandMark />
    <Surface as="section" variant="base" bordered padding="spacious" aria-labelledby="login-title">
      <div class="screen-login-heading">
        <Text role="screen" id="login-title">Welcome to {productName}</Text>
        <Text tone="secondary">{locked() ? "Use your passkey to unlock this local workspace."
          : "Sign in to plan issues, follow implementation work, and review evidence."}</Text>
      </div>
      <Show when={props.loading}><p role="status">Checking available sign-in methods…</p></Show>
      <Show when={props.error}><p class="ui-field-error" role="alert">{props.error}</p></Show>
      <Show when={locked()}>
        <Show when={supportsPasskeys("login")} fallback={<Text tone="secondary">Open this page in a recent browser with passkey support.</Text>}>
          <ActionButton variant="primary" size="large" wide onClick={props.onPasskey}
            busy={props.busy} busyLabel="Waiting for your passkey…">Sign in with passkey</ActionButton>
        </Show>
        <details class="screen-passkey-recovery">
          <summary>Lost access to your passkey?</summary>
          <Text tone="secondary">Try another device that has your passkey. If you no longer have it, ask the operator to restart Central with local access disabled and token sign-in enabled.</Text>
        </details>
      </Show>
      <Show when={props.onRetry && props.error && !props.loading}>
        <ActionButton wide onClick={props.onRetry}>Try again</ActionButton>
      </Show>
      <For each={methods()}>{(method) => method === "oidc" ? <div class="screen-login-method">
        <Show when={props.oidcFailed}><p class="ui-field-error" role="alert">Sign-in failed. Try again or check your operator access.</p></Show>
        <ActionLink variant="primary" size="large" wide href={props.oidcHref}>Sign in with Authentik</ActionLink>
      </div> : <form aria-label="Sign in" onSubmit={props.onSubmit}>
        <Field required value={props.token} onChange={props.onTokenChange}>
          <Field.Label>Operator token</Field.Label>
          <Input type="password" autocomplete="off" />
          <Field.Description>Use the token issued by your {productName} administrator.</Field.Description>
        </Field>
        <ActionButton variant="primary" size="large" wide type="submit" busy={props.busy} busyLabel="Signing in…">Sign in</ActionButton>
      </form>}</For>
      <Show when={!props.loading && !props.methods?.local && methods().length === 0 && !props.error}>
        <p role="status">No sign-in method is available. Check the Central authentication configuration.</p>
      </Show>
    </Surface>
  </main>;
}
