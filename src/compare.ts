import type { AuditResult, ConditionId, Config, EngineId, Finding, LayoutItem, Viewport } from "./types.js";
import { runAudit } from "./audit.js";

/**
 * Cross-engine divergence.
 *
 * Two engines render the same DOM differently. Sometimes a rule catches it
 * (the element clips in one engine only). Often it does not: everything looks
 * fine, things are just *different* — a button 3px taller, a label wrapping to
 * two lines, a control 8px narrower.
 *
 * The hard part is not measuring, it is not drowning in consequences: when one
 * element grows, every element below it shifts. So divergences are classified:
 *
 *   root       - size/lines changed and no descendant explains it
 *   propagated - size/lines changed, but a descendant changed too
 *   shifted    - only position moved; almost always a consequence
 *   missing    - the element exists in one engine and not the other
 *
 * Position-only shifts are summarised, not listed, because they are noise.
 */

/**
 * Not every divergence is a layout bug.
 *
 * Native controls come from a UA stylesheet that no two engines share, and
 * monospace fonts resolve to different faces with different metrics. Both are
 * real rendering differences and neither is actionable — they are the noise
 * floor of any cross-engine comparison. Reporting them next to a genuine flex
 * bug teaches the reader to skim.
 */
export type DivergenceClass = "layout" | "native-control" | "font-metric";

const NATIVE_CONTROL_TAGS = new Set(["input", "select", "textarea", "button", "option", "optgroup", "progress", "meter"]);

function classifyDivergence(item: LayoutItem): DivergenceClass {
  if (item.mono) return "font-metric";
  if (NATIVE_CONTROL_TAGS.has(item.tag)) return "native-control";
  return "layout";
}

export interface CompareOptions {
  url: string;
  engines?: EngineId[];
  viewports?: "auto" | Viewport[];
  conditions?: ConditionId[];
  rules?: string[];
  mode?: "fast" | "deep";
  thresholdPx?: number;
  maxDivergences?: number;
  maxFindings?: number;
  /** Include font-metric and native-control divergences. Default false. */
  includeNoise?: boolean;
}

export interface LayoutDivergence {
  selector: string;
  /** Stable index path used for identity and ancestry. */
  path: string;
  tag: string;
  text: string | null;
  /** Viewport of the representative (worst) occurrence. */
  viewport: string;
  condition: ConditionId;
  /** Every viewport where this element diverged. */
  viewports: string[];
  /** Every condition where it diverged. */
  conditions: ConditionId[];
  delta: { dx: number; dy: number; dw: number; dh: number; lines: number };
  kind: "root" | "propagated" | "shifted" | "missing";
  class: DivergenceClass;
  /** Nearest diverging ancestor, for shifted/propagated entries. */
  causedBy: string | null;
  score: number;
}

export interface FindingDivergence {
  id: string;
  rule: string;
  selector: string;
  condition: ConditionId;
  severity: string;
  viewportWidths: number[];
  presentIn: "baseline" | "target";
}

export interface CompareResult {
  url: string;
  baseline: { engine: EngineId; sessionId: string; durationMs: number; findings: number };
  target: { engine: EngineId; sessionId: string; durationMs: number; findings: number };
  summary: {
    elementsCompared: number;
    roots: number;
    propagated: number;
    shifted: number;
    missing: number;
    /** Every merged divergence, including the filtered ones. */
    byClass: Record<DivergenceClass, number>;
    /** Divergences hidden from layoutDivergences by default. */
    hidden: { "native-control": number; "font-metric": number };
    findingsOnlyInBaseline: number;
    findingsOnlyInTarget: number;
    sharedFindings: number;
    thresholdPx: number;
    truncated: boolean;
  };
  layoutDivergences: LayoutDivergence[];
  findingDivergences: FindingDivergence[];
  signals: { baseline: AuditResult["signals"]; target: AuditResult["signals"] };
  note: string;
}

const SEVERITY_RANK: Record<string, number> = { critical: 4, major: 3, minor: 2, info: 1 };

