/**
 * Runtime observers, installed before any navigation so they can catch
 * conditions that only exist during load (layout shifts, flashes).
 *
 * Self-contained: serialised into the page by Playwright.
 */

export interface RuntimeSignals {
  shifts: Array<{
    value: number;
    at: number;
    sources: Array<{ selector: string | null; previousRect: unknown; currentRect: unknown }>;
  }>;
  flashes: Array<{ tag: string; text: string; at: number }>;
}

export function installRuntimeObservers(): void {
  const w = window as unknown as Record<string, any>;
  if (w.__vaInstalled) return;
  w.__vaInstalled = true;
  w.__va = { shifts: [], flashes: [] };

  try {
    const po = new PerformanceObserver((list) => {
      const entries = list.getEntries() as any[];
      for (const entry of entries) {
        if (entry.hadRecentInput) continue;
        const sources = (entry.sources || []).map((s: any) => {
          const node = s.node as Element | null;
          let selector: string | null = null;
          if (node && node.nodeType === 1) {
            const cls = typeof node.className === "string" ? node.className.split(/\s+/).filter(Boolean)[0] : "";
            selector = node.tagName.toLowerCase() + (cls ? "." + cls : "");
          }
          return { selector, previousRect: s.previousRect || null, currentRect: s.currentRect || null };
        });
        w.__va.shifts.push({ value: entry.value, at: Math.round(entry.startTime), sources });
      }
      if (w.__va.shifts.length > 50) w.__va.shifts.splice(0, w.__va.shifts.length - 50);
    });
    po.observe({ type: "layout-shift", buffered: true } as any);
  } catch {
    /* unsupported: ignore */
  }

  try {
    const seen = new WeakSet<Node>();
    const mo = new MutationObserver((records) => {
      for (let r = 0; r < records.length; r++) {
        const rec = records[r];
        for (let i = 0; i < rec.addedNodes.length; i++) {
          const n = rec.addedNodes[i];
          if (n.nodeType !== 1 || seen.has(n)) continue;
          seen.add(n);
          const el = n as Element;
          const tag = el.tagName.toLowerCase();
          const text = (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 60);
          window.setTimeout(() => {
            if (!el.isConnected && w.__va.flashes.length < 20) {
              w.__va.flashes.push({ tag, text, at: Math.round(performance.now()) });
            }
          }, 500);
        }
      }
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });
  } catch {
    /* ignore */
  }
}

export function drainRuntimeSignals(): RuntimeSignals {
  const w = window as unknown as Record<string, any>;
  const va = w.__va || { shifts: [], flashes: [] };
  return { shifts: va.shifts || [], flashes: va.flashes || [] };
}
