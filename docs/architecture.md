# Arquitetura

Como o servidor funciona por dentro, o que o determinismo garante, e o que ainda não existe.

## Pipeline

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

## Determinismo

Um bug fantasma é pior que um bug não encontrado, porque ensina o modelo a desconfiar do relatório.
Antes de medir: `document.fonts.ready`, imagens decodificadas, `networkidle` tolerante a polling,
animações/transições zeradas, scroll no topo, dois frames de layout. Em modo `deep`, cada viewport
roda `passes` vezes com recarga entre eles; só o reprodutível vira `stable`.

## Estrutura

```
src/
  index.ts              servidor MCP (stdio) + CLI (--audit/--crawl/--compare/--init/--doctor)
  audit.ts              orquestração: viewports x condições x passes -> triage
  triage.ts             redução mecânica (a única coisa que o servidor julga)
  compare.ts            diff entre engines, classificação root/propagated/ruído
  crawl.ts              descoberta de rotas + auditoria paralela + agregação
  apply.ts              testa um fix no browser, sem escrever nos arquivos-fonte
  sessions.ts           persistência local de sessões (describe/recheck/apply entre processos)
  inspect.ts            cascata (CDP no Chromium, CSSOM nos demais)
  init.ts               configuração por harness (print, JSON estrito, TOML append-only)
  skill.ts              instalação da skill + manifesto de versão/hash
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
scripts/
  test-strip.mjs        prova das duas barreiras de produção
  test-init.mjs         prova do --init, entry, merge de config e instalação da skill
fixtures/               páginas com bugs plantados
```

## Roadmap

- **baseline opcional** — diff temporal da mesma engine, além do diff entre engines.
- **Tailwind / CSS-in-JS attribution** — hoje a origem vem do fiber do React em dev builds;
  utilities do Tailwind precisam de source map próprio.
- **Re-audit incremental pós-HMR** — reavaliar só as subárvores sujas em vez de recarregar.
- **Não vamos fazer**: auditoria passiva contínua anexada a toda resposta de tool. Viola a fronteira
  de "não ser meio de campo" e enche o contexto sem o modelo ter pedido.
