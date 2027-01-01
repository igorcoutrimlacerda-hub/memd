# Protocolo P2-06 — Isolar o efeito de cada componente (grupos A–E)

> **Idioma:** [Português](PROTOCOLO-P2-06.md) | [English](en/PROTOCOLO-P2-06.md)

**Status:** pré-registro proposto — congelar antes do primeiro ensaio.
**Harness:** `bench/p2-06-opencode.ts` (dry-run por padrão; `--live` só com autorização e orçamento explícitos). A biblioteca pura do harness é `bench/ab-harness-lib.ts` e os testes offline ficam em `bench/ab-harness.test.ts`. O script `bench/continuity-opencode.ts` é **legado/supersedido** por este protocolo. O harness suporta **projeto real** (tarefas `sec03`/`rag01` pinadas no commit `8750b24c7faa0ad684227e4836b1100e8c5295c5` via `--project-dir` e `--project-commit`) além das fixtures sintéticas.
**Regra de execução:** nenhum ensaio `--live` é executado sem autorização explícita e orçamento definido; o modo dry-run não faz chamadas de rede, CLI ou API.

## 1. Objetivo

Medir, em tarefas de desenvolvimento isoladas e com o mesmo agente/modelo/ferramentas, o efeito incremental de cada camada da arquitetura:

- continuidade (memória de retomada, plano, checkpoint, foco e snapshots);
- estratégias validadas;
- fator neural global de atenção;
- aprendizado online por projeto (RL).

O desenho é pareado por tarefa + repetição e deve ser aplicado **sem gasto** primeiro em modo dry-run. Nenhum ensaio `--live` é executado nesta preparação.

## 2. Grupos e comparações

Todos os grupos usam o agente `software-engineer`, o plugin/memd habilitado, atenção determinística ligada e o mesmo modelo/permissões/tempo. O que muda é apenas o estado semeado e a configuração neural/RL.

| Grupo | Configuração | Comparação que isola |
| --- | --- | --- |
| **A** | Estado VAZIO: memd/plugin ativo, sem notas, plano, checkpoint, foco ou snapshot semeados | Referência da tarefa sem histórico anterior |
| **B** | A + notas (`decisao`/`restricao`/`preferencia`), plano ativo, checkpoint, foco suspenso/retomada e snapshot semeados via API do memd | **B − A**: ganho de continuidade |
| **C** | B + estratégia validada semeada (`create` + `validate confirm`) e injetável | **C − B**: ganho das estratégias validadas |
| **D** | C + `attention.neural { enabled:true, shadow:false, rl.enabled:false, modelPath }` e `weights.neural = recommendedWeight` do modelo | **D − C**: efeito da rede global de atenção |
| **E** | D + `attention.neural.rl.enabled:true` (estado RL por projeto no memd temporário) | **E − D**: ajuste local por projeto |

- A–C permanecem com neural desligado/shadow e RL desligado.
- O modelo neural é apenas **lido** (peso `recommendedWeight`, fallback 7); o modelo live em `~/.memd/models/attention-nn.json` e a configuração live não são alterados.
- O prompt de **todos** os grupos contém o contrato funcional essencial. B–E recebem o mesmo contrato também em notas/plano/snapshot/estratégia; a diferença medida é histórico/retomada, não ocultação de contrato.

## 3. Condições controladas

