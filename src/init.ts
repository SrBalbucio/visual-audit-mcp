import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SERVER_NAME, VERSION } from "./version.js";
import { resolveSkillTargets, skillSourceDir, type SkillHarnessId, type SkillScope, type SkillTarget } from "./skill.js";

/**
 * Harness setup.
 *
 * Every client stores MCP servers differently — a different file, a different
 * JSON shape, and in one case TOML. Getting it wrong fails silently: the server
 * simply never appears, and the user has no idea why.
 *
 * The default is still to print, not to guess. `--write` adds direct file edits
 * only where the format is unambiguous (strict JSON, or an append-only TOML
 * section). Files that are hand-edited JSONC, or global configs we cannot merge
 * safely, stay as a printed command. Nothing here spawns a harness CLI: a
 * subprocess would inherit flag drift and interactive prompts for no gain over
 * editing the documented file.
 */

export type HarnessId = SkillHarnessId;
export type { SkillScope, SkillTarget };

export interface EntryCommand {
  command: string;
  args: string[];
  /** False when the command goes through npx and may need the network. */
  durable: boolean;
}

export type ServerValueKind = "plain" | "stdio" | "opencode-local";

export interface JsonWriteTarget {
  kind: "json";
  file: string;
  /** Object path that holds the server map, e.g. ["mcp", "servers"]. */
  path: string[];
  value: ServerValueKind;
}

export interface TomlWriteTarget {
  kind: "toml";
  file: string;
  /** Dotted table name, e.g. "mcp_servers.visual-audit". */
  section: string;
}

export type WriteTarget = JsonWriteTarget | TomlWriteTarget;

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
  /** Set when --write can edit this file directly. */
  write: WriteTarget | null;
}

export interface InitReport {
  serverName: string;
  entryPath: string;
  entry: EntryCommand;
  skillPath: string;
  scope: SkillScope;
  instructions: HarnessInstruction[];
  skills: SkillTarget[];
}

export const HARNESSES: HarnessId[] = ["opencode", "claude", "cursor", "codex", "vscode"];

