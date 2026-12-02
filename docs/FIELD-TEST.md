# Teste em campo

Objetivo: provar (ou derrubar) três hipóteses num projeto real.

1. Acha bug que você não sabia que tinha.
2. O ruído é baixo o suficiente para o modelo não ignorar o relatório.
3. É rápido o suficiente para acontecer **durante** o trabalho, não depois.

Sem esses três, o resto é irrelevante.

## Antes de começar

```bash
npx visual-audit-mcp --version
npx visual-audit-mcp --doctor            # browser, config, rede
```

Se o app exige login, gere o estado uma vez:

```bash
npx playwright-core codegen --save-storage=auth.json http://localhost:5173
```

e aponte `auth.storageState` para `"auth.json"` no `visual-audit.config.json`.

## Determinismo primeiro

Antes de julgar qualidade, prove que duas execuções iguais dão o mesmo resultado:

```bash
npx visual-audit-mcp --audit <url> > a.json
npx visual-audit-mcp --audit <url> > b.json
node -e "const a=require('./a.json'),b=require('./b.json');const ia=a.findings.map(f=>f.id).sort(),ib=b.findings.map(f=>f.id).sort();console.log('ids iguais:',JSON.stringify(ia)===JSON.stringify(ib),'| unstable:',b.stats.unstable,'| rendered:',b.page.rendered)"
```

`rendered: false` ou `ids iguais: false` sem mudança de código: pare. Nenhum outro número vale.

## Protocolo

### 1. Sanidade de descoberta (barato)

```bash
npx visual-audit-mcp --crawl http://localhost:5173 --dry-run --max-routes=30
```

- [ ] As rotas listadas são as que importam? (`/login`, `/logout`, `/api` apareceram?)
- [ ] Faltou rota que só existe por `pushState` sem `<a href>`? → use `--routes-file`
- [ ] Quantas rotas: `discovered` = ____

Descobriu errado? Pare aqui. Crawl errado produz relatório inútil.

### 2. Uma página, modo fast

```bash
npx visual-audit-mcp --audit http://localhost:5173/ > fast.json
```

| Métrica | Meta |
|---|---|
| `durationMs` | < 20s |
| `page.rendered` | `true` |
| `stats.unstable` | 0 |
| `stats.truncated` | 0, ou saiba o que ficou fora |

Classifique os **10 primeiros** à mão: **real** / **intencional** / **ruído**.

**Meta: ruído ≤ 30% no top-10.** Acima disso o problema é ranking, não detector — provavelmente
falta cluster ou o threshold está baixo. Não "conserte" silenciando regra.

### 3. A mesma página, deep

```bash
npx visual-audit-mcp --audit http://localhost:5173/ --deep > deep.json
```

- [ ] Quantos findings só aparecem no deep?
- [ ] Algum é real?
- [ ] `stats.unstable` continua 0? Se não, há animação/async escapando do determinismo.

### 4. Cross-engine

```bash
npx visual-audit-mcp --compare http://localhost:5173/
```

| Métrica | O que significa |
|---|---|
| `summary.roots` | causas prováveis (já sem ruído de engine) |
| `summary.byClass` | o que foi contado e escondido |
| `summary.findingsOnlyInTarget` | bug que só existe no outro engine |

- [ ] Algum `root` com tag `div`/`span`/`p` e delta > 8px? Investigue esse.
- [ ] `includeNoise` só se você desconfiar de controle nativo.

**Sinal de sucesso:** pelo menos um `root` que você não sabia e que um usuário do outro engine veria.

### 5. Fechar o loop com um fix

Pegue o finding mais claro e, via agente:

```
visual_apply({ findingIds: ["<id>"], patches: [{ selector: "<seletor>", declarations: {...} }] })
```

- [ ] `target[].status` = `fixed`?
- [ ] `applied[].declarations[].changed` = true em todas? (se não, um `!important` venceu)
- [ ] `regressions` vazio? Se não, o fix trocou um defeito por outro.

### 6. Crawl completo

```bash
npx visual-audit-mcp --crawl http://localhost:5173/ --max-routes=15 > crawl.json
```

- [ ] `durationMs` < 25s para 15 rotas
- [ ] Alguma rota com `error`?
- [ ] Clusters com `routes > 1` são uma causa raiz só?

## Interpretando

| Sintoma | Diagnóstico | Ação |
|---|---|---|
| Top-10 ruidoso | ranking fraco | veja `cluster.instances`; reduza `maxFindings` |
| Muitos `unstable` | determinismo furando | é bug da ferramenta, não do site |
| `rendered: false` | não montou | CSS, auth ou URL — não é código limpo |
| `truncated > 0` | budget apertado | suba `maxFindings` e reavalie |
| Zero findings num app grande | suspeito | teste uma página que você *sabe* quebrada |

## O que fazer com os achados

- **Real** → corrija. Tente `visual_apply` antes.
- **Intencional** → `visual_suppress` com `why` e `until`, no componente raiz.
- **Ruído** → é bug do detector. Reproduza em `fixtures/`, prove com teste, só então ajuste a regra.
  Nunca mexa no threshold para "sumir" com o sintoma.

## Critério de encerramento

1. Pelo menos **um** bug real que não estava no radar.
2. **Zero** findings instáveis.
3. O relatório de uma página cabe na conversa.
4. Rodar de novo sem mudar nada dá os **mesmos ids**.

Falha se qualquer um não valer. Os itens 2 e 4 são os mais importantes: são eles que fazem o modelo
confiar no relatório na segunda vez.