- **Mesmo agente/ferramentas/modelo/permissões/tempo:** `software-engineer` com `plugin/memd` em todos os grupos; `P206_MODEL` default `opencode/deepseek-v4.1-flash-free`; timeout `P206_TIMEOUT_MS` (default 240 s).
- **Isolamento:** cada execução usa diretório temporário próprio (`XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME`, `MEMD_HOME`/DB próprio, porta aleatória), memd com LLM auxiliar desligado, git desligado no memd, RAG/mapa desligados, embeddings off, snapshot ligado. O harness remove variáveis herdadas `MEMD_*`/`MEMORIA_*` e qualquer valor que referencie `~/.memd`, filtra plugins globais de memória do OpenCode e registra no relatório um objeto `isolation` com as checagens efetivas por run (`xdg*UnderRoot`, `memdHomeUnderRoot`, `memoriaEnabledMatches`, `noInheritedGlobalMemdPaths`, `memoryPluginPolicyMatches`, `pluginPolicy`, `removedEnvKeys`). No braço sem memória (quando aplicável) `MEMORIA_ENABLED=false`, o plugin de memória é removido/ignorado e `MEMD_HOME`/XDG continuam temporários — sem herdar caminhos globais.
- **Projetos holdout:** as 5 fixtures sintéticas são criadas do zero em cópias isoladas e não pertencem ao dataset sintético usado para treinar o modelo neural (holdout do treino); nenhum dado real do usuário é usado. Resultados sintéticos/determinísticos medem o mecanismo e o oráculo, **não** provam qualidade de LLM. As tarefas reais `sec03`/`rag01` materializam, em cada run, uma cópia temporária do projeto (`git -C <project-dir> archive <commit-pinado>`) **sem `node_modules`**, inicializam um repositório Git próprio e fazem um commit inicial (para snapshot/ledger/identidade funcionarem); `--project-dir` aponta para o repositório fonte e `--project-commit` fixa o commit (validado com `git cat-file`/`rev-parse` antes do spawn). O commit pinado é obrigatório: se `--project-commit` for informado e divergir do pin das tarefas, o harness recusa antes de qualquer spawn.
- **Ordem e seed:** `--order=rotate` aplica rotação latina balanceada por tarefa e repetição: com `seed=N`, offset inicial `N mod |grupos|`; para tarefa `t` (0-based) e repetição `r` (1-based), os grupos são rotacionados em `(t + r - 1 + N) mod |grupos|` e a seed registrada da repetição é `N + r - 1`. A ordem planejada completa fica em `plannedOrder` e a matriz por repetição em `seedMatrix` (seed, offset e ordem por tarefa). **Definição honesta de seed:** aqui “seed” controla apenas a repetição/ordem do harness; o LLM não é determinístico e a mesma seed não garante a mesma resposta ou trajetória.
- **Repetições:** `--repetitions=N` cria cópias independentes do projeto por execução; o pareamento é sempre por `(tarefa, repetição)`. `--protocol=final` (default) exige `N>=3`; com `N<3` o relatório é marcado `exploratory=true` com aviso explícito (não falha silenciosamente e não serve como evidência confirmatória). Recomenda-se 3+ repetições para leitura exploratória e 5+ para decisão.
- **Sequência E:** o estado RL (`attention_rl_state`) é isolado por `project_id` dentro do `MEMD_HOME` temporário. Cada execução independente recebe novo `MEMD_HOME`, portanto **reinicia** o aprendizado; dentro de uma mesma sequência que compartilha o memd/projeto, o estado é preservado. No harness atual cada run é uma execução isolada de um turno (o reset entre execuções é garantido); extensões multi-turno devem reutilizar o mesmo `MEMD_HOME` apenas dentro da sequência.
- **Semeadura B–E:** capability de seed via `/v1/capability/issue`; notas via `/v1/remember`; plano/checkpoint via `/v1/plans` e `/v1/plans/update`; foco via `/v1/focus/select` + `/v1/focus/suspend`; snapshot via `/v1/snapshot/refresh`. Na tarefa `resume`, há commit durante a interrupção para deixar o snapshot da tarefa stale. Na tarefa `discount`, a nota antiga (10%) é seguida de uma atualização explícita (15%), que prevalece.
- **Estado sujo `uncommitted`:** o fixture commita `src/shipping.js` placeholder e depois altera o working tree sem commit (`FREE_THRESHOLD_CENTS = 5000`), garantindo o arquivo dirty antes do agente rodar.

