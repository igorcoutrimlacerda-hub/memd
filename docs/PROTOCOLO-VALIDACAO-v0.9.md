# Protocolo de validação pré-registrado — v0.9 (E16)

> **Natureza:** protocolo pré-registrado, offline e determinístico para a
> validação final integrada da v0.9 (E-SPAWN, Projeto H E11–E12, memórias
> sintéticas E13–E14, baselines E15 e aplicação E16). **Dados sintéticos; sem
> alegação de ganho cognitivo.** A v0.8 encerrada em `e328e89` /
> `v0.8-checkpoint-E10`, o bloco canônico UPS, `detalhado.md`, o neural em
> shadow, o RL desativado e os pesos permanecem intactos.

## 1. Escopo e honestidade temporal

- **Honestidade temporal:** E11–E15 foram desenvolvimento/exploratórios
  executados no worktree v0.9 (sem commit) sobre a base
  `e328e89a5c37f2a8be78ec1a3cceeb04a2b8f2be`. Este protocolo foi congelado
  **antes** da validação final integrada: critérios C1–C5, métricas, gates,
  baselines, comandos e regras de reporte ficam fixos neste documento e em
  `docs/protocols/v09-validation.json`.
- **Execução final confirmatória:** a execução final (etapa "Integração e
  entrega local final" e/ou `validate:v09 --full`) apenas **confirma ou refuta**
  o que está congelado aqui. Resultados observados não reescrevem critérios,
  thresholds, baselines ou conclusões a posteriori; qualquer mudança exige novo
  protocolo/versão e registro do motivo.
- **Escopo do protocolo:** validar localmente E-SPAWN (e E-SPAWN.0), E11, E12,
  E13, E14, E15 e E16; verificar regressões nas suítes `memd/test` e
  `plugin/test`, no gate `bench:ci` (11 benchmarks), no legado E10
  (`scripts/versioned-results.ts --check`, 37 artefatos / 494033 bytes /
  9 datasets) e nos baselines v0.9 (`scripts/reproducible-baselines.ts
  --check` e `--compare`).
- **Fora de escopo:** validação live com LLM/rede, ganho cognitivo real
  (sem alegação de ganho cognitivo), sessões reais de produção, prova de
  execução real (E13 é sintético), qualquer
  rota de spawn alternativa à rota nativa `subagent`, escrita em banco real
  (`~/.memd`), daemon, commit, push, tag, publicação ou upload.

## 2. Critérios de aceite C1–C5

Os critérios da missão são congelados com a evidência e os comandos que os
comprovam. **Invariante** (verificado por teste/gate determinístico) é distinto
de **ganho cognitivo** (não demonstrado e não alegado).

| ID | Critério congelado | Etapas/evidências | Comandos de verificação |
| --- | --- | --- | --- |
| C1 | Demonstrar com host real OpenCode 2.5.1 e provedor local simulado recusa de delegação inválida antes da criação do filho e entrega da delegação válida no primeiro pedido ao modelo (rotas habilitadas e limites explícitos). | Ensaio isolado E-SPAWN.0 T0–T5b/T5a em harness descartável (relatório sanitizado preservado; host/produto não alterado); testes de contrato/normalização E-SPAWN; `docs/ESPAWN.md` §8. Limites congelados: apenas rota nativa `subagent` é controlada; comandos com subagent, Code Mode `agent()`, automações e criação direta por API/outro plugin **não** são controlados; UPS canônico real, Step 0 e orçamentos reais no host = ND. | `bun test memd/test/v09-espawn.test.ts`; `bun test plugin/test/espawn.test.ts`. O harness de host real não é reexecutado em CI/testes (depende de runtime local); sua evidência é o relatório E-SPAWN.0 congelado. |
| C2 | Implementar E-SPAWN com UPS canônico uma única vez, perfil autorizado, bloco dinâmico completo, isolamento, retomada, compactação, preservação de essenciais e cobertura/bloqueio das rotas habilitadas. | `memd/src/cognition/spawn.ts`; `plugin/src/espawn.ts`; hooks `execute.before`/`execute.after`/`context`/`compaction` em `plugin/index.ts`; `memd/src/http.ts` (rota UPS exige papel explícito, sem fallback privilegiado); testes `v09-espawn` e `espawn`; `docs/ESPAWN.md`. | `bun test memd/test/v09-espawn.test.ts plugin/test/espawn.test.ts`; `bun test plugin/test`; `bun run typecheck`. |
| C3 | Projeto H observador consultivo com autoridade do agente principal preservada. | E11: `memd/src/cognition/projeto-h-observer.ts` (`mode=observation`, `authority=none`, `readOnly=true`, `applied=false`, `writeCapable=false`, `canChangeFocus=false`, `canChangePlan=false`), rota GET somente leitura em `memd/src/http.ts`, testes `v09-projeto-h-observer`. E12: avaliação determinística `memd/src/cognition/projeto-h-eval.ts`, CLI `bench/projeto-h-eval.ts --json`, testes `v09-projeto-h-eval`; `docs/PROJETO-H-OBSERVADOR.md`, `docs/PROJETO-H-AVALIACAO.md`. Sem ganho cognitivo alegado. | `bun test memd/test/v09-projeto-h-observer.test.ts memd/test/v09-projeto-h-eval.test.ts`; `bun bench/projeto-h-eval.ts --json`; `bun scripts/reproducible-baselines.ts --compare`. |
| C4 | Memórias sintéticas com origem identificada, contexto pertinente e sem prova de execução real. | E13: `memd/src/core/synthetic-specializations.ts`, tabela aditiva `synthetic_specializations` em `memd/src/db.ts`, injeção em `memd/src/core/inject.ts`, separação em `outcomes.ts`/`evidence.ts`, rotas em `memd/src/http.ts`, cliente em `plugin/src/client.ts`, `bench/synthetic-specializations.ts`, testes `v09-synthetic-specializations`; `docs/ESPECIALIZACAO-SINTETICA.md`. E14: `memd/src/cognition/synthetic-strategies-attention.ts`, `bench/synthetic-strategies-attention.ts --json`, testes `v09-synthetic-strategies-attention`; `docs/ESTRATEGIAS-ATENCAO-SINTETICAS.md`. E15: baselines congelados `bench/baselines/v09/`, `scripts/reproducible-baselines.ts`, testes `v09-reproducible-baselines`; `docs/ARTEFATOS-REPRODUZIVEIS.md`. Dados sintéticos são `isProof=false`/`evidence=false`, não creditam `notes`/`tool_evidence`/`agent_specializations`/`memory_outcomes`, não verificam aceite (`prova_sintetica_nao_aceita`). | `bun test memd/test/v09-synthetic-specializations.test.ts memd/test/v09-synthetic-strategies-attention.test.ts memd/test/v09-reproducible-baselines.test.ts memd/test/v09-validation-protocol.test.ts`; `bun run bench:synthetic-specializations --json`; `bun run bench:synthetic-strategies-attention --json`; `bun run bench:baselines:check`; `bun run bench:baselines:compare`. |
| C5 | Integração verificada com typecheck, testes, regressões, benchmarks, evidências atuais vinculadas à revisão e documentação de uso/limitações/reversão. | Matriz da §3; baseline congelado v0.9 (3 artefatos, 25126 bytes), legado E10 37/494033/9 preservado, `bench:ci` com 11 benchmarks inalterado; documentação de uso/limitações/rollback (§6–§8) e aplicação verificável `scripts/validate-v09.ts` + testes E16. | `bun run typecheck`; `bun test memd/test`; `bun test plugin/test`; `bun run bench:ci`; `bun scripts/versioned-results.ts --check`; `bun scripts/reproducible-baselines.ts --check`; `bun scripts/reproducible-baselines.ts --compare`; `bun scripts/validate-v09.ts --check --json`; `bun scripts/validate-v09.ts --full` (execução final; não roda em teste unitário). |

## 3. Matriz de validação final

Matriz fixa de comandos/etapas (ordem estável; qualquer exit code != 0 é FAIL e
propaga o código real, nunca é mascarado). O runner `validate-v09 --full` executa
esta sequência sem alterar arquivos do repositório.

| # | Etapa/gate | Comando | Critério de PASS |
| --- | --- | --- | --- |
| 1 | Protocolo E16 | `bun scripts/validate-v09.ts --check --json` | `ok=true`, exit 0, saída determinística idêntica em 2 execuções, sem mutação; `--protocol` é alias. |
| 2 | Typecheck | `bun run typecheck` | exit 0, sem erros de tipo. |
| 3 | Testes E16 | `bun test memd/test/v09-validation-protocol.test.ts` | todos os testes passam; tamper/inconsistência gera exit != 0. |
| 4 | Testes E-SPAWN/E11/E12/E13/E14/E15 | `bun test memd/test/v09-espawn.test.ts memd/test/v09-projeto-h-observer.test.ts memd/test/v09-projeto-h-eval.test.ts memd/test/v09-synthetic-specializations.test.ts memd/test/v09-synthetic-strategies-attention.test.ts memd/test/v09-reproducible-baselines.test.ts plugin/test/espawn.test.ts` | 0 falhas; nenhum teste removido/afrouxado. |
| 5 | Suíte memd completa | `bun test memd/test` | 0 falhas; flutuação transitória (ex.: E9.1) deve ser reportada com execução inicial e rerun (ver §5). |
| 6 | Suíte plugin completa | `bun test plugin/test` | 0 falhas. |
| 7 | Benchmarks determinísticos | `bun run bench:ci` | 11 benchmarks (`DEFAULT_BENCHMARKS`, incluindo `alias-recall` na fixture congelada) passam; lista inalterada. |
| 8 | Legado E10 | `bun scripts/versioned-results.ts --check` | `OK: 37 artefatos verificados (494033 bytes), 9 datasets referenciados`; exit 0. |
| 9 | Baselines v0.9 — check | `bun scripts/reproducible-baselines.ts --check` | `OK: 3 baselines v0.9 verificados (25126 bytes), família v0.9-synthetic-deterministic`; exit 0. |
| 10 | Baselines v0.9 — compare | `bun scripts/reproducible-baselines.ts --compare` | `OK: 3 baselines v0.9 comparados`; hashes/métricas/gates idênticos ao congelado; exit 0. |
| 11 | Protocolo E16 (recheck final) | `bun scripts/validate-v09.ts --check` | `ok=true` após todas as etapas; nenhum arquivo rastreado/untracked do protocolo/baseline mudou. |

**Política de bloqueio:** etapa sem ferramenta/ambiente/evidência obrigatória
(por exemplo host real indisponível, check que não executa, arquivo esperado
ausente) é `BLOCKED`, não PASS. Falha de comando é `FAILURE` com comando exato,
exit code e saída sanitizada. A execução final só é declarada bem-sucedida se
todas as etapas da matriz passarem; caso contrário, registrar o resultado real e
não declarar sucesso.

## 4. Métricas e gates pré-registrados

Valores congelados antes da validação final; separam **invariantes
determinísticos** (pass/fail por gate) de **ganho cognitivo** (não alegado).

### E-SPAWN / E-SPAWN.0

- **Contrato:** 15 campos obrigatórios (`delegationId`, `revision`, `attempt`,
  `profile`, `role`, `problem`, `task`, `parentObjective`, `context`, `focus`,
  `nextB`, `criteria`, `limits`, `stop`, `return`), perfis permitidos
  `planner`, `builder`, `projeto-h`, `software-engineer-worker`; papel
  profissional dinâmico não vazio; sem fallback privilegiado.
- **Orçamento:** default `maxDynamicChars=6000`, `maxDynamicTokens=1500`;
  essenciais nunca truncados; excesso essencial → `ESPAWN_REJECT:essential_exceeds_budget`
  (fail-closed, sem compor prompt); opcionais omitidos são reportados.
- **Bloco normalizado:** um único bloco `ESPAWN-DYNAMIC` com
  `ESPAWN_MARKER=<delegationId>:<revision>`, cabeçalho DADO NÃO CONFIÁVEL,
  contrato bruto removido; nunca duplica o bloco canônico UPS.
- **Rotas:** apenas `subagent` nativa interceptada; rotas alternativas não
  controladas (limite explícito). Runtime em memória; sem daemon/migração.
- **Ensaio E-SPAWN.0 congelado:** T0 PASS (6 requests, 2 sessões, marcador 1x,
  probe tool, 0 jobs); T1 PASS (`ESPAWN0_REJECT:missing_field:task`, recusa
  antes do filho, 1 sessão, 0 jobs, 0 requests/tools do filho); T2 PASS
  mecânico (todos os campos no 1º pedido do filho, marcador único, perfil
  preservado, probe tool, UPS canônico real ND, contrato bruto duplicado no
  harness); T3 PASS isolamento (3 sessões, marcadores A/B isolados, 2 probe
  tools, 0 jobs); T4 PASS mecânico (revisão vencida recusada, zero tráfego do
  filho após recusa, Step 0/canônico real ND); **T5a FAIL/PARTIAL** (opcional
  saiu do bloco dinâmico mas contrato bruto permaneceu no prompt; 2 sessões,
  0 jobs) → motivou a normalização/remoção do contrato bruto na implementação;
  T5b PASS (`essentialLen 1352 > 200` recusado antes da criação; 1 sessão,
  0 jobs, 0 requests/tools do filho). Temp limpo; host/produto não alterado.
- **Invariante × ganho:** os gates E-SPAWN verificam contrato/formatação/
  isolamento/limites; não medem nem alegam ganho cognitivo.

### E11 — observador consultivo

- **Invariantes congelados:** `mode="observation"`, `authority="none"`,
  `readOnly=true`, `applied=false`, `writeCapable=false`,
  `canChangeFocus=false`, `canChangePlan=false`; somente SELECTs; rota GET
  somente leitura; snapshot do banco idêntico antes/depois; determinístico
  (mesmo `hash`/`manifestID`); sem LLM/rede; `evidenceRefs` rastreáveis.
- **Não alegado:** utilidade em produção ou ganho cognitivo.

### E12 — avaliação experimental da supervisão

- **Cenários:** 7 pré-registrados (5 positivos, 2 negativos), relógio fixo
  `EVAL_NOW_MS=1797854400000` (`2026-12-21T12:00:00.000Z`), sem PRNG;
  `nowMs`/`seed=null`.
- **Classificação congelada:** baseline sem supervisão `TP=0`, `FP=0`, `FN=7`,
  `TN=2`, precisão `null` (0/0), recall `0`; supervisionado E11 `TP=7`, `FP=0`,
  `FN=0`, `TN=2`, precisão `1`, recall `1`, `FPR=0`, `FNR=0`; deltas
  `tpDelta=+7`, `fnDelta=-7`, `recallDelta=+1`.
- **Custo proxy determinístico congelado:** `observationCalls=7`,
  `renderTokens=758`, `renderBytes=3181`, `observationTokensEstimate=10519`,
  `observationBytes=42469`, `alerts=7`, `recommendations=8`, `llmCalls=0`,
  `auxTokens=0`, `costUsd=0`, `latencyMs=null` (fora do hash).
- **Trabalho/retrabalho SIMULADO (counterfactual, não causal):**
  `attemptsAvoided=7`, `tokensSaved=8100`, `minutesSaved=57`,
  `reworkReduced=6`, `unrealizedFromFalseNegatives=0`,
  `netTokensAfterSupervisionCost=7342` (8100 − 758). Pesos pré-registrados
  aplicados apenas a TP; baseline zero.
- **Gates:** 11/11 (`authorityNone`, `readOnly`, `appliedFalse`,
  `noAutomaticFocusPlanTaskChange`, `noOfficialWrites`,
  `evidenceRefsTraceable`, `deterministic`, `noLlmCalls`, `noAuxTokens`,
  `noCostUsd`, `scenarioInvariants`). Projeção congelada:
  `16b7053aaf53128940f925bda3dd519b08c5f6a5f0c3cd3bab46cc53765be1f4`.
- **Separado de ganho:** TP/FP/FN/TN e custo são medições do recorte
  sintético; trabalho poupado é simulação; **não há alegação de ganho
  cognitivo nem de efeito causal**.

### E13 — especialização sintética controlada

- **Cenários pré-registrados:** 3 (`builder-verify-before-claim`,
  `planner-scope-before-plan`, `se-evidence-before-memory`), `protocolVersion=1.0`,
  `nowMs=1797854400000`, base `seed-42`.
- **Origem/validação:** `generator=memd-synthetic-specialization-protocol`,
  `sourceLabel` obrigatória, fingerprint/id determinísticos sem timestamp,
  validação explícita (`confirmed:true`), sem autovalidação.
- **Tetos congelados:** global `SYNTHETIC_SPEC_MAX_TOKENS=120`,
  `SYNTHETIC_SPEC_INJECT_TOKENS=120`, compacto
  `SYNTHETIC_SPEC_COMPACT_INJECT_TOKENS=80`; cenários 80/80/96 tokens;
  excedente rejeita (fail-closed, sem truncar); item que não cabe é omitido e
  reportado (nunca cortado no meio).
- **Resultados congelados:** propostas válidas=3 (criadas=3, idempotentes=3),
  rejeitadas=17 (todos os motivos cobertos, rejeições inesperadas=0); cap justo
  (20 tokens) inclui=0/omite=2 sem truncar e texto inalterado; cap normal
  inclui=2/omite=0 com prefixo preservado; gates 46/46.
- **Separação de prova real:** `notes`/`tool_evidence`/`search`/
  `agent_specializations`/`memory_outcomes` sem crédito sintético; aceite
  rejeita `synspec_` com `prova_sintetica_nao_aceita`; injeção rotulada
  `DADO SINTÉTICO — não é prova/evidência de execução real`, `isProof=false`,
  `evidence=false`; `llmCalls=0`, `networkCalls=0`. Projeção congelada:
  `a458cb053a494bf34c690001b8f794072262a07f7b0833d27740eff19b4866e3`.

### E14 — estratégias e atenção em cenários sintéticos

- **Cenários congelados:** 10 (5 de atenção, 5 de estratégias), `nowMs=1797854400000`,
  `seed=42` (metadado; sem aleatoriedade); 10/10 passam.
- **Gates congelados:** 87 gates de cenário (atenção 41/41, estratégias 46/46)
  + 12 gates globais = **99/99**; `gatePassRate=1`; `syntheticData=true`,
  `simulated=true`, `noCognitiveGainClaim=true`, `evidence=false`,
  `offline=true`, `llmCalls=0`, `networkCalls=0`.
- **Pesos/neural/RL:** `attentionWeightsUnchanged=true`,
  `neuralDisabled=true`, `rlDisabled=true`; pesos de atenção inalterados,
  neural em shadow e RL desativado nos cenários.
- **Sem alegação de ganho:** a matriz mede invariantes determinísticos
  pré-registrados; não há braço de ganho cognitivo nem comparação contra
  baseline real; resultado nulo/negativo é `passed=false`/exit != 0 com o
  cenário/gate violado. Projeção congelada:
  `9958aeb7b09ca5d932e01aec35678d506e88fb9321b3df099fbbb548066ddae3`.

### E15 — baselines congelados v0.9 (hashes congelados)

Diretório `bench/baselines/v09/`, família `v0.9-synthetic-deterministic`,
total **25126 bytes**; limites 256 KB/arquivo e 2 MB/total; manifesto
`bench/baselines/v09/manifest.json` (10102 bytes, sha256
`3a35b1cdb3e2a0eca6d5b53f2c8bc159e8cea8277d88827b781b3c2ea107d204`).

| Artefato | Benchmark | Bytes | sha256 do arquivo | Hash da projeção (`hash`) |
| --- | --- | ---: | --- | --- |
| `projeto-h-eval.json` | `projeto-h-eval` (E12) | 7645 | `b57385b472bacf27aa90f155a87f2f0f7631cd59a839bd266f1fb3f8e07230d5` | `16b7053aaf53128940f925bda3dd519b08c5f6a5f0c3cd3bab46cc53765be1f4` |
| `synthetic-specializations.json` | `synthetic-specializations` (E13) | 6832 | `4032b6004f039225c326e93717cf68c33a8deb083846aaf91af3f789a3b0adfc` | `a458cb053a494bf34c690001b8f794072262a07f7b0833d27740eff19b4866e3` |
| `synthetic-strategies-attention.json` | `synthetic-strategies-attention` (E14) | 10649 | `915945bde042c727921030ef170b5495e26a881053948ddb412b3b9461a81533` | `9958aeb7b09ca5d932e01aec35678d506e88fb9321b3df099fbbb548066ddae3` |

- **Legado E10 preservado:** `scripts/versioned-results.ts --check` deve
  produzir exatamente `OK: 37 artefatos verificados (494033 bytes), 9 datasets
  referenciados` (37 artefatos, 494033 bytes, 9 datasets); `bench/results/versioned`
  não é mutado. `bench:ci` mantém os 11 benchmarks de `DEFAULT_BENCHMARKS`.
- **Comparabilidade:** apenas mesmo benchmark + mesma `protocolVersion` +
  mesmos cenários sintéticos (`nowMs`/`seed` fixos) + mesma métrica/gate. O
  baseline E10 do `alias-recall` (fixture 28/28) é família separada e **não
  comparável**; medições históricas/live (ex.: `alias-recall` E9 em cópia do
  banco real) ficam fora. Sem alegação de ganho cognitivo.

### E-SPAWN.0 — resumo de limites congelados

- Host real OpenCode 2.5.1 + provedor local simulado em ambiente descartável;
  T0–T4 e T5b PASS; T5a FAIL/PARTIAL (opcional vazou no contrato bruto, corrigido
  na implementação); UPS canônico real/Step 0/budgets reais no host = ND.
- Cobertura restrita à rota nativa `subagent`; rotas alternativas não
  controladas e explicitamente documentadas em `docs/ESPAWN.md`.

## 5. Resultados nulos, negativos e incertezas

Regras pré-registradas (proibido violar para obter verde):

- **Falha de gate/etapa:** registrar comando exato, exit code, saída
  sanitizada e diferença observada; classificar `FAILURE`/`BLOCKED`; **não
  declarar sucesso**. Proibido ocultar falha, afrouxar teste, remover teste,
  trocar threshold, fechar condição manualmente ou relançar seletivamente até
  obter verde sem reportar todas as execuções.
- **Resultados nulos:** reportar `null`/`0/0` como tal (ex.: precisão do
  baseline E12 é `null`, não `1`; ausência de braço de ganho em E14 é nula por
  desenho; UPS canônico real/Step 0/budgets reais e rotas alternativas
  E-SPAWN são ND). `ND` não é PASS.
- **Resultados negativos:** falsos positivos/negativos, custo líquido nulo ou
  negativo, gates violados e drift de baseline são reportados explicitamente;
  um resultado negativo é informação válida e não pode ser escondido ou
  reescrito. O trabalho/retrabalho E12 é counterfactual: mesmo líquido positivo
  não autoriza alegar ganho cognitivo.
- **Flutuações/instabilidade:** o runner/check é determinístico (2 execuções
  idênticas). Se houver divergência de saída/hash entre execuções, é FAIL até
  explicação. Instabilidade transitória conhecida (ex.: E9.1 por ordem de
  `note_ids` em execução anterior) deve registrar a execução inicial (contagem
  de falhas) e o rerun da suíte completa; o resultado final reporta ambos e, se
  persistir, marca falha.
- **Limitações sintéticas:** E12/E13/E14 são cenários sintéticos escritos pelo
  autor, sem LLM/rede/daemon/banco real; não representam produção nem provam
  causalidade. E13 é explicitamente `evidence=false`/`isProof=false`. E15 é
  baseline congelado offline, não comparável a E10/histórico/live.
- **Rotas alternativas E-SPAWN:** não controladas (comandos com subagent, Code
  Mode `agent()`, automações, criação direta por API/outro plugin); não tratar
  como cobertas. UPS canônico real no host = ND.
- **Proibições explícitas:** proibido ocultar resultado, trocar threshold,
  afrouxar/remover teste, declarar ganho não demonstrado ou sucesso quando
  algum gate falhou.

## 6. Rollback documentado

Rollback é lógico/por arquivo e exige autorização explícita; **não há commit nem
push, tag ou publicação** nesta entrega. `detalhado.md` (untracked), a v0.8 em
`e328e89` / `v0.8-checkpoint-E10`, `bench/results/versioned`, o daemon e o
banco real (`~/.memd`) **não** são tocados. Atenção: como E-SPAWN/E11–E15/E16
são alterações **não commitadas** no mesmo worktree, `git checkout -- .`,
`git reset --hard` e `git restore .` são proibidos (destruiriam todo o worktree
v0.9). Alguns arquivos são compartilhados entre etapas (`memd/src/http.ts`,
`plugin/index.ts`, `plugin/src/client.ts`, `package.json`, `docs/OPERATIONS.md`)
— reverter um grupo exige remover apenas os blocos/imports daquela etapa ou
restaurar de backup explícito, nunca reverter o arquivo inteiro sem revisar.

| Grupo | Arquivos/artefatos | Reversão segura (após backup/revisão) | Observações |
| --- | --- | --- | --- |
| E-SPAWN/plugin/http/agents/docs | `memd/src/cognition/spawn.ts`, `plugin/src/espawn.ts`, hooks em `plugin/index.ts`, rota UPS em `memd/src/http.ts`, `memd/test/v09-espawn.test.ts`, `plugin/test/espawn.test.ts`, `docs/ESPAWN.md`, seções E-SPAWN em `docs/AGENTES.md`/`docs/prompts/UPS-COMPOSITION.md`/`docs/SEGURANCA.md`/`docs/OPERATIONS.md`, `agents/software-engineer.md` (fora do bloco canônico) | Remover arquivos novos listados (um a um, com confirmação) e retirar hooks/imports/rotas/blocos E-SPAWN dos arquivos compartilhados; reverter rota UPS reabre fallback privilegiado (não recomendado). | Sem migração de banco/estado persistente; hooks `context`/`compaction` são guardados por try/catch. |
| E11 — observador/http | `memd/src/cognition/projeto-h-observer.ts`, rota GET em `memd/src/http.ts`, `memd/test/v09-projeto-h-observer.test.ts`, `docs/PROJETO-H-OBSERVADOR.md`, seção E11 em docs | Remover módulo/rota/teste/doc da etapa; preservar demais rotas de `http.ts`. | Somente leitura; sem tabela/estado próprio. |
| E12 — eval/bench | `memd/src/cognition/projeto-h-eval.ts`, `bench/projeto-h-eval.ts`, `memd/test/v09-projeto-h-eval.test.ts`, `docs/PROJETO-H-AVALIACAO.md`, script `bench:projeto-h` em `package.json` | Remover arquivos novos e a entrada `bench:projeto-h`; não alterar `bench:ci`/`DEFAULT_BENCHMARKS`. | Offline/determinístico; sem persistência. |
| E13 — sintéticos | `memd/src/core/synthetic-specializations.ts`, tabela/colunas aditivas em `memd/src/db.ts`, `memd/src/core/inject.ts`, `memd/src/core/outcomes.ts`, `memd/src/core/evidence.ts`, rotas em `memd/src/http.ts`, `plugin/src/client.ts`, `bench/synthetic-specializations.ts`, `memd/test/v09-synthetic-specializations.test.ts`, `docs/ESPECIALIZACAO-SINTETICA.md`, seções E13 em docs, script `bench:synthetic-specializations` | Retirar blocos/imports da etapa nos arquivos compartilhados e remover arquivos novos/entrada no `package.json`; a tabela aditiva pode permanecer inerte (não dropar banco real). | Dados sintéticos são lógicos/auditáveis (`retire`/rejeição preservam histórico); sem exclusão destrutiva. |
| E14 — sintéticos | `memd/src/cognition/synthetic-strategies-attention.ts`, `bench/synthetic-strategies-attention.ts`, `memd/test/v09-synthetic-strategies-attention.test.ts`, `docs/ESTRATEGIAS-ATENCAO-SINTETICAS.md`, seções E14 em `docs/ATENCAO.md`/`docs/ESTRATEGIAS.md`, script `bench:synthetic-strategies-attention` | Remover arquivos novos/entrada no `package.json` e seções. | Offline/em memória; pesos/neural/RL não foram alterados. |
| E15 — baselines/script/docs | `scripts/reproducible-baselines.ts`, `bench/baselines/v09/`, `memd/test/v09-reproducible-baselines.test.ts`, scripts `bench:baselines:check/compare/collect`, `docs/ARTEFATOS-REPRODUZIVEIS.md`, seções E15 em `docs/OPERATIONS.md`/`docs/CONTEXTO-USO-ORCAMENTO.md` | Remover arquivos novos/diretório de baselines e entradas `bench:baselines:*`; `bench/results/versioned` e legado E10 permanecem intactos. | `--check`/`--compare` não mutam artefatos; `--collect` é manual. |
| E16 — protocolo/runner/testes/docs | `docs/PROTOCOLO-VALIDACAO-v0.9.md`, `docs/protocols/v09-validation.json`, `scripts/validate-v09.ts`, `memd/test/v09-validation-protocol.test.ts`, script `validate:v09`, seções E16 em docs | Remover os arquivos novos/listados e a entrada `validate:v09` e as seções E16; preserva E11–E15 e baselines. | Reverter E16 remove apenas a aplicação/verificação do protocolo; não altera checks E15 nem o legado E10. |

Comandos seguros de inspeção/reversão (somente com autorização; nunca em
`detalhado.md`/tag/daemon/banco real):

```bash
git status --short
git diff --stat
git diff -- docs/OPERATIONS.md package.json   # revisar antes de qualquer reversão manual
# arquivos novos: remover apenas os caminhos listados acima, um a um, com confirmação
# arquivos compartilhados: retirar somente os blocos/imports da etapa ou restaurar de backup explícito
```

**Confirmação:** `v0.8-checkpoint-E10` (base `e328e89`) permanece intacta; não
há commit nem push; `detalhado.md` não é alterado; nenhum bundle/artefato de
`bench/results/versioned` é modificado; nenhum daemon ou banco real é usado.

## 7. Privacidade, segurança e limites

- **Dados sintéticos:** cenários sintéticos e `Store(":memory:")`; nenhum dado
  real, segredo, credencial, token, chave privada ou caminho de usuário/tmpdir
  é incluído no protocolo, manifesto, runner, testes ou baselines.
- **Sem rede/LLM/daemon/banco real:** runner/check/testes são offline e somente
  leitura; não chamam LLM, rede, daemon, `~/.memd` ou banco real e não gravam
  arquivos do repositório. O modo `--full` executa apenas os comandos da
  matriz, em processos próprios, sem mascarar exit codes.
- **Neural/RL/pesos:** neural permanece em shadow, RL desativado e pesos
  inalterados; E14 verifica `attentionWeightsUnchanged=true`,
  `neuralDisabled=true`, `rlDisabled=true`.
- **Sem serviços pagos/ações destrutivas:** sem `git push`, publicação, upload,
  release, exclusão destrutiva ou escrita remota.
- **Limites conhecidos:** protocolo cobre validação local determinística;
  não substitui avaliação em produção, não valida rotas alternativas de spawn,
  não comprova UPS canônico real em host e não demonstra ganho cognitivo.
- **Sanitização:** diagnósticos do runner/check são determinísticos e
  sanitizados (sem valores de segredo, sem caminhos absolutos, temporários ou de usuário).

## 8. Aplicação verificável e execução final

Implementação: `scripts/validate-v09.ts` (offline, somente leitura; funções
exportadas `checkV09Protocol(rootDir?)` e `runV09Full(rootDir?)`), manifesto
legível por máquina `docs/protocols/v09-validation.json`, script
`bun run validate:v09` (alias de `--check`) e testes
`memd/test/v09-validation-protocol.test.ts`.

```bash
# Check determinístico/somente leitura (protocolo, manifesto, baselines v0.9,
# legado E10, arquivos/comandos obrigatórios, segredos/privacidade)
bun run validate:v09
bun scripts/validate-v09.ts --check --json
bun scripts/validate-v09.ts --protocol --json     # alias de --check

# Execução final completa da matriz (§3), propagando o primeiro exit != 0
bun scripts/validate-v09.ts --full
bun scripts/validate-v09.ts --full --json
```

- **Modo `--check`/`--protocol`:** valida presença/consistência do protocolo e
  das seções obrigatórias, critérios C1–C5, tokens/hashes congelados, manifesto
  legível por máquina, hashes/bytes/manifesto dos 3 baselines v0.9 via
  `checkReproducibleBaselines`, legado E10 via `checkVersionedResults`
  (37/494033/9), arquivos e comandos obrigatórios, scripts do `package.json` e
  ausência de segredos/dados privados. Saída determinística/sanitizada; exit
  != 0 (1) em qualquer inconsistência/tamper; exit 2 em uso inválido; não muta
  o repositório e não usa rede/LLM/daemon/banco real.
- **Modo `--full`:** executa a matriz da §3 em sequência, com saída resumida
  sanitizada e exit code real (primeiro comando que falhar; nunca força 0). Não
  é executado automaticamente pelos testes unitários (custoso); a execução
  final documentada usa `--full` ou os comandos da §3 individualmente,
  preservando evidência sanitizada e sem alterar arquivos.
- **Isolamento em testes:** `--root <dir>` / env `VALIDATE_V09_ROOT` permitem
  validar cópias em diretório temporário com tamper controlado sem tocar o
  repositório real.
- **Critério de sucesso da aplicação:** `--check --json` com `ok=true` em duas
  execuções idênticas no estado atual; detecção de baseline hash divergente,
  protocolo sem seção, comando/arquivo obrigatório ausente e segredo/private
  path em cópia temporária com exit != 0 e saída sanitizada; legado E10
  37/494033/9 e baselines v0.9 intactos.
