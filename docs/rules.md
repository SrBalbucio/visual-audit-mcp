# Regras e condições

O que o coletor observa, com que severidade, e em que condições de renderização.
Lembre: um finding é **observação**, não veredito.

## Regras

| Regra | Severidade típica | Detecta |
|---|---|---|
| `text-same-as-background` | critical | Contraste ≤ 1.05 (texto literalmente sumido); ícones de ligadura ficam em `low-contrast` 3:1 |
| `low-contrast` | major / minor | Abaixo do WCAG para o tamanho/bold (ícones usam 3:1) |
| `invisible-text` | critical | `color` com alfa ~0 |
| `zero-size-with-content` | critical | Conteúdo em caixa de 0×N ou N×0 |
| `overflow-clipped` | major | `overflow:hidden` cortando conteúdo maior |
| `overlap-static-siblings` | major | Irmãos em fluxo normal (`position:static`) sobrepostos |
| `interactive-occluded` | critical / info | `elementFromPoint` acerta outro elemento; overlay `fixed`/`sticky` é re-testado após scroll (`clearable` = info, `still-occluded` = critical) |
| `element-offscreen` | major | Elemento inteiramente fora da viewport, fora de scroller |
| `document-horizontal-overflow` | major | Rolagem horizontal, com os culpados |
| `text-truncated` | info | Ellipsis / line-clamp escondendo texto |
| `text-spills-outside-box` | major | Texto mais largo que a própria caixa, sem clip (o bug de i18n) |
| `forced-colors-shadow-only` | minor | Separação do elemento vem só de `box-shadow`, que o alto contraste não pinta |
| `forced-colors-background-image` | major | Ícone que só existe como `background-image`, sem rótulo acessível |
| `fill-available-indefinite-height` | major | `height:-webkit-fill-available` sem ancestral definido virou tamanho de viewport (bug de WebKit) |
| `tiny-hit-target` | info | Alvo de toque < 24×24 (WCAG 2.5.8) |
| `visually-hidden-pattern` | info | Padrão `.sr-only` detectado (para não confundir com bug) |

Texto não pintado — `.sr-only`, caixa degenerada, `visibility:hidden` ou opacidade efetiva 0 — fica
fora do cálculo de contraste. Quando a caixa é degenerada, a geometria continua sendo reportada por
`zero-size-with-content` ou `visually-hidden-pattern`. Fundos translúcidos são compostos sobre o
ancestral real, e espaços de cor modernos (`oklch`, `display-p3`, `color-mix`) são normalizados pelo
próprio engine antes da medição.

Modo `fast` (default): 1 passe, só regras acima de `info`, até 6 viewports.
Modo `deep`: `passes` completos, regras `info`, até `maxViewports`.

## Condições de renderização

Uma condição é um ambiente de renderização diferente. O ponto do servidor é justamente "diferentes
condições", mas isso é também a forma mais rápida de estourar o custo — então condições são
**explícitas, finitas, e cada uma declara quais regras fazem sentido dentro dela**.

| Condição | O que faz | Regras |
|---|---|---|
| `default` | renderização normal | todas |
| `pseudo-i18n` | acentua cada letra e infla cada palavra em ~40% | só geometria |
| `text-zoom` | `html { font-size: 200% }` (WCAG 1.4.4) | só geometria |

```jsonc
{ "conditions": ["default", "pseudo-i18n"] }
```

Cada condição custa uma varredura completa de viewports. O finding ganha `condition` e
`conditionLabel`, e o id inclui a condição — o mesmo elemento pode ter problemas distintos em
idiomas distintos, e eles não devem colapsar.

### Por que `forced-colors` não é uma condição

Testado empiricamente: sob `forced-colors: active`, o Chrome aplica `box-shadow: none` **no próprio
computed style**. A evidência some antes de você poder olhar. Então as duas regras de alto contraste
são **dedutivas** e rodam em renderização normal: "sua única separação é uma sombra" e "este ícone
só existe como background-image". Mais barato, determinístico e correto — sem varredura extra.

### Por que `reduced-motion` também não

Comparar com/sem animação é flake por construção, e um bug fantasma é pior que um bug não achado.
O determinismo já neutraliza movimento antes de medir, então não há ganho em observar o estado
animado.
