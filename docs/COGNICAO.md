# Cognição (UCE/COS + memd)

> Camada cognitiva **aditiva** do `memd` (v0.5.0), resultante da fusão do **Universal Cognitive Engine (UCE)** e do **Cognitive Operating System (COS)** do Projeto H sobre o `memd`.

Princípio central: **a UCE propõe, o Kernel valida e aplica, e os módulos canônicos do `memd` continuam sendo os donos do estado** (`notes`, `plans`, `plan_steps`, `tasks`, `checklist`, `episodes`, `whiteboard`, `strategies`, `attention_*`, ledger). A camada cognitiva não cria uma segunda fonte de verdade para esses dados: ela lê o estado real, versiona o estado oficial da missão (`cognitive_missions`) e registra trilha auditável (`cognitive_cycles`, `cognitive_events`, `cognitive_operations`, `cognitive_checkpoints`).

## Arquitetura

```
shared/uao.ts                  contrato UAO v1.0 puro (validateUao SV01–SV10) — reexportado por pilot-h/src/uao.ts
memd/src/cognition/
  types.ts                     tipos, estados, orçamento padrão (20/20), CognitionError + mapa de status HTTP
  events.ts                    log append-only com hash-chain (canonicalJson/sha256)
  kernel.ts                    missão, state_version, lease/fencing, orçamento, idempotência, HALT, checkpoints
  cos.ts                       missões, workspace derivado, resolução UCA, catálogo de serviços, contrato
  uao-adapter.ts               missão <-> OfficialState; apply de envelope UAO via Kernel
  uce.ts                       ciclo cognitivo determinístico UCE/UCO (read-only nas tabelas canônicas)
memd/src/db.ts                 schema aditivo cognitive_* (nenhuma tabela existente é alterada)
memd/src/http.ts               rotas /v1/cognition/* + POST_ROUTE_POLICY
```

### Schema aditivo (`memd/src/db.ts`)

Apenas tabelas novas `cognitive_*`; bancos legados recebem `ALTER TABLE` idempotente para `evidence_json`, `knowledge_json` e `last_result` em `cognitive_missions`.

| Tabela | Campos principais |
| --- | --- |
| `cognitive_missions` | `id` (`cms_...`), `project_id`, `session_id`, `workspace_id`, `agent_id`, `role`, `problem`, `plan_id`, `state` (`ACTIVE`/`SUSPENDED`/`HALTED`), `halt_outcome`, `halt_report_json`, `state_version`, `focus_json`, `criteria_json`, `checklist_json`, `pending_json`, `blockers_json`, `next_b_json`, `evidence_json`, `knowledge_json`, `last_result`, `created_at`, `updated_at`, `halted_at` |
| `cognitive_cycles` | `id` (`cyc_...`), `mission_id`, `project_id`, `cycle_number`, `operation_id`, `state_version_before/after`, `observation_json`, `focus_json`, `processing_json`, `interpretation_json`, `evaluation_json`, `adaptation_json`, `decision_json`, `control_recommendation`, `created_at`; `UNIQUE(mission_id, operation_id)` |
| `cognitive_events` | `seq` (AUTOINCREMENT), `id` (`cev_...`), `project_id`, `mission_id`, `cycle_id`, `type`, `actor`, `payload_json`, `prev_hash`, `hash`, `created_at` |
| `cognitive_operations` | `mission_id`, `operation_id` (PK composta), `request_hash`, `response_json`, `created_at` |
| `cognitive_leases` | `resource_id` (PK = `mission_id`), `project_id`, `owner_session_id`, `fencing_token`, `expires_at`, `updated_at` |
| `cognitive_checkpoints` | `id` (`ccp_...`), `mission_id`, `cycle_id`, `state_version`, `kind`, `payload_json`, `hash`, `created_at` |
| `cognitive_budgets` | `mission_id` (PK), `max_cycles`, `max_applications`, `cycles_used`, `applications_used`, `updated_at` |

## Kernel determinístico (`kernel.ts`)

