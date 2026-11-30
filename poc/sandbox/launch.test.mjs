import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("launch.mjs", import.meta.url));
const artifact = "declared patch\n";
const digest = createHash("sha256").update(artifact).digest("hex");

function fixture(t) {
  const directory = mkdtempSync("/private/tmp/pika-sandbox-test-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, "source");
  writeFileSync(source, artifact);
  return source;
}

test("rejects a digest mismatch before executing the command", (t) => {
  const source = fixture(t);
  const result = spawnSync(process.execPath, [
    launcher, "--artifact", source, "a".repeat(64), "--", "/bin/echo", "executed",
  ], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /SHA-256 mismatch/);
  assert.equal(result.stdout, "");
});

test("rejects a symlink as the artifact source", (t) => {
  const source = fixture(t);
  const alias = source + "-link";
  symlinkSync(source, alias);
  const result = spawnSync(process.execPath, [
    launcher, "--artifact", alias, digest, "--", "/bin/echo", "executed",
  ], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /artifact source/);
  assert.equal(result.stdout, "");
});

test("requires a staged artifact when the command uses the artifact marker", () => {
  const result = spawnSync(process.execPath, [
    launcher, "--", "/bin/echo", "@PIKA_SANDBOX_INPUT@",
  ], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /artifact marker requires --artifact/);
  assert.equal(result.stdout, "");
});

test("rejects the host project as a trusted runtime directory", () => {
  const project = fileURLToPath(new URL("../..", import.meta.url));
  const result = spawnSync(process.execPath, [
    launcher, "--runtime-dir", project, "--", "/bin/echo", "executed",
  ], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /overly broad runtime directory/);
  assert.equal(result.stdout, "");
});

test("isolates the staged input, scratch, and environment", {
  skip: process.env.PIKA_TEST_MACOS_SANDBOX !== "1",
}, (t) => {
  const source = fixture(t);
  const result = spawnSync(process.execPath, [
    launcher, "--artifact", source, digest, "--", "/bin/bash", "-c", `
      read -r artifact < "$PIKA_SANDBOX_INPUT" || exit 10
      [ "$artifact" = 'declared patch' ] || exit 11
      [ "$2" = "$PIKA_SANDBOX_INPUT" ] || exit 18
      if { printf bad > "$PIKA_SANDBOX_INPUT"; } 2>/dev/null; then exit 12; fi
      if { read -r host < "$1"; } 2>/dev/null; then exit 13; fi
      if { read -r host < /private/etc/hosts; } 2>/dev/null; then exit 14; fi
      if { read -r host < "$3"; } 2>/dev/null; then exit 19; fi
      [ -z "\${PIKA_TEST_CREDENTIAL-}" ] || exit 15
      printf scratch > scratch || exit 16
      shopt -s execfail
      if exec /bin/echo unrestricted; then exit 17; fi
      printf qualified
    `, "probe", source, "@PIKA_SANDBOX_INPUT@", fileURLToPath(import.meta.url),
  ], { encoding: "utf8", env: { ...process.env, PIKA_TEST_CREDENTIAL: "secret" } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "qualified");
});

test("ends a running sandbox when its deadline elapses", {
  skip: process.env.PIKA_TEST_MACOS_SANDBOX !== "1",
}, () => {
  const result = spawnSync(process.execPath, [
    launcher, "--timeout-ms", "750", "--", "/bin/bash", "-c", "printf started; while :; do :; done",
  ], { encoding: "utf8", timeout: 5_000 });
  assert.equal(result.status, 124, result.stderr);
  assert.equal(result.stdout, "started");
});

test("denies loopback connections to a reachable listener", {
  skip: process.env.PIKA_TEST_MACOS_SANDBOX !== "1",
}, async (t) => {
  const server = createServer((socket) => socket.end("available\n"));
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  t.after(() => server.close());
  const command = [
    "/bin/bash", "-c", 'exec 3<>"/dev/tcp/127.0.0.1/$1" && read -r line <&3 && printf "%s" "$line"',
    "probe", String(server.address().port),
  ];
  const run = (executable, args) => new Promise((resolve, reject) => {
    const child = spawn(executable, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  assert.equal((await run(command[0], command.slice(1))).stdout, "available");
  const result = await run(process.execPath, [launcher, "--", ...command]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Operation not permitted/);
  assert.equal(result.stdout, "");
});
