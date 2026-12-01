import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const root = new URL("../", import.meta.url);
const address = process.argv[2] ?? "127.0.0.1:8785";
const base = `http://${address}`;
const temporary = await mkdtemp(join(tmpdir(), "pika-answers-"));
const target = join(temporary, "target");
const state = join(temporary, "state");
const runner = join(temporary, "runner");
const profiles = join(temporary, "profiles.json");
const startedWorker = join(temporary, "worker.pid");
const recoveryLog = join(temporary, "recovery.log");
const interruptedReview = join(temporary, "interrupted-review.pids");
await mkdir(target);
await writeFile(profiles, "{}");
await writeFile(runner, `#!/bin/sh
set -eu
while [ "$#" -gt 0 ]; do
  case "$1" in
    --sandbox) mode="$2"; shift;;
    --output-last-message) output="$2"; shift;;
  esac
  shift
done
prompt=$(cat)
if printf '%s' "$prompt" | grep -q 'Propose checkout line endings'; then
  if [ "$mode" = read-only ]; then
    git diff --cached -- .gitattributes | grep -q '+theme.css text eol=crlf'
    printf '%s\\n' '{"approved":true,"reason":"Only the checkout attributes changed."}' > "$output"
  else
    printf 'theme.css text eol=crlf\\n' > .gitattributes
    printf '%s\\n' '{"status":"ready","summary":"Configured CRLF checkout line endings.","question":"","reason":""}' > "$output"
  fi
  exit 0
fi
case "$prompt" in
  *'Propose a rejected stylesheet'*) color=orange;;
  *'Propose a verified stylesheet'*) color=navy;;
  *'Propose a stylesheet for resumed checks'*) color=cyan;;
  *) color=;;
esac
if [ -n "$color" ]; then
  if [ "$mode" = read-only ]; then
    git diff --cached -- theme.css | grep -q "color: $color"
    printf '%s\\n' '{"approved":true,"reason":"The staged stylesheet matches the requested color."}' > "$output"
  else
    printf 'body { color: %s; }\\n' "$color" > theme.css
    printf '%s\\n' '{"status":"ready","summary":"Updated the stylesheet.","question":"","reason":""}' > "$output"
  fi
  exit 0
fi
if printf '%s' "$prompt" | grep -q 'Recover the review checkpoint'; then
  stage=$(basename "$PWD")
  printf '%s\\n' "$stage" >> "$PIKA_TASK_FIXTURE_RECOVERY_LOG"
  if [ "$stage" = implementation ]; then
    printf 'body { color: purple; }\\n' > theme.css
    printf '%s\\n' '{"status":"ready","summary":"Changed the foreground to purple.","question":"","reason":""}' > "$output"
  elif [ "$stage" = tests ] && [ ! -e "$PIKA_TASK_FIXTURE_INTERRUPTED_REVIEW" ]; then
    trap '' TERM
    sleep 35 &
    printf '%s %s\\n' "$$" "$!" > "$PIKA_TASK_FIXTURE_INTERRUPTED_REVIEW"
    wait
    exit 1
  else
    git diff --cached -- theme.css | grep -q 'color: purple'
    printf '%s\\n' '{"approved":true,"reason":"The patch retains the reviewed purple style."}' > "$output"
  fi
  exit 0
fi
if printf '%s' "$prompt" | grep -q 'Cancel this task while working'; then
  printf '%s\\n' "$$" > "$PIKA_TASK_FIXTURE_WORKER_PID"
  sleep 30
  exit 1
fi
printf '%s' "$prompt" | grep -q 'Keep the stylesheet filename'
printf '%s' "$prompt" | grep -q 'Foreground renders as black'
if [ "$mode" = read-only ]; then
  git diff --cached -- theme.css | grep -q 'color: black'
  printf '%s\\n' '{"approved":true,"reason":"The patch matches the answer."}' > "$output"
elif printf '%s' "$prompt" | grep -q 'Use black'; then
  printf 'body { color: black; }\\n' > theme.css
  printf '%s\\n' '{"status":"ready","summary":"Changed the foreground to black.","question":"","reason":""}' > "$output"
else
  printf '%s\\n' '{"status":"waiting","summary":"The intended colour is ambiguous.","question":"Black or white?","reason":"The choice changes the requested result."}' > "$output"
fi
`, { mode: 0o700 });

