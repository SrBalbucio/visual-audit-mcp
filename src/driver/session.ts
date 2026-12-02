import fs from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import type { Config, Viewport } from "../types.js";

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

let shared: { browser: Browser; channel: string } | null = null;

function detectExecutable(): string | null {
  for (const candidate of CHROME_CANDIDATES) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return null;
}

async function launchBrowser(cfg: Config): Promise<{ browser: Browser; channel: string }> {
  if (shared) return shared;
  const headless = process.env.VISUAL_AUDIT_HEADLESS !== "0";
  const attempts: Array<{ label: string; opts: Record<string, unknown> }> = [];

  if (cfg.browser.executablePath) {
    attempts.push({
      label: `executable:${cfg.browser.executablePath}`,
      opts: { executablePath: cfg.browser.executablePath },
    });
  } else {
    const local = detectExecutable();
    if (local) attempts.push({ label: `executable:${local}`, opts: { executablePath: local } });
    attempts.push({ label: "channel:chrome", opts: { channel: "chrome" } });
    attempts.push({ label: "channel:msedge", opts: { channel: "msedge" } });
    attempts.push({ label: "bundled:chromium", opts: {} });
  }

  const errors: string[] = [];
  for (const attempt of attempts) {
    try {
      const browser = await chromium.launch({
        headless,
        ...attempt.opts,
        args: ["--disable-dev-shm-usage", "--force-color-profile=srgb", "--disable-lcd-text"],
      } as any);
      shared = { browser, channel: attempt.label };
      return shared;
    } catch (err) {
      errors.push(`${attempt.label}: ${(err as Error).message.split("\n")[0]}`);
    }
  }

  throw new Error(
    "Could not launch a Chromium browser.\n" +
      errors.map((e) => `  - ${e}`).join("\n") +
      "\nSet VISUAL_AUDIT_CHROME to a Chrome/Chromium binary, or run `npx playwright install chromium`.",
  );
}

export interface OpenedPage {
  page: Page;
  context: BrowserContext;
  browserKind: "launch" | "attach";
  channel: string | null;
  close(): Promise<void>;
}

export async function openPage(cfg: Config, viewport: Viewport): Promise<OpenedPage> {
  if (cfg.browser.mode === "attach") {
    if (!cfg.browser.cdpEndpoint) {
      throw new Error("browser.mode=attach requires browser.cdpEndpoint (e.g. http://127.0.0.1:9222).");
    }
    const browser = await chromium.connectOverCDP(cfg.browser.cdpEndpoint);
    const context = browser.contexts()[0] ?? (await browser.newContext());
    const page = await context.newPage();
    await page
      .setViewportSize({ width: viewport.width, height: viewport.height })
      .catch(() => {});
    return {
      page,
      context,
      browserKind: "attach",
      channel: null,
      close: async () => {
        await page.close().catch(() => {});
        // Never close the user's browser: only disconnect our CDP session.
        await browser.close().catch(() => {});
      },
    };
  }

  const { browser, channel } = await launchBrowser(cfg);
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
    browserKind: "launch",
    channel,
    close: async () => {
      await context.close().catch(() => {});
    },
  };
}

export async function disposeBrowser(): Promise<void> {
  if (!shared) return;
  await shared.browser.close().catch(() => {});
  shared = null;
}

export function diagnoseBrowser(): { executable: string | null; running: boolean; channel: string | null } {
  return {
    executable: detectExecutable(),
    running: shared !== null,
    channel: shared?.channel ?? null,
  };
}
