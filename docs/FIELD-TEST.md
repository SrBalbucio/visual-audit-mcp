# Teste em campo

Objetivo: provar (ou derrubar) três hipóteses em um projeto real.

1. Acha bug que você não sabia que tinha.
2. O ruído é baixo o suficiente para o modelo não ignorar o relatório.
3. É rápido o suficiente para acontecer **durante** o trabalho, não depois.

Sem esses três, o resto é irrelevante.

## Antes de começar

```bash
cd visual-audit-mcp && npm run build

cd <seu-projeto>
cat > visual-audit.config.json <<'JSON'
{
  "baseUrl": "http://localhost:5173",
  "auth": { "storageState": null },
  "browser": { "mode": "launch", "engine": "chromium" },
  "budget": { "maxFindings": 40, "maxImages": 10 }
}
JSON
```

Se o app exige login, gere o estado uma vez:

```bash
npx playwright-core codegen --save-storage=auth.json http://localhost:5173
```

e aponte `auth.storageState` para `"auth.json"` (relativo ao config).

## Determinismo primeiro

Antes de julgar qualidade, prove que duas execuções iguais dão o mesmo resultado:

```bash
node D:/Projetos/visual-audit-mcp/dist/index.js --audit <url> > a.json
node D:/Projetos/visual-audit-mcp/dist/index.js --audit <url> > b.json
node -e "const a=require('./a.json'),b=require('./b.json');const ia=a.findings.map(f=>f.id).sort(),ib=b.findings.map(f=>f.id).sort();console.log('ids iguais:',JSON.stringify(ia)===JSON.stringify(ib),'| unstable:',b.stats.unstable)"
```

Se `ids iguais: false` sem você ter mudado nada, pare: nenhum outro número vale. Reporte.

## Protocolo

Rode na ordem e **anote os números**. Sem números não há teste, há impressão.

### 1. Sanidade de descoberta (barato)

```bash
node D:/Projetos/visual-audit-mcp/dist/index.js --crawl http://localhost:5173 --dry-run --max-routes=30
```

- [ ] As rotas listadas são as que importam? (tem `/login`, `/logout`, `/api`?)
- [ ] Faltou rota que só existe por `pushState` sem `<a href>`? → use `routes: [...]`
- [ ] Quantas rotas: `discovered` = ____

Se a descoberta estiver errada, pare aqui. Crawl errado produz relatório inútil.

### 2. Uma página, modo fast

```bash
node D:/Projetos/visual-audit-mcp/dist/index.js --audit http://localhost:5173/  > fast.json
```

| Métrica | Valor | Meta |
|---|---|---|
| `durationMs` | | < 20s |
| `findings.length` | | — |
| `stats.unstable` | | 0 |
| `stats.truncated` | | 0 (ou saiba o que ficou de fora) |
| `signals` (console/layout-shift) | | — |

Depois abra `fast.json` e classifique os **10 primeiros** à mão:

- **Real** — você corrigiria hoje.
- **Intencional** — deveria virar supressão.
- **Ruído** — detector errado.

| Top-10 | Contagem |
|---|---|
| Real | |
| Intencional | |
| Ruído | |

**Meta: ruído ≤ 30% no top-10.** Acima disso, o problema é o ranking, não o detector —
provavelmente falta cluster ou o threshold está baixo. Não "conserte" silenciando regra.

### 3. A mesma página, modo deep

```bash
node D:/Projetos/visual-audit-mcp/dist/index.js --audit http://localhost:5173/ --deep > deep.json
```

- [ ] Quantos findings só aparecem no deep? ____
- [ ] Algum deles é real? ____
- [ ] `stats.unstable` continua 0? Se não, há animação/async escapando do determinismo.

### 4. Cross-engine (o teste mais importante)

```bash
node D:/Projetos/visual-audit-mcp/dist/index.js --compare http://localhost:5173/
```

| Métrica | Valor |
|---|---|
| `summary.roots` | |
| `summary.propagated` | |
| `summary.shifted` | |
| `summary.findingsOnlyInTarget` | |

Classifique os `roots`:

- [ ] Controles nativos / `system-ui` (esperado, geralmente cosmético)
- [ ] Layout real quebrando no WebKit (o que interessa)
- [ ] Falso positivo

**Sinal de sucesso:** pelo menos **um** `root` que você não sabia e que um usuário de Safari veria.

### 5. Fechar o loop com um fix

Pegue o finding mais claro do passo 2 e:

```
visual_apply({
  findingIds: ["<id>"],
  patches: [{ selector: "<selector do finding>", declarations: { ... } }]
})
```

- [ ] `target[].status` = `fixed`?
- [ ] `applied[].declarations[].changed` = true em todas? (se não, algum `!important` venceu)
- [ ] `regressions` vazio? Se não, o fix trocou um defeito por outro.

### 6. Crawl completo

```bash
node D:/Projetos/visual-audit-mcp/dist/index.js --crawl http://localhost:5173/ --max-routes=15 > crawl.json
```

| Métrica | Valor | Meta |
|---|---|---|
| `durationMs` | | < 25s para 15 rotas |
| `summary.findingsTotal` | | — |
| `clusters.length` | | ≤ 25 |
| rotas com erro | | 0 |

- [ ] Os clusters com `routes > 1` são uma causa raiz só? (é o ponto do crawl)
- [ ] Alguma rota deu `error`? (timeout, 404, redirect loop)

## Interpretando o resultado

| Sintoma | Diagnóstico | Ação |
|---|---|---|
| Top-10 com muito ruído | ranking fraco | verifique `cluster.instances`; considere `maxFindings` menor |
| Muitos `unstable` | determinismo furando | reporte: é bug do servidor, não do site |
| `truncated > 0` | budget apertado | suba `maxFindings` e reavalie o ruído |
| Zero findings num app grande | suspeito | teste numa página que você *sabe* estar quebrada |
| `roots` só de controles nativos | normal | foque em `findingsOnlyInTarget` |

## O que fazer com os achados

Cada classe tem um destino diferente:

- **Real** → corrija. Tente `visual_apply` antes.
- **Intencional** → `visual_suppress` com `why` e `until`. Se aparecer 5 vezes, a supressão
  provavelmente deve ir no componente raiz, não no elemento.
- **Ruído** → é bug do detector. Abra em `fixtures/broken.html`, prove com um teste e só então
  ajuste a regra. Nunca ajuste o threshold para "sumir" com o sintoma.

## Critério de encerramento

O teste em campo passa se, no fim:

1. Pelo menos **um** bug real foi encontrado que não estava no radar.
2. **Zero** findings instáveis (`unstable = 0`).
3. O relatório de uma página cabe na conversa (sem truncar o que importa).
4. Rodar de novo sem mudar nada dá o **mesmo** resultado (ids idênticos).

Falha se qualquer um dos quatro não valer. Os itens 2 e 4 são os mais importantes: são eles que
fazem o modelo confiar no relatório na segunda vez.