function defaultHome(): string {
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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function tomlString(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function sectionPattern(section: string): RegExp {
  const [head, tail] = section.split(".");
  const name = tail ?? "";
  return new RegExp(
    `^\\s*\\[\\s*${escapeRegExp(head)}\\s*\\.\\s*(?:"${escapeRegExp(name)}"|${escapeRegExp(name)})\\s*\\]\\s*$`,
    "m",
  );
}

/**
 * How to launch this package for a harness.
 *
 * Under npx/pnpx the entry file lives in a cache directory. Registering that
 * path works until the cache is cleared and then fails with "module not found"
 * long after the install, so the command is pinned to the package version
 * instead. A durable install still gets the explicit node path, which needs no
 * PATH lookup.
 */
export function resolveEntry(file: string = entryPath()): EntryCommand {
  const posix = jsonPath(file).toLowerCase();
  const ephemeral = posix.includes("/_npx/") || posix.includes("/dlx-") || posix.includes("/dlx/");
  if (ephemeral) {
    return { command: "npx", args: ["-y", `visual-audit-mcp@${VERSION}`], durable: false };
  }
  return { command: "node", args: [jsonPath(file)], durable: true };
}

export function entryCommandLine(entry: EntryCommand): string {
  return [entry.command, ...entry.args]
    .map((part) => (/^[A-Za-z0-9_./:=@+-]+$/.test(part) ? part : quote(part)))
    .join(" ");
}

export function serverValue(kind: ServerValueKind, entry: EntryCommand): unknown {
  if (kind === "opencode-local") {
    return { type: "local", command: [entry.command, ...entry.args] };
  }
  const base = { command: entry.command, args: entry.args };
  return kind === "stdio" ? { type: "stdio", ...base } : base;
}

interface Context {
  serverName: string;
  entry: EntryCommand;
  scope: SkillScope;
  cwd: string;
  home: string;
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

function hasTomlServer(content: string, name: string): boolean {
  return sectionPattern(`mcp_servers.${name}`).test(content);
}

export function buildInstructions(ctx: Context): HarnessInstruction[] {
  const out: HarnessInstruction[] = [];
  const { serverName, entry, scope, cwd, home } = ctx;
  const cli = entryCommandLine(entry);

  // ---- opencode -----------------------------------------------------------
  {
    const projectConfigs = [
      path.join(cwd, "opencode.json"),
      path.join(cwd, "opencode.jsonc"),
      path.join(cwd, ".opencode", "opencode.json"),
      path.join(cwd, ".opencode", "opencode.jsonc"),
    ];
    const globalConfigs = [
      path.join(home, ".config", "opencode", "opencode.json"),
      path.join(home, ".config", "opencode", "opencode.jsonc"),
    ];
    const candidates = scope === "global" ? globalConfigs : projectConfigs;
    const found = candidates.find(exists) ?? null;
    // A .jsonc is hand-edited by definition. Creating a sibling .json could
    // shadow it (or duplicate the server), so that case stays a printed CLI.
    const writable = found
      ? found.toLowerCase().endsWith(".json")
        ? found
        : null
      : scope === "global"
        ? path.join(home, ".config", "opencode", "opencode.json")
        : path.join(cwd, "opencode.json");
    const write: WriteTarget | null = writable
      ? { kind: "json", file: writable, path: ["mcp", "servers"], value: "opencode-local" }
      : null;
    out.push({
      id: "opencode",
      label: "OpenCode",
      configPath: found,
      detected: Boolean(found),
      configured: found ? hasServer(readJson(found), serverName, "opencode") : false,
      method: "cli",
      snippet:
        `opencode mcp add ${serverName}${scope === "global" ? " --global" : ""} -- ${cli}\n\n` +
        `# equivalent config:\n` +
        JSON.stringify({ mcp: { servers: { [serverName]: serverValue("opencode-local", entry) } } }, null, 2),
      note: write
        ? "V2 keeps servers under mcp.servers. --write merges this file; the CLI preserves unrelated config too."
        : "V2 keeps servers under mcp.servers. This config is JSONC or hand-edited; use the CLI above rather than a sibling JSON file.",
      write,
    });
  }

  // ---- claude code --------------------------------------------------------
  {
    const projectFile = path.join(cwd, ".mcp.json");
    const globalFile = path.join(home, ".claude.json");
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
        `claude mcp add ${serverName} --scope ${scope === "global" ? "user" : "project"} -- ${cli}\n\n` +
        `# ${scope === "global" ? "~/.claude.json is not merged: it is large and easy to corrupt by hand" : "or add to .mcp.json:"}\n` +
        JSON.stringify({ mcpServers: { [serverName]: serverValue("plain", entry) } }, null, 2),
      note:
        scope === "global"
          ? "The CLI writes the right scope for you; --write leaves the global file alone."
          : "The CLI writes the right scope for you; --write merges project .mcp.json.",
      write: scope === "global" ? null : { kind: "json", file: projectFile, path: ["mcpServers"], value: "plain" },
    });
  }

  // ---- cursor -------------------------------------------------------------
  {
    const file = scope === "global" ? path.join(home, ".cursor", "mcp.json") : path.join(cwd, ".cursor", "mcp.json");
    const config = exists(file) ? readJson(file) : null;
    out.push({
      id: "cursor",
      label: "Cursor",
      configPath: exists(file) ? file : null,
      detected: exists(file),
      configured: hasServer(config, serverName, "mcpServers"),
      method: "config",
      snippet:
        JSON.stringify({ mcpServers: { [serverName]: serverValue("plain", entry) } }, null, 2) +
        `\n\n# write to: ${jsonPath(file)}`,
      note: "Cursor has no CLI for MCP, so this is a file edit.",
      write: { kind: "json", file, path: ["mcpServers"], value: "plain" },
    });
  }

  // ---- codex --------------------------------------------------------------
  {
    const file = path.join(home, ".codex", "config.toml");
    let configured = false;
    try {
      configured = hasTomlServer(fs.readFileSync(file, "utf8"), serverName);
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
        `[mcp_servers.${serverName}]\ncommand = ${tomlString(entry.command)}\n` +
        `args = [${entry.args.map(tomlString).join(", ")}]\n\n# append to: ${jsonPath(file)}`,
      note: "Codex uses TOML. --write appends the section only when it is absent; comments elsewhere are untouched.",
      write: { kind: "toml", file, section: `mcp_servers.${serverName}` },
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
        JSON.stringify({ servers: { [serverName]: serverValue("stdio", entry) } }, null, 2) +
        `\n\n# write to: ${jsonPath(file)}`,
      note: 'VS Code calls the map "servers" and needs an explicit "type": "stdio". MCP config is workspace-scoped even with --global; --global only changes the skill root.',
      write: { kind: "json", file, path: ["servers"], value: "stdio" },
    });
  }

  return out;
}

export interface BuildEnv {
  home?: string;
  cwd?: string;
  entry?: EntryCommand;
  entryPath?: string;
}

