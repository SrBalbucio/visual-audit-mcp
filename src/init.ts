import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Harness setup.
 *
 * Every client stores MCP servers differently — a different file, a different
 * JSON shape, and in one case TOML. Getting it wrong fails silently: the server
 * simply never appears, and the user has no idea why.
 *
 * So this prints, it does not guess. Writing is limited to project-scoped JSON
 * files that parse strictly, because a half-merged global config is worse than
 * a paste. Each harness is told the way its own authors recommend: a CLI
 * command where one exists, a config block where one does not.
 */

export type HarnessId = "opencode" | "claude" | "cursor" | "codex" | "vscode";

export interface HarnessInstruction {
  id: HarnessId;
  label: string;
  /** Where this harness keeps MCP servers, when we know the shape. */
  configPath: string | null;
  /** The config file exists on disk. */
  detected: boolean;
  /** The server is already registered there. */
  configured: boolean;
  /** How to apply it. */
  method: "cli" | "config";
  /** Copy-paste text. */
  snippet: string;
  note: string | null;
  /** Set when --write can safely merge into this file. */
  writable: string | null;
}

export interface InitReport {
  serverName: string;
  entryPath: string;
  skillPath: string;
  scope: "project" | "global";
  instructions: HarnessInstruction[];
  skillSnippet: string;
}

const SERVER_NAME = "visual-audit";

export const HARNESSES: HarnessId[] = ["opencode", "claude", "cursor", "codex", "vscode"];

function home(): string {
  return process.env.HOME || process.env.USERPROFILE || process.cwd();
}

function entryPath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js");
}

/** JSON with forward slashes reads fine on Windows and pastes better. */
function jsonPath(p: string): string {
  return p.replaceAll("\\", "/");
}

function quote(p: string): string {
  return `"${p}"`;
}

interface Context {
  serverName: string;
  entry: string;
  scope: "project" | "global";
  cwd: string;
}

function jsonServer(entry: string): { command: string; args: string[] } {
  return { command: "node", args: [jsonPath(entry)] };
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function hasServer(config: Record<string, unknown> | null, name: string, shape: "mcpServers" | "servers" | "opencode"): boolean {
  if (!config) return false;
  if (shape === "mcpServers") {
    const map = config.mcpServers as Record<string, unknown> | undefined;
    return Boolean(map && map[name]);
  }
  if (shape === "servers") {
    const map = config.servers as Record<string, unknown> | undefined;
    return Boolean(map && map[name]);
  }
  const mcp = config.mcp as { servers?: Record<string, unknown> } | undefined;
  return Boolean(mcp?.servers?.[name]);
}

function exists(file: string): boolean {
  try {
    return fs.existsSync(file);
  } catch {
    return false;
  }
}

export function buildInstructions(ctx: Context): HarnessInstruction[] {
  const out: HarnessInstruction[] = [];
  const { serverName, entry, scope, cwd } = ctx;
  const argPath = jsonPath(entry);

  // ---- opencode -----------------------------------------------------------
  {
    const projectConfigs = [path.join(cwd, "opencode.json"), path.join(cwd, "opencode.jsonc"), path.join(cwd, ".opencode", "opencode.json")];
    const globalConfigs = [path.join(home(), ".config", "opencode", "opencode.json"), path.join(home(), ".config", "opencode", "opencode.jsonc")];
    const candidates = scope === "global" ? globalConfigs : projectConfigs;
    const found = candidates.find(exists) ?? null;
    const configured = found ? hasServer(readJson(found), serverName, "opencode") : false;
    out.push({
      id: "opencode",
      label: "OpenCode",
      configPath: found,
      detected: Boolean(found),
      configured,
      method: "cli",
      snippet:
        `opencode mcp add ${serverName}${scope === "global" ? " --global" : ""} -- node ${quote(argPath)}\n\n` +
        `# equivalent config (opencode.jsonc):\n` +
        `{\n  "mcp": {\n    "servers": {\n      "${serverName}": {\n` +
        `        "type": "local",\n        "command": ["node", "${argPath}"]\n      }\n    }\n  }\n}`,
      note: "V2 keeps servers under mcp.servers. The CLI preserves unrelated config, so prefer it. Config changes apply live — no restart.",
      writable: null,
    });
  }

  // ---- claude code --------------------------------------------------------
  {
    const projectFile = path.join(cwd, ".mcp.json");
    const globalFile = path.join(home(), ".claude.json");
    const target = scope === "global" ? globalFile : projectFile;
    const config = exists(target) ? readJson(target) : null;
    out.push({
      id: "claude",
      label: "Claude Code",
      configPath: exists(target) ? target : null,
      detected: exists(target),
      configured: hasServer(config, serverName, "mcpServers"),
      method: "cli",
      snippet:
        `claude mcp add ${serverName} --scope ${scope === "global" ? "user" : "project"} -- node ${quote(argPath)}\n\n` +
        `# ${scope === "global" ? ".mcp.json applies per project; --scope user writes your global config" : "or add to .mcp.json:"}\n` +
        `{\n  "mcpServers": {\n    "${serverName}": { "command": "node", "args": ["${argPath}"] }\n  }\n}`,
      note: "The CLI writes the right scope for you; hand-editing ~/.claude.json is easy to get wrong.",
      writable: scope === "global" ? null : projectFile,
    });
  }

  // ---- cursor -------------------------------------------------------------
  {
    const file = scope === "global" ? path.join(home(), ".cursor", "mcp.json") : path.join(cwd, ".cursor", "mcp.json");
    const config = exists(file) ? readJson(file) : null;
    out.push({
      id: "cursor",
      label: "Cursor",
      configPath: exists(file) ? file : null,
      detected: exists(file),
      configured: hasServer(config, serverName, "mcpServers"),
      method: "config",
      snippet:
        `{\n  "mcpServers": {\n    "${serverName}": { "command": "node", "args": ["${argPath}"] }\n  }\n}\n\n` +
        `# write to: ${jsonPath(file)}`,
      note: "Cursor has no CLI for MCP, so this is a file edit.",
      writable: file,
    });
  }

  // ---- codex --------------------------------------------------------------
  {
    const file = path.join(home(), ".codex", "config.toml");
    let configured = false;
    try {
      configured = fs.readFileSync(file, "utf8").includes(`[mcp_servers.${serverName}]`);
    } catch {
      configured = false;
    }
    out.push({
      id: "codex",
      label: "Codex",
      configPath: exists(file) ? file : null,
      detected: exists(file),
      configured,
      method: "config",
      snippet:
        `[mcp_servers.${serverName}]\ncommand = "node"\nargs = ["${argPath}"]\n\n` +
        `# append to: ${jsonPath(file)}`,
      note: "Codex uses TOML. Appending a section is safe; --write does not touch TOML.",
      writable: null,
    });
  }

  // ---- vscode -------------------------------------------------------------
  {
    const file = path.join(cwd, ".vscode", "mcp.json");
    const config = exists(file) ? readJson(file) : null;
    out.push({
      id: "vscode",
      label: "VS Code (Copilot)",
      configPath: exists(file) ? file : null,
      detected: exists(file),
      configured: hasServer(config, serverName, "servers"),
      method: "config",
      snippet:
        `{\n  "servers": {\n    "${serverName}": { "type": "stdio", "command": "node", "args": ["${argPath}"] }\n  }\n}\n\n` +
        `# write to: ${jsonPath(file)}`,
      note: 'VS Code calls the map "servers" and needs an explicit "type": "stdio".',
      writable: file,
    });
  }

  return out;
}

export function buildReport(scope: "project" | "global" = "project", harnesses?: HarnessId[]): InitReport {
  const ctx: Context = { serverName: SERVER_NAME, entry: entryPath(), scope, cwd: process.cwd() };
  const all = buildInstructions(ctx);
  const selected = harnesses && harnesses.length ? all.filter((i) => harnesses.includes(i.id)) : all;
  const skillDir = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "skills", "visual-audit");
  return {
    serverName: SERVER_NAME,
    entryPath: ctx.entry,
    skillPath: skillDir,
    scope,
    instructions: selected,
    skillSnippet:
      `# optional but recommended: teach the agent how to drive it\n` +
      `cp -r ${quote(jsonPath(skillDir))} ~/.claude/skills/${SERVER_NAME}\n` +
      `#   .agents/skills/ for other harnesses, or <project>/.claude/skills/`,
  };
}

