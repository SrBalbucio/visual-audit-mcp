import type { Page } from "playwright-core";
import type { AuditResult, ConditionId, Config, EngineId, Mode, Viewport } from "./types.js";
import { runAudit } from "./audit.js";

/**
 * Fix validation before touching the file.
 *
 * The model proposes CSS declarations, this applies them to the live page,
 * re-measures, and reports two things that matter:
 *
 *   1. Did the target observation go away?
 *   2. Did the change create NEW observations somewhere else?
 *
 * It never writes to disk. It mutates one throwaway page.
 *
 * The subtle part is effectiveness. An inline style can lose to an
 * `!important` author rule or to a UA rule, in which case the patch "applied"
 * but changed nothing — and a naive tool would report a false "fixed". So the
 * computed value is captured before and after, and a declaration that did not
 * actually change is reported as inert.
 */

export interface StylePatch {
  selector: string;
  declarations: Record<string, string>;
}

export interface ApplyFixOptions {
  session: AuditResult;
  findingIds?: string[];
  patches: StylePatch[];
  mode?: Mode;
  /** Override the URL (defaults to the session's). */
  url?: string;
}

export interface DeclarationEffect {
  property: string;
  requested: string;
  before: string;
  after: string;
  /** false means the declaration took no effect on the computed value. */
  changed: boolean;
}

export interface AppliedPatch {
  selector: string;
  matched: number;
  declarations: DeclarationEffect[];
}

export interface ApplyFixResult {
  url: string;
  engine: EngineId;
  applied: AppliedPatch[];
  /** Every patch matched at least one element and at least one declaration changed. */
  effective: boolean;
  target: Array<{
    id: string;
    rule: string;
    selector: string;
    status: "fixed" | "still-present" | "not-observed-before";
  }>;
  regressions: Array<{ id: string; rule: string; selector: string; severity: string }>;
  after: { sessionId: string; findings: number; viewports: string[] };
  baselineMode: Mode;
  applyMode: Mode;
  note: string;
}

interface ComputedSnapshot {
  selector: string;
  matched: number;
  values: Record<string, string>;
}

/** Self-contained: evaluated inside the page. */
function readComputed(specs: Array<{ selector: string; props: string[] }>): ComputedSnapshot[] {
  return specs.map((spec) => {
    let elements: Element[] = [];
    try {
      elements = Array.from(document.querySelectorAll(spec.selector));
    } catch {
      elements = [];
    }
    const values: Record<string, string> = {};
    const first = elements[0];
    if (first) {
      const style = window.getComputedStyle(first);
      for (const prop of spec.props) values[prop] = style.getPropertyValue(prop);
    }
    return { selector: spec.selector, matched: elements.length, values };
  });
}

/** Self-contained: evaluated inside the page. */
function writeInline(patches: StylePatch[]): Array<{ selector: string; matched: number; applied: number }> {
  return patches.map((patch) => {
    let elements: Element[] = [];
    try {
      elements = Array.from(document.querySelectorAll(patch.selector));
    } catch {
      return { selector: patch.selector, matched: 0, applied: 0 };
    }
    let applied = 0;
    for (const element of elements) {
      const style = (element as HTMLElement).style;
      if (!style) continue;
      for (const property of Object.keys(patch.declarations)) {
        try {
          style.setProperty(property, patch.declarations[property]);
          applied += 1;
        } catch {
          /* invalid property or value */
        }
      }
    }
    return { selector: patch.selector, matched: elements.length, applied };
  });
}

function findingKey(f: { rule: string; element: { selector: string }; condition: ConditionId }): string {
  return `${f.rule}|${f.element.selector}|${f.condition}`;
}

