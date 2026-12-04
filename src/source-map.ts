import fs from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Minimal Source Map v3 reader for CSS.
 *
 * Chrome exposes the map URL on `CSS.styleSheetAdded`, but the rule location is
 * still in the generated stylesheet. This decodes just enough of the map to
 * turn that location back into the original stylesheet line.
 */

export interface RawSourceMap {
  version: number;
  file?: string;
  sourceRoot?: string;
  sources: string[];
  names?: string[];
  mappings: string;
}

interface Segment {
  generatedColumn: number;
  sourceIndex?: number;
  originalLine?: number;
  originalColumn?: number;
  nameIndex?: number;
}

export interface DecodedSourceMap {
  sources: string[];
  lines: Segment[][];
}

export interface OriginalPosition {
  source: string;
  line: number;
  column: number;
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_VALUES = new Map<string, number>();
for (let i = 0; i < BASE64.length; i++) BASE64_VALUES.set(BASE64[i], i);

function decodeVlq(input: string, start: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let index = start;
  while (index < input.length) {
    const digit = BASE64_VALUES.get(input[index]);
    if (digit === undefined) throw new Error("invalid VLQ");
    index += 1;
    const continuation = (digit & 32) !== 0;
    result += (digit & 31) << shift;
    if (!continuation) break;
    shift += 5;
  }
  const negative = (result & 1) === 1;
  result >>= 1;
  return { value: negative ? -result : result, next: index };
}

export function decodeMappings(mappings: string): DecodedSourceMap {
  const lines: Segment[][] = [];
  let sourceIndex = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let nameIndex = 0;

  for (const generatedLine of mappings.split(";")) {
    const segments: Segment[] = [];
    let generatedColumn = 0;
    if (generatedLine.length > 0) {
      for (const rawSegment of generatedLine.split(",")) {
        if (!rawSegment) continue;
        let cursor = 0;
        const fields: number[] = [];
        while (cursor < rawSegment.length) {
          const decoded = decodeVlq(rawSegment, cursor);
          fields.push(decoded.value);
          cursor = decoded.next;
        }
        generatedColumn += fields[0] ?? 0;
        const segment: Segment = { generatedColumn };
        if (fields.length >= 4) {
          sourceIndex += fields[1];
          originalLine += fields[2];
          originalColumn += fields[3];
          segment.sourceIndex = sourceIndex;
          segment.originalLine = originalLine;
          segment.originalColumn = originalColumn;
        }
        if (fields.length >= 5) {
          nameIndex += fields[4];
          segment.nameIndex = nameIndex;
        }
        segments.push(segment);
      }
    }
    lines.push(segments);
  }

  return { sources: [], lines };
}

function resolveSources(map: RawSourceMap, mapUrl: string): string[] {
  const root = map.sourceRoot ?? "";
  return map.sources.map((source) => {
    const combined = root ? root.replace(/\/?$/, "/") + source : source;
    try {
      return new URL(combined, mapUrl).href;
    } catch {
      return combined;
    }
  });
}

export function originalPositionFor(
  map: DecodedSourceMap,
  line: number,
  column: number,
): OriginalPosition | null {
  let segments = map.lines[line];
  if (!segments || segments.length === 0) {
    // A generated position with no segment on its line inherits the previous
    // line's last mapping.
    for (let previous = line - 1; previous >= 0; previous--) {
      const candidate = map.lines[previous];
      if (candidate && candidate.length > 0) {
        segments = candidate;
        break;
      }
    }
  }
  if (!segments || segments.length === 0) return null;

  let chosen: Segment | null = null;
  for (const segment of segments) {
    if (segment.generatedColumn > column) break;
    if (segment.sourceIndex !== undefined && segment.originalLine !== undefined && segment.originalColumn !== undefined) {
      chosen = segment;
    }
  }
  if (!chosen) return null;
  const source = map.sources[chosen.sourceIndex as number];
  if (!source) return null;
  return { source, line: (chosen.originalLine as number) + 1, column: (chosen.originalColumn as number) + 1 };
}

async function fetchText(url: string): Promise<string | null> {
  try {
    if (url.startsWith("file:")) {
      return fs.readFileSync(fileURLToPath(url), "utf8");
    }
    if (url.startsWith("data:")) {
      const comma = url.indexOf(",");
      if (comma === -1) return null;
      const meta = url.slice(5, comma);
      const payload = url.slice(comma + 1);
      return meta.includes(";base64")
        ? Buffer.from(payload, "base64").toString("utf8")
        : decodeURIComponent(payload);
    }
    if (!/^https?:/i.test(url)) return null;
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) return null;
    return await response.text();
  } catch {
    return null;
  }
}

const cache = new Map<string, Promise<DecodedSourceMap | null>>();

export async function loadSourceMap(mapUrl: string): Promise<DecodedSourceMap | null> {
  const existing = cache.get(mapUrl);
  if (existing) return existing;
  const task = (async () => {
    const text = await fetchText(mapUrl);
    if (!text) return null;
    try {
      const raw = JSON.parse(text) as RawSourceMap;
      if (!raw || raw.version !== 3 || typeof raw.mappings !== "string" || !Array.isArray(raw.sources)) {
        return null;
      }
      const decoded = decodeMappings(raw.mappings);
      decoded.sources = resolveSources(raw, mapUrl);
      return decoded;
    } catch {
      return null;
    }
  })();
  cache.set(mapUrl, task);
  return task;
}
