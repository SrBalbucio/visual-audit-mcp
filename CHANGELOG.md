# Changelog

## 1.3.0

- **Contraste sobre fundos modernos.** O fundo efetivo agora é composto pela cadeia real de
  ancestrais, inclusive alfa, em vez de achatado sobre branco. Espaços de cor que o parser não
  conhecia (`oklch`, `display-p3`, `color-mix`, `color(srgb … / a)`) são normalizados pelo próprio
  engine via canvas. Isso elimina `text-same-as-background` falso em temas Tailwind v4 e em véus
  translúcidos sobre cartões escuros.
- **Contraste não mede texto não pintado.** `.sr-only`, caixa degenerada, `visibility:hidden` e
  opacidade efetiva 0 saem do cálculo de contraste; a geometria continua sendo reportada pelas
  regras próprias.
- **Ligadura de ícone não é texto sumido.** `text-same-as-background` deixa de classificá-la como
  critical; ela cai em `low-contrast` com `iconLike: true` (3:1). O `pseudo-i18n` também deixa de
  inflar ligaduras de ícone.
- **Oclusão por barra fixa classificada corretamente.** `interactive-occluded` sobe do elemento
  atingido até o ancestral `fixed`/`sticky` que cria o overlay; o índice passa a trazer
  `overlayByDesign`, `coverer` e `overlayRoot` sem exigir `visual_describe`.
- **Crawl acionável sem abrir cada rota.** Clusters ganham `sampleSelector` e `sampleText`.
- **Sessões persistem entre processos.** `visual_audit`/`visual_crawl` gravam a sessão em
  `.visual-audit/sessions/` (as 64 mais recentes; estado local da máquina), e `visual_describe`,
  `visual_recheck` e `visual_apply` recuperam do disco quando a memória do processo não tem a
  sessão. `visual_apply` continua sem tocar nos arquivos-fonte.
- **Oclusão por overlay fixo verificada com scroll.** Quando o cobridor está sob um ancestral
  `fixed`/`sticky`, o coletor rola o controle até centro/topo/base, re-testa `elementFromPoint` e
  restaura a posição. `scrollTest: "clearable"` continua `info`; `"still-occluded"` vira `critical`.
  O triage passa a apresentar evidência, bbox e pergunta da pior severidade entre viewports.
- **Re-audit incremental pós-HMR.** `visual_audit({ keepOpen: true })` mantém a página viva;
  `visual_reaudit` usa as raízes que o DOM observer marcou como sujas (ou `scopes` explícitos), varre
  só essas subárvores nas mesmas viewports e devolve `new` / `changed` / `resolved` / `persisting`
  contra a sessão baseline. Sem página live, recarrega uma vez. `keepOpen` só vale para a condição
  `default`.
- **Observer de runtime corrigido.** O `MutationObserver` era instalado em
  `document.documentElement` no início do documento, quando ele ainda é `null`; flashes e dirty
  roots nunca eram observados. Agora observa o `Document`.
- **Baseline temporal.** `visual_baseline` salva uma sessão por nome e compara uma execução posterior:
  `compare` re-audita a URL nas mesmas viewports/condições/engine (ou usa uma sessão existente) e
  devolve `new` / `resolved` / `changed` / `persisting` com resumo por regra. Baselines ficam em
  `.visual-audit/baselines/` (locais e específicos de engine/viewport).
- **`AuditResult.conditions` e `AuditResult.rules`** passam a registrar a matriz de condições e o
  filtro de regras realmente usados; sessões antigas derivam as condições das findings e assumem
  todas as regras.
- **Atribuição de origem para Tailwind/CSS-in-JS.** `visual_describe` e `visual_inspect` incluem
  `usage`: candidatos `arquivo:linha` encontrados varrendo o projeto pelas classes, id, `data-testid`
  e componente do elemento (markup priorizado, orçamento de 3000 arquivos/24MB, 3 por token). No
  Chromium, `visual_inspect` resolve source maps de CSS (`sourceMap: true` + `generatedSource`) e
  expõe `element.component`/`element.source` do fiber do React. É um candidato, não a linha exata do
  JSX.

## 1.2.1

- **Zod 4.6.7, por causa de CVE-2023-54404 / GHSA-mrhx-c7xc-m3w5.** O Zod 3 acumulava um erro por
  elemento ao validar arrays grandes sem limite, o que permitia exaustão de memória. O upgrade exige
  `z.record(z.string(), z.string())` no schema de `visual_apply`; a API pública não muda.

## 1.2.0

- **`--init --write` edita a config do harness direto**, sem subprocesso. JSON estrito ganha merge
  nativo (OpenCode `mcp.servers`, Claude `.mcp.json`, Cursor, VS Code `servers`); Codex ganha
  append-only em `~/.codex/config.toml`. Com `.bak` quando o arquivo já existia, recusa JSONC e nó
  intermediário que não seja objeto, e não duplica servidor já registrado.
- **A skill é instalada junto.** `--init --write` copia `skills/visual-audit/` para os roots de
  OpenCode, Claude, Cursor, Codex e VS Code. Um manifesto `.visual-audit-install.json` (versão +
  hash) evita sobrescrever edição local; `--force` substitui e deixa `<skill>.bak`; `--no-skill`
  limita a config.
- **Entry durável sob `npx`/`pnpx`.** Em vez de gravar o caminho do cache temporário, o `--write`
  registra `npx -y visual-audit-mcp@<versão>`; instalação durável continua com `node <caminho>`.
- `--global` passa a valer também para a skill.

## 1.1.3