function round(n: number): number {
  return Math.round(n * 10) / 10;
}

function findingKey(f: Finding): string {
  return `${f.rule}|${f.element.selector}|${f.condition}`;
}

/**
 * Ancestry is computed on the index path, never on the selector: selectors are
 * truncated for readability, so a deep element's selector is a suffix of its
 * ancestor's and prefix matching silently fails.
 */
function ancestorsOf(path: string, present: Set<string>): string[] {
  const parts = path.split("/");
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    const candidate = parts.slice(0, i).join("/");
    if (present.has(candidate)) out.push(candidate);
  }
  return out;
}

export async function compareEngines(cfg: Config, options: CompareOptions): Promise<CompareResult> {
  const engines = options.engines && options.engines.length ? options.engines : (["chromium", "webkit"] as EngineId[]);
  if (engines.length !== 2) {
    throw new Error(`Cross-engine comparison takes exactly two engines, got ${engines.length}.`);
  }
  const [baselineEngine, targetEngine] = engines;
  if (baselineEngine === targetEngine) {
    throw new Error("The two engines must be different.");
  }

  const threshold = options.thresholdPx ?? 2;
  const maxDivergences = options.maxDivergences ?? 40;

  // The baseline run resolves the viewport matrix; the target reuses it
  // verbatim, so the two snapshots are guaranteed to be aligned. Discovering
  // breakpoints per engine would risk comparing different widths.
  const baseline = await runAudit(cfg, {
    url: options.url,
    engine: baselineEngine,
    viewports: options.viewports,
    conditions: options.conditions,
    rules: options.rules,
    mode: options.mode,
    maxFindings: options.maxFindings,
    captureLayout: true,
  });

  const target = await runAudit(cfg, {
    url: options.url,
    engine: targetEngine,
    viewports: baseline.viewports,
    conditions: options.conditions,
    rules: options.rules,
    mode: options.mode,
    maxFindings: options.maxFindings,
    captureLayout: true,
  });

  const baseFrames = new Map<string, LayoutItem[]>();
  for (const frame of baseline.layout ?? []) {
    baseFrames.set(`${frame.viewport}|${frame.condition}`, frame.items);
  }
  const targetFrames = new Map<string, LayoutItem[]>();
  for (const frame of target.layout ?? []) {
    targetFrames.set(`${frame.viewport}|${frame.condition}`, frame.items);
  }

  // Occurrences are per (viewport, condition); they are merged per element
  // right after collection.
  type Occurrence = Omit<LayoutDivergence, "viewports" | "conditions">;
  const divergences: Occurrence[] = [];
  let elementsCompared = 0;

  for (const [frameKey, baseItems] of baseFrames) {
    const targetItems = targetFrames.get(frameKey);
    if (!targetItems) continue;

    const [viewport, condition] = frameKey.split("|") as [string, ConditionId];
    const baseMap = new Map(baseItems.map((i) => [i.path, i]));
    const targetMap = new Map(targetItems.map((i) => [i.path, i]));

    // size/line divergences first, so ancestry can be resolved against them
    const sized = new Set<string>();
    for (const [path, item] of baseMap) {
      const other = targetMap.get(path);
      if (!other) continue;
      elementsCompared += 1;
      const dw = round(other.bbox.width - item.bbox.width);
      const dh = round(other.bbox.height - item.bbox.height);
      const lines = other.lineCount - item.lineCount;
      if (Math.abs(dw) >= threshold || Math.abs(dh) >= threshold || lines !== 0) sized.add(path);
    }

    for (const [path, item] of baseMap) {
      const other = targetMap.get(path);

      if (!other) {
        divergences.push({
          selector: item.selector,
          path,
          tag: item.tag,
          text: item.text,
          viewport,
          condition,
          delta: { dx: 0, dy: 0, dw: 0, dh: 0, lines: 0 },
          kind: "missing",
          class: classifyDivergence(item),
          causedBy: null,
          score: 50,
        });
        continue;
      }

      const dx = round(other.bbox.x - item.bbox.x);
      const dy = round(other.bbox.y - item.bbox.y);
      const dw = round(other.bbox.width - item.bbox.width);
      const dh = round(other.bbox.height - item.bbox.height);
      const lines = other.lineCount - item.lineCount;

      const sizeChanged = Math.abs(dw) >= threshold || Math.abs(dh) >= threshold || lines !== 0;

      if (sizeChanged) {
        // A descendant that also changed means this element is probably a
        // consequence of the child's intrinsic size, not the cause.
        const hasDivergentDescendant = Array.from(sized).some(
          (candidate) => candidate !== path && candidate.startsWith(path + "/"),
        );
        divergences.push({
          selector: item.selector,
          path,
          tag: item.tag,
          text: item.text,
          viewport,
          condition,
          delta: { dx, dy, dw, dh, lines },
          kind: hasDivergentDescendant ? "propagated" : "root",
          class: classifyDivergence(item),
          causedBy: null,
          score: Math.max(Math.abs(dw), Math.abs(dh)) + Math.abs(lines) * 6,
        });
        continue;
      }

      const shifted = Math.abs(dx) >= threshold || Math.abs(dy) >= threshold;
      if (!shifted) continue;

      const ancs = ancestorsOf(path, sized);
      const causedByPath = ancs.length ? ancs[ancs.length - 1] : null;
      divergences.push({
        selector: item.selector,
        path,
        tag: item.tag,
        text: item.text,
        viewport,
        condition,
        delta: { dx, dy, dw, dh, lines },
        kind: "shifted",
        class: classifyDivergence(item),
        causedBy: causedByPath ? baseMap.get(causedByPath)?.selector ?? null : null,
        score: Math.max(Math.abs(dx), Math.abs(dy)),
      });
    }

    for (const [path, item] of targetMap) {
      if (baseMap.has(path)) continue;
      divergences.push({
        selector: item.selector,
        path,
        tag: item.tag,
        text: item.text,
        viewport,
        condition,
        delta: { dx: 0, dy: 0, dw: 0, dh: 0, lines: 0 },
        kind: "missing",
        class: classifyDivergence(item),
        causedBy: null,
        score: 50,
      });
    }
  }

  // One element diverging at six widths is ONE divergence with six widths, not
  // six entries. Without this, auto viewports alone produce 30 "roots" for five
  // elements and the report becomes unreadable.
  const order = { root: 0, missing: 1, propagated: 2, shifted: 3 } as const;

  interface Merged extends LayoutDivergence {
    viewports: string[];
    conditions: ConditionId[];
  }
  const byPath = new Map<string, Merged>();

  for (const entry of divergences) {
    const existing = byPath.get(entry.path);
    if (!existing) {
      byPath.set(entry.path, {
        ...entry,
        viewports: [entry.viewport],
        conditions: [entry.condition],
      });
      continue;
    }
    if (!existing.viewports.includes(entry.viewport)) existing.viewports.push(entry.viewport);
    if (!existing.conditions.includes(entry.condition)) existing.conditions.push(entry.condition);

    const betterKind = order[entry.kind] < order[existing.kind];
    const sameKindWorse = order[entry.kind] === order[existing.kind] && entry.score > existing.score;
    if (betterKind || sameKindWorse) {
      existing.kind = entry.kind;
      existing.delta = entry.delta;
      existing.viewport = entry.viewport;
      existing.condition = entry.condition;
      existing.causedBy = entry.causedBy;
      existing.score = entry.score;
    }
  }

  const merged = Array.from(byPath.values()).map((entry) => ({
    ...entry,
    viewports: entry.viewports.slice().sort(),
    conditions: Array.from(new Set(entry.conditions)),
  }));
  merged.sort((a, b) => order[a.kind] - order[b.kind] || b.score - a.score);

  const byClass: Record<DivergenceClass, number> = { layout: 0, "native-control": 0, "font-metric": 0 };
  for (const entry of merged) byClass[entry.class] += 1;

  const includeNoise = options.includeNoise === true;
  const visible = includeNoise ? merged : merged.filter((d) => d.class === "layout");
  const hidden = {
    "native-control": byClass["native-control"],
    "font-metric": byClass["font-metric"],
  };

  // Counts describe what is actually listed, so the summary never disagrees
  // with the array next to it. byClass carries the full picture.
  const roots = visible.filter((d) => d.kind === "root").length;
  const propagated = visible.filter((d) => d.kind === "propagated").length;
  const shifted = visible.filter((d) => d.kind === "shifted").length;
  const missing = visible.filter((d) => d.kind === "missing").length;

  const kept: LayoutDivergence[] = [];
  let shiftedKept = 0;
  for (const d of visible) {
    if (d.kind === "shifted") {
      if (shiftedKept >= 8) continue;
      shiftedKept += 1;
    }
    if (kept.length >= maxDivergences) break;
    kept.push(d);
  }
  const truncated = kept.length < visible.length;

  // ---- findings diff ----
  const baseFindings = new Map(baseline.findings.map((f) => [findingKey(f), f]));
  const targetFindings = new Map(target.findings.map((f) => [findingKey(f), f]));

  const findingDivergences: FindingDivergence[] = [];
  for (const [key, finding] of targetFindings) {
    if (baseFindings.has(key)) continue;
    findingDivergences.push({
      id: finding.id,
      rule: finding.rule,
      selector: finding.element.selector,
      condition: finding.condition,
      severity: finding.severity,
      viewportWidths: finding.viewportWidths,
      presentIn: "target",
    });
  }
  for (const [key, finding] of baseFindings) {
    if (targetFindings.has(key)) continue;
    findingDivergences.push({
      id: finding.id,
      rule: finding.rule,
      selector: finding.element.selector,
      condition: finding.condition,
      severity: finding.severity,
      viewportWidths: finding.viewportWidths,
      presentIn: "baseline",
    });
  }

  // Findings that only exist in the target engine are the ones that matter,
  // so they sort first within the same severity.
  findingDivergences.sort((a, b) => {
    const sev = (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0);
    if (sev !== 0) return sev;
    return a.presentIn === b.presentIn ? 0 : a.presentIn === "target" ? -1 : 1;
  });

  const sharedFindings = Array.from(baseFindings.keys()).filter((k) => targetFindings.has(k)).length;

  return {
    url: baseline.url,
    baseline: {
      engine: baselineEngine,
      sessionId: baseline.sessionId,
      durationMs: baseline.durationMs,
      findings: baseline.findings.length,
    },
    target: {
      engine: targetEngine,
      sessionId: target.sessionId,
      durationMs: target.durationMs,
      findings: target.findings.length,
    },
    summary: {
      elementsCompared,
      roots,
      propagated,
      shifted,
      missing,
      byClass,
      hidden,
      findingsOnlyInBaseline: Array.from(baseFindings.keys()).filter((k) => !targetFindings.has(k)).length,
      findingsOnlyInTarget: Array.from(targetFindings.keys()).filter((k) => !baseFindings.has(k)).length,
      sharedFindings,
      thresholdPx: threshold,
      truncated,
    },
    layoutDivergences: kept,
    findingDivergences: findingDivergences.slice(0, 60),
    signals: { baseline: baseline.signals, target: target.signals },
    note:
      `"root" = size or line-count changed with no changed descendant: the likely cause. ` +
      `"propagated" = a descendant changed too, so this may be a consequence. ` +
      `"shifted" = position only; mostly the vertical cascade of an earlier size change (${shifted} elements, 8 shown). ` +
      `"missing" = the element exists in one engine only. ` +
      `Findings with presentIn="target" exist only in ${targetEngine} — those are the engine-specific bugs. ` +
      (includeNoise
        ? `Noise classes were included on request (${hidden["native-control"]} native-control, ${hidden["font-metric"]} font-metric).`
        : `Hidden by default as non-actionable: ${hidden["native-control"]} native-control (UA stylesheet) and ` +
          `${hidden["font-metric"]} font-metric (monospace). Pass includeNoise:true to see them.`),
  };
}
