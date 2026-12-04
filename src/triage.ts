import { createHash } from "node:crypto";
import { CONDITION_LABEL } from "./types.js";
import type { Bbox, ConditionId, Finding, RawFinding, Severity, TriageStats } from "./types.js";
import { isExpired, matchSidecar, type SuppressionEntry } from "./suppress.js";

export interface RawEntry {
  raw: RawFinding;
  viewport: { width: number; height: number; label: string };
  condition: ConditionId;
  pass: number;
}

export interface TriageOptions {
  passes: number;
  maxFindings: number;
  sidecar: SuppressionEntry[];
  now?: Date;
}

const SEVERITY_WEIGHT: Record<Severity, number> = {
  critical: 100,
  major: 55,
  minor: 25,
  info: 8,
};

const SEVERITY_ORDER: Severity[] = ["info", "minor", "major", "critical"];

function worse(a: Severity, b: Severity): Severity {
  return SEVERITY_ORDER.indexOf(a) >= SEVERITY_ORDER.indexOf(b) ? a : b;
}

function hash(input: string, len: number): string {
  return createHash("sha1").update(input).digest("hex").slice(0, len);
}

function idKey(raw: RawFinding, condition: ConditionId): string {
  return [raw.rule, raw.element.selector, raw.element.component ?? "", condition].join("|");
}

function fingerprint(raw: RawFinding): string {
  const q = (n: number): number => Math.round(n / 8) * 8;
  const b: Bbox = raw.bbox;
  return [raw.rule, raw.element.selector, q(b.x), q(b.y), q(b.width), q(b.height)].join("|");
}

function selectorRoot(selector: string): string {
  const parts = selector.split(" > ").filter(Boolean);
  return parts.slice(-2).join(" > ") || selector;
}

/**
 * Mechanical reduction. This is the ONLY thing the server is allowed to judge:
 * whether two observations are the same observation, and in what order to
 * present them. It never decides whether an observation is a bug.
 */