- `bin` sem o prefixo `./`, que o npm normalizava a cada publish com um aviso enganoso
  ("script name ... was invalid and removed") — o binário sempre funcionou.
- `./package.json` exposto em `exports`, para ferramentas que leem o manifest do pacote.

## 1.1.2

Sem mudança de comportamento: esta versão existe para validar a publicação pelo pipeline.

- Primeiro release publicado pelo GitHub Actions em vez de manualmente, com o npmjs autenticado
  por **Trusted Publishing** (OIDC) em vez de token de longa duração.
- **Documentação dividida**: o README caiu de 530 para 133 linhas e virou decisão em uma tela;
  instalação, regras, fluxos, cross-engine, supressões, publicação e arquitetura foram para `docs/`,
  com índice no README. Duas seções duplicadas sobre registrar no harness viraram uma.

## 1.1.1

Preparação para publicação aberta.

- **`package-lock.json` aponta para o npm público.** Todos os `resolved` vinham de um registry
  interno; fora daquela rede o `npm ci` falhava e o host interno vazava. Reescrito e validado com um
  `npm ci` real contra `registry.npmjs.org` (138 pacotes).
- **Licença MIT** (`LICENSE`), e o arquivo passou a ser incluído no pacote.
- **Documentação de campo sanitizada**: os relatórios de teste citavam projetos e tokens internos.
  Viraram `docs/FIELD-NOTES.md`, com as lições de engenharia e sem nomes. `docs/FIELD-TEST.md`
  passou a usar `npx` em vez de caminho absoluto.
- `CONTRIBUTING.md`, CI no GitHub Actions (Linux, Chromium + WebKit) e metadados de autor no
  `package.json`.

## 1.1.0

- **`--init`**: gera a configuração para OpenCode, Claude Code, Cursor, Codex e VS Code no formato
  que cada um recomenda, com detecção do arquivo existente e do servidor já registrado.
  `--write` só grava JSON de projeto, com `.bak`, e recusa arquivo que não seja JSON estrito.
- `--version` e `--doctor` no CLI, para testar sem cliente MCP.

## 1.0.0

Primeira versão com escopo declarado.

- **`visual_compare` classifica divergências** em `layout`, `native-control` e `font-metric`. Controles
  nativos e monoespaçadas diferem em todo engine e nunca são acionáveis; o resumo conta os três, mas
  só `layout` é listado. Em 10 páginas de admin: 233 divergências, 40 listadas, 29 escondidas.
- **Pacote publicável**: `main`/`types`/`exports` tipados, `files` inclui `skills/`, `prepublishOnly`
  builda e testa, artefatos de teste fora do tarball.
- `SKILL.md` para agentes, com o loop, o modelo de custo, a triagem e os anti-padrões.
- Escopo e limites da 1.0 declarados no README.

## 0.8.1

- **Ancestralidade do `compare` por caminho de índices, não por seletor.** Seletores são truncados em
  6 níveis, então o de um elemento profundo é sufixo do ancestral — prefixo nunca casava e toda
  cadeia aninhada virava "causa raiz". 75 roots → 27 na mesma página.

## 0.8.0

- **Página que não renderizou deixa de parecer limpa.** Todo audit carrega `page`
  (`elements`, `textLength`, `stylesheets`, `rendered`) e, quando quase nada renderizou, emite o
  sinal `page-not-rendered`. Erro de página só conta quando o texto também é quase nulo.

## 0.7.0

Correções vindas do primeiro teste em campo:

- `<option>`/`<optgroup>`/`<datalist>` nunca são caixas — fora do `zero-size-with-content`.
- Barra `fixed`/`sticky` cobrindo um controle vira `info`, não `critical`.
- Budget com diversidade: nenhuma regra pode ocupar todos os slots (eram 13 de 15 em `low-contrast`).
- Ligadura de ícone julgada a 3:1 (componente de UI), não 4.5:1 (texto).
- Uma navegação por passe em vez de uma por viewport: 63s → 8.3s numa story, sem perder finding.
- CLI encerra: `browser.close()` pendurado não congela mais o terminal.

## 0.6.0

- **`visual_apply`**: testa um fix em CSS na página descartável e re-mede. Detecta declaração que
  perde para `!important` (compara o computado antes/depois) e fix que cria defeito pior.

## 0.5.0

- **Crawl paralelo** (`concurrency`, default 3), resultados idênticos em qualquer valor.
  Documentada a invariante que o torna seguro: o bloco de cache é síncrono.

## 0.4.0

- **`visual_crawl`**: rotas same-site por links, agregação de defeitos entre rotas, `dryRun`.
- **`fill-available-indefinite-height`**: detecta o bug de WebKit em que `-webkit-fill-available` sem
  ancestral definido resolve para o viewport (590px onde o Chromium colapsa para 16px).

## 0.3.0

- **Cross-engine** (chromium/webkit/firefox) com classificação root/propagated/shifted/missing.
- Abstração de engine no driver; WebKit/Firefox sem CDP caem para CSSOM em `inspect` e breakpoints.

## 0.2.0

- **Condições de renderização**: `pseudo-i18n` (infla cada palavra em 40%) e `text-zoom` (200%).
- **`visual_inspect`**: cascata com `arquivo:linha` no Chromium.
- Regra `text-spills-outside-box`: texto maior que a própria caixa, invisível para regras de box.

## 0.1.0

- Coletor in-page com 12 regras, triagem (dedupe, cluster, ranking, budget), supressão por atributo
  com sidecar, `visual_recheck`, e as duas barreiras de produção (plugin Babel + guard de build).
