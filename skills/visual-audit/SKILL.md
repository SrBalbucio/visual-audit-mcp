---
name: visual-audit
description: Enumerate suspicious visual and layout conditions in a web UI and hand them to you for judgement. Use when the task involves visual bugs on an HTML/CSS/JS/TS/React page — text that disappeared, content clipped or overflowing, components overlapping or off-screen, layout breaking at certain widths, contrast failures, an element that vanishes under a fixed bar — or when the user mentions Safari/WebKit looking different from Chrome, or asks to audit/review a page, a Storybook story, or a whole app. Also use before claiming a CSS fix works.
---

# Visual audit

A server that renders the page in a real browser, enumerates everything that looks suspicious, and
gives you the evidence. **It never decides whether something is a bug.** That judgement is yours,
and it is the whole point: the tool forces you to look at the places you would otherwise discover
three sessions later.

## The one rule

A finding is an **observation**, not a verdict.

```
"text-same-as-background": color rgb(255,255,255) on rgb(255,255,255), ratio 1.05
```

is a fact. Whether it is a bug, a design choice, or a decorative element is yours to decide. Never
report a finding to the user as a defect without checking it. `confidence` is how sure the
*measurement* is, not whether it matters.

## Cost model

| Tool | Cost | Rule |
|---|---|---|
| `visual_audit` | one render per viewport | the default entry point |
| `visual_describe` | **tokens** (PNG per finding) | only for findings you will actually judge |
| `visual_inspect` | one render per call | only when you need to know why |
| `visual_compare` | **two full audits** | only when the question is about engines |
| `visual_crawl` | routes × audit | `dryRun` first, always |
| `visual_apply` | one audit | before editing CSS, not after |
| `visual_recheck` | partial audit | after editing, on the findings you touched |
| `visual_reaudit` | scoped audit | after an HMR edit, on a live page or with explicit `scopes` |
| `visual_baseline` | one render on compare | after a refactor/release, not on every edit |

The two-stage output exists so you don't drown: `visual_audit` returns an index with no images,
`visual_describe` returns crops for the ids you choose. **Never call `visual_describe` without
ids** on a page with many findings — you will burn the context on the wrong ten.

## The loop

```
visual_audit(url)
    ↓  read the index, pick the findings that matter
visual_describe(sessionId, [ids])       ← now you can see them
    ↓  need the cause?
visual_inspect(url, selector)           ← computed values + every matching rule
    ↓  have a hypothesis?
visual_apply(sessionId, ids, patches)   ← proves it in the browser, writes nothing
    ↓  edit the real file
visual_recheck(sessionId, ids)          ← "resolved" / "present" / "moved"
```

Skip steps when the answer is obvious. Do not skip `visual_apply` when you are about to change a
layout rule you don't fully understand — it costs one render and prevents the "fixed it, broke
something else" cycle.

With a dev server and HMR, keep the page alive and avoid reloading:

```
visual_audit(url, keepOpen: true)
    ↓  edit the component (Vite/Fast Refresh applies in place)
visual_reaudit()                                  ← uses the dirty roots HMR touched
visual_reaudit({ scopes: ["#checkout"] })         ← or name the changed subtrees
```

## Choosing the entry point

