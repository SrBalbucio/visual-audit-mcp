# Instalação e configuração

Tudo que é preciso para sair do zero e rodar a primeira auditoria.

## Instalação

```bash
npm i -g visual-audit-mcp
npx visual-audit-mcp --doctor
```

Ou sem instalar: `npx visual-audit-mcp ...`.

Requer um Chromium local (detectado automaticamente) ou:

```bash
npx playwright-core install chromium
npx playwright-core install webkit    # ~62MB, necessário para o compare
npx playwright-core install firefox   # opcional
```

O WebKit do Playwright roda nativamente em Windows, macOS e Linux.

### Do código-fonte

```bash
npm install
npm run build
npm test
```

## Registrar no harness

Cada cliente guarda MCP num arquivo e num formato diferentes, e errar falha em silêncio: o servidor
simplesmente não aparece. Um comando resolve:

```bash
npx visual-audit-mcp --init                       # mostra os 5 blocos, sem escrever nada
npx visual-audit-mcp --init --harness=claude,opencode
npx visual-audit-mcp --init --write               # grava configs seguros + instala a skill
npx visual-audit-mcp --init --global              # escopo global (skill + config onde houver)
npx visual-audit-mcp --init --write --no-skill    # só a config
```

Cobre **OpenCode**, **Claude Code**, **Cursor**, **Codex** e **VS Code/Copilot**, editando o arquivo
nativo de cada um. Sem subprocesso: onde o formato não é inequívoco, ele imprime o comando em vez de
adivinhar.

| Harness | Arquivo | Forma | `--write` |
|---|---|---|---|
| OpenCode | `opencode.json` | `mcp.servers.visual-audit` com `command: [..]` | sim, se for JSON estrito |
| Claude Code | `.mcp.json` (projeto) | `mcpServers.visual-audit` | sim; o global `~/.claude.json` continua impresso |
| Cursor | `.cursor/mcp.json` | `mcpServers.visual-audit` | sim |
| Codex | `~/.codex/config.toml` | `[mcp_servers.visual-audit]` no fim | sim, append-only |
| VS Code | `.vscode/mcp.json` | `servers.visual-audit` + `"type": "stdio"` | sim |

Regras que o `--write` mantém:

- sempre deixa um `.bak` quando o arquivo já existia;
- **recusa** JSON que não seja estrito (comentário ou vírgula sobrando significa edição manual —
  colar é mais seguro);
- recusa substituir um nó intermediário que não seja objeto;
- detecta o servidor já registrado e não duplica;
- em OpenCode, se existir `opencode.jsonc`, **não** cria um `opencode.json` ao lado: imprime o
  `opencode mcp add`.

`--harness=claude,opencode` limita **config e skill** aos harnesses listados; sem ele, os cinco são
considerados. O escopo de projeto usa o diretório atual (`cwd`), não a raiz do git — rode da raiz do
projeto. Codex não tem escopo de projeto: a config dele é sempre `~/.codex/config.toml`. No VS Code,
a config MCP é sempre do workspace (`.vscode/mcp.json`); `--global` só muda o root da skill.

### Skill do agente

O `--init --write` também copia `skills/visual-audit/` para os roots dos harnesses selecionados
(`.opencode/skills`, `.claude/skills`, `.cursor/skills`, `.agents/skills`, `.github/skills`; no
escopo global, os equivalentes em `$HOME`). Use `--no-skill` para instalar só a config.

A cópia guarda um manifesto `.visual-audit-install.json` com a versão e o hash do conteúdo. Com ele:

- uma cópia intocada é atualizada quando a versão muda;
- uma cópia **editada por você** é pulada, com aviso — `--force` sobrescreve e deixa `<skill>.bak`;
- um diretório que não foi instalado pelo visual-audit nunca é sobrescrito sem `--force`.

### Invocado via `npx`/`pnpx`

Nesse modo o executável roda de um cache temporário. Em vez de gravar esse caminho (que some quando o
cache é limpo), o `--write` registra `npx -y visual-audit-mcp@<versão>`. Instalação global ou local
continua usando o `node <caminho>` explícito. Como o comando fica pinado na versão, uma atualização do
pacote não altera sozinha uma entrada já registrada: remova/edite a entrada ou use o CLI do harness
para apontar para a versão nova.

## Linha de comando

Útil para testar antes de plugar no agente, ou em CI:

```bash
npx visual-audit-mcp --init                        # instalação para cada harness (imprime)
npx visual-audit-mcp --init --write                # grava configs seguros + instala a skill
npx visual-audit-mcp --init --write --force        # sobrescreve skill editada (com .bak)
npx visual-audit-mcp --doctor                      # browser, config, URL, supressões, artefatos
npx visual-audit-mcp --audit  <url> [--deep] [--engine=webkit]
npx visual-audit-mcp --crawl  <url> [--dry-run] [--max-routes=15] [--concurrency=3]
npx visual-audit-mcp --crawl  <url> --routes-file=routes.json
npx visual-audit-mcp --compare <url> [--against=webkit]
npx visual-audit-mcp --version
```

`--doctor --artifacts=dist` é a checagem antes de subir: falha se atributo de auditoria sobrou no build.

## Para agentes

`skills/visual-audit/SKILL.md` é o guia que o agente carrega: a invariante, o loop
(audit → describe → inspect → apply → recheck), o custo de cada tool, como triar em
real/intencional/ruído, e os anti-padrões.

```bash
npx visual-audit-mcp --init --write                  # instala skill + config para os harnesses detectados
```

Ou copie manualmente `skills/visual-audit/` para o root do seu harness (`.claude/skills/`,
`.agents/skills/`, `.opencode/skills/`). O `--write` é preferível: ele mantém um manifesto e só
atualiza cópias que não foram editadas.

O servidor MCP é registrado separadamente (stdio). O SKILL.md não substitui a config.
