import type { AuditResult, Config, EngineId, Mode, Viewport } from "./types.js";
import { openPage } from "./driver/session.js";
import { waitQuiet } from "./driver/determinism.js";
import { runAudit, resolveUrl } from "./audit.js";

/**
 * Internal crawl.
 *
 * One URL per call means a 20-route app needs 20 calls, and the model will
 * forget half of them. So the server discovers the app's own routes and sweeps
 * them, aggregating defects across pages: one root cause, many routes.
 *
 * It is deliberately a *same-site* crawl: links only, same directory/origin,
 * bounded depth and count. A general crawler is a different product.
 */

export interface CrawlOptions {
  url: string;
  /** Explicit routes. Skips discovery entirely. */
  routes?: string[];
  maxRoutes?: number;
  maxDepth?: number;
  /** Only follow links whose URL contains one of these. */
  include?: string[];
  /** Never follow links whose URL contains one of these. */
  exclude?: string[];
  /** Discover and list routes without auditing them. Cheap first step. */
  dryRun?: boolean;
  mode?: Mode;
  engine?: EngineId;
  maxFindingsPerRoute?: number;
  /**
   * Routes audited at the same time. Each one gets its own browser context, so
   * they cannot interfere; the limit bounds memory and CPU, not correctness.
   * Default 3.
   */
  concurrency?: number;
}

export interface CrawlRoute {
  url: string;
  path: string;
  depth: number;
  sessionId?: string;
  findings: number;
  rules: Record<string, number>;
  error?: string;
}

export interface CrawlCluster {
  key: string;
  rule: string;
  rootCause: string | null;
  routes: number;
  instances: number;
  severity: string;
  sampleId: string;
  sampleRoute: string;
  /** Element identity of the sample, so the cluster is actionable without a describe. */
  sampleSelector: string;
  sampleText: string | null;
  question: string;
}

export interface CrawlResult {
  startUrl: string;
  dryRun: boolean;
  discovered: number;
  audited: number;
  concurrency: number;
  durationMs: number;
  routes: CrawlRoute[];
  clusters: CrawlCluster[];
  summary: {
    findingsTotal: number;
    routesWithFindings: number;
    byRule: Record<string, number>;
    bySeverity: Record<string, number>;
  };
  truncated: boolean;
}

const ASSET_RE =
  /\.(png|jpe?g|gif|svg|webp|avif|ico|bmp|pdf|zip|gz|tar|mp4|webm|mov|mp3|wav|ogg|css|js|mjs|json|xml|txt|woff2?|ttf|otf|eot|map)$/i;

const SEVERITY_RANK: Record<string, number> = { critical: 4, major: 3, minor: 2, info: 1 };

function normalize(rawUrl: string, base?: string): string | null {
  try {
    const u = new URL(rawUrl, base);
    if (u.protocol !== "http:" && u.protocol !== "https:" && u.protocol !== "file:") return null;
    u.hash = "";
    // Keep the root slash; drop a trailing slash elsewhere so /a and /a/ match.
    if (u.pathname.length > 1 && u.pathname.endsWith("/")) {
      u.pathname = u.pathname.slice(0, -1);
    }
    return u.toString();
  } catch {
    return null;
  }
}

function sameSite(candidate: URL, start: URL): boolean {
  if (start.protocol === "file:") {
    if (candidate.protocol !== "file:") return false;
    const startDir = start.pathname.slice(0, start.pathname.lastIndexOf("/") + 1);
    return candidate.pathname.startsWith(startDir);
  }
  return candidate.origin === start.origin;
}

function collectLinks(): string[] {
  const anchors = Array.from(document.querySelectorAll("a[href]")) as HTMLAnchorElement[];
  const out: string[] = [];
  for (const a of anchors) {
    const href = a.getAttribute("href");
    if (!href) continue;
    if (href.startsWith("#") || href.startsWith("mailto:") || href.startsWith("tel:") || href.startsWith("javascript:")) {
      continue;
    }
    if (a.target === "_blank" || a.hasAttribute("download")) continue;
    out.push(a.href);
  }
  return out;
}

