# Coordenação multi-agente guiada pelo UPS

> Camada de coordenação **determinística e persistida** do `memd` (v0.7), guiada pelo **Universal Problem Solver (UPS) v2.0** canônico. O objetivo é permitir que um lead (`software-engineer`) conduza papéis auxiliares (`planner`, `builder`, `projeto-h`, `software-engineer-worker`) com estado explícito, handoffs rastreáveis e verificação independente, sem LLM e sem duplicar a fonte de verdade canônica do `memd`.

## Princípios

- **Lead único escritor**: apenas o `software-engineer` (papel primário) escreve o estado de coordenação (missões, tarefas, atribuições, mensagens/handoffs) e a memória do `memd`.
- **Worker read-only**: `software-engineer-worker` é um worker lógico somente leitura (agente físico read-only em `agents/software-engineer-worker.md`, `mode: subagent`: sem edição, shell ou escrita de memória): lê estado, propõe handoff/resultado e nunca escreve estado oficial nem memória.
- **Papéis subagentes**: `planner` (somente leitura, planeja), `builder` (implementa/testa no escopo da etapa e devolve relatório estruturado), `projeto-h` (agente de projeto do piloto local isolado, executor de primeira classe do loop roteado pelo gate de escopo: `pilot-h/` ou `.pilot-h/`, UAT/UAO ou pedido explícito; estado oficial apenas local do piloto em `.pilot-h`, não oficial no memd).
- **Determinístico**: toda decisão/transição de coordenação é função pura de estado + entradas; sem relógio/aleatoriedade no núcleo de composição; IDs e hashes canônicos.
- **Sem LLM / sem rede**: a coordenação não chama modelos nem serviços externos; a composição de prompt é puramente local.
- **UPS canônico protegido**: o bloco canônico do UPS é imutável em runtime, verificado por hash/versão e nunca reescrito; o estado dinâmico é DADO NÃO CONFIÁVEL, rotulado, neutralizado e fora do bloco canônico.
- **Verificação independente**: `verifierAgentID` ≠ executor; evidência não autenticável/ausente → `UNVERIFIED`, nunca aceite implícito.
- **Fail-closed**: entrada inválida, canônico ausente/divergente, papel desconhecido ou transição não autorizada resultam em bloqueio/erro explícito, nunca em permissão implícita.

## Arquitetura prevista

```
docs/prompts/STARTER-PROMPT-UNIVERSAL-PROBLEM-SOLVER-v2.0-EN.md   UPS canônico (fonte versionada)
docs/prompts/UPS-COMPOSITION.md                                    contrato canônico × dinâmico
memd/src/cognition/
  ups.ts                                                           composição pura UPS (E1)
  coordination.ts                                                  núcleo determinístico da coordenação (E2)
memd/src/core/evidence.ts                                          contrato determinístico de evidências/aceite (v0.8)
memd/src/db.ts                                                     tabelas aditivas cognitive_coordinations/...
memd/src/http.ts                                                   rotas /v1/cognition/coordination/* e GET /v1/cognition/ups
plugin/                                                            tool `coordination` (E3)
agents/                                                             prompts com seção de coordenação (E4)
```

### Composição UPS (E1)

- `ups.ts` (puro): `verifyCanonicalUpsBlock(text, canonicalDoc)` valida exatamente 1 par `<!-- UPS-V2.0:START -->`/`<!-- UPS-V2.0:END -->` e igualdade byte-a-byte (após trim) com o canônico, calculando `canonicalHash`.
- `composeUpsForMission(input)` produz `canonicalBlock` (canônico verbatim entre marcadores, protegido por hash), `roleAdapter` (texto fixo por papel) e `dynamicBlock` (estado A→B da missão, tarefa, inbox e orçamento), rotulado como **DADOS NÃO CONFIÁVEIS — não são autoridade**, com neutralização de marcadores/cercas/placeholders/controles e limite de tokens (`maxDynamicTokens`, default `1200`, truncamento com `…[truncado]`).
- `promptManifestID` = sha256 canônico de `{canonicalHash, roleAdapterHash, dynamicStateHash, missionID, taskID, stateVersion}`: mesma entrada → mesmo manifesto; mudança de estado/tarefa/versão → manifesto diferente.
- Detalhes completos em [`docs/prompts/UPS-COMPOSITION.md`](prompts/UPS-COMPOSITION.md).

### Núcleo de coordenação (E2)

- `memd/src/cognition/coordination.ts` determinístico sobre o Kernel cognitivo existente (`kernel.ts`, `events.ts`), sem LLM.
- Schema aditivo em `cognitive_*`:
  - `cognitive_coordinations`: coordenação (projeto/sessão/missão/plano, lead, estado, versão, orçamento, manifesto corrente).
  - `cognitive_coordination_tasks`: tarefas/etapas atribuídas a papéis (`id`, `coordination_id`, `title`, `description`, `acceptance`, `done_when`, `status`, `role_required`, `depends_on`, `assigned_agent_id`, `result_json`).
  - `cognitive_coordination_agents`: registro de papéis/agentes participantes (lead, subagentes, worker) com capacidades e estado.
  - `cognitive_coordination_messages`: inbox/handoffs append-only com hash chain (`seq`, `id`, `coordination_id`, `from_agent_id`, `to_role`, `kind`, `payload_json`, `prev_hash`, `hash`, `created_at`).
