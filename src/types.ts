/**
 * Core data model.
 *
 * The central invariant of this server: a finding is an OBSERVATION, never a
 * verdict. Nothing in this file is allowed to say "this is a bug" — only
 * "this looked like X under these conditions".
 */

export type Severity = "critical" | "major" | "minor" | "info";

export type Mode = "fast" | "deep";

export type EngineId = "chromium" | "webkit" | "firefox";

/**
 * A condition is a rendering environment the page is audited under.
 *
 * "Different conditions" is the whole point of the server, but it is also the
 * fastest way to make the cost explode. So conditions are explicit, finite and
 * each one declares exactly which rules are meaningful inside it.
 */
export type ConditionId = "default" | "pseudo-i18n" | "text-zoom";

export const CONDITION_LABEL: Record<ConditionId, string> = {
  default: "default rendering",
  "pseudo-i18n": "pseudo-localized (+40% text)",
  "text-zoom": "text zoom 200%",
};

export interface Viewport {
  width: number;
  height: number;
  dpr: number;
  /** Human label, e.g. "bp-1@1023" */
  label: string;
}

export interface SourceLocation {
  file: string;
  line: number;
  column?: number;
}

export interface ElementRef {
  selector: string;
  tag: string;
  id: string | null;
  classes: string[];
  testId: string | null;
  /** Nearest React component name, when a dev build exposes the fiber. */
  component: string | null;
  /** Nearest React source location, when a dev build exposes _debugSource. */
  source: SourceLocation | null;
  /** Short text preview of the element, if it owns text. */
  text: string | null;
}

/** One element's layout fingerprint, captured for cross-engine comparison. */
export interface LayoutItem {
  selector: string;
  /**
   * Index path from <body>, e.g. "2/0/3". Selectors are truncated for
   * readability, so a deep element's selector is a suffix, not a prefix, of its
   * ancestor's — ancestry cannot be recovered from them. This can.
   */
  path: string;
  tag: string;
  text: string | null;
  bbox: Bbox;
  clientWidth: number;
  clientHeight: number;
  /** Line boxes occupied by the element's own text. Wrapping diverges early. */
  lineCount: number;
  /** Monospace font: its metrics differ per engine and are not a layout bug. */
  mono: boolean;
}

export interface LayoutFrame {
  viewport: string;
  condition: ConditionId;
  items: LayoutItem[];
}

export interface Bbox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type SuppressionMode = "ignore" | "expected";

export interface SuppressionHit {
  /** Rule id this entry applies to, or "*" for any rule. */
  rule: string;
  /** Free-text reason recorded for review. */
  why: string | null;
  /** ISO date after which the suppression no longer applies. */
  until: string | null;
  mode: SuppressionMode;
  origin: "attr" | "sidecar";
  /** Where it was found: the attribute value, or the sidecar entry id. */
  ref: string;
}

/** What a probe emits. No id, no cross-viewport merging yet. */
export interface RawFinding {
  rule: string;
  severity: Severity;
  /** 0..1 — how sure the DETECTOR is that the condition is real, not whether it is a bug. */
  confidence: number;
  element: ElementRef;
  bbox: Bbox;
  evidence: Record<string, unknown>;
  /** The question the model should answer. This is the product. */
  question: string;
  suppression: SuppressionHit | null;
}

/** A finding after triage: identified, merged across viewports, clustered. */
export interface Finding {
  id: string;
  fingerprint: string;
  rule: string;
  severity: Severity;
  confidence: number;
  /** "2/2" — how many passes reproduced it. */
  reproduced: string;
  /** false when passes disagreed (flaky layout / animation / async). */
  stable: boolean;
  element: ElementRef;
  /** bbox at the first viewport where it was seen. */
  bbox: Bbox;
  /** Viewport the bbox was measured in — needed to reproduce the crop. */
  atViewport: { width: number; height: number };
  evidence: Record<string, unknown>;
  question: string;
  /** Which rendering condition produced this observation. */
  condition: ConditionId;
  conditionLabel: string;
  /** Every viewport where this exact condition was observed. */
  viewportLabels: string[];
  /** Widths in px, deduped and sorted. */
  viewportWidths: number[];
  suppression: SuppressionHit | null;
  /** True when a suppression exists but its geometry changed enough to re-review. */
  suppressionStale: boolean;
  cluster: {
    key: string;
    instances: number;
    rootCause: string | null;
  };
  /** Only populated by visual_describe. */
  screenshot?: string;
  screenshotNote?: string;
}