export interface WriteResult {
  file: string;
  written: boolean;
  backup: string | null;
  reason: string | null;
}

/**
 * Merge the server into an existing JSON config, preserving everything else.
 * Refuses rather than guesses: a strict JSON parse failure (comments, trailing
 * commas) means someone hand-edits this file, and clobbering it would be worse
 * than a paste.
 */
export function writeJsonConfig(file: string, shape: "mcpServers" | "servers", entry: string): WriteResult {
  const backup = exists(file) ? `${file}.bak` : null;
  let config: Record<string, unknown> = {};

  if (backup) {
    try {
      config = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    } catch (err) {
      return { file, written: false, backup: null, reason: `not strict JSON (${(err as Error).message.split("\n")[0]}); paste the block instead` };
    }
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      return { file, written: false, backup: null, reason: "root is not an object; paste the block instead" };
    }
  }

  const map = { ...((config[shape] as Record<string, unknown> | undefined) ?? {}) };
  if (map[SERVER_NAME]) {
    return { file, written: false, backup: null, reason: "already registered" };
  }
  map[SERVER_NAME] = shape === "servers" ? { type: "stdio", ...jsonServer(entry) } : jsonServer(entry);
  config[shape] = map;

  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (backup) fs.copyFileSync(file, backup);
    fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n", "utf8");
  } catch (err) {
    return { file, written: false, backup: null, reason: `write failed: ${(err as Error).message.split("\n")[0]}` };
  }

  return { file, written: true, backup, reason: null };
}

export function renderReport(report: InitReport): string {
  const lines: string[] = [];
  lines.push(`visual-audit — harness setup (${report.scope} scope)`);
  lines.push(`server: ${report.serverName}`);
  lines.push(`entry : ${jsonPath(report.entryPath)}`);
  lines.push("");

  for (const i of report.instructions) {
    const state = i.configured ? "already configured" : i.detected ? "config found, server missing" : "no config yet";
    lines.push(`── ${i.label}  ·  ${state}`);
    if (i.configPath) lines.push(`   file: ${jsonPath(i.configPath)}`);
    for (const line of i.snippet.split("\n")) lines.push(`   ${line}`);
    if (i.note) lines.push(`   note: ${i.note}`);
    if (i.writable) lines.push(`   --write can merge into this file (backup: ${path.basename(i.writable)}.bak)`);
    lines.push("");
  }

  lines.push("── Agent skill");
  for (const line of report.skillSnippet.split("\n")) lines.push(`   ${line}`);
  lines.push("");
  lines.push("Nothing was written. Re-run with --write to merge into the JSON files listed above.");
  return lines.join("\n");
}
