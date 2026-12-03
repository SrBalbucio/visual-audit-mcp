# Contribuindo

## Antes de tudo

```bash
npm install
npm run build
npm test
```

`npm test` roda build, o teste do plugin de strip, o teste do `--init` e o smoke em browser real
(Chromium + WebKit). Precisa de browser instalado; `npx visual-audit-mcp --doctor` diz o que falta.

## A regra que não se quebra

Um finding é **observação**, não veredito. Se uma mudança fizer o servidor decidir sozinho que algo
é bug, ela está errada. O servidor pode deduplicar, agrupar, ordenar, descartar o não-reprodutível e
aplicar supressão. Não pode julgar intenção.

Consequência prática: toda regra nova precisa de um `question` — a pergunta que o modelo responde.

## Adicionando ou corrigindo uma regra

1. Reproduza em `fixtures/`. Se for específico de engine, use `fixtures/cross-engine.html`.
2. Adicione a asserção em `src/test/smoke.ts`.
3. Rode `npm test` e confirme `unstable: 0`.

Falso positivo **é bug**. Não mexa em threshold nem adicione supressão global para fazer o sintoma
sumir — isso troca um bug visível por um invisível.

Antes de propor a regra, verifique os três maiores geradores de falso positivo:

- `.sr-only` (conteúdo invisível de propósito);
- `<button>` padrão do Chrome (~21px de altura);
- wrapper cujo filho é quem colapsou.

## Onde as coisas moram

| Caminho | Responsabilidade |
|---|---|
| `src/probes/inpage.ts` | coletor in-page — **deve continuar auto-contido** (é serializado por `page.evaluate`) |
| `src/triage.ts` | dedupe, cluster, ranking, budget |
| `src/compare.ts` | diff entre engines e classificação root/propagated |
| `src/suppress.ts` | atributos, sidecar, lint |
| `src/init.ts` | configuração por harness |
| `src/skill.ts` | instalação da skill e manifesto de versão/hash |
| `plugins/` | remoção dos atributos em produção |

## Commits

Presente do indicativo, dizendo **por que**. Se a mudança corrige um falso positivo, diga qual classe
ele era e qual fixture prova a correção.