interface Discovered {
  url: string;
  depth: number;
}

async function discoverRoutes(
  cfg: Config,
  startUrl: string,
  engine: EngineId,
  options: CrawlOptions,
): Promise<Discovered[]> {
  const maxRoutes = options.maxRoutes ?? 10;
  const maxDepth = options.maxDepth ?? 2;
  const include = options.include ?? [];
  const exclude = options.exclude ?? [];

  const start = new URL(startUrl);
  const seen = new Set<string>([normalize(startUrl) ?? startUrl]);
  const found: Discovered[] = [{ url: normalize(startUrl) ?? startUrl, depth: 0 }];
  const queue: Discovered[] = [...found];

  const opened = await openPage(cfg, { width: 1440, height: 900, dpr: 1, label: "crawl" }, engine);
  try {
    while (queue.length > 0 && found.length < maxRoutes) {
      const current = queue.shift() as Discovered;
      if (current.depth >= maxDepth) continue;

      let links: string[] = [];
      try {
        await opened.page.goto(current.url, { waitUntil: "load", timeout: cfg.timeoutMs });
        await waitQuiet(opened.page, cfg.timeoutMs);
        links = await opened.page.evaluate(collectLinks);
      } catch {
        continue; // a broken route must not abort discovery
      }

      for (const raw of links) {
        if (found.length >= maxRoutes) break;
        const normalized = normalize(raw, current.url);
        if (!normalized) continue;

        let parsed: URL;
        try {
          parsed = new URL(normalized);
        } catch {
          continue;
        }

        if (!sameSite(parsed, start)) continue;
        if (ASSET_RE.test(parsed.pathname)) continue;
        if (exclude.some((token) => normalized.includes(token))) continue;
        if (include.length > 0 && !include.some((token) => normalized.includes(token))) continue;
        if (seen.has(normalized)) continue;

        seen.add(normalized);
        const entry: Discovered = { url: normalized, depth: current.depth + 1 };
        found.push(entry);
        queue.push(entry);
      }
    }
  } finally {
    await opened.close().catch(() => {});
  }

  return found;
}

function countBy<T>(items: T[], pick: (item: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) {
    const key = pick(item);
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/**
 * Bounded worker pool that preserves input order.
 *
 * Results are collected by index, so clustering downstream stays deterministic
 * regardless of which route finishes first.
 */
async function pool<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const size = Math.max(1, Math.min(limit, items.length));
  let next = 0;

  const runners = Array.from({ length: size }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });

  await Promise.all(runners);
  return results;
}

