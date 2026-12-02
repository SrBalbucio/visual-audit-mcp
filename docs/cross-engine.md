# Cross-engine (WebKit)

Comparar a mesma página em dois engines é a condição mais valiosa que existe, porque pega o que
nenhum viewport pega: a página está "certa" e mesmo assim diferente.

`visual_compare` renderiza a mesma página em dois engines. É a condição mais valiosa que existe,
porque pega o que nenhum viewport pega: a página está "certa" e mesmo assim diferente.

Duas evidências saem juntas:

1. **Divergência de layout por elemento** — tamanho, altura e **número de linhas de texto**.
2. **Findings que existem em só um engine** — `presentIn: "target"` é o bug específico do alvo.

### O problema é a consequência, não a medição

Quando um botão fica 3px mais alto no WebKit, **todo elemento abaixo dele desloca 3px**. Comparar
posição absoluta gera centenas de "diferenças" que são todas o mesmo fato. Por isso toda divergência
é classificada:

| Classe | Significado |
|---|---|
| `root` | Tamanho ou quebra de linha mudou e **nenhum descendente** mudou. A causa provável. |
| `propagated` | Mudou, mas um descendente também mudou. Provavelmente consequência. |
| `shifted` | Só a posição mudou. Cascata vertical. **Resumido, no máximo 8 exemplos.** |
| `missing` | O elemento existe em um engine e não no outro. |

Medido na fixture `cross-engine.html` (1024px): **5 roots, 4 propagated, 1 shifted** — e os roots
são exatamente os controles nativos e o `system-ui`.

### O que realmente diverge (medido, não chutado)

Testando dezenas de padrões "clássicos de Safari" (flex + `min-width:0`, `aspect-ratio`, `line-clamp`,
`gap` com porcentagem, `position: sticky`, `clamp()`), a divergência foi **zero**. O WebKit atual é
muito conformante nesses casos. Onde a divergência apareceu de verdade:

- **Controles nativos** (UA stylesheet): `button` +4px de altura e −5.6px de largura, `input` −25px
  de largura, `select` +9px de altura.
- **`font-family: system-ui`** resolve para fontes diferentes → −3px de altura de linha.
- **`<details>/<summary>`** → +3px e **uma linha de texto a menos** (quebra divergente).

Ou seja: o valor não está em caçar bugs exóticos de layout, está em pegar que **seu design system
assume métricas de UA que não são as mesmas em todo navegador**.

### Custo e ajuste

Roda a auditoria duas vezes — é a tool mais cara. `thresholdPx` (default 2px) controla o ruído;
abaixar para 1px pega deriva subpixel e enche a lista. O baseline resolve a matriz de viewports e o
alvo a reutiliza **verbatim**, para que as duas capturas fiquem alinhadas.

### O que degrada no WebKit

- `visual_inspect` no WebKit usa fallback via CSSOM: mesmos seletores e declarações, **sem
  `arquivo:linha`** e sem stylesheets cross-origin. Para atribuição completa, inspecione no Chromium.
- Descoberta de breakpoints cai para leitura de CSSOM (sem CDP): funciona para CSS same-origin.
- Attach mode é CDP, portanto só Chromium.

### O bug do `-webkit-fill-available` (WebKit)

Um dos motivos desta ferramenta existir. Quando a cadeia de ancestrais não tem altura definida,
WebKit resolve `height: -webkit-fill-available` contra o **initial containing block**; Chromium
resolve para `auto`. O elemento não colapsa: ele vira do tamanho da viewport, e o documento cresce
indefinidamente.

Medido em `fixtures/fill-available.html`, viewport 800×600:

| Caso | Chromium | WebKit |
|---|---|---|
| `height:100%` em pais `auto` | 16px | **590px** |
| `grid-template-rows:1fr` com altura auto | 16px | **590px** |
| `min-height:-webkit-fill-available` em flex auto | 16px | **590px** |
| `overflow:auto` sem altura | 16px | **590px** |
| flex com `height:200px` (definido) | 190px | 190px ✅ |
| `position:absolute; inset:0` (definido) | 118px | 110px ✅ |

Documento: 600px no Chromium, **2746px** no WebKit.

A regra é baseada em **sintoma observado**, não em teoria: declara `fill-available` para altura
**e** ficou com pelo menos metade da altura da viewport **e** tem menos de 40% disso em conteúdo.
Os dois casos legítimos acima passam ilesos. Por isso ela só dispara onde o bug se manifesta —
para detectar a incompatibilidade antes de abrir o Safari, use `visual_compare`, que compara contra
o Chromium e aponta o `dh` de ~574px como causa-raiz.
