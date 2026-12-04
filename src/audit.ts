import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import type { Page } from "playwright-core";
import type { AuditResult, ConditionId, Config, EngineId, LayoutFrame, Signal, Viewport } from "./types.js";
import { openPage, type OpenedPage } from "./driver/session.js";
import { stabilize, waitQuiet } from "./driver/determinism.js";
import { buildViewports, discoverBreakpoints } from "./discovery/breakpoints.js";
import { collectInPage, type CollectorOptions } from "./probes/inpage.js";
import { drainRuntimeSignals, installRuntimeObservers } from "./probes/runtime.js";
import { applyPseudoLocale } from "./probes/conditions.js";
import { triage, type RawEntry } from "./triage.js";
import { loadCache, loadSidecar, saveCache, updateCache } from "./suppress.js";

export function resolveUrl(input: string, baseUrl: string | null): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input) || input.startsWith("file:")) return input;
  if (baseUrl) return new URL(input, baseUrl).toString();
  const abs = path.resolve(input);
  if (fs.existsSync(abs)) return pathToFileURL(abs).toString();
  throw new Error(
    `Cannot resolve "${input}". Pass an absolute URL, or set baseUrl in visual-audit.config.json, or point at an existing file.`,
  );
}

/** Rules that only make sense on a normally-coloured page. */
const RULES_COLOR = ["text-same-as-background", "low-contrast", "invisible-text"];

/** Rules that measure geometry and stay meaningful in any condition. */
const RULES_GEOMETRY = [
  "zero-size-with-content",
  "overflow-clipped",
  "overlap-static-siblings",
  "interactive-occluded",
  "element-offscreen",
  "document-horizontal-overflow",
  "text-truncated",
  "text-spills-outside-box",
  "fill-available-indefinite-height",
  "tiny-hit-target",
  "visually-hidden-pattern",
];

/**
 * High-contrast deductions.
 *
 * These cannot be detected by emulating `forced-colors: active`, because the UA
 * sets `box-shadow: none` in the computed style itself — the evidence is gone
 * by the time you look. So they are evaluated under normal rendering and
 * describe what WILL happen: an affordance carried only by a shadow, or an icon
 * that only exists as a background image.
 */
const RULES_HIGH_CONTRAST = ["forced-colors-shadow-only", "forced-colors-background-image"];

export const RULES_ALL = Array.from(new Set([...RULES_GEOMETRY, ...RULES_COLOR, ...RULES_HIGH_CONTRAST]));

/**
 * Which rules are meaningful inside a condition.
 *
 * Running contrast rules under forced colors is meaningless: the UA replaces
 * the author's colours, so every result is a false positive. A condition that
 * does not declare its rules becomes noise, and noise is how a tool gets
 * ignored.
 */
const CONDITION_RULES: Record<ConditionId, string[]> = {
  default: RULES_ALL,
  "pseudo-i18n": RULES_GEOMETRY,
  "text-zoom": RULES_GEOMETRY,
};

function resolveRules(condition: ConditionId, requested: string[] | null | undefined): string[] {
  const allowed = CONDITION_RULES[condition] ?? RULES_ALL;
  if (!requested || requested.length === 0) return allowed;
  return requested.filter((r) => allowed.includes(r));
}

async function applyCondition(page: Page, condition: ConditionId): Promise<void> {
  switch (condition) {
    case "pseudo-i18n": {
      const replaced = await page.evaluate(applyPseudoLocale, 0.4).catch(() => 0);
      if (replaced === 0) return;
      // Text is now different; layout must settle before measuring.
      await page
        .evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
        .catch(() => {});
      return;
    }
    case "text-zoom":
      await page.addStyleTag({ content: "html { font-size: 200% !important; }" }).catch(() => {});
      return;
    default:
      // Reset any emulation leaked from a previous condition.
      await page.emulateMedia({ forcedColors: "none", reducedMotion: "reduce" }).catch(() => {});
  }
}

