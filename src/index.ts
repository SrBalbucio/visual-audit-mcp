#!/usr/bin/env node
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { registerTools, type ServerState } from "./tools.js";
import { runAudit } from "./audit.js";
import { crawl } from "./crawl.js";
import { compareEngines } from "./compare.js";
import { runDoctor } from "./doctor.js";
import { buildReport, renderReport, writeJsonConfig, writeTomlSection, type HarnessId } from "./init.js";
import { installSkill } from "./skill.js";
import type { EngineId } from "./types.js";
import { disposeBrowser } from "./driver/session.js";
import { SERVER_NAME, VERSION } from "./version.js";

function log(line: string): void {
  // stdout is the MCP channel. Never write anything else to it.
  process.stderr.write(`[visual-audit] ${line}\n`);
}

async function main(): Promise<void> {
  const { config, source } = loadConfig();

  // CLI mode: field testing without an MCP client.
  //
  //   node dist/index.js --audit  <url> [--deep] [--engine=webkit]
  //   node dist/index.js --crawl  <url> [--dry-run] [--max-routes=15]
  //   node dist/index.js --compare <url> [--against=webkit]
  const argv = process.argv;
  const flag = (name: string): boolean => argv.includes(name);
  const value = (name: string): string | null => {
    const withEquals = argv.find((a) => a.startsWith(`${name}=`));
    if (withEquals) return withEquals.slice(name.length + 1);
    const index = argv.indexOf(name);
    return index === -1 ? null : argv[index + 1] ?? null;
  };

  const engine = (value("--engine") ?? config.browser.engine) as EngineId;
  const write = (payload: unknown): void => {
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  };

  // CLI mode always exits explicitly: a stuck browser close or a lingering
  // handle must not turn a finished run into a frozen terminal.
  const finish = async (): Promise<never> => {
    await disposeBrowser();
    await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
    process.exit(0);
  };

  if (flag("--version")) {
    process.stdout.write(`visual-audit ${VERSION}
`);
    process.exit(0);
  }

  if (flag("--doctor")) {
    write(
      await runDoctor(config, source, {
        artifactsDir: value("--artifacts") ?? null,
        url: value("--doctor-url") ?? null,
      }),
    );
    return finish();
  }

  if (flag("--init")) {
    const NL = String.fromCharCode(10);
    const scope = flag("--global") ? "global" : "project";
    const requested = (value("--harness") ?? "")
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean) as HarnessId[];
    const report = buildReport(scope, requested.length ? requested : undefined);
    process.stdout.write(renderReport(report) + NL);

    if (flag("--write")) {
      const force = flag("--force");
      const show = (p: string): string => p.replaceAll("\\", "/");
      const lines: string[] = [];
      let failed = 0;

      for (const instruction of report.instructions) {
        const target = instruction.write;
        if (!target || instruction.configured) continue;
        const result =
          target.kind === "json" ? writeJsonConfig(target, report.entry) : writeTomlSection(target, report.entry);
        if (!result.written && result.reason && !result.reason.startsWith("already registered")) failed += 1;
        lines.push(
          "  " +
            (result.written ? "written " : "skipped ") +
            show(result.file) +
            (result.reason ? "  (" + result.reason + ")" : "") +
            (result.backup ? "  backup: " + show(result.backup) : ""),
        );
      }

      if (!flag("--no-skill")) {
        for (const skill of report.skills) {
          const result = installSkill(report.skillPath, skill, { force });
          if (result.action === "failed") failed += 1;
          lines.push(
            "  " +
              result.action.padEnd(9) +
              " " +
              show(result.target.dir) +
              (result.reason ? "  (" + result.reason + ")" : "") +
              (result.backup ? "  backup: " + show(result.backup) : ""),
          );
        }
      }

      const summary = lines.length
        ? lines
        : ["  nothing to write: no writable target selected (or all already configured and the skill is current)"];
      process.stdout.write(NL + "writes:" + NL + summary.join(NL) + NL);
      process.exit(failed ? 1 : 0);
    }

    process.stdout.write("Nothing was written. Re-run with --write to edit the configs and install the skill." + NL);
    process.exit(0);
  }

  if (flag("--audit")) {
    const url = value("--audit");
    if (!url) {
      log("--audit needs a URL");
      process.exit(2);
    }
    write(await runAudit(config, { url, mode: flag("--deep") ? "deep" : "fast", engine }));
    return finish();
  }

  if (flag("--crawl")) {
    const url = value("--crawl");
    if (!url) {
      log("--crawl needs a URL");
      process.exit(2);
    }
    // --routes-file accepts a JSON array of URLs, or a plain text file with one
    // per line. Useful for sitemaps, Storybook indexes, or a hand-picked list.
    const routesFile = value("--routes-file");
    let routes: string[] | undefined;
    if (routesFile) {
      const raw = fs.readFileSync(routesFile, "utf8").trim();
      routes = raw.startsWith("[")
        ? (JSON.parse(raw) as string[])
        : raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    }

    write(
      await crawl(config, {
        url,
        routes,
        dryRun: flag("--dry-run"),
        maxRoutes: value("--max-routes") ? Number(value("--max-routes")) : undefined,
        concurrency: value("--concurrency") ? Number(value("--concurrency")) : undefined,
        engine,
      }),
    );
    return finish();
  }

  if (flag("--compare")) {
    const url = value("--compare");
    if (!url) {
      log("--compare needs a URL");
      process.exit(2);
    }
    write(
      await compareEngines(config, {
        url,
        engines: [engine, (value("--against") ?? "webkit") as EngineId],
      }),
    );
    return finish();
  }

  const state: ServerState = { cfg: config, configSource: source, sessions: new Map() };
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerTools(server, state);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  log(`ready (config: ${source ?? "defaults"})`);

  const shutdown = (): void => {
    void disposeBrowser().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("unhandledRejection", (err) => {
    log(`unhandled rejection: ${String(err)}`);
  });
}

// Only start when executed, never when imported. Without this guard, a
// programmatic `import("visual-audit-mcp")` starts an MCP server on stdio.
const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;

if (invokedDirectly) {
  void main().catch((err) => {
    log(`fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    process.exit(1);
  });
}

export { main };
