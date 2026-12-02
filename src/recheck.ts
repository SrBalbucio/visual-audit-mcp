import type { AuditResult, Config, Finding } from "./types.js";
import { runAudit } from "./audit.js";

export interface RecheckItem {
  id: string;
  status: "resolved" | "present" | "moved";
  /** Position delta in CSS px, when it can be compared. */
  delta: { dx: number; dy: number; dw: number; dh: number } | null;
  current: {
    id: string;
    severity: string;
    bbox: Finding["bbox"];
    viewportWidths: number[];
    reproduced: string;
  } | null;
  note: string;
}

export interface RecheckResult {
  url: string;
  durationMs: number;
  items: RecheckItem[];
  summary: { resolved: number; present: number; moved: number };
}

/**
 * Fix verification.
 *
 * This is what turns the server from a one-shot report into a dev loop: fix
 * something, ask if the specific observation went away, keep the rest of the
 * report untouched.
 */
export async function recheckFindings(
  cfg: Config,
  previous: AuditResult,
  ids: string[],
): Promise<RecheckResult> {
  const targets = previous.findings.filter((f) => ids.includes(f.id));
  if (targets.length === 0) {
    return { url: previous.url, durationMs: 0, items: [], summary: { resolved: 0, present: 0, moved: 0 } };
  }

  const rules = Array.from(new Set(targets.map((f) => f.rule)));
  const widths = Array.from(new Set(targets.flatMap((f) => f.viewportWidths))).sort((a, b) => a - b);

  const fresh = await runAudit(cfg, {
    url: previous.url,
    mode: "fast",
    rules,
    viewports: widths.map((w) => ({ width: w, height: 900, dpr: 1, label: `w${w}` })),
    maxFindings: 500,
  });

  const items: RecheckItem[] = targets.map((target) => {
    const match = fresh.findings.find((f) => f.id === target.id);
    if (!match) {
      return {
        id: target.id,
        status: "resolved",
        delta: null,
        current: null,
        note: `No longer observed at ${target.viewportWidths.join(", ")}px.`,
      };
    }

    const delta = {
      dx: Math.round(match.bbox.x - target.bbox.x),
      dy: Math.round(match.bbox.y - target.bbox.y),
      dw: Math.round(match.bbox.width - target.bbox.width),
      dh: Math.round(match.bbox.height - target.bbox.height),
    };
    const moved = Math.abs(delta.dx) > 2 || Math.abs(delta.dy) > 2 || Math.abs(delta.dw) > 2 || Math.abs(delta.dh) > 2;

    return {
      id: target.id,
      status: moved ? "moved" : "present",
      delta,
      current: {
        id: match.id,
        severity: match.severity,
        bbox: match.bbox,
        viewportWidths: match.viewportWidths,
        reproduced: match.reproduced,
      },
      note: moved
        ? "Still observed, but the geometry changed. Check whether the change is a real improvement or a new problem."
        : "Still observed with the same geometry.",
    };
  });

  return {
    url: previous.url,
    durationMs: fresh.durationMs,
    items,
    summary: {
      resolved: items.filter((i) => i.status === "resolved").length,
      present: items.filter((i) => i.status === "present").length,
      moved: items.filter((i) => i.status === "moved").length,
    },
  };
}
