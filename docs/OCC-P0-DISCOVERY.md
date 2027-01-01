# OCC — P0: Descoberta e baseline (K01)

Data: 2026-12-24
Escopo: etapa P0 — Descoberta e baseline (K01) do plano `plan_87fa8c3740f34928ba23`.
Natureza: inventário do checkout (descoberta estática), das capabilities de `@opencode/plugin` 2.5.1,
das rotas/captura/privacidade do memd e do vínculo E-SPAWN, seguido do baseline executável no worktree
`/Users/igorcoutrimlacerda/Documents/occ-uspt-worktree` (branch `feat/occ-uspt-integrity`, criada de
`e328e89`). O baseline rodou após autorização do usuário para instalar o Bun 1.5.0; nenhuma chamada a
modelo/rede de provedor foi feita, nenhum commit/push foi feito e nenhum arquivo existente do checkout
principal foi alterado. Único arquivo criado: este documento (agora no worktree).

Status global do P0: **descoberta estática concluída e baseline executável verde** (typecheck e testes
PASS no worktree; ver §2). Permanecem bloqueios de semântica UNKNOWN de hooks do host (§3.3/§7) e do
harness RC1/PyYAML (§7). ENFORCE permanece OFF; nada aqui autoriza migrar para ENFORCE sem os spikes
listados em §3.3.

---

## 1. Inventário do checkout

### 1.1 Repositório e estado do Git

| Item | Valor observado | Comando/evidência |
|---|---|---|
| Diretório | `/Users/igorcoutrimlacerda/Documents/Projeto Padrão` | cwd |
| Branch | `main` | `git rev-parse --abbrev-ref HEAD` |
| HEAD | `e328e89a5c37f2a8be78ec1a3cceeb04a2b8f2be` (`v0.8 E10: gate de CI, benchmarks determinísticos e evidência versionada — checkpoint final v0.8`) | `git rev-parse HEAD`; `git log --oneline -5` |
| Working tree | **85 entradas**: 37 arquivos rastreados modificados (` M`), 48 não rastreados (`??`); nenhum staged, rename ou delete | `git status --porcelain` |
| `bun.lock` | presente (~54 KB, 2026-12-13 22:33), não modificado | `ls -la bun.lock*`; ausente de `git status` |
| `package-lock.json` | ausente | `ls` |

Classificação das 85 entradas (todas pré-existentes do usuário; **não tocar**):

