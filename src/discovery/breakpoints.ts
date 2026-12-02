import type { Page } from "playwright-core";
import type { Viewport } from "../types.js";

const WIDTH_RE = /(?<!device-)(?:min-|max-)?width\s*:\s*([\d.]+)px/g;

export interface BreakpointResult {
  /** Raw widths found in the project's CSS. */
  derived: number[];
  source: "css" | "fallback";
}

function extractWidths(text: string): number[] {
  const out: number[] = [];
  let m: RegExpExecArray | null;
  WIDTH_RE.lastIndex = 0;
  while ((m = WIDTH_RE.exec(text)) !== null) {
    const v = Math.round(parseFloat(m[1]));
    if (Number.isFinite(v) && v >= 240 && v <= 3840) out.push(v);
  }
  return Array.from(new Set(out)).sort((a, b) => a - b);
}

/** In-page fallback for when CDP is unavailable. Cannot read cross-origin sheets. */
function scanCssomWidths(): number[] {
  const out: number[] = [];
  const re = /(?:min-|max-)?width\s*:\s*([\d.]+)px/g;
  const walk = (rules: CSSRuleList): void => {
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i] as any;
      if (rule.media && rule.media.mediaText) {
        let m: RegExpExecArray | null;
        re.lastIndex = 0;
        while ((m = re.exec(rule.media.mediaText)) !== null) {
          const v = Math.round(parseFloat(m[1]));
          if (Number.isFinite(v)) out.push(v);
        }
      }
      if (rule.cssRules) walk(rule.cssRules as CSSRuleList);
    }
  };
  const sheets = Array.from(document.styleSheets);
  for (const sheet of sheets) {
    try {
      if (sheet.cssRules) walk(sheet.cssRules);
    } catch {
      /* cross-origin sheet: CSSOM is blocked, CDP is not */
    }
  }
  return out;
}

/**
 * Breakpoints are derived from the project, not invented.
 *
 * Bugs live at `bp-1`, `bp` and `bp+1` — the exact pixels where a media query
 * flips. Testing a fixed list of device sizes misses them; deriving the list
 * keeps the matrix finite AND relevant.
 */
export async function discoverBreakpoints(page: Page): Promise<BreakpointResult> {
  let derived: number[] = [];
  let cdp: any = null;
  try {
    cdp = await page.context().newCDPSession(page);
    await cdp.send("DOM.enable", {}).catch(() => {});
    await cdp.send("CSS.enable", {}).catch(() => {});
    const res = await cdp.send("CSS.getMediaQueries", {});
    derived = extractWidths(JSON.stringify(res));
  } catch {
    derived = [];
  } finally {
    if (cdp) await cdp.detach().catch(() => {});
  }

  if (derived.length === 0) {
    const fromCssom = await page.evaluate(scanCssomWidths).catch(() => [] as number[]);
    derived = Array.from(new Set(fromCssom.filter((v) => v >= 240 && v <= 3840))).sort((a, b) => a - b);
  }

  if (derived.length === 0) return { derived: [], source: "fallback" };
  return { derived, source: "css" };
}

/**
 * Turn raw breakpoints into a bounded viewport matrix.
 * Each breakpoint contributes bp-1 / bp / bp+1.
 */
export function buildViewports(
  widths: number[],
  max: number,
  height = 900,
  dpr = 1,
): Viewport[] {
  const set = new Set<number>();
  for (const w of widths) {
    for (const delta of [-1, 0, 1]) {
      const v = Math.round(w) + delta;
      if (v >= 320 && v <= 2560) set.add(v);
    }
  }
  for (const d of [375, 768, 1440]) set.add(d);

  let list = Array.from(set).sort((a, b) => a - b);
  if (list.length > max && max >= 2) {
    const picked: number[] = [list[0], list[list.length - 1]];
    for (let i = 0; i < max; i++) {
      const idx = Math.round((i * (list.length - 1)) / (max - 1));
      const v = list[idx];
      if (!picked.includes(v)) picked.push(v);
    }
    list = picked.sort((a, b) => a - b).slice(0, max);
  }

  return list.map((w) => ({ width: w, height, dpr, label: `w${w}` }));
}
