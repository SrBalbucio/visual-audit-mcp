/**
 * Runtime observers, installed before any navigation so they can catch
 * conditions that only exist during load (layout shifts, flashes, freezes).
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
  /** Recent main-thread busyness (rAF-gap based; works in all engines). */
  saturation: { busyMs: number; wallMs: number; maxFrameGapMs: number } | null;
  /** React commit frequency observed via the DevTools hook (null if no hook/React). */
  reactCommits: { commits: number; windowMs: number; roots: number } | null;
  /** DOM mutation batch frequency (fallback for update loops regardless of framework). */
  domMutations: { mutations: number; windowMs: number } | null;
}

/**
 * Roots touched since the last drain, as CSS selectors. Used by the live
 * re-audit to scope a scan to the subtrees HMR actually changed.
 */
export function drainDirty(clear = true): string[] {
  const w = window as unknown as Record<string, any>;
  const va = w.__va;
  if (!va) return [];
  const dirty = Array.isArray(va.dirty) ? (va.dirty as string[]).slice() : [];
  if (clear) va.dirty = [];
  return dirty;
}

export function installRuntimeObservers(): void {
  const w = window as unknown as Record<string, any>;
  if (w.__vaInstalled) return;
  w.__vaInstalled = true;
  w.__va = {
    shifts: [],
    flashes: [],
    dirty: [],
    longtaskMs: 0,
    frameGaps: [] as number[],
    lastFrameAt: 0,
    reactCommits: [] as number[],
    reactRoots: 0,
    mutationTimes: [] as number[],
  };

  const cssEscape = (value: string): string => {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
    return value.replace(/[^a-zA-Z0-9_-]/g, (m) => "\\" + m);
  };
  const dirtySelector = (el: Element): string | null => {
    if (el.id) return "#" + cssEscape(el.id);
    const testId = el.getAttribute("data-testid") || el.getAttribute("data-test-id");
    if (testId) return `[data-testid="${testId.replace(/"/g, '\\"')}"]`;
    const cls = typeof el.className === "string" ? el.className.split(/\s+/).filter(Boolean)[0] : "";
    return el.tagName.toLowerCase() + (cls ? "." + cssEscape(cls) : "");
  };
  const markDirty = (el: Element): void => {
    const selector = dirtySelector(el);
    if (!selector) return;
    if (w.__va.dirty.indexOf(selector) === -1) {
      w.__va.dirty.push(selector);
      if (w.__va.dirty.length > 50) w.__va.dirty.splice(0, w.__va.dirty.length - 50);
    }
  };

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
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      w.__va.mutationTimes.push(now);
      // keep a bounded ring (one entry per batch, not per node)
      if (w.__va.mutationTimes.length > 400) w.__va.mutationTimes.splice(0, w.__va.mutationTimes.length - 400);
      for (let r = 0; r < records.length; r++) {
        const rec = records[r];
        const target = rec.target as Element;
        if (target && target.nodeType === 1) markDirty(target);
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
    // At init-script time `document.documentElement` is still null, so observe
    // the Document itself. Subtree covers the html element once it is created.
    mo.observe(document, { childList: true, subtree: true, characterData: true, attributes: true });
  } catch {
    /* ignore */
  }

  // Main-thread saturation: frame-gap ticker (all engines) + longtask (Chromium).
  try {
    const tick = (now: number): void => {
      if (!w.__vaInstalled) return;
      if (w.__va.lastFrameAt > 0) {
        const gap = now - w.__va.lastFrameAt;
        w.__va.frameGaps.push(gap);
        if (w.__va.frameGaps.length > 120) w.__va.frameGaps.splice(0, w.__va.frameGaps.length - 120);
      }
      w.__va.lastFrameAt = now;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  } catch {
    /* ignore */
  }

  try {
    const lpo = new PerformanceObserver((list) => {
      const entries = list.getEntries() as any[];
      for (let i = 0; i < entries.length; i++) w.__va.longtaskMs += entries[i].duration || 0;
    });
    lpo.observe({ type: "longtask", buffered: true } as any);
  } catch {
    /* unsupported (WebKit/Firefox): frame-gap signal still works */
  }

  // React render-storm counter. Installs a DevTools hook before the app loads,
  // the same way the real React DevTools do. If a hook already exists, do not
  // replace it (the app/DevTools own it). This is observation, not instrumentation.
  try {
    const existing = w.__REACT_DEVTOOLS_GLOBAL_HOOK__;
    if (!existing) {
      const roots = new Set<any>();
      const noteCommit = (): void => {
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        w.__va.reactCommits.push(now);
        if (w.__va.reactCommits.length > 400) w.__va.reactCommits.splice(0, w.__va.reactCommits.length - 400);
        w.__va.reactRoots = roots.size;
      };
      w.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
        supportsFiber: true,
        renderers: new Map(),
        inject(renderer: any) {
          const id = this.renderers.size + 1;
          this.renderers.set(id, renderer);
          return id;
        },
        onScheduleFiberRoot() {},
        onCommitFiberRoot(id: any, root: any) {
          if (root) roots.add(root);
          else roots.add(id);
          noteCommit();
        },
        onCommitFiberUnmount() {},
        // React 18 may call these; keep them as no-ops.
        onPostCommitFiberRoot() {},
        setStrictMode() {},
      };
    }
  } catch {
    /* ignore */
  }
}

