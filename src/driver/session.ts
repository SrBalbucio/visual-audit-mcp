import fs from "node:fs";
import { chromium, firefox, webkit, type Browser, type BrowserContext, type Page } from "playwright-core";
import type { Config, EngineId, Viewport } from "../types.js";

const LAUNCHERS = { chromium, webkit, firefox } as const;

/** Chromium flags that make rendering comparable; meaningless for other engines. */
const CHROMIUM_ARGS = ["--disable-dev-shm-usage", "--force-color-profile=srgb", "--disable-lcd-text"];

const CHROME_CANDIDATES = [
  process.env.VISUAL_AUDIT_CHROME,
  process.env.CHROME_PATH,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe` : null,
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter((p): p is string => Boolean(p));

const shared = new Map<EngineId, { browser: Browser; channel: string }>();

export function detectChromeExecutable(): string | null {
  for (const candidate of CHROME_CANDIDATES) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return null;
}

/** Is the engine's browser actually installed on this machine? */
export function diagnoseEngine(engine: EngineId): { installed: boolean; executable: string | null } {
  let bundled: string | null = null;
  try {
    const candidate = LAUNCHERS[engine].executablePath();
    if (fs.existsSync(candidate)) bundled = candidate;
  } catch {
    /* ignore */
  }

  if (bundled) return { installed: true, executable: bundled };

  // Chromium can also come from a locally installed Chrome, which is what the
  // launcher actually prefers on most machines.
  if (engine === "chromium") {
    const local = detectChromeExecutable();
    if (local) return { installed: true, executable: local };
  }

  return { installed: false, executable: null };
}

function installHint(engine: EngineId): string {
  return engine === "chromium"
    ? "Set VISUAL_AUDIT_CHROME to a Chrome/Chromium binary, or run `npx playwright-core install chromium`."
    : `Run \`npx playwright-core install ${engine}\` (or install the full \`playwright\` package), or point VISUAL_AUDIT_<ENGINE>_PATH at a binary.`;
}

async function launchBrowser(
  cfg: Config,
  engine: EngineId,
): Promise<{ browser: Browser; channel: string }> {
  const cached = shared.get(engine);
  if (cached) return cached;

  const headless = process.env.VISUAL_AUDIT_HEADLESS !== "0";
  const launcher = LAUNCHERS[engine];
  const attempts: Array<{ label: string; opts: Record<string, unknown> }> = [];

  if (engine === "chromium") {
    const configured = cfg.browser.executablePath ?? process.env.VISUAL_AUDIT_CHROME;
    const local = configured ?? detectChromeExecutable();
    if (local) attempts.push({ label: `executable:${local}`, opts: { executablePath: local } });
    attempts.push({ label: "channel:chrome", opts: { channel: "chrome" } });
    attempts.push({ label: "channel:msedge", opts: { channel: "msedge" } });
    attempts.push({ label: "bundled:chromium", opts: {} });
  } else {
    const configured = process.env[`VISUAL_AUDIT_${engine.toUpperCase()}_PATH`];
    if (configured) attempts.push({ label: `executable:${configured}`, opts: { executablePath: configured } });
    attempts.push({ label: `bundled:${engine}`, opts: {} });
  }

  const errors: string[] = [];
  for (const attempt of attempts) {
    try {
      const browser = await launcher.launch({
        headless,
        ...attempt.opts,
        ...(engine === "chromium" ? { args: CHROMIUM_ARGS } : {}),
      } as any);
      const entry = { browser, channel: attempt.label };
      shared.set(engine, entry);
      return entry;
    } catch (err) {
      errors.push(`${attempt.label}: ${(err as Error).message.split("\n")[0]}`);
    }
  }

  throw new Error(
    `Could not launch ${engine}.\n` + errors.map((e) => `  - ${e}`).join("\n") + "\n" + installHint(engine),
  );
}

export interface OpenedPage {
  page: Page;
  context: BrowserContext;
  engine: EngineId;
  browserKind: "launch" | "attach";
  channel: string | null;
  close(): Promise<void>;
}

export async function openPage(
  cfg: Config,
  viewport: Viewport,
  engine: EngineId = cfg.browser.engine,
): Promise<OpenedPage> {
  if (cfg.browser.mode === "attach") {
    if (engine !== "chromium") {
      throw new Error(
        `Attach mode uses CDP, which only Chromium supports. Cannot attach to ${engine}; run it in launch mode instead.`,
      );
    }
    if (!cfg.browser.cdpEndpoint) {
      throw new Error("browser.mode=attach requires browser.cdpEndpoint (e.g. http://127.0.0.1:9222).");
    }
    const browser = await chromium.connectOverCDP(cfg.browser.cdpEndpoint);
    const context = browser.contexts()[0] ?? (await browser.newContext());
    const page = await context.newPage();
    await page.setViewportSize({ width: viewport.width, height: viewport.height }).catch(() => {});
    return {
      page,
      context,
      engine,
      browserKind: "attach",
      channel: null,
      close: async () => {
        await page.close().catch(() => {});
        // Disconnect our CDP session; never close the user's browser.
        await browser.close().catch(() => {});
      },
    };
  }

  const { browser, channel } = await launchBrowser(cfg, engine);
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: viewport.dpr,
    reducedMotion: "reduce",
    storageState: cfg.auth.storageState ?? undefined,
  });
  const page = await context.newPage();

  return {
    page,
    context,
    engine,
    browserKind: "launch",
    channel,
    close: async () => {
      await context.close().catch(() => {});
    },
  };
}

export async function disposeBrowser(): Promise<void> {
  const entries = Array.from(shared.values());
  shared.clear();

  // A browser close() can hang when a context still has a navigation in flight.
  // Never let shutdown become the reason a CLI run appears to freeze: bound it.
  await Promise.all(
    entries.map(async (entry) => {
      await Promise.race([
        entry.browser.close().catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 4000)),
      ]);
    }),
  );
}

export function diagnoseBrowser(): {
  executable: string | null;
  running: boolean;
  channel: string | null;
  engines: Record<EngineId, { installed: boolean; executable: string | null }>;
} {
  return {
    executable: detectChromeExecutable(),
    running: shared.size > 0,
    channel: shared.get("chromium")?.channel ?? null,
    engines: {
      chromium: diagnoseEngine("chromium"),
      webkit: diagnoseEngine("webkit"),
      firefox: diagnoseEngine("firefox"),
    },
  };
}
