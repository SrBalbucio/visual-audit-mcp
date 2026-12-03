import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "./version.js";

/**
 * Skill installation.
 *
 * Copying the skill is a filesystem operation, not a harness command: no
 * subprocess, no flags to drift, no PATH to guess. The only judgement call is
 * whether an existing directory is ours to overwrite, and that is decided by a
 * manifest next to the installed files, never by mtime.
 */

export type SkillScope = "project" | "global";

export type SkillHarnessId = "opencode" | "claude" | "cursor" | "codex" | "vscode";

export const SKILL_ID = "visual-audit";

/** Sidecar written next to the installed skill. Hidden, so harnesses ignore it. */
export const SKILL_MANIFEST = ".visual-audit-install.json";

export interface SkillTarget {
  harness: SkillHarnessId;
  label: string;
  scope: SkillScope;
  /** Root that contains `<skill-id>/` (e.g. `.claude/skills`). */
  root: string;
  /** Absolute directory of the installed skill. */
  dir: string;
}

export type SkillAction = "installed" | "updated" | "unchanged" | "skipped" | "failed";

export interface SkillResult {
  target: SkillTarget;
  action: SkillAction;
  reason: string | null;
  backup: string | null;
}

interface Spec {
  label: string;
  project: string[];
  global: string[];
}

/**
 * The one place where harness roots are spelled out.
 *
 * Cursor and Copilot move these around between releases; keeping the table
 * here makes a correction a one-line change instead of a hunt through the
 * installer. `.claude/skills` and `.agents/skills` are also read by several
 * harnesses as a compatibility path, but we write the native root when we
 * know it, so a user who reads the docs finds the file where the docs say.
 */
const SPECS: Record<SkillHarnessId, Spec> = {
  opencode: { label: "OpenCode", project: [".opencode", "skills"], global: [".config", "opencode", "skills"] },
  claude: { label: "Claude Code", project: [".claude", "skills"], global: [".claude", "skills"] },
  cursor: { label: "Cursor", project: [".cursor", "skills"], global: [".cursor", "skills"] },
  codex: { label: "Codex", project: [".agents", "skills"], global: [".agents", "skills"] },
  vscode: { label: "VS Code (Copilot)", project: [".github", "skills"], global: [".copilot", "skills"] },
};

export function skillSourceDir(): string {
  return path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "skills", SKILL_ID);
}

export function resolveSkillTargets(opts: {
  home: string;
  cwd: string;
  scope: SkillScope;
  harnesses?: SkillHarnessId[];
}): SkillTarget[] {
  const ids = opts.harnesses && opts.harnesses.length ? opts.harnesses : (Object.keys(SPECS) as SkillHarnessId[]);
  const seen = new Set<string>();
  const out: SkillTarget[] = [];

  for (const harness of ids) {
    const spec = SPECS[harness];
    if (!spec) continue;
    const base = opts.scope === "global" ? opts.home : opts.cwd;
    const segments = opts.scope === "global" ? spec.global : spec.project;
    const root = path.resolve(base, ...segments);
    const dir = path.join(root, SKILL_ID);
    // Two harnesses can share a compatibility root. One copy is enough, and
    // reporting it twice would suggest we wrote more than we did.
    const key = process.platform === "win32" ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ harness, label: spec.label, scope: opts.scope, root, dir });
  }

  return out;
}

interface Manifest {
  version: string;
  hash: string;
  files: string[];
}

function existsDir(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** Relative paths of every regular file, sorted so the hash is stable. */
function listFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === SKILL_MANIFEST) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full).replaceAll(path.sep, "/"));
  }
  return out.sort();
}

function hashTree(dir: string): { hash: string; files: string[] } {
  const files = listFiles(dir);
  const hash = crypto.createHash("sha256");
  for (const rel of files) {
    hash.update(rel);
    hash.update("\0");
    hash.update(fs.readFileSync(path.join(dir, rel)));
    hash.update("\0");
  }
  return { hash: hash.digest("hex"), files };
}

function readManifest(dir: string): Manifest | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, SKILL_MANIFEST), "utf8")) as Partial<Manifest>;
    if (typeof parsed.version !== "string" || typeof parsed.hash !== "string" || !Array.isArray(parsed.files)) {
      return null;
    }
    return { version: parsed.version, hash: parsed.hash, files: parsed.files.filter((f): f is string => typeof f === "string") };
  } catch {
    return null;
  }
}

function writeManifest(dir: string, hash: string, files: string[]): void {
  const manifest: Manifest = { version: VERSION, hash, files };
  fs.writeFileSync(path.join(dir, SKILL_MANIFEST), JSON.stringify(manifest, null, 2) + "\n", "utf8");
}

function copyTree(source: string, target: SkillTarget, action: SkillAction, backup: boolean): SkillResult {
  let backupPath: string | null = null;

  try {
    if (backup && existsDir(target.dir)) {
      backupPath = `${target.dir}.bak`;
      fs.rmSync(backupPath, { recursive: true, force: true });
      fs.cpSync(target.dir, backupPath, { recursive: true });
    }

    // Replace instead of merge: a file removed from the package must not
    // survive in the installed copy.
    fs.rmSync(target.dir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(target.dir), { recursive: true });
    fs.cpSync(source, target.dir, { recursive: true });
    const installed = hashTree(target.dir);
    writeManifest(target.dir, installed.hash, installed.files);
    return { target, action, reason: null, backup: backupPath };
  } catch (err) {
    return { target, action: "failed", reason: (err as Error).message.split("\n")[0], backup: backupPath };
  }
}

/**
 * Install or update one skill directory.
 *
 * - absent                                        -> install
 * - present, not ours (no manifest)               -> skip unless --force
 * - present, ours but edited since (hash differs) -> skip unless --force
 * - present, ours and untouched                   -> update only when the source changed
 */
export function installSkill(
  sourceDir: string,
  target: SkillTarget,
  opts: { force?: boolean } = {},
): SkillResult {
  if (!existsDir(sourceDir)) {
    return { target, action: "failed", reason: `skill source not found: ${sourceDir}`, backup: null };
  }

  let source: { hash: string; files: string[] };
  try {
    source = hashTree(sourceDir);
  } catch (err) {
    return { target, action: "failed", reason: (err as Error).message.split("\n")[0], backup: null };
  }

  if (!existsDir(target.dir)) {
    return copyTree(sourceDir, target, "installed", false);
  }

  let current: { hash: string; files: string[] };
  try {
    current = hashTree(target.dir);
  } catch (err) {
    return { target, action: "failed", reason: (err as Error).message.split("\n")[0], backup: null };
  }

  const manifest = readManifest(target.dir);
  if (!manifest) {
    return opts.force
      ? copyTree(sourceDir, target, "updated", true)
      : {
          target,
          action: "skipped",
          reason: "existing skill was not installed by visual-audit; re-run with --force to replace it",
          backup: null,
        };
  }

  if (current.hash !== manifest.hash) {
    return opts.force
      ? copyTree(sourceDir, target, "updated", true)
      : {
          target,
          action: "skipped",
          reason: "the installed skill was edited; re-run with --force to replace it (a .bak is kept)",
          backup: null,
        };
  }

  if (manifest.version === VERSION && manifest.hash === source.hash) {
    return { target, action: "unchanged", reason: null, backup: null };
  }

  return copyTree(sourceDir, target, "updated", false);
}