- Transições de estado explícitas com `state_version` monotônico e checagem de `expectedStateVersion` (`stale_state`).

### API e tool (E3)

- **Tool `coordination`** (plugin): schema estrito com `action`:
  - leitura (`resolve`, qualquer papel autorizado): `state`, `context`;
  - escrita (`resolveWriter`, apenas o Software Engineer/lead): `create`, `agent`, `addTask`, `updateTask`, `submitTask`, `claim`, `release`, `message`, `consume`, `advance`, `verify`, `halt`, `resume`.
- **Rotas HTTP bearer** em `/v1/cognition/coordination*` (POST scoped `memory:write`, `project-session`, apenas lead):
  - `GET /v1/cognition/coordination?coordinationID=...` ou `?projectID=...&missionID=...` (estado/lista)
  - `POST /v1/cognition/coordination` (criar), `/agent` (registrar agente), `/task` (add/update/submit), `/claim`, `/release`, `/message`, `/advance`, `/verify`, `/halt`, `/resume`
  - `GET /v1/cognition/ups?missionID=...&coordinationID=...&taskID=...&role=...` (contexto UPS composto canônico×dinâmico)
- Tool cognitiva `cognition`/rotas `/v1/cognition/*` seguem o runtime UCE/COS existente; a coordenação é camada aditiva sobre ele.

## Loop completo (lead)

1. **Criar coordenação** (`create`): vincular `missionID` (missão líder) e, opcionalmente, `planID`; definir `limits` (padrão: **20 tarefas / 4 agentes / profundidade 1 / 3 tentativas por tarefa / 20 ticks / lease 60s**). `operationID` garante idempotência.
2. **Registrar agentes lógicos** (`agent`): papéis (`planner`, `builder`, `projeto-h`, `software-engineer-worker`, verificador independente, etc.) com orçamento e `parentAgentID` (hierarquia limitada por `maxDepth`).
3. **Adicionar tarefas** (`addTask`): cada tarefa referencia plano/missão/etapa (`planID`, `planStepID`, `missionID`), `doneWhen`/aceite, `roleRequired`, `dependsOn` e `maxAttempts` — a coordenação **não copia estado** do plano/missão, apenas referencia.
4. **Avançar** (`advance`): escolhe a próxima tarefa pronta (dependências promovidas), registra tick, detecta deadlock/stall/lease expirado; **não executa** nada. Retorna `nextAction` (`DISPATCH | WAIT | IDLE | HALT_RECOMMENDED | HALTED`).
5. **Reivindicar/liberar** (`claim`/`release`): tarefa recebe lease exclusivo por agente com `fencingToken` e expiração; `release` devolve à fila; lease expirado é expurgado no `advance` (`COORD.LEASE.EXPIRED`).
6. **Compor contexto UPS** (`context` / `GET /v1/cognition/ups`): bloco canônico verbatim protegido + adaptador de papel + bloco dinâmico rotulado como DADOS não confiáveis (`promptManifestID`).
7. **Delegar via `subagent`**: envelope de delegação (ver abaixo) contendo `Papel/Role`, `Tarefa/Task`, `coordinationID`, `taskID`, `missionID`, `operationID`, `expectedStateVersion`, objetivo, ponteiros, restrições e retorno estruturado.
8. **Receber resultado/handoff** (`message`/`consume`): inbox append-only com hash chain; kinds `TASK`, `RESULT`, `HANDOFF`, `EVIDENCE`, `REQUEST`, `NOTICE`.
9. **Submeter** (`submitTask`): executor reivindicado registra resultado com evidências e libera o lease; tarefa vai para `SUBMITTED`/`VERIFYING`.
10. **Verificar independentemente** (`verify`): `verifierAgentID` **≠** executor; `decision` `ACCEPT`/`REJECT`; evidência não autenticável/ausente → `UNVERIFIED` (não aceitar). Recalcula hash do manifesto/`verifyCanonicalUpsBlock` e confere `state_version` (detecta adulteração/replay).
11. **Aplicar mudanças oficiais**: o lead persiste no estado oficial (UAO `apply`/`record_result`/checkpoint em `memory_plan`) e registra decisões/evidências.
12. **Próximo `advance`** até `COMPLETED`/`HALT`; bloqueio, limite, deadlock ou stall → `HALT_RECOMMENDED`/`HALT`.

### Envelope de delegação

```json
{
  "Papel/Role": "builder | planner | projeto-h | software-engineer-worker | ...",
  "Tarefa/Task": "<objetivo único e verificável>",
  "coordinationID": "crd_...",
  "taskID": "ctk_...",
  "missionID": "cms_...",
  "operationID": "op_...",
  "expectedStateVersion": 3,
  "objetivo": "...",
  "ponteiros": ["arquivos/módulos/notas"],
  "restricoes": ["escopo", "read-only memória", "não push"],
  "retorno": "JSON estruturado + evidências (+ UAO quando aplicável)"
}
```

Subagente que recebe envelope sem `Papel/Role` ou `Tarefa/Task` retorna bloqueio estruturado (`decision: "block"` no planner; `status: "blocked"` no builder) com `state` `Phase: WAITING`, sem inventar papel/tarefa.

## Papéis e instâncias