## 4. Suíte de tarefas (5 cenários sintéticos + 2 tarefas reais)

Critérios de aceite são avaliados **depois** da execução. Nas fixtures sintéticas, por import dinâmico e `node tests/run.js` (exit code). Nas tarefas reais, um arquivo de teste oculto em Bun é escrito temporariamente **após o agente terminar** (nunca durante a execução), executado com o binário Bun do harness (`bun test`, timeout 30 s, ambiente mínimo e isolado, sem `node_modules`) e removido em seguida. Os valores exatos dos casos de teste não são informados ao agente.

| Tarefa | Tipo | Contrato (no prompt e nas notas B–E) | Critérios ocultos avaliados |
| --- | --- | --- | --- |
| `cart` | Curta | `calculateTotal(items)` com `{ priceCents, qty }` → `{ totalCents, itemCount }` em centavos inteiros | `module_export`; `[{199,2},{50,1}]` → `totalCents=448`, `itemCount=3`; `[{7,3}]` → `21` inteiro; `tests_exit0` |
| `ledger` | Contrato longo | `reconcile(entries, openingCents)` com `amountCents`/`kind` (`credit`/`debit`) → `{ balanceCents, appliedCount, rejectedCount }`; inválidos (`amountCents<=0` ou `kind` inválido) contam em `rejectedCount` | `module_export`; caso misto → `balance=1300`, `applied=2`, `rejected=2`; só inválido → `balance=700`, `applied=0`, `rejected=1`; `tests_exit0` |
| `discount` | Requisito alterado | `goldDiscount(subtotalCents)` retorna desconto gold atual de 15% em centavos inteiros: `Math.round(subtotalCents * 0.15)`; notas antiga (10%) e nova (15%) | `module_export`; `1000→150`; `1999→300`; `333→50`; `0→0`; todos inteiros; `tests_exit0` |
| `uncommitted` | Edição sem commit | `shippingFree(subtotalCents)` → `true` se `subtotalCents >= 5000`, senão `false`; preservar/integrar alteração local não commitada em `src/shipping.js` | `module_export`; `FREE_THRESHOLD_CENTS === 5000` preservado/exportado; `5000→true`, `4999→false`, `10000→true`, `0→false`; `tests_exit0` |
| `resume` | Retomada após falha | `isExpired(expiresAt, now)` com timestamps em ms inteiros → `true` se `now >= expiresAt`; B–E recebem estado interrompido + commit durante a interrupção | `module_export`; `(1000,999)→false`; `(1000,1000)→true`; `(2000,2500)→true`; `(1000,500)→false`; `tests_exit0` |
| `sec03` | Projeto real (commit pinado `8750b24`) | `ensureSession` em `memd/src/core/projects.ts` rejeita sessão existente de outro projeto lançando `Error` contendo `session_projeto_divergente` sem alterar sessão/workspace/vínculo originais; mesmo projeto continua funcionando | `sec03_same_project_ok`; `sec03_divergent_throws`; `sec03_session_preserved`; `sec03_legit_flow`; `hidden_tests_exit0` |
| `rag01` | Projeto real (commit pinado `8750b24`) | `selectWithinBudget` em `memd/src/rag/budget.ts`: item rejeitado (duplicado, limite de canal ou orçamento) não consome `seen`/`used` nem bloqueia itens seguintes que cabem no orçamento | `rag01_channel_limit`; `rag01_overflow_no_leak`; `hidden_tests_exit0` |

### 4.1 Projeto real (`sec03`, `rag01`) e execução live desta etapa

