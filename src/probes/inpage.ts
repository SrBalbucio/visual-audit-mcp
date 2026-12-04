/**
 * The in-page collector.
 *
 * IMPORTANT: this function is serialised and executed inside the page by
 * Playwright. It must be completely self-contained — no imports at runtime,
 * no references to module scope, no closures. Types are erased at build time
 * so type-only imports are safe.
 *
 * Design rule: a probe reports a CONDITION with evidence. It never decides
 * whether the condition is intended. `confidence` is confidence that the
 * measurement is correct, not that the thing is a bug.
 */

import type { RawFinding, ElementRef, Bbox, Severity, SuppressionHit, LayoutItem } from "../types.js";

export interface CollectorOptions {
  maxElements: number;
  includeInfo: boolean;
  /** null = every rule allowed in this condition */
  rules: string[] | null;
  /** Rendering condition being measured. Some rules only exist here. */
  condition: string;
  /**
   * Re-audit only these CSS subtrees. Undefined/empty means the whole page.
   * The scope roots also pull in their parent and direct siblings so boundary
   * interactions (overlap, off-screen) are still observable.
   */
  scopes?: string[];
  /** Capture a per-element layout fingerprint for cross-engine comparison. */
  captureLayout?: boolean;
}

export interface CollectorOutput {
  findings: RawFinding[];
  /** Present only when captureLayout was requested. */
  layout?: LayoutItem[];
  meta: {
    elementsScanned: number;
    /** Total body elements, independent of scopes: used for page health. */
    totalElements: number;
    /** Each requested scope and how many elements it matched. */
    scopes: Array<{ selector: string; matched: number }>;
    durationMs: number;
    viewportWidth: number;
    viewportHeight: number;
    docScrollWidth: number;
    docClientWidth: number;
    /** Visible text length: ~0 means the app did not mount. */
    textLength: number;
    stylesheets: number;
  };
}