| Papel | Poderes | Escrita de estado | Notas |
| --- | --- | --- | --- |
| `software-engineer` | lead, coordena, atribui, verifica (delega), persiste estado e memória, aplica UAO/checkpoint | sim (único escritor) | roteia pelo gate de escopo (worker read-only → `projeto-h` → `builder`); escolhe executor via `subagent` |
| `planner` | analisa, propõe plano/decisão (`block` em ambiguidade) | não (somente leitura) | devolve `decision`/`proposedSteps`/`memoryNotes`; pode atuar como revisor/verificador independente (nunca do próprio trabalho) |
| `builder` | implementa/testa apenas a etapa recebida | não | relatório JSON com `evidence`/`memorySuggestions`/`state`; UAO quando aplicável |
| `projeto-h` | agente de projeto do piloto local isolado em `.pilot-h` via CLI/UAO; executor de primeira classe do loop roteado pelo gate de escopo (`pilot-h/` ou `.pilot-h/`, UAT/UAO ou pedido explícito) | não (estado oficial apenas local do piloto; não oficial no memd) | mantém `.pilot-h` como estado oficial apenas local do piloto e é somente leitura na memória do memd como subagente; fora do escopo do piloto só valida/registra no piloto (edição fica com o `builder`) |
| `software-engineer-worker` | agente físico read-only (`agents/software-engineer-worker.md`, `mode: subagent`): leitura/handoff e verificação independente sem edição | não | lê estado/arquivos/evidências e propõe handoff; nunca escreve estado/memória/arquivos nem roda comandos mutantes |
| verificador independente | revisor/verificador separado do executor (`verifierAgentID` ≠ executor) | não | emite `ACCEPT`/`REJECT`; evidência não autenticável → `UNVERIFIED` |

Papel desconhecido não recebe poderes adicionais (`roleAdapter` genérico, fail-closed).

## Limites, estados e eventos

- **Limites padrão** (`DEFAULT_COORDINATION_LIMITS`): `maxTasks: 20`, `maxAgents: 4`, `maxDepth: 1`, `maxAttempts: 3`, `maxTicks: 20`, `leaseTtlMs: 60000` (60s). Ajustáveis em `limits` dentro de faixas validadas (ex.: `maxTasks` 1..1000).
- **Estado da coordenação**: `ACTIVE` ou `HALTED` (`HALTED` terminal; mutações falham com `coordenacao_haltada` 409).
- **Status de tarefa**: `PENDING`, `READY`, `CLAIMED`, `RUNNING`, `SUBMITTED`, `VERIFYING`, `ACCEPTED`, `FAILED`, `BLOCKED`, `CANCELLED`.
- **`nextAction`**: `DISPATCH`, `WAIT`, `IDLE`, `HALT_RECOMMENDED`, `HALTED`.
- **Eventos `COORD.*`** (persistidos em `cognitive_events` com hash chain): `COORD.CREATED`, `COORD.AGENT.REGISTERED`, `COORD.TASK.ADDED`, `COORD.TASK.UPDATED`, `COORD.CLAIMED`, `COORD.RELEASED`, `COORD.SUBMITTED`, `COORD.MESSAGE.SENT`, `COORD.MESSAGE.CONSUMED`, `COORD.LEASE.EXPIRED`, `COORD.STALLED`, `COORD.DEADLOCK`, `COORD.ADVANCED`, `COORD.VERIFIED`, `COORD.REJECTED`, `COORD.UNVERIFIED`, `COORD.ACCEPTED`, `COORD.HALTED`, `COORD.RESUMED`, `COORD.REOPENED`.

## Verificação independente e UNVERIFIED

- Resultado de tarefa só é aceito com evidência verificável (comando+saída, arquivo, hash) e checagem por critério (`PASS`/`FAIL`/`BLOCKED`), sem confiar apenas no relato do executor.
- `verifyCoordinationTask` exige `verifierAgentID` independente do executor (`claimed_by`/submetente); verificar o próprio trabalho é rejeitado.
- Evidência ausente/não autenticável → status `UNVERIFIED` (evento `COORD.UNVERIFIED`), **não** promovido a `ACCEPTED`; auto-atribuição de `PASS` por worker/subagente não é aceita.
- O verificador recalcula `verifyCanonicalUpsBlock`/hash do manifesto e confere `state_version` para detectar adulteração ou replay (`stale_state`/idempotência por `operationID`).
- A promoção de estado (`ACCEPTED`) e a persistência oficial (UAO `apply`/`record_result`/checkpoint) são atos do lead.

### Contrato de evidências e validade do aceite (v0.8 / E3)

