import fs from "node:fs";
import path from "node:path";

/**
 * Project source scanner.
 *
 * React dev builds expose `_debugSource`, but Tailwind utilities, CSS-in-JS
 * class names and non-React markup do not carry a source location in the DOM.
 * This scans the project source for the element's class/id/test-id/component
 * tokens and returns candidate usage sites. A candidate is an observation, not
 * a verdict: the same utility can appear in many components.
 */

export type SourceTokenKind = "class" | "id" | "testid" | "component";

export interface SourceToken {
  value: string;
  kind: SourceTokenKind;
}

export interface SourceHit {
  file: string;
  line: number;
  column: number;
  token: string;
  kind: SourceTokenKind;
}

export interface SourceScanResult {
  hits: SourceHit[];
  scannedFiles: number;
  truncated: boolean;
}

const EXTENSIONS = new Set([
  ".html", ".htm", ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts",
  ".vue", ".svelte", ".astro", ".php", ".erb", ".twig", ".hbs", ".ejs", ".pug",
  ".mdx", ".css", ".scss", ".sass", ".less", ".styl",
]);

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", "coverage", ".next", ".nuxt",
  ".svelte-kit", ".visual-audit", "vendor", ".turbo", ".cache",
]);

const MAX_FILES = 3000;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 24 * 1024 * 1024;
const MAX_TOKENS = 400;
const MAX_CANDIDATES_PER_TOKEN = 16;
const MAX_HITS_PER_TOKEN = 3;
const CACHE_TTL_MS = 10_000;

const MARKUP_EXTENSIONS = new Set([
  ".html", ".htm", ".jsx", ".tsx", ".vue", ".svelte", ".astro", ".php", ".erb",
  ".twig", ".hbs", ".ejs", ".pug", ".mdx",
]);
const SCRIPT_EXTENSIONS = new Set([".js", ".ts", ".mjs", ".cjs", ".mts", ".cts"]);

function filePriority(file: string): number {
  const extension = path.extname(file).toLowerCase();
  if (MARKUP_EXTENSIONS.has(extension)) return 0;
  if (SCRIPT_EXTENSIONS.has(extension)) return 1;
  return 2;
}

// Starts at a letter/digit so selectors like `.card` and `#hero` index `card`
// and `hero`. Includes the characters Tailwind arbitrary values use.
const TOKEN_RE = /[A-Za-z0-9_][A-Za-z0-9_:./[\]%#()!-]*/g;

const KIND_PRIORITY: Record<SourceTokenKind, number> = {
  component: 0,
  testid: 1,
  id: 2,
  class: 3,
};

interface CacheEntry {
  files: string[];
  indexed: Set<string>;
  hits: Map<string, SourceHit[]>;
  builtAt: number;
  truncated: boolean;
}

const caches = new Map<string, CacheEntry>();

function isSourceFile(file: string): boolean {
  return EXTENSIONS.has(path.extname(file).toLowerCase());
}

function walk(root: string): { files: string[]; truncated: boolean } {
  const files: string[] = [];
  let truncated = false;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files.length >= MAX_FILES) {
        truncated = true;
        break;
      }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        stack.push(path.join(dir, entry.name));
      } else if (entry.isFile() && isSourceFile(entry.name)) {
        files.push(path.join(dir, entry.name));
      }
    }
    if (files.length >= MAX_FILES) {
      truncated = true;
      break;
    }
  }
  return { files, truncated };
}

function sortFiles(files: string[]): string[] {
  return files.sort(
    (a, b) => filePriority(a) - filePriority(b) || a.localeCompare(b),
  );
}

function cacheFor(root: string): CacheEntry {
  const key = path.resolve(root);
  const existing = caches.get(key);
  if (existing && Date.now() - existing.builtAt < CACHE_TTL_MS) return existing;
  const walked = walk(key);
  const cache: CacheEntry = {
    files: sortFiles(walked.files),
    indexed: new Set(),
    hits: new Map(),
    builtAt: Date.now(),
    truncated: walked.truncated,
  };
  caches.set(key, cache);
  return cache;
}

