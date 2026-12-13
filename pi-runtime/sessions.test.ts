import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("a separate CLI process resumes the recorded Pi conversation, skill selection, and role", async (context) => {
  const temporary = await mkdtemp(join(tmpdir(), "lapspan-session-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  const config = join(temporary, ".lapspan");
  const file = join(config, "skill", "SKILL.md");
  await mkdir(join(config, "skill"), { recursive: true });
  const skill = (content: string) => writeFile(file, `---\nname: session-skill\ndescription: Test skill\n---\n${content}`);
  const profile = (role: string, skills: string) => writeFile(join(config, "config.toml"), `
[skills]
session-skill = "skill/SKILL.md"
[agents.lapspan-session-test]
role = "${role}"
skills = ${skills}
`);
  await profile("reviewer", '["session-skill"]');
  await skill("First version.");
  function cli(args: string[], input: string) {
    const command = process.env.LAPSPAN_TEST_CLI ?? join(import.meta.dirname, "..", "cli", "lapspan.mjs");
    const result = spawnSync(command, args, {
      cwd: temporary, input, encoding: "utf8",
      env: { ...process.env, LAPSPAN_SESSIONS_DIR: join(temporary, "sessions") },
    });
    assert.ifError(result.error);
    return result;
  }
  const first = cli(["run", "--fixture", "lapspan-session-test", "-"], "First prompt.");
  assert.equal(first.status, 0, first.stderr);
  const saved = JSON.parse(first.stdout);
  assert.equal(saved.role, "reviewer");
  assert.match(saved.reply, /First version/);
  await profile("orchestrator", "[]");
  await skill("Second version.");
  const second = cli(["resume", "--fixture", saved.sessionId, "-"], "Second prompt.");
  assert.equal(second.status, 0, second.stderr);
  const resumed = JSON.parse(second.stdout);
  assert.equal(resumed.sessionId, saved.sessionId);
  assert.equal(resumed.role, "reviewer");
  assert.notEqual(resumed.span.traceId, saved.span.traceId);
  assert.deepEqual(resumed.skills, ["session-skill"]);
  assert.deepEqual(resumed.messages.filter(({ role }: { role: string }) => role === "user").map(({ text }: { text: string }) => text),
    ["First prompt.", "Second prompt."]);
  assert.match(resumed.reply, /Second version/);
  const profilePath = join(temporary, "sessions", saved.sessionId, "profile.json");
  const stored = JSON.parse(await readFile(profilePath, "utf8"));
  assert.equal(stored.role, "reviewer");
  delete stored.role;
  await writeFile(profilePath, JSON.stringify(stored));
  await profile("reviewer", "[]");
  const legacy = cli(["resume", "--fixture", saved.sessionId, "-"], "Legacy profile.");
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(JSON.parse(legacy.stdout).role, "orchestrator");
  await rm(file);
  const missing = cli(["resume", "--fixture", saved.sessionId, "-"], "Third prompt.");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Cannot read selected skill session-skill/);
  await writeFile(join(config, "config.toml"), "");
  const deleted = cli(["resume", "--fixture", saved.sessionId, "-"], "Third prompt.");
  assert.equal(deleted.status, 1);
  assert.match(deleted.stderr, /Unknown agent lapspan-session-test/);
});

test("the renamed CLI finds legacy settings and sessions while preferring Lapspan paths", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "lapspan-legacy-session-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const project = join(home, "project");
  const legacyProjectConfig = join(project, ".pika-pi");
  const projectConfig = join(project, ".lapspan");
  const legacyUserConfig = join(home, ".config", "pika-pi");
  const userConfig = join(home, ".config", "lapspan");
  const legacySessions = join(home, ".local", "state", "pika-pi", "sessions");
  const sessions = join(home, ".local", "state", "lapspan", "sessions");
  for (const directory of [legacyProjectConfig, projectConfig, legacyUserConfig, userConfig]) {
    await mkdir(directory, { recursive: true });
  }
  await writeFile(join(legacyUserConfig, "config.toml"), '[agents.reader]\ninstructions = "Legacy user settings"\n');
  await writeFile(join(legacyProjectConfig, "config.toml"), '[agents.reader]\nrole = "reviewer"\n');

  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OTEL_SDK_DISABLED: "true" };
  delete env["LAPSPAN_SESSIONS_DIR"];
  delete env["LAPSPAN_USER_CONFIG_FILE"];
  const command = process.env.LAPSPAN_TEST_CLI ?? join(import.meta.dirname, "..", "cli", "lapspan.mjs");
  function cli(args: string[], input?: string, sessionDir?: string) {
    const result = spawnSync(command, args, {
      cwd: project, input, encoding: "utf8",
      env: sessionDir === undefined ? env : { ...env, LAPSPAN_SESSIONS_DIR: sessionDir },
    });
    assert.ifError(result.error);
    return result;
  }

  const legacyConfig = cli(["config", "reader"]);
  assert.equal(legacyConfig.status, 0, legacyConfig.stderr);
  assert.equal(JSON.parse(legacyConfig.stdout).instructions, "Legacy user settings");
  const original = cli(["run", "--fixture", "reader", "-"], "Before upgrade.", legacySessions);
  assert.equal(original.status, 0, original.stderr);
  const { sessionId } = JSON.parse(original.stdout);

  await writeFile(join(userConfig, "config.toml"), '[agents.reader]\ninstructions = "Lapspan user settings"\n');
  await writeFile(join(projectConfig, "config.toml"), '[agents.reader]\nrole = "orchestrator"\n');
  const currentConfig = cli(["config", "reader"]);
  assert.equal(currentConfig.status, 0, currentConfig.stderr);
  assert.equal(JSON.parse(currentConfig.stdout).instructions, "Lapspan user settings");
  assert.equal(JSON.parse(currentConfig.stdout).role, "orchestrator");

  const resumed = cli(["resume", "--fixture", sessionId, "-"], "After upgrade.");
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout).role, "reviewer");
  const legacy = cli(["session", "show", sessionId]);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(JSON.parse(legacy.stdout).profile.instructions, "Legacy user settings");

  const fresh = cli(["run", "--fixture", "reader", "-"], "New conversation.");
  assert.equal(fresh.status, 0, fresh.stderr);
  const freshId = JSON.parse(fresh.stdout).sessionId;
  assert.equal(JSON.parse(await readFile(join(sessions, freshId, "profile.json"), "utf8")).instructions, "Lapspan user settings");
  assert.equal(cli(["session", "show", sessionId], undefined, sessions).status, 1);
  assert.equal(cli(["session", "show", sessionId]).status, 0);
  await mkdir(join(sessions, sessionId));
  const profile = JSON.parse(await readFile(join(sessions, freshId, "profile.json"), "utf8"));
  await writeFile(join(sessions, sessionId, "profile.json"), JSON.stringify(profile));
  const preferred = cli(["session", "show", sessionId]);
  assert.equal(preferred.status, 0, preferred.stderr);
  assert.equal(JSON.parse(preferred.stdout).profile.instructions, "Lapspan user settings");
});
