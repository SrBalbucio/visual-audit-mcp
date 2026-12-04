import fs from "node:fs";
import path from "node:path";
import type { AuditResult, ConditionId, Config, Finding, Severity } from "./types.js";

/**
 * Temporal baseline.
 *
 * A baseline is a saved audit of one URL at one engine/viewport/condition
 * matrix. Comparing a later run against it answers the question a diff between
 * engines cannot: "did this regress since last time?"
 *
 * Baselines are machine-local: they depend on the browser build and viewport
 * matrix, so they live next to the cache and are not committed.
 */
const VERSION = 1;
const MAX_ITEMS = 50;

const SEVERITY_RANK: Record<Severity, number> = {
  critical: 4,
  major: 3,
  minor: 2,
  info: 1,
};

export interface BaselineFile {
  version: 1;
  name: string;
  savedAt: string;
  session: AuditResult;
}

export interface BaselineMeta {
  name: string;
  slug: string;
  url: string;
  savedAt: string;
  engine: string;
  mode: string;
  findings: number;
  viewports: string[];
}

export interface DiffItem {
  id: string;
  rule: string;
  severity: Severity;
  selector: string;
  component: string | null;
  text: string | null;
  question: string;
  previousSeverity?: Severity;
  bboxDelta?: { dx: number; dy: number; dw: number; dh: number };
  note?: string;
}

export interface BaselineDiffReport {
  baseline: {
    name: string;
    savedAt: string;
    url: string;
    engine: string;
    mode: string;
    findings: number;
    viewports: string[];
  };
  current: {
    sessionId: string;
    url: string;
    engine: string;
    mode: string;
    findings: number;
    viewports: string[];
  };
  summary: {
    new: number;
    resolved: number;
    changed: number;
    persisting: number;
    byRule: Record<string, { new: number; resolved: number; changed: number; persisting: number }>;
    truncated: boolean;
  };
  new: DiffItem[];
  resolved: DiffItem[];
  changed: DiffItem[];
  note: string;
}

function dirOf(cfg: Config): string {
  return path.join(path.dirname(cfg.suppress.cache), "baselines");
}

export function baselineDir(cfg: Config): string {
  return dirOf(cfg);
}

export function slugifyBaseline(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return (slug || "default").slice(0, 80);
}

export function defaultBaselineName(url: string): string {
  try {
    const parsed = new URL(url);
    const base = parsed.protocol === "file:" ? path.basename(parsed.pathname) : parsed.host;
    const pathname = parsed.pathname === "/" ? "" : parsed.pathname;
    return slugifyBaseline(`${base}${pathname}`);
  } catch {
    return "default";
  }
}

function fileFor(cfg: Config, name: string): string {
  return path.join(dirOf(cfg), `${slugifyBaseline(name)}.json`);
}

function metaOf(payload: BaselineFile): BaselineMeta {
  const session = payload.session;
  return {
    name: payload.name,
    slug: slugifyBaseline(payload.name),
    url: session.url,
    savedAt: payload.savedAt,
    engine: session.engine,
    mode: session.mode,
    findings: session.findings.length,
    viewports: session.viewports.map((v) => `${v.width}x${v.height}`),
  };
}

function isValid(payload: unknown): payload is BaselineFile {
  const p = payload as Partial<BaselineFile> | null;
  return Boolean(
    p &&
      p.version === VERSION &&
      typeof p.name === "string" &&
      typeof p.savedAt === "string" &&
      p.session &&
      typeof p.session.url === "string" &&
      typeof p.session.engine === "string" &&
      typeof p.session.mode === "string" &&
      Array.isArray(p.session.viewports) &&
      Array.isArray(p.session.findings) &&
      p.session.stats &&
      typeof p.session.stats.truncated === "number",
  );
}

export function saveBaseline(cfg: Config, session: AuditResult, name?: string): BaselineMeta {
  const baselineName = (name && name.trim()) || defaultBaselineName(session.url);
  const payload: BaselineFile = {
    version: VERSION,
    name: baselineName,
    savedAt: new Date().toISOString(),
    session,
  };
  const file = fileFor(cfg, baselineName);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload), "utf8");
  fs.renameSync(tmp, file);
  return metaOf(payload);
}

