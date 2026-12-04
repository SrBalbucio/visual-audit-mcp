import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import path from "node:path";
import { z } from "zod";
import type { AuditResult, Config, Finding } from "./types.js";
import { ATTR_EXPECT, ATTR_IGNORE } from "./types.js";
import { rulesCatalog, runAudit } from "./audit.js";
import { inspectElement } from "./inspect.js";
import { compareEngines } from "./compare.js";
import { crawl } from "./crawl.js";
import { applyFix } from "./apply.js";
import { captureCrops } from "./report.js";
import { recheckFindings } from "./recheck.js";
import { lintSuppressions, loadCache, loadSidecar, saveSidecar } from "./suppress.js";
import { latestSessionFromDisk, loadSession, saveSession, MAX_SESSIONS } from "./sessions.js";
import { runDoctor } from "./doctor.js";
import { reauditScopes, type ReauditReport } from "./incremental.js";
import {
  baselineConditions,
  compareSessions,
  defaultBaselineName,
  dropBaseline,
  listBaselines,
  loadBaseline,
  saveBaseline,
} from "./baseline.js";
import { drainDirty } from "./probes/runtime.js";
import { hitsForElement, scanSources, tokensForElement, type SourceHit } from "./source-scan.js";
import type { OpenedPage } from "./driver/session.js";

export interface ServerState {
  cfg: Config;
  configSource: string | null;
  sessions: Map<string, AuditResult>;
  /** Most recent session CREATED in this process, not merely viewed. */
  lastSessionId?: string | null;
  /** Page kept alive by visual_audit keepOpen:true for HMR re-audits. */
  live?: { opened: OpenedPage; sessionId: string; url: string } | null;
}

type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

function json(payload: unknown): Content {
  return { type: "text", text: JSON.stringify(payload, null, 2) };
}