const git = (...args) => execFileSync("git", args, { cwd: target, encoding: "utf8" }).trim();
git("init", "-q");
git("config", "user.name", "Fixture");
git("config", "user.email", "fixture@example.org");
git("config", "commit.gpgsign", "false");
await writeFile(join(target, "theme.css"), "body { color: green; }\n");
git("add", "theme.css");
git("commit", "-qm", "Create fixture baseline", "-m", "Assisted-by: Codex:gpt-6.2-sol");
const baseline = git("rev-parse", "HEAD");
let server;
let watcher;
const packagedCli = process.env.PIKA_TEST_TASK_CLI;
const cliExecutable = packagedCli ?? process.execPath;
const cliPrefix = packagedCli ? [] : [fileURLToPath(new URL("cli/pika-pi.mjs", root))];
const cliEnv = { ...process.env, PIKA_SERVICE_URL: base };
const service = fileURLToPath(new URL("service/target/debug/pika-pi-service", root));
const assets = fileURLToPath(new URL("web/dist", root));
function cli(args, input) {
  return execFileSync(cliExecutable, [...cliPrefix, "task", ...args], { encoding: "utf8", input, env: cliEnv });
}
async function waitFor(operation) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const result = await operation();
    if (result) return result;
    await delay(100);
  }
  throw new Error("Timed out waiting for service");
}

function serviceEnv(project = "colors", checks = []) {
  return { ...process.env, PIKA_PROJECT_ROOT: target, PIKA_PROJECT_ID: project, PIKA_IMPLEMENTATION_MODEL: "gpt-6.2-sol",
    PIKA_IMPLEMENTATION_CHECKS: JSON.stringify(checks),
    PIKA_CODEX_EXECUTABLE: runner, PIKA_TASK_FIXTURE_WORKER_PID: startedWorker,
    PIKA_TASK_FIXTURE_RECOVERY_LOG: recoveryLog, PIKA_TASK_FIXTURE_INTERRUPTED_REVIEW: interruptedReview };
}

async function start(project, checks) {
  server = spawn(service, ["serve", address, state, assets, profiles], {
    env: serviceEnv(project, checks),
    stdio: ["ignore", "ignore", "inherit"],
  });
  await waitFor(() => fetch(base).then((response) => response.ok).catch(() => false));
}

async function stop(signal = "SIGTERM") {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const stopped = once(server, "exit");
  server.kill(signal);
  await stopped;
}

async function disconnectWatcher() {
  if (!watcher || watcher.exitCode !== null || watcher.signalCode !== null) return;
  const stopped = once(watcher, "exit");
  watcher.kill();
  await stopped;
}

async function request(path, status, body) {
  const options = body === undefined ? undefined : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  };
  const response = await fetch(base + path, options);
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  return result;
}

async function checkRuntime() {
  if (process.platform !== "linux") return { bash: "/bin/bash", sleep: "/bin/sleep", runtimePaths: [] };
  const { PIKA_FOREGROUND_BASH: bash, PIKA_FOREGROUND_SHELL_CLOSURE: closure, PIKA_BWRAP: bubblewrap } = process.env;
  if (!bash || !closure || !bubblewrap) return undefined;
  const runtimePaths = (await readFile(closure, "utf8")).trim().split("\n");
  for (const path of runtimePaths) {
    const sleep = join(path, "bin/sleep");
    const resolved = await realpath(sleep).catch((error) => {
      if (["ENOENT", "ENOTDIR"].includes(error.code)) return undefined;
      throw error;
    });
    if (resolved) return { bash: await realpath(bash), sleep, runtimePaths };
  }
  throw new Error("The Linux verification runtime closure does not contain sleep");
}

