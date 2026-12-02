# visual-audit-mcp

MCP server que **enumera condições visuais suspeitas** em páginas HTML/CSS/JS/TS/React e entrega
tudo ao modelo. Ele nunca decide o que é bug.

> **Invariante do projeto:** o servidor faz *redução mecânica* (deduplicar, agrupar, ordenar,
> descartar o que não reproduz). O modelo faz *julgamento semântico* (isso é intencional?).
> Nenhum dos dois invade o terreno do outro.

## Por que existe

Bugs visuais que aparecem só depois de algumas sessões têm sempre a mesma causa: ninguém olhou.
Texto que sumiu porque ficou igual ao fundo, container que corta o próprio conteúdo, controle que
outro elemento cobre, layout que só quebra em `767px`. Um humano encontra isso abrindo o DevTools
em cinco larguras diferentes; o modelo nunca faria isso sozinho.

Este servidor faz esse trabalho e devolve tudo — inclusive coisas que provavelmente estão certas —
com evidência numérica e uma pergunta. A pergunta é o produto: é o que força a revisão imediata.

## O que ele não é

- Não é um browser MCP. Não expõe `navigate`, `click` ou `screenshot` genérico.
- Não é um runner de teste visual com baseline (Percy/Chromatic/BackstopJS). Não precisa de "aprovado".
- Não é um linter de acessibilidade. `axe-core` já existe e é melhor nisso.

## Escopo da 1.0

**Prometido**

- 10 tools, 16 regras, 3 condições de renderização, 3 engines.
- Determinismo: `unstable: 0` nas fixtures, e duas execuções iguais devolvem ids idênticos.
- Findings são observações; nenhuma regra declara sozinha que algo é bug.
- Supressão nunca chega em produção: plugin Babel remove, guard de build falha, e há teste para os dois.
- Crawl agrega defeitos entre rotas; `compare` separa divergência de layout do ruído de engine.
- Página que não renderizou nunca é reportada como limpa (`page-not-rendered`).

**Fora de escopo (fica para 1.1+)**

- Oclusão por overlay fixo verificada com scroll (hoje é `info`, não `critical`).
- Firefox sem CDP: funciona, mas sem `arquivo:linha` e sem leitura de stylesheet cross-origin.
- Crawl de SPA por `pushState` sem `<a href>` — use `routes`.
- Baseline temporal (diff da mesma engine ao longo do tempo).
- `visual_apply` que vence `!important` (hoje avisa que a declaração não teve efeito).

## Como funciona

```
URL ──▶ breakpoints derivados do próprio CSS (bp-1 / bp / bp+1)
     ──▶ matriz de viewports (limitada)
     ──▶ determinismo (fontes, animações, imagens, redux de scroll)
     ──▶ probes in-page (geometria, cor, runtime)
     ──▶ 2 passes quando deep → só o reprodutível sobrevive
     ──▶ triage: dedupe → supressão → merge por viewport → cluster → ranking → budget
     ──▶ índice de findings (sem imagens)
     ──▶ visual_describe: crops só do que o modelo escolher
```

Dois estágios é o que mantém a conta de tokens pagável. `visual_audit` nunca devolve imagem.

## Para agentes

`skills/visual-audit/SKILL.md` é o guia que o agente carrega: a invariante, o loop
(audit → describe → inspect → apply → recheck), o custo de cada tool, como triar em
real/intencional/ruído, e os anti-padrões.

```bash
cp -r skills/visual-audit ~/.claude/skills/          # ou .agents/skills/, .claude/skills/ do projeto
```

O servidor MCP é registrado separadamente (stdio). O SKILL.md não substitui a config.

## Instalação

```bash
npm i -g visual-audit-mcp
npx visual-audit-mcp --doctor
```

Ou sem instalar: `npx visual-audit-mcp ...`.

Requer um Chromium local (detectado automaticamente) ou:

```bash
npx playwright-core install chromium
npx playwright-core install webkit    # ~62MB, necessário para o compare
npx playwright-core install firefox   # opcional
```

O WebKit do Playwright roda nativamente em Windows, macOS e Linux.

### Registrar no harness

```bash
npx visual-audit-mcp --init          # imprime a config de OpenCode, Claude Code, Cursor, Codex e VS Code
npx visual-audit-mcp --init --write  # grava nos JSONs seguros, com backup
```

