/**
 * Setup command tests. No browser needed.
 *
 *   node scripts/test-init.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildReport, writeJsonConfig } from "../dist/init.js";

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
const report = buildReport("project");

console.log("visual-audit init\n");

check("covers the four named harnesses plus VS Code", () => {
  const ids = report.instructions.map((i) => i.id).sort();
  assert.deepEqual(ids, ["claude", "codex", "cursor", "opencode", "vscode"]);
});

check("every snippet carries the server name and the absolute entry path", () => {
  for (const instruction of report.instructions) {
    assert.ok(instruction.snippet.includes("visual-audit"), `${instruction.id}: missing server name`);
    assert.ok(
      instruction.snippet.includes(report.entryPath.replaceAll("\\", "/")),
      `${instruction.id}: missing entry path`,
    );
  }
});

check("OpenCode is configured through its CLI, not by hand-editing", () => {
  const opencode = report.instructions.find((i) => i.id === "opencode");
  assert.equal(opencode.method, "cli");
  assert.match(opencode.snippet, /opencode mcp add visual-audit/);
  assert.match(opencode.snippet, /"mcp": \{[\s\S]*"servers"/, "V2 shape is mcp.servers");
});

check("Codex gets TOML and is never writable", () => {
  const codex = report.instructions.find((i) => i.id === "codex");
  assert.match(codex.snippet, /\[mcp_servers\.visual-audit\]/);
  assert.equal(codex.writable, null);
});

check("VS Code uses the servers map with an explicit stdio type", () => {
  const vscode = report.instructions.find((i) => i.id === "vscode");
  assert.match(vscode.snippet, /"type": "stdio"/);
  assert.match(vscode.snippet, /"servers": \{/);
});

// ---- merge behaviour -------------------------------------------------------
const cursorFile = path.join(tmp, ".cursor", "mcp.json");
fs.mkdirSync(path.dirname(cursorFile), { recursive: true });
fs.writeFileSync(cursorFile, JSON.stringify({ mcpServers: { other: { command: "x" } }, theme: "dark" }, null, 2));

check("writes the server into an existing JSON config", () => {
  const result = writeJsonConfig(cursorFile, "mcpServers", report.entryPath);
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
  const result = writeJsonConfig(cursorFile, "mcpServers", report.entryPath);
  assert.equal(result.written, false);
  assert.match(result.reason ?? "", /already registered/);
});

check("refuses to touch a file it cannot parse strictly", () => {
  const jsonc = path.join(tmp, "commented.json");
  fs.writeFileSync(jsonc, '{\n  // a comment\n  "mcpServers": {}\n}\n');
  const result = writeJsonConfig(jsonc, "mcpServers", report.entryPath);
  assert.equal(result.written, false);
  assert.match(result.reason ?? "", /not strict JSON/);
  assert.equal(fs.readFileSync(jsonc, "utf8"), '{\n  // a comment\n  "mcpServers": {}\n}\n', "file was modified");
});

check("creates the file and directory when they do not exist", () => {
  const fresh = path.join(tmp, "nested", "deep", "mcp.json");
  const result = writeJsonConfig(fresh, "servers", report.entryPath);
  assert.equal(result.written, true, result.reason ?? "");
  const after = JSON.parse(fs.readFileSync(fresh, "utf8"));
  assert.equal(after.servers["visual-audit"].type, "stdio");
});

fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
