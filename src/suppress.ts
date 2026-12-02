import fs from "node:fs";
import path from "node:path";
import type { Bbox, Finding, SuppressionHit, SuppressionMode } from "./types.js";

/**
 * Suppressions.
 *
 * Two stores, one rule: the DOM attribute is the source of truth for anything
 * you control, because it survives refactors and shows up in code review.
 * The sidecar exists only for markup you cannot annotate (third-party widgets,
 * generated DOM), and it is committed so it is still reviewable.
 *
 * Nothing here is indefinite by accident: an entry without `until` is allowed
 * but the linter flags it.
 */

export interface SuppressionEntry {
  id: string;
  /** Rule id, or "*" for every rule on that target. */
  rule: string;
  selector?: string | null;
  component?: string | null;
  /** ISO date (YYYY-MM-DD or full ISO). null = no expiry. */
  until: string | null;
  why: string;
  mode: SuppressionMode;
  created: string;
}

export interface SidecarFile {
  version: 1;
  entries: SuppressionEntry[];
}

export interface CacheEntry {
  firstSeen: string;
  lastSeen: string;
  runs: number;
  hits: number;
  lastBbox: Bbox | null;
  rule: string;
  selector: string;
}

export interface CacheFile {
  version: 1;
  entries: Record<string, CacheEntry>;
}

const EMPTY_SIDECAR: SidecarFile = { version: 1, entries: [] };

export function loadSidecar(file: string): SidecarFile {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw) as SidecarFile;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) return { ...EMPTY_SIDECAR };
    return parsed;
  } catch {
    return { version: 1, entries: [] };
  }
}

export function saveSidecar(file: string, data: SidecarFile): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
}

export function loadCache(file: string): CacheFile {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as CacheFile;
    if (!parsed || parsed.version !== 1 || typeof parsed.entries !== "object") return { version: 1, entries: {} };
    return parsed;
  } catch {
    return { version: 1, entries: {} };
  }
}

export function saveCache(file: string, data: CacheFile): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
  } catch {
    /* cache is best-effort */
  }
}

function untilDate(until: string | null): Date | null {
  if (!until) return null;
  const trimmed = until.trim();
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? `${trimmed}T23:59:59.999Z` : trimmed;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function isExpired(until: string | null, now: Date): boolean {
  const d = untilDate(until);
  if (!d) return false;
  return d.getTime() < now.getTime();
}

export function isInvalidDate(until: string | null): boolean {
  if (!until) return false;
  return untilDate(until) === null;
}

/** Turn a sidecar entry into the same shape a DOM attribute produces. */
function toHit(entry: SuppressionEntry): SuppressionHit {
  return {
    rule: entry.rule,
    why: entry.why,
    until: entry.until,
    mode: entry.mode,
    origin: "sidecar",
    ref: entry.id,
  };
}

export function matchSidecar(
  entries: SuppressionEntry[],
  rule: string,
  selector: string,
  component: string | null,
): SuppressionHit | null {
  let best: SuppressionHit | null = null;
  let bestScore = -1;
  for (const entry of entries) {
    if (entry.rule !== "*" && entry.rule !== rule) continue;
    let score = 0;
    if (entry.selector && entry.selector === selector) score += 2;
    if (entry.component && component && entry.component === component) score += 2;
    if (!entry.selector && !entry.component) score += 0; // global rule suppression: lowest priority
    if (score === 0 && (entry.selector || entry.component)) continue;
    if (score > bestScore) {
      bestScore = score;
      best = toHit(entry);
    }
  }
  return best;
}

export interface LintIssue {
  severity: "error" | "warning" | "info";
  code: string;
  message: string;
  ref: string;
}

export interface LintReport {
  entries: number;
  issues: LintIssue[];
  stale: string[];
  pruneable: string[];
}

/**
 * Lint the suppression store against usage.
 *
 * A suppression that nobody validates is just a deleted test. This is the
 * counterweight to the whole feature: suppressions rot, and rot hides
 * regressions.
 */
export function lintSuppressions(
  sidecar: SidecarFile,
  cache: CacheFile,
  now = new Date(),
): LintReport {
  const issues: LintIssue[] = [];
  const stale: string[] = [];
  const pruneable: string[] = [];

  for (const entry of sidecar.entries) {
    if (isInvalidDate(entry.until)) {
      issues.push({
        severity: "error",
        code: "invalid-until",
        message: `until="${entry.until}" is not a valid date; the entry is treated as never expiring.`,
        ref: entry.id,
      });
    }
    if (!entry.until) {
      issues.push({
        severity: "warning",
        code: "no-expiry",
        message: "Suppression has no expiry date. Add until=YYYY-MM-DD so it gets re-reviewed.",
        ref: entry.id,
      });
    } else if (isExpired(entry.until, now)) {
      issues.push({
        severity: "error",
        code: "expired",
        message: `Suppression expired on ${entry.until} and is no longer applied.`,
        ref: entry.id,
      });
      pruneable.push(entry.id);
    }
    if (!entry.why || entry.why.length < 4) {
      issues.push({
        severity: "warning",
        code: "no-reason",
        message: 'Suppression has no useful "why". Future readers cannot judge it.',
        ref: entry.id,
      });
    }
    if (!entry.selector && !entry.component) {
      issues.push({
        severity: "warning",
        code: "too-broad",
        message: `Rule "${entry.rule}" is suppressed globally. Prefer scoping to a selector or component.`,
        ref: entry.id,
      });
    }
  }

  for (const [id, entry] of Object.entries(cache.entries)) {
    if (entry.hits === 0 && entry.runs >= 2) {
      issues.push({
        severity: "info",
        code: "never-hit",
        message: `Finding ${id} was never suppressed (${entry.runs} runs). Either it was fixed or the selector drifted.`,
        ref: id,
      });
      pruneable.push(id);
    }
    if (entry.runs >= 3 && entry.hits / entry.runs > 0.9) {
      issues.push({
        severity: "info",
        code: "permanent-skip",
        message: `Finding ${id} is suppressed on ${Math.round((entry.hits / entry.runs) * 100)}% of runs. Consider fixing the root cause instead.`,
        ref: id,
      });
    }
  }

  return { entries: sidecar.entries.length, issues, stale, pruneable: Array.from(new Set(pruneable)) };
}

/** Record what we saw, so the linter can detect drift and permanent skips. */
export function updateCache(
  cache: CacheFile,
  findings: Finding[],
  suppressedIds: Set<string>,
  now = new Date(),
): CacheFile {
  const iso = now.toISOString();
  for (const f of findings) {
    const existing = cache.entries[f.id];
    const record: CacheEntry = existing ?? {
      firstSeen: iso,
      lastSeen: iso,
      runs: 0,
      hits: 0,
      lastBbox: null,
      rule: f.rule,
      selector: f.element.selector,
    };
    record.runs += 1;
    record.lastSeen = iso;
    if (suppressedIds.has(f.id)) record.hits += 1;
    record.lastBbox = f.bbox;
    cache.entries[f.id] = record;
  }
  return cache;
}