- **Modificados rastreados (37)**: docs (`CHANGELOG.md`, `docs/*.md`, `docs/en/*.md`, `docs/prompts/UPS-COMPOSITION.md`), `agents/software-engineer.md`, `memd/src/*` (auth, cognition/ups, config, core/*, db, guide, http, main), `memd/test/*` (agent-starter-pattern, cognition-ups, security), `package.json`, `plugin/index.ts`, `plugin/src/*` (client, commands, config, daemon, deps, tools), `scripts/install.sh`.
- **Não rastreados (48)**: `AGENTS.md`, `agents/nico.md*`, `agents/software-engineer-worker.md`, `.nico-backups/`, `bench/baselines/`, `bench/*` (projeto-h-eval, synthetic-*), `docs/*` novos (ESPAWN, PROJETO-H-*, PROTOCOLO-VALIDACAO-v0.9, protocolos, ARTEFATOS-REPRODUZIVEIS etc.), `memd/src/agents-dynamic.ts`, `memd/src/cognition/{projeto-h-eval,projeto-h-observer,spawn,synthetic-strategies-attention}.ts`, `memd/src/core/synthetic-specializations.ts`, `memd/src/intermemoria.ts`, testes `memd/test/v09-*.test.ts`, `memd/test/{agents-dynamic,intermemoria,memory-integral,writer-agents}.test.ts`, `plugin/src/{espawn,nico-runtime}.ts`, `plugin/test/{espawn,nico-runtime,writer-agents}.test.ts`, `scripts/{reproducible-baselines,validate-v09}.ts`, artefatos `.md`/`.png`/`.svg`.

### 1.2 Versões reais do ambiente

| Componente | Versão / estado | Evidência |
|---|---|---|
| node | `v26.15.0` | `node -v` |
| npm | `11.21.3` | `npm -v` |
| python3 | `Python 3.9.6` | `python3 --version` |
| git | `git version 2.54.0 (Apple Git-157)` | `git --version` |
| macOS | `27.2.1` (build `26B131`) | `sw_vers` |
| bun | `1.5.0` em `~/.bun/bin/bun` (instalado após a descoberta inicial, com autorização; incidente original: `command -v bun` → exit 1 / `No such file or directory`) | `~/.bun/bin/bun --version` → `1.5.0` |
| opencode CLI | **não está no PATH** | `command -v opencode` → not found |
| OpenCode.app | `/Applications/OpenCode.app` presente; `CFBundleShortVersionString = 2.5.1`, `CFBundleVersion = 2.5.1` | `defaults read .../Contents/Info.plist` |
| `@opencode/plugin` | `2.5.1` (devDependency pinada em `package.json`) | `node_modules/@opencode/plugin/package.json` (`"version": "2.5.1"`) |
| `@opencode/schema` | `2.5.1` | `node_modules/@opencode/schema/package.json` |
| `@opencode/*` instalados | `ai`, `client`, `plugin`, `protocol`, `schema`, `util` | `ls node_modules/@opencode` |
| TypeScript | `^5.9.3` em devDependencies; binário em `node_modules/typescript/bin/tsc` (`node_modules/.bin/tsc`) | `package.json`; `ls` |
| `@types/bun` | instalado (`node_modules/@types/bun`) | `ls node_modules/@types` |

### 1.3 Estrutura e scripts relevantes

- `package.json` (raiz): scripts `test` = `bun test`; `typecheck` = `tsc --noEmit -p tsconfig.json`; demais scripts são `bun ...`. Sem `workspaces`.
- `tsconfig.json`: `strict`, `noUncheckedIndexedAccess`, `types: ["bun"]`, `noEmit`, inclui `memd/**`, `plugin/**`, `bench/**`, `pilot-h/**`, `shared/**`.
- `plugin/package.json`: `opencode-memoria-estendida` v0.3.0, `main`/`exports` = `./index.ts`.
- Plugin atual: `plugin/index.ts` (691 linhas) + `plugin/src/{client,commands,config,daemon,deps,espawn,identity,messages,nico-runtime,tools}.ts`.
- memd: `memd/src/` (inclui `http.ts` 4559 linhas, `auth.ts` 823, `core/inject.ts` 1432, `core/privacy.ts` 77, `core/notes.ts` 980, `config.ts` 465, `cognition/spawn.ts`).
- Testes: 80 arquivos `*.test.ts` em `memd/test/` + `plugin/test/` (`find ... -name "*.test.ts" | wc -l`).
- **Não existem** (confirmado): `plugin/src/uspt/`, `packages/uspt-runtime/`, `docs/OCC-P0-DISCOVERY.md` (antes deste arquivo).
- Kits extraídos em `/private/var/folders/w7/zrngqqps7pg_v_grm_dg12q40000gn/T/opencode/uspt-kits/{uspt-integrity,uspt-rc1}` (listados; não importados nesta etapa).

### 1.4 Hooks/APIs efetivamente usados pelo plugin atual

| Uso | Evidência |
|---|---|
| `Plugin.define({ id: "memoria-estendida", setup })` | `plugin/index.ts:165-167` |
| `ctx.session.hook("context", ...)` | `plugin/index.ts:284` (corpo 284-436) |
| `ctx.session.hook("compaction", ...)` | `plugin/index.ts:438` (438-449) |
| `ctx.session.hook("experimental.idle", ...)` | `plugin/index.ts:451` (451-517) |
| `ctx.tool.hook("execute.before", ...)` (só `subagent`, E-SPAWN) | `plugin/index.ts:594` (594-611) |
| `ctx.tool.hook("execute.after", ...)` (E-SPAWN + evidência/atenção) | `plugin/index.ts:613` (613-677) |
| `ctx.session.get`, `ctx.session.context` | `plugin/index.ts:204`, `plugin/index.ts:468` |
| `ctx.event.subscribe` (`session.step.ended`) | `plugin/index.ts:522-524` |
| `ctx.command.transform` | `plugin/src/commands.ts:401` |
| `ctx.session.synthetic` | `plugin/src/commands.ts:56` |
| `ctx.tool.transform` | `plugin/src/tools.ts:486` |
| `ctx.session.hook("prompt")`, `permission.hook`, `model.request`, `http.request`, `session.create`, `session.prompt`, `experimental.generate` | **não usados** (grep em `plugin/**/*.ts` sem ocorrências) |

---

## 2. Baseline (typecheck/testes)

Histórico: na primeira passagem da descoberta o bun estava ausente (`zsh:1: command not found: bun`,
exit 127) e o baseline ficou **BLOCKED**. Após autorização explícita do usuário, o Bun 1.5.0 foi
instalado em `~/.bun/bin` e o baseline foi **executado no worktree**
`/Users/igorcoutrimlacerda/Documents/occ-uspt-worktree` (branch `feat/occ-uspt-integrity`, criada a
partir de HEAD `e328e89`, v0.8), **não** sobre as 85 entradas sujas do checkout principal
(`/Users/igorcoutrimlacerda/Documents/Projeto Padrão`), que permaneceram preservadas.

Escopo/ambiente do baseline: `node_modules` instalado no worktree via
`bun install --frozen-lockfile --ignore-scripts` (219 pacotes); execução dos testes com `MEMD_HOME`
isolado em diretório temporário (`/private/var/folders/w7/zrngqqps7pg_v_grm_dg12q40000gn/T/opencode/p0-memd-home`);
sem rede de provedor/modelos.

Resultados observados (2026-12-24):

| Passo | Resultado | Evidência |
|---|---|---|
| Versão do bun | `1.5.0` (em `~/.bun/bin/bun`) | `~/.bun/bin/bun --version` → `1.5.0` |
| Dependências | **ok** — `bun install --frozen-lockfile --ignore-scripts` (219 pacotes) | saída do install, exit 0 |
| Typecheck | **PASS** — `bun run typecheck` (`tsc --noEmit -p tsconfig.json`) | exit 0 (re-verificado nesta edição: `typecheck_exit=0`) |
| Testes | **PASS** — `MEMD_HOME=<temp> bun test` | **622 pass, 0 fail**, 7857 `expect()`, **81 arquivos**, 35.76s |

Observações:
- O worktree tem 81 arquivos `*.test.ts` (`find . -path ./node_modules -prune -o -name "*.test.ts" -print | wc -l` → 81), consistente com os 81 arquivos reportados pelo `bun test`.
- O checkout sujo (85 entradas) do diretório principal não foi usado para o baseline; o resultado reflete o HEAD `e328e89` do worktree. Mudanças posteriores do worktree podem alterar a contagem; registrar novo baseline se o código mudar.
- `bun.lock` presente, `@types/bun` presente; nenhum `bun install` adicional é esperado para P1 enquanto o lockfile não mudar.

Comandos reproduzíveis (em perfil/DB isolados; sem rede/modelos):

```bash
~/.bun/bin/bun --version
cd /Users/igorcoutrimlacerda/Documents/occ-uspt-worktree
bun install --frozen-lockfile --ignore-scripts   # somente com autorização explícita
bun run typecheck                                # exit 0
MEMD_HOME="$(mktemp -d)" bun test                # exit 0; 622 pass / 0 fail
```

---

## 3. Matriz de capabilities de `@opencode/plugin` 2.5.1

Legenda: **SUPPORTED** = tipo presente e (quando indicado) uso real no repo ou semântica
explícita no `.d.ts`; **UNSUPPORTED** = ausente/negado pelo pacote; **UNKNOWN** = tipo presente,
mas semântica de ordem/veto/transporte não é provável por leitura do pacote instalado (o host que
executa os hooks não está neste pacote; `adapter.js` apenas delega ao host). Tipos pertencem a
`node_modules/@opencode/plugin/dist/promise/*.d.ts` (entrada `"."` do `package.json`).

### 3.1 Hooks de sessão e modelo

| Capability | Status | Evidência | Observação |
|---|---|---|---|
| `Plugin.define` / `setup(context)` | SUPPORTED | `promise/plugin.d.ts:66-70`; uso `plugin/index.ts:165-167`; `adapter.js:550` | `setup` retorna `Cleanup` |
| Registro genérico de hooks (callback `Promise<void>\|void`, `providerID` opcional por modelo) | SUPPORTED | `promise/registration.d.ts:4-11`; `adapter.js:514` | callback sem valor de retorno tipado (não há veto por retorno; exceção propaga como efeito falho) |
| `session.hook("prompt")` | SUPPORTED (tipo) | `promise/session.d.ts:14-20,201` | `prompt` é mutável (`DeepMutable`), `sessionID`/`messageID`/`delivery` são readonly. Preservar original antes de reescrita e ordem: **UNKNOWN**; não usado no repo |
| `session.hook("context")` | SUPPORTED | `promise/session.d.ts:27-44,202`; uso `plugin/index.ts:284-436` | evento expõe `system[]`, `messages[]`, `options`, `agent`, `tools`; o plugin muta `system`/`messages` (`applyInjection` `plugin/index.ts:115-163`) e o efeito persiste. Ordem vs. serialização final do provedor: **UNKNOWN** (spec §4.1) |
| `session.hook("compaction")` | SUPPORTED | `promise/session.d.ts:45-55,203`; uso `plugin/index.ts:438-449` | `result` definido "skip the model request" (`session.d.ts:53`) — SUPPORTED por contrato do tipo |
| `session.hook("generate")` | SUPPORTED (tipo) | `promise/session.d.ts:56-57,204` | sem uso no repo; cobertura de chamadas auxiliares: **UNKNOWN** |
| `session.hook("title")` | SUPPORTED (tipo) | `promise/session.d.ts:58-61,205` | `result?: string` "skip the model request" (`session.d.ts:59-60`); sem uso |
| `session.hook("experimental.model.resolve")` | UNKNOWN (semântica/ordem) | `promise/session.d.ts:73-78,206` | doc do tipo diz que roda quando a sessão resolve o modelo e permite trocar para outro modelo do mesmo provider; se é o último resolvedor / se cobre roteadores: **UNKNOWN**; sem uso |
| `session.hook("model.request")` | UNKNOWN (interceptação/veto/ordem) | `promise/session.d.ts:79-86,207` | `baseURL`/`headers` mutáveis; hook retorna `Promise<void>` (`registration.d.ts:8`). Não provado: se lançar exceção aborta antes do envio, se roda após overlays do provider, se cobre retry/streaming, se `providerID` restringe por provider |
| `session.hook("http.request")` | UNKNOWN (barreira final/veto) | `promise/session.d.ts:87-94,208` | `request: Request` mutável, `response?: Response`; retorno `void`. **Não assumir** que é último nem que exceção interrompe envio (spec §4.1). Não usado |
| `session.hook("http.response")` | UNKNOWN | `promise/session.d.ts:95-102,209` | `response: Response`; sem uso |
| `session.hook("experimental.ws.*")` (`handshake`/`send`/`receive`) | UNKNOWN | `promise/session.d.ts:107-137,210-212` | tipos experimentais; WS deve ficar desabilitado em ENFORCE até spike |
| `session.hook("retry")` | UNKNOWN (controle real) | `promise/session.d.ts:138-151,213` | `decision: {retry:false} \| {retry:true, delay}`; se a decisão é respeitada em todo caminho e se nova tentativa é request físico novo: **UNKNOWN**; sem uso |
| `session.hook("experimental.idle")` | SUPPORTED | `promise/session.d.ts:156-196,214`; uso `plugin/index.ts:451-517` | inclui `background` (codemode/shell/subagent/image/video) e disparo de sessão filha |

### 3.2 Permissões, transforms, sessões e ferramentas

| Capability | Status | Evidência | Observação |
|---|---|---|---|
| `permission.hook("evaluate")` | SUPPORTED (tipo) / UNKNOWN (ordem e "só restringir") | `promise/permission.d.ts:7-19`; `adapter.js:393` | `PermissionEvaluation.effect` mutável com `Permission.Effect = "allow"\|"deny"\|"ask"` (`schema/dist/permission.d.ts:288`). Não provado: se múltiplos hooks são compostos do mais restritivo para o menos, se `deny` prevalece, se o hook pode elevar `deny→ask/allow`; spec §4.1 exige "somente conservar/restringir" |
| `permission.assert(...)` | SUPPORTED (tipo) | `promise/permission.d.ts:22-28` | doc: avalia regras, nega/rejeição gera `Tool.Error`; rejeição simples encerra o step |
| `permission.list/get/reply` | SUPPORTED (tipo) | `promise/permission.d.ts:20` | — |
| `session.create` | SUPPORTED (API) | `promise/session.d.ts:216`; `adapter.js:516` | superfície tipada; sem uso no repo. Semântica de projeto/identidade da filha: **UNKNOWN**; spec §4.2 ("criar sessão ≠ executar") e controle de `subagent` |
| `session.prompt` | SUPPORTED (API) | `promise/session.d.ts:216`; `adapter.js:521`; `client/dist/promise/generated/client.d.ts:316` | tipado; sem uso. Se dispara hooks `prompt`/`context` e como classifica auxiliares: **UNKNOWN** |
| `session.generate` / `session.compact` / `session.synthetic` / `session.context` / `session.get` | SUPPORTED | `promise/session.d.ts:216`; `adapter.js:517,522-530`; usos `plugin/index.ts:204,468`, `commands.ts:56` | — |
| `agent.transform` | SUPPORTED (tipo) | `promise/agent.d.ts:5-15` | `list/get/default/update/remove`; sem uso no repo |
| `command.transform` | SUPPORTED | `promise/command.d.ts:16-22`; `adapter.js:252`; uso `plugin/src/commands.ts:401` | `editor.add(definition)` |
| `tool.transform` | SUPPORTED | `promise/tool.d.ts:22-34,64`; uso `plugin/src/tools.ts:486` | `list/get/namespace/add/update/remove` |
| `tool.hook("execute.before")` | SUPPORTED (inclui veto da chamada) | `promise/tool.d.ts:35-45`; `adapter.js:189-203` ("Only execute.before may reject a call"); uso `plugin/index.ts:594-611` (throw em `:601,:606`) | `input` mutável; exceção rejeita apenas a chamada. Não cobre transporte de modelo |
| `tool.hook("execute.after")` | SUPPORTED | `promise/tool.d.ts:46-61`; uso `plugin/index.ts:613-677` | `status: completed\|error`, `result`/`error` mutáveis (`adapter.js:204-214`) |
| `experimental.generate` (texto/imagem) | SUPPORTED (tipo) | `promise/plugin.d.ts:36-45` (descrição em `:38`: "no session, history or tools") | `generate` legado deprecated em `:49-50`. Se gera hooks de sessão/auxiliares e como isolar do Judge: **UNKNOWN** |
| `ctx.event.subscribe` | SUPPORTED | uso `plugin/index.ts:522-524` | evento observado: `session.step.ended` |
| `ctx.storage.scan/get/set/remove` | SUPPORTED (tipo) | `promise/storage.d.ts:3-8` | não usado |

### 3.3 O que um spike com fake transport precisa provar (sem executar agora)

Pré-condição: bun disponível — atendida (bun 1.5.0 no worktree, baseline verde em §2). Os spikes
devem rodar sem credenciais/rede reais, com transporte falso que conta chamadas de rede e um plugin
de teste.

1. **`http.request` (S06 / veto antes de envio)**: registrar hook e um provider falso; provar (a)
   o hook recebe o `Request` final após todas as transformações (corpo, URL, headers, tool schemas,
   params); (b) lançar exceção no hook resulta em **0** chamadas ao transporte falso e erro tratado
   pelo host (não enviar e depois falhar); (c) mutar `request` altera o payload efetivamente
   enviado; (d) ordem relativa a `model.request`/`experimental.model.resolve`/`context`/`compaction`/
   `title`/`generate`; (e) cobre `retry` (cada tentativa física chama o hook de novo) e streaming;
   (f) `options.providerID` limita o hook ao provider; (g) caminho idêntico não existe para WS
   (provar que WS bypassa `http.request`, justificando desabilitar WS).
2. **`model.request`**: provar se é chamado antes/depois de `http.request` e de overlays do provider;
   se exceção bloqueia envio; se `headers`/`baseURL` mutados chegam ao transporte; se `providerID`
   filtra.
3. **`experimental.model.resolve`**: provar se é o último resolvedor antes do request, se cobre
   `primary`/`compaction`/`title`/`generate` (via `kind`) e se troca de modelo é selada no registro.
4. **`permission.hook("evaluate")`**: com 2 hooks, provar composição (ordem, se `deny` prevalece, se
   um hook pode transformar `deny→allow`); provar que `assert` consulta o hook e que rejeição vira
   `Tool.Error`/encerra step; provar que ferramentas do Judge (zero tools) não passam por permissões
   de execução.
5. **`session.hook("prompt")`**: provar se o hook vê a mensagem original antes de reescrita,
   se mutar `prompt.text`/`files` altera o que é persistido no histórico, se dispara para
   continuações/retry/mensagens sintéticas (`session.synthetic`) e qual `delivery` é usada.
6. **`Session.create` + `Session.prompt`**: provar criação de sessão real com projeto correto,
   vínculo pai/filho observável em `session.get` (`parentID`/`agent`), se a sessão filha criada via
   API dispara `prompt`/`context`/`tool` hooks (podendo duplicar captura), e como impedir rotas
   alternativas (`subagent`, comandos) de contornar a admissão.
7. **`generate`/`title`/`compaction`**: provar quais hooks rodam para chamadas auxiliares e se
   `kind` (`"primary" | "compaction" | "title" | "generate"`, `session.d.ts:66`) distingue todos,
   permitindo excluir Judge/auxiliares da captura do memd.
8. **`experimental.generate`**: provar se é stateless (sem sessão/hooks) e se pode ser usado para o
   Judge isolado sem acionar `prompt`/`context`/captura.
9. **`retry`**: provar que `decision: {retry:true, delay}` controla a nova tentativa, que
   `{retry:false}` encerra, e que cada tentativa física reexecuta `http.request` (nonce novo).
10. **`context`**: determinar o ponto exato de execução vs. contagem de tokens/serialização do
    provider e se `options`/`tools` mutados são respeitados.

Sem (1)–(3) provados, ENFORCE deve permanecer OFF (gateway de transporte único ou alteração
versionada do host, conforme spec §4.1).

---

## 4. Hashes dos 8 anexos vs. Apêndice A

Comando: `shasum -a 256` em `~/Downloads` (2026-12-24). Todos os 8 batem com
`OCC-OPENCODE-USPT-IMPLEMENTATION-SPEC-PT.md` §Apêndice A.

| Arquivo | SHA-256 (calculado = Apêndice A) | Confere |
|---|---|---|
| `LLM-AS-A-JUDGE-PROMPT-v4.0-EN.md` | `0e3bc7daac47cb2412b04d707c4ec8d89ba670643037c1652ad457774a71c587` | SIM |
| `README-PT.md` | `1abf4e75184ddeb48032a8ae3e70e035b3360849d691123c44eb7859b4b99bd5` | SIM |
| `UNIVERSAL-STARTER-PROMPT-v4.0-EN.md` | `8a8574299c7235bed74af1a20770d7acb1dcc47ca1b94962748997b29fc870a3` | SIM |
| `USPT-CORE-v3.0-EN.md` | `2a19e4fe5c92c9af0ea2159c94c1d8d87ce5b989fca2a562f5876e01639f5c25` | SIM |
| `USPT-FULL-v3.0-EN.md` | `4a01b5801e8b9dcafbf3ebf88d30d654aa57ffb59e0fcb8bcc178def31e0083a` | SIM |
| `USPT-INTEGRITY-v4.0-PROTOTYPE.zip` | `431433e8f17934ac075dc98bcc56da7a8e62041bc59836841daa407882d0661b` | SIM |
| `USPT-v3.0-RC1-KIT.zip` | `a417af1b1171ce802f8543027a1d22c1845d225b415fabe81132d61b30552b04` | SIM |
| `VALIDATION-REPORT-PT.md` | `73d897c486c5e8a8099a407e8821d8af14543bf07e0b8deb7cf8c68acb337688` | SIM |

Observação: os kits extraídos em `uspt-kits/` contêm os mesmos arquivos internos (ex.:
`uspt-rc1/USPT-v3.0/USPT-CORE-v3.0-EN.md`, `uspt-integrity/USPT-INTEGRITY-v4.0/*`); o P1 deve
validar bytes após cópia antes de formar o policy lock (spec §5.1).

---

## 5. memd — rotas, auth/scopes, captura, privacidade e E-SPAWN

### 5.1 Autenticação e matriz de rotas

- **Bearer token global**: toda rota exceto `GET /healthz` exige `Authorization: Bearer <token>`
  (`memd/src/http.ts:271-275` `authOK`; `http.ts:855-858` → 401 `unauthorized`).
- **Policy POST explícita**: `POST_ROUTE_POLICY` em `memd/src/http.ts:570-764`; comentário de
  segurança em `:563-569`. Categorias:
  - `public-auth` (bearer + validação própria): `/v1/capability/issue` `:571`,
    `/v1/capability/admin` `:572`, `/v1/capability/revoke` `:573`,
    `/v1/capability/confirmation/revoke` `:574`.
  - `read` (somente bearer; nunca grava memória/evidência/backup): `/v1/inject` `:577`,
    `/v1/inject/ack` `:578`, `/v1/search` `:579`.
  - `scoped` = bearer + header `x-memd-capability` (lido em `http.ts:1079`, `:1876`, `:3487`),
    capability válida vinculada a projeto/sessão com permissão exigida; escopo declarado
    (`project-session` ou `project`) comparado com a capability (`http.ts:538-545`, `:779+`
    `extractScope`):
    - `memory:write` + `project-session`: `/v1/turn/start` `:597`, `/v1/turn/end` `:598`,
      `/v1/remember` `:599`, `/v1/attention` `:600`, `/v1/telemetry` `:601`, `/v1/compact` `:602`,
      `/v1/cognition/{mission,apply,checkpoint,resume,lease,release,halt,cycle}` `:719-726`,
      `/v1/cognition/coordination*` `:729-739`, `/v1/focus/*` (fallback `:766-773`).
    - `evidence:append` + `project-session` + validação de evidência: `/v1/evidence` `:582`.
    - `memory:write` + `project`: `/v1/rag/*` `:603-605`, `/v1/memory/integral*` `:608-609`,
      `/v1/notes/{restore,archive}` `:612-613`, `/v1/forget` `:614`, `/v1/tasks` `:625`,
      `/v1/episodes/*` `:626-627`, `/v1/checklist/{approve,retire}` `:633,639`,
      `/v1/whiteboard` `:645`, `/v1/sleep/run` `:646`, `/v1/aliases/backfill` `:647`,
      `/v1/guide/refresh` `:648`, `/v1/intermemoria/{promote,sync}` `:650,657`,
      `/v1/revalidate` `:663`, `/v1/graph/rebuild` `:664`, `/v1/embeddings/refresh` `:665`,
      `/v1/map/refresh` `:666`, `/v1/snapshot/refresh` `:667`, `/v1/plans*` `:670-678`,
      `/v1/strategies*` `:681-696`, `/v1/agent/specializations/*` `:696-697`,
      `/v1/agent/synthetic-specializations/*` `:699-714`.
    - Administrativas (capability admin com `purpose`/`operation` exatos): `/v1/notes/purge`
      (`notes:purge` + `ledger:admin`, `requireConfirm`) `:615-623`; `/v1/backup` `:583-589`;
      `/v1/backup/verify` `:590-595`; `/v1/ledger/{commit,pull,restore}` `:742-756`.
  - **Default deny**: rota POST fora da matriz é negada com 403 (`http.ts:563-569`, lógica em
    `:1065+`).
- **GET**: sob bearer (checagem global `:855-858`); exemplos: `/v1/privacy` `:1284`,
  `/v1/status` `:1290`, `/v1/notes` `:1635`, `/v1/slots` `:1658`, `/v1/tasks` `:1995`,
  `/v1/plans` `:2232`, `/v1/graph` `:3051`, `/v1/memory/integral` `:3309`, `/v1/cognition/ups`
  `:3794`. (Não foi feita auditoria exaustiva de checagem de capability adicional em cada GET.)
- **Permissões/capabilities** (`memd/src/auth.ts`): `OPERATIONAL_PERMISSIONS = ["memory:write",
  "evidence:append"]` `:21`; `ADMIN_PERMISSIONS = ["backup:create","ledger:admin","notes:purge"]`
  `:24`; `isWriterAgent` `:176-180` (allow-list, default de escrita); `isAdminAgent` restrito a
  `software-engineer` `:186-188`; tokens são armazenados como SHA-256 (`:148-149`).

### 5.2 Fluxo de captura por agente (plugin → memd)

1. **`context` hook** (`plugin/index.ts:284`): lê sessão via `ctx.session.get` (`plugin/index.ts:204`,
   cache 60s `:200-210`); `isWriterSession(session, config.writerAgents)` (`plugin/index.ts:319`;
   `plugin/src/deps.ts:29-37`: exige **sem `parentID`** e `agent` na allow-list; default
   `["software-engineer"]` em `plugin/src/config.ts:6`, override por `MEMORIA_WRITER_AGENTS`/
   `writerAgents` `config.ts:167-168`).
2. **Não-writer / subagente / sessão desconhecida** → somente leitura: `client.inject(...)` com
   `compact: Boolean(session.parentID)` e nunca grava turno nem emite capability
   (`plugin/index.ts:319-344`). Writer com capability falha cai em fallback read-only
   (`plugin/index.ts:346-370`).
3. **Writer**: `ensureWriterCapability` (`plugin/src/client.ts:191-197`; rejeita `parentID` ou
   agente fora da allow-list local `:197`; chama `POST /v1/capability/issue` `:163`) → `startTurn`
   (`plugin/index.ts:381` → `POST /v1/turn/start`, handler `memd/src/http.ts:1415-1433` →
   `startTurn` em `memd/src/core/turn.ts`) → `inject` (`plugin/index.ts:414` → `POST /v1/inject`,
   handler `http.ts:1505+`, chamada core em `:1555`) → `applyInjection` (`plugin/index.ts:115-163`)
   → `injectAck` (`plugin/index.ts:217-232` → `POST /v1/inject/ack`, handler `http.ts:1464+`).
4. **`experimental.idle`** (`plugin/index.ts:451-517`): ignora se `background.length > 0` (`:453`);
   exige writer + capability (`:456-464`); lê histórico via `ctx.session.context` (`:468`),
   `captureTurn` (`plugin/src/messages.ts`), `startTurn` se não houver slot pendente (`:481-495`),
   `endTurn` (`:499-509` → `POST /v1/turn/end`, handler `http.ts:1435-1462`, `startTurn/endTurn` em
   `memd/src/core/turn.ts`, worker `poke` em `:1457-1458`).
5. **Telemetria** (se `config.telemetry`): assina `session.step.ended` (`plugin/index.ts:519-592`) e
   envia `POST /v1/telemetry` (`client.ts:867-868`) apenas para writer com capability.
6. **`execute.after`**: para writer+capability, registra evidência de ferramentas não-`memory_`
   (`POST /v1/evidence`, `plugin/index.ts:643-659`; handler `http.ts:1379+`; saída marcada
   `trust: "nao_confiavel"` e truncada em 4000 chars `plugin/index.ts:78-94`); em erro, envia
   atenção (`POST /v1/attention`, `plugin/index.ts:664-676`, rate-limit 15s `:665-667`).
7. **Privacidade de injeção**: todo texto de memória/ferramenta é rotulado como não confiável
   (`plugin/index.ts:64,72-75`; `removeMarkedContent`/`applyInjection` `:102-163`).

### 5.3 E-SPAWN (vínculo de sessão)

- Implementação pura (sem I/O) em `memd/src/cognition/spawn.ts`, adaptada em
  `plugin/src/espawn.ts` (runtime em memória `createEspawnRuntime` `espawn.ts:156-158`).
- **`execute.before`** (`plugin/index.ts:594-611`; `applyEspawnBefore` `espawn.ts:298-419`): só
  trata `tool === "subagent"`; valida perfil/alvo (`extractCalledAgent` `espawn.ts:160-167`),
  prompt (`:169-172`, `:324`), normaliza contrato de delegação e marcador
  (`normalizeEspawnPrompt` `:336-340`), registra delegação (`:373-382`), guarda `pendingCalls`
  por `callID` (`:384-394`) e **reescreve apenas `input.prompt`** (`:396`). Em recusa, o plugin
  lança `Error(ESPAWN_REJECT:...)` (`plugin/index.ts:601,606`), o que rejeita apenas a chamada
  (ver `adapter.js:189-203`).
- **`execute.after`** (`plugin/index.ts:613-626`; `applyEspawnAfter` `espawn.ts:425-483`): só vincula
  se a chamada pendente foi aceita e terminou `completed` (`espawn.ts:431-436`); extrai o
  `childSessionID` do resultado (`extractChildSessionID` `espawn.ts:181-219`: campos diretos ou
  regex `ses_[A-Za-z0-9_-]+` em texto/conteúdo) e chama `bindEspawnSession` (`espawn.ts:442-451`).
  **Atenção**: o vínculo depende de parsing do resultado da tool `subagent`, não de
  `session.create`/`parentID` tipado; qualquer mudança de formato do resultado pode romper o vínculo
  (risco a validar em P3/P5).
- **`context`** (`plugin/index.ts:289-302`; `applyEspawnContext` `espawn.ts:489-543`): para sessão
  filha vinculada, reinjeta o bloco dinâmico/marcador da delegação de forma idempotente, sem
  duplicar (`:499-501`), detectando conflito de marcador (`:502-511`); nunca lança nem atua como
  gate de recusa (`espawn.ts:487-488`).
- **`compaction`** (`plugin/index.ts:442-446`; `applyEspawnCompaction` `espawn.ts:545-566`): contabiliza
  compactações de sessões vinculadas.

### 5.4 Privacidade e destinos de dados

- `isExternalProcessingAllowed(config, projectID)`: bloqueia se `privacy.restricted` global ou
  `privacy.restrictedProjects` inclui o projeto (`memd/src/core/privacy.ts:4-10`).
- `describeDataDestinations` (`privacy.ts:13-76`): reporta destinos de extração, aliases e embeddings
  e se estão bloqueados; declara `mainModel.calledByMemd: false` (`:70-74`, controlado pelo OpenCode)
  e `contentLoggedInDiagnostics: false` (`:75`). Exposição: `GET /v1/privacy`
  (`http.ts:1284-1287`, sob bearer).
- Defaults: `privacy.restricted = false`, `privacy.restrictedProjects = []` (`memd/src/config.ts:413-415`).
- Captura é restrita a sessão primária (sem `parentID`) cujo `agent` está na allow-list
  (`plugin/src/deps.ts:29-37`; `plugin/src/config.ts:6`), o que na prática exclui subagentes e
  sessões auxiliares da gravação de turnos; `inject` read-only continua para subagentes
  (`plugin/index.ts:319-344`).
- Spec §9.3: o novo módulo deve adotar a política mais restritiva (memd+host+projeto+tarefa) e
  desativar captura automática de Judge/compaction/sessões auxiliares; ainda não implementado
  (fora do escopo P0).

---

## 6. Decisões de layout e branch (worktree decidido; propostas para P1+)

- **Branch/worktree — DECIDIDO pelo usuário (2026-12-24)**: usar worktree separado
  `/Users/igorcoutrimlacerda/Documents/occ-uspt-worktree`, com a branch `feat/occ-uspt-integrity`
  criada a partir de `e328e89` (v0.8). O `main` e seu working tree sujo (85 entradas do usuário)
  permanecem **preservados e intocados**. `docs/OCC-P0-DISCOVERY.md` agora vive no worktree, e o
  baseline (§2) roda lá. Commits/push seguem sujeitos a autorização explícita; nada foi commitado.
- **Layout proposto** (sem criar agora): runtime puro isolado em `packages/uspt-runtime/` (ou
  `shared/uspt/` se preferir manter o `tsconfig` atual, que já inclui `shared/**`), sem importar
  `plugin/` nem `memd/`; adaptador OpenCode em `plugin/src/uspt/`; estado de controle em migração
  versionada no memd (ou DB próprio em P2); comandos `/occ` registrados via `ctx.command.transform`
  ao lado de `/memoria`; assets pinados + `policy-lock.json` com os hashes do §4; testes em
  `memd/test/` e/ou `packages/uspt-runtime/test/`.
- **Isolamento de captura**: manter o gate `isWriterSession`/`writerAgents` como está e estender por
  finalidade/escopo (ex.: excluir sessões `occ-judge`/auxiliares) — spec §9.3.
- **Transporte/ENFORCE**: enquanto os spikes de §3.3 não provarem `http.request` como barreira final
  com veto antes do envio, o modo deve ser SHADOW/OFF; ENFORCE exige gateway de transporte único ou
  alteração versionada do host (spec §4.1).

---

## 7. Bloqueios

1. **`opencode` CLI não está no PATH**: versão do app inferida de `/Applications/OpenCode.app`
   (`Info.plist` 2.5.1); não foi possível rodar `opencode --version`. Sem impacto no pacote de tipos
   (que é 2.5.1), mas registrar a divergência potencial app vs. CLI.
2. **Semântica dos hooks de transporte/permissão permanece UNKNOWN**: não provável por leitura do
   pacote instalado (`adapter.js` apenas delega ao host). Depende dos spikes com fake transport
   (§3.3). Com bun 1.5.0 disponível e baseline verde (§2), o ambiente executável deixou de ser
   bloqueio; falta executar os spikes.
3. **Host não inspecionado**: o executável do OpenCode.app não foi lido/executado; ordenação de
   hooks, veto antes do envio e garantia de "último ponto antes do envio" permanecem UNKNOWN.
4. **RC1/PyYAML**: o harness offline do kit RC1 (Python) depende de `PyYAML`, que **não está
   instalado** (`python3 -c "import yaml"` → `ModuleNotFoundError: No module named 'yaml'`, exit 1).
   Desbloqueio: instalar PyYAML no Python 3.9.6 do host (requer autorização; não feito) ou portar o
   harness para TS/parsing mínimo em P1.

Resolvidos: **bun ausente** (bun 1.5.0 instalado; baseline verde no worktree, §2) e **baseline sobre
checkout sujo** (executado no worktree a partir de HEAD `e328e89`, sem tocar as 85 entradas do
checkout principal, §2/§6).

---

## 8. Próximo alvo (P1)

Baseline **verde** no worktree (`bun run typecheck` exit 0; `bun test` 622 pass / 0 fail / 81
arquivos / 35.76s com `MEMD_HOME` temporário). P1 pode começar no worktree
`/Users/igorcoutrimlacerda/Documents/occ-uspt-worktree`, branch `feat/occ-uspt-integrity`.

- **P1 — Runtime puro, protocolos e policy registry (K02/K05)**:
  1. Copiar os assets pinados dos kits (`uspt-kits/`) para o layout escolhido e validar SHA-256
     contra os hashes do §4 (e Apêndice A) antes de gerar `policy-lock.json`.
  2. Implementar `canonical.ts`, `manifest.ts`, SHA/HMAC, schemas, validador strict, regras PASS,
     types/budget; portar fixtures 22/32 e golden vectors; testar incompatibilidades (Python apenas
     como harness offline, sujeito ao bloqueio de PyYAML em §7).
  3. Manter PR/diff isolado do perfil real; não tocar agentes/config existentes.
- **Em paralelo (spikes de P3, sem ENFORCE)**: preparar/executar o spike de fake transport descrito
  em §3.3 no worktree (pré-condição de bun atendida) para resolver os UNKNOWN de hooks.