export interface AuditOptions {
  url: string;
  rules?: string[] | null;
  viewports?: "auto" | Viewport[];
  conditions?: ConditionId[];
  maxFindings?: number;
  mode?: "fast" | "deep";
  engine?: EngineId;
  /** Capture per-element layout so two engines can be compared. */
  captureLayout?: boolean;
  /**
   * Runs after the page is settled and before measuring. Used by visual_apply
   * to patch styles and see what happens; runs again on every pass, because
   * each pass reloads the document.
   */
  transform?: (page: Page) => Promise<void>;
  /**
   * Keep the browser context alive after the audit so a live re-audit can
   * reuse the page across HMR updates. Only meaningful with the default
   * condition; the caller owns closing it.
   */
  keepOpen?: boolean;
  /** Called once the page is open, before navigation. */
  onOpened?: (opened: OpenedPage) => void;
}

export async function runAudit(cfg: Config, options: AuditOptions): Promise<AuditResult> {
  const started = Date.now();
  const mode = options.mode ?? cfg.mode;
  const passes = mode === "fast" ? 1 : Math.max(1, cfg.passes);
  const includeInfo = mode === "deep";
  const url = resolveUrl(options.url, cfg.baseUrl);
  const conditions: ConditionId[] =
    options.conditions && options.conditions.length ? options.conditions : cfg.conditions;

  const bootstrapViewport: Viewport = { width: 1440, height: 900, dpr: 1, label: "bootstrap" };
  const engine: EngineId = options.engine ?? cfg.browser.engine;
  const opened = await openPage(cfg, bootstrapViewport, engine);
  options.onOpened?.(opened);
  const page = opened.page;

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text().replace(/\s+/g, " ").slice(0, 300);
      if (!consoleErrors.includes(text) && consoleErrors.length < 20) consoleErrors.push(text);
    }
  });
  page.on("pageerror", (err) => {
    const text = String(err.message || err).replace(/\s+/g, " ").slice(0, 300);
    if (!pageErrors.includes(text) && pageErrors.length < 20) pageErrors.push(text);
  });

  await page.addInitScript(installRuntimeObservers);

  const reload = async (): Promise<void> => {
    await page.goto(url, { waitUntil: "load", timeout: cfg.timeoutMs }).catch((err) => {
      throw new Error(`Navigation to ${url} failed: ${(err as Error).message.split("\n")[0]}`);
    });
    await waitQuiet(page, cfg.timeoutMs);
  };

  await reload();

  // Explicit viewports skip discovery entirely: no CDP call, no work on
  // engines that do not have CDP, and no chance of a different matrix.
  const explicitViewports = options.viewports && options.viewports !== "auto" ? options.viewports : null;
  const breakpoints = explicitViewports
    ? { derived: explicitViewports.map((v) => v.width), source: "explicit" as const }
    : await discoverBreakpoints(page);
  const maxViewports = mode === "fast" ? Math.min(cfg.maxViewports, 6) : cfg.maxViewports;
  const viewports =
    explicitViewports ??
    buildViewports(breakpoints.derived.length ? breakpoints.derived : [375, 768, 1024, 1440], maxViewports);

  const entries: RawEntry[] = [];
  const layout: LayoutFrame[] = [];
  let elementsScanned = 0;
  let pageInfo = { textLength: 0, stylesheets: 0 };

  for (const condition of conditions) {
    const rules = resolveRules(condition, options.rules);
    if (rules.length === 0) continue;

    const collectorOptions: CollectorOptions = {
      maxElements: 4000,
      includeInfo,
      rules,
      condition,
      captureLayout: Boolean(options.captureLayout),
    };

    for (let pass = 1; pass <= passes; pass++) {
      for (let index = 0; index < viewports.length; index++) {
        const viewport = viewports[index];

        // One navigation per pass, not one per viewport. Reloading for every
        // width is what made a single story take a minute: the app never goes
        // network-idle, so each reload burned the full quiet budget. Resizing
        // the same document is also closer to what a user does.
        const freshDocument = index === 0;
        if (freshDocument) {
          await reload();
          await applyCondition(page, condition);
        }

        await page.setViewportSize({ width: viewport.width, height: viewport.height }).catch(() => {});
        await stabilize(page, cfg.determinism);
        if (options.transform) await options.transform(page);

        const result = await page.evaluate(collectInPage, collectorOptions);
        elementsScanned = Math.max(elementsScanned, result.meta.elementsScanned);
        pageInfo = { textLength: result.meta.textLength, stylesheets: result.meta.stylesheets };
        if (pass === 1 && result.layout) {
          layout.push({ viewport: viewport.label, condition, items: result.layout });
        }
        for (const raw of result.findings) {
          entries.push({
            raw,
            viewport: { width: viewport.width, height: viewport.height, label: viewport.label },
            condition,
            pass,
          });
        }
      }
    }
  }

  const runtime = await page.evaluate(drainRuntimeSignals).catch(() => ({ shifts: [], flashes: [] }));
  const signals: Signal[] = [];

  for (const msg of consoleErrors) signals.push({ kind: "console-error", message: msg });
  for (const msg of pageErrors) signals.push({ kind: "page-error", message: msg });
  for (const shift of runtime.shifts) {
    if (shift.value < 0.005) continue;
    signals.push({
      kind: "layout-shift",
      message: `Layout shift ${shift.value.toFixed(4)} involving ${
        shift.sources
          .map((s) => s.selector)
          .filter(Boolean)
          .slice(0, 3)
          .join(", ") || "unknown elements"
      }`,
      value: shift.value,
      atMs: shift.at,
    });
  }
  for (const flash of runtime.flashes) {
    signals.push({
      kind: "flash",
      message: `Element <${flash.tag}> appeared and was removed within 500ms: "${flash.text}"`,
      atMs: flash.at,
    });
  }

  // A page that rendered nothing produces zero findings, which reads exactly
  // like a clean page. That is the most dangerous output this server can give,
  // so it is called out explicitly.
  // A thrown error plus almost no text means the component died during render.
  // A thrown error WITH content means something else failed (analytics, a
  // secondary fetch) and the UI is still there — that must not be flagged.
  const threw = pageErrors.length > 0;
  const rendered =
    elementsScanned >= 5 &&
    pageInfo.stylesheets > 0 &&
    pageInfo.textLength >= 10 &&
    !(threw && pageInfo.textLength < 200);
  if (!rendered) {
    signals.push({
      kind: "page-not-rendered",
      message:
        `The page rendered almost nothing (${elementsScanned} elements, ${pageInfo.textLength} chars of visible ` +
        `text, ${pageInfo.stylesheets} stylesheet(s)). This usually means a missing stylesheet, an auth redirect, ` +
        `a broken story, or a component that threw during render. An empty findings list here does NOT mean the ` +
        `UI is clean — check the URL and the console before concluding anything.`,
    });
  }

  if (!options.keepOpen) await opened.close();

  const sidecar = loadSidecar(cfg.suppress.sidecar);
  const { findings, stats, suppressedIds } = triage(entries, {
    passes,
    maxFindings: options.maxFindings ?? cfg.budget.maxFindings,
    sidecar: sidecar.entries,
  });

  try {
    const cache = loadCache(cfg.suppress.cache);
    updateCache(cache, findings, suppressedIds);
    const iso = new Date().toISOString();
    for (const id of suppressedIds) {
      const entry = cache.entries[id];
      if (entry) {
        entry.runs += 1;
        entry.hits += 1;
        entry.lastSeen = iso;
      }
    }
    saveCache(cfg.suppress.cache, cache);
  } catch {
    /* best-effort */
  }

  const result: AuditResult & { elementsScanned: number } = {
    sessionId: "s_" + randomBytes(6).toString("hex"),
    url,
    mode,
    determinism: cfg.determinism,
    engine,
    browser: { kind: opened.browserKind, channel: opened.channel, engine },
    viewports,
    conditions,
    rules: options.rules ?? null,
    breakpoints: { widths: breakpoints.derived, source: breakpoints.source },
    passes,
    durationMs: Date.now() - started,
    findings,
    stats,
    signals,
    elementsScanned,
    page: { elements: elementsScanned, textLength: pageInfo.textLength, stylesheets: pageInfo.stylesheets, rendered },
    layout: options.captureLayout ? layout : undefined,
  };

  return result;
}

export function rulesCatalog(): string[] {
  return RULES_ALL.slice();
}

export function rulesForCondition(condition: ConditionId): string[] {
  return (CONDITION_RULES[condition] ?? RULES_ALL).slice();
}