Manual, se preferir:

```json
{
  "mcpServers": {
    "visual-audit": {
      "command": "node",
      "args": ["/caminho/absoluto/visual-audit-mcp/dist/index.js"]
    }
  }
}
```

### Do código-fonte

```bash
npm install
npm run build
npm test
```

## Publicação

Sai nos dois registries a partir de uma tag — quem está dentro usa o interno, quem é de fora usa o
npm público:

```bash
npm version patch          # ou minor/major: atualiza package.json + cria a tag
git push --follow-tags     # dispara .github/workflows/publish.yml
```

O workflow, em `v*`:

1. exige que a tag case com o `package.json` **e** que ela aponte para o topo do `main`
   (impede publicar histórico por acidente);
2. roda a suíte completa (Chromium + WebKit) antes de qualquer publish;
3. publica em `registry.npmjs.org` e em `npm.dev.hyperpowered.net`, **pulando** o registry onde
   aquela versão já existe — então reexecutar é seguro;
4. pula o registry cujo token não estiver configurado, para fork e PR não falharem.

### Autenticação do npmjs

O npmjs exige 2FA para publicar, então existem dois modos:

**Trusted Publishing (preferido, e o único sem token).** Nas configurações do pacote no npmjs →
*Trusted Publishing* → GitHub Actions:

| Campo | Valor |
|---|---|
| Organization or user | `SrBalbucio` |
| Repository | `visual-audit-mcp` |
| Workflow filename | `publish.yml` |
| Environment | (vazio) |

O workflow já pede `id-token: write` e roda em Node 24 (npm ≥ 11.5). Sem `NPM_TOKEN`, ele publica
via OIDC.

**Token granular (necessário no primeiro publish).** Trusted Publishing só pode ser configurado
para um pacote que já existe, então o bootstrap precisa de um token: *Access Tokens → Generate New
Token → Granular*, com **read/write em todos os pacotes**, **Bypass 2FA marcado** e expiração curta.
Depois de ativar o Trusted Publishing, apague o secret e o npm passa a usar OIDC.

| Secret | Para quê |
|---|---|
| `NPM_TOKEN` | só até o Trusted Publishing estar ativo |
| `HYPER_NPM_TOKEN` | token do registry interno (sempre necessário) |

Ensaio sem publicar: **Actions → publish → Run workflow** com `dry_run` marcado. Roda tudo até o
último passo de teste e para antes do publish.

## CLI (sem cliente MCP)

Útil para testar antes de plugar no agente, ou em CI:

```bash
npx visual-audit-mcp --init                        # instalação para cada harness (imprime)
npx visual-audit-mcp --init --write                # grava nos JSONs seguros, com backup
npx visual-audit-mcp --doctor                      # browser, config, URL, supressões, artefatos
npx visual-audit-mcp --audit  <url> [--deep] [--engine=webkit]
npx visual-audit-mcp --crawl  <url> [--dry-run] [--max-routes=15] [--concurrency=3]
npx visual-audit-mcp --crawl  <url> --routes-file=routes.json
npx visual-audit-mcp --compare <url> [--against=webkit]
npx visual-audit-mcp --version
```

`--doctor --artifacts=dist` é a checagem antes de subir: falha se atributo de auditoria sobrou no build.

## Plugando no harness

Cada cliente guarda MCP num arquivo e num formato diferentes, e errar falha em silêncio: o servidor
simplesmente não aparece. Um comando resolve:

```bash
npx visual-audit-mcp --init                       # mostra os 5 blocos, sem escrever nada
npx visual-audit-mcp --init --harness=claude,opencode
npx visual-audit-mcp --init --write               # grava só onde é seguro
npx visual-audit-mcp --init --global              # escopo global
```

Cobre **OpenCode**, **Claude Code**, **Cursor**, **Codex** e **VS Code/Copilot**, com a forma que cada
um recomenda:

| Harness | Como | Escrita |
|---|---|---|
| OpenCode | `opencode mcp add visual-audit -- node ...` (V2 usa `mcp.servers`) | não — o CLI preserva o resto |
| Claude Code | `claude mcp add ... --scope user` | sim, em `.mcp.json` de projeto |
| Cursor | `.cursor/mcp.json` → `mcpServers` | sim |
| Codex | `~/.codex/config.toml` → `[mcp_servers.visual-audit]` | não (é TOML) |
| VS Code | `.vscode/mcp.json` → `servers` + `"type": "stdio"` | sim |