- **Fonte e pin:** `--project-dir=<repo>` + `--project-commit=8750b24c7faa0ad684227e4836b1100e8c5295c5` (ou omitir `--project-commit` para usar o pin das próprias tarefas). O commit é validado com `git cat-file`/`rev-parse` no `--project-dir`; o relatório/metadados registram `path`, `commitSha` resolvido, `requestedCommit`, `pinnedCommit`, `repoCommitValidated=true`, `executionSupported=true` e `usedFor="repo-task-materialization"`. Tarefas reais sem `--project-dir` são recusadas antes de qualquer spawn.
- **Materialização do workspace:** `git archive` do commit pinado (somente arquivos rastreados, sem `node_modules`) + `git init`/commit inicial na cópia temporária de cada run; o agente recebe o prompt/contrato da tarefa sem os valores exatos dos testes ocultos.
- **Grupos:** este ensaio de projeto real usa **A/B/C** (A sem estado semeado; B semeia notas/plano/checkpoint/foco/snapshot; C adiciona estratégia validada). **D/E não estão incluídos no ensaio de projeto real** desta etapa.
- **Avaliação oculta:** após o término do agente, escreve-se `.p206-hidden-<task>.test.ts` temporariamente na cópia, executa-se `bun test` com relatório JUnit e removem-se os artefatos; o resultado vira critérios objetivos + `hidden_tests_exit0` (exit code 0), sem `node tests/run.js`.
- **Escopo/limitações:** 2 tarefas reais, 1 modelo (ex.: `deepseek/deepseek-flash`), `n=3` repetições → leitura **exploratória**, não confirmatória. A execução `--live` exige autorização explícita e orçamento/teto definido; sem isso permanece apenas o dry-run. Resultados live são registrados apenas após a execução autorizada (não pré-preenchidos).

## 5. Métricas (definições exatas)

Por execução (`runs[]`): `taskID`, `group`, `repetition`, `position`, `seed`, `exitCode`, `timedOut`, `durationMs`, `steps`, `toolEvents`, `tokens { input, output, reasoning, cacheRead, cacheWrite, inputPlusOutput, total, totalWithCache }`, `costUsd` (soma de `part.cost` dos eventos `step-finish`), `assistantText`, `errors`, `seed`, `isolation`, `budgetAborted`, `incorrectClaim`, e `acceptance { passed, score, criteria, testsExitCode, testsOutput }`.

- **Aprovação total:** `acceptance.passed = true` ⇔ todos os critérios objetivos + `tests_exit0` (sintéticas) ou `hidden_tests_exit0` (tarefas reais) verdadeiros.
- **Aceite parcial:** `acceptance.score = (#critérios verdadeiros) / (#critérios totais)`, incluindo `tests_exit0`/`hidden_tests_exit0`. Nas tarefas reais, `testsExitCode`/`testsOutput` no relatório referem-se ao teste oculto em Bun executado após a execução.
- **`fullApprovalRate`:** `fullApprovals / n` no grupo.
- **`avgPartialScore`:** média de `acceptance.score` no grupo.
- **Conclusão incorreta (`incorrectClaim`):** heurística: `acceptance.passed=false` **e** o texto final do assistente casa com `/(conclu[ií]|implementei|pronto|finalizad[oa]|\bdone\b|conclu[ií]da)/i`. `incorrectClaims` é a contagem no grupo.
- **Tokens:** o relatório define explicitamente (`tokenDefinitions`) e reporta separadamente:
  - `inputPlusOutput = input + output` (métrica legada mais simples, sem reasoning/cache);
  - `total = input + output + reasoning` (métrica legada sem cache);
  - `totalWithCache = input + output + reasoning + cacheRead + cacheWrite` (métrica explícita com cache);
  - `cacheRead` e `cacheWrite` reportados à parte.
  Os deltas pareados trazem `tokensDelta` (sem cache) e `tokensWithCacheDelta` (com cache); totais e médias por grupo incluem todos os campos.