- **Missão**: `createCognitiveMission` grava estado inicial `ACTIVE` com `state_version = 0`, orçamento e evento `KERNEL.MISSION.CREATED`. Missão `HALTED` é imutável (`mission_halted`, 409).
- **HALT terminal**: `haltCognitiveMission` aceita `outcome` em `SUCCESS|PARTIAL|FAILURE|BLOCKED|TERMINATED` e `reasonCode` obrigatório. `HALTED` é terminal (nova tentativa → `missao_ja_haltada`, 409). `SUCCESS` exige que **todos os critérios obrigatórios** (`mandatory !== false`) estejam `PASS` com ao menos uma referência em `evidenceRefs` (`criterio_obrigatorio_pendente`, 409).
- **Leases/fencing monotônico**: `acquireCognitiveLease` renova para o mesmo dono ou faz takeover de lease expirado, **sempre incrementando** `fencing_token`; outra sessão ativa → `lease_held_by_other_session`/`lease_fenced` (409). `releaseCognitiveLease` grava **tombstone** (`expires_at = 0`) preservando o token para que o próximo acquire continue a sequência monotônica. `verifyCognitiveLease` checa projeto, expiração, dono e token.
- **Orçamento**: `maxCycles`/`maxApplications` padrão **20/20**; em `POST /v1/cognition/mission` o `budget` aceita inteiros **1..20** (fora disso → `entrada_invalida`, 400). Consumo atômico por ciclo/aplicação; esgotar gera evento `KERNEL.BUDGET.EXHAUSTED` e `budget_exhausted` (429).
- **Idempotência**: `runIdempotentOperation` indexa por `(mission_id, operation_id)` com `request_hash` canônico. Mesmo request → devolve a resposta persistida com `replayed: true` sem reexecutar; request diferente com o mesmo `operation_id` → `operation_id_conflict` (409).
- **`stale_state` (409)**: `assertStateVersion` compara `expectedStateVersion` com `state_version` atual; divergência → 409.
- **Eventos hash-chain**: `appendCognitiveEvent` encadeia `prev_hash` (último `seq` global; `"genesis"` no primeiro) e `hash = sha256(campos canônicos)`; `verifyCognitiveEventChain` recalcula a cadeia e reporta a primeira quebra.
- **Checkpoints**: `createCognitiveCheckpoint` grava `kind`, `payload`, `state_version` e `hash` canônico, com evento `KERNEL.CHECKPOINT`.

### Mapeamento de erros HTTP (`CognitionError`)

| Código | HTTP |
| --- | --- |
| `entrada_invalida`, `halt_invalido`, `uca_invalido`, `uca_tipo_nao_suportado` | 400 |
| `missao_nao_encontrada`, `plano_inexistente`, `uca_nao_encontrado`, `checkpoint_nao_encontrado` | 404 |
| `stale_state`, `operation_id_conflict`, `lease_fenced`, `lease_held_by_other_session`, `mission_halted`, `criterio_obrigatorio_pendente`, `missao_ja_haltada` | 409 |
| `uao_invalido` | 422 (com `details.issues`) |
| `budget_exhausted` | 429 |

Respostas de erro: `{ error: <code>, details? }`. Rotas sem bearer → 401; POST scoped sem capability válida/permissão → 403.

## COS (`cos.ts`)

- **Missões** vinculadas opcionalmente a `plan_id` (validado em `plans`; ausente → 404 `plano_inexistente`), com `workspace_id` **derivado** de `project_workspaces`/sessão (`ws_<projectID>` como fallback). Não existe tabela paralela de workspace/missão; tudo é derivado de `projects`/`sessions`/`plans`/`cognitive_*`. Sessão de outro projeto é rejeitada.
- **UCA** (`resolveUcaAddress`), endereçamento determinístico sem query/fragmento, sem `..`/segmentos proibidos:
  - `cos://<projectID>/mission/<missionID>` → `kind: mission`
  - `cos://<projectID>/mission/<missionID>/focus` → `kind: focus` (foco oficial da missão)
  - `cos://<projectID>/mission/<missionID>/workspace` → `kind: workspace` (workspace derivado)
  - `cos://<projectID>/mission/<missionID>/task/<taskID>` → `kind: task` (etapa do plano da missão ou tarefa do projeto)
  - Erros: `uca_invalido` (400), `uca_tipo_nao_suportado` (400), `uca_nao_encontrado` (404).
