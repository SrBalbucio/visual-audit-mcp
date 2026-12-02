# Resultado do teste em campo #2

**Alvo:** `domains/domains-pwa` — 71 stories de admin no Storybook (porta 6008).
**Data:** 2026-12-02 · **Versão:** 0.7.0 → 0.8.0

## Antes de medir: o ambiente estava quebrado

Três obstáculos, nenhum deles do código da aplicação:

1. **`node_modules` inteiro apontava para `E:\`**, drive que não existe mais. O repo foi movido e
   o pnpm nunca foi reinstalado. `pnpm install --frozen-lockfile` (com `CI=true`, porque o pnpm
   pede confirmação para apagar o diretório) resolveu em 30s.
2. **Cache do Storybook com 185MB da instalação antiga** — `@hyper_style_setup.js` dava 404 e
   nenhuma story montava. Apagar `node_modules/.cache/storybook` e reiniciar resolveu.
3. **`127.0.0.1` é rejeitado** pelo dev server (host fora do `allowedHosts`). Com `localhost`
   funciona. O sintoma é idêntico a "página limpa", que é o pior tipo de falha silenciosa.

## Resultado

| Métrica | Valor |
|---|---|
| Stories de admin | 71 |
| Renderizam de verdade | **46** |
| Rotas auditadas | 46 |
| Findings | 167 |
| Clusters | 9 |
| `unstable` | 0 |
| Duração | 180s (3.9s/rota, concorrência 3) |

### Distribuição

| Regra | Findings |
|---|---|
| `low-contrast` | 159 |
| `document-horizontal-overflow` | 6 |
| `text-same-as-background` | 2 |

## A hipótese estava errada

A expectativa era "o admin todo está falho, sem responsividade de verdade". Medido:

- **Só 6 de 46 páginas** têm overflow horizontal, e por pouco: `.admin-prices-card` estoura **28px**
  em 375px (403px de conteúdo em 375px de viewport). É bug real, mas localizado.
- Tabelas (`Domain Orders`, `Users`, `Certificates`) **não** estouram — o design system v4 resolve.
- O problema sistêmico é **contraste**, não layout.

### O token de aviso é o vilão

```jsonc
{ "text": "Pendente", "color": "rgb(255,255,255)", "background": "rgba(219,157,0,1)", "ratio": 2.38 }
{ "text": "Último erro: Dynadot API…", "color": "rgb(219,157,0)", "background": "rgba(249,237,209,1)", "ratio": 2.04 }
```

Branco sobre âmbar a **2.38:1**. Repete em 18 rotas (cluster `o$7`, 24 instâncias) e em 12 rotas
(`i$8`, 333 instâncias). É um par `--warning-fg` / `--warning-bg` mal calibrado, não 159 defeitos.

## Lacunas do harness de stories (não do layout)

- **25 de 71 stories de admin renderizam nada.** As variantes `--no-permission` produzem o erro
  `This action requires a logged-in user` em vez da tela de permissão que o nome promete.
- `Base Domains` e `Registry Accounts` caem no mesmo erro e não montam, apesar de receberem
  fixtures por props — a página chama a API mesmo com `VITE_FIXTURES=true`.
- `storybook-static/iframe.html` referencia `/node_modules/@hyper/style/dist/*.css` por caminho
  absoluto: o artefato publicado sobe sem CSS em qualquer host real.

## Correção que o campo forçou

Um `visual_audit` que retorna `findings: []` porque a página não renderizou é a saída mais
perigosa possível — parece "está tudo limpo". Agora o resultado carrega:

```jsonc
"page": { "elements": 459, "textLength": 2417, "stylesheets": 124, "rendered": true }
```

e, quando `rendered: false`, um `signal` de `page-not-rendered` dizendo explicitamente que a lista
vazia **não** significa que a UI está limpa. Erro de página + pouco texto conta como não-renderizado;
erro de página com conteúdo (analytics, fetch secundário) não conta.

Coberto por teste: `fixtures/empty.html` precisa produzir `rendered: false` e o sinal.

## Cross-engine (chromium vs webkit)

10 páginas de admin, 3 larguras (375 / 768 / 1440), 584–1660 elementos comparados por página.

| Página | roots | propagated | muda de linha |
|---|---|---|---|
| overview | 4 | 0 | 1 |
| payment-methods | 5 | 9 | 1 |
| certificates | 8 | 18 | 2 |
| fiscal | 11 | 21 | 2 |
| edgenodes | 11 | 12 | 1 |
| users | 13 | 25 | 2 |
| domain-orders | 27 | 52 | 3 |
| cli-releases | 29 | 22 | 2 |
| base-prices | 32 | 45 | 3 |
| web-hosts | 11 | 25 | 1 |

**114 de 151 roots estão em 375px.** É onde a divergência entre engines se concentra — e onde a
responsividade do admin termina.

### Composição dos roots

| Natureza | Quantidade | Veredito |
|---|---|---|
| `code` / `kbd` (métrica de monoespaçada) | 41 | diferença real de fonte, cosmética |
| controles nativos (`input`, `select`, `button`, `label`) | 43 | esperado em qualquer engine |
| `div` / `span` / `p` (layout) | 54 | **investigar**, ver abaixo |

### O caso confirmado

`.hs-input` dentro do card de preços, em 1440px:

```
chromium: width 228.75px
webkit:   width 467.50px   (2x)
```

Reproduzido fora do audit, resolvendo o mesmo elemento por caminho. É flexbox resolvendo o
tamanho-base de forma diferente — compatível com a migração de `@hyper/style` v4 inacabada.

### Bug que o cross-engine revelou na própria ferramenta

A classificação `root` vs `propagated` usava prefixo de **seletor**, mas os seletores são truncados
em 6 níveis: o seletor de um elemento profundo é um *sufixo* do seletor do ancestral, nunca um
prefixo. Toda cadeia aninhada virava `root`.

Correção: a captura de layout agora carrega um caminho de índices a partir de `<body>`
(`4/0/1/0/3/...`), e ancestralidade é prefixo de caminho. Efeito nas mesmas 10 páginas:

| Página | roots antes | roots depois |
|---|---|---|
| base-prices | 65 | 32 |
| domain-orders | 75 | 27 |
| cli-releases | 47 | 29 |
| users | 34 | 13 |

Enquanto a classificação estava errada, o relatório mandava investigar a árvore inteira em vez das
causas.