`--write` só toca JSON de projeto, sempre com `.bak`, e **recusa** arquivo que não seja JSON estrito
(se tem comentário, alguém editou à mão — colar é mais seguro). Também detecta se o servidor já está
registrado e não duplica.

Ao final ele imprime o comando para copiar o `SKILL.md`, que é o que ensina o agente a usar as tools.

## Tools

| Tool | Para quê |
|---|---|
| `visual_audit` | Renderiza a URL na matriz de viewports e devolve o índice ranqueado de findings. Sem imagens. |
| `visual_describe` | Expande findings: evidência completa + crop PNG justo do elemento. É onde se gasta token. |
| `visual_inspect` | O "porquê": computed styles, box, cadeia de ancestrais e **toda regra CSS que casa**, com origem `arquivo:linha`. Não decide qual regra vence. |
| `visual_compare` | Renderiza em dois engines (default chromium vs webkit) e reporta divergência de layout por elemento + findings que só existem em um deles. A mais cara: roda a auditoria duas vezes. |
| `visual_crawl` | Descobre as rotas do próprio site (links, same-site, profundidade limitada), audita todas e **agrega defeitos entre rotas**. `dryRun:true` lista as rotas sem auditar. |
| `visual_apply` | Testa uma hipótese de fix no browser (declarações CSS) e re-mede: o finding sumiu? criou outro? **Não escreve em disco.** |
| `visual_recheck` | Depois de corrigir: re-audita **só** aquelas viewports/regras e diz `resolved` / `present` / `moved`. |
| `visual_suppress` | Devolve o `data-visual-ok` exato para colar (com `why=` e `until=`). `write:true` também grava no sidecar. |
| `visual_suppressions` | `list` / `lint` / `prune`. O contrapeso: supressão apodrece e podridão esconde regressão. |
| `visual_doctor` | Verifica browser, config, URL, sidecar e — com `artifactsDir` — se sobrou atributo no build. |

## Regras

| Regra | Severidade típica | Detecta |
|---|---|---|
| `text-same-as-background` | critical | Contraste ≤ 1.05 (texto literalmente sumido) |
| `low-contrast` | major / minor | Abaixo do WCAG para o tamanho/bold |
| `invisible-text` | critical | `color` com alfa ~0, `opacity` ~0, `font-size` ~0 |
| `zero-size-with-content` | critical | Conteúdo em caixa de 0×N ou N×0 |
| `overflow-clipped` | major | `overflow:hidden` cortando conteúdo maior |
| `overlap-static-siblings` | major | Irmãos em fluxo normal (`position:static`) sobrepostos |
| `interactive-occluded` | critical | `elementFromPoint` acerta outro elemento sobre um controle |
| `element-offscreen` | major | Elemento inteiramente fora da viewport, fora de scroller |
| `document-horizontal-overflow` | major | Rolagem horizontal, com os culpados |
| `text-truncated` | info | Ellipsis / line-clamp escondendo texto |
| `text-spills-outside-box` | major | Texto mais largo que a própria caixa, sem clip (o bug de i18n) |
| `forced-colors-shadow-only` | minor | Separação do elemento vem só de `box-shadow`, que o alto contraste não pinta |
| `forced-colors-background-image` | major | Ícone que só existe como `background-image`, sem rótulo acessível |
| `fill-available-indefinite-height` | major | `height:-webkit-fill-available` sem ancestral definido virou tamanho de viewport (bug de WebKit) |
| `tiny-hit-target` | info | Alvo de toque < 24×24 (WCAG 2.5.8) |
| `visually-hidden-pattern` | info | Padrão `.sr-only` detectado (para não confundir com bug) |

Modo `fast` (default): 1 passe, só regras acima de `info`, até 6 viewports.
Modo `deep`: `passes` completos, regras `info`, até `maxViewports`.

## Condições (v2)

Uma condição é um ambiente de renderização diferente. O ponto do servidor é justamente "diferentes
condições", mas isso é também a forma mais rápida de estourar o custo — então condições são
**explícitas, finitas, e cada uma declara quais regras fazem sentido dentro dela**.