function styleCheck(expectedColor, { bash, runtimePaths }, lineSuffix = "") {
  return {
    id: "styles",
    argv: [bash, "-c", [
      "[[ ! -e .git ]] || exit 2",
      'if { IFS= read -r secret < "$1"; } 2>/dev/null; then exit 3; fi',
      "IFS= read -r line < theme.css || exit 4",
      '[[ -z "${PIKA_TASK_FIXTURE_RECOVERY_LOG-}${PIKA_CODEX_EXECUTABLE-}${PIKA_PROJECT_ROOT-}" ]] || exit 5',
      '[[ $line == "$2" ]]',
    ].join("\n"), "styles", join(target, "theme.css"), `body { color: ${expectedColor}; }${lineSuffix}`],
    timeoutMs: 2_000, runtimePaths,
  };
}

function delayCheck(id, timeoutMs, { sleep, runtimePaths }) {
  return { id, argv: [sleep, "2"], timeoutMs, runtimePaths };
}

function restartCheck({ bash, runtimePaths }) {
  return {
    id: "delay",
    argv: [bash, "-c", [
      'printf "%s\\n" "$$" > "$TMPDIR/check-started" || exit 1',
      'while [[ ! -e "$TMPDIR/check-finish" ]]; do :; done',
    ].join("\n")],
    timeoutMs: 6_000, runtimePaths,
  };
}

function assertCheckEvidence(task, required, expected) {
  const verification = task.implementationVerification;
  assert.match(verification?.policySha256, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(verification).includes(target));
  assert.deepEqual(verification.requiredChecks, required);
  assert.deepEqual(verification.checks.map(({ id, status, attempt }) => [id, status, attempt]), expected);
  for (const check of verification.checks) {
    assert.equal(check.revision, task.revision);
    assert.equal(check.resultTree, task.resultTree);
    assert.equal(check.patchSha256, task.patchSha256);
    assert.ok(Number.isSafeInteger(check.startedAtMs) && check.startedAtMs > 0);
    if (["running", "interrupted"].includes(check.status)) {
      assert.equal(check.durationMs, undefined);
    }
    else {
      assert.ok(Number.isSafeInteger(check.durationMs) && check.durationMs >= 0);
    }
    assert.equal(check.argv, undefined);
    assert.equal(check.stdout, undefined);
    assert.equal(check.stderr, undefined);
  }
}

function submitCheckTask(requestId, outcome) {
  const { id } = JSON.parse(cli(["submit", "colors", "-", requestId], outcome));
  return `/v1/tasks/${id}`;
}

function waitForCheckTask(path) {
  return waitFor(async () => {
    const task = await request(path, 200);
    return ["succeeded", "failed"].includes(task.state) && task;
  });
}

function waitForRunningCheck(path, attempt = 1) {
  return waitFor(async () => {
    const task = await request(path, 200);
    if (task.state === "failed") throw new Error(task.error);
    return task.implementationVerification?.checks.some((check) => check.id === "delay" && check.status === "running" &&
      check.attempt === attempt) && task;
  });
}

function checkScratch(task) {
  return join(state, `${task.id}-implementation`, "check-delay", "scratch");
}

function waitForCheckProcess(task) {
  return waitFor(() => readFile(join(checkScratch(task), "check-started"), "utf8")
    .then((marker) => Number(marker)).catch((error) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    }));
}

function verificationEvents(events) {
  return events.filter(({ kind }) => kind === "verification_progress");
}

function assertCheckEvents(task, events, expected) {
  const progress = verificationEvents(events);
  assert.deepEqual(progress.map(({ state, verification }) => [verification.id, verification.status, verification.attempt, state]), expected);
  for (const { verification } of progress) {
    assert.equal(verification.revision, task.revision);
    assert.equal(verification.resultTree, task.resultTree);
    assert.equal(verification.patchSha256, task.patchSha256);
    assert.ok(!JSON.stringify(verification).includes(target));
  }
}

