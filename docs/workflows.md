# Fluxos

O ciclo completo — auditar, entender, testar o fix, verificar — e a varredura de um app inteiro.

```
visual_audit -> visual_describe -> visual_inspect -> visual_apply -> (editar) -> visual_recheck
```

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

`visual_apply` não escreve nos seus arquivos-fonte. Ele valida a hipótese; a edição do arquivo é sua.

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
  findings. `sampleId`, `sampleSelector` e `sampleText` apontam para um finding real, então o cluster
  já é acionável sem abrir a página.
- **Cada rota tem seu `sessionId`**, então você pode aprofundar só na página que interessa.
- **Sessões persistem** em `.visual-audit/sessions/` (estado local da máquina — mantenha
  `.visual-audit/` no seu `.gitignore`), então `visual_describe`, `visual_recheck` e `visual_apply`
  continuam funcionando depois de reiniciar o servidor — ou quando o host sobe um processo por
  chamada.
- **Paralelo por padrão** (`concurrency: 3`): cada rota ganha seu próprio browser context, então o
  resultado é idêntico em qualquer valor — só o tempo muda. Medido numa fixture de 4 rotas:
  13.2s sequencial → 7.8s com 3 → 5.7s com 4. Num app de 15 rotas é a diferença entre 45s e ~18s.

Custo: ~3s por rota sequencial, dividido pela concorrência. Rode `dryRun` primeiro para saber no
que vai gastar.
