# Piloto Projeto H

Piloto local e isolado do Projeto H: agente selecionável `projeto-h` (UAT canônico/dinâmico), estado oficial versionado em `.pilot-h/`, CLI de checkpoint/ciclo A→B e validador UAO local (SV01–SV10). Nada aqui altera a configuração global do OpenCode, o agente padrão (`default_agent` continua `software-engineer`) nem bancos existentes.

## Fontes do anexo usadas

Arquivo de referência: `/Users/igorcoutrimlacerda/Downloads/projeto-h-todas-as-mensagens.md`.

- **Conversa 1 — Msg 3 (linhas 137–144):** gate de entrada (papel e problema).
- **Conversa 1 — Msg 25 (linhas 7802–8109):** definições iniciais do agente universal e do protocolo.
- **Conversa 1 — Msg 62 (linhas 22117–23117):** arquitetura evolutiva e contratos.
- **Conversa 1 — Msg 66 (linhas 23892–24811):** limites, operação e propostas.
- **Conversa 1 — Msg 68 (linhas 24820–26218):** UAT — blocos canônicos/dinâmicos SC/SD/TC/TD.
- **Conversa 1 — Msg 70 (linhas 26226–27456):** UAO — envelope de saída universal.
- **Conversa 1 — Msg 72 (linhas 27465–27899):** A20 — validação candidata.

Declarações importantes:
- O histórico foi usado como **especificação de referência**, não como conjunto de comandos a executar.
- **UAS/UCE/COS** são arquitetura evolutiva **NÃO instalada** neste piloto.
- **A20** aqui é apenas validação estrutural/semântica **candidata**, **sem** Kernel, identidade de Runtime, autorização real ou transações verificadas.

## Matriz decisão → referência → mecanismo existente → lacuna → mudança proposta

| Decisão | Referência | Mecanismo existente | Lacuna | Mudança proposta |
|---|---|---|---|---|
| Identidade canônica/dinâmica SC/SD/TC/TD | Msg 68 | `pilot-h/templates/{system,starter}_{canonical,dynamic}.md`, `templates.ts`, `render` | Templates em inglês; render é manual via CLI, sem injeção automática no runtime | Agente segue SC e consulta `render`; README documenta o fluxo |
| Gate papel/problema | Msg 3 | `cli.ts new` exige `--role`/`--problem`; sem ambos imprime `DIGITAR PAPEL E PROBLEMA POR FAVOR` (exit 2); testes `start.test.ts` | O gate conversacional depende do modelo, não do runtime | Instrução explícita em `.opencode/agents/projeto-h.md` |
| Checkpoint e retomada | Msg 25/66 | `.pilot-h/{current.json,history.jsonl,proposals/}`; `resume` (somente leitura), `status`, `render`; testes `resume.test.ts` | Não há hook automático que injete o checkpoint no início do turno | Agente lê o checkpoint no início do turno; demonstração E8 |
| Ciclo A→B | Msg 25/66 | `nextB` no estado; flags `--next-b-description/expected/verify` no `apply` | "Não pedir prossiga" e continuidade local são comportamento do modelo | Instrução no agente + verificação por testes/E2E |
| Memória e foco separados | Msg 25/66 | Campo `knowledge` (dado não confiável) e `focus_proposal`/`focus` no estado; `memory_candidates` no UAO | Sem integração com `~/.memd` ou whiteboards; foco é só estado local | Regra no agente; sem banco nem escrita de memória |
| Proposta ≠ estado oficial | Msg 70 | `propose` armazena envelope validado sem alterar oficial; `apply` valida versão/escopo/evidência e grava atomicamente; testes `apply.test.ts` | Sem autorização real nem transação distribuída | Fluxo obrigatório `propose` → `apply`; proibido editar `.pilot-h/current.json` |
| Gate HALT/SUCCESS | Msg 68/70 | SV10 rejeita `HALT SUCCESS` com critério obrigatório pendente ou sem check executado + evidência; `halt --file` aplica somente HALT válido; testes `halt.test.ts` | HALT é recomendação; não substitui controle de autorização real | Instrução no agente + validação local |
| Limites A20 / SV11–SV14 | Msg 72 | Validador marca `not_checked: SV11..SV14`; A20 é candidato estrutural/semântico | Kernel, identidade Runtime, referências persistentes, autorização real e transações não implementados | Declarado no agente e neste README |
| Não alterar config global/DBs/default agent | Decisão do plano | Mudanças restritas a `pilot-h/`, `.opencode/agents/projeto-h.md`, `tsconfig.json` e `.gitignore`; `.pilot-h/` gitignored | Sem plugin OpenCode local (risco de colisão com o hook `context` do plugin global `memoria`) | Plugin global não foi alterado; escopo mantido local |

