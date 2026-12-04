export function applyPseudoLocale(expansion = 0.4): number {
  const MAP: Record<string, string> = {
    a: "á", b: "ƀ", c: "ç", d: "ð", e: "é", f: "ƒ", g: "ğ", h: "ĥ",
    i: "í", j: "ĵ", k: "ķ", l: "ļ", m: "ɱ", n: "ñ", o: "ó", p: "þ",
    q: "q̃", r: "ŕ", s: "š", t: "ţ", u: "ú", v: "ṽ", w: "ŵ", x: "ẋ",
    y: "ý", z: "ž",
    A: "Á", B: "Ɓ", C: "Ç", D: "Ð", E: "É", F: "Ƒ", G: "Ğ", H: "Ĥ",
    I: "Í", J: "Ĵ", K: "Ķ", L: "Ļ", M: "Ṁ", N: "Ñ", O: "Ó", P: "Þ",
    Q: "Q̃", R: "Ŕ", S: "Š", T: "Ţ", U: "Ú", V: "Ṽ", W: "Ŵ", X: "Ẋ",
    Y: "Ý", Z: "Ž",
  };

  const SKIP =
    'script, style, noscript, textarea, title, code, pre, [translate="no"], [data-visual-no-i18n]';

  // Icon fonts render ligature names as text ("home", "settings"). Inflating
  // those does not stress translation — it turns an icon into garbage and
  // creates layout noise that has nothing to do with i18n.
  const ICON_FONT =
    /material icons|material symbols|font ?awesome|phosphor|ionicons|lucide|feather|bootstrap-icons/i;
  const iconCache = new Map<Element, boolean>();
  const isIconText = (parent: Element, value: string): boolean => {
    let iconFont = iconCache.get(parent);
    if (iconFont === undefined) {
      try {
        iconFont = ICON_FONT.test(window.getComputedStyle(parent).fontFamily);
      } catch {
        iconFont = false;
      }
      iconCache.set(parent, iconFont);
    }
    if (iconFont) return true;
    return parent.tagName === "I" && /^[a-z_]{3,28}$/.test(value.trim());
  };

  /**
   * Pseudo-localization: accent every letter and inflate every word by
   * `expansion`. This is the cheapest way to find layouts that only work in
   * English — `white-space: nowrap`, fixed widths, `overflow: hidden` on a
   * label. Each word grows individually, because that is what German and
   * Russian actually do; a single padded suffix would not stress wrapping.
   */
  const localizeWord = (word: string): string => {
    let localized = "";
    for (let i = 0; i < word.length; i++) {
      const ch = word[i];
      localized += MAP[ch] ?? ch;
    }
    const extra = Math.ceil(word.length * expansion);
    return extra > 0 ? localized + "ẋ".repeat(extra) : localized;
  };

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode(node: Node): number {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest(SKIP)) return NodeFilter.FILTER_REJECT;
      const value = node.nodeValue || "";
      if (!value.trim()) return NodeFilter.FILTER_REJECT;
      if (isIconText(parent, value)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);

  let replaced = 0;
  for (const node of nodes) {
    const original = node.nodeValue || "";
    const next = original
      .split(/(\s+)/)
      .map((part) => (/^\s*$/.test(part) ? part : localizeWord(part)))
      .join("");
    node.nodeValue = next;
    replaced += 1;
  }

  return replaced;
}
