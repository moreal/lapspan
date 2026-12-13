export type LocalAccess = "open" | "locked" | "session";
export type SignInMethods = { oidc: boolean; token: boolean; local?: LocalAccess };

export function readSignInMethods(value: Record<string, unknown>): SignInMethods {
  const { oidc, token, local } = value;
  if (typeof oidc === "boolean" && typeof token === "boolean") {
    if (local === undefined) return { oidc, token };
    if (!oidc && !token && (local === "open" || local === "locked" || local === "session")) {
      return { oidc, token, local };
    }
  }
  throw new Error("Central returned an unexpected sign-in configuration.");
}

type PasskeyFlow = "register" | "login";

export function supportsPasskeys(flow: PasskeyFlow) {
  return typeof PublicKeyCredential !== "undefined" && typeof PublicKeyCredential.prototype.toJSON === "function" &&
    (flow === "register"
      ? typeof PublicKeyCredential.parseCreationOptionsFromJSON === "function" && typeof navigator.credentials?.create === "function"
      : typeof PublicKeyCredential.parseRequestOptionsFromJSON === "function" && typeof navigator.credentials?.get === "function");
}

export async function usePasskey(flow: PasskeyFlow, request: (path: string, method: string, payload: unknown) => Promise<unknown>) {
  if (!supportsPasskeys(flow)) throw new Error("Use a recent browser with passkey support.");
  const path = "/v1/operator/passkey/" + flow;
  const options = await request(path + "/start", "POST", {});
  if (!options || typeof options !== "object" || !("publicKey" in options) || !options.publicKey) {
    throw new Error("Central did not return a passkey challenge. Try again.");
  }
  let credential: Credential | null;
  try {
    credential = flow === "register"
      ? await navigator.credentials.create({
        publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options.publicKey as PublicKeyCredentialCreationOptionsJSON),
      })
      : await navigator.credentials.get({
        publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options.publicKey as PublicKeyCredentialRequestOptionsJSON),
      });
  } catch (cause) {
    if (cause instanceof DOMException && (cause.name === "NotAllowedError" || cause.name === "AbortError")) {
      throw new Error("Passkey verification was cancelled or timed out. Try again.");
    }
    throw new Error("Could not use a passkey here. Check your browser and device settings, then try again.");
  }
  if (!(credential instanceof PublicKeyCredential)) throw new Error("No passkey was selected. Try again.");
  await request(path + "/finish", "POST", credential.toJSON());
}