function normalizeTokens(tokens: SourceToken[]): SourceToken[] {
  const seen = new Set<string>();
  const out: SourceToken[] = [];
  for (const token of tokens) {
    const value = token.value.trim();
    if (value.length < 2 || value.length > 120) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    out.push({ value, kind: token.kind });
    if (out.length >= MAX_TOKENS) break;
  }
  return out;
}

function addHit(cache: CacheEntry, root: string, hit: SourceHit): void {
  const list = cache.hits.get(hit.token) ?? [];
  if (list.length >= MAX_CANDIDATES_PER_TOKEN) return;
  if (list.some((existing) => existing.file === hit.file && existing.line === hit.line)) return;
  list.push({ ...hit, file: path.relative(root, hit.file).replaceAll(path.sep, "/") });
  cache.hits.set(hit.token, list);
}

/**
 * Scan the project once per token set. The file list and token index are
 * cached for a short TTL so repeated describe calls in a dev loop do not rescan
 * the whole repository.
 */
export function scanSources(root: string, tokens: SourceToken[]): SourceScanResult {
  const wanted = normalizeTokens(tokens);
  if (wanted.length === 0) return { hits: [], scannedFiles: 0, truncated: false };

  const resolvedRoot = path.resolve(root);
  const cache = cacheFor(resolvedRoot);
  const pending = new Map<string, SourceTokenKind>();
  for (const token of wanted) {
    if (cache.indexed.has(token.value)) continue;
    // Keep the highest-priority kind when a value appears in more than one role.
    const previous = pending.get(token.value);
    if (!previous || KIND_PRIORITY[token.kind] < KIND_PRIORITY[previous]) pending.set(token.value, token.kind);
  }

  let scannedFiles = 0;
  if (pending.size > 0) {
    const pendingSet = new Set(pending.keys());
    let bytes = 0;
    for (const file of cache.files) {
      if (bytes >= MAX_TOTAL_BYTES) {
        cache.truncated = true;
        break;
      }
      let stat: fs.Stats;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (stat.size > MAX_FILE_BYTES) continue;
      let content: string;
      try {
        content = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      if (content.includes("\u0000")) continue;
      bytes += stat.size;
      scannedFiles += 1;
      const lines = content.split(/\r?\n/);
      for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        const line = lines[lineIndex];
        TOKEN_RE.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = TOKEN_RE.exec(line)) !== null) {
          const value = match[0];
          if (!pendingSet.has(value)) continue;
          addHit(cache, resolvedRoot, {
            file,
            line: lineIndex + 1,
            column: match.index + 1,
            token: value,
            kind: pending.get(value) as SourceTokenKind,
          });
        }
      }
    }
    for (const token of pending.keys()) cache.indexed.add(token);
  }

  const hits: SourceHit[] = [];
  for (const token of wanted) {
    const tokenHits = (cache.hits.get(token.value) ?? [])
      .slice()
      .sort(
        (a, b) =>
          filePriority(a.file) - filePriority(b.file) ||
          a.file.localeCompare(b.file) ||
          a.line - b.line,
      )
      .slice(0, MAX_HITS_PER_TOKEN);
    for (const hit of tokenHits) hits.push({ ...hit, kind: token.kind });
  }
  hits.sort(
    (a, b) =>
      KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind] ||
      filePriority(a.file) - filePriority(b.file) ||
      a.file.localeCompare(b.file) ||
      a.line - b.line,
  );

  return { hits, scannedFiles, truncated: cache.truncated };
}

export function tokensForElement(element: {
  classes?: string[];
  id?: string | null;
  testId?: string | null;
  component?: string | null;
}): SourceToken[] {
  const tokens: SourceToken[] = [];
  if (element.component) tokens.push({ value: element.component, kind: "component" });
  if (element.testId) tokens.push({ value: element.testId, kind: "testid" });
  if (element.id) tokens.push({ value: element.id, kind: "id" });
  for (const value of element.classes ?? []) tokens.push({ value, kind: "class" });
  return tokens;
}

export function hitsForElement(
  element: { classes?: string[]; id?: string | null; testId?: string | null; component?: string | null },
  hits: SourceHit[],
): SourceHit[] {
  const wanted = new Set(tokensForElement(element).map((token) => token.value));
  return hits.filter((hit) => wanted.has(hit.token));
}