function fail(error: unknown): { content: Content[]; isError: true } {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

/** Keep a bounded set of audits so visual_describe/recheck can address them. */
function cacheSession(state: ServerState, audit: AuditResult): void {
  state.sessions.set(audit.sessionId, audit);
  while (state.sessions.size > MAX_SESSIONS) {
    const oldest = state.sessions.keys().next().value as string | undefined;
    if (!oldest) break;
    state.sessions.delete(oldest);
  }
}

export function remember(state: ServerState, audit: AuditResult): void {
  cacheSession(state, audit);
  state.lastSessionId = audit.sessionId;
  // Persist so a restarted server (or a host that spawns one process per call)
  // can still describe/recheck/apply against this session.
  saveSession(state.cfg, audit);
}

export function latestSession(state: ServerState, sessionId?: string): AuditResult {
  if (sessionId) {
    const found = state.sessions.get(sessionId) ?? loadSession(state.cfg, sessionId);
    if (!found) throw new Error(`Unknown session "${sessionId}". Run visual_audit first.`);
    cacheSession(state, found);
    return found;
  }

  // Only `remember` advances this. Viewing an old session through
  // visual_describe must not make it the default for the next call.
  if (state.lastSessionId) {
    const found = state.sessions.get(state.lastSessionId);
    if (found) return found;
  }

  const fromDisk = latestSessionFromDisk(state.cfg);
  if (fromDisk) {
    cacheSession(state, fromDisk);
    return fromDisk;
  }

  const values = Array.from(state.sessions.values());
  if (values.length > 0) return values[values.length - 1];

  throw new Error("No audit session in memory. Run visual_audit first.");
}

async function closeLive(state: ServerState): Promise<void> {
  const live = state.live;
  state.live = null;
  if (live) await live.opened.close().catch(() => {});
}

export interface ReauditArgs {
  sessionId?: string;
  scopes?: string[];
  mode?: "fast" | "deep";
  rules?: string[];
  maxFindings?: number;
}

export interface ReauditNote {
  baselineSessionId: string;
  live: boolean;
  note: string;
}

export async function reaudit(
  state: ServerState,
  args: ReauditArgs,
): Promise<ReauditReport | ReauditNote> {
  const baselineId = args.sessionId ?? state.live?.sessionId;
  const baseline = latestSession(state, baselineId);
  const live =
    state.live && state.live.sessionId === baseline.sessionId && !state.live.opened.page.isClosed()
      ? state.live
      : null;

  let scopes = (args.scopes ?? []).map((scope) => scope.trim()).filter(Boolean);
  let auto = false;
  if (scopes.length === 0 && live) {
    // Do not auto-detect on a page the user navigated away from: those
    // mutations belong to a different route.
    if (live.opened.page.url() === baseline.url) {
      scopes = await live.opened.page.evaluate(drainDirty, true).catch(() => []);
      auto = true;
    }
  }

  if (scopes.length === 0) {
    return {
      baselineSessionId: baseline.sessionId,
      live: Boolean(live),
      note: auto
        ? "No DOM changes since the baseline. Pass explicit scopes to force a scan."
        : "Pass scopes, or run visual_audit with keepOpen:true and edit the page so dirty roots can be detected.",
    };
  }

  const { audit, report } = await reauditScopes(state.cfg, baseline, {
    scopes,
    live: live?.opened ?? null,
    mode: args.mode,
    rules: args.rules ?? null,
    maxFindings: args.maxFindings,
  });
  remember(state, audit);
  return report;
}

export interface BaselineArgs {
  action?: "save" | "list" | "compare" | "drop";
  name?: string;
  sessionId?: string;
  url?: string;
  engine?: "chromium" | "webkit" | "firefox";
  mode?: "fast" | "deep";
  conditions?: Array<"default" | "pseudo-i18n" | "text-zoom">;
  maxFindings?: number;
}

export async function baselineAction(state: ServerState, args: BaselineArgs): Promise<unknown> {
  const action = args.action ?? "list";

  if (action === "list") {
    return { baselines: listBaselines(state.cfg) };
  }

  if (action === "drop") {
    const name = args.name?.trim();
    if (!name) throw new Error('drop needs a baseline name. Use action:"list" to see them.');
    return { name, dropped: dropBaseline(state.cfg, name) };
  }

  if (action === "save") {
    const session = latestSession(state, args.sessionId);
    const name = args.name?.trim() || defaultBaselineName(session.url);
    const replaced = loadBaseline(state.cfg, name) !== null;
    return { saved: saveBaseline(state.cfg, session, name), replaced };
  }

  // compare
  const name = args.name?.trim();
  if (!name) throw new Error('compare needs a baseline name. Use action:"list" to see them.');
  const baseline = loadBaseline(state.cfg, name);
  if (!baseline) {
    const available = listBaselines(state.cfg).map((meta) => meta.name);
    throw new Error(`Unknown baseline "${name}". Available: ${available.join(", ") || "none"}.`);
  }

  let current: AuditResult;
  if (args.sessionId) {
    current = latestSession(state, args.sessionId);
  } else {
    const conditions =
      args.conditions && args.conditions.length ? args.conditions : baselineConditions(baseline.session);
    // Do not let a smaller default budget manufacture "resolved" findings.
    const baselineTotal = baseline.session.findings.length + baseline.session.stats.truncated;
    current = await runAudit(state.cfg, {
      url: args.url ?? baseline.session.url,
      engine: args.engine ?? baseline.session.engine,
      mode: args.mode ?? baseline.session.mode,
      conditions,
      viewports: baseline.session.viewports,
      rules: baseline.session.rules ?? null,
      maxFindings: args.maxFindings ?? Math.min(500, Math.max(state.cfg.budget.maxFindings, baselineTotal)),
    });
    remember(state, current);
  }

  return compareSessions(baseline.session, current, { name: baseline.name, savedAt: baseline.savedAt });
}

/** Compact index: what the model sees before paying for any image. */
export function toIndex(result: AuditResult): unknown {
  return {
    sessionId: result.sessionId,
    url: result.url,
    mode: result.mode,
    engine: result.engine,
    determinism: result.determinism,
    browser: result.browser,
    passes: result.passes,
    durationMs: result.durationMs,
    viewports: result.viewports.map((v) => `${v.width}x${v.height}`),
    conditions: result.conditions ?? [],
    rules: result.rules ?? null,
    breakpoints: result.breakpoints,
    stats: result.stats,
    page: result.page,
    signals: result.signals,
    findings: result.findings.map((f) => ({
      id: f.id,
      rule: f.rule,
      severity: f.severity,
      confidence: f.confidence,
      reproduced: f.reproduced,
      stable: f.stable,
      viewportWidths: f.viewportWidths,
      condition: f.condition,
      conditionLabel: f.conditionLabel,
      selector: f.element.selector,
      component: f.element.component,
      source: f.element.source,
      text: f.element.text,
      bbox: f.bbox,
      cluster: f.cluster,
      suppression: f.suppression,
      evidenceBrief: evidenceBrief(f),
      question: f.question,
    })),
    next:
      "These are OBSERVATIONS, not verdicts. Call visual_describe with the ids worth looking at, " +
      "then decide for each one whether it is a bug, intended, or noise. Suppress what is intended.",
  };
}

/**
 * The few evidence fields that change the triage decision, promoted to the
 * index. Everything else stays behind visual_describe so the index remains
 * cheap. This is presentation only: it does not judge intent.
 */
function evidenceBrief(f: Finding): Record<string, unknown> | undefined {
  if (f.rule !== "interactive-occluded") return undefined;
  const refBrief = (value: unknown): Record<string, unknown> | null => {
    const ref = value as { selector?: string; tag?: string; classes?: string[] } | null | undefined;
    if (!ref) return null;
    return {
      selector: ref.selector ?? null,
      tag: ref.tag ?? null,
      classes: Array.isArray(ref.classes) ? ref.classes : [],
    };
  };
  return {
    overlayByDesign: f.evidence.overlayByDesign === true,
    scrollTest: f.evidence.scrollTest ?? null,
    scrollTestBlock: f.evidence.scrollTestBlock ?? null,
    coverer: refBrief(f.evidence.coverer),
    covererPosition: f.evidence.covererPosition ?? null,
    overlayRoot: refBrief(f.evidence.overlayRoot),
    overlayRootPosition: f.evidence.overlayRootPosition ?? null,
  };
}

function toDetail(finding: Finding, usage: SourceHit[] = []): unknown {
  return {
    id: finding.id,
    rule: finding.rule,
    severity: finding.severity,
    confidence: finding.confidence,
    reproduced: finding.reproduced,
    stable: finding.stable,
    element: finding.element,
    bbox: finding.bbox,
    atViewport: finding.atViewport,
    viewportWidths: finding.viewportWidths,
    condition: finding.condition,
    conditionLabel: finding.conditionLabel,
    evidence: finding.evidence,
    usage,
    cluster: finding.cluster,
    suppression: finding.suppression,
    question: finding.question,
  };
}

function isoDaysFromNow(days: number): string {
  const d = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

export function registerTools(server: McpServer, state: ServerState): void {
  // ---------------------------------------------------------------- audit
  server.registerTool(
    "visual_audit",
    {
      title: "Audit a page for suspicious visual conditions",
      description:
        "Renders a URL at a matrix of viewports derived from the project's own CSS breakpoints and " +
        "returns a ranked index of EVERYTHING that looked suspicious: invisible text, clipping, " +
        "overlaps, occlusion, overflow, off-screen elements, contrast, zero-size content. " +
        "It does not decide what is a bug — each finding carries a question for you to answer. " +
        "Returns no images (use visual_describe for those). Reserved health: fast=1 pass and no info-level rules; " +
        "deep=multiple passes, info-level rules, more viewports. " +
        "Set keepOpen:true to keep the page alive for visual_reaudit after an HMR edit.",
      inputSchema: {
        url: z
          .string()
          .describe("Absolute URL, path relative to baseUrl, or local HTML file path (read from the filesystem if it exists)."),
        mode: z.enum(["fast", "deep"]).optional().describe("fast (default) = 1 pass, geometry only. deep = repeat passes and include info-level rules."),
        engine: z
          .enum(["chromium", "webkit", "firefox"])
          .optional()
          .describe("Rendering engine. Default from config (chromium). Use webkit to audit what Safari users see."),
        rules: z
          .array(z.string())
          .optional()
          .describe(`Restrict to specific rules. Available: ${rulesCatalog().join(", ")}.`),
        maxFindings: z.number().int().min(1).max(500).optional().describe("Budget of findings to return (default from config, 40)."),
        conditions: z
          .array(z.enum(["default", "pseudo-i18n", "text-zoom"]))
          .optional()
          .describe(
            "Rendering conditions to audit under. Each one costs a full viewport sweep. " +
              "pseudo-i18n inflates every word by 40% to find layouts that only work in English; " +
              "text-zoom scales the root font to 200%. Default: config (['default']).",
          ),
        viewports: z
          .array(
            z.object({
              width: z.number().int().min(240),
              height: z.number().int().min(240),
              dpr: z.number().min(1).max(4).optional(),
              label: z.string().optional(),
            }),
          )
          .optional()
          .describe("Override the derived viewport matrix. Omit to derive it from CSS breakpoints."),
        keepOpen: z
          .boolean()
          .optional()
          .describe(
            "Keep the browser context alive so visual_reaudit can scan changed subtrees after HMR. Default false. " +
              "Only valid with the default rendering condition; the page stays open until the next audit or server shutdown.",
          ),
      },
    },
    async (args) => {
      const conditions = args.conditions && args.conditions.length ? args.conditions : state.cfg.conditions;
      if (args.keepOpen && conditions.some((condition) => condition !== "default")) {
        return fail(
          new Error(
            "keepOpen only supports the default rendering condition. Run without keepOpen for pseudo-i18n/text-zoom.",
          ),
        );
      }

      let opened: OpenedPage | null = null;
      try {
        if (!args.keepOpen) await closeLive(state);
        const result = await runAudit(state.cfg, {
          url: args.url,
          mode: args.mode,
          engine: args.engine,
          rules: args.rules ?? null,
          maxFindings: args.maxFindings,
          conditions: args.conditions,
          viewports: args.viewports
            ? args.viewports.map((v) => ({ width: v.width, height: v.height, dpr: v.dpr ?? 1, label: v.label ?? `w${v.width}` }))
            : "auto",
          keepOpen: args.keepOpen,
          onOpened: (page) => {
            opened = page;
          },
        });
        remember(state, result);
        if (args.keepOpen && opened) {
          await closeLive(state);
          state.live = { opened, sessionId: result.sessionId, url: result.url };
        }
        const payload = toIndex(result) as Record<string, unknown>;
        payload.live = Boolean(state.live && state.live.sessionId === result.sessionId);
        return { content: [json(payload)] };
      } catch (err) {
        if (opened) await (opened as OpenedPage).close().catch(() => {});
        return fail(err);
      }
    },
  );

  // -------------------------------------------------------------- describe
  server.registerTool(
    "visual_describe",
    {
      title: "Get detail and a screenshot crop for specific findings",
      description:
        "Expands findings from a visual_audit session: full evidence, the question to answer, and a tight " +
        "PNG crop around the element at the viewport it was measured in. This is where tokens are spent, " +
        "so ask for the ids that matter. Omit ids to get the top-ranked ones.",
      inputSchema: {
        sessionId: z.string().optional().describe("Session id from visual_audit. Defaults to the most recent session."),
        findingIds: z.array(z.string()).optional().describe("Finding ids to expand. Omit for the top-ranked findings."),
        maxImages: z.number().int().min(0).max(30).optional().describe("Hard cap on screenshots returned (default from config, 10)."),
      },
    },
    async (args) => {
      try {
        const session = latestSession(state, args.sessionId);
        const budget = args.maxImages ?? state.cfg.budget.maxImages;
        const selected = args.findingIds && args.findingIds.length
          ? session.findings.filter((f) => args.findingIds!.includes(f.id))
          : session.findings;

        if (selected.length === 0) {
          return {
            content: [
              json({
                sessionId: session.sessionId,
                note: "None of those ids exist in this session. These do:",
                available: session.findings.map((f) => f.id),
              }),
            ],
          };
        }

        const projectRoot = state.configSource ? path.dirname(state.configSource) : process.cwd();
        const usageScan = scanSources(projectRoot, selected.flatMap((finding) => tokensForElement(finding.element)));
        const crops = await captureCrops(state.cfg, session.url, selected, budget);
        const content: Content[] = [
          json({
            sessionId: session.sessionId,
            returned: selected.length,
            images: crops.filter((c) => c.png).length,
            usageScan: { scannedFiles: usageScan.scannedFiles, truncated: usageScan.truncated },
            findings: selected.map((f) => {
              const crop = crops.find((c) => c.id === f.id);
              return {
                ...(toDetail(f, hitsForElement(f.element, usageScan.hits)) as Record<string, unknown>),
                screenshotNote: crop?.note ?? null,
                clip: crop?.clip ?? null,
              };
            }),
          }),
        ];

        for (const crop of crops) {
          if (!crop.png) continue;
          content.push({ type: "image", data: crop.png, mimeType: "image/png" });
        }

        if (crops.some((c) => !c.png)) {
          content.push(
            json({
              note: "Some findings have no image. That is itself information: the element may be entirely outside the viewport or unmountable.",
              missing: crops.filter((c) => !c.png).map((c) => ({ id: c.id, reason: c.note })),
            }),
          );
        }

        return { content };
      } catch (err) {
        return fail(err);
      }
    },
  );

  // --------------------------------------------------------------- recheck
  server.registerTool(
    "visual_recheck",
    {
      title: "Re-verify specific findings after a fix",
      description:
        "Re-audits only the viewports and rules involved in the given findings and reports, per finding: " +
        "resolved, still present with the same geometry, or still present but moved. Use this instead of " +
        "a full audit after editing styles, so the rest of the report stays stable.",
      inputSchema: {
        sessionId: z.string().optional().describe("Session id from visual_audit. Defaults to the most recent."),
        findingIds: z.array(z.string()).min(1).describe("The findings you tried to fix."),
      },
    },
    async (args) => {
      try {
        const session = latestSession(state, args.sessionId);
        const result = await recheckFindings(state.cfg, session, args.findingIds);
        return { content: [json(result)] };
      } catch (err) {
        return fail(err);
      }
    },
  );

  // -------------------------------------------------------------- reaudit
  server.registerTool(
    "visual_reaudit",
    {
      title: "Re-audit only the subtrees changed since the baseline",
      description:
        "Incremental HMR loop: scans only the CSS subtrees you pass (or the dirty roots recorded in the " +
        "live page), then diffs against the baseline session. Run visual_audit with keepOpen:true first " +
        "to keep the page alive across edits; without a live page it reloads once. Returns new, changed, " +
        "resolved and persisting findings, plus a new sessionId for visual_describe.",
      inputSchema: {
        sessionId: z
          .string()
          .optional()
          .describe("Baseline session. Defaults to the live session, then the most recent."),
        scopes: z
          .array(z.string())
          .optional()
          .describe("CSS selectors of the changed subtrees. Omit to use the roots HMR touched in the live page."),
        mode: z.enum(["fast", "deep"]).optional().describe("Default from the baseline. One pass either way."),
        rules: z.array(z.string()).optional().describe("Restrict to specific rules."),
        maxFindings: z.number().int().min(1).max(500).optional().describe("Budget for the scoped scan."),
      },
    },
    async (args) => {
      try {
        return { content: [json(await reaudit(state, args))] };
      } catch (err) {
        return fail(err);
      }
    },
  );

  // -------------------------------------------------------------- baseline
  server.registerTool(
    "visual_baseline",
    {
      title: "Save, list or compare a temporal baseline",
      description:
        "A baseline is a saved audit of one URL at one engine/viewport/condition matrix. save snapshots a " +
        "session (latest by default); compare re-audits the baseline URL (or uses the sessionId you pass) " +
        "and returns new / resolved / changed / persisting findings plus a per-rule summary; list and drop " +
        "manage the store. Baselines are machine-local under .visual-audit/baselines/.",
      inputSchema: {
        action: z.enum(["save", "list", "compare", "drop"]).optional().describe("Default: list."),
        name: z
          .string()
          .optional()
          .describe("Baseline name. save derives one from the URL when omitted; compare/drop need it."),
        sessionId: z.string().optional().describe("Session to save (default latest) or the full session to compare."),
        url: z.string().optional().describe("compare only: override the URL to re-audit."),
        engine: z
          .enum(["chromium", "webkit", "firefox"])
          .optional()
          .describe("compare only: override the engine; a mismatch is called out."),
        mode: z.enum(["fast", "deep"]).optional().describe("compare only: override the mode."),
        conditions: z
          .array(z.enum(["default", "pseudo-i18n", "text-zoom"]))
          .optional()
          .describe("compare only: conditions for the fresh audit. Default: the baseline's conditions."),
        maxFindings: z.number().int().min(1).max(500).optional().describe("compare only: budget for the fresh audit."),
      },
    },
    async (args) => {
      try {
        return { content: [json(await baselineAction(state, args))] };
      } catch (err) {
        return fail(err);
      }
    },
  );

  // -------------------------------------------------------------- suppress
  server.registerTool(
    "visual_suppress",
    {
      title: "Mark a finding as expected or ignored",
      description:
        "Produces the exact code you can paste to stop this observation from coming back: a " +
        "`data-visual-ok` attribute (ignored entirely) or `data-visual-expect` (still reported, " +
        "downgraded to info). Both carry `why=` and `until=` so the suppression is reviewable and " +
        "expires. Attributes are stripped in production builds by the shipped plugins. " +
        "Set write=true to also append a sidecar entry for markup you cannot annotate.",
      inputSchema: {
        sessionId: z.string().optional().describe("Session id. Defaults to the most recent."),
        findingId: z.string().describe("Finding id to suppress."),
        mode: z.enum(["ignore", "expected"]).optional().describe("ignore (default) never reports it again; expected keeps it visible as info."),
        why: z.string().min(4).describe("Short justification. Required, because future readers must be able to judge it."),
        until: z.string().optional().describe("Expiry date (YYYY-MM-DD). Defaults to 90 days from now."),
        write: z.boolean().optional().describe("Also persist a sidecar entry. Default false: only returns the snippet."),
      },
    },
    async (args) => {
      try {
        const session = latestSession(state, args.sessionId);
        const finding = session.findings.find((f) => f.id === args.findingId);
        if (!finding) {
          return fail(new Error(`Unknown finding "${args.findingId}". Available: ${session.findings.map((f) => f.id).join(", ")}`));
        }

        const mode = args.mode ?? "ignore";
        const until = args.until ?? isoDaysFromNow(90);
        const attr = mode === "ignore" ? ATTR_IGNORE : ATTR_EXPECT;
        const value = `${finding.rule}; why=${args.why.replace(/;/g, ",")}; until=${until}`;
        const tag = finding.element.tag || "div";

        const payload: Record<string, unknown> = {
          findingId: finding.id,
          rule: finding.rule,
          attribute: `${attr}="${value}"`,
          jsx: `<${tag} ${attr}="${value}">`,
          suggestion:
            `Apply this to the element, or to the nearest stable component root. Because the scanner walks ` +
            `up to 8 ancestors, putting it on the component root covers all ${finding.cluster.instances} ` +
            `instance(s) in this cluster.`,
          productionNote:
            `This attribute never ships: the Babel plugin strips ${ATTR_IGNORE} and ${ATTR_EXPECT} when ` +
            `production=true, and the Vite/Rollup plugin fails the build if one survives.`,
          expiry: until,
        };

        if (args.write) {
          const sidecar = loadSidecar(state.cfg.suppress.sidecar);
          const id = `sup_${finding.id.replace(/^f_/, "")}_${finding.rule}`;
          const existing = sidecar.entries.findIndex((e) => e.id === id);
          const entry = {
            id,
            rule: finding.rule,
            selector: finding.element.selector,
            component: finding.element.component,
            until,
            why: args.why,
            mode,
            created: new Date().toISOString(),
          };
          if (existing >= 0) sidecar.entries[existing] = entry;
          else sidecar.entries.push(entry);
          saveSidecar(state.cfg.suppress.sidecar, sidecar);
          payload.sidecarWritten = { file: state.cfg.suppress.sidecar, entry };
        }

        return { content: [json(payload)] };
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ---------------------------------------------------------- suppressions
  server.registerTool(
    "visual_suppressions",
    {
      title: "Inspect, lint or prune suppressions",
      description:
        "The counterweight to suppression: suppressions rot and rot hides regressions. " +
        "list shows the committed sidecar; lint flags expired entries, missing reasons, global " +
        "entries, and findings that are suppressed on every run (a root cause being ignored forever); " +
        "prune removes expired entries.",
      inputSchema: {
        action: z.enum(["list", "lint", "prune"]).optional().describe("Default: lint"),
      },
    },
    async (args) => {
      try {
        const action = args.action ?? "lint";
        const sidecar = loadSidecar(state.cfg.suppress.sidecar);
        const cache = loadCache(state.cfg.suppress.cache);

        if (action === "list") {
          return {
            content: [
              json({
                file: state.cfg.suppress.sidecar,
                entries: sidecar.entries,
                cacheSize: Object.keys(cache.entries).length,
              }),
            ],
          };
        }

        if (action === "prune") {
          const report = lintSuppressions(sidecar, cache, new Date());
          const keep = sidecar.entries.filter((e) => !report.pruneable.includes(e.id));
          const removed = sidecar.entries.length - keep.length;
          saveSidecar(state.cfg.suppress.sidecar, { version: 1, entries: keep });
          return { content: [json({ removed, remaining: keep.length, file: state.cfg.suppress.sidecar })] };
        }

        return { content: [json(lintSuppressions(sidecar, cache, new Date()))] };
      } catch (err) {
        return fail(err);
      }
    },
  );

  // --------------------------------------------------------------- inspect
  server.registerTool(
    "visual_inspect",
    {
      title: "Explain why an element renders the way it does",
      description:
        "The companion to visual_audit: audit answers WHAT looked wrong, this answers WHY. " +
        "Returns the computed styles, the box metrics, the ancestor colour chain, and every CSS rule " +
        "that matches the selector with its origin (file:line in the project). It does not resolve " +
        "which rule wins — specificity, order and !important are left for you to judge from the evidence.",
      inputSchema: {
        url: z.string().describe("Absolute URL, path relative to baseUrl, or local HTML file path."),
        selector: z.string().describe("CSS selector. Reuse the selector reported by a finding."),
        engine: z
          .enum(["chromium", "webkit", "firefox"])
          .optional()
          .describe(
            "Engine to inspect in. Chromium returns file:line for every rule via CDP; " +
              "webkit/firefox return selectors and declarations from the CSSOM, without line numbers.",
          ),
        properties: z
          .array(z.string())
          .optional()
          .describe("Computed properties to include. Defaults to a curated layout/colour set."),
        viewport: z
          .object({ width: z.number().int().min(240), height: z.number().int().min(240) })
          .optional()
          .describe("Viewport to render at. Default 1440x900; match the finding's viewport for a responsive bug."),
      },
    },
    async (args) => {
      try {
        const result = await inspectElement(state.cfg, {
          url: args.url,
          selector: args.selector,
          properties: args.properties,
          viewport: args.viewport,
          engine: args.engine,
          projectRoot: state.configSource ? path.dirname(state.configSource) : process.cwd(),
        });
        return { content: [json(result)] };
      } catch (err) {
        return fail(err);
      }
    },
  );

  // --------------------------------------------------------------- compare
  server.registerTool(
    "visual_compare",
    {
      title: "Compare rendering between two engines",
      description:
        "Renders the same page in two engines (default chromium vs webkit) and reports where they differ. " +
        "Two kinds of evidence: layout divergence per element (size, line count, position) and findings that " +
        "exist in only one engine. Native controls and monospace metrics are counted but not listed unless you " +
        "pass includeNoise:true — they differ in every engine and are not actionable. " +
        "Divergences are classified so you are not buried in consequences: " +
        '"root" = the element whose size or wrapping changed with no changed descendant (the likely cause), ' +
        '"propagated" = changed because a descendant changed, "shifted" = position only, mostly the vertical ' +
        'cascade (summarised, not listed), "missing" = present in one engine only. ' +
        "This is the most expensive tool: it runs a full audit twice.",
      inputSchema: {
        url: z.string().describe("Absolute URL, path relative to baseUrl, or local HTML file path."),
        baseline: z
          .enum(["chromium", "webkit", "firefox"])
          .optional()
          .describe("Engine you develop against. Default chromium."),
        target: z
          .enum(["chromium", "webkit", "firefox"])
          .optional()
          .describe("Engine you want to catch differences in. Default webkit."),
        mode: z.enum(["fast", "deep"]).optional().describe("Applied to both runs. Default fast."),
        conditions: z
          .array(z.enum(["default", "pseudo-i18n", "text-zoom"]))
          .optional()
          .describe("Applied to both runs. Keep it to default unless you need more."),
        rules: z.array(z.string()).optional().describe("Restrict the rule set. Omit for everything."),
        thresholdPx: z
          .number()
          .min(0.5)
          .max(50)
          .optional()
          .describe("Minimum size/position delta to report. Default 2px. Lower catches subpixel drift, and more noise."),
        includeNoise: z
          .boolean()
          .optional()
          .describe(
            "Also list font-metric and native-control divergences. Default false: they are real but never " +
              "actionable, and they outnumber actual layout bugs. The summary always reports their counts.",
          ),
        maxDivergences: z.number().int().min(1).max(200).optional().describe("Cap on layout divergences. Default 40."),
      },
    },
    async (args) => {
      try {
        const result = await compareEngines(state.cfg, {
          url: args.url,
          engines: [args.baseline ?? "chromium", args.target ?? "webkit"],
          mode: args.mode,
          conditions: args.conditions,
          rules: args.rules,
          thresholdPx: args.thresholdPx,
          maxDivergences: args.maxDivergences,
          includeNoise: args.includeNoise,
        });
        return { content: [json(result)] };
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ----------------------------------------------------------------- apply
  server.registerTool(
    "visual_apply",
    {
      title: "Try a CSS fix on the live page before editing files",
      description:
        "Takes a hypothesis as CSS declarations, applies them to the element(s) in a throwaway page, and " +
        "re-measures at the same viewports and condition where the finding was observed. Reports whether the " +
        "target observation disappeared AND whether new observations appeared elsewhere (collateral). " +
        "It also captures the computed value before and after each declaration: an inline style can lose to an " +
        "!important rule, and a patch that applies but changes nothing would otherwise look like a fix. " +
        "No source file is written — this validates the hypothesis, then you edit the real file.",
      inputSchema: {
        sessionId: z.string().optional().describe("Session from visual_audit/crawl. Defaults to the most recent."),
        findingIds: z
          .array(z.string())
          .optional()
          .describe("Findings you are trying to fix. Their viewports and condition are reused. Omit to keep the whole session."),
        patches: z
          .array(
            z.object({
              selector: z.string().describe("CSS selector. Reuse a finding's selector."),
              declarations: z
                .record(z.string(), z.string())
                .describe('CSS declarations, e.g. {"width": "auto", "overflow": "visible"}.'),
            }),
          )
          .min(1)
          .describe("The hypothesis. Applied as inline styles, so it beats ordinary author rules."),
        mode: z.enum(["fast", "deep"]).optional().describe("Verification mode. Default fast (1 pass)."),
      },
    },
    async (args) => {
      try {
        const session = latestSession(state, args.sessionId);
        const result = await applyFix(
          state.cfg,
          {
            session,
            findingIds: args.findingIds,
            patches: args.patches,
            mode: args.mode,
          },
          (audit) => remember(state, audit),
        );

        return { content: [json(result)] };
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ----------------------------------------------------------------- crawl
  server.registerTool(
    "visual_crawl",
    {
      title: "Discover the app's routes and audit all of them",
      description:
        "Same-site crawl: follows links from the start URL (bounded depth and count), audits every route, and " +
        "aggregates defects ACROSS routes — one root cause with a route count instead of N duplicates. " +
        "Use dryRun:true first to see which routes it would visit without paying for any audit. " +
        "For a single page use visual_audit; this is the whole-app sweep. " +
        "Each route gets its own sessionId, so visual_describe still works per page. " +
        "Cost is roughly routes x a single audit, so it is capped harder (3 viewports, 15 findings per route).",
      inputSchema: {
        url: z.string().describe("Start URL (absolute, relative to baseUrl, or a local HTML file)."),
        dryRun: z.boolean().optional().describe("Only discover and list routes. No auditing. Cheap."),
        routes: z
          .array(z.string())
          .optional()
          .describe("Explicit route list. Skips discovery entirely — use when you know the routes."),
        maxRoutes: z.number().int().min(1).max(50).optional().describe("Cap on routes to visit. Default 10."),
        maxDepth: z.number().int().min(0).max(4).optional().describe("How many link hops from the start. Default 2."),
        include: z.array(z.string()).optional().describe("Only follow URLs containing one of these substrings."),
        exclude: z.array(z.string()).optional().describe("Never follow URLs containing these substrings (e.g. /logout)."),
        mode: z.enum(["fast", "deep"]).optional().describe("Audit mode per route. Default fast."),
        engine: z.enum(["chromium", "webkit", "firefox"]).optional().describe("Engine for both discovery and audit."),
        maxFindingsPerRoute: z.number().int().min(1).max(100).optional().describe("Budget per route. Default 15."),
        concurrency: z
          .number()
          .int()
          .min(1)
          .max(8)
          .optional()
          .describe(
            "Routes audited at the same time. Default 3. Each route gets its own browser context, so results are " +
              "identical at any value; this only trades wall-clock for memory.",
          ),
      },
    },
    async (args) => {
      try {
        const result = await crawl(
          state.cfg,
          {
            url: args.url,
            dryRun: args.dryRun,
            routes: args.routes,
            maxRoutes: args.maxRoutes,
            maxDepth: args.maxDepth,
            include: args.include,
            exclude: args.exclude,
            mode: args.mode,
            engine: args.engine,
            maxFindingsPerRoute: args.maxFindingsPerRoute,
            concurrency: args.concurrency,
          },
          (audit) => remember(state, audit),
        );
        return { content: [json(result)] };
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ---------------------------------------------------------------- doctor
  server.registerTool(
    "visual_doctor",
    {
      title: "Check the environment and the production guard",
      description:
        "Verifies the browser, the config, the target URL, the suppression store, and — when you pass " +
        "artifactsDir — scans a build output for leftover data-visual-ok / data-visual-expect attributes. " +
        "Use artifactsDir:'dist' before shipping to prove the strip plugin actually ran.",
      inputSchema: {
        url: z.string().optional().describe("URL to probe for reachability. Defaults to config.baseUrl."),
        artifactsDir: z.string().optional().describe("Build output directory to scan for leftover attributes (e.g. dist, out, build)."),
      },
    },
    async (args) => {
      try {
        const result = await runDoctor(state.cfg, state.configSource, {
          artifactsDir: args.artifactsDir ?? null,
          url: args.url ?? null,
        });
        return { content: [json(result)] };
      } catch (err) {
        return fail(err);
      }
    },
  );
}
