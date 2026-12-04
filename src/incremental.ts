import { randomBytes } from "node:crypto";
import type { Page } from "playwright-core";
import type { AuditResult, Config, EngineId, Finding, Signal } from "./types.js";
import { openPage, type OpenedPage } from "./driver/session.js";
import { stabilize } from "./driver/determinism.js";
import { collectInPage, type CollectorOptions, type CollectorOutput } from "./probes/inpage.js";
import { drainDirty } from "./probes/runtime.js";
import { loadSidecar } from "./suppress.js";
import { triage, type RawEntry } from "./triage.js";

/**
 * Incremental re-audit.
 *
 * After an HMR update the page is already in the new state; reloading it would
 * throw away the React state and rescan everything. This runs the collector
 * against only the CSS subtrees that changed, on the page that is already
 * open, and diffs the result against the baseline session.
 */
export interface ReauditOptions {
  /** CSS selectors of the changed subtrees. */
  scopes: string[];
  /** Page kept open by visual_audit keepOpen:true. */
  live?: OpenedPage | null;
  mode?: "fast" | "deep";
  rules?: string[] | null;
  maxFindings?: number;
}

export interface ReauditDeltaItem {
  id: string;
  rule: string;
  severity: string;
  selector: string;
  question: string;
  previousSeverity?: string;
  bboxDelta?: { dx: number; dy: number; dw: number; dh: number };
  note?: string;
}

export interface ReauditDelta {
  new: ReauditDeltaItem[];
  persisting: ReauditDeltaItem[];
  changed: ReauditDeltaItem[];
  resolved: ReauditDeltaItem[];
}

export interface ReauditReport {
  sessionId: string;
  baselineSessionId: string;
  url: string;
  engine: EngineId;
  live: boolean;
  durationMs: number;
  scopes: Array<{ selector: string; matched: number }>;
  findings: ReauditDeltaItem[];
  delta: ReauditDelta;
  note: string;
}

function toItem(f: Finding): ReauditDeltaItem {
  return {
    id: f.id,
    rule: f.rule,
    severity: f.severity,
    selector: f.element.selector,
    question: f.question,
  };
}