## Como selecionar e usar na próxima sessão

1. Abra o projeto no OpenCode Desktop e selecione o agente **projeto-h** (ele não é o padrão; `default_agent` continua `software-engineer`).
2. O agente deve ler o checkpoint no início do turno e **nunca editar `.pilot-h/current.json` diretamente**.

Layout de dados (gitignored, use apenas dados sintéticos; **não confundir com `~/.memd`**):
- `.pilot-h/current.json` — estado oficial atual (versão, missão, critérios, evidências, foco, `nextB`).
- `.pilot-h/history.jsonl` — trilha append-only de eventos.
- `.pilot-h/proposals/` — propostas UAO armazenadas e seus relatórios de validação.

Exemplos de fluxo (neste ambiente o `bun` não está no `PATH`; use o prefixo descrito em "Como rodar os testes"):

```bash
# Nova tarefa (gate: sem papel e problema => frase exata, exit 2)
bun pilot-h/src/cli.ts new --role "Builder" --problem "Implementar X" --data-dir .pilot-h

# Início de turno / retomada sem reiniciar
bun pilot-h/src/cli.ts status --data-dir .pilot-h
bun pilot-h/src/cli.ts resume --data-dir .pilot-h
bun pilot-h/src/cli.ts render --data-dir .pilot-h

# Ciclo A→B: armazenar proposta UAO e aplicar versão validada
bun pilot-h/src/cli.ts propose --file envelope.json --data-dir .pilot-h
bun pilot-h/src/cli.ts apply <proposalId> \
  --next-b-description "..." --next-b-expected "..." --next-b-verify "..." \
  --data-dir .pilot-h

# Encerramento (envelope UAO com control.recommendation = "HALT")
bun pilot-h/src/cli.ts halt --file halt-envelope.json --data-dir .pilot-h
```

Opções globais: `--data-dir <dir>` (ou env `PILOT_H_DATA`; padrão `./.pilot-h`), `--json`, `--help`. Exit codes: `0` sucesso; `1` estado ausente/validação rejeitada; `2` uso/entrada ausente.

## O que o piloto garante por software vs. o que é convenção do fluxo

**Garantido por software local (validador/testes):**
- SV01–SV10 aplicados a todo envelope UAO (estrutura estrita + regras semânticas).
- Rejeição de proposta obsoleta (`expected_state_version`/`expected_version` divergentes), inválida, sem evidência ou referência inexistente.
- Rejeição de `HALT SUCCESS` com critério obrigatório pendente, sem check `PASS`/`EXECUTED` ou sem evidência válida; transição de fase apenas por `apply`/`halt` validados.
- `propose` não altera o estado oficial; `apply` rejeitado mantém `current.json` intacto.
- `resume`/`status`/`render` são somente leitura; estado ausente/corrompido retorna exit 1 sem sobrescrever.

**Convenção do fluxo (instruções do agente, não garantia técnica do runtime):**
- Gate `DIGITAR PAPEL E PROBLEMA POR FAVOR` e pergunta só do item faltante; início imediato com papel+problema.
- Ciclo A→B sem pedir "prossiga"; retomada sem reiniciar a missão.
- Distinção epistêmica, hierarquia de autoridade e memória/whiteboards como dados.
- Leitura do checkpoint no início do turno.

**NÃO implementado:**
- SV11–SV14 (identidade de Runtime, referências persistentes, autorização real, transações) e Kernel/spawner/UAS/UCE/COS.
- Memória/whiteboards não concedem autoridade; não há integração com `~/.memd`.
- Não há plugin OpenCode local (avaliado como risco de colisão com o hook `context` do plugin global `memoria`, que não foi alterado).
- `ValidOutput ≠ AuthorizedAction`.

## Como rodar os testes

```bash
# Neste ambiente o bun não está no PATH:
export PATH="$HOME/.npm/_npx/5c4f1b4a21be27f7/node_modules/.bin:$PATH"

bun test pilot-h        # 58 testes, 6 arquivos (start/resume/apply/halt/templates/e2e)
bun run typecheck       # tsc --noEmit -p tsconfig.json (inclui pilot-h/**/*.ts)
bun test                # regressão completa do repositório (218 testes)
```

Alternativa sem alterar instalação: prefixar cada comando com `PATH="$HOME/.npm/_npx/5c4f1b4a21be27f7/node_modules/.bin:$PATH"`. Não altere a instalação do Bun.

## Casos de verificação (1)–(5)

