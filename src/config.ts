import fs from "node:fs";
import path from "node:path";
import { DEFAULT_CONFIG, type Config } from "./types.js";

const CONFIG_FILENAME = "visual-audit.config.json";

function findConfig(startDir: string): string | null {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, CONFIG_FILENAME);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export interface LoadedConfig {
  config: Config;
  source: string | null;
}

export function loadConfig(cwd = process.cwd()): LoadedConfig {
  const explicit = process.env.VISUAL_AUDIT_CONFIG;
  const file = explicit ? (fs.existsSync(explicit) ? explicit : null) : findConfig(cwd);

  let user: Partial<Config> = {};
  if (file) {
    try {
      user = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Config>;
    } catch (err) {
      throw new Error(`Invalid ${CONFIG_FILENAME} at ${file}: ${(err as Error).message}`);
    }
  }

  const config: Config = {
    ...DEFAULT_CONFIG,
    ...user,
    budget: { ...DEFAULT_CONFIG.budget, ...(user.budget ?? {}) },
    auth: { ...DEFAULT_CONFIG.auth, ...(user.auth ?? {}) },
    browser: { ...DEFAULT_CONFIG.browser, ...(user.browser ?? {}) },
    suppress: { ...DEFAULT_CONFIG.suppress, ...(user.suppress ?? {}) },
  };

  // Environment wins over the file: it is how you override per machine / CI.
  if (process.env.VISUAL_AUDIT_BASE_URL) config.baseUrl = process.env.VISUAL_AUDIT_BASE_URL;
  if (process.env.VISUAL_AUDIT_CHROME) config.browser.executablePath = process.env.VISUAL_AUDIT_CHROME;
  if (process.env.VISUAL_AUDIT_ENGINE) {
    config.browser.engine = process.env.VISUAL_AUDIT_ENGINE as Config["browser"]["engine"];
  }
  if (process.env.VISUAL_AUDIT_CDP) {
    config.browser.mode = "attach";
    config.browser.cdpEndpoint = process.env.VISUAL_AUDIT_CDP;
  }
  if (process.env.VISUAL_AUDIT_STORAGE_STATE) config.auth.storageState = process.env.VISUAL_AUDIT_STORAGE_STATE;

  // Resolve relative paths against the config file location, not the CWD, so
  // the server behaves the same no matter where the client launches it from.
  const base = file ? path.dirname(file) : cwd;
  if (config.auth.storageState && !path.isAbsolute(config.auth.storageState)) {
    config.auth.storageState = path.resolve(base, config.auth.storageState);
  }
  if (!path.isAbsolute(config.suppress.sidecar)) {
    config.suppress.sidecar = path.resolve(base, config.suppress.sidecar);
  }
  if (!path.isAbsolute(config.suppress.cache)) {
    config.suppress.cache = path.resolve(base, config.suppress.cache);
  }

  return { config, source: file };
}