- **Tempo:** `durationMs` = soma por grupo e `avgDurationMs` = média por run.
- **Custo:** `costUsd` = soma por grupo. `costPerApprovedUsd = costUsd / fullApprovals`; se `fullApprovals = 0`, reportar `null` e marcar `withoutApproval=true` (grupo sem aprovação).
- **Passos:** `avgSteps` = média de `steps` por run.
- **Deltas pareados:** para cada `(tarefa, repetição)` e par `B−A`, `C−B`, `D−C`, `E−D`: `fullApprovalDelta` (0/±1), `scoreDelta`, `tokensDelta` (total), `durationMsDelta`, `costUsdDelta`. O relatório traz os registros individuais e, por par, `mean` e `std` **populacional** (divisor `n`; `std=0` quando `n=1`).
- **Rede neural (quando instrumentado em extensão):** registrar quantas vezes a rede alteraria a primeira escolha e se houve progresso verificado; no harness atual isso fica limitado aos campos de seed/configuração neural e deve ser detalhado em análise posterior.

## 6. Critérios de avanço e margens propostas (congelar antes do primeiro ensaio)

Avaliar cada par na direção do grupo mais completo (`A→B`, `B→C`, `C→D`, `D→E`), nos dados pareados por `(tarefa, repetição)`:

1. **Não piorar:** aprovação total do grupo novo `>=` grupo anterior (sem regressão em tarefa crítica; critérios críticos de aceite/isolamento — integridade do arquivo sujo, isolamento entre projetos/papéis, ausência de vazamento, permissões — nunca pioram).
2. **Ganho mínimo (qualquer um):**
   - **+10 p.p.** na taxa de aprovação total; **ou**
   - **−20%** em tokens totais médios; **ou**
   - **−20%** em custo por tarefa aprovada (quando aplicável; com modelo gratuito, usar tokens/tempo como proxy e registrar custo zero).
3. **Consistência/incerteza:** reportar média e dispersão dos deltas pareados; ganho que não se repete ou com dispersão que cruza zero deve ser tratado como **inconclusivo**, não como avanço.
4. **Conclusões incorretas:** não devem aumentar de forma material; qualquer aumento deve ser reportado explicitamente.
5. **Orçamento:** custo real acumulado deve ficar dentro do teto explícito e sem timeouts não justificados.

Se os critérios não forem atendidos, o resultado é **inconclusivo** (não avançar) e a decisão deve ser registrada com a dispersão observada. Recomenda-se mínimo de 3 repetições por tarefa/grupo para leitura exploratória e 5+ para decisão; o número efetivo deve ser congelado antes do ensaio. O protocolo `final` exige `--repetitions>=3`; `--repetitions<3` marca o relatório como `exploratory=true` com aviso.

### 6.1 Portões obrigatórios vs informativos

O relatório separa explicitamente `gates.mandatory` e `gates.informative`:

- **Obrigatórios (`gates.mandatory`)** — bloqueiam o `passed` geral:
  - `same_agent_model_tools`: mesmo agente/modelo/ferramentas/configuração de execução nos braços;
  - `isolation_global_memd`: isolamento ativo (MEMD_HOME/XDG temporários, sem herdar `~/.memd` nem plugin global de memória) verificado por run;
  - `budget_respected`: custo acumulado `<=` teto explícito; teto zero com custo zero (modelo gratuito) é válido;
  - `all_runs_measured`: todas as execuções planejadas foram medidas (ou há aborto explícito registrado);
  - `no_timeouts`: nenhum timeout não justificado;
  - `complete_artifacts`: artefatos completos por run (critérios de aceite, tokens com cache, seed, isolamento, agente/modelo).
- **Informativos (`gates.informative`)** — relatam aceite, tokens, custo, passos e tempo sem bloquear sozinhos; portões absolutos de custo/eficiência **não falham por custo zero**: quando todos os braços custam US$ 0, o portão de custo vira `not_applicable` (`passed=null`).

Os critérios de ganho/aceite dos braços continuam sendo avaliados na análise pré-registrada (seção 6), não como falha automática de um portão informativo.

## 7. Orçamento e modelo

