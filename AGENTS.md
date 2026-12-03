# AGENTS.md

Guia para agentes que forem mexer neste repositório.

## A invariante que não se quebra

`Finding` é **observação**, não veredito. Se uma mudança fizer o servidor dizer "isto é um bug",
ela está errada. O servidor pode: deduplicar, agrupar, ordenar, descartar o não-reprodutível,
aplicar supressão. Não pode: julgar intenção.

Consequência prática: toda regra nova precisa de `question` — a pergunta que o modelo deve responder.

## Comandos

```bash
npm run build     # tsc
npm test          # build + prova do strip plugin + smoke real no Chrome
npm run smoke     # só o end-to-end (fixtures reais, browser real)
```

## Onde as coisas moram

- `src/probes/inpage.ts` — **deve ser auto-contida.** É serializada por `page.evaluate`. Nada de
  import de runtime, closure ou referência ao escopo do módulo. Só tipos (apagados no build).
- `src/init.ts` — config por harness. Padrão é imprimir; `--write` só toca JSON estrito ou TOML
  append-only. Não chame o CLI do harness daqui.
- `src/skill.ts` — instalador da skill. O manifesto `.visual-audit-install.json` (versão + hash)
  decide se a cópia é nossa e se pode ser atualizada; nunca sobrescreva sem ele.
- `src/triage.ts` — a única camada que "julga": igualdade de observação e ordem.
- `src/suppress.ts` — atributos no DOM são a fonte da verdade; o sidecar é exceção; o cache é descartável.
- `plugins/strip-visual-ok.cjs` — em dev renomeia, em prod remove. Nunca inverta isso.

## Gotchas

- **Nunca escreva em stdout** no servidor MCP (`src/index.ts`). Use `process.stderr`.
- `_debugSource` do React só existe em build de dev. Walker do fiber precisa de guarda e bail.
- Contraste sobre gradiente/imagem é estimado: sempre `confidence` baixa + aviso na pergunta.
- Antes de adicionar regra, verifique se ela dispara em `.sr-only`, em `<button>` padrão do Chrome
  (altura ~21px) e em wrappers de filho colapsado. Esses três são a maior fonte de falso positivo.
- `data-visual-ok` **nunca** pode chegar em produção. Se tocar no plugin ou no guard, rode
  `npm run test:strip`.
- Breakpoints vêm do CSS do projeto (`CDP CSS.getMediaQueries`); não invente lista de devices.
- **Condições custam caro**: cada uma é uma varredura completa de viewports. Só adicione uma se ela
  revelar uma classe de bug que as outras não revelam. E declare as regras dela em
  `CONDITION_RULES` (`src/audit.ts`) — regra de cor sob `forced-colors` só gera falso positivo.
- **Não emule `forced-colors` para detectar sombra**: o Chrome zera `box-shadow` no computed style
  sob esse modo, então a evidência desaparece. As regras de alto contraste são dedutivas, em modo
  normal. Isso está registrado aqui porque é fácil "consertar" para o lado errado.
- **O diff cross-engine depende do coletor**: a captura de layout vive dentro de `collectInPage`
  justamente para garantir que os seletores venham do mesmo algoritmo dos findings. Se você mover
  isso para um probe separado, os selectors divergem e o diff quebra em silêncio.
- **Classificação de divergência**: `root` = mudou e nenhum descendente mudou; `propagated` = um
  descendente também mudou. É heurística, não causalidade — por isso `causedBy` e os dois grupos
  vão para o modelo. Não "simplifique" removendo `propagated`: sem ele, um pai com `height` fixo
  viraria root errado.
- **WebKit e Firefox não têm CDP**: `visual_inspect` cai para CSSOM (sem linha) e a descoberta de
  breakpoints também. Não adicione chamada de CDP fora de `engine === "chromium"` sem fallback.
- O coletor deve rodar **idêntico** em todos os engines. Nada de ramo condicional por engine dentro
  das regras: o objetivo é medir a diferença do engine, não criá-la.
- **`visual_apply` não pode escrever arquivo.** Ele existe para testar hipótese em página descartável.
  Se um dia precisar persistir algo, isso vira outra tool com outro nome e confirmação explícita.
- O hook `transform` de `runAudit` roda **a cada pass**, depois de `stabilize` (ou seja, o documento
  já recarregou). Qualquer patch aplicado nele precisa ser idempotente.
- Declaração CSS aplicada como inline **perde para `!important`**. Nunca reporte "fixed" baseado só
  no fato de o patch ter sido escrito: compare o computado antes/depois. É o que o `changed` faz.
- **`getComputedStyle().height` nunca devolve `auto`** — devolve o valor usado em px. Qualquer
  heurística de "este ancestral tem altura definida?" baseada nisso está errada. Foi por isso que a
  regra de `fill-available` migrou para sintoma observado (altura ≈ viewport + conteúdo quase vazio).
- Em WebKit, `-webkit-fill-available` **propaga** o tamanho para o pai, então "filho maior que o pai"
  também não serve como detector. O discriminador que funciona está descrito no bloco da regra.
- **O bloco de cache em `runAudit` é síncrono de propósito** (`loadCache` → `updateCache` →
  `saveCache` sem nenhum `await` no meio). É o que torna seguro o crawl paralelo escrever no mesmo
  arquivo. Se alguém inserir um `await` ali, dois audits concorrentes passam a perder atualizações.
  Não mexa sem colocar a escrita atrás de um mutex.
- O crawl é **same-site por links**: nada de `pushState` sem `<a href>`, nada de formulário, nada de
  rota atrás de login sem `storageState`. Não transforme isso num crawler genérico.
- Texto que estoura a própria caixa **não** aparece nas regras baseadas em box: os retângulos dos
  irmãos não se cruzam. É por isso que `text-spills-outside-box` usa `Range.getBoundingClientRect()`.
- **Skill instalada tem manifesto** (`.visual-audit-install.json`, versão + hash). Se o hash do alvo
  não bater com o manifesto, a cópia foi editada: pule e avise. `--force` é a única saída, e ele
  deixa `<skill>.bak` antes de substituir.

## Ao alterar uma regra

1. Adicione o caso em `fixtures/broken.html`.
2. Adicione a asserção em `src/test/smoke.ts`.
3. Rode `npm test` e confirme que `unstable` continua 0 nos fixtures.