| Condição | O que faz | Regras |
|---|---|---|
| `default` | renderização normal | todas |
| `pseudo-i18n` | acentua cada letra e infla cada palavra em ~40% | só geometria |
| `text-zoom` | `html { font-size: 200% }` (WCAG 1.4.4) | só geometria |

```jsonc
{ "conditions": ["default", "pseudo-i18n"] }
```

Cada condição custa uma varredura completa de viewports. O finding ganha `condition` e
`conditionLabel`, e o id inclui a condição — o mesmo elemento pode ter problemas distintos em
idiomas distintos, e eles não devem colapsar.

### Por que `forced-colors` não é uma condição

Testado empiricamente: sob `forced-colors: active`, o Chrome aplica `box-shadow: none` **no próprio
computed style**. A evidência some antes de você poder olhar. Então as duas regras de alto contraste
são **dedutivas** e rodam em renderização normal: "sua única separação é uma sombra" e "este ícone
só existe como background-image". Mais barato, determinístico e correto — sem varredura extra.

### Por que `reduced-motion` também não

Comparar com/sem animação é flake por construção, e um bug fantasma é pior que um bug não achado.
O determinismo já neutraliza movimento antes de medir, então não há ganho em observar o estado
animado.

## Supressões — e o problema de produção

Três camadas, em ordem de prioridade:

1. **`data-visual-ok` no DOM** — ignora o finding. Fonte da verdade.
2. **`data-visual-expect` no DOM** — não ignora: rebaixa para `info`. O ponto continua no radar.
3. **`.visual-audit/suppressions.json`** (commitado) — só para markup que você não controla.

```html
<div data-visual-ok="overlap-static-siblings; why=empilhamento por design; until=2027-01-01">
```

O scanner sobe até 8 ancestrais, então colocar no wrapper do componente cobre todas as instâncias.

### Nada disso pode chegar em produção

Duas barreiras independentes, porque "lembrar de remover" não é mecanismo:

**1. O plugin Babel remove.**

```js
// vite.config.js
import react from "@vitejs/plugin-react";
import { visualAuditGuard } from "visual-audit-mcp/plugins/vite";

export default defineConfig({
  plugins: [
    react({
      babel: {
        plugins: [
          ["visual-audit-mcp/plugins/babel", { production: process.env.NODE_ENV === "production" }],
        ],
      },
    }),
    visualAuditGuard(), // falha o build se algum atributo sobreviver
  ],
});
```

- Em desenvolvimento, `visualOk="..."` vira `data-visual-ok="..."` (JSX fica legível).
- Em produção, o prop e qualquer `data-visual-*` digitado à mão são **removidos da AST**.

**2. O guard falha o build.**

`visualAuditGuard()` roda em `generateBundle` e dá `this.error()` se qualquer chunk contiver os
atributos. Cobre build mal configurado, HTML copiado, snippet de terceiros.

Verificação manual antes de subir:

```
visual_doctor({ artifactsDir: "dist" })
```

`npm run test:strip` prova as duas barreiras mecanicamente.

## Determinismo

Um bug fantasma é pior que um bug não encontrado, porque ensina o modelo a desconfiar do relatório.
Antes de medir: `document.fonts.ready`, imagens decodificadas, `networkidle` tolerante a polling,
animações/transições zeradas, scroll no topo, dois frames de layout. Em modo `deep`, cada viewport
roda `passes` vezes com recarga entre eles; só o reprodutível vira `stable`.

## Cross-engine (WebKit)

`visual_compare` renderiza a mesma página em dois engines. É a condição mais valiosa que existe,
porque pega o que nenhum viewport pega: a página está "certa" e mesmo assim diferente.

Duas evidências saem juntas:

1. **Divergência de layout por elemento** — tamanho, altura e **número de linhas de texto**.
2. **Findings que existem em só um engine** — `presentIn: "target"` é o bug específico do alvo.

### O problema é a consequência, não a medição

Quando um botão fica 3px mais alto no WebKit, **todo elemento abaixo dele desloca 3px**. Comparar
posição absoluta gera centenas de "diferenças" que são todas o mesmo fato. Por isso toda divergência
é classificada:

| Classe | Significado |
|---|---|
| `root` | Tamanho ou quebra de linha mudou e **nenhum descendente** mudou. A causa provável. |
| `propagated` | Mudou, mas um descendente também mudou. Provavelmente consequência. |
| `shifted` | Só a posição mudou. Cascata vertical. **Resumido, no máximo 8 exemplos.** |
| `missing` | O elemento existe em um engine e não no outro. |