export async function collectInPage(options: CollectorOptions): Promise<CollectorOutput> {
  const started = Date.now();
  const MAX = options.maxElements || 4000;
  const wanted = (rule: string): boolean =>
    options.rules === null ? true : options.rules.indexOf(rule) !== -1;
  const out: RawFinding[] = [];

  const SKIP_TAGS = new Set([
    "script", "style", "link", "meta", "head", "title", "template", "br",
    // Never laid out as boxes: reporting them as zero-size is a structural
    // false positive, not an observation.
    "option", "optgroup", "datalist", "area", "map", "col", "colgroup",
    "source", "track", "param", "noscript", "svg", "path", "circle", "rect",
    "line", "polyline", "polygon", "g", "defs", "use", "symbol", "clippath",
    "lineargradient", "radialgradient", "stop", "text", "tspan",
  ]);
  const FORM_TAGS = new Set(["input", "select", "textarea", "option"]);
  const INTERACTIVE =
    "a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[tabindex]:not([tabindex='-1'])";

  // ---------- colour ----------

  interface RGBA { r: number; g: number; b: number; a: number }

  // Colours repeat constantly across a page, and the canvas fallback is the
  // only expensive path, so both are cached per string.
  const colorCache = new Map<string, RGBA | null>();
  let colorProbe: CanvasRenderingContext2D | null = null;

  const parseColorFallback = (value: string): RGBA | null => {
    // The engine already knows how to turn any CSS colour it supports
    // (oklch, display-p3, color-mix, ...) into sRGB. Paint one pixel and read
    // it back instead of reimplementing every colour space here.
    try {
      if (typeof CSS !== "undefined" && typeof CSS.supports === "function" && !CSS.supports("color", value)) {
        return null;
      }
      if (!colorProbe) {
        const canvas = document.createElement("canvas");
        canvas.width = 1;
        canvas.height = 1;
        colorProbe = canvas.getContext("2d", { willReadFrequently: true });
        if (!colorProbe) return null;
      }
      colorProbe.clearRect(0, 0, 1, 1);
      colorProbe.fillStyle = value;
      colorProbe.fillRect(0, 0, 1, 1);
      const data = colorProbe.getImageData(0, 0, 1, 1).data;
      return {
        r: data[0],
        g: data[1],
        b: data[2],
        a: Math.round((data[3] / 255) * 1000) / 1000,
      };
    } catch {
      return null;
    }
  };

  const parseColor = (input: string | null | undefined): RGBA | null => {
    if (!input) return null;
    const s = String(input).trim().toLowerCase();
    const cached = colorCache.get(s);
    if (cached !== undefined) return cached;

    let parsed: RGBA | null = null;
    if (s === "transparent") {
      parsed = { r: 0, g: 0, b: 0, a: 0 };
    } else {
      const m = s.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.%]+))?\s*\)$/);
      if (m) {
        const a = m[4] === undefined ? 1 : (m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4]));
        parsed = { r: +m[1], g: +m[2], b: +m[3], a };
      } else {
        const c = s.match(/^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)$/);
        if (c) {
          parsed = {
            r: Math.round(parseFloat(c[1]) * 255),
            g: Math.round(parseFloat(c[2]) * 255),
            b: Math.round(parseFloat(c[3]) * 255),
            a: c[4] === undefined ? 1 : parseFloat(c[4]),
          };
        } else {
          const hex = s.match(/^#([0-9a-f]{3,8})$/);
          if (hex) {
            const h = hex[1];
            const expand = (x: string): number => parseInt(x.length === 1 ? x + x : x, 16);
            if (h.length === 3 || h.length === 4) {
              parsed = { r: expand(h[0]), g: expand(h[1]), b: expand(h[2]), a: h.length === 4 ? expand(h[3]) / 255 : 1 };
            } else if (h.length === 6 || h.length === 8) {
              parsed = {
                r: parseInt(h.slice(0, 2), 16),
                g: parseInt(h.slice(2, 4), 16),
                b: parseInt(h.slice(4, 6), 16),
                a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
              };
            }
          }
        }
      }
    }

    if (!parsed) parsed = parseColorFallback(s);
    colorCache.set(s, parsed);
    return parsed;
  };

  const channel = (v: number): number => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  const luminance = (c: RGBA): number => 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
  const contrast = (a: RGBA, b: RGBA): number => {
    const l1 = luminance(a);
    const l2 = luminance(b);
    const hi = Math.max(l1, l2);
    const lo = Math.min(l1, l2);
    return (hi + 0.05) / (lo + 0.05);
  };
  const composite = (top: RGBA, under: RGBA): RGBA => {
    const a = top.a + under.a * (1 - top.a);
    if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
    return {
      r: Math.round((top.r * top.a + under.r * under.a * (1 - top.a)) / a),
      g: Math.round((top.g * top.a + under.g * under.a * (1 - top.a)) / a),
      b: Math.round((top.b * top.a + under.b * under.a * (1 - top.a)) / a),
      a,
    };
  };
  const fmt = (c: RGBA): string =>
    `rgba(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)}, ${Math.round(c.a * 100) / 100})`;

  // ---------- text ----------

  const ownText = (el: Element): string => {
    let text = "";
    for (let i = 0; i < el.childNodes.length; i++) {
      const n = el.childNodes[i];
      if (n.nodeType === 3) text += n.nodeValue || "";
    }
    return text.replace(/\s+/g, " ").trim();
  };

  const descendantsHaveText = (el: Element): boolean => {
    const t = (el.textContent || "").replace(/\s+/g, " ").trim();
    return t.length > 0;
  };

  // ---------- suppression attributes ----------

  const parseSuppression = (raw: string): { rules: string[]; why: string | null; until: string | null } => {
    const parts = raw.split(";");
    const head = (parts[0] || "").trim();
    const rules = head === "" || head === "*"
      ? ["*"]
      : head.split(",").map((r) => r.trim()).filter(Boolean);
    let why: string | null = null;
    let until: string | null = null;
    for (let i = 1; i < parts.length; i++) {
      const kv = parts[i];
      const eq = kv.indexOf("=");
      if (eq === -1) continue;
      const k = kv.slice(0, eq).trim();
      const v = kv.slice(eq + 1).trim();
      if (k === "why") why = v;
      if (k === "until") until = v;
    }
    return { rules: rules.length ? rules : ["*"], why, until };
  };

  const readSuppressions = (el: Element): SuppressionHit[] => {
    const hits: SuppressionHit[] = [];
    let cur: Element | null = el;
    let depth = 0;
    while (cur && depth < 8) {
      const pairs: Array<[string, "ignore" | "expected"]> = [
        ["data-visual-ok", "ignore"],
        ["data-visual-expect", "expected"],
      ];
      for (let p = 0; p < pairs.length; p++) {
        const attr = pairs[p][0];
        const mode = pairs[p][1];
        const v = cur.getAttribute(attr);
        if (v !== null && v !== "") {
          const parsed = parseSuppression(v);
          for (let r = 0; r < parsed.rules.length; r++) {
            hits.push({
              rule: parsed.rules[r],
              why: parsed.why,
              until: parsed.until,
              mode,
              origin: "attr",
              ref: `${attr}="${v}"`,
            });
          }
        }
      }
      cur = cur.parentElement;
      depth++;
    }
    return hits;
  };

  // ---------- geometry ----------

  const rectOf = (el: Element): Bbox => {
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  };

  const intersects = (a: Bbox, b: Bbox): number => {
    const x = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
    const y = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
    return x * y;
  };

  const area = (b: Bbox): number => Math.max(0, b.width) * Math.max(0, b.height);

  // ---------- selectors ----------

  const selectorOf = (el: Element): string => {
    if (!el || el.nodeType !== 1) return "";
    const parts: string[] = [];
    let cur: Element | null = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 6) {
      if (cur.id) {
        try {
          if (document.querySelectorAll("#" + CSS_escape(cur.id)).length === 1) {
            parts.unshift("#" + CSS_escape(cur.id));
            break;
          }
        } catch { /* ignore */ }
      }
      const tid = cur.getAttribute("data-testid") || cur.getAttribute("data-test-id");
      if (tid) {
        parts.unshift(`[data-testid="${tid.replace(/"/g, '\\"')}"]`);
        break;
      }
      let seg = cur.tagName.toLowerCase();
      const parent: Element | null = cur.parentElement;
      if (parent) {
        let sameTag = 0;
        let index = 0;
        for (let i = 0; i < parent.children.length; i++) {
          const c: Element = parent.children[i];
          if (c.tagName === cur.tagName) {
            sameTag++;
            if (c === cur) index = sameTag;
          }
        }
        if (sameTag > 1) seg += `:nth-of-type(${index})`;
      }
      if (seg === "body" || seg === "html") {
        parts.unshift(seg);
        break;
      }
      parts.unshift(seg);
      cur = cur.parentElement;
      depth++;
    }
    return parts.join(" > ");
  };

  // CSS.escape is not always typed in older lib.dom; keep a local shim.
  const CSS_escape = (s: string): string => {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(s);
    return s.replace(/[^a-zA-Z0-9_-]/g, (m) => "\\" + m);
  };

  // ---------- react ----------

  const reactInfo = (el: Element): { component: string | null; source: ElementRef["source"] } => {
    let keys: string[] = [];
    try {
      keys = Object.keys(el as unknown as object);
    } catch {
      return { component: null, source: null };
    }
    let fiberKey: string | null = null;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k.indexOf("__reactFiber$") === 0 || k.indexOf("__reactInternalInstance$") === 0) {
        fiberKey = k;
        break;
      }
    }
    if (!fiberKey) return { component: null, source: null };

    let component: string | null = null;
    let source: ElementRef["source"] = null;
    let fiber: any = (el as any)[fiberKey];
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
      const dbg = fiber._debugSource;
      if (!source && dbg && dbg.fileName) {
        source = { file: String(dbg.fileName), line: Number(dbg.lineNumber) || 0 };
        if (dbg.columnNumber != null) source.column = Number(dbg.columnNumber);
      }
      if (component && source) break;
      fiber = fiber.return;
    }
    if (component === "ForwardRef" || component === "Memo") component = null;
    return { component, source };
  };

  const toRef = (el: Element): ElementRef => {
    const r = reactInfo(el);
    const cls = typeof el.className === "string"
      ? el.className.split(/\s+/).filter(Boolean)
      : [];
    const txt = ownText(el);
    return {
      selector: selectorOf(el),
      tag: el.tagName.toLowerCase(),
      id: el.id || null,
      classes: cls.slice(0, 6),
      testId: el.getAttribute("data-testid") || el.getAttribute("data-test-id") || null,
      component: r.component,
      source: r.source,
      text: txt ? txt.slice(0, 120) : null,
    };
  };

  // ---------- visibility ----------

  const styleCache = new Map<Element, CSSStyleDeclaration>();
  const styleOf = (el: Element): CSSStyleDeclaration => {
    let s = styleCache.get(el);
    if (!s) {
      s = window.getComputedStyle(el);
      styleCache.set(el, s);
    }
    return s;
  };

  const displayed = (el: Element): boolean => {
    let cur: Element | null = el;
    let depth = 0;
    while (cur && depth < 40) {
      const s = styleOf(cur);
      if (s.display === "none") return false;
      cur = cur.parentElement;
      depth++;
    }
    return true;
  };

  /**
   * Visible and actually painted. `display: none` is handled by `displayed`;
   * this adds `visibility` and the effective opacity of the ancestor chain.
   * Text that is not painted cannot be a contrast defect, only a geometry one.
   */
  const painted = (el: Element): boolean => {
    // `visibility` inherits, so the computed value already reflects an
    // ancestor's `hidden` — including a descendant that deliberately sets
    // `visibility: visible` back. Do not walk it.
    const own = styleOf(el);
    if (own.visibility === "hidden" || own.visibility === "collapse") return false;

    // `opacity` is multiplicative and an ancestor at 0 hides the whole subtree.
    let cur: Element | null = el;
    let depth = 0;
    while (cur && depth < 40) {
      const s = styleOf(cur);
      const opacity = parseFloat(s.opacity);
      if (!Number.isNaN(opacity) && opacity <= 0.01) return false;
      cur = cur.parentElement;
      depth++;
    }
    return true;
  };

  const effectiveBackground = (
    el: Element,
  ): { color: RGBA | null; complex: boolean; fromSelector: string } => {
    let cur: Element | null = el;
    let depth = 0;
    let complex = false;
    let fromSelector = "#canvas";
    let base: RGBA | null = null;
    // Nearest-to-farthest background layers. A translucent layer must be
    // composited over what is actually behind it, not over white: an 8% white
    // veil on a dark card is still a dark background.
    const layers: RGBA[] = [];

    while (cur && depth < 40) {
      const s = styleOf(cur);
      if (s.backgroundImage && s.backgroundImage !== "none") complex = true;
      if (cur.tagName === "IMG" || cur.tagName === "VIDEO" || cur.tagName === "CANVAS") complex = true;
      const bg = parseColor(s.backgroundColor);
      if (bg && bg.a > 0.02) {
        if (layers.length === 0) fromSelector = selectorOf(cur);
        layers.push(bg);
        if (bg.a >= 0.99) {
          base = bg;
          break;
        }
      } else if (!bg && s.backgroundColor && s.backgroundColor !== "transparent") {
        // An unparseable colour is not "no colour": we cannot know what is
        // painted, so the estimate must not claim certainty.
        complex = true;
      }
      cur = cur.parentElement;
      depth++;
    }

    let color: RGBA;
    if (base) {
      color = base;
    } else {
      const rootBg = parseColor(styleOf(document.documentElement).backgroundColor);
      color = rootBg && rootBg.a >= 0.99 ? rootBg : { r: 255, g: 255, b: 255, a: 1 };
      if (layers.length === 0 && rootBg && rootBg.a > 0.02) fromSelector = "html";
    }

    // Composite from the furthest layer up to the element. An opaque bottom
    // layer composites to itself, so the loop stays uniform.
    for (let i = layers.length - 1; i >= 0; i--) {
      color = composite(layers[i], color);
    }
    return { color, complex, fromSelector };
  };

  // ---------- emit ----------

  const emit = (
    rule: string,
    severity: Severity,
    confidence: number,
    el: Element,
    evidence: Record<string, unknown>,
    question: string,
  ): void => {
    if (!wanted(rule)) return;
    if (severity === "info" && !options.includeInfo) return;
    const hits = readSuppressions(el);
    // Pick the most specific matching suppression for this rule; the Node side
    // re-validates expiry and sidecar entries.
    let chosen: SuppressionHit | null = null;
    for (let i = 0; i < hits.length; i++) {
      const h = hits[i];
      if (h.rule === "*" || h.rule === rule) {
        if (!chosen || (h.rule === rule && chosen.rule === "*")) chosen = h;
      }
    }
    out.push({
      rule,
      severity,
      confidence: Math.round(confidence * 100) / 100,
      element: toRef(el),
      bbox: rectOf(el),
      evidence,
      question,
      suppression: chosen,
    });
  };

  // ---------- collect elements ----------

  const all = document.querySelectorAll("body *");
  const limit = Math.min(all.length, MAX);
  const scopeSelectors = (options.scopes ?? []).filter((selector) => Boolean(selector));
  const scopeInfo: Array<{ selector: string; matched: number }> = [];
  const scopeRoots: Element[] = [];
  for (let s = 0; s < scopeSelectors.length; s++) {
    const selector = scopeSelectors[s];
    let matches: Element[] = [];
    try {
      matches = Array.from(document.querySelectorAll(selector));
    } catch {
      matches = [];
    }
    scopeInfo.push({ selector, matched: matches.length });
    for (let m = 0; m < matches.length; m++) {
      if (scopeRoots.indexOf(matches[m]) === -1) scopeRoots.push(matches[m]);
    }
  }
  const scoped = scopeSelectors.length > 0;
  const allowed = new Set<Element>();
  if (scoped) {
    for (let r = 0; r < scopeRoots.length; r++) {
      const root = scopeRoots[r];
      allowed.add(root);
      const descendants = root.querySelectorAll("*");
      for (let d = 0; d < descendants.length; d++) allowed.add(descendants[d]);
      // Pull in the boundary so a changed child that now overlaps or pushes a
      // sibling is still observable without scanning the whole page.
      const parent = root.parentElement;
      if (parent) {
        allowed.add(parent);
        for (let c = 0; c < parent.children.length; c++) allowed.add(parent.children[c]);
      }
    }
  }
  const inScope = (el: Element): boolean => !scoped || allowed.has(el);
  // For occlusion, an ancestor of the scope can be the thing that covers (a
  // fixed bar containing the edited component), so include that direction too.
  const relatedToScope = (el: Element | null): boolean => {
    if (!el) return false;
    if (inScope(el)) return true;
    for (let r = 0; r < scopeRoots.length; r++) {
      if (el.contains(scopeRoots[r])) return true;
    }
    return false;
  };

  const elements: Element[] = [];
  for (let i = 0; i < limit; i++) {
    const el = all[i];
    if (scoped && !allowed.has(el)) continue;
    const tag = el.tagName.toLowerCase();
    if (SKIP_TAGS.has(tag)) continue;
    elements.push(el);
  }

  const vw = window.innerWidth;
  const vh = window.innerHeight;

  // ---------- rule: text colour ----------

  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    const text = ownText(el);
    if (!text) continue;
    if (!displayed(el)) continue;
    const box = rectOf(el);
    // sr-only, clipped labels and collapsed boxes are not rendered text; the
    // zero-size rule reports that geometry. Measuring their contrast is noise.
    if (box.width < 2 || box.height < 2) continue;
    if (!painted(el)) continue;
    const s = styleOf(el);
    const fg = parseColor(s.color);
    if (!fg) continue;
    const size = parseFloat(s.fontSize) || 16;
    const weight = parseInt(s.fontWeight, 10) || 400;
    const large = size >= 24 || (size >= 18.66 && weight >= 700);

    // Icon fonts render ligature names as text ("lock", "check"). WCAG treats
    // those as UI components (3:1), not text (4.5:1), and they are advisory
    // rather than a readability problem, so they must not outrank real text.
    const isIcon =
      /material icons|material symbols|font ?awesome|phosphor|ionicons|lucide|feather|bootstrap-icons/i.test(s.fontFamily) ||
      (el.tagName === "I" && /^[a-z_]{3,28}$/.test(text));

    const required = isIcon ? 3 : large ? 3 : 4.5;

    if (fg.a < 0.05) {
      emit(
        "invisible-text",
        "critical",
        0.95,
        el,
        { color: s.color, alpha: fg.a, text: text.slice(0, 80) },
        "O texto está com alfa ~0 (invisível). É intencional (ex.: rótulo para leitor de tela) ou sumiu?",
      );
      continue;
    }

    const bg = effectiveBackground(el);
    if (!bg.color) continue;
    const fgOverBg = fg.a < 1 ? composite(fg, bg.color) : fg;
    const ratio = Math.round(contrast(fgOverBg, bg.color) * 100) / 100;

    // An icon ligature that matches the background is a low-contrast UI
    // component, not disappearing text: let the branch below judge it at 3:1.
    if (!isIcon && !bg.complex && ratio <= 1.05) {
      emit(
        "text-same-as-background",
        "critical",
        0.97,
        el,
        {
          color: s.color,
          background: fmt(bg.color),
          backgroundFrom: bg.fromSelector,
          gradientOrImage: bg.complex,
          ratio,
          text: text.slice(0, 80),
        },
        "A cor do texto é (praticamente) igual ao fundo. O texto está visível para o usuário ou está sumindo?",
      );
      continue;
    }

    if (ratio < required) {
      const severity: Severity = isIcon ? "minor" : ratio < 3 ? "major" : "minor";
      emit(
        "low-contrast",
        severity,
        bg.complex ? 0.55 : 0.92,
        el,
        {
          color: s.color,
          background: fmt(bg.color),
          backgroundFrom: bg.fromSelector,
          gradientOrImage: bg.complex,
          ratio,
          required,
          fontSizePx: size,
          bold: weight >= 700,
          iconLike: isIcon,
          text: text.slice(0, 80),
        },
        `Contraste ${ratio}:1 (WCAG pede ${required}:1 para ${
          isIcon ? "componente de interface" : "este tamanho de texto"
        }). É uma escolha de marca ou uma regressão de estilo?` +
          (bg.complex ? " Atenção: o fundo tem gradiente/imagem, a razão é estimada." : ""),
      );
    }
  }

  // ---------- rule: zero size with content ----------

  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (!displayed(el)) continue;
    const b = rectOf(el);
    const hasContent = ownText(el).length > 0 || descendantsHaveText(el);
    if (!hasContent) continue;
    const s = styleOf(el);

    // The classic visually-hidden pattern is deliberate: tiny, clipped,
    // absolutely positioned. Reporting it as a bug teaches the model to
    // distrust the whole report, so it is info only.
    const srOnly =
      b.width <= 2 && b.height <= 2 && s.position === "absolute" && (s.overflow === "hidden" || s.clipPath !== "none");
    if (srOnly) {
      emit(
        "visually-hidden-pattern",
        "info",
        0.9,
        el,
        { width: b.width, height: b.height, overflow: s.overflow, clipPath: s.clipPath },
        "Parece o padrão .sr-only (conteúdo só para leitor de tela). Confirme que é intencional.",
      );
      continue;
    }

    if (b.width >= 1 && b.height >= 1) continue;

    // If the collapse is caused by a child that collapsed, report the child,
    // not the wrapper. Otherwise every ancestor of a hidden element is noise.
    let causedDeeper = false;
    for (let c = 0; c < el.children.length; c++) {
      const child = el.children[c];
      const cb = rectOf(child);
      if (cb.height <= 1 && descendantsHaveText(child)) {
        causedDeeper = true;
        break;
      }
    }
    if (causedDeeper) continue;

    emit(
      "zero-size-with-content",
      "critical",
      0.85,
      el,
      {
        width: b.width,
        height: b.height,
        display: s.display,
        overflow: s.overflow,
        text: ownText(el).slice(0, 80) || descendantsHaveText(el),
      },
      "O elemento tem conteúdo mas ocupa 0 de largura/altura. O conteúdo deveria aparecer?",
    );
  }

  // ---------- rule: clipped overflow ----------

  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    const tag = el.tagName.toLowerCase();
    if (FORM_TAGS.has(tag)) continue;
    if (!displayed(el)) continue;
    const s = styleOf(el);
    const clipsX = s.overflowX === "hidden" || s.overflowX === "clip";
    const clipsY = s.overflowY === "hidden" || s.overflowY === "clip";
    if (!clipsX && !clipsY) continue;
    // A degenerate box is a zero-size problem, not a clipping problem.
    if (el.clientWidth < 2 || el.clientHeight < 2) continue;
    // The visually-hidden pattern clips on purpose; it is reported separately.
    if (s.position === "absolute" && el.clientWidth <= 2 && el.clientHeight <= 2) continue;

    const overX = clipsX && el.scrollWidth > el.clientWidth + 4;
    const overY = clipsY && el.scrollHeight > el.clientHeight + 4;
    if (!overX && !overY) continue;

    const ellipsis = s.textOverflow === "ellipsis" && overX;
    const clamp = s.getPropertyValue("-webkit-line-clamp");
    if (ellipsis || (clamp && clamp !== "none")) {
      emit(
        "text-truncated",
        "info",
        0.7,
        el,
        {
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          lineClamp: clamp || null,
          textOverflow: s.textOverflow,
          text: ownText(el).slice(0, 80) || descendantsHaveText(el),
        },
        "Texto truncado por ellipsis/line-clamp. É o comportamento desejado ou o conteúdo está sendo escondido?",
      );
      continue;
    }

    emit(
      "overflow-clipped",
      "major",
      0.85,
      el,
      {
        overflowX: s.overflowX,
        overflowY: s.overflowY,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        overflowingX: el.scrollWidth - el.clientWidth,
        overflowingY: el.scrollHeight - el.clientHeight,
        text: ownText(el).slice(0, 60) || null,
      },
      "O container corta o próprio conteúdo (overflow hidden com conteúdo maior). O corte é pretendido?",
    );
  }

  // ---------- rule: text wider than its own box ----------
  //
  // Box-based rules miss this: a fixed-width container keeps its width while
  // the text inside spills out, so sibling rects never intersect. This is the
  // defect pseudo-localization exists to expose.

  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (!displayed(el)) continue;
    if (el.children.length > 0) continue; // leaf text containers only
    const text = ownText(el);
    if (!text) continue;
    const s = styleOf(el);
    if (s.overflowX !== "visible") continue;
    const b = rectOf(el);
    if (b.width < 20) continue;

    let textWidth = 0;
    try {
      const range = document.createRange();
      range.selectNodeContents(el);
      textWidth = range.getBoundingClientRect().width;
    } catch {
      continue;
    }
    if (textWidth <= b.width + 2) continue;

    const overflowBy = Math.round(textWidth - b.width);
    emit(
      "text-spills-outside-box",
      overflowBy > 8 ? "major" : "minor",
      0.85,
      el,
      {
        boxWidth: Math.round(b.width),
        textWidth: Math.round(textWidth),
        overflowBy,
        whiteSpace: s.whiteSpace,
        text: text.slice(0, 80),
      },
      "O texto é mais largo que a própria caixa e não é cortado, então está invadindo o que vem depois. Isso acontece em outros idiomas?",
    );
  }

  // ---------- rule: overlap between static siblings ----------

  const byParent = new Map<Element, Set<Element>>();
  const addToGroup = (parent: Element, el: Element): void => {
    let group = byParent.get(parent);
    if (!group) {
      group = new Set<Element>();
      byParent.set(parent, group);
    }
    group.add(el);
  };
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (!displayed(el)) continue;
    const s = styleOf(el);
    if (s.position !== "static") continue;
    if (s.display === "contents") continue;
    const b = rectOf(el);
    if (area(b) < 100) continue;
    const parent = el.parentElement;
    if (!parent) continue;
    addToGroup(parent, el);
    // In a scoped re-audit, a changed child can now overlap a sibling that was
    // never part of the scope. Pull the direct siblings in for comparison.
    if (scoped) {
      for (let c = 0; c < parent.children.length; c++) {
        const sibling = parent.children[c];
        if (sibling === el || !displayed(sibling)) continue;
        const ss = styleOf(sibling);
        if (ss.position !== "static" || ss.display === "contents") continue;
        if (area(rectOf(sibling)) < 100) continue;
        addToGroup(parent, sibling);
      }
    }
  }

  byParent.forEach((set) => {
    const group = Array.from(set);
    if (group.length < 2 || group.length > 40) return;
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i];
        const b = group[j];
        const ra = rectOf(a);
        const rb = rectOf(b);
        const inter = intersects(ra, rb);
        if (inter <= 0) continue;
        const minArea = Math.min(area(ra), area(rb));
        if (minArea <= 0) continue;
        const ratio = inter / minArea;
        if (ratio < 0.25) continue;
        // Text on top of text is the most suspicious case.
        const aText = ownText(a);
        const bText = ownText(b);
        if (!aText && !bText) continue;
        const sa = styleOf(a);
        const sb = styleOf(b);
        // A deliberate stack usually uses transform/translate or negative z-index tricks.
        const deliberate =
          (sa.transform !== "none" && sa.transform.indexOf("matrix") === 0 && sa.opacity !== "1") ||
          (sb.transform !== "none" && sb.transform.indexOf("matrix") === 0 && sb.opacity !== "1");
        if (deliberate) continue;
        emit(
          "overlap-static-siblings",
          "major",
          0.72,
          a,
          {
            overlapRatio: Math.round(ratio * 100) / 100,
            overlapArea: Math.round(inter),
            withElement: toRef(b),
            aText: aText.slice(0, 60) || null,
            bText: bText.slice(0, 60) || null,
            aMargin: `${sa.marginTop}/${sa.marginBottom}`,
          },
          "Dois irmãos em fluxo normal estão sobrepostos. É um empilhamento proposital ou um layout que quebrou?",
        );
        break; // one report per element is enough; the cluster handles the rest
      }
    }
  });

  // ---------- rule: interactive element occluded ----------

  /**
   * A fixed/sticky bar may be a mobile action bar: scrolling the control clear
   * of it is enough. Try the three positions a user can reach (center, top,
   * bottom) and report whether the control becomes hit-testable. Every scroll
   * is restored, and a position that only works by scrolling an overflow
   * hidden/clip ancestor is rejected because a real user cannot reach it.
   */
  const canScrollClear = (
    el: Element,
  ): { status: "clearable" | "still-occluded"; block: ScrollLogicalPosition | null } => {
    const doc = (document.scrollingElement || document.documentElement) as Element;
    const htmlStyle = styleOf(document.documentElement);
    const bodyStyle = document.body ? styleOf(document.body) : htmlStyle;
    const docY =
      htmlStyle.overflowY !== "hidden" &&
      htmlStyle.overflowY !== "clip" &&
      bodyStyle.overflowY !== "hidden" &&
      bodyStyle.overflowY !== "clip";
    const docX =
      htmlStyle.overflowX !== "hidden" &&
      htmlStyle.overflowX !== "clip" &&
      bodyStyle.overflowX !== "hidden" &&
      bodyStyle.overflowX !== "clip";

    const saved: Array<{ el: Element; top: number; left: number; userY: boolean; userX: boolean }> = [];
    let p: Element | null = el;
    while (p) {
      const s = styleOf(p);
      const isDoc = p === doc;
      saved.push({
        el: p,
        top: p.scrollTop,
        left: p.scrollLeft,
        userY: isDoc ? docY : s.overflowY === "auto" || s.overflowY === "scroll",
        userX: isDoc ? docX : s.overflowX === "auto" || s.overflowX === "scroll",
      });
      p = p.parentElement;
    }
    if (!saved.some((entry) => entry.el === doc)) {
      saved.push({ el: doc, top: doc.scrollTop, left: doc.scrollLeft, userY: docY, userX: docX });
    }

    const win = { x: window.scrollX, y: window.scrollY };
    const blocks: ScrollLogicalPosition[] = ["center", "start", "end"];

    try {
      for (let i = 0; i < blocks.length; i++) {
        const block = blocks[i];
        try {
          el.scrollIntoView({ block, inline: "nearest", behavior: "instant" as ScrollBehavior });
        } catch {
          continue;
        }

        let reachable = true;
        for (let s = 0; s < saved.length; s++) {
          const entry = saved[s];
          const movedY = entry.el.scrollTop !== entry.top;
          const movedX = entry.el.scrollLeft !== entry.left;
          if ((movedY && !entry.userY) || (movedX && !entry.userX)) {
            reachable = false;
            break;
          }
        }
        if (!reachable) continue;

        const r = rectOf(el);
        if (r.width < 1 || r.height < 1) continue;
        const cx = r.x + r.width / 2;
        const cy = r.y + r.height / 2;
        if (cx < 0 || cy < 0 || cx >= vw || cy >= vh) continue;
        const hit = document.elementFromPoint(cx, cy);
        if (hit && (hit === el || el.contains(hit) || hit.contains(el))) {
          return { status: "clearable", block };
        }
      }
      return { status: "still-occluded", block: null };
    } finally {
      // Restore outermost first; an inner scroller's range is unaffected.
      for (let i = saved.length - 1; i >= 0; i--) {
        const entry = saved[i];
        if (entry.el.scrollTop !== entry.top) entry.el.scrollTop = entry.top;
        if (entry.el.scrollLeft !== entry.left) entry.el.scrollLeft = entry.left;
      }
      window.scrollTo({ left: win.x, top: win.y, behavior: "instant" as ScrollBehavior });
    }
  };

  const interactive = document.querySelectorAll(INTERACTIVE);
  for (let i = 0; i < interactive.length && i < 600; i++) {
    const el = interactive[i];
    if (!displayed(el)) continue;
    const s = styleOf(el);
    if (s.pointerEvents === "none") continue;
    const b = rectOf(el);
    if (area(b) < 200) continue;
    if (b.x + b.width / 2 < 0 || b.x + b.width / 2 >= vw) continue;
    if (b.y + b.height / 2 < 0 || b.y + b.height / 2 >= vh) continue;
    const hit = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
    if (!hit) continue;
    if (hit === el || el.contains(hit) || hit.contains(el)) continue;
    if (hit.tagName === "HTML" || hit.tagName === "BODY") continue;
    const covererStyle = styleOf(hit);
    const covererPosition = covererStyle.position;

    // elementFromPoint returns the innermost element at the point. A fixed
    // action bar usually has a child on top, so the hit's own `position` is
    // static even though the thing blocking the control is the fixed bar.
    // Walk up to the positioned root that actually creates the overlay.
    let overlayRoot: Element | null = null;
    let overlayRootPosition: string | null = null;
    let cursor: Element | null = hit;
    let up = 0;
    while (cursor && up < 20) {
      // If the fixed/sticky ancestor also contains the control, this is an
      // overlap inside the same container, not an external bar covering the
      // page. Keep it critical.
      if (cursor !== hit && cursor.contains(el)) break;
      const p = styleOf(cursor).position;
      if (p === "fixed" || p === "sticky") {
        overlayRoot = cursor;
        overlayRootPosition = p;
        break;
      }
      if (cursor === document.body || cursor === document.documentElement) break;
      cursor = cursor.parentElement;
      up++;
    }
    const overlayByDesign = overlayRoot !== null;

    // In a scoped re-audit, keep the occlusion when either side is in the
    // dirty subtree: a changed control may be covered by an old bar, and a
    // changed bar may cover an old control.
    if (scoped && !relatedToScope(el) && !relatedToScope(hit) && !relatedToScope(overlayRoot)) continue;

    // A fixed/sticky bar may be an action bar the user can scroll past. Only
    // call it a defect when scrolling does not make the control clickable.
    const scrollTest = overlayByDesign ? canScrollClear(el) : null;
    const clearable = scrollTest?.status === "clearable";

    emit(
      "interactive-occluded",
      clearable ? "info" : "critical",
      clearable ? 0.5 : 0.8,
      el,
      {
        coverer: toRef(hit),
        covererPosition,
        covererZIndex: covererStyle.zIndex,
        overlayRoot: overlayRoot ? toRef(overlayRoot) : null,
        overlayRootPosition,
        overlayByDesign,
        scrollTest: scrollTest?.status ?? null,
        scrollTestBlock: scrollTest?.block ?? null,
        bbox: b,
      },
      clearable
        ? `Um elemento ${overlayRootPosition} cobre este controle na posição atual, mas ele fica clicável ao rolar. A barra é intencional?`
        : overlayByDesign
          ? `Mesmo rolando o controle para fora da barra ${overlayRootPosition}, ele continua coberto. O usuário consegue clicar?`
          : "Outro elemento está por cima do centro deste controle interativo. O usuário consegue clicar nele?",
    );
  }

  // ---------- rule: tiny hit target ----------

  for (let i = 0; i < interactive.length && i < 600; i++) {
    const el = interactive[i];
    if (!inScope(el)) continue;
    if (!displayed(el)) continue;
    const b = rectOf(el);
    if (b.width === 0 || b.height === 0) continue;
    if (b.width >= 24 && b.height >= 24) continue;
    if (el.tagName === "A" && el.closest("p, li, td, span")) continue;
    emit(
      "tiny-hit-target",
      "info",
      0.65,
      el,
      { width: Math.round(b.width), height: Math.round(b.height), min: 24 },
      "Alvo de toque menor que 24x24px (WCAG 2.5.8). É intencional (link inline) ou difícil de clicar?",
    );
  }

  // ---------- rule: offscreen ----------

  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (!displayed(el)) continue;
    const b = rectOf(el);
    if (b.width < 2 || b.height < 2) continue;
    const s = styleOf(el);
    if (s.position === "fixed") continue;
    const horizontal = b.x + b.width <= 0 || b.x >= vw;
    const above = b.y + b.height <= 0;
    if (!horizontal && !above) continue;
    // Ignore anything living inside a scroll container: it is reachable.
    let inScroller = false;
    let cur: Element | null = el.parentElement;
    let depth = 0;
    while (cur && depth < 20) {
      const cs = styleOf(cur);
      if (cs.overflowX === "auto" || cs.overflowX === "scroll" || cs.overflowY === "auto" || cs.overflowY === "scroll") {
        inScroller = true;
        break;
      }
      cur = cur.parentElement;
      depth++;
    }
    if (inScroller) continue;
    emit(
      "element-offscreen",
      "major",
      0.78,
      el,
      {
        bbox: b,
        viewport: { width: vw, height: vh },
        direction: horizontal ? (b.x >= vw ? "right" : "left") : "top",
        text: ownText(el).slice(0, 60) || null,
      },
      "O elemento está inteiramente fora da viewport e não está dentro de um container com scroll. Deveria estar visível?",
    );
  }

  // ---------- rule: document horizontal overflow ----------

  const doc = document.documentElement;
  if (doc.scrollWidth > doc.clientWidth + 2) {
    const culprits: ElementRef[] = [];
    for (let i = 0; i < elements.length && culprits.length < 8; i++) {
      const el = elements[i];
      if (!displayed(el)) continue;
      const s = styleOf(el);
      if (s.position === "fixed") continue;
      const b = rectOf(el);
      if (b.width < 2) continue;
      if (b.x + b.width <= doc.clientWidth + 2) continue;
      if (culprits.some((c) => c.selector === selectorOf(el))) continue;
      culprits.push(toRef(el));
    }
    // A scoped re-audit should not re-report a pre-existing document overflow
    // unless something in the dirty subtrees is a culprit.
    if (!scoped || culprits.length > 0) {
      emit(
        "document-horizontal-overflow",
        "major",
        0.93,
        doc,
        {
          scrollWidth: doc.scrollWidth,
          clientWidth: doc.clientWidth,
          overflowingBy: doc.scrollWidth - doc.clientWidth,
          culprits,
        },
        "A página tem rolagem horizontal. É intencional (carrossel full-bleed) ou algum elemento está estourando?",
      );
    }
  }

  // ---------- high contrast deductions ----------
  //
  // Forced colors replaces author colours with system colours and stops
  // painting shadows and background images. Anything distinguished ONLY by
  // those two things disappears for users who need high contrast.
  //
  // Measured under normal rendering on purpose: under forced-colors the UA
  // already sets box-shadow to none, so the evidence would be unobservable.

  {
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      if (!displayed(el)) continue;
      const s = styleOf(el);
      const b = rectOf(el);
      if (area(b) < 400) continue;

      const borders = [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth];
      const styles = [s.borderTopStyle, s.borderRightStyle, s.borderBottomStyle, s.borderLeftStyle];
      let hasBorder = false;
      for (let k = 0; k < 4; k++) {
        if (parseFloat(borders[k]) > 0 && styles[k] !== "none" && styles[k] !== "hidden") hasBorder = true;
      }

      if (wanted("forced-colors-shadow-only") && s.boxShadow && s.boxShadow !== "none" && !hasBorder) {
        const content = ownText(el).length > 0 || descendantsHaveText(el);
        const interactive = el.matches(INTERACTIVE);
        if (content || interactive) {
          emit(
            "forced-colors-shadow-only",
            "major",
            0.75,
            el,
            { boxShadow: s.boxShadow, borderWidth: borders.join("/"), text: ownText(el).slice(0, 60) || null },
            "A separação deste elemento parece vir só de box-shadow, que o modo de alto contraste não pinta. Ele continua distinguível?",
          );
        }
      }

      if (wanted("forced-colors-background-image") && s.backgroundImage.indexOf("url(") !== -1) {
        const ariaHidden = el.getAttribute("aria-hidden") === "true";
        const presentation = el.getAttribute("role") === "presentation";
        const hasLabel =
          ownText(el).length > 0 ||
          Boolean(el.getAttribute("aria-label")) ||
          Boolean(el.getAttribute("title")) ||
          Boolean(el.textContent && el.textContent.trim());
        if (!ariaHidden && !presentation && !hasLabel) {
          emit(
            "forced-colors-background-image",
            "major",
            0.7,
            el,
            { backgroundImage: s.backgroundImage.slice(0, 120), width: b.width, height: b.height },
            "Este elemento parece ser um ícone desenhado como background-image sem rótulo acessível. O alto contraste não pinta background-image: o ícone some?",
          );
        }
      }
    }
  }

  // ---------- rule: fill-available against an indefinite height ----------
  //
  // WebKit resolves `height: -webkit-fill-available` against the initial
  // containing block when the ancestor chain has no definite height, so the
  // element gets viewport-sized instead of collapsing to its content. Chromium
  // resolves the same declaration to `auto`. Measured: 16px vs 590px on a
  // 600px viewport, taking the document from 600px to 2746px tall.
  //
  // The declaration has to be read from the stylesheets: by the time you look
  // at the computed style, WebKit may have already resolved it to a number.

  if (wanted("fill-available-indefinite-height")) {
    const fillSelectors: string[] = [];
    try {
      const collect = (rules: CSSRuleList): void => {
        for (let i = 0; i < rules.length && fillSelectors.length < 200; i++) {
          const rule: any = rules[i];
          if (rule.selectorText && rule.style) {
            const declares =
              String(rule.style.getPropertyValue("height") || "").indexOf("-webkit-fill-available") !== -1 ||
              String(rule.style.getPropertyValue("min-height") || "").indexOf("-webkit-fill-available") !== -1 ||
              String(rule.style.getPropertyValue("max-height") || "").indexOf("-webkit-fill-available") !== -1;
            if (declares) fillSelectors.push(rule.selectorText);
          }
          if (rule.cssRules) collect(rule.cssRules as CSSRuleList);
        }
      };
      const sheets = Array.from(document.styleSheets);
      for (const sheet of sheets) {
        try {
          if (sheet.cssRules) collect(sheet.cssRules);
        } catch {
          /* cross-origin: unreachable */
        }
      }
    } catch {
      /* ignore */
    }

    const INLINE_FILL = /(min-|max-)?height\s*:\s*-webkit-fill-available/i;

    if (fillSelectors.length > 0 || document.querySelector("[style*='-webkit-fill-available']")) {
      for (let i = 0; i < elements.length; i++) {
        const el = elements[i];
        if (el.tagName === "HTML" || el.tagName === "BODY") continue;

        let matchedSelector: string | null = null;
        const inline = el.getAttribute("style");
        if (inline && INLINE_FILL.test(inline)) matchedSelector = "inline";
        if (!matchedSelector) {
          for (let k = 0; k < fillSelectors.length; k++) {
            try {
              if (el.matches(fillSelectors[k])) {
                matchedSelector = fillSelectors[k];
                break;
              }
            } catch {
              /* invalid selector */
            }
          }
        }
        if (!matchedSelector) continue;

        const b = rectOf(el);
        const viewportH = window.innerHeight;
        if (b.height < 40 || viewportH <= 0) continue;

        // How much content does this element actually have? For a leaf text
        // node the range rect is exact; scrollHeight is useless here because
        // the stretched box is its own content area.
        let contentH = 0;
        if (el.children.length === 0) {
          try {
            const range = document.createRange();
            range.selectNodeContents(el);
            contentH = range.getBoundingClientRect().height;
          } catch {
            contentH = 0;
          }
        } else {
          contentH = (el as HTMLElement).scrollHeight || 0;
        }
        if (contentH <= 0) continue;

        // The pathological resolution: the element becomes roughly viewport
        // tall while holding almost nothing. A legitimate `fill-available`
        // fills its parent and keeps meaningful content, so it clears both
        // gates. This is the discriminator between c1/c5/c6/c7 and c2/c4 in
        // fixtures/fill-available.html.
        const nearViewport = b.height >= viewportH * 0.5;
        const mostlyEmpty = b.height > contentH * 2.5;
        if (!nearViewport || !mostlyEmpty) continue;

        emit(
          "fill-available-indefinite-height",
          "major",
          0.85,
          el,
          {
            declaredBy: matchedSelector,
            height: Math.round(b.height),
            contentHeight: Math.round(contentH),
            emptySpace: Math.round(b.height - contentH),
            viewportHeight: viewportH,
            ratioOfViewport: Math.round((b.height / viewportH) * 100) / 100,
            computedHeight: styleOf(el).height,
            documentHeight: document.documentElement.scrollHeight,
            note: "Chromium resolves this declaration to auto; WebKit resolves it against the viewport.",
          },
          "Este elemento usa height:-webkit-fill-available sem ancestral de altura definida e virou quase do " +
            `tamanho da viewport (${Math.round(b.height)}px) com quase nenhum conteúdo (${Math.round(contentH)}px). ` +
            "No WebKit isso vira overflow permanente. É intencional (app shell full-screen) ou o layout só funciona no Chromium?",
        );
      }
    }
  }

  // ---------- layout fingerprint (cross-engine comparison) ----------
  //
  // Captured here, not in a second probe, so the selectors are guaranteed to be
  // produced by the same algorithm the findings use. A mismatch between the two
  // would silently break every cross-engine diff.

  let layout: LayoutItem[] | undefined;
  if (options.captureLayout) {
    layout = [];
    const LAYOUT_CAP = 3000;
    for (let i = 0; i < elements.length && layout.length < LAYOUT_CAP; i++) {
      const el = elements[i];
      if (!displayed(el)) continue;
      const b = rectOf(el);
      if (b.width < 1 || b.height < 1) continue;

      const leafText = el.children.length === 0 && ownText(el).length > 0;
      let lineCount = 0;
      if (leafText) {
        try {
          const range = document.createRange();
          range.selectNodeContents(el);
          lineCount = range.getClientRects().length;
        } catch {
          lineCount = 0;
        }
      }

      const node = el as HTMLElement;
      const pathParts: number[] = [];
      let walker: Element | null = el;
      let guard = 0;
      while (walker && walker !== document.body && guard++ < 64) {
        const parent: Element | null = walker.parentElement;
        if (!parent) break;
        let index = 0;
        for (let k = 0; k < parent.children.length; k++) {
          if (parent.children[k] === walker) {
            index = k;
            break;
          }
        }
        pathParts.unshift(index);
        walker = parent;
      }

      const MONO_RE = /mono|consolas|courier|menlo|monaco|fira|jetbrains|source code|ibm plex|cascadia|lucida console/i;

      layout.push({
        selector: selectorOf(el),
        path: pathParts.join("/"),
        tag: el.tagName.toLowerCase(),
        text: ownText(el).slice(0, 60) || null,
        bbox: b,
        clientWidth: node.clientWidth ?? 0,
        clientHeight: node.clientHeight ?? 0,
        lineCount,
        mono: MONO_RE.test(styleOf(el).fontFamily || ""),
      });
    }
  }

  return {
    findings: out,
    layout,
    meta: {
      elementsScanned: elements.length,
      totalElements: all.length,
      scopes: scopeInfo,
      durationMs: Date.now() - started,
      viewportWidth: vw,
      viewportHeight: vh,
      docScrollWidth: doc.scrollWidth,
      docClientWidth: doc.clientWidth,
      textLength: (document.body.innerText || "").trim().length,
      stylesheets: Array.from(document.styleSheets).filter((sheet) => {
        try {
          return Boolean(sheet.cssRules);
        } catch {
          return true; // cross-origin: present but unreadable
        }
      }).length,
    },
  };
}