export function buildReport(scope: SkillScope = "project", harnesses?: HarnessId[], env: BuildEnv = {}): InitReport {
  const home = env.home ?? defaultHome();
  const cwd = env.cwd ?? process.cwd();
  const file = env.entryPath ?? entryPath();
  const entry = env.entry ?? resolveEntry(file);
  const ctx: Context = { serverName: SERVER_NAME, entry, scope, cwd, home };
  const all = buildInstructions(ctx);
  const ids = harnesses && harnesses.length ? harnesses : HARNESSES;
  return {
    serverName: SERVER_NAME,
    entryPath: file,
    entry,
    skillPath: skillSourceDir(),
    scope,
    instructions: all.filter((i) => ids.includes(i.id)),
    skills: resolveSkillTargets({ home, cwd, scope, harnesses: ids }),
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
 * than a paste. The nested path is created only through objects; an existing
 * string or array at an intermediate key is a refusal, not a replacement.
 */
export function writeJsonConfig(target: JsonWriteTarget, entry: EntryCommand): WriteResult {
  const { file } = target;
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

  let node = config;
  for (const key of target.path.slice(0, -1)) {
    const next = node[key];
    if (next === undefined) {
      const created: Record<string, unknown> = {};
      node[key] = created;
      node = created;
      continue;
    }
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      return { file, written: false, backup: null, reason: `"${key}" is not an object; paste the block instead` };
    }
    node = next as Record<string, unknown>;
  }

  const mapKey = target.path[target.path.length - 1];
  const existing = node[mapKey];
  if (existing !== undefined && (!existing || typeof existing !== "object" || Array.isArray(existing))) {
    return { file, written: false, backup: null, reason: `"${mapKey}" is not an object; paste the block instead` };
  }

  const map = { ...((existing as Record<string, unknown> | undefined) ?? {}) };
  if (map[SERVER_NAME]) {
    return { file, written: false, backup: null, reason: "already registered" };
  }
  map[SERVER_NAME] = serverValue(target.value, entry);
  node[mapKey] = map;

  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (backup) fs.copyFileSync(file, backup);
    fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n", "utf8");
  } catch (err) {
    return { file, written: false, backup: null, reason: `write failed: ${(err as Error).message.split("\n")[0]}` };
  }

  // `written: true` is not proof: a harness that cannot parse the file back has
  // not been configured. Re-read the exact path we just wrote.
  const check = readJson(file);
  let checkNode: unknown = check;
  for (const key of target.path) {
    checkNode = checkNode && typeof checkNode === "object" ? (checkNode as Record<string, unknown>)[key] : undefined;
  }
  const persisted = Boolean(checkNode && typeof checkNode === "object" && (checkNode as Record<string, unknown>)[SERVER_NAME]);
  if (!persisted) {
    return { file, written: false, backup, reason: "write did not persist; paste the block instead" };
  }

  return { file, written: true, backup, reason: null };
}

/**
 * Append a TOML table. Codex is the only TOML target, and appending at EOF is
 * the one edit that cannot disturb an existing document: we only need to know
 * whether the section already exists. No TOML parser, no reformatting.
 */
export function writeTomlSection(target: TomlWriteTarget, entry: EntryCommand): WriteResult {
  const { file, section } = target;
  const backup = exists(file) ? `${file}.bak` : null;
  let content = "";
  if (backup) {
    try {
      content = fs.readFileSync(file, "utf8");
    } catch (err) {
      return { file, written: false, backup: null, reason: `read failed: ${(err as Error).message.split("\n")[0]}` };
    }
    if (sectionPattern(section).test(content)) {
      return { file, written: false, backup: null, reason: "already registered" };
    }
  }

  const needsNewline = content.length > 0 && !content.endsWith("\n");
  const needsBlank = content.length > 0 && !content.endsWith("\n\n");
  const prefix = needsBlank ? (needsNewline ? "\n\n" : "\n") : "";
  const block =
    `${prefix}[${section}]\n` +
    `command = ${tomlString(entry.command)}\n` +
    `args = [${entry.args.map(tomlString).join(", ")}]\n`;

  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (backup) fs.copyFileSync(file, backup);
    fs.writeFileSync(file, content + block, "utf8");
  } catch (err) {
    return { file, written: false, backup: null, reason: `write failed: ${(err as Error).message.split("\n")[0]}` };
  }

  try {
    if (!sectionPattern(section).test(fs.readFileSync(file, "utf8"))) {
      return { file, written: false, backup, reason: "write did not persist; paste the block instead" };
    }
  } catch (err) {
    return { file, written: false, backup, reason: `verification failed: ${(err as Error).message.split("\n")[0]}` };
  }

  return { file, written: true, backup, reason: null };
}

export function renderReport(report: InitReport): string {
  const lines: string[] = [];
  lines.push(`visual-audit — harness setup (${report.scope} scope)`);
  lines.push(`server: ${report.serverName}`);
  lines.push(`entry : ${entryCommandLine(report.entry)}`);
  if (!report.entry.durable) {
    lines.push(`        (npx cache path detected; the command is pinned to ${VERSION} so the harness does not point at a temporary directory)`);
  }
  lines.push(`source: ${jsonPath(report.skillPath)}`);
  lines.push("");

  for (const i of report.instructions) {
    const state = i.configured ? "already configured" : i.detected ? "config found, server missing" : "no config yet";
    lines.push(`── ${i.label}  ·  ${state}`);
    if (i.configPath) lines.push(`   file: ${jsonPath(i.configPath)}`);
    for (const line of i.snippet.split("\n")) lines.push(`   ${line}`);
    if (i.note) lines.push(`   note: ${i.note}`);
    if (i.write) {
      const file = jsonPath(i.write.file);
      const backup = `${path.basename(i.write.file)}.bak`;
      lines.push(
        i.write.kind === "toml"
          ? `   --write: append [${i.write.section}] to ${file} (backup: ${backup})`
          : `   --write: merge into ${file} (backup: ${backup})`,
      );
    } else {
      lines.push("   --write: not available for this file; use the command above");
    }
    lines.push("");
  }

  lines.push(`── Agent skill  ·  ${report.scope}`);
  for (const skill of report.skills) {
    lines.push(`   ${jsonPath(skill.dir)}`);
  }
  lines.push("");
  return lines.join("\n");
}
