import type { Config } from "./types.js";
import { openPage } from "./driver/session.js";
import { waitQuiet } from "./driver/determinism.js";
import { resolveUrl } from "./audit.js";

/**
 * "Why does this element look like this?"
 *
 * The audit answers WHAT looked wrong. This answers WHY, with the cascade:
 * every matching rule, where it lives (file:line in the project), and what it
 * declares. It deliberately does NOT resolve which rule wins — that is
 * judgement, and the model is better at it when given the evidence.
 */

export interface InspectOptions {
  url: string;
  selector: string;
  properties?: string[];
  viewport?: { width: number; height: number };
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
  "font-size", "font-weight", "line-height", "white-space", "text-overflow",
  "transform", "clip-path", "text-align",
];

export interface InspectResult {
  url: string;
  selector: string;
  found: boolean;
  note: string;
  element: {
    tag: string;
    id: string | null;
    classes: string[];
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
  matchedTotal: number;
  truncated: boolean;
  hint: string;
}

export async function inspectElement(cfg: Config, options: InspectOptions): Promise<InspectResult> {
  const url = resolveUrl(options.url, cfg.baseUrl);
  const viewport = options.viewport ?? { width: 1440, height: 900 };
  const properties = options.properties && options.properties.length ? options.properties : DEFAULT_PROPERTIES;

  const opened = await openPage(cfg, { ...viewport, dpr: 1, label: "inspect" });
  const page = opened.page;
  let client: any = null;

  const empty: InspectResult = {
    url,
    selector: options.selector,
    found: false,
    note: "",
    element: null,
    computed: {},
    inlineStyle: null,
    matched: [],
    ancestors: [],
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
        ...empty,
        note: `No element matched "${options.selector}".`,
        hint: "The selector may be specific to another viewport, or the content renders after hydration. Try a simpler selector, or run visual_audit first and reuse the selector from a finding.",
      };
    }

    client = await page.context().newCDPSession(page);
    const sheetUrls = new Map<string, string>();
    client.on("CSS.styleSheetAdded", (event: any) => {
      const header = event?.header;
      if (header?.styleSheetId) sheetUrls.set(header.styleSheetId, header.sourceURL || "");
    });

    await client.send("DOM.enable", {});
    await client.send("CSS.enable", {});

    const doc = await client.send("DOM.getDocument", { depth: 0 });
    const found = await client.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: options.selector });

    let matched: MatchedRule[] = [];
    let inlineStyle: string | null = null;
    let matchedTotal = 0;

    if (found.nodeId) {
      const styles = await client
        .send("CSS.getMatchedStylesForNode", { nodeId: found.nodeId })
        .catch(() => null);

      if (styles) {
        inlineStyle = (styles.inlineStyle?.cssText as string | undefined) ?? null;
        const raw = (styles.matchedCSSRules ?? []) as any[];
        matchedTotal = raw.length;

        matched = raw.slice(0, 40).map((entry) => {
          const rule = entry.rule ?? {};
          const styleSheetId: string | undefined = rule.styleSheetId;
          const file = styleSheetId ? sheetUrls.get(styleSheetId) ?? "" : "";
          const range = rule.style?.range;
          const source =
            file && range
              ? { file, line: (range.startLine ?? 0) + 1, column: (range.startColumn ?? 0) + 1 }
              : null;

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
      }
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

      return {
        tag: el.tagName.toLowerCase(),
        id: el.id || null,
        classes: typeof el.className === "string" ? el.className.split(/\s+/).filter(Boolean).slice(0, 8) : [],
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

    return {
      url,
      selector: options.selector,
      found: true,
      note: "These are the rules that match. Which one wins is not decided here: check specificity, order and !important yourself.",
      element: {
        tag: detail.tag,
        id: detail.id,
        classes: detail.classes,
        text: detail.text,
        bbox: detail.bbox,
        scrollWidth: detail.scrollWidth,
        clientWidth: detail.clientWidth,
        scrollHeight: detail.scrollHeight,
        clientHeight: detail.clientHeight,
      },
      computed: detail.computed,
      inlineStyle,
      matched: matched.sort((a, b) => {
        // inline/user rules first, user-agent last: agent styles are rarely the answer
        const rank = (origin: string): number => (origin === "user-agent" ? 2 : 0);
        return rank(a.origin) - rank(b.origin);
      }),
      ancestors: detail.ancestors,
      matchedTotal,
      truncated: matchedTotal > 40,
      hint:
        "If the computed value is not what you expect, look for a rule with a higher-specificity selector, a later " +
        "source order, or an !important declaration. If it is inherited, check the ancestors chain.",
    };
  } finally {
    if (client) await client.detach().catch(() => {});
    await opened.close().catch(() => {});
  }
}
