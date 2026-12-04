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
- Não é um runner de aprovação visual com baseline de screenshots (Percy/Chromatic/BackstopJS). O baseline daqui é um diff de observações, sem "aprovado" por imagem.
- Não é um linter de acessibilidade. `axe-core` já existe e é melhor nisso.

## Instalação

```bash
npm i -g visual-audit-mcp
npx visual-audit-mcp --doctor        # browser, config, rede
npx visual-audit-mcp --init          # imprime a config para OpenCode, Claude Code, Cursor, Codex, VS Code
npx visual-audit-mcp --init --write  # grava os arquivos seguros e instala a skill do agente
```

Detalhes — browsers, escopo, config, código-fonte — em
[`docs/install.md`]({gh}/docs/install.md).

## Primeiro uso

```bash
npx visual-audit-mcp --audit http://localhost:5173/
```

Devolve um índice ranqueado, sem imagens. Cada item é uma medição com uma pergunta:

```jsonc
{{
  "page": {{ "elements": 459, "textLength": 2417, "rendered": true }},
  "stats": {{ "unstable": 0, "truncated": 0 }},
  "findings": [
    {{
      "id": "f_1c354349",
      "rule": "low-contrast",
      "severity": "major",
      "reproduced": "2/2",
      "element": {{ "selector": "#hero .badge", "component": "StatusBadge" }},
      "evidence": {{ "color": "rgb(255,255,255)", "background": "rgba(219,157,0,1)", "ratio": 2.38 }},
      "question": "Contraste 2.38:1 (WCAG pede 4.5:1). É uma escolha de marca ou uma regressão de estilo?"
    }}
  ]
}}
```

Uma coisa a ter em mente desde o começo: **lista vazia não significa UI limpa**. Se a página não
renderizou, `page.rendered` vem `false` e há um sinal `page-not-rendered` dizendo isso.

## Tools

| Tool | Para quê |
|---|---|
| `visual_audit` | Renderiza a URL na matriz de viewports e devolve o índice ranqueado de findings. Sem imagens. |
| `visual_describe` | Expande findings: evidência completa + crop PNG justo do elemento + candidatos de `usage` (arquivo:linha) para classes/id/componente no projeto. É onde se gasta token. |
| `visual_inspect` | O "porquê": computed styles, box, cadeia de ancestrais e **toda regra CSS que casa**, com origem `arquivo:linha`, source maps de CSS e candidatos de uso. Não decide qual regra vence. |
| `visual_compare` | Renderiza em dois engines (default chromium vs webkit) e reporta divergência de layout por elemento + findings que só existem em um deles. A mais cara: roda a auditoria duas vezes. |
| `visual_crawl` | Descobre as rotas do próprio site (links, same-site, profundidade limitada), audita todas e **agrega defeitos entre rotas**. `dryRun:true` lista as rotas sem auditar. |
| `visual_apply` | Testa uma hipótese de fix no browser (declarações CSS) e re-mede: o finding sumiu? criou outro? **Não escreve nos seus arquivos-fonte.** |
| `visual_recheck` | Depois de corrigir: re-audita **só** aquelas viewports/regras e diz `resolved` / `present` / `moved`. |
| `visual_reaudit` | Loop de HMR: audita **só** as subárvores que mudaram e devolve `new` / `changed` / `resolved` / `persisting` contra a sessão baseline. Use com `visual_audit({keepOpen:true})` para não recarregar. |
| `visual_baseline` | Salva uma auditoria como baseline nomeado e compara depois (`new` / `resolved` / `changed` / `persisting`). `list` e `drop` gerenciam o store local. |
| `visual_suppress` | Devolve o `data-visual-ok` exato para colar (com `why=` e `until=`). `write:true` também grava no sidecar. |
| `visual_suppressions` | `list` / `lint` / `prune`. O contrapeso: supressão apodrece e podridão esconde regressão. |
| `visual_doctor` | Verifica browser, config, URL, sidecar e — com `artifactsDir` — se sobrou atributo no build. |

## Escopo da 1.x

**Prometido**

- 12 tools, 16 regras, 3 condições de renderização, 3 engines.
- Determinismo: `unstable: 0` nas fixtures, e duas execuções iguais devolvem ids idênticos.
- Findings são observações; nenhuma regra declara sozinha que algo é bug.
- Supressão nunca chega em produção: plugin Babel remove, guard de build falha, e há teste para os dois.
- Crawl agrega defeitos entre rotas; `compare` separa divergência de layout do ruído de engine.
- Oclusão por overlay fixo é re-testada após scroll: `info` se o controle fica clicável, `critical` se
  continua coberto.
- Re-audit incremental pós-HMR: `visual_audit({keepOpen:true})` mantém a página; `visual_reaudit` varre
  só as subárvores alteradas e devolve o delta contra o baseline.
