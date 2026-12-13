import { createSignal } from "solid-js";
import { expect, fn, screen, waitFor } from "storybook/test";
import preview from "../../.storybook/preview";
import { LoginScreen } from "./login-screen";
import { PasskeySetup } from "./passkey-setup";

const meta = preview.meta({
  title: "Screens/Login",
  parameters: { layout: "fullscreen" },
});

const renderSignedOut = () => {
  const [token, setToken] = createSignal("");
  return <LoginScreen methods={{ oidc: true, token: true }} oidcHref="#authentik" token={token()}
    onTokenChange={setToken} onSubmit={(event) => event.preventDefault()} />;
};

export const SignedOut = meta.story({
  render: renderSignedOut,
  play: async ({ canvas, userEvent }) => {
    await expect(canvas.getByRole("heading", { name: "Welcome to Lapspan" })).toBeVisible();
    const token = canvas.getByLabelText("Operator token");
    await userEvent.type(token, "fixture-token");
    await expect(token).toHaveValue("fixture-token");
    await expect(canvas.getByRole("link", { name: "Sign in with Authentik" })).toBeVisible();
  },
});

export const Loading = meta.story({ render: () => <LoginScreen loading oidcHref="#" token="" onTokenChange={fn()} onSubmit={fn()} /> });
export const Error = meta.story({ render: () => <LoginScreen error="Central authentication is unavailable." oidcHref="#" token="" onTokenChange={fn()} onSubmit={fn()} /> });
export const OidcFailed = meta.story({ render: () => <LoginScreen methods={{ oidc: true, token: false }} oidcFailed oidcHref="#retry" token="" onTokenChange={fn()} onSubmit={fn()} /> });
export const Busy = meta.story({ render: () => <LoginScreen methods={{ oidc: false, token: true }} busy oidcHref="#" token="fixture" onTokenChange={fn()} onSubmit={fn()} /> });
export const LocalLocked = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false }, theme: "dark" },
  render: () => {
    const [error, setError] = createSignal("");
    return <LoginScreen methods={{ oidc: false, token: false, local: "locked" }}
      oidcHref="#" token="" onTokenChange={fn()} onSubmit={fn()} error={error()}
      onPasskey={() => setError("Passkey verification was cancelled or timed out. Try again.")} />;
  },
  play: async ({ canvas, userEvent }) => {
    const unlock = canvas.getByRole("button", { name: "Sign in with passkey" });
    await expect(canvas.queryByLabelText("Operator token")).toBeNull();
    await expect(canvas.queryByText(/No sign-in method/)).toBeNull();
    await userEvent.click(unlock);
    await expect(canvas.getByRole("alert")).toHaveTextContent(/Try again/);
    await expect(unlock).toBeEnabled();
    await userEvent.click(canvas.getByText("Lost access to your passkey?"));
    await expect(canvas.getByText(/another device/)).toBeVisible();
  },
});
export const LocalSetup = meta.story({
  parameters: { layout: "centered" },
  render: () => <PasskeySetup register={async () => { throw new globalThis.Error("Passkey verification was cancelled. Try again."); }} />,
  play: async ({ canvas, userEvent }) => {
    const setup = canvas.getByRole("button", { name: "Set up passkey" });
    await userEvent.click(setup);
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Protect this workspace" })).toBeVisible());
    await expect(screen.getByText(/new sessions will require/)).toBeVisible();
    const create = screen.getByRole("button", { name: "Create passkey" });
    await userEvent.click(create);
    await expect(screen.getByRole("alert")).toHaveTextContent(/Try again/);
    await expect(create).toBeEnabled();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(setup).toHaveFocus());
    await userEvent.click(setup);
    await waitFor(() => expect(screen.getByRole("dialog")).toBeVisible());
    await expect(screen.queryByRole("alert")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(setup).toHaveFocus());
  },
});
export const Mobile320Dark = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false }, theme: "dark", motion: "reduce" },
  render: renderSignedOut,
  play: async ({ canvas }) => {
    await expect(canvas.getByRole("heading", { name: "Welcome to Lapspan" })).toBeVisible();
  },
});
