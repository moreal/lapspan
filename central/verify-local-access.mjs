import assert from "node:assert/strict";
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../web/package.json", import.meta.url))("playwright");
const origin = process.argv[2];
assert.match(origin, /^http:\/\/localhost:\d+$/);
assert.equal(process.env.LAPSPAN_DISPOSABLE_WORKSPACE, "1", "Use a disposable database for virtual passkey enrollment");
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(7500);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport: "internal", hasResidentKey: true,
    hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
  }});
  const path = "/workspace/research-http/-/research";
  await page.goto(origin.replace("localhost", "127.0.0.1") + path);
  assert.equal(page.url(), origin + path);
  const button = name => page.getByRole("button", { name, exact: true });
  const post = path => page.evaluate(async path => (await fetch(path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  })).status, path);
  assert.equal(await post("/v1/operator/passkey/register/finish"), 401);
  await button("Set up passkey").click();
  await button("Create passkey").click();
  await button("Sign out").waitFor();
  await page.reload();
  await button("Sign out").click();
  await button("Sign in with passkey").waitFor();
  assert.equal(await page.evaluate(async () => (await fetch("/v1/operator/session")).status), 401);
  assert.equal(await post("/v1/operator/passkey/register/start"), 409);
  assert.equal(await page.evaluate(async () => (await fetch("/v1/operator/session", {
    headers: { "x-lapspan-internal-local-access": "open" },
  })).status), 401);
  await button("Sign in with passkey").click();
  await button("Sign out").waitFor();
  assert.equal(page.url(), origin + path);
  console.log("Local entry, enrollment, reload, logout, lock and WebAuthn sign-in passed");
} finally {
  await browser.close();
}