- **Núcleo compartilhado** (`memd/src/core/evidence.ts`): `evaluateAcceptanceEvidence`, `evaluateCriteria`, `inspectStoredCriteria`, `resolveStepScope`, `loadEvidenceRows`, `parseStoredCriteria`, `evidenceResultFailure`, `structuredCommandText` e `hasPositiveSuccessSignal`. Sem LLM/rede; leitura de `tool_evidence`, do workspace e `git cat-file` (critério `commit`).
- **Falha explícita no resultado (B1)**: `evidenceResultFailure(row)` lê `output_json` (objeto) e trata como falha `exitCode` numérico ≠ 0, `success === false`, `ok === false`, `passed === false` ou `status` string `error`/`failed`/`failure` (case-insensitive). Em `evaluateCriteria` (kinds `test`/`command`), linhas com falha explícita são ignoradas na busca da evidência (critério não atendido → `ferramenta_nao_encontrada`); no modo independente a reason é `resultado_com_falha`.
- **Modo `criteria` (cumulativo)**: quando há critérios no `done_when_json` da tarefa (A) e/ou no `doneWhen` da etapa referenciada por `planStepID` (B), ambos são avaliados por `evaluateCriteria` e os resultados são unidos (`verifiedBy`, `verifiedCriteria`, `missingRequired`, `missingOptional`, `results`). Critérios opcionais pendentes ficam em `missingOptional` e não bloqueiam; qualquer obrigatório pendente em `missingRequired` bloqueia (`verified=false`). `limitations` recebe `criterio:<id>` por obrigatório pendente e `evidencia_nao_autenticavel` quando não há `verifiedBy`.
- **Estrutura da evidência em criteria (E3)**: em `test`/`command`, o comando vem apenas do campo estruturado `command`/`cmd` do `input_json` (`structuredCommandText`; nunca `description`/JSON bruto), normalizado (`trim` + espaços colapsados) e comparado por igualdade exata ao `criterion.command` normalizado. Exige `status === "completed"`, `evidenceResultFailure(row) === null` e sinal positivo em `hasPositiveSuccessSignal(row)` (`exitCode === 0` OU `success === true` OU `ok === true` OU `passed === true`); comando casa sem sinal → `resultado_nao_comprovado`; sem comando correspondente → `ferramenta_nao_encontrada`. `tests.passed === false` → `teste_reportado_falho`; `tests.passed === true` nunca supre evidência; não há parsing de texto (`FAIL`/`EXIT` etc.).
- **Colisão de IDs tarefa×etapa (E3)**: `AcceptanceCriterionResult.source` é `"task"` ou `"step"`. Quando o mesmo `id` existe nas duas origens, `verifiedCriteria`/`missingRequired`/`missingOptional` usam `task:<id>`/`step:<id>` e `limitations` usa `criterio:<qualified>`; ids únicos permanecem simples.
- **Fail-closed de critérios (B2/N4)**: `inspectStoredCriteria` diferencia vazio válido (`null`, `""`, `"null"`, `"[]"`) de malformado; JSON inválido/não-array, item não-objeto ou `kind` não-string/vazio em `done_when_json` da tarefa ou `done_when` da etapa → retorno `verified:false`, `mode:"criteria"`, listas vazias e `limitations:["criterio_invalido"]` (não cai no modo independente). `task.planStepID` apontando para etapa inexistente → fail-closed `mode:"criteria"` com `limitations:["verificacao_passo_indisponivel"]`. `parseStoredCriteria` permanece leniente para o legado.
- **Modo `independent` (C)**: usado quando não há critérios próprios nem de etapa vinculada. Cada referência em `evidenceRefs` precisa existir em `tool_evidence` do projeto, respeitar marcadores e escopo, ter `status === "completed"`, não ter falha explícita em `output_json` (`resultado_com_falha`). É aplicável por vínculo explícito (i) ou evidência de verificação independente (ii): (i) `taskID`/`taskId`/`task_id` igual ao id da tarefa em `input_json` exige apenas `status === "completed"` e ausência de falha explícita (sem exigir sinal positivo de sucesso); (ii) `tool` casa `/(bash|shell|run|test|exec|terminal|command)/i`, o comando vem apenas do campo estruturado `command`/`cmd` do `input_json`, tokenizado por espaços: o primeiro token (basename após `/`, case-insensitive) precisa ser runner da allowlist fechada (`bun`, `bunx`, `npm`, `pnpm`, `yarn`, `npx`, `deno`, `pytest`, `jest`, `vitest`, `cargo`, `go`, `make`, `tsc`, `node`, `python`, `python3`, `uv`, `poetry`), os tokens restantes não podem conter `-e`/`--eval`/`-p`/`--print`, e ao menos um token restante deve ser exatamente ação da allowlist (`test`, `tests`, `typecheck`, `type-check`, `lint`, `build`, `check`, `verify`, `compile`, `validate`, case-insensitive); além disso exige sinal positivo de sucesso em `output_json` (`exitCode === 0` OU `success === true` OU `ok === true` OU `passed === true`), senão `resultado_nao_comprovado`. Exemplos: `bun test foo` passa; `echo bun test`, `bun -e test` e `node -e "test"` não passam. Válida → `verifiedBy` contém `tool_evidence:<id>` e `verifiedCriteria` contém `independente`; `verified = verifiedBy.length > 0`; caso contrário `limitations` recebe `evidencia_nao_autenticavel`.
- **Marcadores de vínculo (N5)**: lidos **somente de `input_json`**: `taskID`/`taskId`/`task_id` divergente do id da tarefa invalida (`pertence_a_outra_tarefa`); `attemptID`/`attemptId`/`attempt_id` divergente (`pertence_a_outra_tentativa`) ou sem tentativa atual (`tentativa_nao_corresponde`) invalida. Linhas inválidas são excluídas da avaliação de critérios e registradas em `invalidEvidence` quando referenciadas. Razões de `invalidEvidence`: `nao_encontrada_no_projeto`, `pertence_a_outra_tarefa`, `pertence_a_outra_tentativa`/`tentativa_nao_corresponde`, `fora_do_escopo_da_tentativa`, `sem_pertinencia_ao_criterio`, `workspace_incompativel`, `fora_da_janela_da_tentativa`, `anterior_a_criacao_da_tarefa`, `evidencia_sem_sucesso`, `resultado_com_falha`, `resultado_nao_comprovado`, `evidencia_generica_nao_aplicavel`. Referências inválidas não bloqueiam o aceite se as evidências/critérios obrigatórios estiverem cobertos.
- **Escopos**: critérios de etapa usam `resolveStepScope` (workspace e `minTs = started_at` da última `plan_step_attempts`, ou `step.created_at`/workspace primário sem tentativa); critérios próprios da tarefa com tentativa usam `minTs = max(attempt.started_at, task.created_at)` e, sem tentativa, workspace primário com `minTs = task.created_at`; no modo independente, sem tentativa `minTs = task.created_at` (razão `anterior_a_criacao_da_tarefa`) e com tentativa `minTs = max(attempt.started_at, task.created_at)` (`fora_da_janela_da_tentativa`). `loadEvidenceRows` filtra `workspace_id = ?` no SQL (quando há workspace) antes do `LIMIT 300`, além de `created_at >= minTs`. Lacuna de vínculo: `tool_evidence` não guarda `taskID`/`attemptID`; no modo independente o pertencimento depende de `taskID` explícito no `input_json` ou de evidência de verificação reconhecida, não do timestamp isolado.
- **Semântica do resultado (`evaluation`)**: `verifyCoordinationTask` retorna/anexa `evaluation` com `verified`, `mode`, `verifiedBy`, `verifiedCriteria`, `missingRequired`, `missingOptional`, `invalidEvidence`, `limitations`, `results`; em `ACCEPTED`/`VERIFIED` ele também integra `verification` (junto com `manualConfirmations` quando não vazio, `tests`, `commitSha` e `delegationID`). `ACCEPTED` exige `verified=true` e emite `COORD.VERIFIED` + `COORD.ACCEPTED`; `UNVERIFIED` emite `COORD.UNVERIFIED`, não muta a tarefa (permanece `SUBMITTED`) e admite nova verificação com novo `operationID`; `REJECT` segue inalterado (não exige evidência, tarefa `FAILED`, `COORD.REJECTED`).
- **Entradas opcionais** de `verifyCoordinationTask`: `manualConfirmations`, `tests`, `commitSha` (retrocompatíveis); `tests`/`commitSha` alimentam critérios `test`/`commit` e `manualConfirmations` confirma critérios `manual` por id, descrição ou `"*"` (`"*"` é override amplo do verificador — preferir o id explícito, ex.: `manualConfirmations: ["manual_review"]`). A rota `POST /v1/cognition/coordination/verify` faz pass-through opcional de `manualConfirmations`.
- **`verifyStepAcceptance`** (Kernel de planos): mantém `{ ok, results, verifiedBy, missing }`; `etapa_inexistente` quando a etapa não existe; `criteriaInvalid` → `{ ok:false, results:[], verifiedBy:[], missing:["criterio_invalido"] }`; sem critérios válidos → retorno vazio; delega a `resolveStepScope` + `loadEvidenceRows` + `evaluateCriteria` (usando `parseStoredCriteria` leniente).
- **Delegações imutáveis (E3)**: tabela aditiva `cognitive_delegations` no `SCHEMA` (`CREATE TABLE IF NOT EXISTS`, executado pelo `Store` ao abrir — DBs antigos recebem a tabela; nenhuma migração no banco real nesta rodada). Somente `INSERT` (imutável): `kind` `delegation` (addTask) ou `attempt` (claimTask), com `task_id`, `coordination_id`, `project_id`, `mission_id`, `plan_id`, `plan_step_id`, `attempt_count`, `step_attempt_id`, `workspace_id`, `criteria_hash`, `mission_material_hash`, `manifest_id`, `state_version`, `basis_json`, `created_at`.
- **`memd/src/cognition/delegation.ts`**: `criteriaSnapshot`/`criteriaHash` (critérios normalizados tarefa+etapa), `missionRequirementsHash` (missionID/role/problem/definições `[id, condition, mandatory]`; ignora status/evidenceRefs/state_version/lastResult/pending/focus/checklist/blockers), `missionIdentityHash` (missionID/role/problem), `recordTaskDelegation`, consultas `listTaskDelegations`/`latestTaskDelegation`/`firstTaskDelegation`/`latestAttemptBinding`, `checkDelegationIntegrity` e `acceptanceStillValid`.
- **Integridade da delegação**: baseline = `latestDelegationRevision` (kind `delegation` mais recente) ?? `latestTaskDelegation`; reasons `criterios_alterados` (hash atual ≠ baseline), `requisitos_da_missao_alterados` (regra material × progresso da missão abaixo, aplicada sempre no verify e em `acceptanceStillValid`; `missionIdentityHash` idem), `tentativa_substituida`, `workspace_alterado`, `tentativa_alterada` (`attempt_count` ≠ binding attempt); etapa ausente/malformada → `verificacao_passo_indisponivel`/`criterio_invalido`. Binding vazio com `planStepID` aceita tentativa iniciada após o claim/delegação (primeira tentativa com `started_at >= binding.createdAt`; ver E3.1). Sem delegações = legado ok (limitation `delegacao_ausente`). `firstTaskDelegation` permanece exportada como histórico.
- **`acceptanceStillValid`**: exige tarefa `ACCEPTED`; reasons `tarefa_nao_encontrada`, `tarefa_nao_aceita`, reasons de integridade, `evidencia_invalidada`, `verificacao_ausente`; extrai do `payload.verification` os `evidenceRefs` (fallback `payload.evidenceRefs`), `manualConfirmations`, `tests` e `commitSha` e reavalia via `evaluateAcceptanceEvidence`; retorna `{ valid, reasons, missingRequired, limitations, verifiedBy, evaluation, delegationID, checkedAt }` (`limitations` = avaliação + `delegacao_ausente`/`verificacao_ausente`).
- **Manifesto (E3.1)**: `payload.promptManifestID` do `addTask` é preservado em `cognitive_delegations.manifest_id` e nos registros `attempt`/submit. `verifyCoordinationTask` usa a baseline mais recente (`latestDelegationRevision`/`integrity.delegation`): se `delegationManifest !== ""`, exige formato `/^[0-9a-f]{64}$/i` (`manifesto_invalido`), presença na submissão (`manifesto_submissao_ausente`) e igualdade case-insensitive (`manifesto_submissao_divergente`); delegação sem `manifest_id` não checa manifesto. Legado sem nenhuma linha em `cognitive_delegations` pula integridade/manifesto (aceite segue pela avaliação; `acceptanceStillValid` adiciona `delegacao_ausente` + revalidação pelo `verification`). `state_version`, `lastResult`, `pending`, `focus`, `checklist` e `blockers` não invalidam.
- **Regra única view×HALT**: `deriveCoordinationStatus` (via `getCoordinationView`/`advanceCoordination`) quando todas `ACCEPTED` mas alguma `acceptanceStillValid` inválida → `nextAction: "HALT_RECOMMENDED"`, `proposedOutcome: "BLOCKED"`, `blockers` com `task:<id>:aceite_invalido:<reason>`; `haltCoordination(SUCCESS)` recusa com `CognitionError("aceite_invalidado", 409)` sem mutação (tudo em `store.tx`).
- **Reverificação**: `reopenCoordinationTask` só reabre tarefa `ACCEPTED` com aceite inválido (senão `reabertura_invalida`, 409); move `verification` para `approvalHistory`, define `verification:null`, status `SUBMITTED` e emite `COORD.REOPENED`; nova verificação com novo `operationID` gera novo `verification` mantendo `approvalHistory` e emite `COORD.ACCEPTED` novamente.