export interface TriageStats {
  collected: number;
  afterDedupe: number;
  afterSuppression: number;
  emitted: number;
  truncated: number;
  truncatedByRule: Record<string, number>;
  unstable: number;
  suppressed: number;
  /** Findings whose suppression expired, so they came back. */
  suppressionExpired: number;
  /** Observations per condition, so it is clear what was actually exercised. */
  byCondition: Record<string, number>;
}

export interface AuditResult {
  sessionId: string;
  url: string;
  mode: Mode;
  determinism: "strict" | "best-effort";
  engine: EngineId;
  browser: { kind: "launch" | "attach"; channel: string | null; engine: EngineId };
  viewports: Viewport[];
  /** Conditions actually exercised by this run. */
  conditions: ConditionId[];
  /** Rule filter used by this run; null/undefined = all rules. */
  rules?: string[] | null;
  breakpoints: { widths: number[]; source: "css" | "fallback" | "explicit" };
  passes: number;
  durationMs: number;
  findings: Finding[];
  stats: TriageStats;
  /** Non-finding diagnostics: console errors, layout shifts, page problems. */
  signals: Signal[];
  /** Present only when layout capture was requested (cross-engine comparison). */
  layout?: LayoutFrame[];
  /** Reality check: did the page actually render something? */
  page: { elements: number; textLength: number; stylesheets: number; rendered: boolean };
}

export interface Signal {
  kind:
    | "console-error"
    | "layout-shift"
    | "flash"
    | "page-error"
    | "note"
    | "page-not-rendered"
    | "tab-frozen"
    | "main-thread-saturated"
    | "render-storm";
  message: string;
  element?: ElementRef | null;
  atMs?: number;
  value?: number;
}

export interface Config {
  baseUrl: string | null;
  viewports: "auto" | Viewport[];
  maxViewports: number;
  passes: number;
  mode: Mode;
  determinism: "strict" | "best-effort";
  /** Rendering conditions to audit under. Each one costs a full viewport sweep. */
  conditions: ConditionId[];
  budget: { maxFindings: number; maxImages: number };
  auth: { storageState: string | null };
  browser: {
    mode: "launch" | "attach";
    /** Rendering engine. `attach` (CDP) only supports chromium. */
    engine: EngineId;
    cdpEndpoint: string | null;
    /** Path to a Chrome/Chromium binary; null means auto-detect. */
    executablePath: string | null;
  };
  suppress: {
    /** Committed file for entries that cannot live in the DOM. */
    sidecar: string;
    /** Local, gitignored cache. */
    cache: string;
  };
  timeoutMs: number;
}

export const DEFAULT_CONFIG: Config = {
  baseUrl: null,
  viewports: "auto",
  maxViewports: 10,
  passes: 2,
  mode: "fast",
  determinism: "strict",
  conditions: ["default"],
  budget: { maxFindings: 40, maxImages: 10 },
  auth: { storageState: null },
  browser: { mode: "launch", engine: "chromium", cdpEndpoint: null, executablePath: null },
  suppress: {
    sidecar: ".visual-audit/suppressions.json",
    cache: ".visual-audit/cache.json",
  },
  timeoutMs: 30_000,
};

/** Attributes that drive the server. Both are stripped in production builds. */
export const ATTR_IGNORE = "data-visual-ok";
export const ATTR_EXPECT = "data-visual-expect";
export const ATTRS = [ATTR_IGNORE, ATTR_EXPECT] as const;
