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
import { compareEngines } from "../compare.js";
import { crawl } from "../crawl.js";
import { applyFix } from "../apply.js";
import { disposeBrowser, openPage, type OpenedPage } from "../driver/session.js";
import { applyPseudoLocale } from "../probes/conditions.js";
import { collectInPage } from "../probes/inpage.js";
import { drainDirty } from "../probes/runtime.js";
import type { ReauditReport } from "../incremental.js";
import type { BaselineDiffReport } from "../baseline.js";
import { baselineAction, latestSession, reaudit, remember, toIndex, type ServerState } from "../tools.js";
import { sessionDir } from "../sessions.js";
import { triage } from "../triage.js";
import type { AuditResult, Finding, RawFinding, Viewport } from "../types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const broken = path.join(root, "fixtures", "broken.html");
const reactMock = path.join(root, "fixtures", "react-mock.html");
const hmrPath = path.join(root, "fixtures", "hmr.html");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "visual-audit-"));
const { config } = loadConfig(root);
config.maxViewports = 6;
config.suppress = {
  sidecar: path.join(tmp, "suppressions.json"),
  cache: path.join(tmp, "cache.json"),
};

const vp = (width: number): Viewport => ({ width, height: 900, dpr: 1, label: `w${width}` });
const vp600 = (width: number): Viewport => ({ width, height: 600, dpr: 1, label: `w${width}` });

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

  check("translucent and wide-gamut backgrounds use the real backdrop", () => {
    const falsePositive = geometry.findings.filter(
      (f) =>
        f.rule === "text-same-as-background" &&
        !f.element.classes.includes("invisible-text") &&
        !f.element.classes.includes("important-white"),
    );
    assert.equal(
      falsePositive.length,
      0,
      `unexpected text-same-as-background: ${falsePositive
        .map((f) => `${f.element.selector} bg=${String(f.evidence.background)}`)
        .join(", ")}`,
    );
  });

  check("contrast ignores visually hidden and unpainted text", () => {
    const noisy = geometry.findings.filter(
      (f) =>
        f.rule === "low-contrast" &&
        (f.element.classes.includes("sr-only") || f.element.classes.includes("hidden-contrast")),
    );
    assert.equal(noisy.length, 0, `reported: ${noisy.map((f) => f.element.selector).join(", ")}`);
  });

  check("visibility: visible in a child wins over a hidden ancestor", () => {
    const visible = geometry.findings.find((f) => f.element.classes.includes("visible-child"));
    assert.ok(visible, "visible child of a hidden parent was skipped");
    assert.equal(visible?.rule, "low-contrast", `rule = ${visible?.rule}`);
  });

  check("icon ligatures are judged as UI components, not disappearing text", () => {
    const icon = geometry.findings.find((f) => f.element.classes.includes("icon-ligature"));
    assert.ok(icon, "the icon ligature was not reported at all");
    assert.equal(icon?.rule, "low-contrast", `rule = ${icon?.rule}`);
    assert.equal(icon?.evidence.iconLike, true, "iconLike missing");
    assert.notEqual(icon?.severity, "critical", `severity = ${icon?.severity}`);
  });

  const occlusion = await runAudit(config, {
    url: broken,
    mode: "deep",
    rules: ["interactive-occluded"],
    viewports: [vp(1024)],
    conditions: ["default"],
  });
  const overlay = occlusion.findings.find((f) => f.element.classes.includes("fixed-under-button"));
  const internal = occlusion.findings.find((f) => f.element.classes.includes("ribbon-button"));

  check("a fixed/sticky ancestor of the coverer is classified as an overlay", () => {
    assert.ok(overlay, `got: ${occlusion.findings.map((f) => f.element.selector).join(", ") || "nothing"}`);
    assert.equal(overlay?.evidence.overlayByDesign, true);
    assert.equal(overlay?.evidence.scrollTest, "clearable");
    assert.equal(overlay?.severity, "info");
    const root = overlay?.evidence.overlayRoot as { selector?: string; classes?: string[] } | null;
    assert.ok(root?.classes?.includes("fixed-bar"), `overlayRoot = ${JSON.stringify(root)}`);
  });

  check("an absolute coverer inside the same container stays critical", () => {
    assert.ok(internal, "the ribbon case disappeared");
    assert.equal(internal?.evidence.overlayByDesign, false);
    assert.equal(internal?.severity, "critical");
  });

  const occludedIndex = toIndex(occlusion) as { findings: Array<Record<string, unknown>> };
  const indexedOverlay = occludedIndex.findings.find((f) => f.id === overlay?.id);
  check("the index exposes overlayByDesign and the coverer", () => {
    const brief = indexedOverlay?.evidenceBrief as Record<string, unknown> | undefined;
    assert.equal(brief?.overlayByDesign, true);
    assert.equal(brief?.scrollTest, "clearable");
    const root = brief?.overlayRoot as { classes?: string[] } | null;
    assert.ok(root?.classes?.includes("fixed-bar"), `overlayRoot = ${JSON.stringify(root)}`);
    const coverer = brief?.coverer as { selector?: string } | null;
    assert.ok(coverer?.selector, "coverer selector missing");
  });

  const scrollPage = await openPage(config, { width: 1024, height: 600, dpr: 1, label: "scroll-test" });
  try {
    await scrollPage.page.setContent(
      "<!doctype html><html><body style=\"margin:0\">" +
        '<div style="height:2000px"></div>' +
        '<button id="clearable" style="position:absolute;top:500px;left:20px;width:200px;height:60px">Comprar</button>' +
        '<div style="position:fixed;left:0;right:0;bottom:0;height:140px;background:#eee">' +
        '<span style="display:block;height:100%"></span></div>' +
        "</body></html>",
    );
    const clearableRun = await scrollPage.page.evaluate(collectInPage, {
      maxElements: 4000,
      includeInfo: true,
      rules: ["interactive-occluded"],
      condition: "default",
    });
    const clearableFinding = clearableRun.findings.find((f) => f.element.id === "clearable");
    const clearableScrollY = await scrollPage.page.evaluate(() => window.scrollY);
    check("a fixed bar is info when the control becomes clickable after scrolling", () => {
      assert.ok(clearableFinding, "clearable control was not reported");
      assert.equal(clearableFinding?.severity, "info");
      assert.equal(clearableFinding?.evidence.overlayByDesign, true);
      assert.equal(clearableFinding?.evidence.scrollTest, "clearable");
    });
    check("the scroll test restores the page position", () => {
      assert.equal(clearableScrollY, 0);
    });

    await scrollPage.page.setContent(
      "<!doctype html><html><body style=\"margin:0\">" +
        '<button id="covered" style="position:absolute;top:100px;left:20px;width:200px;height:60px">Comprar</button>' +
        '<div style="position:fixed;inset:0;background:rgba(0,0,0,0.2)"></div>' +
        "</body></html>",
    );
    const coveredRun = await scrollPage.page.evaluate(collectInPage, {
      maxElements: 4000,
      includeInfo: true,
      rules: ["interactive-occluded"],
      condition: "default",
    });
    const coveredFinding = coveredRun.findings.find((f) => f.element.id === "covered");
    const coveredScrollY = await scrollPage.page.evaluate(() => window.scrollY);
    check("a control still covered after scrolling is critical", () => {
      assert.ok(coveredFinding, "covered control was not reported");
      assert.equal(coveredFinding?.severity, "critical");
      assert.equal(coveredFinding?.evidence.overlayByDesign, true);
      assert.equal(coveredFinding?.evidence.scrollTest, "still-occluded");
    });
    check("the scroll test restores the page after a failed attempt", () => {
      assert.equal(coveredScrollY, 0);
    });
  } finally {
    await scrollPage.close();
  }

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

  const baseRaw: RawFinding = {
    rule: "interactive-occluded",
    severity: "info",
    confidence: 0.5,
    element: {
      selector: "#triaged",
      tag: "button",
      id: "triaged",
      classes: [],
      testId: null,
      component: null,
      source: null,
      text: null,
    },
    bbox: { x: 0, y: 0, width: 100, height: 40 },
    evidence: { scrollTest: "clearable" },
    question: "clearable question",
    suppression: null,
  };
  const triaged = triage(
    [
      { raw: baseRaw, viewport: { width: 1024, height: 900, label: "w1024" }, condition: "default", pass: 1 },
      {
        raw: {
          ...baseRaw,
          severity: "critical",
          evidence: { scrollTest: "still-occluded" },
          question: "still-occluded question",
        },
        viewport: { width: 375, height: 900, label: "w375" },
        condition: "default",
        pass: 1,
      },
    ],
    { passes: 1, maxFindings: 10, sidecar: [] },
  );
  check("triage presents the evidence from the worst severity", () => {
    assert.equal(triaged.findings.length, 1);
    assert.equal(triaged.findings[0]?.severity, "critical");
    assert.equal(triaged.findings[0]?.evidence.scrollTest, "still-occluded");
    assert.equal(triaged.findings[0]?.atViewport.width, 375);
  });

  // ------------------------------------------------------- session persistence
  const persisted = await runAudit(config, {
    url: broken,
    mode: "fast",
    viewports: [vp(1024)],
    rules: ["text-same-as-background"],
  });
  const persistState: ServerState = { cfg: config, configSource: null, sessions: new Map() };
  remember(persistState, persisted);
  persistState.sessions.clear();

  check("a session survives the process that produced it", () => {
    const loaded = latestSession(persistState);
    assert.equal(loaded.sessionId, persisted.sessionId);
    assert.equal(loaded.findings.length, persisted.findings.length);
  });

  persistState.sessions.clear();
  check("an explicit session id also resolves from disk", () => {
    assert.equal(latestSession(persistState, persisted.sessionId).sessionId, persisted.sessionId);
  });

  persistState.sessions.clear();
  check("a corrupt session file is ignored, not fatal", () => {
    fs.writeFileSync(path.join(sessionDir(config), "s_deadbeefcafe.json"), "{not json", "utf8");
    assert.equal(latestSession(persistState).sessionId, persisted.sessionId);
  });

  const newer = { ...persisted, sessionId: "s_0123456789ab" };
  const viewState: ServerState = { cfg: config, configSource: null, sessions: new Map() };
  remember(viewState, persisted);
  remember(viewState, newer);
  latestSession(viewState, persisted.sessionId);
  check("viewing an old session does not make it the default", () => {
    assert.equal(latestSession(viewState).sessionId, newer.sessionId);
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

  const iconPage = await openPage(config, { width: 1024, height: 900, dpr: 1, label: "i18n-icon" });
  try {
    await iconPage.page.setContent(
      "<!doctype html><html><body>" +
        "<span id=\"icon-font\" style=\"font-family:'Material Icons'\">home</span>" +
        '<i id="icon-tag">menu</i>' +
        '<span id="real-text" style="font-family:Arial">home</span>' +
        "</body></html>",
    );
    await iconPage.page.evaluate(applyPseudoLocale, 0.4);
    const after = await iconPage.page.evaluate(() => ({
      iconFont: document.getElementById("icon-font")?.textContent ?? null,
      iconTag: document.getElementById("icon-tag")?.textContent ?? null,
      realText: document.getElementById("real-text")?.textContent ?? null,
    }));
    check("pseudo-localization leaves icon ligatures alone", () => {
      assert.equal(after.iconFont, "home", `icon font was localized: ${after.iconFont}`);
      assert.equal(after.iconTag, "menu", `icon tag was localized: ${after.iconTag}`);
      assert.notEqual(after.realText, "home", "real text was not localized");
    });
  } finally {
    await iconPage.close();
  }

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
  const inspected = await inspectElement(config, { url: broken, selector: ".invisible-text", projectRoot: root });
  check("inspect returns the cascade with source locations", () => {
    assert.equal(inspected.found, true, inspected.note);
    assert.ok(inspected.matched.length > 0, "no matched rules");
    const withSource = inspected.matched.find((m) => m.source && m.source.line > 0);
    assert.ok(withSource, `no rule carried file:line: ${JSON.stringify(inspected.matched.slice(0, 2))}`);
    assert.equal(inspected.computed.color, "rgb(255, 255, 255)");
  });

  check("inspect attributes Tailwind/CSS-in-JS tokens to project source", () => {
    assert.ok(
      inspected.usage.some((hit) => hit.token === "invisible-text" && hit.file.endsWith("broken.html")),
      JSON.stringify(inspected.usage),
    );
  });

  const reactInspect = await inspectElement(config, {
    url: reactMock,
    selector: "#target",
    projectRoot: root,
  });
  check("inspect returns the React component source for a CSS-in-JS/Tailwind element", () => {
    assert.equal(reactInspect.element?.component, "CheckoutHeading");
    assert.match(reactInspect.element?.source?.file ?? "", /Heading\.tsx$/);
    assert.equal(reactInspect.element?.source?.line, 42);
  });

  const mappedInspect = await inspectElement(config, {
    url: path.join(root, "fixtures", "sourcemap", "index.html"),
    selector: ".mapped",
    projectRoot: root,
  });
  check("inspect resolves a CSS source map to the original stylesheet", () => {
    const rule = mappedInspect.matched.find((m) => m.selector.includes(".mapped"));
    assert.ok(rule, `no .mapped rule: ${JSON.stringify(mappedInspect.matched.slice(0, 3))}`);
    assert.equal(rule?.sourceMap, true);
    assert.match(rule?.source?.file ?? "", /original\.scss$/);
    assert.equal(rule?.source?.line, 10);
    assert.ok(rule?.generatedSource?.file, "generated stylesheet location missing");
  });

  // ----------------------------------------------------------- webkit alone
  const webkitRun = await runAudit(config, {
    url: broken,
    engine: "webkit",
    mode: "fast",
    viewports: [vp(768)],
  });
  check("audits a page inside WebKit", () => {
    assert.equal(webkitRun.engine, "webkit");
    assert.ok(webkitRun.findings.length > 0, "no findings in webkit");
    const rules = new Set(webkitRun.findings.map((f) => f.rule));
    assert.ok(rules.has("text-same-as-background"), `rules: ${Array.from(rules).join(", ")}`);
  });

  const webkitAuto = await runAudit(config, { url: broken, engine: "webkit", mode: "fast" });
  check("breakpoint discovery falls back to the CSSOM without CDP", () => {
    assert.equal(webkitAuto.breakpoints.source, "css", `source = ${webkitAuto.breakpoints.source}`);
    assert.ok(webkitAuto.breakpoints.widths.includes(768), `widths: ${webkitAuto.breakpoints.widths.join(",")}`);
  });

  const webkitInspect = await inspectElement(config, {
    url: broken,
    selector: ".invisible-text",
    engine: "webkit",
  });
  check("inspect degrades honestly on WebKit (no CDP, no line numbers)", () => {
    assert.equal(webkitInspect.found, true, webkitInspect.note);
    assert.ok(webkitInspect.matched.length > 0, "no rules from CSSOM");
    assert.ok(
      webkitInspect.matched.every((m) => m.source === null),
      "CSSOM fallback must not invent source locations",
    );
    assert.match(webkitInspect.note, /CSSOM/);
  });

  // ------------------------------------------------------- cross-engine diff
  const comparison = await compareEngines(config, {
    url: path.join(root, "fixtures", "cross-engine.html"),
    engines: ["chromium", "webkit"],
    viewports: [vp(1024)],
    mode: "fast",
  });

  console.log(
    `  compare: ${comparison.summary.elementsCompared} elements -> ` +
      `${comparison.summary.roots} roots, ${comparison.summary.propagated} propagated, ` +
      `${comparison.summary.shifted} shifted`,
  );

  check("cross-engine comparison reports layout divergence", () => {
    assert.ok(comparison.summary.elementsCompared >= 5, `compared ${comparison.summary.elementsCompared}`);
    // Whether a native control diverges in SIZE is OS-dependent: Chrome on
    // Windows and WebKit disagree on the UA metrics, the Linux builds agree.
    // The platform-independent root assertion is the fill-available case below,
    // where the difference comes from engine behaviour instead of fonts.
    const classified =
      comparison.summary.byClass.layout +
      comparison.summary.byClass["native-control"] +
      comparison.summary.byClass["font-metric"];
    assert.ok(classified > 0, "nothing was classified");
    assert.equal(comparison.baseline.engine, "chromium");
    assert.equal(comparison.target.engine, "webkit");
  });

  check("native controls are counted but kept out of the layout list", () => {
    assert.ok(comparison.summary.byClass["native-control"] >= 3, `byClass: ${JSON.stringify(comparison.summary.byClass)}`);
    assert.ok(
      comparison.layoutDivergences.every((d) => d.class === "layout"),
      `non-layout entries leaked: ${comparison.layoutDivergences.map((d) => d.class).join(", ")}`,
    );
    assert.equal(comparison.summary.hidden["native-control"], comparison.summary.byClass["native-control"]);
  });

  const withNoise = await compareEngines(config, {
    url: path.join(root, "fixtures", "cross-engine.html"),
    engines: ["chromium", "webkit"],
    viewports: [vp(1024)],
    mode: "fast",
    includeNoise: true,
  });

  check("includeNoise brings the hidden classes back", () => {
    assert.ok(
      withNoise.layoutDivergences.some((d) => d.class === "native-control"),
      `classes: ${Array.from(new Set(withNoise.layoutDivergences.map((d) => d.class))).join(", ")}`,
    );
    assert.ok(
      withNoise.layoutDivergences.length > comparison.layoutDivergences.length,
      `${withNoise.layoutDivergences.length} should exceed ${comparison.layoutDivergences.length}`,
    );
    assert.match(withNoise.note, /Noise classes were included/);
  });

  check("containers of a diverging child are classified as propagated", () => {
    assert.ok(comparison.summary.propagated > 0, "nothing was classified as propagated");
  });

  check("position-only shifts are summarised instead of flooding the list", () => {
    const shifted = comparison.layoutDivergences.filter((d) => d.kind === "shifted");
    assert.ok(shifted.length <= 8, `${shifted.length} shifted entries listed`);
    assert.ok(comparison.summary.shifted >= 1, `summary.shifted = ${comparison.summary.shifted}`);
  });

  check("divergence entries carry enough to act on", () => {
    for (const d of comparison.layoutDivergences) {
      assert.ok(d.selector.length > 0, "missing selector");
      assert.ok(typeof d.delta.dw === "number", "missing delta");
      if (d.kind === "root") assert.ok(Number.isFinite(d.score));
    }
  });

  // -------------------------------------------- -webkit-fill-available bug
  const fillPath = path.join(root, "fixtures", "fill-available.html");
  const fillWebkit = await runAudit(config, {
    url: fillPath,
    engine: "webkit",
    mode: "fast",
    viewports: [vp600(800)],
  });

  check("detects -webkit-fill-available that escapes to viewport height", () => {
    const hits = fillWebkit.findings.filter((f) => f.rule === "fill-available-indefinite-height");
    assert.equal(
      hits.length,
      4,
      `got ${hits.length}: ${hits.map((h) => String(h.evidence.declaredBy)).join(", ")}`,
    );
    assert.ok(
      hits.every((h) => Number(h.evidence.height) >= 500),
      `heights: ${hits.map((h) => h.evidence.height).join(",")}`,
    );
  });

  check("does not flag fill-available resolved against a defined parent", () => {
    const declared = fillWebkit.findings
      .filter((f) => f.rule === "fill-available-indefinite-height")
      .map((f) => String(f.evidence.declaredBy));
    assert.ok(!declared.includes(".c2 .fill"), "flagged the flex case (definite height)");
    assert.ok(!declared.includes(".c4 .abs"), "flagged the absolute case (inset:0)");
  });

  const fillCompare = await compareEngines(config, {
    url: fillPath,
    engines: ["chromium", "webkit"],
    viewports: [vp600(800)],
    mode: "fast",
  });
  check("cross-engine diff flags the runaway height even without a rule", () => {
    const root = fillCompare.layoutDivergences.find((d) => d.kind === "root" && d.delta.dh > 500);
    assert.ok(
      root,
      `divergences: ${fillCompare.layoutDivergences.map((d) => `${d.kind}:${d.delta.dh}`).join(", ")}`,
    );
  });

  // ------------------------------------------------------------------- apply
  const applyBase = await runAudit(config, { url: broken, mode: "fast", viewports: [vp(1024)] });
  const whiteTarget = applyBase.findings.find(
    (f) => f.rule === "text-same-as-background" && f.element.classes.includes("invisible-text"),
  );
  const importantTarget = applyBase.findings.find(
    (f) => f.rule === "text-same-as-background" && f.element.classes.includes("important-white"),
  );

  const goodFix = await applyFix(config, {
    session: applyBase,
    findingIds: [whiteTarget!.id],
    patches: [{ selector: ".invisible-text", declarations: { color: "#111111" } }],
  });

  check("apply reports the target observation as fixed", () => {
    assert.equal(goodFix.target[0]?.status, "fixed", JSON.stringify(goodFix.target));
    assert.equal(goodFix.effective, true);
  });

  check("apply proves the declaration changed the computed value", () => {
    const effect = goodFix.applied[0]?.declarations[0];
    assert.ok(effect, "no declaration effect recorded");
    assert.equal(effect.changed, true);
    assert.equal(effect.before, "rgb(255, 255, 255)");
    assert.equal(effect.after, "rgb(17, 17, 17)");
  });

  check("apply says no source file was written", () => {
    assert.match(goodFix.note, /No source file was written/);
  });

  const inertFix = await applyFix(config, {
    session: applyBase,
    findingIds: [importantTarget!.id],
    patches: [{ selector: ".important-white", declarations: { color: "#111111" } }],
  });

  check("apply detects a declaration that loses to !important", () => {
    const effect = inertFix.applied[0]?.declarations[0];
    assert.ok(effect, "no declaration effect recorded");
    assert.equal(effect.changed, false, `changed=${effect.changed} after=${effect.after}`);
    assert.equal(inertFix.target[0]?.status, "still-present");
    assert.match(inertFix.note, /had no effect/);
  });

  const missingFix = await applyFix(config, {
    session: applyBase,
    findingIds: [whiteTarget!.id],
    patches: [{ selector: ".does-not-exist", declarations: { color: "red" } }],
  });

  check("apply flags a selector that matched nothing", () => {
    assert.equal(missingFix.applied[0]?.matched, 0);
    assert.equal(missingFix.effective, false);
    assert.equal(missingFix.target[0]?.status, "still-present");
  });

  // The classic bad fix: "resolve" low contrast by turning the text pure
  // white. The target disappears and a worse defect appears in its place.
  const collateralTarget = applyBase.findings.find((f) => f.element.classes.includes("brand-low"));
  const collateral = await applyFix(config, {
    session: applyBase,
    findingIds: [collateralTarget!.id],
    patches: [{ selector: ".brand-low", declarations: { color: "#ffffff" } }],
  });

  check("apply catches a 'fix' that creates a worse defect on the same element", () => {
    assert.equal(collateral.target[0]?.status, "fixed", JSON.stringify(collateral.target));
    assert.ok(
      collateral.regressions.some((r) => r.rule === "text-same-as-background"),
      `regressions: ${collateral.regressions.map((r) => r.rule).join(", ") || "none"}`,
    );
    assert.match(collateral.note, /new observation/);
  });

  // ------------------------------------------------------- incremental re-audit
  const hmrOpened: { page: OpenedPage | null } = { page: null };
  try {
    const hmrBaseline = await runAudit(config, {
      url: hmrPath,
      mode: "fast",
      viewports: [vp(1024)],
      keepOpen: true,
      onOpened: (opened) => {
        hmrOpened.page = opened;
      },
    });
    const baselineTarget = hmrBaseline.findings.find((f) => f.element.id === "target");
    const outsideTarget = hmrBaseline.findings.find((f) => f.element.id === "outside-target");
    check("the HMR fixture starts with in-scope and out-of-scope findings", () => {
      assert.ok(baselineTarget, `findings: ${hmrBaseline.findings.map((f) => f.element.selector).join(", ")}`);
      assert.ok(outsideTarget, "the out-of-scope control was not reported");
    });

    const liveState: ServerState = { cfg: config, configSource: null, sessions: new Map() };
    remember(liveState, hmrBaseline);
    liveState.live = { opened: hmrOpened.page!, sessionId: hmrBaseline.sessionId, url: hmrBaseline.url };

    await hmrOpened.page!.page.evaluate(() => {
      const target = document.getElementById("target");
      if (target) (target as HTMLElement).style.color = "#111111";
    });
    const fixed = (await reaudit(liveState, { scopes: ["#app"] })) as ReauditReport;
    check("a scoped re-audit resolves a finding fixed inside the scope", () => {
      assert.equal(fixed.live, true);
      assert.ok(fixed.delta.resolved.some((f) => f.id === baselineTarget?.id), JSON.stringify(fixed.delta));
      assert.ok(
        !fixed.delta.resolved.some((f) => f.selector === "#outside-target"),
        "an out-of-scope finding was reported as resolved",
      );
      assert.ok(!fixed.findings.some((f) => f.selector === "#target"), "fixed finding still present");
    });

    await hmrOpened.page!.page.evaluate(() => {
      const p = document.createElement("p");
      p.id = "target2";
      p.className = "bad";
      p.textContent = "New bad copy";
      document.getElementById("app")?.appendChild(p);
    });
    await hmrOpened.page!.page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    const dirty = await hmrOpened.page!.page.evaluate(drainDirty, false);
    check("HMR mutations mark their subtree dirty", () => {
      assert.ok(dirty.includes("#app"), JSON.stringify(dirty));
    });

    // No scopes: exercise the auto dirty-root path in reaudit().
    const incremental = (await reaudit(liveState, {})) as ReauditReport;
    check("a scoped re-audit reports only the dirty subtree", () => {
      assert.equal(incremental.live, true);
      assert.ok(
        incremental.delta.new.some((f) => f.selector === "#target2"),
        JSON.stringify(incremental.delta),
      );
      assert.ok(
        !incremental.findings.some((f) => f.selector === "#outside-target"),
        "scoped findings leaked outside the dirty subtree",
      );
      assert.ok(
        incremental.scopes.some((s) => s.selector === "#app" && s.matched > 0),
        JSON.stringify(incremental.scopes),
      );
    });
  } finally {
    if (hmrOpened.page) await hmrOpened.page.close().catch(() => {});
  }

  // ------------------------------------------------------- temporal baseline
  const baselineState: ServerState = { cfg: config, configSource: null, sessions: new Map() };
  remember(baselineState, geometry);
  const savedBaseline = (await baselineAction(baselineState, {
    action: "save",
    name: "smoke-baseline",
    sessionId: geometry.sessionId,
  })) as { saved: { name: string; findings: number; url: string } };
  check("a baseline is saved with the session's metadata", () => {
    assert.equal(savedBaseline.saved.name, "smoke-baseline");
    assert.ok(savedBaseline.saved.findings > 0, "baseline has no findings");
    assert.equal(savedBaseline.saved.url, geometry.url);
  });

  const listed = (await baselineAction(baselineState, { action: "list" })) as {
    baselines: Array<{ name: string; savedAt: string }>;
  };
  check("baselines are listed by name", () => {
    assert.ok(listed.baselines.some((b) => b.name === "smoke-baseline"), JSON.stringify(listed.baselines));
  });

  const same = (await baselineAction(baselineState, {
    action: "compare",
    name: "smoke-baseline",
    sessionId: geometry.sessionId,
  })) as BaselineDiffReport;
  check("comparing the same session produces no delta", () => {
    assert.equal(same.summary.new, 0);
    assert.equal(same.summary.resolved, 0);
    assert.equal(same.summary.changed, 0);
    assert.ok(same.summary.persisting > 0, "no persisting findings");
  });

  const fresh = (await baselineAction(baselineState, {
    action: "compare",
    name: "smoke-baseline",
  })) as BaselineDiffReport;
  check("a fresh audit against the baseline is stable", () => {
    assert.equal(fresh.summary.new, 0, `new: ${JSON.stringify(fresh.new.slice(0, 3))}`);
    assert.equal(fresh.summary.resolved, 0, `resolved: ${JSON.stringify(fresh.resolved.slice(0, 3))}`);
    assert.equal(fresh.summary.changed, 0, `changed: ${JSON.stringify(fresh.changed.slice(0, 3))}`);
    assert.ok(fresh.summary.persisting > 0, "nothing persisting");
  });

  const targetFinding = geometry.findings[0];
  const withoutTarget: AuditResult = {
    ...geometry,
    sessionId: "s_temporal_resolved",
    findings: geometry.findings.filter((f) => f.id !== targetFinding.id),
  };
  remember(baselineState, withoutTarget);
  const resolvedReport = (await baselineAction(baselineState, {
    action: "compare",
    name: "smoke-baseline",
    sessionId: withoutTarget.sessionId,
  })) as BaselineDiffReport;
  check("a finding missing from the current session is resolved", () => {
    assert.equal(resolvedReport.summary.resolved, 1, JSON.stringify(resolvedReport.summary));
    assert.equal(resolvedReport.resolved[0]?.id, targetFinding.id);
  });

  const extra: Finding = {
    ...targetFinding,
    id: "f_deadbeef",
    rule: "text-truncated",
    element: { ...targetFinding.element, selector: "#synthetic-new" },
    question: "Synthetic new finding?",
  };
  const withExtra: AuditResult = {
    ...geometry,
    sessionId: "s_temporal_new",
    findings: [...geometry.findings, extra],
  };
  remember(baselineState, withExtra);
  const newReport = (await baselineAction(baselineState, {
    action: "compare",
    name: "smoke-baseline",
    sessionId: withExtra.sessionId,
  })) as BaselineDiffReport;
  check("a finding absent from the baseline is new", () => {
    assert.ok(newReport.summary.new >= 1, JSON.stringify(newReport.summary));
    assert.ok(newReport.new.some((f) => f.id === extra.id), JSON.stringify(newReport.new));
  });

  const changedFinding: Finding = {
    ...targetFinding,
    severity: targetFinding.severity === "critical" ? "major" : "critical",
    bbox: { ...targetFinding.bbox, x: targetFinding.bbox.x + 20 },
  };
  const withChanged: AuditResult = {
    ...geometry,
    sessionId: "s_temporal_changed",
    findings: geometry.findings.map((f) => (f.id === targetFinding.id ? changedFinding : f)),
  };
  remember(baselineState, withChanged);
  const changedReport = (await baselineAction(baselineState, {
    action: "compare",
    name: "smoke-baseline",
    sessionId: withChanged.sessionId,
  })) as BaselineDiffReport;
  check("a finding with different severity/geometry is changed", () => {
    assert.equal(changedReport.summary.changed, 1, JSON.stringify(changedReport.summary));
    assert.equal(changedReport.changed[0]?.previousSeverity, targetFinding.severity);
  });

  const dropped = (await baselineAction(baselineState, { action: "drop", name: "smoke-baseline" })) as {
    dropped: boolean;
  };
  const afterDrop = (await baselineAction(baselineState, { action: "list" })) as {
    baselines: Array<{ name: string }>;
  };
  check("a baseline can be dropped", () => {
    assert.equal(dropped.dropped, true);
    assert.ok(!afterDrop.baselines.some((b) => b.name === "smoke-baseline"));
  });

  // ------------------------------------------------------------------- crawl
  const site = path.join(root, "fixtures", "site", "index.html");
  const dry = await crawl(config, { url: site, dryRun: true, maxRoutes: 10 });

  check("crawl discovers same-site routes without auditing them", () => {
    assert.equal(dry.dryRun, true);
    assert.equal(dry.audited, 0);
    const paths = dry.routes.map((r) => r.path.replaceAll(path.sep, "/"));
    assert.ok(paths.some((p) => p.endsWith("/a.html")), paths.join(", "));
    assert.ok(paths.some((p) => p.endsWith("/nested/c.html")), paths.join(", "));
    assert.ok(!paths.some((p) => p.includes("example.com")), "followed an external link");
    assert.ok(!paths.some((p) => p.endsWith(".png")), "followed an asset");
  });

  const sweep = await crawl(config, { url: site, maxRoutes: 10 });

  console.log(
    `  crawl: ${sweep.audited} routes audited -> ${sweep.summary.findingsTotal} findings, ` +
      `${sweep.clusters.length} clusters, ${sweep.durationMs}ms`,
  );

  check("crawl audits every route and keeps a session per route", () => {
    assert.ok(sweep.audited >= 4, `audited ${sweep.audited}`);
    assert.ok(
      sweep.routes.every((r) => Boolean(r.sessionId) || Boolean(r.error)),
      "a route came back without a session",
    );
    assert.ok(sweep.summary.findingsTotal > 0, "no findings across the site");
  });

  check("crawl runs routes in parallel without cross-talk", () => {
    assert.ok(sweep.concurrency >= 2, `concurrency = ${sweep.concurrency}`);
    const sessions = sweep.routes.map((r) => r.sessionId).filter(Boolean);
    assert.equal(new Set(sessions).size, sessions.length, "two routes shared a session id");
  });

  check("crawl aggregates one defect across routes instead of duplicating it", () => {
    const shared = sweep.clusters.find((c) => c.rule === "text-same-as-background");
    assert.ok(shared, `clusters: ${sweep.clusters.map((c) => c.rule).join(", ")}`);
    assert.equal(shared?.routes, 4, `routes = ${shared?.routes}`);
    assert.equal(shared?.instances, 4, `instances = ${shared?.instances}`);
  });

  check("crawl clusters carry a sample element for triage", () => {
    assert.ok(sweep.clusters.every((c) => c.sampleSelector.length > 0), "a cluster has no sampleSelector");
    assert.ok(sweep.clusters.some((c) => c.sampleText), "no cluster carried sample text");
  });

  // -------------------------------------------------------- frozen main thread
  const frozenStarted = Date.now();
  const frozenRun = await runAudit(config, {
    url: path.join(root, "fixtures", "loop-frozen.html"),
    mode: "fast",
    viewports: [vp(1024)],
  });
  const frozenMs = Date.now() - frozenStarted;

  check("a frozen page does not hang the audit (returns with tab-frozen)", () => {
    const signal = frozenRun.signals.find((sig) => sig.kind === "tab-frozen");
    assert.ok(signal, `signals: ${frozenRun.signals.map((sig) => sig.kind).join(", ") || "none"}`);
    assert.match(signal?.message ?? "", /main thread|frozen|loop/i);
    assert.ok(frozenMs < 20_000, `audit took ${frozenMs}ms (should bail out well under timeout)`);
  });

  // --------------------------------------------------------- React render storm
  const stormRun = await runAudit(config, {
    url: path.join(root, "fixtures", "loop-storm.html"),
    mode: "fast",
    viewports: [vp(1024)],
  });

  check("a React update loop is reported as a render storm signal", () => {
    const storm = stormRun.signals.find((sig) => sig.kind === "render-storm");
    const saturated = stormRun.signals.find((sig) => sig.kind === "main-thread-saturated");
    assert.ok(storm || saturated, `signals: ${JSON.stringify(stormRun.signals.map((s) => ({ kind: s.kind, msg: s.message })))}`);
    if (storm) {
      assert.match(storm.message, /commit|loop|re-render/i);
      assert.ok((storm.value ?? 0) >= 10, `storm value too low: ${storm.value}`);
    }
  });

  // -------------------------------------------------------- empty page guard
  const emptyRun = await runAudit(config, {
    url: path.join(root, "fixtures", "empty.html"),
    mode: "fast",
    viewports: [vp(1024)],
  });

  check("an empty page is reported as not rendered, not as clean", () => {
    assert.equal(emptyRun.page.rendered, false, JSON.stringify(emptyRun.page));
    const signal = emptyRun.signals.find((sig) => sig.kind === "page-not-rendered");
    assert.ok(signal, `signals: ${emptyRun.signals.map((sig) => sig.kind).join(", ") || "none"}`);
    assert.match(signal?.message ?? "", /does NOT mean the UI is clean/);
    assert.equal(emptyRun.findings.length, 0);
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
