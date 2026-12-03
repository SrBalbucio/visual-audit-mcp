# Publicação

O pacote sai nos dois registries a partir de uma tag: quem está dentro usa o interno, quem é de fora
usa o npm público.

Sai nos dois registries a partir de uma tag — quem está dentro usa o interno, quem é de fora usa o
npm público:

```bash
npm version patch          # ou minor/major: atualiza package.json + cria a tag
git push --follow-tags     # dispara .github/workflows/publish.yml
```

O workflow, em `v*`:

1. exige que a tag case com o `package.json` **e** que ela aponte para o topo do `main`
   (impede publicar histórico por acidente);
2. roda a suíte completa (Chromium + WebKit) antes de qualquer publish;
3. publica em `registry.npmjs.org` e em `npm.dev.hyperpowered.net`, **pulando** o registry onde
   aquela versão já existe — então reexecutar é seguro;
4. pula o registry cujo token não estiver configurado, para fork e PR não falharem.

### Autenticação do npmjs

O npmjs exige 2FA para publicar, então existem dois modos:

**Trusted Publishing (preferido, e o único sem token).** Nas configurações do pacote no npmjs →
*Trusted Publishing* → GitHub Actions:

| Campo | Valor |
|---|---|
| Organization or user | `SrBalbucio` |
| Repository | `visual-audit-mcp` |
| Workflow filename | `publish.yml` |
| Environment | (vazio) |

O workflow já pede `id-token: write` e roda em Node 24 (npm ≥ 11.5). Sem `NPM_TOKEN`, ele publica
via OIDC.

**Token granular (necessário no primeiro publish).** Trusted Publishing só pode ser configurado
para um pacote que já existe, então o bootstrap precisa de um token: *Access Tokens → Generate New
Token → Granular*, com **read/write em todos os pacotes**, **Bypass 2FA marcado** e expiração curta.
Depois de ativar o Trusted Publishing, apague o secret e o npm passa a usar OIDC.

| Secret | Para quê |
|---|---|
| `NPM_TOKEN` | só até o Trusted Publishing estar ativo |
| `HYPER_NPM_TOKEN` | token do registry interno (sempre necessário) |

Ensaio sem publicar: **Actions → publish → Run workflow** com `dry_run` marcado. Roda tudo até o
último passo de teste e para antes do publish.

### Diagnóstico: `ENEEDAUTH` no CI

O npm **engole** o motivo real. A troca de token falha em silêncio (`log.verbose`, depois
`return undefined`) e o publish só falha no fim, com um `ENEEDAUTH` genérico.

O erro do registry engana:

```
404 {"message":"OIDC token exchange error - package not found"}
```

**"package not found" não significa que o pacote não existe.** Significa que nenhum trusted
publisher casou com a identidade apresentada. O pacote pode estar publicado e público.

Confira, nesta ordem:

| Campo | Valor esperado |
|---|---|
| repository | `owner/repo`, com as maiúsculas exatas |
| workflow filename | só o nome, com `.yml` — não o caminho |
| environment | **vazio**, a menos que o job declare `environment:` |
| allowed actions | precisa incluir `npm publish`; desde set/2026 o padrão é só `stage publish` |

`npm trust list <pacote>` mostra o que está registrado de fato (pede OTP). Configuração de
trusted publisher **não pode ser editada**: apague e recrie.

O workflow imprime as claims do token antes de publicar:

```
repository:            SrBalbucio/visual-audit-mcp
workflow_ref:          SrBalbucio/visual-audit-mcp/.github/workflows/publish.yml@refs/heads/main
environment:           None
```

Compare com o formulário campo a campo. Se o `environment` aqui é `None` e você preencheu
algum nome lá, é essa a diferença.

Alternativa ao formulário: `npm trust github <pacote> --file publish.yml --repo owner/repo`.

### O pacote não aparece imediatamente

Depois de um publish bem-sucedido, o npmjs pode responder:

```
npm notice Your package is being processed and may take a few minutes to become available.
```

É a verificação do registry, não uma falha. Durante essa janela:

- `https://registry.npmjs.org/<pacote>/<versão>` costuma responder antes;
- o packument e as `dist-tags` (logo, `npm i <pacote>@latest`) atrasam mais.

Confira a versão pelo endpoint específico antes de concluir que o publish falhou. Já aconteceu
de parecer que o release não saiu quando ele só estava em processamento.