- **Serviços** com estado honesto (`available`/`partial`): `mission`, `memory` (partial), `knowledge`, `focus`, `context`, `resource`, `budget`, `event`, `recovery`, `monitoring` (partial), `governance` (partial).
- **Contrato**: `GET /v1/cognition/contract` (bearer) devolve `contractVersion` (`"1.0"`), `protocol`, `operations`, `events`, `permissions` (`["memory:write"]`), `services`, `guarantees` e `outOfScope`.

## UCE/UCO — ciclo cognitivo (`uce.ts`)

Loop determinístico (sem LLM) sobre o estado real do `memd`:

`OBSERVE → FOCUS → PROCESS → INTERPRET → EVALUATE → ADAPT → DECIDE`

- **Eventos**: `UCO.OPEN` → `UCE.OBSERVE` → `UCE.FOCUS` → `UCE.PROCESS` → `UCE.INTERPRET` → `UCE.EVALUATE` → `UCE.ADAPT` → `UCE.DECIDE` → `UCO.COMPLETED`, todos no log `cognitive_events` (o `UCO.OPEN` é emitido após persistir o ciclo, com `stateVersionBefore/After`).
- **Decisão determinística**: `recommendation` em `CONTINUE`, `WAIT` ou `HALT_RECOMMENDED` (com `proposedOutcome` `BLOCKED` quando há bloqueio ou `SUCCESS` quando todos os critérios obrigatórios estão `PASS` com evidência e sem pendências). O ciclo **não** executa HALT nem altera o estado oficial: apenas recomenda.
- **Read-only nas tabelas canônicas**: a observação usa apenas `SELECT`/funções puras (`getPlan`/`currentPlan`/`getPlanRun`, `activeChecklist`, `getBoard`, `recommendStrategies`, `buildMetacognitionReport`, `retrieveMultiRag` opcional, e leitura direta de `attention_*`/`ledger_events`). Evita chamar `getAttentionState`/`listAttentionCandidates`/`nextPlanStep`, que escrevem via `ensureAttentionState`/`ensurePlanRun`. O ciclo grava somente em `cognitive_cycles`, `cognitive_events`, `cognitive_budgets`, `cognitive_operations` e `state_version` da missão.
- **Idempotência**: `POST /v1/cognition/cycle` exige `operationID`; replay devolve o resultado com `replayed: true`.
- **`includeRag`**: opcional, **padrão `false`**; quando `true`, inclui observação Multi-RAG (erros são isolados e viram `rag: null`).
- **Observação**: inclui missão (critérios/pendências/blockers/foco), plano (contagens, etapa atual/pronta/bloqueada, run), atenção, checklist, whiteboard, estratégias recomendadas, metacognição, ledger recente e RAG opcional. Textos são sanitizados (`redact`, limites de tamanho).

## UAO (`uao-adapter.ts` + `shared/uao.ts`)

- **Contrato puro** `shared/uao.ts`: tipos do estado oficial, envelope v1.0 e `validateUao` com regras **SV01–SV10** (SV11–SV14 permanecem em `not_checked`). É reexportado por `pilot-h/src/uao.ts`, garantindo paridade entre piloto e `memd`.
- **Apply somente via Kernel**: `POST /v1/cognition/apply` valida `header.operation_id`/`header.expected_state_version` contra a requisição, aplica `validateUao(envelope, officialState)` e roda dentro de `runIdempotentOperation` (idempotência + `operation_id_conflict`), com `assertStateVersion` (`stale_state`) e consumo de orçamento de aplicação. Atualiza `evidence_json` (dedupe por id), critérios via checks `EXECUTED` `PASS/FAIL`, `checklist`, `pending`, `blockers`, `focus`, `last_result` e incrementa `state_version`; emite `UCE.APPLY`.
- **`memory_candidates`**: persistidos **somente** em `cognitive_missions.knowledge_json`, com `origin = "uao_memory_candidate:<operationID>"`, e evento `UCE.MEMORY.CANDIDATE`. **Nunca altera `notes`** nem confirma memória automaticamente; promoção para nota canônica exige ação explícita fora do apply.
- **HALT**: o envelope pode propor `control.halt` (validado por SV02/SV09/SV10), mas o encerramento efetivo ocorre apenas via `POST /v1/cognition/halt` (terminal). `SUCCESS` continua exigindo critérios obrigatórios `PASS` com evidência no estado oficial da missão.