- Baseline temporal: salva uma sessão por nome (`visual_baseline save`) e compara depois
  (`compare`), com `new` / `resolved` / `changed` / `persisting`.
- Atribuição de origem para Tailwind/CSS-in-JS: `usage` no describe/inspect (classes, id,
  test-id, componente) e source maps de CSS no inspect.
- Página que não renderizou nunca é reportada como limpa (`page-not-rendered`).

**Fora de escopo (fica para 1.1+)**

- Firefox sem CDP: funciona, mas sem `arquivo:linha` e sem leitura de stylesheet cross-origin.
- Crawl de SPA por `pushState` sem `<a href>` — use `routes`.
- `visual_apply` que vence `!important` (hoje avisa que a declaração não teve efeito).

## Limitações conhecidas

- Cross-engine suporta dois engines por vez (Chromium, WebKit, Firefox).
- O crawl segue **links**, não um router. SPAs que só trocam estado por `history.pushState` sem
  `<a href>` não são descobertas — passe `routes` explicitamente nesse caso.
- No WebKit/Firefox a atribuição de cascata não tem `arquivo:linha` e não há source map de CSS
  (sem CDP); os candidatos de `usage` continuam funcionando.
- `usage` é heurístico: a varredura prioriza markup, tem orçamento de 3000 arquivos/24MB e pode não
  achar classes geradas por CSS-in-JS.
- Uma rota por chamada. Sem crawl, sem interação automática.
- Contraste sobre gradiente/imagem é **estimado** — o finding fica com `confidence` baixa e um aviso.
- `_debugSource` do React só existe em build de desenvolvimento.
- Modo `attach` (CDP) não garante determinismo: o preset é best-effort.
- `keepOpen`/dirty roots de HMR exigem um servidor MCP persistente. Hosts que sobem um processo por
  chamada devem passar `scopes` explícito e aceitar um reload por re-audit.
- Baseline temporal é específico de engine/viewport/máquina e não é aprovação de screenshot; salve-o
  localmente (`.visual-audit/baselines/`).
- Sem scroll virtual, iframes ou shadow DOM fechado.

Mais detalhe e roadmap em [`docs/architecture.md`](https://github.com/SrBalbucio/visual-audit-mcp/blob/main/docs/architecture.md).

## Documentação

| Documento | Conteúdo |
|---|---|
| [`docs/install.md`](https://github.com/SrBalbucio/visual-audit-mcp/blob/main/docs/install.md) | browsers, harness, config, CLI, skill do agente |
| [`docs/rules.md`](https://github.com/SrBalbucio/visual-audit-mcp/blob/main/docs/rules.md) | as 16 regras, as condições, como ler a evidência |
| [`docs/workflows.md`](https://github.com/SrBalbucio/visual-audit-mcp/blob/main/docs/workflows.md) | ciclo audit → describe → inspect → apply → recheck, e o crawl |
| [`docs/cross-engine.md`](https://github.com/SrBalbucio/visual-audit-mcp/blob/main/docs/cross-engine.md) | Chromium vs WebKit e classificação de divergência |
| [`docs/suppression.md`](https://github.com/SrBalbucio/visual-audit-mcp/blob/main/docs/suppression.md) | supressões, lint, e por que nunca chegam em produção |
| [`docs/publishing.md`](https://github.com/SrBalbucio/visual-audit-mcp/blob/main/docs/publishing.md) | os dois registries, Trusted Publishing, secrets |
| [`docs/architecture.md`](https://github.com/SrBalbucio/visual-audit-mcp/blob/main/docs/architecture.md) | pipeline, determinismo, módulos, limites |
| [`docs/FIELD-TEST.md`](https://github.com/SrBalbucio/visual-audit-mcp/blob/main/docs/FIELD-TEST.md) | protocolo para testar num projeto real |
| [`docs/FIELD-NOTES.md`](https://github.com/SrBalbucio/visual-audit-mcp/blob/main/docs/FIELD-NOTES.md) | o que o uso real ensinou sobre a ferramenta |
| [`skills/visual-audit/SKILL.md`](https://github.com/SrBalbucio/visual-audit-mcp/blob/main/skills/visual-audit/SKILL.md) | o que o agente carrega antes de usar |
| [`CONTRIBUTING.md`](https://github.com/SrBalbucio/visual-audit-mcp/blob/main/CONTRIBUTING.md) | como adicionar ou corrigir uma regra |
| [`CHANGELOG.md`](https://github.com/SrBalbucio/visual-audit-mcp/blob/main/CHANGELOG.md) | histórico |

## Licença

MIT — ver [LICENSE](https://github.com/SrBalbucio/visual-audit-mcp/blob/main/LICENSE).