export function loadBaseline(cfg: Config, name: string): BaselineFile | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(fileFor(cfg, name), "utf8")) as unknown;
    return isValid(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function listBaselines(cfg: Config): BaselineMeta[] {
  try {
    const dir = dirOf(cfg);
    return fs
      .readdirSync(dir)
      .filter((file) => file.endsWith(".json"))
      .map((file) => {
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as unknown;
          return isValid(parsed) ? metaOf(parsed) : null;
        } catch {
          return null;
        }
      })
      .filter((meta): meta is BaselineMeta => meta !== null)
      .sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  } catch {
    return [];
  }
}

export function dropBaseline(cfg: Config, name: string): boolean {
  try {
    fs.unlinkSync(fileFor(cfg, name));
    return true;
  } catch {
    return false;
  }
}

export function baselineConditions(session: AuditResult): ConditionId[] {
  const declared = (session as Partial<AuditResult>).conditions;
  if (Array.isArray(declared) && declared.length > 0) return declared;
  const derived = Array.from(new Set(session.findings.map((finding) => finding.condition)));
  return derived.length > 0 ? derived : ["default"];
}

function toItem(finding: Finding): DiffItem {
  return {
    id: finding.id,
    rule: finding.rule,
    severity: finding.severity,
    selector: finding.element.selector,
    component: finding.element.component,
    text: finding.element.text,
    question: finding.question,
  };
}

function bySeverity(a: DiffItem, b: DiffItem): number {
  const diff = (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0);
  return diff !== 0 ? diff : a.rule.localeCompare(b.rule);
}

function viewportKey(session: AuditResult): string {
  return session.viewports
    .map((v) => `${v.width}x${v.height}`)
    .sort()
    .join(",");
}

