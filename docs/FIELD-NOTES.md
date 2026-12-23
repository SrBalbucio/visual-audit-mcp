# Notas de teste em campo

Registro do que o uso real ensinou — sobre a **ferramenta**, não sobre os sites testados. Os nomes
dos projetos ficam de fora de propósito; o que interessa é o padrão.

## O que dois projetos reais revelaram

Rodado contra um app de checkout (16 stories) e um painel de administração (46 páginas), ambos em
Storybook, entre a 0.6 e a 1.0.

### A saída mais perigosa é a lista vazia

Três vezes uma página em branco retornou `findings: []`, que lê exatamente como "está tudo limpo":

- cache de dependência do Storybook inválido após reinstalação — o módulo de setup dava 404;
- dev server rejeitando o host (`127.0.0.1` fora do `allowedHosts`);
- componente morrendo no render por falta de autenticação.

Foi por isso que todo audit passou a carregar `page` (elementos, texto, stylesheets, `rendered`) e a
emitir `page-not-rendered`. **Nenhum número do relatório vale sem essa checagem.**

### Uma regra pode engolir as outras

No primeiro projeto, `low-contrast` ocupou 13 dos 15 slots por rota. Os findings de clipping e
overflow — que eram o motivo da auditoria — nunca chegaram. A seleção passou a ser round-robin por
regra: nenhuma regra pode pegar segundos antes de todas pegarem o primeiro.

### Overlay fixo não é bug

Uma barra de ação `position: fixed` cobrindo um botão gerou 13 findings `critical`. A página
reservava `padding-bottom` e o usuário rola até o botão. Corrigido: coverer `fixed`/`sticky` vira
`info`; só o fluxo normal permanece `critical`.

### Controles nativos dominam o diff entre engines

Comparando 10 páginas entre Chromium e WebKit: 151 "raízes" de divergência, das quais 25 eram
`input`/`select`/`button` (UA stylesheet) e 4 eram métrica de monoespaçada. Sobraram ~40 de layout.
Hoje essas duas classes são contadas e escondidas por padrão (`includeNoise` para ver).

### Ancestralidade não se lê no seletor

A classificação `root` vs `propagated` usava prefixo de seletor. Como os seletores são truncados em
6 níveis, o de um elemento profundo é *sufixo* do ancestral — prefixo nunca casava e toda cadeia
aninhada virava causa raiz. Numa página: 75 roots onde havia 27. Corrigido com caminho de índices a
partir do `<body>`.

### Performance era o outro bloqueio

Uma story levava 63s porque a página era recarregada a cada viewport e o `networkidle` estourava
8s por causa de analytics que nunca ficam ociosos. Uma navegação por passe + teto de 3s: 8.3s, com
**zero findings adicionados ou perdidos** em relação à medição antiga.

## Como reproduzir as classes de bug

As fixtures em `fixtures/` cobrem cada regra. Para comportamento de engine, `fixtures/cross-engine.html`
controla nativas e `font-family: system-ui`; para o bug de `-webkit-fill-available`,
`fixtures/fill-available.html` tem os casos que reproduzem e os dois que não podem ser sinalizados.

## O que ainda não foi resolvido

- `visual_inspect` não encontra `arquivo:linha` para CSS injetado como `<style>` por bundlers
  (Vite), mesmo no Chromium. Os nomes de token no computed style frequentemente bastam.
- O budget padrão do crawl (15 por rota) subestima `cluster.instances` em páginas com muitos
  contrastes.
- Watchdog de freeze/render-storm hoje protege só `runAudit` (canário de rAF + deadline em
  `goto`/stabilize/collect). Falta aplicar o mesmo guarda-chuva em `inspect.ts`, `report.ts` e
  `crawl.ts` (o helper já existe em `src/driver/watchdog.ts`).
- Quando `render-storm` dispara, o signal traz frequência/contagem mas não identifica o componente
  culpado. Follow-up: atravessar o fiber root do React (dev builds) para nomear o componente que
  mais commita.
- O contador de commits React e a medição de saturação rodam no passe de audit; falta cobrir a
  rota `keepOpen`/re-audit incremental (live/HMR), onde um loop pode nascer depois do load inicial.
