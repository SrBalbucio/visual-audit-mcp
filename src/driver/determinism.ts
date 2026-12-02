import type { Page } from "playwright-core";

const KILL_MOTION = `
*, *::before, *::after {
  animation-duration: 0s !important;
  animation-delay: 0s !important;
  animation-iteration-count: 1 !important;
  transition-duration: 0s !important;
  transition-delay: 0s !important;
  scroll-behavior: auto !important;
  caret-color: transparent !important;
}
`;

/**
 * Bring the page to a deterministic state before measuring.
 *
 * Without this, every finding is a coin flip: webfonts land late, transitions
 * are mid-flight, lazy images have not decoded. A phantom bug is worse than a
 * missing one, because it teaches the model to distrust the whole report.
 */
export async function stabilize(page: Page, mode: "strict" | "best-effort"): Promise<void> {
  if (mode === "strict") {
    await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "light" }).catch(() => {});
  }

  await page.evaluate(async () => {
    // Ensure we measure the top of the page, in a consistent scroll position.
    window.scrollTo(0, 0);
    try {
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
    } catch {
      /* ignore */
    }
  }).catch(() => {});

  await page
    .addStyleTag({ content: KILL_MOTION })
    .catch(() => {});

  await page
    .evaluate(async () => {
      const pending: Promise<unknown>[] = [];
      const imgs = Array.from(document.images);
      for (const img of imgs) {
        if (img.complete) continue;
        pending.push(
          new Promise<void>((resolve) => {
            const done = (): void => resolve();
            img.addEventListener("load", done, { once: true });
            img.addEventListener("error", done, { once: true });
            window.setTimeout(done, 1500);
          }),
        );
      }
      await Promise.all(pending);
      // two frames is the minimum needed for layout to settle after style injection
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    })
    .catch(() => {});
}

/** Wait for network quiet, tolerating apps with polling/websockets. */
export async function waitQuiet(page: Page, timeoutMs: number): Promise<void> {
  await page
    .waitForLoadState("load", { timeout: Math.min(timeoutMs, 15_000) })
    .catch(() => {});
  // Apps with analytics or keep-alive never go idle. Waiting the full budget
  // on every navigation is the difference between a 12s audit and a 60s one,
  // and the extra wait buys nothing: stabilize() settles fonts and images after.
  await page
    .waitForLoadState("networkidle", { timeout: Math.min(timeoutMs, 3_000) })
    .catch(() => {
      /* polling apps never go idle — that is fine */
    });
}
