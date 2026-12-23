import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import type { Page } from "playwright-core";
import type { AuditResult, ConditionId, Config, EngineId, LayoutFrame, Signal, Viewport } from "./types.js";
import { openPage, type OpenedPage } from "./driver/session.js";
import { stabilize, waitQuiet } from "./driver/determinism.js";
import { canRenderFrames, PageFrozenError, withDeadline } from "./driver/watchdog.js";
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

  const entries: RawEntry[] = [];
  const layout: LayoutFrame[] = [];
  let elementsScanned = 0;
  let pageInfo = { textLength: 0, stylesheets: 0 };
  let frozen = false;
  let frozenNote = "";

  try {
    await reload();
  } catch (err) {
    // A page that freezes during navigation (e.g. busy loop on load) surfaces as
    // a navigation timeout. Report it as a frozen tab instead of hanging/throwing.
    if (!page.isClosed()) {
      const alive = await canRenderFrames(page, 1500).catch(() => false);
      if (!alive) {
        frozen = true;
        frozenNote = `The page froze during navigation/load: ${(err as Error).message.split("\n")[0]}`;
      } else {
        throw err;
      }
    } else {
      throw err;
    }
  }

  if (!frozen) {
    const alive = await canRenderFrames(page, 2000);
    if (!alive) {
      frozen = true;
      frozenNote =
        `The page did not render any frames after load (main thread frozen or starved for >2s). ` +
        `The audit was stopped before evaluation to avoid hanging. This often means an infinite ` +
        `render/update loop or synchronous busy work in a component/effect.`;
    }
  }

  // Explicit viewports skip discovery entirely: no CDP call, no work on
  // engines that do not have CDP, and no chance of a different matrix.
  const explicitViewports = options.viewports && options.viewports !== "auto" ? options.viewports : null;
  let breakpoints: { derived: number[]; source: "css" | "fallback" | "explicit" } = {
    derived: [],
    source: "explicit",
  };
  if (!frozen) {
    if (explicitViewports) {
      breakpoints = { derived: explicitViewports.map((v) => v.width), source: "explicit" };
    } else {
      try {
        breakpoints = await withDeadline(
          discoverBreakpoints(page),
          Math.min(cfg.timeoutMs, 8000),
          "discoverBreakpoints",
        );
      } catch (err) {
        if (err instanceof PageFrozenError) {
          frozen = true;
          frozenNote = err.message + " (page froze during breakpoint discovery)";
        } else {
          // Fall back like before: discovery failure should not kill the audit.
          breakpoints = { derived: [], source: "fallback" };
        }
      }
    }
  }
  const maxViewports = mode === "fast" ? Math.min(cfg.maxViewports, 6) : cfg.maxViewports;
  const viewports =
    explicitViewports ??
    buildViewports(breakpoints.derived.length ? breakpoints.derived : [375, 768, 1024, 1440], maxViewports);

  audit: for (const condition of conditions) {
    if (frozen) break;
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
          // A page that spins the main thread forever will never reject a
          // Playwright evaluate() — the MCP tool would hang until killed.
          // Probe from the Node side: if no frames render, bail out cleanly.
          const alive = await canRenderFrames(page, 2000);
          if (!alive) {
            frozen = true;
            frozenNote =
              `The page did not render any frames after load (main thread frozen or starved for >2s). ` +
              `The audit was stopped before evaluation to avoid hanging. This often means an infinite ` +
              `render/update loop or synchronous busy work in a component/effect.`;
            break audit;
          }
          await applyCondition(page, condition);
        }

        await page.setViewportSize({ width: viewport.width, height: viewport.height }).catch(() => {});
        try {
          await withDeadline(stabilize(page, cfg.determinism), Math.min(cfg.timeoutMs, 8000), "stabilize");
        } catch (err) {
          if (err instanceof PageFrozenError) {
            frozen = true;
            frozenNote = err.message + " (page froze during stabilization)";
            break audit;
          }
          // best-effort: non-freeze stabilize failures are ignored like before
        }
        if (options.transform) {
          try {
            await withDeadline(options.transform(page), cfg.timeoutMs, "transform");
          } catch (err) {
            if (err instanceof PageFrozenError) {
              frozen = true;
              frozenNote = err.message + " (page froze during transform)";
              break audit;
            }
            throw err;
          }
        }

        let result: Awaited<ReturnType<typeof collectInPage>>;
        try {
          result = await withDeadline(
            page.evaluate(collectInPage, collectorOptions),
            cfg.timeoutMs,
            "collectInPage",
          );
        } catch (err) {
          if (err instanceof PageFrozenError) {
            frozen = true;
            frozenNote =
              err.message +
              `. The page stopped responding during measurement — likely a render/update loop that saturated the main thread.`;
            break audit;
          }
          throw err;
        }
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

  const runtime = await (async () => {
    if (frozen)
      return { shifts: [], flashes: [], saturation: null, reactCommits: null, domMutations: null } as Awaited<
        ReturnType<typeof drainRuntimeSignals>
      >;
    try {
      return await withDeadline(page.evaluate(drainRuntimeSignals), Math.min(cfg.timeoutMs, 5000), "drainRuntimeSignals");
    } catch {
      return { shifts: [], flashes: [], saturation: null, reactCommits: null, domMutations: null } as Awaited<
        ReturnType<typeof drainRuntimeSignals>
      >;
    }
  })();
  const signals: Signal[] = [];

  for (const msg of consoleErrors) signals.push({ kind: "console-error", message: msg });
  for (const msg of pageErrors) signals.push({ kind: "page-error", message: msg });
  if (frozen) {
    signals.push({
      kind: "tab-frozen",
      message: frozenNote || "The page main thread froze during audit.",
    });
  }
  if (runtime.saturation) {
    const { busyMs, wallMs, maxFrameGapMs } = runtime.saturation;
    const ratio = wallMs > 0 ? busyMs / wallMs : 0;
    if (wallMs >= 500 && (ratio >= 0.8 || maxFrameGapMs >= 1000)) {
      signals.push({
        kind: "main-thread-saturated",
        message:
          `Main thread was busy ~${Math.round(ratio * 100)}% of a ${Math.round(wallMs)}ms window ` +
          `(max frame gap ${maxFrameGapMs}ms). The page may be stuck in a render/update loop or heavy synchronous work.`,
        value: Math.round(ratio * 100),
      });
    }
  }
  if (runtime.reactCommits) {
    const { commits, windowMs, roots } = runtime.reactCommits;
    const perSec = windowMs > 0 ? (commits / windowMs) * 1000 : commits;
    if (commits >= 20 && perSec >= 20) {
      signals.push({
        kind: "render-storm",
        message:
          `React committed ~${perSec.toFixed(1)} times/sec over ${windowMs}ms (${commits} commits, ${roots} root(s)). ` +
          `This often indicates a state update loop (e.g. setState in render/effect). ` +
          `Confirm: is this an intentional animation, or an unintended re-render loop?`,
        value: Math.round(perSec * 10) / 10,
      });
    }
  }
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
  if (!rendered && !frozen) {
    signals.push({
      kind: "page-not-rendered",
      message:
        `The page rendered almost nothing (${elementsScanned} elements, ${pageInfo.textLength} chars of visible ` +
        `text, ${pageInfo.stylesheets} stylesheet(s)). This usually means a missing stylesheet, an auth redirect, ` +
        `a broken story, or a component that threw during render. An empty findings list here does NOT mean the ` +
        `UI is clean — check the URL and the console before concluding anything.`,
    });
  }

  if (!options.keepOpen) {
    if (frozen) {
      // A frozen page can make context.close() hang; bound it so the tool returns.
      await Promise.race([opened.close(), new Promise<void>((resolve) => setTimeout(resolve, 4000))]);
    } else {
      await opened.close();
    }
  } else if (frozen) {
    // A frozen page is not reusable for live re-audit; close it best-effort.
    await Promise.race([opened.close(), new Promise<void>((resolve) => setTimeout(resolve, 4000))]);
  }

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
