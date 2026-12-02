import type { Config, Finding } from "./types.js";
import { openPage } from "./driver/session.js";
import { stabilize, waitQuiet } from "./driver/determinism.js";

export interface CropResult {
  id: string;
  /** base64 PNG, or null when no crop could be produced. */
  png: string | null;
  note: string | null;
  clip: { x: number; y: number; width: number; height: number } | null;
}

const PAD = 12;

function clampClip(
  bbox: { x: number; y: number; width: number; height: number },
  vw: number,
  vh: number,
): { x: number; y: number; width: number; height: number } | null {
  let w = Math.max(bbox.width, 0);
  let h = Math.max(bbox.height, 0);
  let x = bbox.x;
  let y = bbox.y;

  // A zero-size element is exactly the interesting case, but a 0x0 clip is
  // useless. Show the region where it should have drawn.
  if (w < 2 || h < 2) {
    const cx = x + (w || 0) / 2;
    const cy = y + (h || 0) / 2;
    w = 64;
    h = 48;
    x = cx - w / 2;
    y = cy - h / 2;
  }

  x -= PAD;
  y -= PAD;
  w += PAD * 2;
  h += PAD * 2;

  const left = Math.max(0, x);
  const top = Math.max(0, y);
  const right = Math.min(vw, x + w);
  const bottom = Math.min(vh, y + h);

  if (right - left < 2 || bottom - top < 2) return null;
  return { x: Math.round(left), y: Math.round(top), width: Math.round(right - left), height: Math.round(bottom - top) };
}

/**
 * Screenshots are the expensive part of the contract. Never capture a page
 * full of them: the caller asks for specific finding ids and gets at most
 * `maxImages` crops, tight around the element.
 */
export async function captureCrops(
  cfg: Config,
  url: string,
  findings: Finding[],
  maxImages: number,
): Promise<CropResult[]> {
  const selected = findings.slice(0, Math.max(0, maxImages));
  if (selected.length === 0) return [];

  const first = selected[0].atViewport;
  const opened = await openPage(cfg, { width: first.width, height: first.height, dpr: 1, label: "crop" });
  const page = opened.page;
  const results: CropResult[] = [];

  try {
    await page.goto(url, { waitUntil: "load", timeout: cfg.timeoutMs });
    await waitQuiet(page, cfg.timeoutMs);

    let currentWidth = -1;
    let currentHeight = -1;

    for (const finding of selected) {
      const vp = finding.atViewport;
      if (vp.width !== currentWidth || vp.height !== currentHeight) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await stabilize(page, cfg.determinism);
        currentWidth = vp.width;
        currentHeight = vp.height;
      }

      const clip = clampClip(finding.bbox, vp.width, vp.height);
      if (!clip) {
        results.push({ id: finding.id, png: null, note: "Element is completely outside the viewport; nothing to crop.", clip: null });
        continue;
      }

      try {
        const buffer = await page.screenshot({ clip, type: "png", animations: "disabled" });
        const note =
          finding.bbox.width < 2 || finding.bbox.height < 2
            ? "Element has zero size; the crop shows the surrounding region where it should have rendered."
            : null;
        results.push({ id: finding.id, png: Buffer.from(buffer).toString("base64"), note, clip });
      } catch (err) {
        results.push({ id: finding.id, png: null, note: `Crop failed: ${(err as Error).message.split("\n")[0]}`, clip });
      }
    }
  } finally {
    await opened.close().catch(() => {});
  }

  return results;
}
