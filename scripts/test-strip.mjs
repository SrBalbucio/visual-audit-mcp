/**
 * Proves the production guarantee, mechanically.
 *
 *   node scripts/test-strip.mjs
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { transformSync } from "@babel/core";

const require = createRequire(import.meta.url);
const plugin = require("../plugins/strip-visual-ok.cjs");

const INPUT = `
const A = () => (
  <div visualOk="overlap-static-siblings; why=card stack; until=2027-01-01" className="a">
    <span visualExpect="low-contrast">hi</span>
    <p data-visual-ok="tiny-hit-target" data-visual-expect="low-contrast">raw</p>
    <b visualOk>flag</b>
  </div>
);
`;

function transform(production) {
  return transformSync(INPUT, {
    configFile: false,
    babelrc: false,
    parserOpts: { plugins: ["jsx"] },
    plugins: [[plugin, { production }]],
  }).code;
}

let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL ${name}`);
    console.error(`       ${err.message.split("\n")[0]}`);
  }
};

const dev = transform(false);
const prod = transform(true);

console.log("visual-audit strip plugin\n");

check("dev rewrites visualOk into data-visual-ok", () => {
  assert.match(dev, /data-visual-ok="overlap-static-siblings; why=card stack; until=2027-01-01"/);
  assert.doesNotMatch(dev, /visualOk/);
});

check("dev rewrites visualExpect into data-visual-expect", () => {
  assert.match(dev, /data-visual-expect="low-contrast"/);
  assert.doesNotMatch(dev, /visualExpect/);
});

check("dev gives a valueless prop a wildcard value", () => {
  assert.match(dev, /data-visual-ok="\*"/);
});

check("dev keeps hand-written data attributes", () => {
  assert.match(dev, /data-visual-ok="tiny-hit-target"/);
});

check("production contains no audit attribute at all", () => {
  assert.doesNotMatch(prod, /data-visual-ok/);
  assert.doesNotMatch(prod, /data-visual-expect/);
  assert.doesNotMatch(prod, /visualOk/);
  assert.doesNotMatch(prod, /visualExpect/);
});

check("production keeps the element and its other props", () => {
  assert.match(prod, /className="a"/);
  assert.match(prod, /<span>hi<\/span>/);
  assert.match(prod, /<p>raw<\/p>/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
