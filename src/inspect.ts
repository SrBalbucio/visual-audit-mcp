import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Config, EngineId } from "./types.js";
import { openPage } from "./driver/session.js";
import { waitQuiet } from "./driver/determinism.js";
import { resolveUrl } from "./audit.js";
import { hitsForElement, scanSources, tokensForElement, type SourceHit } from "./source-scan.js";
import { loadSourceMap, originalPositionFor } from "./source-map.js";

/**
 * "Why does this element look like this?"
 *
 * The audit answers WHAT looked wrong. This answers WHY, with the cascade:
 * every matching rule, where it lives (file:line in the project), and what it
 * declares. It deliberately does NOT resolve which rule wins — that is
 * judgement, and the model is better at it when given the evidence.
 *
 * Chromium gets the real thing over CDP (with source locations). WebKit and
 * Firefox have no CDP, so there is a CSSOM fallback: same selectors and
 * declarations, no line numbers. Degrading honestly beats failing.
 */

export interface InspectOptions {
  url: string;
  selector: string;
  properties?: string[];
  viewport?: { width: number; height: number };
  engine?: EngineId;
  /** Project root for class/id/component source attribution. */
  projectRoot?: string;
}

interface Declaration {
  property: string;
  value: string;
  important: boolean;
  valid: boolean;
}

interface MatchedRule {
  selector: string;
  origin: string;
  source: { file: string; line: number; column: number } | null;
  /** Generated stylesheet location when a source map remapped `source`. */
  generatedSource?: { file: string; line: number; column: number } | null;
  sourceMap?: boolean;
  matchedSelectors: string[];
  declarations: Declaration[];
}

const DEFAULT_PROPERTIES = [
  "display", "position", "top", "right", "bottom", "left", "z-index",
  "width", "height", "min-width", "max-width", "min-height", "max-height",
  "margin-top", "margin-right", "margin-bottom", "margin-left",
  "padding-top", "padding-right", "padding-bottom", "padding-left",
  "box-sizing", "overflow-x", "overflow-y", "flex-direction", "flex-wrap",
  "align-items", "justify-content", "gap", "grid-template-columns",
  "color", "background-color", "background-image", "opacity", "visibility",
  "border-top-width", "border-right-width", "border-bottom-width", "border-left-width",
  "border-style", "border-radius", "box-shadow", "outline-style",
  "font-size", "font-weight", "font-family", "line-height", "white-space",
  "text-overflow", "transform", "clip-path", "text-align", "aspect-ratio",
];

export interface InspectResult {
  url: string;
  selector: string;
  engine: EngineId;
  found: boolean;
  note: string;
  element: {
    tag: string;
    id: string | null;
    classes: string[];
    testId: string | null;
    component: string | null;
    source: { file: string; line: number; column?: number } | null;
    text: string | null;
    bbox: { x: number; y: number; width: number; height: number };
    scrollWidth: number;
    clientWidth: number;
    scrollHeight: number;
    clientHeight: number;
  } | null;
  computed: Record<string, string>;
  inlineStyle: string | null;
  matched: MatchedRule[];
  ancestors: Array<{ selector: string; color: string; backgroundColor: string; fontSize: string }>;
  /** Candidate usage sites for this element's classes/id/test-id/component. */
  usage: SourceHit[];
  usageNote: string;
  matchedTotal: number;
  truncated: boolean;
  hint: string;
}

/** CSSOM fallback: no source locations, but the same rules and declarations. */
function collectByCssom(selector: string): { matched: MatchedRule[]; inlineStyle: string | null } | null {  const el = document.querySelector(selector);
  if (!el) return null;

  const parseDeclarations = (cssText: string): Declaration[] => {
    const out: Declaration[] = [];
    const parts = cssText.split(";");
    for (const part of parts) {
      const idx = part.indexOf(":");
      if (idx === -1) continue;
      const property = part.slice(0, idx).trim();
      let value = part.slice(idx + 1).trim();
      if (!property || !value) continue;
      let important = false;
      if (/!important\s*$/i.test(value)) {
        important = true;
        value = value.replace(/!important\s*$/i, "").trim();
      }
      out.push({ property, value, important, valid: true });
    }
    return out;
  };

  const matched: MatchedRule[] = [];
  const walk = (rules: CSSRuleList, sheet: CSSStyleSheet): void => {
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i] as any;
      if (typeof rule.selectorText === "string" && rule.style) {
        try {
          if (el.matches(rule.selectorText)) {
            matched.push({
              selector: rule.selectorText,
              origin: sheet.href ? "regular" : "style-element",
              source: null,
              matchedSelectors: [rule.selectorText],
              declarations: parseDeclarations(rule.style.cssText),
            });
          }
        } catch {
          /* invalid selector: ignore */
        }
      }
      if (rule.cssRules) walk(rule.cssRules as CSSRuleList, sheet);
    }
  };

  const sheets = Array.from(document.styleSheets);
  for (const sheet of sheets) {
    try {
      if (sheet.cssRules) walk(sheet.cssRules, sheet);
    } catch {
      /* cross-origin: unreadable without CDP */
    }
  }

  return { matched, inlineStyle: (el as HTMLElement).style?.cssText || null };
}