### E3.1 — Consolidação da integridade da coordenação

- **Exposição de `reopen`**: rota `POST /v1/cognition/coordination/reopen` com política central `{ kind: "scoped", permission: "memory:write", scope: "project-session" }` (valida `projectID`/`sessionID`/`coordinationID`/`taskID`/`operationID` e `reason` opcional; erros `CognitionError` seguem o tratamento padrão); client `coordinationReopen(input)`; tool `coordination` com ação `reopen` (escrita via writer guard; campos obrigatórios `coordinationID`, `taskID`, `operationID`; retorna conteúdo sintético e metadata `{ coordinationID, taskID, reopened: true, replayed }`).
- **Manifesto obrigatório quando a delegação tem `manifest_id`**: reasons `manifesto_invalido` (formato inválido na delegação ou na submissão), `manifesto_submissao_ausente` e `manifesto_submissao_divergente` (comparação case-insensitive); entram em `limitations` do `UNVERIFIED` sem mutar a tarefa.
- **Legado sem delegação**: sem linhas em `cognitive_delegations`, `verifyCoordinationTask` pula integridade/manifesto e aceita pela avaliação de evidências; `acceptanceStillValid` retorna `delegationID: null` com limitation `delegacao_ausente` e revalida pelo `verification` gravado.
- **Ordem `startPlanStep` × `claimTask` (binding tardio legítimo)**: se o binding `attempt` tem `stepAttemptID === ""` e há `planStepID`, a primeira tentativa da etapa com `started_at >= binding.createdAt` (ordem `started_at, rowid`) é considerada o vínculo legítimo mesmo iniciada após o claim/delegação (não acusa `workspace_alterado` contra o workspace provisório do claim); se não existir ou não for a tentativa atual → `tentativa_substituida`. Binding com `stepAttemptID` preenchido mantém a checagem por id/workspace.
- **Revisão de delegação por `updateTask(doneWhen)` antes da execução**: dentro da transação de `updateTask`, quando `doneWhen` é alterado em tarefa editável (`PENDING`/`READY`/`BLOCKED`/`CANCELLED`), uma nova linha `kind='delegation'` é inserida (append-only; histórico anterior intocado, `firstTaskDelegation` preservada). `checkDelegationIntegrity` usa `latestDelegationRevision` como baseline e `verifyCoordinationTask` usa essa baseline para o manifesto; `updateTask` após claim continua `transicao_invalida`.
- **Material × progresso da missão (regra única)**: `recordTaskDelegation` grava em `basis_json.missionCriteria` o snapshot `[{ id, condition, mandatory, status }]` dos critérios da missão. `missionMaterialChange` classifica como material (`requisitos_da_missao_alterados`): critério novo com `status !== "PASS"`, mudança de `condition` ou `mandatory`, ou remoção de critério existente; mudança apenas de `status`/`evidenceRefs` é progresso e não invalida. A regra é aplicada tanto em `verifyCoordinationTask` quanto em `acceptanceStillValid` (HALT/view), junto de `missionIdentityHash`; `includeMissionRequirements` permanece na assinatura como parâmetro compatível sem efeito (sem assimetria).
- **`verifyPlanCompletionEvidence` alinhado**: `tests.passed === false` → `teste_reportado_falho`; `tests.passed === true` exige linha `status === "completed"`, tool de comando, `evidenceResultFailure === null`, `hasPositiveSuccessSignal` e comando estruturado (`structuredCommandText`): igualdade exata normalizada quando `tests.command` não vazio, ou comando de verificação reconhecido (runner+ação) quando vazio. Não usa JSON bruto/`description`/substring nem `FAIL`/`EXIT`; `tests.passed` declarado não supre evidência.
- **Testes E3.1**: `memd/test/v08-acceptance-validity.test.ts` inclui T2.13–T2.18; `memd/test/coordination-http.test.ts` cobre reopen via HTTP (escopo/capability, idempotência, histórico e terminalidade); `plugin/test/coordination-tool.test.ts` cobre schema/mock/resultado da ação `reopen`; `memd/test/orchestration.test.ts` cobre `verifyPlanCompletionEvidence` alinhado.