export async function reauditScopes(
  cfg: Config,
  baseline: AuditResult,
  options: ReauditOptions,
): Promise<{ audit: AuditResult; report: ReauditReport }> {
  const started = Date.now();
  const scopes = Array.from(new Set(options.scopes.map((scope) => scope.trim()).filter(Boolean))).slice(0, 50);
  if (scopes.length === 0) throw new Error("reauditScopes needs at least one CSS scope.");

  const mode = options.mode ?? baseline.mode;
  const includeInfo = mode === "deep";
  const viewports = baseline.viewports.slice();
  if (viewports.length === 0) throw new Error("The baseline session has no viewports to re-audit.");
  const rules = options.rules && options.rules.length ? options.rules : null;
  const collectorOptions: CollectorOptions = {
    maxElements: 4000,
    includeInfo,
    rules,
    condition: "default",
    scopes,
  };

  let opened: OpenedPage | null = null;
  let page: Page;
  let live = false;

  try {
    if (options.live && !options.live.page.isClosed()) {
      page = options.live.page;
      live = true;
    } else {
      opened = await openPage(
        cfg,
        { width: viewports[0].width, height: viewports[0].height, dpr: viewports[0].dpr, label: "reaudit" },
        baseline.engine,
      );
      page = opened.page;
      await page.goto(baseline.url, { waitUntil: "load", timeout: cfg.timeoutMs }).catch((err) => {
        throw new Error(`Navigation to ${baseline.url} failed: ${(err as Error).message.split("\n")[0]}`);
      });
    }

    const entries: RawEntry[] = [];
    let meta: CollectorOutput["meta"] | null = null;
    const scopeMatches = new Map<string, number>();

    for (const viewport of viewports) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height }).catch(() => {});
      await stabilize(page, cfg.determinism);
      const out = await page.evaluate(collectInPage, collectorOptions);
      if (!meta) meta = out.meta;
      for (const scope of out.meta.scopes) {
        scopeMatches.set(scope.selector, Math.max(scopeMatches.get(scope.selector) ?? 0, scope.matched));
      }
      for (const raw of out.findings) {
        entries.push({
          raw,
          viewport: { width: viewport.width, height: viewport.height, label: viewport.label },
          condition: "default",
          pass: 1,
        });
      }
    }

    const sidecar = loadSidecar(cfg.suppress.sidecar);
    const { findings, stats } = triage(entries, {
      passes: 1,
      maxFindings: options.maxFindings ?? cfg.budget.maxFindings,
      sidecar: sidecar.entries,
    });

    // The live re-audit runs only the default condition (pseudo-i18n and
    // text-zoom mutate the document and need a reload). Compare only against
    // baseline findings from the same condition.
    const comparable = baseline.findings.filter((finding) => finding.condition === "default");

    // Which baseline findings live inside the requested scopes? Resolve it on
    // the live DOM; for an element that disappeared, fall back to selector
    // prefix matching so a removed finding still shows up as resolved.
    const scopeIds = new Set<string>();
    try {
      const ids = await page.evaluate((payload) => {
        const roots: Element[] = [];
        for (const selector of payload.scopes) {
          try {
            for (const el of Array.from(document.querySelectorAll(selector))) roots.push(el);
          } catch {
            /* invalid selector: no roots */
          }
        }
        const inScope = (el: Element | null): boolean => {
          if (!el) return false;
          for (const root of roots) if (root === el || root.contains(el)) return true;
          return false;
        };
        const out: string[] = [];
        for (const finding of payload.findings) {
          let el: Element | null = null;
          try {
            el = document.querySelector(finding.selector);
          } catch {
            el = null;
          }
          const prefix = payload.scopes.some(
            (scope) =>
              finding.selector === scope ||
              finding.selector.startsWith(scope + " > ") ||
              finding.selector.startsWith(scope + " "),
          );
          if (el ? inScope(el) : prefix) out.push(finding.id);
        }
        return out;
      }, { scopes, findings: comparable.map((f) => ({ id: f.id, selector: f.element.selector })) });
      for (const id of ids) scopeIds.add(id);
    } catch {
      /* best-effort: without it, resolved is empty */
    }

    // Discard tool-induced mutations (style injection, the occlusion scroll
    // test) so the next auto re-audit only sees real HMR changes.
    await page.evaluate(drainDirty, true).catch(() => {});

    const rendered =
      (meta?.totalElements ?? 0) >= 5 && (meta?.stylesheets ?? 0) > 0 && (meta?.textLength ?? 0) >= 10;
    const signals: Signal[] = [];
    if (!rendered) {
      signals.push({
        kind: "page-not-rendered",
        message:
          `The scoped re-audit saw almost nothing (${meta?.totalElements ?? 0} elements, ` +
          `${meta?.textLength ?? 0} chars). An empty diff here does NOT mean the UI is clean.`,
      });
    }

    const audit: AuditResult = {
      sessionId: "s_" + randomBytes(6).toString("hex"),
      url: live ? page.url() : baseline.url,
      mode,
      determinism: cfg.determinism,
      engine: opened?.engine ?? options.live?.engine ?? baseline.engine,
      browser: opened
        ? { kind: opened.browserKind, channel: opened.channel, engine: opened.engine }
        : options.live
          ? { kind: options.live.browserKind, channel: options.live.channel, engine: options.live.engine }
          : baseline.browser,
      viewports,
      conditions: ["default"],
      rules: options.rules ?? null,
      breakpoints: { widths: viewports.map((v) => v.width), source: "explicit" },
      passes: 1,
      durationMs: Date.now() - started,
      findings,
      stats,
      signals,
      page: {
        elements: meta?.totalElements ?? 0,
        textLength: meta?.textLength ?? 0,
        stylesheets: meta?.stylesheets ?? 0,
        rendered,
      },
    };

    const baselineById = new Map(comparable.map((f) => [f.id, f]));
    const scopedIds = new Set(findings.map((f) => f.id));
    const delta: ReauditDelta = { new: [], persisting: [], changed: [], resolved: [] };

    for (const finding of findings) {
      const before = baselineById.get(finding.id);
      if (!before) {
        delta.new.push(toItem(finding));
        continue;
      }
      const dx = Math.round(finding.bbox.x - before.bbox.x);
      const dy = Math.round(finding.bbox.y - before.bbox.y);
      const dw = Math.round(finding.bbox.width - before.bbox.width);
      const dh = Math.round(finding.bbox.height - before.bbox.height);
      const moved = Math.abs(dx) > 2 || Math.abs(dy) > 2 || Math.abs(dw) > 2 || Math.abs(dh) > 2;
      if (finding.severity !== before.severity || moved) {
        delta.changed.push({ ...toItem(finding), previousSeverity: before.severity, bboxDelta: { dx, dy, dw, dh } });
      } else {
        delta.persisting.push(toItem(finding));
      }
    }

    for (const finding of comparable) {
      if (!scopedIds.has(finding.id) && scopeIds.has(finding.id)) delta.resolved.push(toItem(finding));
    }

    const matched = Array.from(scopeMatches.entries()).map(([selector, count]) => ({ selector, matched: count }));
    const unmatched = matched.filter((scope) => scope.matched === 0).map((scope) => scope.selector);
    const note = [
      `Reaudited ${scopes.length} scope(s) at ${viewports.length} viewport(s) on ${audit.engine}` +
        `${live ? " on the live page" : " after reload"}.`,
      `${delta.new.length} new, ${delta.changed.length} changed, ${delta.resolved.length} resolved, ` +
        `${delta.persisting.length} persisting.`,
      "Only the default condition is re-audited and compared; pseudo-i18n/text-zoom need a reload.",
      unmatched.length > 0 ? `Scopes matched no elements: ${unmatched.slice(0, 3).join(", ")}.` : "",
      live && audit.url !== baseline.url ? `The live page is at ${audit.url}, not the baseline URL.` : "",
      live ? "" : "No live page: the page was reloaded before the scan.",
    ]
      .filter(Boolean)
      .join(" ");

    const report: ReauditReport = {
      sessionId: audit.sessionId,
      baselineSessionId: baseline.sessionId,
      url: audit.url,
      engine: audit.engine,
      live,
      durationMs: audit.durationMs,
      scopes: matched,
      findings: findings.map(toItem),
      delta,
      note,
    };

    return { audit, report };
  } finally {
    if (opened) await opened.close().catch(() => {});
  }
}
