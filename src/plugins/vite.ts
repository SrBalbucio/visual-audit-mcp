/**
 * Vite / Rollup guard.
 *
 * The Babel plugin removes the markers. This fails the build if one survives
 * anyway — a forgotten Babel config, a hand-written attribute in plain HTML, a
 * copied snippet. Two independent mechanisms, because "remember to strip it"
 * is not a mechanism.
 *
 *   import { visualAuditGuard } from "visual-audit-mcp/plugins/vite";
 *   export default defineConfig({ plugins: [react(), visualAuditGuard()] });
 */

export interface VisualAuditGuardOptions {
  /** Attribute names that must not reach the bundle. */
  attrs?: string[];
  /** Fail the build (default) or only warn. */
  failOnFound?: boolean;
}

interface RollupChunkLike {
  code?: string;
  source?: string | Uint8Array;
}

interface PluginContext {
  error(message: string): never;
  warn(message: string): void;
}

export function visualAuditGuard(options: VisualAuditGuardOptions = {}) {
  const attrs = options.attrs ?? ["data-visual-ok", "data-visual-expect"];
  const failOnFound = options.failOnFound ?? true;

  return {
    name: "visual-audit-guard",
    apply: "build" as const,
    generateBundle(_outputOptions: unknown, bundle: Record<string, RollupChunkLike>) {
      const offenders: Array<{ file: string; count: number }> = [];

      for (const [file, chunk] of Object.entries(bundle)) {
        let code = "";
        if (chunk && typeof chunk.code === "string") code = chunk.code;
        else if (chunk && chunk.source != null) code = String(chunk.source);
        if (!code) continue;

        let count = 0;
        for (const attr of attrs) count += code.split(attr).length - 1;
        if (count > 0) offenders.push({ file, count });
      }

      if (offenders.length === 0) return;

      const total = offenders.reduce((sum, o) => sum + o.count, 0);
      const list = offenders.map((o) => `  ${o.file}: ${o.count}`).join("\n");
      const message =
        `visual-audit: ${total} audit attribute(s) reached the production bundle:\n${list}\n` +
        `These must never ship. Make sure the strip-visual-ok Babel plugin ran with { production: true }, ` +
        `or remove the attributes from the source.`;

      const ctx = this as unknown as PluginContext;
      if (failOnFound) ctx.error(message);
      else ctx.warn(message);
    },
  };
}

export default visualAuditGuard;
