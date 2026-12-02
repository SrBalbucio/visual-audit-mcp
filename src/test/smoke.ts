/**
 * Smoke test. Runs the real engine against real fixtures in a real browser.
 *
 *   npm run smoke
 *
 * This is deliberately not a unit test of each probe: the value of this server
 * is the end-to-end contract (render -> enumerate -> triage -> suppress), and
 * that is exactly what is easy to break.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../config.js";
import { runAudit } from "../audit.js";
import { scanArtifacts } from "../doctor.js";
import { inspectElement } from "../inspect.js";
import { disposeBrowser } from "../driver/session.js";
import type { Viewport } from "../types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const broken = path.join(root, "fixtures", "broken.html");
const reactMock = path.join(root, "fixtures", "react-mock.html");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "visual-audit-"));
const { config } = loadConfig(root);
config.maxViewports = 6;
config.suppress = {
  sidecar: path.join(tmp, "suppressions.json"),
  cache: path.join(tmp, "cache.json"),
};

const vp = (width: number): Viewport => ({ width, height: 900, dpr: 1, label: `w${width}` });

let failures = 0;
let passes = 0;

function check(name: string, fn: () => void): void {
  try {
    fn();
    passes += 1;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures += 1;
    console.error(`  FAIL ${name}`);
    console.error(`       ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
  }
}

async function main(): Promise<void> {
  console.log("visual-audit smoke\n");

  // ---------------------------------------------------------------- geometry
  const geometry = await runAudit(config, {
    url: broken,
    mode: "fast",
    viewports: [vp(375), vp(768), vp(1440)],
  });

  const rules = new Set(geometry.findings.map((f) => f.rule));
  console.log(
    `  audit: ${geometry.findings.length} findings from ${geometry.stats.collected} observations ` +
      `across ${geometry.viewports.length} viewports in ${geometry.durationMs}ms`,
  );
  console.log(`  rules: ${Array.from(rules).sort().join(", ")}\n`);

  check("finds text that is the same colour as the background", () => {
    assert.ok(rules.has("text-same-as-background"), "missing text-same-as-background");
  });
  check("finds content with zero height", () => {
    assert.ok(rules.has("zero-size-with-content"), "missing zero-size-with-content");
  });
  check("finds clipped overflow", () => {
    assert.ok(rules.has("overflow-clipped"), "missing overflow-clipped");
  });
  check("finds overlapping static siblings", () => {
    assert.ok(rules.has("overlap-static-siblings"), "missing overlap-static-siblings");
  });
  check("finds an occluded interactive element", () => {
    assert.ok(rules.has("interactive-occluded"), "missing interactive-occluded");
  });
  check("finds elements pushed off-screen", () => {
    assert.ok(rules.has("element-offscreen"), "missing element-offscreen");
  });
  check("finds low contrast", () => {
    assert.ok(rules.has("low-contrast"), "missing low-contrast");
  });

  check("every finding carries a question for the model", () => {
    for (const f of geometry.findings) {
      assert.ok(f.question && f.question.length > 20, `finding ${f.id} (${f.rule}) has no question`);
    }
  });

  check("ids are stable and unique", () => {
    const ids = geometry.findings.map((f) => f.id);
    assert.equal(new Set(ids).size, ids.length, "duplicate ids");
    assert.ok(ids.every((id) => /^f_[0-9a-f]{8}$/.test(id)), "id format changed");
  });

  // -------------------------------------------------------------- suppression
  check("data-visual-ok removes the finding entirely", () => {
    const hit = geometry.findings.find(
      (f) => f.rule === "overlap-static-siblings" && f.element.selector.includes("ok-stack"),
    );
    assert.equal(hit, undefined, `suppressed overlap was still reported: ${hit?.element.selector}`);
  });

  check("data-visual-expect keeps the finding, downgraded to info", () => {
    const expected = geometry.findings.find((f) => f.suppression?.mode === "expected");
    assert.ok(expected, "expected suppression never surfaced");
    assert.equal(expected?.severity, "info", "expected finding should be info");
  });

  check("suppressed observations are counted, not silently dropped", () => {
    assert.ok(geometry.stats.suppressed > 0, `stats.suppressed = ${geometry.stats.suppressed}`);
  });

  // -------------------------------------------------------------- breakpoints
  const auto = await runAudit(config, { url: broken, mode: "fast" });
  check("breakpoints are derived from the project CSS", () => {
    assert.equal(auto.breakpoints.source, "css", `source = ${auto.breakpoints.source}`);
    assert.ok(auto.breakpoints.widths.includes(768), `768 missing: ${auto.breakpoints.widths.join(",")}`);
    assert.ok(auto.breakpoints.widths.includes(480), `480 missing: ${auto.breakpoints.widths.join(",")}`);
  });
  check("the viewport matrix is bounded and includes breakpoint edges", () => {
    assert.ok(auto.viewports.length <= 6, `got ${auto.viewports.length} viewports`);
    assert.ok(auto.viewports.some((v) => v.width === 767 || v.width === 768 || v.width === 769));
  });

  // ------------------------------------------------------------------- react
  const react = await runAudit(config, { url: reactMock, mode: "fast", viewports: [vp(1024)] });
  check("resolves the nearest React component and source location", () => {
    const withSource = react.findings.find((f) => f.element.source);
    assert.ok(withSource, "no finding carried a React source location");
    assert.equal(withSource?.element.component, "CheckoutHeading");
    assert.ok(withSource?.element.source?.file.includes("Heading.tsx"));
    assert.equal(withSource?.element.source?.line, 42);
  });

  // ---------------------------------------------------------------- conditions
  const i18nPath = path.join(root, "fixtures", "i18n.html");

  const baseline = await runAudit(config, { url: i18nPath, mode: "fast", viewports: [vp(1024)] });
  check("the i18n fixture does not spill in default rendering", () => {
    const spill = baseline.findings.filter((f) => f.rule === "text-spills-outside-box");
    assert.equal(spill.length, 0, `spilled in default: ${JSON.stringify(spill[0]?.evidence)}`);
  });

  const localized = await runAudit(config, {
    url: i18nPath,
    mode: "fast",
    viewports: [vp(1024)],
    conditions: ["default", "pseudo-i18n"],
  });
  check("pseudo-localization exposes a text spill", () => {
    const spill = localized.findings.find(
      (f) => f.condition === "pseudo-i18n" && f.rule === "text-spills-outside-box",
    );
    assert.ok(spill, `got: ${localized.findings.map((f) => `${f.rule}/${f.condition}`).join(", ") || "nothing"}`);
  });

  const zoomed = await runAudit(config, {
    url: i18nPath,
    mode: "fast",
    viewports: [vp(1024)],
    conditions: ["text-zoom"],
  });
  check("text zoom 200% exposes a text spill", () => {
    const spill = zoomed.findings.find((f) => f.condition === "text-zoom" && f.rule === "text-spills-outside-box");
    assert.ok(spill, `got: ${zoomed.findings.map((f) => f.rule).join(", ") || "nothing"}`);
  });

  check("findings from different conditions never collapse into one id", () => {
    const ids = localized.findings.map((f) => f.id);
    assert.equal(new Set(ids).size, ids.length, "duplicate id across conditions");
  });

  check("finds affordances carried only by a shadow", () => {
    assert.ok(
      geometry.findings.some((f) => f.rule === "forced-colors-shadow-only"),
      "missing forced-colors-shadow-only",
    );
  });

  check("finds an icon that exists only as a background image", () => {
    assert.ok(
      geometry.findings.some((f) => f.rule === "forced-colors-background-image"),
      "missing forced-colors-background-image",
    );
  });

  // ------------------------------------------------------------------ inspect
  const inspected = await inspectElement(config, { url: broken, selector: ".invisible-text" });
  check("inspect returns the cascade with source locations", () => {
    assert.equal(inspected.found, true, inspected.note);
    assert.ok(inspected.matched.length > 0, "no matched rules");
    const withSource = inspected.matched.find((m) => m.source && m.source.line > 0);
    assert.ok(withSource, `no rule carried file:line: ${JSON.stringify(inspected.matched.slice(0, 2))}`);
    assert.equal(inspected.computed.color, "rgb(255, 255, 255)");
  });

  // --------------------------------------------------------- production guard
  check("artifact scan catches attributes that reached a build", () => {
    const dist = path.join(tmp, "dist");
    fs.mkdirSync(dist, { recursive: true });
    fs.writeFileSync(
      path.join(dist, "app.js"),
      'const a="data-visual-ok=\\"overlap\\"";const b="data-visual-expect";',
      "utf8",
    );
    fs.writeFileSync(path.join(dist, "clean.js"), 'const ok="nothing here";', "utf8");
    const scan = scanArtifacts(dist);
    assert.equal(scan.totalAttributes, 2, `attributes = ${scan.totalAttributes}`);
    assert.equal(scan.offenders.length, 1, `offenders = ${scan.offenders.length}`);
    assert.equal(scan.offenders[0].file, "app.js");
  });

  console.log(`\n${passes} passed, ${failures} failed`);
  await disposeBrowser();
  if (failures > 0) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  await disposeBrowser();
  process.exit(1);
});