| Situation | Start with |
|---|---|
| One page / one Storybook story | `visual_audit` |
| "Does it break on mobile?" | `visual_audit` (viewports come from the project's own breakpoints) |
| "Safari looks different" / WebKit | `visual_compare` (default chromium vs webkit) |
| Whole app, many routes | `visual_crawl` with `dryRun: true` first |
| A bug you already see, want the cause | `visual_inspect` directly |
| An i18n/long-text suspicion | `visual_audit` with `conditions: ["pseudo-i18n"]` |
| Accessibility text zoom | `conditions: ["text-zoom"]` |

### Storybook

Storybook is the best target: deterministic, no auth, no session. Use the iframe URL, not the
manager:

```
http://localhost:6006/iframe.html?id=<story-id>&viewMode=story
```

Use `localhost`, not `127.0.0.1`: Storybook's dev server rejects hosts outside `allowedHosts`,
and the failure mode is an empty story that looks exactly like a clean page.

Get ids from `http://localhost:6006/index.json`. For a sweep, pass them as `routes` (or a
`--routes-file` JSON array) instead of crawling — Storybook does not link stories with `<a>`.

## Reading the evidence

Before classifying, look at what the finding actually measured:

- `reproduced: "2/2"` — stable. `"1/2"` or `stable: false` means the layout is not deterministic;
  do not chase it, report it.
- `viewportWidths` — a rule that fires at exactly one width is usually a real responsive bug;
  one that fires everywhere is usually a token or a component.
- `cluster.instances` — one cause, many elements. Fix the component, not the element.
- `gradientOrImage: true` — contrast is **estimated** (the background is not a flat colour).
  Say so; don't call it a definite failure.
- `overlayByDesign: true` — the coverer sits under a `fixed`/`sticky` ancestor. `scrollTest:
  "clearable"` means the control becomes clickable after scrolling (usually an action bar);
  `"still-occluded"` means it remains covered and is a real bug.
- `iconLike: true` — an icon font ligature, judged at 3:1 as a UI component, not 4.5:1 as text.
- `signals` — console errors, hydration warnings, layout shifts, elements that appeared and were
  removed within 500ms. These are not findings, and they are often the real problem.

## Triage: three buckets, three actions

**Real** → `visual_apply` the hypothesis if it is not obvious, then fix the source.

**Intended** → suppress it, with a reason and an expiry:

```
visual_suppress(findingId, why: "stacked cards by design", until: "2027-01-01")
```

Prefer `data-visual-ok` (never reported again) over `data-visual-expect` (still reported, as info)
only when you are sure. Put the attribute on the **component root**, not the leaf: the scanner walks
up eight ancestors, so one attribute covers the whole cluster. Never suppress globally to make a
report quiet — that is how a tool becomes a rubber stamp.

**Noise** → it is a detector bug, not a finding. Do not lower a threshold or add a blanket
suppression. Reproduce it in a fixture, add a test, fix the rule. If you cannot, report it as a
tool defect.

## Cross-engine

`visual_compare` returns four kinds of layout divergence:

- `root` — size or line count changed and no descendant changed. **The likely cause.**
- `propagated` — a descendant changed too. Probably a consequence, not the cause.
- `shifted` — position only. Almost always the vertical cascade of an earlier size change. It is
  summarised, not listed, because it is noise.
- `missing` — the element exists in one engine only.

Report `findingsOnlyInTarget` and `root` divergences. Do not report `shifted` as bugs. Remember
that native controls and `system-ui` differ by a few pixels in every engine — that is expected, not
a defect.

## HMR / incremental

`visual_audit({ keepOpen: true })` keeps the page alive. After a Vite/Fast Refresh edit, call
`visual_reaudit` with the changed selectors, or omit them to use the dirty roots recorded by the
DOM observer. It re-scans only those subtrees at the baseline viewports and returns
`new` / `changed` / `resolved` / `persisting`; its `sessionId` works with `visual_describe`.
Without a live page, pass `scopes` and it reloads once. `keepOpen` only supports the default
condition. Auto-detection sees structural DOM changes; a CSS-only HMR update may need explicit
`scopes`.

## Attribution

- `element.component` / `element.source` come from the React fiber and only exist in dev builds.
- `usage` (describe and inspect) lists candidate `file:line` sites found by scanning the project for
  the element's classes, id, test-id and component name. Markup is prioritized, results are capped
  (3 per token) and cached. Treat it as a lead, not the exact JSX line.
- `visual_inspect` with `sourceMap: true` means the CSS rule was mapped back to its original
  stylesheet; `generatedSource` keeps the served CSS location. WebKit/Firefox have no CDP, so no CSS
  source-map remap.
- CSS-in-JS generated class names (`css-1x2y3z`) often do not appear in source. Prefer the React
  component source or inspect the styled definition.

## Temporal baseline
`visual_baseline` saves an audit under a name and compares a later run against it: `save` → edit or
deploy → `compare`. `compare` without `sessionId` re-audits the baseline URL at the same
engine/viewports/conditions/mode. The report returns `new` / `resolved` / `changed` / `persisting`
plus a per-rule summary; `persisting` is only counted. This is a temporal diff of observations, not
a screenshot approval workflow. Baselines are machine-local and engine/viewport-specific. Pass a
**full audit** session to `compare`; a scoped `visual_reaudit` session is a subset and would make the
whole baseline look resolved.

## Anti-patterns

- Auditing every route of a large app "just to see". Crawl with `dryRun`, then pick.
- Describing 40 findings to "be thorough". Judge the top ten; describe more only if needed.
- Calling every `low-contrast` a bug. Many are brand choices or large-text exceptions — check
  `fontSizePx` and `bold` against the required ratio.
- Treating `shifted` divergences, or a fixed-bar occlusion with `scrollTest: "clearable"`, as defects.
- Treating a `usage` candidate as the exact JSX line. It is a source-scan lead, not a mapping.
- Editing CSS to fix something, then running a full audit to check. Use `visual_recheck`, or
  `visual_reaudit` with the changed subtree when the page is live.
- Suppressing to silence. A suppression without `why` and `until` is a deleted test.
- Trusting one engine. If the user cares about Safari, it is `visual_compare`, not a second
  `visual_audit`.

## Limits to remember

- One engine per audit; `attach` (CDP) is Chromium-only.
- `visual_inspect` returns `file:line` only on Chromium. On WebKit/Firefox it reads the CSSOM:
  selectors and declarations are accurate, line numbers and cross-origin sheets are not.
- Breakpoints are derived from the project's CSS. On WebKit that falls back to CSSOM, so
  cross-origin stylesheets can be missed.
- `visual_crawl` follows links. A `pushState`-only SPA without `<a href>` needs `routes: [...]`.
- Screenshots show the element at one viewport. If a finding is reported only at 375px, describe it
  at that width — the crop uses `atViewport`.
- Nothing is written to your source files. `visual_apply` mutates one throwaway page. Session
  bookkeeping lives under `.visual-audit/sessions/` (machine-local; keep `.visual-audit/` in your
  `.gitignore`).

## Suppressions must never ship

`data-visual-ok` / `data-visual-expect` are development-only. They are stripped from production by
the Babel plugin, and the build fails if one survives through the Vite/Rollup guard. After adding a
suppression, run:

```
visual_doctor(artifactsDir: "dist")
```

If it reports attributes in the build output, the strip plugin is not wired up — fix that before
anything else.

## Install

The MCP server and this skill are registered separately. The setup command does both:

```bash
npx visual-audit-mcp --init --write
```

It merges the server config for every harness it can edit safely and copies this directory to the
matching skills root (`.opencode/skills`, `.claude/skills`, `.cursor/skills`, `.agents/skills`,
`.github/skills`, or the global equivalents with `--global`). An installed copy carries a
`.visual-audit-install.json` manifest; if you edit it, later runs skip it instead of overwriting —
use `--force` only when you mean to replace your edits (a `.bak` is kept). `--no-skill` installs
only the config.
