import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import type { Page } from "playwright-core";
import type { AuditResult, Config, Finding, Signal, Viewport } from "./types.js";
import { openPage } from "./driver/session.js";
import { stabilize, waitQuiet } from "./driver/determinism.js";
import { buildViewports, discoverBreakpoints } from "./discovery/breakpoints.js";
import { collectInPage, type CollectorOptions } from "./probes/inpage.js";
import { drainRuntimeSignals, installRuntimeObservers } from "./probes/runtime.js";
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

const RULES_ALL = [
  "text-same-as-background",
  "low-contrast",
  "invisible-text",
  "zero-size-with-content",
  "overflow-clipped",
  "overlap-static-siblings",
  "interactive-occluded",
  "element-offscreen",
  "document-horizontal-overflow",
  "text-truncated",
  "tiny-hit-target",
  "visually-hidden-pattern",
];

export interface AuditOptions {
  url: string;
  rules?: string[] | null;
  viewports?: "auto" | Viewport[];
  maxFindings?: number;
  mode?: "fast" | "deep";
}

interface CollectContext {
  consoleErrors: string[];
  pageErrors: string[];
}

async function collectViewport(
  page: Page,
  viewport: Viewport,
  passes: number,
  options: CollectorOptions,
  determinism: "strict" | "best-effort",
  reload: () => Promise<void>,
): Promise<{ entries: RawEntry[]; scanned: number }> {
  const entries: RawEntry[] = [];
  let scanned = 0;

  for (let pass = 1; pass <= passes; pass++) {
    if (pass > 1) await reload();

    await page
      .setViewportSize({ width: viewport.width, height: viewport.height })
      .catch(() => {});

    await stabilize(page, determinism);

    const result = await page.evaluate(collectInPage, options);
    scanned = Math.max(scanned, result.meta.elementsScanned);
    for (const raw of result.findings) {
      entries.push({ raw, viewport: { width: viewport.width, height: viewport.height, label: viewport.label }, pass });
    }
  }

  return { entries, scanned };
}

export async function runAudit(cfg: Config, options: AuditOptions): Promise<AuditResult> {
  const started = Date.now();
  const mode = options.mode ?? cfg.mode;
  const passes = mode === "fast" ? 1 : Math.max(1, cfg.passes);
  const includeInfo = mode === "deep";
  const url = resolveUrl(options.url, cfg.baseUrl);

  const bootstrapViewport: Viewport = { width: 1440, height: 900, dpr: 1, label: "bootstrap" };
  const opened = await openPage(cfg, bootstrapViewport);
  const page = opened.page;

  const ctx: CollectContext = { consoleErrors: [], pageErrors: [] };
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text().replace(/\s+/g, " ").slice(0, 300);
      if (!ctx.consoleErrors.includes(text) && ctx.consoleErrors.length < 20) ctx.consoleErrors.push(text);
    }
  });
  page.on("pageerror", (err) => {
    const text = String(err.message || err).replace(/\s+/g, " ").slice(0, 300);
    if (!ctx.pageErrors.includes(text) && ctx.pageErrors.length < 20) ctx.pageErrors.push(text);
  });

  await page.addInitScript(installRuntimeObservers);
  if (cfg.determinism === "strict") {
    await page.emulateMedia({ reducedMotion: "reduce" }).catch(() => {});
  }

  const reload = async (): Promise<void> => {
    await page.goto(url, { waitUntil: "load", timeout: cfg.timeoutMs }).catch((err) => {
      throw new Error(`Navigation to ${url} failed: ${(err as Error).message.split("\n")[0]}`);
    });
    await waitQuiet(page, cfg.timeoutMs);
  };

  await reload();

  // Breakpoints are static (they come from stylesheets), so one discovery at
  // a neutral viewport is enough.
  const breakpoints = await discoverBreakpoints(page);
  const maxViewports = mode === "fast" ? Math.min(cfg.maxViewports, 6) : cfg.maxViewports;
  const viewports =
    options.viewports && options.viewports !== "auto"
      ? options.viewports
      : buildViewports(breakpoints.derived.length ? breakpoints.derived : [375, 768, 1024, 1440], maxViewports);

  const collectorOptions: CollectorOptions = {
    maxElements: 4000,
    includeInfo,
    rules: options.rules && options.rules.length ? options.rules : null,
  };

  let entries: RawEntry[] = [];
  let elementsScanned = 0;
  for (const viewport of viewports) {
    const batch = await collectViewport(page, viewport, passes, collectorOptions, cfg.determinism, reload);
    entries = entries.concat(batch.entries);
    elementsScanned = Math.max(elementsScanned, batch.scanned);
  }

  // Drain runtime signals before leaving the page.
  const runtime = await page.evaluate(drainRuntimeSignals).catch(() => ({ shifts: [], flashes: [] }));
  const signals: Signal[] = [];

  for (const msg of ctx.consoleErrors) signals.push({ kind: "console-error", message: msg });
  for (const msg of ctx.pageErrors) signals.push({ kind: "page-error", message: msg });
  for (const shift of runtime.shifts) {
    if (shift.value < 0.005) continue;
    signals.push({
      kind: "layout-shift",
      message: `Layout shift ${shift.value.toFixed(4)} involving ${shift.sources
        .map((s) => s.selector)
        .filter(Boolean)
        .slice(0, 3)
        .join(", ") || "unknown elements"}`,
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

  await opened.close();

  const sidecar = loadSidecar(cfg.suppress.sidecar);
  const { findings, stats, suppressedIds } = triage(entries, {
    passes,
    maxFindings: options.maxFindings ?? cfg.budget.maxFindings,
    sidecar: sidecar.entries,
  });

  // Cache is what makes suppression drift visible later.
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

  const result: AuditResult = {
    sessionId: "s_" + randomBytes(6).toString("hex"),
    url,
    mode,
    determinism: cfg.determinism,
    browser: { kind: opened.browserKind, channel: opened.channel },
    viewports,
    breakpoints: { widths: breakpoints.derived, source: breakpoints.source },
    passes,
    durationMs: Date.now() - started,
    findings,
    stats,
    signals,
  };

  (result as AuditResult & { elementsScanned: number }).elementsScanned = elementsScanned;
  return result;
}

export function rulesCatalog(): string[] {
  return RULES_ALL.slice();
}

export function projectFinding(result: AuditResult, id: string): Finding | undefined {
  return result.findings.find((f) => f.id === id);
}