Medido na fixture `cross-engine.html` (1024px): **5 roots, 4 propagated, 1 shifted** — e os roots
são exatamente os controles nativos e o `system-ui`.

### O que realmente diverge (medido, não chutado)

Testando dezenas de padrões "clássicos de Safari" (flex + `min-width:0`, `aspect-ratio`, `line-clamp`,
`gap` com porcentagem, `position: sticky`, `clamp()`), a divergência foi **zero**. O WebKit atual é
muito conformante nesses casos. Onde a divergência apareceu de verdade:

- **Controles nativos** (UA stylesheet): `button` +4px de altura e −5.6px de largura, `input` −25px
  de largura, `select` +9px de altura.
- **`font-family: system-ui`** resolve para fontes diferentes → −3px de altura de linha.
- **`<details>/<summary>`** → +3px e **uma linha de texto a menos** (quebra divergente).

Ou seja: o valor não está em caçar bugs exóticos de layout, está em pegar que **seu design system
assume métricas de UA que não são as mesmas em todo navegador**.

### Custo e ajuste

Roda a auditoria duas vezes — é a tool mais cara. `thresholdPx` (default 2px) controla o ruído;
abaixar para 1px pega deriva subpixel e enche a lista. O baseline resolve a matriz de viewports e o
alvo a reutiliza **verbatim**, para que as duas capturas fiquem alinhadas.

### O que degrada no WebKit

- `visual_inspect` no WebKit usa fallback via CSSOM: mesmos seletores e declarações, **sem
  `arquivo:linha`** e sem stylesheets cross-origin. Para atribuição completa, inspecione no Chromium.
- Descoberta de breakpoints cai para leitura de CSSOM (sem CDP): funciona para CSS same-origin.
- Attach mode é CDP, portanto só Chromium.

### O bug do `-webkit-fill-available` (WebKit)

Um dos motivos desta ferramenta existir. Quando a cadeia de ancestrais não tem altura definida,
WebKit resolve `height: -webkit-fill-available` contra o **initial containing block**; Chromium
resolve para `auto`. O elemento não colapsa: ele vira do tamanho da viewport, e o documento cresce
indefinidamente.

Medido em `fixtures/fill-available.html`, viewport 800×600:

| Caso | Chromium | WebKit |
|---|---|---|
| `height:100%` em pais `auto` | 16px | **590px** |
| `grid-template-rows:1fr` com altura auto | 16px | **590px** |
| `min-height:-webkit-fill-available` em flex auto | 16px | **590px** |
| `overflow:auto` sem altura | 16px | **590px** |
| flex com `height:200px` (definido) | 190px | 190px ✅ |
| `position:absolute; inset:0` (definido) | 118px | 110px ✅ |

Documento: 600px no Chromium, **2746px** no WebKit.

A regra é baseada em **sintoma observado**, não em teoria: declara `fill-available` para altura
**e** ficou com pelo menos metade da altura da viewport **e** tem menos de 40% disso em conteúdo.
Os dois casos legítimos acima passam ilesos. Por isso ela só dispara onde o bug se manifesta —
para detectar a incompatibilidade antes de abrir o Safari, use `visual_compare`, que compara contra
o Chromium e aponta o `dh` de ~574px como causa-raiz.

## Crawl

Uma URL por chamada não cobre um app de 20 rotas: o modelo vai esquecer metade. `visual_crawl`
descobre as rotas do próprio site e varre tudo.

```jsonc
{ "url": "http://localhost:5173", "dryRun": true }              // só lista as rotas
{ "url": "http://localhost:5173", "maxRoutes": 15, "maxDepth": 2 }
```

- **Same-site apenas**: segue links (`<a href>`), filtra assets por extensão, ignora `#`, `mailto:`,
  `tel:`, `_blank` e `download`. Para `file://`, restringe ao mesmo diretório.
- **Bounded**: `maxRoutes` (default 10) e `maxDepth` (default 2). `exclude: ["/logout"]` evita
  rotas destrutivas.
- **Mais conservador que `visual_audit`**: 3 viewports e 15 findings por rota. Aumente explicitamente.
- **Agrega entre rotas**: o mesmo defeito em 4 páginas vira **1 cluster com `routes: 4`**, não 4
  findings. `sampleId` aponta para um finding real, então `visual_describe` continua funcionando.