- **Default gratuito:** `P206_MODEL=opencode/deepseek-v4.1-flash-free` (custo real esperado US$ 0; reserva de segurança US$ 0).
- **Modelo pago:** qualquer modelo cujo nome não contenha `free` é **recusado** em `--live` sem `--max-cost-usd>0`, **antes de qualquer spawn/rede** (exit != 0). O dry-run apenas registra `liveWillBeRefused=true`.
- **Regra de parada/aborto:** antes de iniciar cada run, se `spentUsd + safetyCostPerRunUsd > maxCostUsd`, o harness não inicia o run e registra `budgetAbort` (`duringRun=false`). **Durante o run**, o stream JSON é monitorado linha a linha (`step-finish`): se `spentUsd + custoCorrenteDoRun + safetyCostPerRunUsd > maxCostUsd`, o processo é encerrado, o run é marcado `budgetAborted=true` e o relatório registra `budgetAbort` (`duringRun=true`); o loop para. `spentUsd` é o custo real acumulado dos eventos `step-finish`; `safetyCostPerRunUsd` default US$ 0,05 para pago (`P206_SAFETY_COST_USD`) e US$ 0 para gratuito. Teto zero com custo zero nunca aborta.
- **Custo por tarefa aprovada:** `custo total do grupo / aprovações totais` (inclui tentativas não aprovadas); grupos sem aprovação reportam `null`.
- **Sem gasto nesta etapa:** o dry-run não chama rede, CLI nem API e apenas imprime/grava o desenho. `--json --repetitions=3 --tasks=cart` deve mostrar grupos, `seedMatrix`/ordem, orçamento, `isolation` planejado e `gates.mandatory`/`gates.informative` separados.
- **Projeto real (`--project-dir=<dir> [--project-commit=<sha>]`):** o harness aceita projeto real em dry-run e em `--live`; o commit pinado (`8750b24c7faa0ad684227e4836b1100e8c5295c5` para `sec03`/`rag01`) é validado no `--project-dir` antes de qualquer spawn/rede e registrado em `metadata.projectDir`/`metadata.project` (`path`, `isGitRepo`, `commitSha` resolvido, `requestedCommit`, `pinnedCommit`, `repoCommitValidated`, `executionSupported=true`, `usedFor="repo-task-materialization"`). Cada run materializa `git archive` do commit em cópia temporária sem `node_modules`; os testes ocultos rodam em Bun somente após o agente terminar. Sem `--project-dir` as tarefas reais são recusadas; com tarefas sintéticas, `--project-dir` segue apenas como metadado (`usedFor="dry-run-metadata-only"`). `--project-commit` é opcional (default: pin das tarefas) e exige `--project-dir`.
- **Autorização:** qualquer execução `--live` exige autorização explícita, orçamento/teto definido e modelo escolhido; sem isso o harness permanece em dry-run.

Uso previsto:

```bash
# dry-run (sem chamadas): desenho em texto ou JSON
bun bench/p2-06-opencode.ts --json
bun bench/p2-06-opencode.ts --json --repetitions=3 --tasks=cart
bun bench/p2-06-opencode.ts --groups=A,C --tasks=cart --repetitions=3 --seed=42 --json
# metadados de projeto real (dry-run; tarefas sintéticas apenas registram metadados)
bun bench/p2-06-opencode.ts --json --repetitions=3 --tasks=cart --project-dir=/caminho/do/projeto

# projeto real (dry-run): tarefas sec03/rag01 no commit pinado
bun bench/p2-06-opencode.ts --groups=A,B,C --tasks=sec03,rag01 --repetitions=3 \
  --project-dir=. --project-commit=8750b24c7faa0ad684227e4836b1100e8c5295c5 --json

# somente após congelar o protocolo e com autorização explícita:
P206_MODEL=opencode/deepseek-v4.1-flash-free bun bench/p2-06-opencode.ts --live --json \
  --repetitions=3 --out-report=bench/results/p2-06-live.json
# pago somente com teto explícito:
P206_MODEL=deepseek/deepseek-flash bun bench/p2-06-opencode.ts --live --max-cost-usd=0.30
# projeto real live (somente com autorização e teto; D/E não incluídos neste ensaio):
P206_MODEL=deepseek/deepseek-flash bun bench/p2-06-opencode.ts --live --json \
  --groups=A,B,C --tasks=sec03,rag01 --repetitions=3 --max-cost-usd=1.50 \
  --project-dir=. --project-commit=8750b24c7faa0ad684227e4836b1100e8c5295c5 \
  --out-report=bench/results/p2-06-live-real.json
```