export function drainRuntimeSignals(): RuntimeSignals {
  const w = window as unknown as Record<string, any>;
  const va = w.__va || { shifts: [], flashes: [], frameGaps: [], reactCommits: [] };
  // Start the next live phase with no dirty roots from page load / this audit.
  va.dirty = [];

  const gaps: number[] = Array.isArray(va.frameGaps) ? va.frameGaps.slice() : [];
  let maxFrameGapMs = 0;
  let wallMs = 0;
  let busyMs = 0;
  for (let i = 0; i < gaps.length; i++) {
    const g = gaps[i];
    wallMs += g;
    if (g > maxFrameGapMs) maxFrameGapMs = g;
    // Anything above a normal frame (16.7ms@60 / 33ms@30) counts as blocked time.
    if (g > 50) busyMs += g - 16.7;
  }
  const saturation = gaps.length >= 5 ? { busyMs: Math.round(busyMs), wallMs: Math.round(wallMs), maxFrameGapMs: Math.round(maxFrameGapMs) } : null;

  const commits: number[] = Array.isArray(va.reactCommits) ? va.reactCommits : [];
  let reactCommits: RuntimeSignals["reactCommits"] = null;
  if (commits.length > 0) {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const windowMs = 2000;
    let recent = 0;
    let oldest = now;
    for (let i = commits.length - 1; i >= 0; i--) {
      if (now - commits[i] <= windowMs) {
        recent++;
        if (commits[i] < oldest) oldest = commits[i];
      } else {
        break;
      }
    }
    const span = Math.max(1, now - oldest);
    reactCommits = { commits: recent, windowMs: Math.round(Math.min(windowMs, span)), roots: va.reactRoots || 0 };
  }
  // Drain commit history so a re-audit measures a fresh window.
  va.reactCommits = [];

  const muts: number[] = Array.isArray(va.mutationTimes) ? va.mutationTimes : [];
  let domMutations: RuntimeSignals["domMutations"] = null;
  if (muts.length > 0) {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const windowMs = 2000;
    let recent = 0;
    let oldest = now;
    for (let i = muts.length - 1; i >= 0; i--) {
      if (now - muts[i] <= windowMs) {
        recent++;
        if (muts[i] < oldest) oldest = muts[i];
      } else {
        break;
      }
    }
    const span = Math.max(1, now - oldest);
    domMutations = { mutations: recent, windowMs: Math.round(Math.min(windowMs, span)) };
  }
  va.mutationTimes = [];

  return { shifts: va.shifts || [], flashes: va.flashes || [], saturation, reactCommits, domMutations };
}
