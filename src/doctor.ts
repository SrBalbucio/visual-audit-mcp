import fs from "node:fs";
import path from "node:path";
import { ATTR_EXPECT, ATTR_IGNORE, type Config } from "./types.js";
import { diagnoseBrowser } from "./driver/session.js";
import { lintSuppressions, loadCache, loadSidecar } from "./suppress.js";

const TEXT_EXTENSIONS = new Set([
  ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".vue", ".svelte",
  ".html", ".htm", ".css", ".map", ".json", ".txt", ".svg", ".xml",
]);

interface Offender {
  file: string;
  ignore: number;
  expect: number;
}

export interface ArtifactScan {
  directory: string;
  filesScanned: number;
  filesSkipped: number;
  offenders: Offender[];
  totalAttributes: number;
}

/**
 * The production guard rail.
 *
 * An audit attribute that reaches production is dead weight in every HTML
 * payload forever. This scans a build output and fails loudly, so nobody has
 * to remember.
 */
export function scanArtifacts(directory: string, limitFiles = 5000): ArtifactScan {
  const result: ArtifactScan = {
    directory,
    filesScanned: 0,
    filesSkipped: 0,
    offenders: [],
    totalAttributes: 0,
  };

  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (result.filesScanned >= limitFiles) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        result.filesSkipped += 1;
        continue;
      }
      let content: string;
      try {
        const stat = fs.statSync(full);
        if (stat.size > 4 * 1024 * 1024) {
          result.filesSkipped += 1;
          continue;
        }
        content = fs.readFileSync(full, "utf8");
      } catch {
        result.filesSkipped += 1;
        continue;
      }
      result.filesScanned += 1;
      const ignore = content.split(ATTR_IGNORE).length - 1;
      const expect = content.split(ATTR_EXPECT).length - 1;
      if (ignore + expect > 0) {
        result.offenders.push({ file: path.relative(directory, full), ignore, expect });
        result.totalAttributes += ignore + expect;
      }
    }
  };

  walk(directory);
  return result;
}

export interface DoctorReport {
  ok: boolean;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
  config: { source: string | null; baseUrl: string | null; browser: Config["browser"] };
  suppressions: ReturnType<typeof lintSuppressions>;
  artifacts: ArtifactScan | null;
}

export async function runDoctor(
  cfg: Config,
  configSource: string | null,
  options: { artifactsDir?: string | null; url?: string | null } = {},
): Promise<DoctorReport> {
  const checks: DoctorReport["checks"] = [];

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  checks.push({
    name: "node",
    ok: nodeMajor >= 20,
    detail: `node ${process.versions.node}`,
  });

  const browser = diagnoseBrowser();
  const configuredEngine = cfg.browser.engine;
  const engineInfo = browser.engines[configuredEngine];

  checks.push({
    name: `engine:${configuredEngine}`,
    ok: cfg.browser.mode === "attach" ? true : engineInfo.installed || browser.running,
    detail:
      cfg.browser.mode === "attach"
        ? `attach mode (CDP) -> ${cfg.browser.cdpEndpoint ?? "(no endpoint set)"}`
        : engineInfo.installed
          ? `using ${engineInfo.executable}`
          : `not installed; run \`npx playwright-core install ${configuredEngine}\``,
  });

  const available = (Object.keys(browser.engines) as Array<keyof typeof browser.engines>).filter(
    (id) => browser.engines[id].installed,
  );
  checks.push({
    name: "engines",
    ok: available.length > 0,
    detail: `installed: ${available.join(", ") || "none"} — cross-engine comparison needs two`,
  });

  checks.push({
    name: "config",
    ok: true,
    detail: configSource ? `loaded ${configSource}` : "no visual-audit.config.json found; using defaults",
  });

  const target = options.url ?? cfg.baseUrl;
  if (target) {
    let ok = false;
    let detail = "";
    try {
      const res = await fetch(target, { signal: AbortSignal.timeout(4000) });
      ok = res.ok || res.status < 500;
      detail = `${target} -> HTTP ${res.status}`;
    } catch (err) {
      detail = `${target} -> ${(err as Error).message.split("\n")[0]}`;
    }
    checks.push({ name: "target", ok, detail });
  }

  const sidecar = loadSidecar(cfg.suppress.sidecar);
  const cache = loadCache(cfg.suppress.cache);
  const suppressions = lintSuppressions(sidecar, cache);
  checks.push({
    name: "suppressions",
    ok: suppressions.issues.every((i) => i.severity !== "error"),
    detail: `${suppressions.entries} entries, ${suppressions.issues.length} issues`,
  });

  let artifacts: ArtifactScan | null = null;
  if (options.artifactsDir) {
    artifacts = scanArtifacts(options.artifactsDir);
    checks.push({
      name: "production-artifacts",
      ok: artifacts.totalAttributes === 0,
      detail:
        artifacts.totalAttributes === 0
          ? `no trackable attributes in ${artifacts.offenders.length === 0 ? "any scanned file" : "build output"}`
          : `${artifacts.totalAttributes} attribute(s) found in ${artifacts.offenders.length} file(s) — the strip plugin did not run`,
    });
  }

  return {
    ok: checks.every((c) => c.ok),
    checks,
    config: { source: configSource, baseUrl: cfg.baseUrl, browser: cfg.browser },
    suppressions,
    artifacts,
  };
}