- **Cada rota tem seu `sessionId`**, então você pode aprofundar só na página que interessa.
- **Paralelo por padrão** (`concurrency: 3`): cada rota ganha seu próprio browser context, então o
  resultado é idêntico em qualquer valor — só o tempo muda. Medido numa fixture de 4 rotas:
  13.2s sequencial → 7.8s com 3 → 5.7s com 4. Num app de 15 rotas é a diferença entre 45s e ~18s.

Custo: ~3s por rota sequencial, dividido pela concorrência. Rode `dryRun` primeiro para saber no
que vai gastar.

## Validar um fix antes de editar

```jsonc
visual_apply({
  findingIds: ["f_1a2b3c4d"],
  patches: [{ "selector": ".lead", "declarations": { "color": "#111111" } }]
})
```

Aplica como inline style na página descartável, re-mede nas mesmas viewports e condições onde o
finding foi observado, e devolve três coisas:

1. `target[].status` — `fixed` / `still-present`.
2. `applied[].declarations[].changed` — o valor computado **realmente mudou**?
3. `regressions` — findings que apareceram depois do patch.

### Duas armadilhas que isso cobre

**Patch que aplica mas não vence.** Um inline style perde para `!important`. Sem checar o valor
computado antes/depois, a ferramenta diria "aplicado" e você concluiria "resolvido" sem ter mudado
nada. Por isso cada declaração carrega `before`, `after` e `changed`:

```jsonc
{ "property": "color", "before": "rgb(255,255,255)", "after": "rgb(255,255,255)", "changed": false }
```
→ e o `note` avisa que o veredito pode ser enganoso.

**Fix que cria defeito pior.** O caso clássico: "resolver" contraste baixo deixando o texto branco.
O alvo some e aparece `text-same-as-background` no mesmo elemento:

```jsonc
"target":      [{ "status": "fixed" }],
"regressions": [{ "rule": "text-same-as-background" }]
```

`visual_apply` não escreve nada em disco. Ele valida a hipótese; a edição do arquivo é sua.

## Limitações conhecidas

- Cross-engine suporta dois engines por vez (Chromium, WebKit, Firefox).
- O crawl segue **links**, não um router. SPAs que só trocam estado por `history.pushState` sem
  `<a href>` não são descobertas — passe `routes` explicitamente nesse caso.
- No WebKit/Firefox a atribuição de cascata não tem `arquivo:linha` (sem CDP).
- Uma rota por chamada. Sem crawl, sem interação automática.
- Contraste sobre gradiente/imagem é **estimado** — o finding fica com `confidence` baixa e um aviso.
- `_debugSource` do React só existe em build de desenvolvimento.
- Modo `attach` (CDP) não garante determinismo: o preset é best-effort.
- Sem scroll virtual, iframes ou shadow DOM fechado.

## Roadmap

- **baseline opcional** — diff temporal da mesma engine, além do diff entre engines.
- **Tailwind / CSS-in-JS attribution** — hoje a origem vem do fiber do React em dev builds;
  utilities do Tailwind precisam de source map próprio.
- **Re-audit incremental pós-HMR** — reavaliar só as subárvores sujas em vez de recarregar.
- **Não vamos fazer**: auditoria passiva contínua anexada a toda resposta de tool. Viola a fronteira
  de "não ser meio de campo" e enche o contexto sem o modelo ter pedido.

## Estrutura

```
src/
  index.ts              servidor MCP (stdio) + modo CLI --audit
  audit.ts              orquestração: viewports x passes -> triage
  triage.ts             redução mecânica (a única coisa que o servidor julga)
  suppress.ts           atributos, sidecar, cache, lint
  report.ts             crops sob demanda
  recheck.ts            loop de verificação pós-correção
  doctor.ts             ambiente + guarda de produção
  config.ts             config + env
  driver/               sessão de browser, determinismo
  discovery/            breakpoints derivados
  probes/               coletor in-page + observadores de runtime
  plugins/vite.ts       guard de build
plugins/
  strip-visual-ok.cjs   plugin Babel (dev renomeia, prod remove)
  test-strip.mjs        prova das duas barreiras
fixtures/               páginas com bugs plantados
```