interface SheetInfo {
  sourceURL: string;
  sourceMapURL: string;
  isInline: boolean;
}

function displaySource(url: string, projectRoot?: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "file:") return fileURLToPath(parsed);
    if (projectRoot && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
      const relative = decodeURIComponent(parsed.pathname).replace(/^\/+/, "");
      const candidate = path.resolve(projectRoot, relative);
      const rootPath = path.resolve(projectRoot);
      if ((candidate === rootPath || candidate.startsWith(rootPath + path.sep)) && fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return url;
  } catch {
    return url;
  }
}

async function resolveCssSource(
  client: any,
  styleSheetId: string,
  info: SheetInfo,
  range: { startLine?: number; startColumn?: number } | undefined,
  pageUrl: string,
  projectRoot: string | undefined,
  mapUrlCache: Map<string, string | null>,
): Promise<{ file: string; line: number; column: number } | null> {
  if (!range) return null;

  let mapUrl = info.sourceMapURL;
  if (!mapUrl) {
    if (mapUrlCache.has(styleSheetId)) {
      mapUrl = mapUrlCache.get(styleSheetId) ?? "";
    } else {
      const text = await client.send("CSS.getStyleSheetText", { styleSheetId }).catch(() => null);
      const match = text?.text ? String(text.text).match(/\/\*[#@]\s*sourceMappingURL=([^*\s]+)\s*\*\//) : null;
      mapUrl = match ? match[1].trim() : "";
      mapUrlCache.set(styleSheetId, mapUrl || null);
    }
  }
  if (!mapUrl) return null;

  const base = info.sourceURL || (info.isInline ? pageUrl : "");
  let absolute: string;
  try {
    absolute = new URL(mapUrl, base || pageUrl).href;
  } catch {
    return null;
  }

  const map = await loadSourceMap(absolute);
  if (!map) return null;
  const original = originalPositionFor(map, range.startLine ?? 0, range.startColumn ?? 0);
  if (!original) return null;
  return { file: displaySource(original.source, projectRoot), line: original.line, column: original.column };
}

export async function inspectElement(cfg: Config, options: InspectOptions): Promise<InspectResult> {
  const url = resolveUrl(options.url, cfg.baseUrl);
  const viewport = options.viewport ?? { width: 1440, height: 900 };
  const properties = options.properties && options.properties.length ? options.properties : DEFAULT_PROPERTIES;
  const engine: EngineId = options.engine ?? cfg.browser.engine;

  const opened = await openPage(cfg, { ...viewport, dpr: 1, label: "inspect" }, engine);
  const page = opened.page;
  let client: any = null;

  const base: InspectResult = {
    url,
    selector: options.selector,
    engine,
    found: false,
    note: "",
    element: null,
    computed: {},
    inlineStyle: null,
    matched: [],
    ancestors: [],
    usage: [],
    usageNote: "",
    matchedTotal: 0,
    truncated: false,
    hint: "",
  };

  try {
    await page.goto(url, { waitUntil: "load", timeout: cfg.timeoutMs });
    await waitQuiet(page, cfg.timeoutMs);

    const handle = await page.$(options.selector);
    if (!handle) {
      return {
        ...base,
        note: `No element matched "${options.selector}" in ${engine}.`,
        hint:
          "The selector may be specific to another viewport or engine, or the content renders after hydration. " +
          "Run visual_audit on this engine and reuse the selector from a finding.",
      };
    }

    const detail = await handle.evaluate((el: Element, props: string[]) => {
      const node = el as HTMLElement;
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const computed: Record<string, string> = {};
      for (const prop of props) {
        const value = style.getPropertyValue(prop);
        if (value) computed[prop] = value;
      }

      const ancestors: Array<{ selector: string; color: string; backgroundColor: string; fontSize: string }> = [];
      let current: Element | null = el.parentElement;
      let depth = 0;
      while (current && depth < 6) {
        const cs = window.getComputedStyle(current);
        const cls = typeof current.className === "string" ? current.className.split(/\s+/).filter(Boolean)[0] : "";
        ancestors.push({
          selector: current.tagName.toLowerCase() + (current.id ? "#" + current.id : "") + (cls ? "." + cls : ""),
          color: cs.color,
          backgroundColor: cs.backgroundColor,
          fontSize: cs.fontSize,
        });
        current = current.parentElement;
        depth += 1;
      }

      const anyEl = el as any;
      const fiberKey = Object.keys(anyEl).find(
        (key) => key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$"),
      );
      let component: string | null = null;
      let source: { file: string; line: number; column?: number } | null = null;
      if (fiberKey) {
        let fiber = anyEl[fiberKey];
        let guard = 0;
        while (fiber && guard++ < 60) {
          const type = fiber.type;
          if (!component && type) {
            if (typeof type === "function") {
              component = type.displayName || type.name || null;
            } else if (typeof type === "object") {
              const inner = type.render || type.type;
              if (typeof inner === "function") component = inner.displayName || inner.name || null;
              else if (type.displayName) component = type.displayName;
            }
          }
          const debug = fiber._debugSource;
          if (!source && debug && debug.fileName) {
            source = { file: String(debug.fileName), line: Number(debug.lineNumber) || 0 };
            if (debug.columnNumber != null) source.column = Number(debug.columnNumber);
          }
          if (component && source) break;
          fiber = fiber.return;
        }
        if (component === "ForwardRef" || component === "Memo") component = null;
      }

      return {
        tag: el.tagName.toLowerCase(),
        id: el.id || null,
        classes: typeof el.className === "string" ? el.className.split(/\s+/).filter(Boolean).slice(0, 8) : [],
        testId: el.getAttribute("data-testid") || el.getAttribute("data-test-id") || null,
        component,
        source,
        text: (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 160) || null,
        bbox: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
        scrollWidth: node.scrollWidth ?? 0,
        clientWidth: node.clientWidth ?? 0,
        scrollHeight: node.scrollHeight ?? 0,
        clientHeight: node.clientHeight ?? 0,
        computed,
        ancestors,
      };
    }, properties);

    const element = {
      tag: detail.tag,
      id: detail.id,
      classes: detail.classes,
      testId: detail.testId,
      component: detail.component,
      source: detail.source,
      text: detail.text,
      bbox: detail.bbox,
      scrollWidth: detail.scrollWidth,
      clientWidth: detail.clientWidth,
      scrollHeight: detail.scrollHeight,
      clientHeight: detail.clientHeight,
    };

    const projectRoot = options.projectRoot ?? process.cwd();
    const usageScan = scanSources(projectRoot, tokensForElement(element));
    const usage = hitsForElement(element, usageScan.hits);
    const usageNote =
      (usage.length > 0
        ? "Usage candidates found by scanning the project source for this element's classes/id/test-id/component; they are not guaranteed to be the exact JSX line."
        : "No source token for this element was found in the project. The component may be generated, bundled, or outside projectRoot.") +
      (usageScan.truncated ? " The source scan hit its file budget; results may be incomplete." : "");

    if (engine !== "chromium") {
      const raw = await page.evaluate(collectByCssom as any, options.selector).catch(() => null);
      const fallback = raw as { matched: MatchedRule[]; inlineStyle: string | null } | null;
      const matched = ((fallback?.matched ?? []) as MatchedRule[]).slice(0, 40);
      return {
        ...base,
        found: true,
        element,
        computed: detail.computed,
        inlineStyle: fallback?.inlineStyle ?? null,
        matched,
        ancestors: detail.ancestors,
        usage,
        usageNote,
        matchedTotal: fallback?.matched.length ?? 0,
        truncated: (fallback?.matched.length ?? 0) > 40,
        note:
          `${engine} has no CDP, so rules were collected from the CSSOM: selectors and declarations are accurate, ` +
          `but source line numbers, CSS source maps and cross-origin stylesheets are unavailable. Run with ` +
          `engine:"chromium" for file:line. Usage candidates still come from the project scan.`,
        hint:
          "If the computed value is not what you expect, look for a higher-specificity selector, a later source order, " +
          "or an !important declaration. Remember some of the cascade (UA styles, cross-origin sheets) may be missing here.",
      };
    }

    client = await page.context().newCDPSession(page);
    const sheetInfo = new Map<string, SheetInfo>();
    client.on("CSS.styleSheetAdded", (event: any) => {
      const header = event?.header;
      if (header?.styleSheetId) {
        sheetInfo.set(header.styleSheetId, {
          sourceURL: header.sourceURL || "",
          sourceMapURL: header.sourceMapURL || "",
          isInline: Boolean(header.isInline),
        });
      }
    });
    await client.send("DOM.enable", {});
    await client.send("CSS.enable", {});

    const doc = await client.send("DOM.getDocument", { depth: 0 });
    const found = await client.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: options.selector });

    let matched: MatchedRule[] = [];
    let inlineStyle: string | null = null;
    let matchedTotal = 0;

    if (found.nodeId) {
      const styles = await client.send("CSS.getMatchedStylesForNode", { nodeId: found.nodeId }).catch(() => null);
      if (styles) {
        inlineStyle = (styles.inlineStyle?.cssText as string | undefined) ?? null;
        const raw = (styles.matchedCSSRules ?? []) as any[];
        matchedTotal = raw.length;
        const sliced = raw.slice(0, 40);

        matched = sliced.map((entry) => {
          const rule = entry.rule ?? {};
          const styleSheetId: string | undefined = rule.styleSheetId;
          const info = styleSheetId ? sheetInfo.get(styleSheetId) : undefined;
          const file = info?.sourceURL ?? "";
          const range = rule.style?.range;
          const source =
            file && range ? { file, line: (range.startLine ?? 0) + 1, column: (range.startColumn ?? 0) + 1 } : null;

          const declarations: Declaration[] = ((rule.style?.cssProperties ?? []) as any[])
            .filter((p) => !p.implicit)
            .slice(0, 30)
            .map((p) => ({
              property: p.name,
              value: p.value,
              important: Boolean(p.important),
              valid: p.parsedOk !== false,
            }));

          const selectors: Array<{ text: string }> = rule.selectorList?.selectors ?? [];
          const matchedSelectors: string[] = (entry.matchingSelectors ?? [])
            .map((index: number) => selectors[index]?.text)
            .filter(Boolean);

          return {
            selector: rule.selectorList?.text ?? "",
            origin: rule.origin ?? "regular",
            source,
            matchedSelectors,
            declarations,
          };
        });

        // CSS source maps: the CDP header often carries sourceMapURL. Map the
        // generated rule position back to the original stylesheet when possible.
        const mapUrlCache = new Map<string, string | null>();
        for (let i = 0; i < sliced.length; i++) {
          const rule = sliced[i].rule ?? {};
          const styleSheetId: string | undefined = rule.styleSheetId;
          if (!styleSheetId) continue;
          const info = sheetInfo.get(styleSheetId);
          if (!info) continue;
          const original = await resolveCssSource(
            client,
            styleSheetId,
            info,
            rule.style?.range,
            url,
            options.projectRoot,
            mapUrlCache,
          );
          if (!original) continue;
          matched[i].generatedSource = matched[i].source;
          matched[i].source = original;
          matched[i].sourceMap = true;
        }
      }
    }

    return {
      ...base,
      found: true,
      element,
      computed: detail.computed,
      inlineStyle,
      matched: matched.sort((a, b) => (a.origin === "user-agent" ? 1 : 0) - (b.origin === "user-agent" ? 1 : 0)),
      ancestors: detail.ancestors,
      usage,
      usageNote,
      matchedTotal,
      truncated: matchedTotal > 40,
      note:
        "These are the rules that match. Which one wins is not decided here: check specificity, order and !important yourself. " +
        "sourceMap:true marks a rule remapped to its original stylesheet; generatedSource keeps the served CSS location. " +
        "usage lists candidate project sites for the element's classes/id/test-id/component.",
      hint:
        "If the computed value is not what you expect, look for a rule with a higher-specificity selector, a later " +
        "source order, or an !important declaration. If it is inherited, check the ancestors chain.",
    };
  } finally {
    if (client) await client.detach().catch(() => {});
    await opened.close().catch(() => {});
  }
}
