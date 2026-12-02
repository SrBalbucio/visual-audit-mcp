#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { registerTools, type ServerState } from "./tools.js";
import { runAudit } from "./audit.js";
import { disposeBrowser } from "./driver/session.js";
import { SERVER_NAME, VERSION } from "./version.js";

function log(line: string): void {
  // stdout is the MCP channel. Never write anything else to it.
  process.stderr.write(`[visual-audit] ${line}\n`);
}

async function main(): Promise<void> {
  const { config, source } = loadConfig();

  // CLI mode, for debugging the server itself without an MCP client.
  const auditIndex = process.argv.indexOf("--audit");
  if (auditIndex !== -1) {
    const url = process.argv[auditIndex + 1];
    if (!url) {
      log("--audit needs a URL");
      process.exit(2);
    }
    const mode = process.argv.includes("--deep") ? "deep" : "fast";
    const result = await runAudit(config, { url, mode });
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    await disposeBrowser();
    return;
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

void main().catch((err) => {
  log(`fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
});