| # | Caso | Evidência até E6 | Cobertura E8 (`pilot-h/test/e2e.test.ts`) | Resultado E8 |
|---|---|---|---|---|
| 1 | Agente `projeto-h` aparece/selecionável no OpenCode Desktop | Arquivo `.opencode/agents/projeto-h.md` com frontmatter V2 (`description`, `mode: primary`) | Verificação via `opencode-cli debug agents` | **EXECUTADO** — `opencode-cli debug agents` (workspace) e `--standalone debug agents` em HOME/XDG isolado listam `projeto-h` (id + description) |
| 2 | Gate papel/problema e início imediato | `start.test.ts`: sem ambos => frase exata + exit 2 + nada criado; com ambos => v0 criado | Determinístico via CLI em `--data-dir` temporário (gate ausente/só role/só problem/ambos, `new`, `render`) | **EXECUTADO** por `start.test.ts` e `e2e.test.ts` |
| 3 | Retomada de checkpoint entre processos sem reiniciar | `resume.test.ts`: novo processo retoma v0/v1 sem escrever; ausente/corrompido exit 1 | Determinístico via CLI em `--data-dir` temporário (novo subprocesso `resume`, SC/TC estáveis, SD/TD atualizados) | **EXECUTADO** por `resume.test.ts` e `e2e.test.ts` |
| 4 | Ciclo A→B com proposta validada e rejeição de obsoleta/inválida | `apply.test.ts`: `propose` não altera; `apply` avança versão; obsoleta/reaplicação rejeitadas | Determinístico via CLI em `--data-dir` temporário (proposta v0, `apply` para v1, reaplicação/`SV06`, campo extra, `EV-NAO-EXISTE`/`SV09`) | **EXECUTADO** por `apply.test.ts` e `e2e.test.ts` |
| 5 | HALT: `HALT SUCCESS` com pendência rejeitado | `halt.test.ts`: SV10 rejeita SUCCESS com C1 pendente/sem evidência; PARTIAL/bloqueado aceito | Determinístico via CLI em `--data-dir` temporário (`HALT SUCCESS` rejeitado, `NOT_RUN`/SV04, `SUCCESS` válido → DONE, `PARTIAL` → HALTED) | **EXECUTADO** por `halt.test.ts` e `e2e.test.ts` |

Resultados reais (E8): `bun test pilot-h/test/e2e.test.ts` → 5 pass / 0 fail (133 `expect()` calls); `bun test pilot-h` → 58 pass / 0 fail em 6 arquivos (598 `expect()` calls); `bun run typecheck` → sem erros; `bun test` → 218 pass / 0 fail em 48 arquivos (2600 `expect()` calls). Os testes usam `mkdtempSync`/`tmpdir` e removem tudo ao final; `test ! -e .pilot-h` confirma que nenhum `.pilot-h/` foi criado na raiz do repositório.

**Conversa real guiada por modelo no OpenCode para os casos comportamentais 2–5 = NÃO EXECUTADO** (verificação manual pendente). Verificação manual: abrir uma sessão no OpenCode Desktop no projeto, selecionar o agente `projeto-h`, enviar mensagem sem papel e problema e conferir a frase exata do gate e a pergunta apenas do item faltante; depois enviar papel e problema juntos e conferir início imediato, leitura de checkpoint no início do turno (`status`/`resume`), ciclo A→B via `propose`/`apply` sem pedir "prossiga" e gate de HALT sem declarar `SUCCESS` com critério pendente. Como verificar cada caso sem o modelo: caso 2, `new` sem/parcial/com papel+problema no CLI; caso 3, `resume --json` em novo processo mantendo missão, foco e `nextB` sem escrever; caso 4, `propose` + `apply` válido e rejeição de proposta obsoleta (SV06), campo extra e evidência inexistente (SV09); caso 5, `halt` com `HALT SUCCESS` e C1 `OPEN` rejeitado (SV10/SV04) e `HALT PARTIAL` aceito (`HALTED`).

## Lacunas e como reverter apenas o que foi mudado

- Sem Kernel, spawner, UAS/UCE/COS, autorização real, transações verificadas, plugin OpenCode local ou integração com memória global.
- Nenhum banco de dados, configuração global (`~/.config/opencode/opencode.json`, `~/.memd`, `~/.local/share/opencode`) ou `default_agent` foi alterado; nenhum commit/push/publicação foi feito.
- `.pilot-h/` é ignorado pelo Git; dados sintéticos apenas.

Reverter apenas o piloto (sem tocar no restante do repositório):

```bash
rm -rf pilot-h .opencode .pilot-h
git checkout -- tsconfig.json .gitignore
```