export function triage(
  entries: RawEntry[],
  opts: TriageOptions,
): { findings: Finding[]; stats: TriageStats; suppressedIds: Set<string> } {
  const now = opts.now ?? new Date();
  const stats: TriageStats = {
    collected: entries.length,
    afterDedupe: 0,
    afterSuppression: 0,
    emitted: 0,
    truncated: 0,
    truncatedByRule: {},
    unstable: 0,
    suppressed: 0,
    suppressionExpired: 0,
    byCondition: {},
  };

  // 1. dedupe inside (viewport, pass)
  const seen = new Set<string>();
  const deduped: RawEntry[] = [];
  for (const entry of entries) {
    const key = `${entry.condition}@${entry.viewport.label}#${entry.pass}#${fingerprint(entry.raw)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(entry);
    stats.byCondition[entry.condition] = (stats.byCondition[entry.condition] ?? 0) + 1;
  }
  stats.afterDedupe = deduped.length;

  // 2. suppression
  const kept: RawEntry[] = [];
  const suppressedIds = new Set<string>();
  for (const entry of deduped) {
    let hit = entry.raw.suppression;
    if (!hit) {
      hit = matchSidecar(
        opts.sidecar,
        entry.raw.rule,
        entry.raw.element.selector,
        entry.raw.element.component,
      );
    }
    if (hit) {
      if (isExpired(hit.until, now)) {
        stats.suppressionExpired += 1;
        hit = null;
      } else if (hit.mode === "ignore") {
        stats.suppressed += 1;
        suppressedIds.add("f_" + hash(idKey(entry.raw, entry.condition), 8));
        continue;
      }
    }
    entry.raw.suppression = hit;
    if (hit && hit.mode === "expected") {
      entry.raw.severity = "info";
      entry.raw.confidence = Math.min(entry.raw.confidence, 0.5);
    }
    kept.push(entry);
  }
  stats.afterSuppression = kept.length;

  // 3. merge across viewports and passes
  interface Group {
    entries: RawEntry[];
    viewports: Map<string, { width: number; passes: Set<number> }>;
  }
  const groups = new Map<string, Group>();
  for (const entry of kept) {
    const key = idKey(entry.raw, entry.condition);
    let group = groups.get(key);
    if (!group) {
      group = { entries: [], viewports: new Map() };
      groups.set(key, group);
    }
    group.entries.push(entry);
    let vp = group.viewports.get(entry.viewport.label);
    if (!vp) {
      vp = { width: entry.viewport.width, passes: new Set() };
      group.viewports.set(entry.viewport.label, vp);
    }
    vp.passes.add(entry.pass);
  }

  const merged: Finding[] = [];
  groups.forEach((group, key) => {
    const first = group.entries[0];
    let severity: Severity = first.raw.severity;
    let confidence = first.raw.confidence;
    // When the same observation has different severities across viewports,
    // present the bbox/evidence/question from the worst one: the finding is
    // already ranked by that severity. Choosing a representative is ordering,
    // not judgement.
    let representative = first;
    for (const e of group.entries) {
      severity = worse(severity, e.raw.severity);
      confidence = Math.max(confidence, e.raw.confidence);
      if (SEVERITY_ORDER.indexOf(e.raw.severity) > SEVERITY_ORDER.indexOf(representative.raw.severity)) {
        representative = e;
      }
    }

    let maxPasses = 0;
    const widths: number[] = [];
    const labels: string[] = [];
    group.viewports.forEach((vp, label) => {
      maxPasses = Math.max(maxPasses, vp.passes.size);
      widths.push(vp.width);
      labels.push(label);
    });
    const stable = maxPasses >= opts.passes;

    merged.push({
      id: "f_" + hash(key, 8),
      fingerprint: fingerprint(first.raw),
      rule: first.raw.rule,
      severity,
      confidence: Math.round(confidence * 100) / 100,
      reproduced: `${maxPasses}/${opts.passes}`,
      stable,
      element: representative.raw.element,
      bbox: representative.raw.bbox,
      atViewport: { width: representative.viewport.width, height: representative.viewport.height },
      evidence: representative.raw.evidence,
      question: representative.raw.question,
      condition: first.condition,
      conditionLabel: CONDITION_LABEL[first.condition] ?? first.condition,
      viewportLabels: labels.sort(),
      viewportWidths: Array.from(new Set(widths)).sort((a, b) => a - b),
      suppression: first.raw.suppression,
      suppressionStale: false,
      cluster: { key: "", instances: 1, rootCause: null },
    });
  });

  // 4. cluster: same rule, same component or same selector root
  const clusters = new Map<string, Finding[]>();
  for (const f of merged) {
    const root = f.element.component ?? selectorRoot(f.element.selector);
    const key = `${f.rule}|${root}`;
    f.cluster.key = key;
    f.cluster.rootCause = f.element.component ?? null;
    let list = clusters.get(key);
    if (!list) {
      list = [];
      clusters.set(key, list);
    }
    list.push(f);
  }
  clusters.forEach((list) => {
    for (const f of list) f.cluster.instances = list.length;
  });

  // 5. rank and budget
  const score = (f: Finding): number => {
    let s = SEVERITY_WEIGHT[f.severity] * f.confidence;
    if (!f.stable) s *= 0.45;
    if (f.viewportWidths.length === 1 && f.viewportWidths[0] !== 1440) s *= 1.2;
    // A condition-provoked finding only exists because we went looking for it.
    // That is exactly the kind of bug that survives many sessions unobserved.
    if (f.condition !== "default") s *= 1.25;
    if (f.element.source) s *= 1.05;
    return s;
  };
  merged.sort((a, b) => score(b) - score(a));

  // Budget with diversity.
  //
  // A plain global cut lets one rule crowd out everything else: on a real app,
  // 13 of 15 slots went to low-contrast and the clipped/overflow findings that
  // matter never reached the model. Round-robin across rules guarantees every
  // rule gets its strongest findings in before any rule gets seconds.
  const pickDiverse = (sorted: Finding[], budget: number): { kept: Finding[]; overflow: Finding[] } => {
    if (sorted.length <= budget) return { kept: sorted, overflow: [] };

    const byRule = new Map<string, Finding[]>();
    for (const f of sorted) {
      let list = byRule.get(f.rule);
      if (!list) {
        list = [];
        byRule.set(f.rule, list);
      }
      list.push(f);
    }

    const groups = Array.from(byRule.values()).sort((a, b) => score(b[0]) - score(a[0]));
    const kept: Finding[] = [];
    let round = 0;

    while (kept.length < budget) {
      let added = false;
      for (const group of groups) {
        if (round >= group.length) continue;
        if (kept.length >= budget) break;
        kept.push(group[round]);
        added = true;
      }
      if (!added) break;
      round += 1;
    }

    const keptIds = new Set(kept.map((f) => f.id));
    return {
      kept: sorted.filter((f) => keptIds.has(f.id)),
      overflow: sorted.filter((f) => !keptIds.has(f.id)),
    };
  };

  const selection = pickDiverse(merged, opts.maxFindings);
  const findings = selection.kept;
  const overflow = selection.overflow;
  stats.truncated = overflow.length;
  for (const f of overflow) {
    stats.truncatedByRule[f.rule] = (stats.truncatedByRule[f.rule] ?? 0) + 1;
  }
  stats.emitted = findings.length;
  stats.unstable = findings.filter((f) => !f.stable).length;

  return { findings, stats, suppressedIds };
}
