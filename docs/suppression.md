# Supressões

Como dizer "este comportamento é intencional" sem que a supressão apodreça e esconda uma regressão
daqui a seis meses — e como garantir que ela nunca chegue em produção.

Três camadas, em ordem de prioridade:

1. **`data-visual-ok` no DOM** — ignora o finding. Fonte da verdade.
2. **`data-visual-expect` no DOM** — não ignora: rebaixa para `info`. O ponto continua no radar.
3. **`.visual-audit/suppressions.json`** (commitado) — só para markup que você não controla.

```html
<div data-visual-ok="overlap-static-siblings; why=empilhamento por design; until=2027-01-01">
```

O scanner sobe até 8 ancestrais, então colocar no wrapper do componente cobre todas as instâncias.

### Nada disso pode chegar em produção

Duas barreiras independentes, porque "lembrar de remover" não é mecanismo:

**1. O plugin Babel remove.**

```js
// vite.config.js
import react from "@vitejs/plugin-react";
import { visualAuditGuard } from "visual-audit-mcp/plugins/vite";

export default defineConfig({
  plugins: [
    react({
      babel: {
        plugins: [
          ["visual-audit-mcp/plugins/babel", { production: process.env.NODE_ENV === "production" }],
        ],
      },
    }),
    visualAuditGuard(), // falha o build se algum atributo sobreviver
  ],
});
```

- Em desenvolvimento, `visualOk="..."` vira `data-visual-ok="..."` (JSX fica legível).
- Em produção, o prop e qualquer `data-visual-*` digitado à mão são **removidos da AST**.

**2. O guard falha o build.**

`visualAuditGuard()` roda em `generateBundle` e dá `this.error()` se qualquer chunk contiver os
atributos. Cobre build mal configurado, HTML copiado, snippet de terceiros.

Verificação manual antes de subir:

```
visual_doctor({ artifactsDir: "dist" })
```

`npm run test:strip` prova as duas barreiras mecanicamente.
