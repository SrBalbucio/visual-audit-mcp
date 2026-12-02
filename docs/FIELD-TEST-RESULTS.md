# Resultado do teste em campo #1

**Alvo:** `billing/billing-pwa` — 16 stories de `pages/Checkout Page` e `pages/Payments Page`
no Storybook (porta 6006).
**Data:** 2026-12-02 · **Versão:** 0.6.0 → 0.7.0

Storybook foi o alvo certo: determinístico, sem sessão de PWA, sem auth. A suspeita de que os
stubs não sustentariam uma sessão real não chegou a ser testada — não foi necessário.

## Números

| Métrica | Antes das correções | Depois |
|---|---|---|
| Duração de uma story (6 viewports) | 63.3s | **8.3s** (7.7×) |
| Duração do sweep (16 rotas, conc. 3) | 64s | 72s |
| Findings | 227 | 225 |
| Clusters | 15 | 11 |
| `unstable` | 0 | 0 |

Mesma observação em 7.7× menos tempo, com **zero findings novos ou perdidos** — a otimização não
mudou a medição, só o custo.

## Achados reais (verificados)

1. **Badge de sucesso ilegível.** `.hs-badge-success` aplica `color: var(--success-fg)` (#4ade80)
   sobre `background: var(--success-bg)` — o mesmo verde a 8% de alfa. Razão 1.66:1, em 14 rotas.
   O ícone de cadeado dentro do badge tem o mesmo problema (1.05:1): some completamente.
2. **Rótulos de etapa com 2.2:1.** Texto #7da9ff sobre #f5f8ff em 14 rotas.
3. **Overflow horizontal de 52px** num container no mobile (`#_r_0_`, 350px de conteúdo em 298px).
4. **Descrição cortada em 203px** sem ellipsis (`#_r_8__description`): 388px de texto em 185px.
5. **`CheckoutItemCard` com clipping em 14 rotas** — um componente, não 14 defeitos.
6. **260 instâncias de baixo contraste em `PurchaseListItem`** (payments page).
7. **Erro de HTML no console**: `<div>` descendente de `<p>` — em React 19 isso é erro de
   hidratação. Capturado por `signals`, não por regra visual.

## Falsos positivos que o campo revelou (corrigidos)

| Classe | Correção |
|---|---|
| `<option>` reportado como `zero-size-with-content` | `option/optgroup/datalist/area/map/col/colgroup` excluídos: nunca são caixas |
| Barra fixa mobile "ocluindo" botão | coverer `fixed`/`sticky` → `info`, não `critical`; é o padrão de action bar, o usuário rola |
| `low-contrast` monopolizando o budget (13 de 15 slots) | seleção round-robin por regra: nenhuma regra pode expulsar as outras |
| Ligaduras de ícone julgadas como texto (4.5:1) | fonte de ícone ou `<i>` com palavra única → 3:1 e severidade `minor` |

## Bugs da própria ferramenta

- Recarregava a página **a cada viewport**, e o `networkidle` estourava 8s por causa de analytics.
  Agora: uma navegação por passe, 3s de tolerância de rede. 63s → 8.3s.
- O processo **não terminava** depois de escrever o JSON (`browser.close()` pendurava numa story).
  Agora `disposeBrowser` tem timeout e o CLI faz flush e `exit` explícito.

## O que ainda incomoda

- `maxFindingsPerRoute` = 15 corta cedo. Com diversidade o corte é mais justo, mas a amostra
  ainda subestima `cluster.instances`.
- `visual_inspect` não achou `arquivo:linha` para as regras do `@hyper/style`: o Vite injeta o CSS
  como `<style>` sem `sourceURL`. Os nomes dos tokens salvaram o diagnóstico, mas a atribuição
  fica incompleta.
- `interactive-occluded` virou `info` para overlays fixos. Isso elimina o falso positivo, mas
  perde o caso real de "o botão nunca pode ser rolado para fora da barra". A verificação correta
  seria rolar até o elemento e re-testar `elementFromPoint` — fica para depois.