export async function crawl(
  cfg: Config,
  options: CrawlOptions,
  onSession?: (audit: AuditResult) => void,
): Promise<CrawlResult> {
  const started = Date.now();
  const engine: EngineId = options.engine ?? cfg.browser.engine;
  const startUrl = resolveUrl(options.url, cfg.baseUrl);

  const discovered: Discovered[] = options.routes && options.routes.length
    ? options.routes.map((r) => ({ url: normalize(r, startUrl) ?? r, depth: 0 }))
    : await discoverRoutes(cfg, startUrl, engine, options);

  const concurrency = Math.max(1, Math.min(options.concurrency ?? 3, 8));

  if (options.dryRun) {
    return {
      startUrl,
      dryRun: true,
      discovered: discovered.length,
      audited: 0,
      concurrency,
      durationMs: Date.now() - started,
      routes: discovered.map((d) => ({ url: d.url, path: pathOf(d.url), depth: d.depth, findings: 0, rules: {} })),
      clusters: [],
      summary: { findingsTotal: 0, routesWithFindings: 0, byRule: {}, bySeverity: {} },
      truncated: false,
    };
  }

  // A crawl multiplies cost by the number of routes, so it is intentionally
  // more conservative than a single audit: fewer viewports, smaller budget per
  // route. Raise them explicitly when you need more.
  const routeConfig: Config = { ...cfg, maxViewports: Math.min(cfg.maxViewports, 3) };
  const perRoute = options.maxFindingsPerRoute ?? 15;

  const audited = await pool(discovered, concurrency, async (entry) => {
    try {
      const audit = await runAudit(routeConfig, {
        url: entry.url,
        mode: options.mode ?? "fast",
        engine,
        maxFindings: perRoute,
      });
      onSession?.(audit);
      const route: CrawlRoute = {
        url: entry.url,
        path: pathOf(entry.url),
        depth: entry.depth,
        sessionId: audit.sessionId,
        findings: audit.findings.length,
        rules: countBy(audit.findings, (f) => f.rule),
      };
      return { route, findings: audit.findings };
    } catch (err) {
      const route: CrawlRoute = {
        url: entry.url,
        path: pathOf(entry.url),
        depth: entry.depth,
        findings: 0,
        rules: {},
        error: (err as Error).message.split("\n")[0],
      };
      return { route, findings: [] as AuditResult["findings"] };
    }
  });

  const routes: CrawlRoute[] = audited.map((a) => a.route);
  const allFindings: Array<{ finding: AuditResult["findings"][number]; route: string }> = [];
  for (const entry of audited) {
    for (const finding of entry.findings) allFindings.push({ finding, route: entry.route.url });
  }

  // Aggregate across routes: the same defect usually appears on many pages,
  // and the model should see one issue with a route count, not N duplicates.
  interface Cluster {
    rule: string;
    key: string;
    rootCause: string | null;
    routes: Set<string>;
    instances: number;
    severity: string;
    sampleId: string;
    sampleRoute: string;
    sampleSelector: string;
    sampleText: string | null;
    question: string;
  }
  const clusters = new Map<string, Cluster>();

  for (const { finding, route } of allFindings) {
    const key = finding.cluster.key || `${finding.rule}|${finding.element.component ?? finding.element.selector}`;
    let cluster = clusters.get(key);
    if (!cluster) {
      cluster = {
        rule: finding.rule,
        key,
        rootCause: finding.cluster.rootCause,
        routes: new Set(),
        instances: 0,
        severity: finding.severity,
        sampleId: finding.id,
        sampleRoute: route,
        sampleSelector: finding.element.selector,
        sampleText: finding.element.text,
        question: finding.question,
      };
      clusters.set(key, cluster);
    }
    cluster.routes.add(route);
    cluster.instances += finding.cluster.instances;
    if ((SEVERITY_RANK[finding.severity] ?? 0) > (SEVERITY_RANK[cluster.severity] ?? 0)) {
      cluster.severity = finding.severity;
    }
  }

  const ranked: CrawlCluster[] = Array.from(clusters.values())
    .map((c) => ({
      key: c.key,
      rule: c.rule,
      rootCause: c.rootCause,
      routes: c.routes.size,
      instances: c.instances,
      severity: c.severity,
      sampleId: c.sampleId,
      sampleRoute: c.sampleRoute,
      sampleSelector: c.sampleSelector,
      sampleText: c.sampleText,
      question: c.question,
    }))
    .sort((a, b) => {
      const bySeverity = (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0);
      if (bySeverity !== 0) return bySeverity;
      const byRoutes = b.routes - a.routes;
      if (byRoutes !== 0) return byRoutes;
      return b.instances - a.instances;
    });

  const MAX_CLUSTERS = 25;

  return {
    startUrl,
    dryRun: false,
    discovered: discovered.length,
    audited: routes.filter((r) => !r.error).length,
    concurrency,
    durationMs: Date.now() - started,
    routes,
    clusters: ranked.slice(0, MAX_CLUSTERS),
    summary: {
      findingsTotal: allFindings.length,
      routesWithFindings: routes.filter((r) => r.findings > 0).length,
      byRule: countBy(allFindings, (x) => x.finding.rule),
      bySeverity: countBy(allFindings, (x) => x.finding.severity),
    },
    truncated: ranked.length > MAX_CLUSTERS,
  };
}