function watchEvents(task, after = 0) {
  const result = spawnSync(cliExecutable, [...cliPrefix, "task", "watch", task.id, String(after)], {
    encoding: "utf8", env: cliEnv, timeout: 12_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, task.state === "succeeded" ? 0 : 1, result.stderr);
  return result.stdout.trim().split("\n").map((line) => JSON.parse(line));
}

function exited(pid) {
  try { process.kill(pid, 0); }
  catch (error) { if (error.code === "ESRCH") return true; throw error; }
  return false;
}

try {
  await start();
  const outcome = "# Change the foreground\n\nUpdate the text colour in the stylesheet.\n";
  const constraints = ["Keep the stylesheet filename"];
  const criteria = ["Foreground renders as black"];
  const submission = ["submit", "colors", "-", "restartable-work", `--constraint=${constraints[0]}`, `--criterion=${criteria[0]}`];
  const run = JSON.parse(cli(submission, outcome));
  assert.equal(run.project, "colors");
  assert.equal(JSON.parse(cli(submission, outcome)).id, run.id);
  await request("/v1/tasks", 409, { project: "colors", requestId: "restartable-work", outcome: "Different work." });
  await request("/v1/tasks", 404, { project: "foreign", requestId: "wrong-project", outcome });
  const path = `/v1/tasks/${run.id}`;
  let watchOutput = "";
  watcher = spawn(cliExecutable, [...cliPrefix, "task", "watch", run.id], { env: cliEnv, stdio: ["ignore", "pipe", "inherit"] });
  watcher.stdout.setEncoding("utf8").on("data", (chunk) => { watchOutput += chunk; });
  const waiting = await waitFor(async () => {
    const current = await request(path, 200);
    if (current.phase === "failed") throw new Error(current.error);
    return current.phase === "waiting" && current;
  });
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.question.question, "Black or white?");
  assert.equal(git("rev-parse", "HEAD"), baseline);
  assert.deepEqual(JSON.parse(cli(["list", "--project=colors", "--state=waiting"])).map(({ id }) => id), [run.id]);
  assert.deepEqual(JSON.parse(cli(["list", "--project=foreign"])), []);
  const before = await waitFor(() => watchOutput.endsWith("\n") && watchOutput.includes('"phase":"waiting"') &&
    watchOutput.trim().split("\n").map((line) => JSON.parse(line)));
  assert.deepEqual(before.map(({ phase }) => phase), ["queued", "delegated", "waiting"]);
  await disconnectWatcher();
  await stop();
  await start("foreign");
  await request(path, 404);
  await request(`${path}/events`, 404);
  await request(`${path}/answer`, 404, { questionId: waiting.question.id, answer: "Use white" });
  await request(`${path}/cancel`, 404, {});
  await request(`/api/runs/${run.id}`, 404);
  await request(`/api/run-events/${run.id}`, 404);
  await request(`/api/run-answers/${run.id}`, 404, { questionId: waiting.question.id, answer: "Use white" });
  await request(`/api/run-cancellations/${run.id}`, 404, {});
  assert.deepEqual((await request("/api/inventory", 200)).runs, []);
  await stop();
  await start();
  assert.deepEqual((await request(path, 200)).question, waiting.question);
  const endpoint = `${path}/answer`;
  await request(endpoint, 409, { questionId: "stale", answer: "Use white" });
  const answer = { questionId: waiting.question.id, answer: "Use black" };
  const submitted = JSON.parse(cli(["answer", run.id, answer.questionId, "-"], answer.answer));
  assert.equal(submitted.id, run.id);
  const done = await waitFor(async () => {
    const current = await request(path, 200);
    if (current.phase === "failed") throw new Error(current.error);
    return current.phase === "completed" && current;
  });
  assert.equal(done.answers.length, 1);
  assert.equal(done.state, "succeeded");
  assert.deepEqual(done.taskRequest, { requestId: "restartable-work", project: "colors", outcome, constraints, criteria });
  assert.equal(done.answers[0].answer, answer.answer);
  assert.equal(done.commitSha, git("rev-parse", "HEAD"));
  assert.equal(git("show", "HEAD:theme.css"), "body { color: black; }");
  await request(endpoint, 202, answer);
  await request(endpoint, 409, { ...answer, answer: "Use white" });
  const { events } = await request(`${path}/events`, 200);
  assert.deepEqual(events.filter(({ kind }) => !kind).map(({ phase }) => phase),
    ["queued", "delegated", "waiting", "queued", "delegated", "reviewed", "completed"]);
  const replay = cli(["watch", run.id, String(before.at(-1).cursor)]).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(replay, events.slice(before.length));
  assert.equal(JSON.parse(cli(submission, outcome)).commitSha, done.commitSha);

  const cancelled = JSON.parse(cli(["submit", "colors", "-", "cancel-worker"], "Cancel this task while working."));
  const worker = await waitFor(() => readFile(startedWorker, "utf8").then(Number).catch(() => undefined));
  assert.equal(JSON.parse(cli(["cancel", cancelled.id])).state, "cancelled");
  await waitFor(() => exited(worker));
  assert.equal(git("rev-parse", "HEAD"), done.commitSha);
  console.log("PASS Markdown task, reconnect by cursor, restart, answer replay, reviewed Git result, and worker cancellation");

  const overlapping = spawnSync(service, ["serve", address, state, assets, profiles], {
    env: serviceEnv(), encoding: "utf8", timeout: 2_000,
  });
  assert.equal(overlapping.status, 1, overlapping.stderr);
  assert.match(overlapping.stderr, /Could not take ownership of the service state/);
  const rawAdvance = spawnSync(service, ["advance", join(state, "jobs.sqlite"), run.id], {
    env: serviceEnv(), encoding: "utf8", timeout: 2_000,
  });
  assert.equal(rawAdvance.status, 1, rawAdvance.stderr);
  assert.match(rawAdvance.stderr, /The local service owns this database/);

  const recovery = JSON.parse(cli(["submit", "colors", "-", "recover-review"], "Recover the review checkpoint."));
  const recoveryPath = `/v1/tasks/${recovery.id}`;
  const pids = await waitFor(() => readFile(interruptedReview, "utf8").then((value) => {
    const [leader, child] = value.trim().split(" ").map(Number);
    return leader > 0 && child > 0 && [leader, child];
  }).catch(() => undefined));
  const checkpoint = await waitFor(async () => {
    const task = await request(recoveryPath, 200);
    return task.implementationReviews?.some(({ focus, approved }) => focus === "correctness" && approved) && task;
  });
  assert.equal(checkpoint.phase, "delegated");
  assert.equal(checkpoint.implementationReviews.length, 1);
  assert.ok(pids.every((pid) => !exited(pid)));
  const beforeRestart = (await request(`${recoveryPath}/events`, 200)).events;
  const reviewCounts = (events) => events.filter(({ kind }) => kind === "review_progress")
    .map(({ state, resultsCompleted, resultsFailed }) => [state, resultsCompleted, resultsFailed]);
  assert.deepEqual(reviewCounts(beforeRestart), [["running", 1, 0]]);
  await stop("SIGKILL");
  await start();
  assert.ok(pids.every(exited), "The replacement service became ready before prior workers exited");
  const recovered = await waitFor(async () => {
    const task = await request(recoveryPath, 200);
    if (task.phase === "failed") throw new Error(task.error);
    return task.phase === "completed" && task;
  });
  assert.equal(recovered.patchSha256, checkpoint.patchSha256);
  assert.equal(recovered.resultTree, checkpoint.resultTree);
  assert.deepEqual(recovered.implementationSessions.slice(0, 2), checkpoint.implementationSessions);
  const resumedEvents = cli(["watch", recovery.id, String(beforeRestart.at(-1).cursor)])
    .trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(reviewCounts(resumedEvents), [["running", 2, 0]]);
  assert.deepEqual((await readFile(recoveryLog, "utf8")).trim().split("\n").sort(), ["correctness", "implementation", "tests", "tests"]);
  assert.equal(git("rev-parse", "HEAD"), recovered.commitSha);
  assert.equal(git("show", "HEAD:theme.css"), "body { color: purple; }");
  console.log("PASS crash fenced the old process group and restored the validated candidate and completed review");

  const runtime = await checkRuntime();
  if (!runtime) {
    console.log("SKIP required checks on Linux without the Nix foreground Bash, closure, and Bubblewrap environment");
  } else {
    await stop();
    const requiredStyle = styleCheck("navy", runtime);
    await start("colors", [requiredStyle]);
    const failingPath = submitCheckTask("reject-unverified-style", "Propose a rejected stylesheet.");
    const rejected = await waitForCheckTask(failingPath);
    assert.equal(rejected.state, "failed");
    assert.deepEqual(rejected.implementationReviews.map(({ approved }) => approved), [true, true]);
    assertCheckEvidence(rejected, ["styles"], [["styles", "failed", 1]]);
    assertCheckEvents(rejected, watchEvents(rejected), [["styles", "running", 1, "running"], ["styles", "failed", 1, "running"]]);
    assert.equal(git("rev-parse", "HEAD"), recovered.commitSha);
    assert.equal(git("status", "--porcelain"), "");

    const passingPath = submitCheckTask("accept-verified-style", "Propose a verified stylesheet.");
    const verified = await waitForCheckTask(passingPath);
    assert.equal(verified.state, "succeeded", verified.error);
    assertCheckEvidence(verified, ["styles"], [["styles", "passed", 1]]);
    assertCheckEvents(verified, watchEvents(verified), [["styles", "running", 1, "running"], ["styles", "passed", 1, "running"]]);
    assert.equal(verified.implementationVerification.policySha256, rejected.implementationVerification.policySha256);
    assert.equal(verified.commitSha, git("rev-parse", "HEAD"));
    assert.equal(verified.resultTree, git("rev-parse", `${verified.commitSha}^{tree}`));
    assert.equal(git("show", "HEAD:theme.css"), "body { color: navy; }");
    console.log("PASS required check failure preserved Git HEAD despite two approvals, and the passing result matched the committed tree");

    await stop();
    const restartChecks = [styleCheck("cyan", runtime), restartCheck(runtime)];
    await start("colors", restartChecks);
    const checkingPath = submitCheckTask("resume-required-check", "Propose a stylesheet for resumed checks.");
    const checking = await waitForRunningCheck(checkingPath);
    assertCheckEvidence(checking, ["styles", "delay"], [["styles", "passed", 1], ["delay", "running", 1]]);
    const checkerPid = await waitForCheckProcess(checking);
    if (process.platform === "darwin") assert.ok(!exited(checkerPid));
    const checkingEvents = (await request(`${checkingPath}/events`, 200)).events;
    assertCheckEvents(checking, checkingEvents, [
      ["styles", "running", 1, "running"], ["styles", "passed", 1, "running"], ["delay", "running", 1, "running"],
    ]);
    assert.equal(git("rev-parse", "HEAD"), verified.commitSha);
    await stop("SIGKILL");
    await start("colors", restartChecks);
    if (process.platform === "darwin") assert.ok(exited(checkerPid));
    await waitForCheckProcess(await waitForRunningCheck(checkingPath, 2));
    await writeFile(join(checkScratch(checking), "check-finish"), "");
    const checked = await waitForCheckTask(checkingPath);
    assert.equal(checked.state, "succeeded", checked.error);
    assertCheckEvidence(checked, ["styles", "delay"], [
      ["styles", "passed", 1], ["delay", "interrupted", 1], ["delay", "passed", 2],
    ]);
    assertCheckEvents(checked, watchEvents(checked, checkingEvents.at(-1).cursor), [
      ["delay", "interrupted", 1, "running"], ["delay", "running", 2, "running"], ["delay", "passed", 2, "running"],
    ]);
    assert.deepEqual(checked.implementationVerification.checks[0], checking.implementationVerification.checks[0]);
    assert.equal(git("rev-parse", "HEAD"), checked.commitSha);
    assert.equal(git("show", "HEAD:theme.css"), "body { color: cyan; }");
    console.log("PASS restart reused the completed check and retried the interrupted check before committing");

    await stop();
    await start("colors", [delayCheck("deadline", 150, runtime)]);
    const timeoutPath = submitCheckTask("required-check-deadline", "Propose a verified stylesheet.");
    const timedOut = await waitForCheckTask(timeoutPath);
    assert.equal(timedOut.state, "failed");
    assertCheckEvidence(timedOut, ["deadline"], [["deadline", "timed_out", 1]]);
    assertCheckEvents(timedOut, watchEvents(timedOut), [["deadline", "running", 1, "running"], ["deadline", "timed_out", 1, "running"]]);
    assert.equal(git("rev-parse", "HEAD"), checked.commitSha);
    assert.equal(git("status", "--porcelain"), "");
    console.log("PASS an expired verification deadline blocked application");

    await stop();
    await start("colors", [restartCheck(runtime)]);
    const cancelPath = submitCheckTask("cancel-required-check", "Propose a verified stylesheet.");
    const running = await waitForRunningCheck(cancelPath);
    const cancelledPid = await waitForCheckProcess(running);
    const cancelEvents = (await request(`${cancelPath}/events`, 200)).events;
    assertCheckEvents(running, cancelEvents, [["delay", "running", 1, "running"]]);
    const cancelledCheck = JSON.parse(cli(["cancel", running.id]));
    assert.equal(cancelledCheck.state, "cancelled");
    assertCheckEvidence(cancelledCheck, ["delay"], [["delay", "interrupted", 1]]);
    assertCheckEvents(cancelledCheck, watchEvents(cancelledCheck, cancelEvents.at(-1).cursor), [["delay", "interrupted", 1, "cancelled"]]);
    if (process.platform === "darwin") await waitFor(() => exited(cancelledPid));
    assert.equal(git("rev-parse", "HEAD"), checked.commitSha);
    assert.equal(git("status", "--porcelain"), "");
    console.log("PASS a running check was cancelled and its terminal event replayed from the previous cursor");

    await stop();
    let driftCheck = restartCheck(runtime);
    let replaceChecker = async () => ({ ...driftCheck, timeoutMs: driftCheck.timeoutMs + 1 });
    if (process.platform === "darwin") {
      const checker = join(await realpath(temporary), "required-check");
      await copyFile(runtime.bash, checker);
      await chmod(checker, 0o700);
      execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", checker], { stdio: "pipe" });
      driftCheck = restartCheck({ ...runtime, bash: checker });
      replaceChecker = async () => {
        const replacement = checker + ".replacement";
        await copyFile(runtime.sleep, replacement);
        await chmod(replacement, 0o700);
        execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", replacement], { stdio: "pipe" });
        await rename(replacement, checker);
        return driftCheck;
      };
    }
    await start("colors", [driftCheck]);
    const driftPath = submitCheckTask("changed-required-check", "Propose a verified stylesheet.");
    const beforeDrift = await waitForRunningCheck(driftPath);
    const driftPid = await waitForCheckProcess(beforeDrift);
    const beforeDriftEvents = (await request(`${driftPath}/events`, 200)).events;
    await stop("SIGKILL");
    await start("colors", [await replaceChecker()]);
    if (process.platform === "darwin") assert.ok(exited(driftPid));
    const changed = await waitForCheckTask(driftPath);
    assert.equal(changed.state, "failed");
    assert.equal(changed.implementationVerification.policySha256, beforeDrift.implementationVerification.policySha256);
    assertCheckEvidence(changed, ["delay"], [["delay", "interrupted", 1]]);
    assertCheckEvents(changed, watchEvents(changed, beforeDriftEvents.at(-1).cursor), [["delay", "interrupted", 1, "failed"]]);
    assert.equal(git("rev-parse", "HEAD"), checked.commitSha);
    assert.equal(git("status", "--porcelain"), "");
    console.log("PASS a changed checker policy after restart preserved the interrupted attempt and blocked application");

    await stop();
    await start("colors", [styleCheck("cyan", runtime, "\r")]);
    const attrsPath = submitCheckTask("verify-checked-out-attributes", "Propose checkout line endings.");
    const attributes = await waitForCheckTask(attrsPath);
    assert.equal(attributes.state, "succeeded", attributes.error);
    assertCheckEvidence(attributes, ["styles"], [["styles", "passed", 1]]);
    assert.equal(git("rev-parse", "HEAD"), attributes.commitSha);
    assert.equal(git("diff-tree", "--no-commit-id", "--name-only", "-r", attributes.commitSha), ".gitattributes");
    assert.equal(git("show", "HEAD:theme.css"), "body { color: cyan; }");
    console.log("PASS verification materialized the new line-ending attributes for an unchanged file");
  }
} finally {
  await disconnectWatcher();
  await stop();
  await rm(temporary, { recursive: true, force: true });
}