export function compareSessions(
  baseline: AuditResult,
  current: AuditResult,
  meta: { name: string; savedAt: string },
): BaselineDiffReport {
  const conditions = baselineConditions(baseline);
  const baseFindings = baseline.findings.filter((finding) => conditions.includes(finding.condition));
  const currFindings = current.findings.filter((finding) => conditions.includes(finding.condition));

  const baseById = new Map(baseFindings.map((finding) => [finding.id, finding]));
  const currById = new Map(currFindings.map((finding) => [finding.id, finding]));

  const added: DiffItem[] = [];
  const resolved: DiffItem[] = [];
  const changed: DiffItem[] = [];
  let persisting = 0;
  const byRule: Record<string, { new: number; resolved: number; changed: number; persisting: number }> = {};

  const bump = (rule: string, key: "new" | "resolved" | "changed" | "persisting"): void => {
    const row = byRule[rule] ?? { new: 0, resolved: 0, changed: 0, persisting: 0 };
    row[key] += 1;
    byRule[rule] = row;
  };

  for (const finding of currFindings) {
    const before = baseById.get(finding.id);
    if (!before) {
      added.push(toItem(finding));
      bump(finding.rule, "new");
      continue;
    }

    const sameViewport =
      before.atViewport.width === finding.atViewport.width && before.atViewport.height === finding.atViewport.height;
    const dx = Math.round(finding.bbox.x - before.bbox.x);
    const dy = Math.round(finding.bbox.y - before.bbox.y);
    const dw = Math.round(finding.bbox.width - before.bbox.width);
    const dh = Math.round(finding.bbox.height - before.bbox.height);
    const moved = sameViewport && (Math.abs(dx) > 2 || Math.abs(dy) > 2 || Math.abs(dw) > 2 || Math.abs(dh) > 2);

    if (finding.severity !== before.severity || moved) {
      changed.push({
        ...toItem(finding),
        previousSeverity: before.severity,
        bboxDelta: sameViewport ? { dx, dy, dw, dh } : undefined,
        note: sameViewport ? undefined : "Measured at a different viewport; geometry delta omitted.",
      });
      bump(finding.rule, "changed");
    } else {
      persisting += 1;
      bump(finding.rule, "persisting");
    }
  }

  for (const finding of baseFindings) {
    if (currById.has(finding.id)) continue;
    resolved.push(toItem(finding));
    bump(finding.rule, "resolved");
  }

  added.sort(bySeverity);
  resolved.sort(bySeverity);
  changed.sort(bySeverity);

  const notes: string[] = [];
  notes.push(
    `Compared ${baseFindings.length} baseline finding(s) with ${currFindings.length} current finding(s); ` +
      `${added.length} new, ${resolved.length} resolved, ${changed.length} changed, ${persisting} persisting.`,
  );
  if (baseline.engine !== current.engine) {
    notes.push(
      `Baseline is ${baseline.engine} and current is ${current.engine}: this is a cross-engine diff, not temporal.`,
    );
  }
  if (baseline.browser?.channel !== current.browser?.channel) {
    notes.push(`Browser channel changed: ${baseline.browser?.channel ?? "unknown"} -> ${current.browser?.channel ?? "unknown"}.`);
  }
  if (baseline.url !== current.url) notes.push(`URL changed: ${baseline.url} -> ${current.url}.`);
  if (baseline.mode !== current.mode) {
    notes.push(`Mode changed: ${baseline.mode} -> ${current.mode}; info-level findings may differ.`);
  }
  if (viewportKey(baseline) !== viewportKey(current)) {
    notes.push(`Viewport matrix changed: ${viewportKey(baseline)} -> ${viewportKey(current)}.`);
  }
  if (baseline.passes !== current.passes) {
    notes.push(`Pass count changed: ${baseline.passes} -> ${current.passes}; stability may differ.`);
  }
  const baseRules = (baseline as Partial<AuditResult>).rules ?? null;
  const currRules = (current as Partial<AuditResult>).rules ?? null;
  const baseRulesKey = baseRules ? baseRules.slice().sort().join(",") : "all";
  const currRulesKey = currRules ? currRules.slice().sort().join(",") : "all";
  if (baseRulesKey !== currRulesKey) {
    notes.push(`Rule filter changed: ${baseRulesKey} -> ${currRulesKey}.`);
  }
  const currentConditions = (current as Partial<AuditResult>).conditions ?? [];
  const missing = conditions.filter((condition) => !currentConditions.includes(condition));
  if (missing.length > 0) notes.push(`Current session is missing conditions: ${missing.join(", ")}.`);
  if (baseline.stats.truncated > 0) {
    notes.push(`Baseline truncated ${baseline.stats.truncated} finding(s); some "new" may be overcounted.`);
  }
  if (current.stats.truncated > 0) {
    notes.push(`Current audit truncated ${current.stats.truncated} finding(s); some "resolved" may be undercounted.`);
  }

  const truncated = added.length > MAX_ITEMS || resolved.length > MAX_ITEMS || changed.length > MAX_ITEMS;
  if (truncated) notes.push(`Lists are capped at ${MAX_ITEMS} items; summaries are complete.`);

  return {
    baseline: {
      name: meta.name,
      savedAt: meta.savedAt,
      url: baseline.url,
      engine: baseline.engine,
      mode: baseline.mode,
      findings: baseFindings.length,
      viewports: baseline.viewports.map((v) => `${v.width}x${v.height}`),
    },
    current: {
      sessionId: current.sessionId,
      url: current.url,
      engine: current.engine,
      mode: current.mode,
      findings: currFindings.length,
      viewports: current.viewports.map((v) => `${v.width}x${v.height}`),
    },
    summary: {
      new: added.length,
      resolved: resolved.length,
      changed: changed.length,
      persisting,
      byRule,
      truncated,
    },
    new: added.slice(0, MAX_ITEMS),
    resolved: resolved.slice(0, MAX_ITEMS),
    changed: changed.slice(0, MAX_ITEMS),
    note: notes.join(" "),
  };
}