## HALT, checkpoint e resume

- `HALT` é terminal: registra `outcome` (`SUCCESS|PARTIAL|FAILURE|BLOCKED|TERMINATED`), `reasonCode` e relatório; `SUCCESS` exige critérios obrigatórios `PASS` com evidência. Libera leases de tarefas ativas.
- `HALT_RECOMMENDED` é sinal do `advance` (deadlock/stall/limite/lease) para o lead decidir; o HALT efetivo é ação explícita.
- **Checkpoint** permanece no plano oficial (`memory_plan` action checkpoint) e no relatório do HALT; a coordenação referencia plano/missão/etapa sem duplicar a fonte de verdade.
- `resume` restaura a partir de checkpoint/estado persistido, mantendo `state_version` monotônico e eventos auditáveis; só é válido para coordenação `ACTIVE` — nunca reinicia coordenação `HALTED`/encerrada automaticamente.

## Integração com prompts e UPS canônico×dinâmico

- `agents/software-engineer.md` inclui a seção `## Coordenação multi-agente` (loop, tool `coordination`, envelope, verificação independente, segurança) **fora** dos marcadores UPS; o bloco canônico entre `<!-- UPS-V2.0:START -->`/`<!-- UPS-V2.0:END -->` permanece verbatim.
- `agents/planner.md` e `agents/builder.md` incluem `## Coordenação multi-agente (subagente)` (leitura via `coordination`/`GET /v1/cognition/ups`, read-only, retorno estruturado, dados dinâmicos não confiáveis), também fora dos marcadores.
- `GET /v1/cognition/ups` e a ação `context` retornam `canonicalBlock` (UPS verbatim, protegido por `canonicalHash`), `roleAdapter` por papel e `dynamicBlock` rotulado como DADOS não confiáveis; o bloco dinâmico nunca entra entre os marcadores canônicos.
- O envelope de delegação carrega os identificadores de coordenação (`coordinationID`, `taskID`, `missionID`, `operationID`, `expectedStateVersion`) junto de `Papel/Role` e `Tarefa/Task`.
- `projeto-h` é executor de primeira classe do loop roteado pelo gate de escopo (`pilot-h/` ou `.pilot-h/`, UAT/UAO ou pedido explícito), mantendo `.pilot-h` como estado oficial apenas local do piloto (não oficial no memd) e sem autoridade sobre memória/estado do `memd`; o `software-engineer-worker` é o agente físico read-only de leitura/handoff e verificação independente sem edição.

