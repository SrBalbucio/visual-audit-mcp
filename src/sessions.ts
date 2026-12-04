import fs from "node:fs";
import path from "node:path";
import type { AuditResult, Config } from "./types.js";

/**
 * Session persistence.
 *
 * An MCP host usually keeps one process, but not always: a restart, a crash,
 * or a host that spawns one process per tool call would otherwise lose the
 * session and make visual_describe/visual_recheck/visual_apply fail. Sessions
 * are small JSON files (no screenshots) under the same local state directory
 * as the cache, which is already gitignored.
 */
/**
 * A crawl can address up to 50 routes, so the bound must be at least that
 * large or the first routes would be pruned before visual_describe can reach
 * them.
 */
export const MAX_SESSIONS = 64;

function dirOf(cfg: Config): string {
  return path.join(path.dirname(cfg.suppress.cache), "sessions");
}

function fileFor(cfg: Config, sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "") || "unknown";
  return path.join(dirOf(cfg), `${safe}.json`);
}

/** Exposed for tests and diagnostics; not part of the MCP surface. */
export function sessionDir(cfg: Config): string {
  return dirOf(cfg);
}

export function saveSession(cfg: Config, audit: AuditResult): void {
  try {
    const dir = dirOf(cfg);
    fs.mkdirSync(dir, { recursive: true });
    const file = fileFor(cfg, audit.sessionId);
    const tmp = `${file}.${process.pid}.tmp`;
    // Write then rename so a reader never sees a half-written JSON file.
    fs.writeFileSync(tmp, JSON.stringify(audit), "utf8");
    fs.renameSync(tmp, file);
    pruneSessions(cfg);
  } catch {
    // Best-effort: a read-only checkout must not break an audit.
  }
}

export function loadSession(cfg: Config, sessionId: string): AuditResult | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(fileFor(cfg, sessionId), "utf8")) as AuditResult;
    if (!parsed || typeof parsed.sessionId !== "string" || parsed.sessionId !== sessionId) return null;
    if (!Array.isArray(parsed.findings) || typeof parsed.url !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Newest valid session on disk, ignoring corrupt or unrelated JSON files. */
export function latestSessionFromDisk(cfg: Config): AuditResult | null {
  try {
    const dir = dirOf(cfg);
    const files = fs
      .readdirSync(dir)
      .filter((file) => file.endsWith(".json"))
      .map((file) => {
        const full = path.join(dir, file);
        return { id: file.slice(0, -".json".length), mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);

    for (const entry of files) {
      const loaded = loadSession(cfg, entry.id);
      if (loaded) return loaded;
    }
    return null;
  } catch {
    return null;
  }
}

export function pruneSessions(cfg: Config, max = MAX_SESSIONS): void {
  try {
    const dir = dirOf(cfg);
    const files = fs
      .readdirSync(dir)
      .filter((file) => file.endsWith(".json"))
      .map((file) => {
        const full = path.join(dir, file);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);

    for (const entry of files.slice(max)) fs.unlinkSync(entry.full);
  } catch {
    // Best-effort.
  }
}
