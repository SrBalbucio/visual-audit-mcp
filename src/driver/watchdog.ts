/**
 * Hard deadlines and liveness canaries for page evaluation.
 *
 * A page that freezes the JS main thread will never reject a Playwright
 * `evaluate()` — the call just hangs forever and the MCP tool never responds.
 * These helpers run on the Playwright side (Node), so they keep working even
 * when the page is dead.
 */

import type { Page } from "playwright-core";

export class PageFrozenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PageFrozenError";
  }
}

/** Race `promise` against a hard deadline. */
export async function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PageFrozenError(`${label} did not settle within ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Can the page still render frames?
 *
 * Runs in the page: resolves after two `requestAnimationFrame`s. A frozen or
 * saturated-beyond-recovery main thread won't deliver them, and the Node-side
 * deadline below will fire instead.
 */
export async function canRenderFrames(page: Page, budgetMs = 2000): Promise<boolean> {
  const probe = page
    .evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    )
    .then(() => true)
    .catch(() => false);
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), budgetMs);
  });
  try {
    return await Promise.race([probe, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
