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

## Instalação

```bash
npm install
npm run build
npm test
```

Requer Chrome/Chromium local (é detectado automaticamente) ou `npx playwright-core install chromium`.
Para comparar com WebKit (o que usuários de Safari veem):

```bash
npx playwright-core install webkit    # ~62MB
npx playwright-core install firefox   # opcional
```

No Windows, o WebKit do Playwright roda nativamente (não é tradução de outro engine).

Registre no cliente MCP:

```json
{
  "mcpServers": {
    "visual-audit": {
      "command": "node",
      "args": ["D:/Projetos/visual-audit-mcp/dist/index.js"]
    }
  }
}
```

O servidor lê `visual-audit.config.json` procurando do CWD para cima. Copie o exemplo:

```bash
cp visual-audit.config.example.json visual-audit.config.json
```

## Tools

| Tool | Para quê |
|---|---|
| `visual_audit` | Renderiza a URL na matriz de viewports e devolve o índice ranqueado de findings. Sem imagens. |
| `visual_describe` | Expande findings: evidência completa + crop PNG justo do elemento. É onde se gasta token. |
| `visual_inspect` | O "porquê": computed styles, box, cadeia de ancestrais e **toda regra CSS que casa**, com origem `arquivo:linha`. Não decide qual regra vence. |
| `visual_compare` | Renderiza em dois engines (default chromium vs webkit) e reporta divergência de layout por elemento + findings que só existem em um deles. A mais cara: roda a auditoria duas vezes. |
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

## Limitações conhecidas

- Cross-engine suporta dois engines por vez (Chromium, WebKit, Firefox).
- No WebKit/Firefox a atribuição de cascata não tem `arquivo:linha` (sem CDP).
- Uma rota por chamada. Sem crawl, sem interação automática.
- Contraste sobre gradiente/imagem é **estimado** — o finding fica com `confidence` baixa e um aviso.
- `_debugSource` do React só existe em build de desenvolvimento.
- Modo `attach` (CDP) não garante determinismo: o preset é best-effort.
- Sem scroll virtual, iframes ou shadow DOM fechado.

## Roadmap

- **crawl interno** — descobrir rotas em vez de uma URL por chamada.
- **baseline opcional** — diff temporal da mesma engine, além do diff entre engines.
- **`visual_apply`** — injeta um style via CDP para validar um fix antes de tocar no arquivo
  (herdado do plano antigo; o `visual_recheck` já fecha o loop depois do fix, isto fecharia antes).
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