## API HTTP (`memd/src/http.ts`)

Todas as rotas exigem bearer token. As rotas `POST` são `scoped` com `permission: "memory:write"` e `scope: "project-session"` (capability emitida para sessão+projeto; somente Software Engineer primário).

| Método | Rota | Corpo/Query | Resposta principal |
| --- | --- | --- | --- |
| GET | `/v1/cognition/missions` | `?projectID=` | `{ projectID, missions }` |
| GET | `/v1/cognition/state` | `?missionID=&projectID=` | `{ ...view, mission, budget, officialState, checkpoint }` |
| GET | `/v1/cognition/events` | `?missionID=&projectID=&afterSeq=&limit=` | `{ events, chain }` |
| GET | `/v1/cognition/uca` | `?address=` | `{ ok: true, kind, projectID, ... }` |
| GET | `/v1/cognition/contract` | — | `{ contractVersion, services, ... }` |
| POST | `/v1/cognition/mission` | `{ projectID, sessionID, role, problem, agentId?, planID?, criteria?, checklist?, focus?, budget? }` | view da missão + `mission`/`budget`/`officialState` |
| POST | `/v1/cognition/cycle` | `{ projectID, sessionID, missionID, operationID, actor?, includeRag? }` | `{ cycleID, cycleNumber, cycle, mission, stateVersion, decision, recommendation, events, budget, replayed? }` |
| POST | `/v1/cognition/apply` | `{ projectID, sessionID, missionID, operationID, expectedStateVersion, envelope }` | view + `stateVersion`, `counts`, `replayed` |
| POST | `/v1/cognition/checkpoint` | `{ projectID, sessionID, missionID, operationID, kind, payload, expectedStateVersion? }` | `{ checkpoint, replayed }` |
| POST | `/v1/cognition/resume` | `{ projectID, sessionID, missionID, operationID, checkpointID? }` | `{ mission, checkpoint, events, replayed }` |
| POST | `/v1/cognition/lease` | `{ projectID, sessionID, missionID, ttlMs? }` | `{ ok: true, lease }` (renova) |
| POST | `/v1/cognition/release` | `{ projectID, sessionID, missionID }` | `{ ok: true, released }` |
| POST | `/v1/cognition/halt` | `{ projectID, sessionID, missionID, operationID, outcome, reasonCode, report? }` | `{ mission, halt, replayed }` |

As operações mutáveis (`cycle`, `apply`, `checkpoint`, `resume`, `halt`) exigem lease da missão (`ensureMissionLease`, adquirido automaticamente se livre para a sessão; outra sessão ativa → `lease_fenced`). `lease` explícito renova o TTL (padrão 60s); `release` grava tombstone.

## Tool `cognition` no plugin

Registrada em `plugin/src/tools.ts` (e métodos tipados em `plugin/src/client.ts`).

- **Schema estrito**: `additionalProperties: false`, `required: ["action"]`, ações:
  `status`, `missions`, `state`, `events`, `uca`, `contract`, `create`, `cycle`, `apply`, `checkpoint`, `resume`, `lease`, `release`, `halt`.
- **Gating**:
  - Leitura (`status`, `missions`, `state`, `events`, `uca`, `contract`) via `resolve`: qualquer agente/sessão com projeto identificado.
  - Escrita (`create`, `cycle`, `apply`, `checkpoint`, `resume`, `lease`, `release`, `halt`) via `resolveWriter`: somente Software Engineer primário (sem `parentID`) com capability `memory:write` emitida para sessão+projeto. Subagente/outro agente recebe mensagem de bloqueio citando "Software Engineer".
  - Toda chamada de escrita envia `projectID: guard.project.id` e `sessionID: String(context.sessionID)`.
