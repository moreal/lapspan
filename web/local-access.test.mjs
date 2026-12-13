import test from "node:test";
import assert from "node:assert/strict";
import { readSignInMethods, usePasskey } from "./src/local-access.ts";

test("local entry requires an explicit, exclusive server mode", () => {
  const standard = { oidc: true, token: true };
  assert.deepEqual(readSignInMethods(standard), standard);
  for (const local of ["open", "locked", "session"]) {
    const methods = { oidc: false, token: false, local };
    assert.deepEqual(readSignInMethods(methods), methods);
    assert.throws(() => readSignInMethods({ ...standard, local }));
  }
  for (const local of [true, "yes", "", null]) {
    assert.throws(() => readSignInMethods({ oidc: false, token: false, local }));
  }
});

test("unsupported browsers never request passkey challenges", async () => {
  await assert.rejects(usePasskey("register", assert.fail), /browser/);
});

for (const flow of ["login", "register"]) {
  test(`passkey ${flow} uses native conversions and never finishes a cancelled request`, async (t) => {
    const options = { challenge: "dGVzdA" };
    const converted = { challenge: Uint8Array.from([1, 2]) };
    const assertion = { id: "fixture-id", response: { clientDataJSON: "dGVzdA" } };
    class FixtureCredential {
      static [flow === "register" ? "parseCreationOptionsFromJSON" : "parseRequestOptionsFromJSON"](value) {
        assert.deepEqual(value, options);
        return converted;
      }
      toJSON() { return assertion; }
    }
    let cancelled = true;
    const credentials = {
      async [flow === "register" ? "create" : "get"]({ publicKey }) {
        assert.equal(publicKey, converted);
        if (cancelled) throw new DOMException("Native prompt dismissed", "NotAllowedError");
        return new FixtureCredential();
      },
    };
    Object.defineProperty(globalThis, "PublicKeyCredential", { value: FixtureCredential, configurable: true });
    Object.defineProperty(navigator, "credentials", { value: credentials, configurable: true });
    t.after(() => { delete globalThis.PublicKeyCredential; delete navigator.credentials; });
    const calls = [];
    const request = async (...args) => {
      calls.push(args);
      return { publicKey: options };
    };
    const path = "/v1/operator/passkey/" + flow;
    await assert.rejects(usePasskey(flow, request), /try again/i);
    assert.deepEqual(calls, [[path + "/start", "POST", {}]]);
    cancelled = false;
    calls.length = 0;
    await usePasskey(flow, request);
    assert.deepEqual(calls, [[path + "/start", "POST", {}], [path + "/finish", "POST", assertion]]);
  });
}