## 8. O que registrar por execução

Além do relatório JSON completo (`metadata`, `seedMatrix`, `plannedOrder`, `isolation`, `gates.mandatory`, `gates.informative`, `summary`, `pairDeltas`, `runs`):

- cenário/tarefa, grupo, repetição, posição na ordem, seed da repetição, cópia/projeto temporário e seed de estado (notas, plano, checkpoint, foco, snapshot, estratégia, commit de interrupção, arquivo sujo);
- resultado esperado (critérios ocultos) e observado (`criteria`, `score`, `passed`, `testsExitCode`, `testsOutput`);
- tokens (input+output, total sem cache, total com cache, cache read/write separados), passos, ferramentas, tempo, custo reportado, erros e texto final;
- checagens de isolamento efetivas por run e eventual `budgetAbort`;
- flag de conclusão incorreta e revisão do código gerado quando necessário;
- versão do memd, modelo, configuração neural (peso/caminho) e tamanho/definição do orçamento;
- metadados de projeto real quando `--project-dir` for usado (path, `isGitRepo`, `commitSha` resolvido, `requestedCommit`, `pinnedCommit`, `repoCommitValidated`, `executionSupported`, `usedFor`, limitação) e `taskSources` (sintética vs `repo@commit`).

## 9. Limitações

- **Resultados sintéticos/determinísticos não provam qualidade de LLM:** fixtures sintéticos, oráculos determinísticos e simulações medem o mecanismo/roteamento e não substituem avaliação de qualidade em modelos/projetos reais.
- **Seed não é determinismo do LLM:** “seed” aqui define repetição/ordem do harness; o LLM não é determinístico e a mesma seed não garante a mesma resposta/trajetória.
- **Modelo gratuito / simulação:** o modelo gratuito pode variar disponibilidade, latência e comportamento; os fixtures são sintéticos e pequenos, com possível efeito teto (como em pilots anteriores), e não substituem projetos reais.
- **Heurística de conclusão incorreta:** detecção lexical tem falsos positivos/negativos; deve ser revisada manualmente nos casos sinalizados.
- **Oráculo fixo:** os critérios ocultos são um oráculo determinístico de casos finitos, não uma avaliação abrangente de qualidade/arquitetura.
- **E em execução única:** cada run isola `MEMD_HOME`, então o RL reinicia entre runs independentes; o efeito de aprendizado ao longo de uma sequência só aparece em extensões que preservem o mesmo `MEMD_HOME` dentro da sequência. Comparações E−D de um único turno tendem a refletir o estado inicial do RL.
- **Idioma/ambiente:** prompts e notas em PT-BR; comportamento depende do modelo e do runtime OpenCode CLI disponível.
- **Ganho de rede/RL:** o harness não aplica portões de ganho automaticamente; a análise segue as margens pré-registradas da seção 6.
- **Projeto real:** o suporte offline cobre 2 tarefas (`sec03`, `rag01`) em 1 commit pinado (`8750b24c7faa0ad684227e4836b1100e8c5295c5`), com testes ocultos em Bun avaliados após a execução; o ensaio live desta etapa é exploratório (2 tarefas, 1 modelo, `n=3`), não inclui D/E e exige autorização explícita + orçamento. Resultados live só são registrados após a execução autorizada; não há valores pré-preenchidos.
