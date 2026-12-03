/**
 * Setup command tests. No browser needed.
 *
 *   node scripts/test-init.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildReport, entryCommandLine, resolveEntry, writeJsonConfig, writeTomlSection } from "../dist/init.js";
import { VERSION } from "../dist/version.js";
import { installSkill, resolveSkillTargets } from "../dist/skill.js";

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL ${name}`);
    console.error(`       ${err.message.split("\n")[0]}`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "visual-audit-init-"));
const home = path.join(tmp, "home");
const cwd = path.join(tmp, "project");
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(cwd, { recursive: true });

const entryFile = path.join(tmp, "node_modules", "visual-audit-mcp", "dist", "index.js");
const entry = { command: "node", args: [entryFile.replaceAll("\\", "/")], durable: true };
const report = buildReport("project", undefined, { home, cwd, entry, entryPath: entryFile });

console.log("visual-audit init\n");

check("covers the four named harnesses plus VS Code", () => {
  const ids = report.instructions.map((i) => i.id).sort();
  assert.deepEqual(ids, ["claude", "codex", "cursor", "opencode", "vscode"]);
});

check("every snippet carries the server name and the resolved entry", () => {
  const command = entryCommandLine(entry);
  for (const instruction of report.instructions) {
    assert.ok(instruction.snippet.includes("visual-audit"), `${instruction.id}: missing server name`);
    assert.ok(
      instruction.snippet.includes(command) || instruction.snippet.includes(entry.args[0]),
      `${instruction.id}: missing entry command or path`,
    );
  }
});

check("OpenCode uses its CLI and the V2 mcp.servers shape", () => {
  const opencode = report.instructions.find((i) => i.id === "opencode");
  assert.equal(opencode.method, "cli");
  assert.match(opencode.snippet, /opencode mcp add visual-audit/);
  assert.match(opencode.snippet, /"mcp": \{[\s\S]*"servers"/, "V2 shape is mcp.servers");
  assert.equal(opencode.write.path.join("."), "mcp.servers");
  assert.equal(opencode.write.value, "opencode-local");
});

check("Codex gets TOML and an append-only write target", () => {
  const codex = report.instructions.find((i) => i.id === "codex");
  assert.match(codex.snippet, /\[mcp_servers\.visual-audit\]/);
  assert.equal(codex.write.kind, "toml");
  assert.equal(codex.write.section, "mcp_servers.visual-audit");
});

check("VS Code uses the servers map with an explicit stdio type", () => {
  const vscode = report.instructions.find((i) => i.id === "vscode");
  assert.match(vscode.snippet, /"type": "stdio"/);
  assert.match(vscode.snippet, /"servers": \{/);
  assert.equal(vscode.write.path.join("."), "servers");
});

check("Claude global is printed, never merged", () => {
  const global = buildReport("global", ["claude"], { home, cwd, entry });
  const claude = global.instructions[0];
  assert.equal(claude.write, null);
  assert.match(claude.note, /global file alone/);
});

// ---- entry resolution ------------------------------------------------------
check("a durable install registers the explicit node path", () => {
  const resolved = resolveEntry("/usr/local/lib/node_modules/visual-audit-mcp/dist/index.js");
  assert.equal(resolved.command, "node");
  assert.equal(resolved.durable, true);
});

check("an npx cache path is replaced by a pinned npx command", () => {
  const cache = "C:\\Users\\a\\AppData\\Local\\npm-cache\\_npx\\abc123\\node_modules\\visual-audit-mcp\\dist\\index.js";
  const resolved = resolveEntry(cache);
  assert.equal(resolved.command, "npx");
  assert.deepEqual(resolved.args.slice(0, 2), ["-y", `visual-audit-mcp@${VERSION}`]);
  assert.equal(resolved.durable, false);
});

check("a pnpm dlx temp path is treated the same way", () => {
  const resolved = resolveEntry("/home/a/.local/share/pnpm/store/v10/tmp/dlx-123/node_modules/visual-audit-mcp/dist/index.js");
  assert.equal(resolved.command, "npx");
});

// ---- skill targets ---------------------------------------------------------
check("project skill roots match the documented per-harness locations", () => {
  const targets = resolveSkillTargets({ home, cwd, scope: "project" });
  const byHarness = Object.fromEntries(targets.map((t) => [t.harness, t.dir]));
  assert.equal(byHarness.opencode, path.join(cwd, ".opencode", "skills", "visual-audit"));
  assert.equal(byHarness.claude, path.join(cwd, ".claude", "skills", "visual-audit"));
  assert.equal(byHarness.codex, path.join(cwd, ".agents", "skills", "visual-audit"));
  assert.equal(byHarness.cursor, path.join(cwd, ".cursor", "skills", "visual-audit"));
  assert.equal(byHarness.vscode, path.join(cwd, ".github", "skills", "visual-audit"));
});

check("global skill roots use the home directory", () => {
  const targets = resolveSkillTargets({ home, cwd, scope: "global" });
  const byHarness = Object.fromEntries(targets.map((t) => [t.harness, t.dir]));
  assert.equal(byHarness.opencode, path.join(home, ".config", "opencode", "skills", "visual-audit"));
  assert.equal(byHarness.claude, path.join(home, ".claude", "skills", "visual-audit"));
  assert.equal(byHarness.codex, path.join(home, ".agents", "skills", "visual-audit"));
  assert.equal(byHarness.vscode, path.join(home, ".copilot", "skills", "visual-audit"));
});

check("the packaged skill source exists", () => {
  assert.ok(fs.existsSync(path.join(report.skillPath, "SKILL.md")), "skills/visual-audit/SKILL.md is missing from the package");
});

// ---- JSON merge ------------------------------------------------------------
const cursorFile = path.join(tmp, ".cursor", "mcp.json");
fs.mkdirSync(path.dirname(cursorFile), { recursive: true });
fs.writeFileSync(cursorFile, JSON.stringify({ mcpServers: { other: { command: "x" } }, theme: "dark" }, null, 2));

check("writes the server into an existing JSON config", () => {
  const result = writeJsonConfig(
    { kind: "json", file: cursorFile, path: ["mcpServers"], value: "plain" },
    entry,
  );
  assert.equal(result.written, true, result.reason ?? "");
  const after = JSON.parse(fs.readFileSync(cursorFile, "utf8"));
  assert.ok(after.mcpServers["visual-audit"], "server missing");
  assert.ok(after.mcpServers.other, "clobbered an unrelated server");
  assert.equal(after.theme, "dark", "clobbered an unrelated top-level key");
  assert.equal(after.mcpServers["visual-audit"].command, "node");
});

check("keeps a backup of the file it rewrote", () => {
  const backup = `${cursorFile}.bak`;
  assert.ok(fs.existsSync(backup), "no backup");
  const original = JSON.parse(fs.readFileSync(backup, "utf8"));
  assert.equal(original.theme, "dark");
  assert.equal(original.mcpServers["visual-audit"], undefined);
});

check("is idempotent: second run reports already registered", () => {
  const result = writeJsonConfig(
    { kind: "json", file: cursorFile, path: ["mcpServers"], value: "plain" },
    entry,
  );
  assert.equal(result.written, false);
  assert.match(result.reason ?? "", /already registered/);
});

check("refuses to touch a file it cannot parse strictly", () => {
  const jsonc = path.join(tmp, "commented.json");
  fs.writeFileSync(jsonc, '{\n  // a comment\n  "mcpServers": {}\n}\n');
  const result = writeJsonConfig({ kind: "json", file: jsonc, path: ["mcpServers"], value: "plain" }, entry);
  assert.equal(result.written, false);
  assert.match(result.reason ?? "", /not strict JSON/);
  assert.equal(fs.readFileSync(jsonc, "utf8"), '{\n  // a comment\n  "mcpServers": {}\n}\n', "file was modified");
});

check("creates the file and directory when they do not exist", () => {
  const fresh = path.join(tmp, "nested", "deep", "mcp.json");
  const result = writeJsonConfig({ kind: "json", file: fresh, path: ["servers"], value: "stdio" }, entry);
  assert.equal(result.written, true, result.reason ?? "");
  const after = JSON.parse(fs.readFileSync(fresh, "utf8"));
  assert.equal(after.servers["visual-audit"].type, "stdio");
});

check("merges the nested OpenCode shape with a command array", () => {
  const opencodeFile = path.join(tmp, "opencode.json");
  fs.writeFileSync(opencodeFile, JSON.stringify({ theme: "dark", mcp: { other: { type: "local" } } }, null, 2));
  const result = writeJsonConfig(
    { kind: "json", file: opencodeFile, path: ["mcp", "servers"], value: "opencode-local" },
    entry,
  );
  assert.equal(result.written, true, result.reason ?? "");
  const after = JSON.parse(fs.readFileSync(opencodeFile, "utf8"));
  assert.equal(after.theme, "dark");
  assert.ok(after.mcp.other, "clobbered an unrelated server");
  assert.equal(after.mcp.servers["visual-audit"].type, "local");
  assert.deepEqual(after.mcp.servers["visual-audit"].command, ["node", entry.args[0]]);
});

check("refuses to replace a non-object intermediate key", () => {
  const broken = path.join(tmp, "broken.json");
  fs.writeFileSync(broken, JSON.stringify({ mcp: "not an object" }, null, 2));
  const result = writeJsonConfig(
    { kind: "json", file: broken, path: ["mcp", "servers"], value: "opencode-local" },
    entry,
  );
  assert.equal(result.written, false);
  assert.match(result.reason ?? "", /"mcp" is not an object/);
  assert.equal(JSON.parse(fs.readFileSync(broken, "utf8")).mcp, "not an object");
});

// ---- TOML append -----------------------------------------------------------
check("appends a Codex section to a new file", () => {
  const toml = path.join(tmp, "codex", "config.toml");
  const result = writeTomlSection({ kind: "toml", file: toml, section: "mcp_servers.visual-audit" }, entry);
  assert.equal(result.written, true, result.reason ?? "");
  const content = fs.readFileSync(toml, "utf8");
  assert.match(content, /^\[mcp_servers\.visual-audit\]$/m);
  assert.match(content, /command = "node"/);
});

check("appends after existing TOML without reformatting it", () => {
  const toml = path.join(tmp, "codex", "existing.toml");
  fs.mkdirSync(path.dirname(toml), { recursive: true });
  fs.writeFileSync(toml, 'model = "gpt-5"\n\n[other]\nkeep = true\n');
  const result = writeTomlSection({ kind: "toml", file: toml, section: "mcp_servers.visual-audit" }, entry);
  assert.equal(result.written, true, result.reason ?? "");
  const content = fs.readFileSync(toml, "utf8");
  assert.ok(content.startsWith('model = "gpt-5"\n\n[other]\nkeep = true\n'), "reformatted the existing file");
  assert.match(content, /\n\n\[mcp_servers\.visual-audit\]\n/);
  assert.ok(fs.existsSync(`${toml}.bak`), "no backup");
  assert.equal(fs.readFileSync(`${toml}.bak`, "utf8"), 'model = "gpt-5"\n\n[other]\nkeep = true\n');
});

check("is idempotent: a section already present is not duplicated", () => {
  const toml = path.join(tmp, "codex", "config.toml");
  const second = writeTomlSection({ kind: "toml", file: toml, section: "mcp_servers.visual-audit" }, entry);
  assert.equal(second.written, false);
  assert.match(second.reason ?? "", /already registered/);
  assert.equal((fs.readFileSync(toml, "utf8").match(/\[mcp_servers\.visual-audit\]/g) ?? []).length, 1);
});

check("escapes quotes in TOML strings", () => {
  const toml = path.join(tmp, "codex", "quoted.toml");
  const weird = { command: "node", args: ['C:/Program Files/visual "audit"/dist/index.js'], durable: true };
  writeTomlSection({ kind: "toml", file: toml, section: "mcp_servers.visual-audit" }, weird);
  const content = fs.readFileSync(toml, "utf8");
  assert.match(content, /args = \["C:\/Program Files\/visual \\"audit\\"\/dist\/index\.js"\]/);
});

// ---- skill install ---------------------------------------------------------
const source = path.join(tmp, "skill-source");
const skillRoot = path.join(tmp, "skills");
const target = {
  harness: "claude",
  label: "Claude Code",
  scope: "project",
  root: skillRoot,
  dir: path.join(skillRoot, "visual-audit"),
};
fs.mkdirSync(source, { recursive: true });
fs.writeFileSync(path.join(source, "SKILL.md"), "---\nname: visual-audit\n---\nv1\n");

check("installs the skill with a manifest", () => {
  const result = installSkill(source, target);
  assert.equal(result.action, "installed", result.reason ?? "");
  assert.equal(fs.readFileSync(path.join(target.dir, "SKILL.md"), "utf8").includes("v1"), true);
  assert.ok(fs.existsSync(path.join(target.dir, ".visual-audit-install.json")));
});

check("a second install is unchanged", () => {
  const result = installSkill(source, target);
  assert.equal(result.action, "unchanged", result.reason ?? "");
});

check("updates an untouched copy when the source changes", () => {
  fs.writeFileSync(path.join(source, "SKILL.md"), "---\nname: visual-audit\n---\nv2\n");
  const result = installSkill(source, target);
  assert.equal(result.action, "updated", result.reason ?? "");
  assert.equal(fs.readFileSync(path.join(target.dir, "SKILL.md"), "utf8").includes("v2"), true);
});

check("refuses to overwrite a skill the user edited", () => {
  fs.appendFileSync(path.join(target.dir, "SKILL.md"), "\nlocal note\n");
  const result = installSkill(source, target);
  assert.equal(result.action, "skipped");
  assert.match(result.reason ?? "", /edited/);
  assert.equal(fs.readFileSync(path.join(target.dir, "SKILL.md"), "utf8").includes("local note"), true);
});

check("--force replaces an edited skill and keeps a .bak", () => {
  const result = installSkill(source, target, { force: true });
  assert.equal(result.action, "updated", result.reason ?? "");
  assert.equal(fs.readFileSync(path.join(target.dir, "SKILL.md"), "utf8").includes("local note"), false);
  const backup = `${target.dir}.bak`;
  assert.ok(fs.existsSync(backup), "no backup");
  assert.equal(fs.readFileSync(path.join(backup, "SKILL.md"), "utf8").includes("local note"), true);
});

check("refuses to replace an existing skill it did not install", () => {
  const foreign = path.join(tmp, "foreign", "visual-audit");
  fs.mkdirSync(foreign, { recursive: true });
  fs.writeFileSync(path.join(foreign, "SKILL.md"), "hand-written");
  const foreignTarget = { ...target, dir: foreign };
  const result = installSkill(source, foreignTarget);
  assert.equal(result.action, "skipped");
  assert.match(result.reason ?? "", /not installed by visual-audit/);
  assert.equal(fs.readFileSync(path.join(foreign, "SKILL.md"), "utf8"), "hand-written");
});

check("reports a missing source instead of throwing", () => {
  const result = installSkill(path.join(tmp, "missing"), target);
  assert.equal(result.action, "failed");
  assert.match(result.reason ?? "", /skill source not found/);
});

// ---- CLI wiring ------------------------------------------------------------
const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));

function runInit(args, opts) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: opts.cwd,
    env: { ...process.env, HOME: opts.home, USERPROFILE: opts.home },
    encoding: "utf8",
  });
}

const cliCwd = path.join(tmp, "cli-project");
const cliHome = path.join(tmp, "cli-home");
fs.mkdirSync(cliCwd, { recursive: true });
fs.mkdirSync(cliHome, { recursive: true });

check("--init without --write touches nothing", () => {
  const result = runInit(["--init", "--harness=claude"], { home: cliHome, cwd: cliCwd });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Nothing was written/);
  assert.deepEqual(fs.readdirSync(cliCwd), [], "created files in the project");
  assert.equal(fs.existsSync(path.join(cliHome, ".codex")), false, "created a global config");
});

check("--write writes the config but --no-skill skips the skill", () => {
  const result = runInit(["--init", "--write", "--no-skill", "--harness=claude"], { home: cliHome, cwd: cliCwd });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(cliCwd, ".mcp.json")), "no .mcp.json");
  assert.equal(
    fs.existsSync(path.join(cliCwd, ".claude", "skills", "visual-audit")),
    false,
    "skill was installed despite --no-skill",
  );
});

check("--write installs the skill and a second run is idempotent", () => {
  const first = runInit(["--init", "--write", "--harness=claude"], { home: cliHome, cwd: cliCwd });
  assert.equal(first.status, 0, first.stderr);
  assert.ok(fs.existsSync(path.join(cliCwd, ".claude", "skills", "visual-audit", "SKILL.md")), "no skill");
  const second = runInit(["--init", "--write", "--harness=claude"], { home: cliHome, cwd: cliCwd });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /unchanged/);
});

check("--write exits 1 when a config cannot be parsed strictly", () => {
  const project = path.join(tmp, "cli-broken");
  const home = path.join(tmp, "cli-broken-home");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const bad = path.join(project, ".mcp.json");
  fs.writeFileSync(bad, "{\n  // hand-edited\n}\n");
  const result = runInit(["--init", "--write", "--no-skill", "--harness=claude"], { home, cwd: project });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /not strict JSON/);
  assert.equal(fs.readFileSync(bad, "utf8"), "{\n  // hand-edited\n}\n", "modified a file it should refuse");
});

fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