export async function applyFix(
  cfg: Config,
  options: ApplyFixOptions,
  onSession?: (audit: AuditResult) => void,
): Promise<ApplyFixResult> {
  const { session } = options;
  const targets = options.findingIds && options.findingIds.length
    ? session.findings.filter((f) => options.findingIds?.includes(f.id))
    : session.findings;

  if (options.patches.length === 0) throw new Error("No patches given. Pass at least one {selector, declarations}.");
  if (options.patches.length > 12) throw new Error("Too many patches (max 12). Apply a smaller hypothesis.");

  // Re-measure under the same conditions and at the same widths where the
  // target was observed, otherwise "fixed" would be meaningless.
  const conditions = targets.length
    ? (Array.from(new Set(targets.map((f) => f.condition))) as ConditionId[])
    : (["default"] as ConditionId[]);

  const viewports: Viewport[] = [];
  if (targets.length) {
    for (const target of targets) {
      for (const width of target.viewportWidths) {
        if (viewports.some((v) => v.width === width)) continue;
        viewports.push({ width, height: target.atViewport.height, dpr: 1, label: `w${width}` });
      }
    }
  }
  if (viewports.length === 0) {
    for (const vp of session.viewports) viewports.push({ width: vp.width, height: vp.height, dpr: 1, label: vp.label });
  }
  viewports.sort((a, b) => a.width - b.width);

  const applyMode: Mode = options.mode ?? "fast";

  let applied: AppliedPatch[] = [];
  let recorded = false;

  const run = await runAudit(cfg, {
    url: options.url ?? session.url,
    engine: session.engine,
    mode: applyMode,
    conditions,
    viewports,
    maxFindings: 500,
    transform: async (page: Page) => {
      const specs = options.patches.map((p) => ({ selector: p.selector, props: Object.keys(p.declarations) }));
      const before = await page.evaluate(readComputed, specs).catch(() => [] as ComputedSnapshot[]);
      const written = await page.evaluate(writeInline, options.patches).catch(() => []);
      await page
        .evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
        .catch(() => {});
      const after = await page.evaluate(readComputed, specs).catch(() => [] as ComputedSnapshot[]);

      if (recorded) return;
      recorded = true;

      applied = options.patches.map((patch) => {
        const beforeSnapshot = before.find((b) => b.selector === patch.selector);
        const afterSnapshot = after.find((a) => a.selector === patch.selector);
        const write = written.find((w) => w.selector === patch.selector);
        const declarations: DeclarationEffect[] = Object.keys(patch.declarations).map((property) => {
          const beforeValue = beforeSnapshot?.values[property] ?? "";
          const afterValue = afterSnapshot?.values[property] ?? "";
          return {
            property,
            requested: patch.declarations[property],
            before: beforeValue,
            after: afterValue,
            changed: beforeValue !== afterValue,
          };
        });
        return { selector: patch.selector, matched: write?.matched ?? afterSnapshot?.matched ?? 0, declarations };
      });
    },
  });

  onSession?.(run);

  const beforeKeys = new Set(session.findings.map((f) => findingKey(f)));
  const afterKeys = new Set(run.findings.map((f) => findingKey(f)));

  const targetResults = targets.map((target) => {
    const key = findingKey(target);
    let status: "fixed" | "still-present" | "not-observed-before" = "fixed";
    if (afterKeys.has(key)) status = "still-present";
    else if (!beforeKeys.has(key)) status = "not-observed-before";
    return { id: target.id, rule: target.rule, selector: target.element.selector, status };
  });

  const regressions = run.findings
    .filter((f) => !beforeKeys.has(findingKey(f)))
    .map((f) => ({ id: f.id, rule: f.rule, selector: f.element.selector, severity: f.severity }));

  const effective =
    applied.length > 0 &&
    applied.every((patch) => patch.matched > 0) &&
    applied.some((patch) => patch.declarations.some((d) => d.changed));

  const inert = applied.flatMap((p) =>
    p.matched === 0
      ? [`"${p.selector}" matched 0 elements`]
      : p.declarations.filter((d) => !d.changed).map((d) => `${p.selector} { ${d.property} } did not change the computed value`),
  );

  const fixed = targetResults.filter((t) => t.status === "fixed").length;
  const still = targetResults.filter((t) => t.status === "still-present").length;

  const note = [
    `Applied ${options.patches.length} patch(es) at ${viewports.map((v) => `${v.width}px`).join(", ")} on ${session.engine}.`,
    fixed > 0 ? `${fixed} target observation(s) no longer reproduced.` : "",
    still > 0 ? `${still} still reproduced.` : "",
    regressions.length > 0 ? `${regressions.length} new observation(s) appeared — check whether they are collateral.` : "No new observations.",
    inert.length > 0
      ? `WARNING: ${inert.length} declaration(s) had no effect, so a "fixed" verdict may be misleading: ${inert.slice(0, 3).join("; ")}.`
      : "",
    "This changed one throwaway page. Nothing was written to disk.",
  ]
    .filter(Boolean)
    .join(" ");

  return {
    url: run.url,
    engine: session.engine,
    applied,
    effective,
    target: targetResults,
    regressions,
    after: {
      sessionId: run.sessionId,
      findings: run.findings.length,
      viewports: run.viewports.map((v) => `${v.width}x${v.height}`),
    },
    baselineMode: session.mode,
    applyMode,
    note,
  };
}
