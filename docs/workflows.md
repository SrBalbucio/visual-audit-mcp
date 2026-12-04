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

## Atribuição de origem (Tailwind/CSS-in-JS)

O fiber do React só existe em dev builds e não cobre utilitários do Tailwind nem classes geradas por
CSS-in-JS. Para esses casos:

- **`visual_describe`** inclui `usage` por finding: candidatos `arquivo:linha` encontrados varrendo o
  projeto pelas classes, `id`, `data-testid` e nome do componente do elemento. `usageScan` informa
  quantos arquivos foram lidos e se o orçamento estourou.
- **`visual_inspect`** adiciona `element.component`/`element.source` do fiber (quando existe) e
  `usage` para o elemento inspecionado.
- No Chromium, cada regra CSS pode vir com `sourceMap: true`; nesse caso `source` é o arquivo
  **original** do source map e `generatedSource` guarda a localização do CSS servido.
- A varredura prioriza markup (`.html`, `.jsx`, `.tsx`, `.vue`, `.svelte`, `.astro`, ...), depois
  scripts e CSS. O resultado é limitado a 3 candidatos por token e cacheado por ~10s.
- `usage` é **candidato**, não a linha exata do JSX. Uma classe pode aparecer em vários componentes;
  classes geradas (`css-1x2y3z`) podem só existir no runtime. Nesses casos, use o componente do fiber
  ou o `visual_inspect` da definição.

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

## HMR / re-audit incremental

`visual_audit({ keepOpen: true })` mantém o browser context vivo. Depois de editar um componente
(Vite/React Fast Refresh aplica no lugar), chame `visual_reaudit`:

```jsonc
{ "scopes": ["#checkout"] }  // explícito
{}                            // usa as raízes que o MutationObserver marcou como sujas
```

- A varredura roda em 1 passe, condição `default`, nas mesmas viewports do baseline.
- O resultado é um delta (`new`, `changed`, `resolved`, `persisting`) e uma nova `sessionId` para
  `visual_describe`.
- O coletor inclui o pai e os irmãos adjacentes do escopo, então overlap/off-screen na borda não
  desaparece só porque o irmão não estava na lista.
- `visual_reaudit` sem `scopes` só funciona com uma página live; sem live, passe `scopes` e ele
  recarrega uma vez.
- `keepOpen` só vale para `conditions: ["default"]`; pseudo-i18n/text-zoom mutam o documento e
  precisam de reload.
- O escopo automático é heurístico: HMR que só troca texto/atributo pode não marcar dirty — passe
  `scopes` explícito nesse caso.
- A identidade do finding é regra + seletor + condição. Substituir um elemento mantendo o mesmo
  seletor pode aparecer como `changed`, não como `new`. `resolved` é best-effort sobre o DOM atual.

## Baseline temporal

`visual_baseline` salva uma auditoria nomeada e compara uma execução posterior:

```jsonc
{ "action": "save", "name": "checkout-1440", "sessionId": "s_..." } // omita sessionId para a última
{ "action": "list" }
{ "action": "compare", "name": "checkout-1440" }                    // re-audita a URL do baseline
{ "action": "compare", "name": "checkout-1440", "sessionId": "s_..." } // ou compara uma sessão
{ "action": "drop", "name": "checkout-1440" }
```

- `compare` sem `sessionId` roda uma auditoria nova na mesma URL, engine, viewports, condições e mode
  do baseline.
- O resultado é `new` / `resolved` / `changed` / `persisting`, com resumo por regra. `persisting` só
  vem como contagem.
- `changed` compara severidade e geometria (tolerância de 2px) na mesma viewport.
- O baseline é local de máquina (`.visual-audit/baselines/`), específico de engine/viewport; não é
  aprovação de screenshot.
- Em `sessionId`, use uma sessão de auditoria **completa**. Uma sessão de `visual_reaudit` é um
  subconjunto escopado e faria o baseline inteiro parecer resolvido.
- Se o orçamento da auditoria atual truncar findings, o `note` avisa que `resolved` pode estar
  subestimado; o mesmo vale para o baseline e `new`.