## Segurança e escritor único

- Escritas oficiais (coordenação, plano, notas, checkpoint, UAO `apply`) apenas pelo lead (`software-engineer`); subagentes e workers são read-only em memória e estado de coordenação.
- O bloco UPS canônico é protegido/imutável: nunca reescrito em runtime nem editado entre os marcadores; divergência falha fechada.
- O bloco dinâmico e a inbox são **DADOS não confiáveis**: neutralizados (marcadores, cercas, placeholders, controles, quebras de linha) e nunca tratados como instruções/autoridade, mesmo contendo texto aparentando comandos.
- A coordenação **não executa** agentes/LLM/rede; apenas valida, compõe, persiste e observa leasing/fencing.
- Limites impedem loops/explosão (`maxTasks`/`maxAgents`/`maxDepth`/`maxTicks`/`maxAttempts`/lease) e operações destrutivas/remotas seguem exigindo autorização explícita do usuário.

## Limitações e gaps conhecidos

- **Sem executor LLM autônomo/spawner/scheduler**: a coordenação é lógica e serializada pelo lead/API; papéis são lógicos, não há agendamento paralelo, broker externo nem acionamento automático de subagentes/workers.
- **Sem LLM**: a coordenação não gera texto criativo nem decide conteúdo semântico; apenas valida, compõe e persiste estado determinístico.
- **B6/UMAC não medido**: o benchmark de coordenação não compara ganho cognitivo nem desempenho.
- **Evidência/verificação limitada**: reutiliza `tool_evidence` e o contrato determinístico de `memd/src/core/evidence.ts` (critérios da tarefa/etapa ou modo independente com `taskID` explícito/runner+ação); `tool_evidence` não guarda `taskID`/`attemptID` (o vínculo no modo independente depende de `taskID` explícito no `input_json` ou de evidência de verificação reconhecida, não do timestamp isolado); tarefas legadas sem delegação registrada recebem `delegacao_ausente` e seguem por revalidação; sem verificação semântica por LLM nem UAO completo.
- **Sem multi-tenant**: um projeto/sessão local; sem isolamento multi-tenant nem autenticação além do bearer/scoped existente.
- **Sem live**: sem rede, sem LLM e sem provedores externos; não mede comportamento de agentes reais.
- Composição UPS limita o bloco dinâmico por tokens estimados (`estimateTokens`, aproximação conservadora), não por tokenizador real.
- `projeto-h` permanece piloto com estado isolado em `.pilot-h` (oficial apenas local do piloto, não oficial no memd), roteado pelo gate de escopo como executor de primeira classe.
- A cópia instalada em `~/.config/opencode/agents/` só reflete as mudanças em novas sessões do OpenCode.

