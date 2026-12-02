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
npx visual-audit-mcp --init --write               # grava só onde é seguro
npx visual-audit-mcp --init --global              # escopo global
```

Cobre **OpenCode**, **Claude Code**, **Cursor**, **Codex** e **VS Code/Copilot**, com a forma que cada
um recomenda:

| Harness | Como | Escrita |
|---|---|---|
| OpenCode | `opencode mcp add visual-audit -- node ...` (V2 usa `mcp.servers`) | não — o CLI preserva o resto |
| Claude Code | `claude mcp add ... --scope user` | sim, em `.mcp.json` de projeto |
| Cursor | `.cursor/mcp.json` → `mcpServers` | sim |
| Codex | `~/.codex/config.toml` → `[mcp_servers.visual-audit]` | não (é TOML) |
| VS Code | `.vscode/mcp.json` → `servers` + `"type": "stdio"` | sim |

`--write` só toca JSON de projeto, sempre com `.bak`, e **recusa** arquivo que não seja JSON estrito
(se tem comentário, alguém editou à mão — colar é mais seguro). Também detecta se o servidor já está
registrado e não duplica.

Ao final ele imprime o comando para copiar o `SKILL.md`, que é o que ensina o agente a usar as tools.

## Linha de comando

Útil para testar antes de plugar no agente, ou em CI:

```bash
npx visual-audit-mcp --init                        # instalação para cada harness (imprime)
npx visual-audit-mcp --init --write                # grava nos JSONs seguros, com backup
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
cp -r skills/visual-audit ~/.claude/skills/          # ou .agents/skills/, .claude/skills/ do projeto
```

O servidor MCP é registrado separadamente (stdio). O SKILL.md não substitui a config.