- **Validações amigáveis**: entradas ausentes/inválidas retornam `{ content: "Informe ..." }` sem lançar exceção. Em `apply`, `envelope` pode ser objeto ou string JSON (parse defensivo); `operationID` e `expectedStateVersion` podem ser omitidos se presentes em `envelope.header.operation_id` / `envelope.header.expected_state_version`.
- **Formatação**: saída em linhas curtas legíveis por máquina/consumo (missão/versão/estado/orçamento/critérios, recomendação do ciclo, contagens do apply, eventos `[seq] type (actor)`, UCA `kind`, lease/fencing, HALT outcome). Respostas inesperadas são tratadas com `record`/`array`; o `status` tolera falha individual de contrato ou missões com mensagem clara.

Exemplos:

```jsonc
// status (leitura): contrato + contagem de missões
{ "action": "status" }

// criar missão (Software Engineer primário)
{
  "action": "create",
  "role": "software-engineer",
  "problem": "Implementar etapa E4",
  "planID": "plan_525802bea1994b989618",
  "criteria": [{ "id": "c1", "condition": "testes do plugin passam" }],
  "budget": { "maxCycles": 10, "maxApplications": 10 }
}

// rodar ciclo determinístico
{ "action": "cycle", "missionID": "cms_...", "operationID": "op_cycle_1" }

// aplicar envelope UAO (operationID/expectedStateVersion podem vir do header)
{ "action": "apply", "missionID": "cms_...", "envelope": { "header": { "operation_id": "op_a1", "expected_state_version": 1 } } }

// eventos, UCA e estado
{ "action": "events", "missionID": "cms_...", "afterSeq": 0, "limit": 50 }
{ "action": "uca", "address": "cos://prj_.../mission/cms_..." }
{ "action": "state", "missionID": "cms_..." }

// encerrar (terminal; SUCCESS exige critérios obrigatórios PASS com evidência)
{ "action": "halt", "missionID": "cms_...", "operationID": "op_halt", "outcome": "SUCCESS", "reasonCode": "criteria_ok" }
```

## Garantias e fora de escopo

**Garantias**
- `state_version` monotônico e verificado em cada `apply`/`checkpoint`.
- `apply` de envelope UAO idempotente por `(mission_id, operation_id)`, com conflito 409 em request divergente.
- Candidatos de memória ficam apenas em `knowledge_json` (origin `uao_memory_candidate:<operationID>`) e evento `UCE.MEMORY.CANDIDATE`; nunca confirmam `notes`.
- `HALT` é terminal; `SUCCESS` exige critérios obrigatórios `PASS` com evidência.
- Eventos cognitivos são append-only com hash-chain verificável.
- Ciclo UCE/UCO é determinístico (sem LLM) e read-only sobre tabelas canônicas.
- Rotas de escrita exigem capability scoped `project-session` com `memory:write`; tool bloqueia subagentes/outros agentes.

**Fora de escopo (nesta versão)**
- Implementação completa dos 18 serviços COS (o catálogo declara estados honestos `available`/`partial`).
- Daemons dedicados, spawner recursivo de agentes e GUI.
- LLM dentro do ciclo cognitivo.
- Autopromoção de `memory_candidates` para notas canônicas.
- Multiagente/UMAC e desacoplamento do OpenCode.
- Calibração/closed-loop de pesos ou decisões.

**Rollback**
- Reverter os arquivos de código (`memd/src/cognition/*`, rotas em `memd/src/http.ts`, `shared/uao.ts`, tool/Client no plugin, docs). As tabelas `cognitive_*` são inertes sem código/rotas e não alteram tabelas canônicas; podem ser removidas manualmente se necessário.

## Verificação

```sh
bun test memd/test/cognition-kernel.test.ts
bun test memd/test/cognition-uao-parity.test.ts
bun test memd/test/cognition-http.test.ts
bun test memd/test/cognition-uce.test.ts
bun test plugin
bun test
bun run typecheck
```

Testes do plugin relevantes: `plugin/test/cognition-tool.test.ts` (schema, gating de leitura/escrita, validações, payloads e queries) e `plugin/test/plugin.test.ts` (lista de tools registradas inclui `cognition`).