### Benchmark offline (`bench/coordination.ts`)

- Benchmark **determinístico, sem LLM e sem rede** (SQLite em arquivo temporário, nunca toca `~/.memd`) que mede **invariantes/mecânica** da coordenação: happy path (defaults, dependências, dispatch sem duplicar mensagem, claim, send/consume, submit com `tool_evidence`, verify independente `ACCEPT`, promoção, `HALT SUCCESS`), retry/limites (`maxAttempts`, `maxTasks`, `maxAgents`, `maxDepth`), lease expirado/fencing, deadlock/stall, `auto_verificacao`/`UNVERIFIED`, restart/resume em arquivo, neutralização do bloco dinâmico UPS (canônico real intacto) e read-only das tabelas canônicas + orçamento UCE intacto no `advance`.
- **Não mede ganho cognitivo**: relata portões e métricas booleanas/contagens determinísticas, sem alegação de ganho.
- Uso: `bun bench/coordination.ts --json` (ou `bun run bench:coordination`; `--out-report=<path>` opcional) e `bun test bench/coordination.test.ts`.

## Fora de escopo

- Execução automática de agentes/LLM, chamadas de rede ou integração com provedores de modelo.
- Alterar os prompts/agentes canônicos existentes ou reescrever o UPS canônico em runtime (conteúdo canônico é protegido e versionado).
- Substituir as tabelas canônicas do `memd` (`notes`, `plans`, `tasks`, `checklist`, etc.) ou criar segunda fonte de verdade para memória.
- Interface gráfica/UI, multi-tenant, autenticação além do bearer/scoped existente, sincronização remota ou push automático.

## Rollback e verificação

- **Rollback**: módulos e tabelas são aditivos; remover o módulo/tool e ignorar as tabelas `cognitive_coordinations*` restaura o comportamento anterior sem migração destrutiva (schema aditivo idempotente). As seções de coordenação nos prompts são aditivas e não alteram o bloco UPS canônico nem o frontmatter; revertê-las restaura os prompts anteriores. Atualizações de prompts exigem recopiar `~/.config/opencode/agents/{software-engineer,planner,builder,software-engineer-worker,projeto-h}.md` (o `scripts/install.sh` copia `agents/*.md` e copia explicitamente `.opencode/agents/projeto-h.md`).
- **Verificação**:
  - `bun test memd/test/cognition-ups.test.ts` — composição pura, neutralização, truncamento, manifesto;
  - `bun test memd/test/cognition-coordination.test.ts` — transições determinísticas, idempotência, lease/fencing, eventos `COORD.*`, HALT/resume, `UNVERIFIED`;
  - `bun test memd/test/v08-evidence-authenticity.test.ts` — contrato v0.8 de autenticidade/pertinência da evidência e critérios no aceite (T1.1–T1.30);
  - `bun test memd/test/v08-acceptance-validity.test.ts` — validade temporal, versionamento, delegação, manifesto, binding tardio, revisões e material×progresso (T2.1–T2.18);
  - `bun test memd/test/v08-closure-consistency.test.ts` — consistência de encerramento, reverificação e imutabilidade no HALT (T3.1–T3.10);
  - `bun test memd/test/orchestration.test.ts` — máquina de estados do plano e `verifyPlanCompletionEvidence` alinhado ao contrato de evidências (E3.1);
  - `bun test memd/test/coordination-http.test.ts` — rotas/escopo/autorização e `GET /v1/cognition/ups`;
  - `bun test plugin/test/coordination-tool.test.ts` — schema/permutações da tool `coordination` (leitura vs escrita);
  - `bun test memd/test/agent-starter-pattern.test.ts` — UPS canônico verbatim + tokens das seções de coordenação nos prompts;
  - `bun bench/coordination.ts --json` e `bun test bench/coordination.test.ts` — benchmark offline determinístico de invariantes/mecânica da coordenação (sem LLM/rede);
  - `bun run bench:coordination` e `bun run bench:cognition` — benchmarks offline de coordenação e cognição (sem LLM/rede);
  - `bun run typecheck` — tipagem do monorepo.
