# AFM — Auditoria E8.0 e Rodada A (atomicidade, FSM, elegibilidade e memória de trabalho)

Documento de diagnóstico e registro da Rodada A da E8 (`memd/src/core/attention.ts`), complementando [ATENCAO-FSM.md](ATENCAO-FSM.md), [ATENCAO.md](ATENCAO.md) e [ATENCAO-NEURAL.md](ATENCAO-NEURAL.md). A Rodada B (E8.5–E8.8, T8.23/24/31–36, schema/FKs, observabilidade e benchmarks finais) permanece pendente.

## 1. Estados reais persistidos × ações transitórias

- **Persistidos em `attention_states.state`**: `OBSERVE`, `FOCUS`, `REASSESS`, `SUSPEND`, `EXPLORE` (tipados em `AttentionPersistedState`/`ATTENTION_PERSISTED_STATES`). `OBSERVE` é o inicial; a chave é `(project_id, session_id, agent)`.
- **Ações/etapas transitórias (NÃO persistidas como estado)**: `observe`, `select`, `switch`, `resume`, `continue`, `reconsider`, `explore`, `reconcile`. `SELECT`/`RESUME` permanecem apenas no nome histórico de ações; o tipo `AttentionState` foi alinhado aos estados persistidos.
- **Estado oficial do foco**: `attention_states.active_work_id/active_progress/exploration_count/reassess_without_progress/quick_tasks_streak/last_progress_at/last_decision_at`. Não altera permissões, identidade, `agent_roles`, `config` nem tentativas (`plan_step_attempts`).
- **Máquina**: `ATTENTION_TRANSITIONS`/`canTransition(from, action)` expõem os guardas determinísticos; `reconcileAttentionState` e `getAttentionState` reconciliam `active_work_id` inválido/concluído/inexistente para `OBSERVE` com decision `reconcile`, sem retomar trabalho suspenso.

### Diagrama real (persistido)

```
             observe (qualquer estado)
        ┌────────────────────────────────────────────┐
        ▼                                            │
   ┌─────────┐  select/switch (workID/exe.)   ┌──────────┐
   │ OBSERVE │ ─────────────────────────────► │  FOCUS   │
   └─────────┘                                └──────────┘
        ▲                                         │  │  │
        │ reconcile (active inválido)             │  │  └── reassess (continue) ──► FOCUS
        │                                         │  ├── reassess (sem progresso/alternativa) ─► ┌──────────┐
        │                                         │  │                                            │ REASSESS │
        │                                         │  │  select/switch/observe ────────────────────┘          │
        │                                         │  │  suspend (checkpoint+limite) ─► ┌─────────┐          │
        │                                         │  │                                  │ SUSPEND │◄─────────┘ (reassess/suspend)
        │                                         │  │  explore (orçamento) ─► ┌─────────┐ │
        │                                         │  │                          │ EXPLORE │ │
        │                                         │  │                          └─────────┘ │
        │                                         │  └── resume explícito (snapshot suspenso) ─┘
        └─────────────────────────────────────────┴── observe/explore (qualquer estado)
```

## 2. Transições (matriz real — E8 Rodada A)

| Estado atual | Evento/ação | Pré-condições (todas antes dos efeitos) | Próximo estado | Efeitos (na mesma tx) | Erros estáveis | Garantias | Testes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| qualquer | `observe` | nenhuma (reconcilia active inválido antes) | `OBSERVE` | `state=OBSERVE`, decision `observe`; **preserva** `active_work_id` (compatibilidade) | — | tx atômica | attention-fsm, T8.1 |
| qualquer | `select` (sem troca) | candidatos existem; `workID` (se dado) na janela e executável; histerese se há foco ativo executável (`score >= ativo+hysteresis` ou `force` ou `critical`) | `FOCUS` | `active_work_id=chosen`, `active_progress`, zera `exploration_count`/`reassess_without_progress`, `quick_tasks_streak`, decision `select` | `nenhum_candidato`, `nenhum_candidato_executavel`, `trabalho_inexistente_ou_fora_da_janela`, `trabalho_nao_executavel` | rollback em qualquer recusa/erro SQL | fsm select, T8.2–4, T8.12 |
| qualquer | `select`/`switch` (troca) | acima + `checkpoint` não vazio + snapshots `suspenso` de outros work `< maxSuspendedPerAgent`; trabalho antigo existe; trabalho suspenso explícito exige `resumeAttention` (exceção: pausa por `troca de foco` exige `workID`+`checkpoint` e marca snapshot `retomado`) | `FOCUS` | upsert Task Snapshot do antigo (`status=suspenso`, `pauseReason="troca de foco"`, contexto/fingerprint), `plans.checkpoint` do antigo, estado/decision `switch` | `checkpoint_obrigatorio`, `limite_tarefas_suspensas`, `trabalho_ativo_invalido`, `trabalho_nao_executavel` | validação antes de `plans.checkpoint`/snapshot; tx | fsm switch, attention.test, T8.13–16 |
| `FOCUS` | `reassess` → `continue`/`reconsider` | estado `FOCUS` e `active_work_id` presente | `FOCUS` ou `REASSESS` | mede `progressDelta` por evidência (`verifyStepAcceptance`), atualiza contador/lastProgress; `reconsider` se ciclos sem progresso `>= reassessWithoutProgress` **ou** melhor alternativa **executável** vence por `>= hysteresis`/crítica; RL (se habilitado) na mesma tx; decision `continue`/`reconsider` | `estado_invalido_para_reavaliar`, `nenhum_trabalho_ativo` | tx atômica (RL incluído) | fsm reassess, T8.17–19 |
| qualquer | `suspend` | `workID`/active existe no projeto; `checkpoint` não vazio; count de snapshots `suspenso` do mesmo `(project, session, agent)` excluindo o próprio work `< maxSuspendedPerAgent` | `SUSPEND` | valida tudo **antes** de qualquer escrita; atualiza `plans.checkpoint`, upsert snapshot `suspenso` (contexto/objetivo/etapa/tentativa/deps/evidence/workspace/fingerprint), `state=SUSPEND`, `active_work_id=NULL`, decision `suspend` | `nenhum_trabalho_ativo`, `trabalho_inexistente`, `checkpoint_obrigatorio`, `limite_tarefas_suspensas` | recusa não altera checkpoint/snapshot/estado/decisions/RL; rollback em falha SQL | fsm suspend, T8.5–7, T8.29 |
| qualquer (normalmente `SUSPEND`) | `resume` | snapshot `suspenso` do escopo `(project, session, agent)` (e `workID` se informado); work ainda existe e não concluído/inválido; snapshot legado/escopo vazio compatível | `FOCUS` | marca snapshot `retomado`, calcula `freshness` (`atual`/`desatualizado`/`nao_verificado`) por commit+fingerprint do worktree/etapa; `active_work_id=snapshot.work`, decision `resume` com `stale/freshness` | `nenhuma_tarefa_suspensa`, `trabalho_inexistente`, `trabalho_concluido`, `trabalho_invalido` | tx atômica; recusa preserva estado/snapshot | fsm resume, attention.test, T8.8–11, T8.37–38, T8.40 |
| qualquer | `explore` | `exploration_count < max(1, explorationBudget)` | `EXPLORE` | incrementa count, `state=EXPLORE`, **preserva** `active_work_id/active_progress`, decision `explore` | `orcamento_exploracao_excedido` | tx atômica | fsm explore, T8.20–22 |
| qualquer | `reconcile` | `active_work_id` aponta trabalho inexistente/concluído/inválido ou estado persistido inválido | `OBSERVE` | limpa `active_work_id/active_progress`, zera contador de reavaliação, decision `reconcile` sanitizada (`meta.invalidWorkID/reason`) | — | não retoma suspenso; leitura/boot (`getAttentionState`/`reconcileAttentionState`) | T8.28, T8.40 |

**Histerese**: `attention.hysteresis` (default 12) compara score do candidato executável com foco executável; `force` e `critical` ignoram histerese; troca sempre exige checkpoint. **Exploração**: `explorationBudget` (default 3, mínimo 1); `select` zera contador. **Reavaliação**: `reassessWithoutProgress` (default 2). **Suspensões**: `maxSuspendedPerAgent` (default 3) contado por `(project, session, agent)`.

## 3. Elegibilidade × prioridade (`listAttentionCandidates`)

`WorkCandidate` agora expõe `eligibility` e `executable` (aditivo, score/fórmula inalterados):

- `plan_step`: status canônico `pendente/fazendo/bloqueada/concluida`; também lê legado `suspensa/pausada` como `suspenso`. `concluida → concluido`; `bloqueada → requer_investigacao` (texto crítico) ou `bloqueado`; `depends_on` com dependência não concluída → `aguardando_dependencia`; inexistente/inválido → `invalido`; snapshot `suspenso` no escopo → `suspenso`; caso contrário `executavel`.
- `task`: `aberta` → `executavel` (ou `requer_investigacao`/`bloqueado` quando texto crítico+bloqueado); `concluida → concluido`; `descartada/outros → invalido`; snapshot suspenso → `suspenso`; inexistente → `invalido`.
- **Capacidade ≠ prioridade**: candidato crítico/bloqueado pode pontuar alto e receber `reason` de investigação, mas `executable=false` e `selectAttention` (automático ou por `workID`) o rejeita (`trabalho_nao_executavel`/`nenhum_candidato_executavel`). Seleção automática filtra `executable`; histerese só usa foco ativo executável.
- Sem alteração de pesos/fórmula: `score = round((Σ w·f) * 100, 2)` com `attention.weights`; neural continua em **shadow** (peso efetivo 0) e RL desabilitado por padrão. `agingPerCycle` segue **não consumido** (config-only; pendência documentada).

## 4. Memória de trabalho e retomada (`task_snapshots`)

- **Schema escopado (migração aditiva preservando linhas legadas)**: `session_id`, `agent`, `workspace_id`, `context_json`, `work_fingerprint`, `freshness`; unicidade `(project_id, session_id, agent, workspace_id, work_id)`. Legado copiado com `session_id=''`, `agent='software-engineer'`, `workspace_id=''`, `freshness='nao_verificado'`; consultas escopadas aceitam linhas legadas de escopo vazio, sem vazar entre sessões/agentes/workspaces novos.
- **`context_json` (referências/resumos sanitizados, sem duplicar estado canônico)**: `objective`, `planID/stepID/taskID`, `attempt`/`latestAttemptNumber`, `acceptance`, `doneWhen` sanitizado, `dependencies` (id/título/status), `workspaceID`, `criteria` (id/ok/kind; detalhe em `progress_json.criteria`), `previousAttempts`, `evidence` (contagem/ok), `sourceCommit`. Campos existentes (`progress/files/discoveries/hypotheses/attempts/nextAction/pauseReason/resumeWhen/sourceCommit`) preservados; leitura tolera JSON/campos ausentes/corrompidos (`freshness=nao_verificado`, `progress/context={}`).
- **Fingerprint local**: `worktreeFingerprint(workspaceDir, files)` (HEAD+branch+conteúdo dos arquivos relevantes; sem arquivos usa `git status --porcelain`) combinado com `sha1(step.updated_at/status/deps/workspaceID)`. Detecta alteração local sem novo commit (T8.11) e mudança de commit (T8.10); `freshness`: `atual` (comparável e igual), `desatualizado` (commit ou fingerprint mudou; `stale=true`), `nao_verificado` (sem dados comparáveis/legado/corrompido). `stale` booleano preservado no retorno.
- **Isolamento**: `attention_states` por `(project, session, agent)`, `attention_decisions`/`attention_signals` com `session_id/agent`, snapshots por `(project, session, agent, workspace_id, work_id)`; `resumeAttention`/`listTaskSnapshots` filtram escopo; `attention_rl_state` continua por projeto (RL default off).

## 5. Integrações e classificação

| Integração | Estado | Observação |
| --- | --- | --- |
| Planos (`plans`, `plan_steps`, `plan_step_attempts`) | Implementado | checkpoint/etapa/tentativa/deps/evidências referenciados; `suspend`/`switch` gravam `plans.checkpoint` na mesma tx; `verifyStepAcceptance` para progresso |
| UCE (`runCognitiveCycle`/`observeAttentionReadOnly`) | Implementado (read-only) | leitura direta de `attention_*`/planos sem `ensureAttentionState`; T8.39 verifica que ciclo não altera estado/decisions/snapshots/checkpoint |
| Estratégias (`recommendStrategies`) | Implementado | influencia `confidence`/`reason`; não altera guards |
| Snapshots/metacognição/injeção | Parcial | consomem `task_snapshots`/`attention_*` existentes; contexto novo disponível, render/metacognição ainda não exibem todos os campos (Rodada B/observabilidade) |
| Neural | Implementado em shadow | fator calculado/auditado; peso efetivo 0 em shadow; modelo inválido/ausente → 0; não altera guards |
| RL | Implementado desativado por default | `updateAttentionRL` em `reassess` dentro da tx; `enabled=false` não aprende; sem neural em produção |
| Atenção periférica (`scanAttentionSignals`) | Implementado/parcial | sinais determinísticos `stalled/blocked_work/critical_task/tool_errors/stale_snapshot/plan_blocked`, dedup por `(project,session,agent,kind,work,status)`, auto-resolução; sem expiração por TTL/workspace dedicado |
| `agingPerCycle` | Só configuração | declarado em `config.ts`; não consumido pelo AFM (pendência Rodada B) |

## 6. Inconsistências encontradas e tratamento na Rodada A

1. `suspendAttention` gravava `plans.checkpoint` antes de validar `maxSuspendedPerAgent` → **corrigido**: todas as guardas antes dos efeitos + `store.tx` (T8.7/T8.29).
2. Transições compostas não transacionais → **corrigido**: `observe/select/suspend/resume/reassess/explore/get` em `store.tx`; guardas usam `AttentionGuardError` com rollback; falha SQL propaga e reverte (T8.29).
3. `SELECT`/`RESUME` como estados vs ações → **formalizado**: persistidos `OBSERVE/FOCUS/REASSESS/SUSPEND/EXPLORE`; ações em `ATTENTION_TRANSITIONS`/`canTransition`.
4. `task_snapshots UNIQUE(project_id, work_id)` sobrescrevia entre sessões → **migrado** para escopo `(project, session, agent, workspace, work)` com cópia legada; snapshots escopados (T8.25–27).
5. `listAttentionCandidates` não separava elegibilidade/prioridade/dependências → **corrigido**: `eligibility`/`executable`, dependências, bloqueios, suspensão; seleção não escolhe não executável (T8.4).
6. `attention.agingPerCycle` não consumido → **pendente** (config-only; Rodada B).
7. `attention_signals` sem workspace/TTL de expiração → **parcial** (escopo session/agent; sem workspace/TTL; Rodada B).
8. `task_snapshots` sem objetivo/etapa/tentativa/deps/evidências/workspace → **corrigido** via `context_json` + colunas (T8.5, T8.40).
9. `stale` só por commit → **corrigido**: fingerprint do worktree/arquivos/etapa/deps + `freshness` (T8.10–11).
10. Retomada silenciosa de suspenso via `select` → **corrigido**: snapshot `suspenso` explícito exige `resumeAttention`; exceção documentada/testada: pausa `troca de foco` pode ser revertida com `selectAttention(workID, checkpoint)` (marca snapshot `retomado`) — preserva cenários de histerese/calibração (T8.13, T8.16).
11. `selectAttention` podia escolher etapa com dependência pendente → **corrigido** (T8.4); tarefa excluída/concluída durante suspensão é recusada sem mutação (T8.38).
12. `active_work_id` inconsistente após recuperação → **corrigido**: `reconcileAttentionState`/`getAttentionState` reconciliam para `OBSERVE` com decision sanitizada sem retomar (T8.28/T8.40).
13. Reavaliação/RL fora de tx → **corrigido** (RL incluído na tx de `reassess`).
14. Observer atual mantém `active_work_id` em `OBSERVE` (compatibilidade com testes/calibração); documentado e coberto por transições.
15. `bench/attention.ts` selecionava etapa com dependência pendente; fixture ajustada para etapa dependente separada (mesmos números do baseline; sem alterar pesos/fórmula).

## 7. Baseline determinístico (registrado antes/depois)

**Antes da E8 (baseline registrado pelo lead — preservar; Rodada B mede depois):**

- `bench/attention.ts`: PASSOU — AFM 6/6 concluídas vs baseline 0/6; 12 tentativas desperdiçadas vs 0; 3 checkpoints, 3 retomadas, stale 1, sinais 3, exploração 3.
- `bench/attention-sim.ts`: PASSOU (determinístico conclusão 50.6%, utilidade -4.915, tentativas 12.983; aprendido 54.7%; oráculo 54.4%; 11708 exemplos; features unblock=2.51595 switchCost=-1.78346 urgency=2.24511 effort=-0.29757 confiança=0.7249).
- `bench/coordination.ts`: 14/14; `bench/cognition.ts`: 23/23 ok; `bench/continuity.ts`: PASSOU (com continuidade 100% vs sem 40%; tokens 723 vs 277).

**Depois (Rodada A):** `bench/attention.ts` permanece PASSOU com os mesmos números (6/6, 0 tentativas desperdiçadas, 3 checkpoints, 3 retomadas, stale 1, sinais 3, exploração 3). `attention-sim`, `continuity`, `coordination` e `cognition` serão medidos novamente na Rodada B (não alterados nesta rodada).

## 8. Testes E8 Rodada A

`memd/test/v08-attention-integrity.test.ts`: T8.1–T8.22, T8.25–T8.30, T8.37–T8.40 (32 testes) cobrindo estado inicial, seleção, dependência, suspensão/checkpoint/limite sem mutação parcial, retomada (commit/local/freshness), histerese, crítica, alternância, progresso, reavaliação, exploração, isolamento sessão/projeto/workspace, recuperação/reinício, falha transacional, concorrência, snapshot inconsistente, tarefa excluída, consistência UCE e recuperação sem perda. Testes existentes `attention.test.ts`/`attention-fsm.test.ts` preservados (15/15). Rodada B: T8.23/24/31–36, E8.5–E8.8, schema/FKs, observabilidade e benchmarks finais.

## 9. Rodada B1 (E8.5–E8.6–E8.8) — implementação e decisões

### E8.5 controle de interrupções
- **Alternância repetitiva (thrash)**: `selectAttention` analisa as últimas 6 decisions `switch` do escopo `(project, session, agent)`; 3+ alternâncias no mesmo par `{from,to}` caracterizam thrash. Troca sem `force` é rejeitada com erro estável `alternancia_repetitiva`; com `force:true` + checkpoint continua permitida (meta `thrashDetected:true`), preservando casos legítimos e T8.16/calibração.
- **Aging sem alterar ranking padrão**: `WorkCandidate.aging` (0..1) é calculado deterministicamente por `waitingHours/48 + decisionCycles * attention.agingPerCycle / 100` (bounded), exposto em candidatos/métricas (`tasksUnattended`, `agingPerCycle`); **não entra no `score`/ordem** (pesos/fórmula inalterados; neural shadow/RL off preservados) — política em sombra/métrica até avaliação final da Rodada B2. Elegibilidade continua soberana (antigo bloqueado permanece não executável).
- Histerese/custo de troca/ausência de progresso/interrupção crítica mantidos (override crítico continua exigindo checkpoint e candidato executável).

### E8.6 atenção periférica
- Novos kinds determinísticos em `scanAttentionSignals` (sem LLM): `failing_tests` (erros recentes em `tool_evidence` com comando de teste na janela; severity high se >= threshold), `blocked_dependencies` (etapa pendente/fazendo com `depends_on` bloqueada/suspensa/inexistente), `unverified_changes` (worktree sujo sem evidência de teste bem-sucedida recente), `workspace_conflict` (attempts ativos no mesmo projeto/etapa com workspaces distintos), `forgotten_suspended` (snapshot suspenso além de `attention.suspendedForgottenHours`, default 24h); `stale_snapshot` considera `freshness/stale` + commit + `work_fingerprint` (alteração local).
- Dedup mantido por `(project, session, agent, kind, work_id, status='pendente')`; escopo por projeto/sessão/agente/work; severidades high/warn/info; ack/histórico preservados.
- **TTL/expiração**: `attention.peripheralSignalTtlMinutes` (default 60) — pendente de kind escaneado sem recorrência além do TTL vira `expirado` (histórico preservado, ack não o reabre); condição desaparecida dentro do TTL vira `resolvido`.
- `scanAttentionSignals` NUNCA altera `attention_states`, `active_work_id`, `attention_decisions`, `task_snapshots` nem planos (testado). Novos configs são aditivos/opcionais em `config.ts` (`suspendedForgottenHours`, `peripheralSignalTtlMinutes`).

### E8.8 observabilidade
- Tabela aditiva `attention_transition_failures` (SCHEMA/`CREATE IF NOT EXISTS`, sem FKs/versão formal — formalização na B2) registra falhas de guarda sanitizadas (`project_id/session_id/agent/action/from_state/work_id/error/created_at`), sem conteúdo sensível; `select/reassess/suspend/resume/explore` registram no catch de `AttentionGuardError` fora da tx (rollback preservado).
- `getAttentionMetrics(store, config, {projectID, sessionID?, agent?, sinceMs?})` retorna métricas sanitizadas: decisões, tempo por foco/aproximado por decisions (`focusTimeMs/avgFocusMs/focusPeriods`), trocas (`switches`, `switchesWithoutProgress`), suspensões/resumes (`resumes`, `successfulResumes`, `staleResumes`), tarefas aguardando/sem atendimento, progresso verificado, interrupções críticas, explorações, checkpoints desatualizados, sinais periféricos (por status/kind/severity), falhas de transição (total/por erro), `agingPerCycle`.
- Rota `GET /v1/focus/metrics?projectID=...&sessionID=...&agent=...&sinceMs=...` (policy `/v1/focus/*` bearer + escopo/ownership `assertSessionProject`, `attention.enabled` respeitado). Métricas não contêm statements/mensagens.

### Testes B1
`memd/test/v08-attention-integrity.test.ts` agora com **41 testes**: T8.1–T8.22, T8.25–T8.30, T8.37–T8.40 + T8.23 (erros recorrentes/tool_errors/failing_tests), T8.24 (dedup/escopo/ack/histórico/sem trocas automáticas), T8.31 (aging/antiga sem atendimento sem alterar score/elegibilidade), T8.32 (neural shadow sem efeito no ranking), T8.33 (modelo neural ausente/inválido → neural=0), T8.34 (RL desativado sem aprendizado/`attention_rl_state`) e extras de periferia (blocked_dependencies/unverified_changes/workspace_conflict/forgotten_suspended), TTL/expiração/ack e métricas/falhas de transição. Baseline/pesos não alterados; `bench/attention`/`attention-sim` revalidados. Pendente B2: E8.7 schema versão/FKs/migrações formais, T8.35/T8.36, benchmarks finais e docs finais.

## 10. Rodada B2 (E8.7) — integridade do banco, migrações versionadas e FKs de atenção

### Migrações versionadas
- Tabela `schema_migrations(version INTEGER PRIMARY KEY, name, applied_at)`; runner idempotente em `Store` após `SCHEMA`:
  * **v1 `baseline`**: registrada para DBs novos e legados (`schema_migrations` vazio), preservando dados existentes; inicializa `meta.schema_version='1'` quando ausente.
  * **v2 `attention_fks_v2`**: reconstrói as tabelas do subsistema de atenção com FKs `REFERENCES projects(id)` (default NO ACTION, sem CASCADE destrutivo), preservando colunas/linhas legadas e colunas E8 (task_snapshots escopado/context_json/fingerprint/freshness incorporado à cadeia; não há mais migração solta fora do runner). Executa com `PRAGMA foreign_keys=OFF` fora da transação, rebuild em `BEGIN IMMEDIATE`, `PRAGMA foreign_key_check` dentro da tx (violação inesperada → rollback/erro), `COMMIT`, e religa `foreign_keys=ON`. Atualiza `meta.schema_version='2'`; abrir o Store novamente não reaplica (idempotente).
- Rollback operacional: backup consistente antes (`backupDatabase`), migração transacional; em falha o SQLite reverte o rebuild e mantém `schema_version` anterior. Testes só em DBs temporários/tmpdir.

### FKs declaradas (exatas)
| Tabela | FK |
| --- | --- |
| `attention_states` | `project_id REFERENCES projects(id)` |
| `task_snapshots` | `project_id REFERENCES projects(id)` |
| `attention_decisions` | `project_id REFERENCES projects(id)` |
| `attention_signals` | `project_id REFERENCES projects(id)` |
| `attention_rl_state` | `project_id REFERENCES projects(id)` |
| `attention_transition_failures` | `project_id REFERENCES projects(id)` |

Justificativa: subsistema de atenção é criado somente após `ensureProject` nos fluxos reais/testes; não há `ON DELETE CASCADE` (remoção de projeto não apaga histórico de atenção). Outras tabelas legadas (notes/slots/plans/sessions etc.) não receberam FKs nesta rodada por compatibilidade com testes legados/fixtures que criam linhas isoladas; avaliar em evolução futura com auditoria específica.

### Órfãos legados / quarentena
- Tabela aditiva `legacy_orphans(id, table_name, row_id, payload_json, reason, created_at, UNIQUE(table_name,row_id))`.
- Na v2, linhas das tabelas-alvo com `project_id` inexistente em `projects` **não são apagadas**: são copiadas para `legacy_orphans` (`reason='project_id_inexistente'`, `payload_json` preserva a linha legada) e removidas apenas da tabela reconstruída com FK. Diagnóstico reporta contagem por tabela; `foreign_key_check` fica vazio após a migração.

### Diagnóstico referencial (`memd/src/core/schema-integrity.ts`)
- `checkDatabaseIntegrity(store)` retorna relatório sanitizado: `schemaVersion`, `migrations`, `foreignKeyCheck` (`ok/violations/byTable`), `uniqueIndexes` (`ok/expected/missing`), `orphans` (`quarantineTable/total/byTable`), `jsonReferences` (`ok/broken/total` — contagens heurísticas de `plan_steps.depends_on`, `plan_steps.note_ids`, `agent_strategies.source_note_ids`, `task_snapshots.plan_id/step_id/task_id`, `agent_specializations.note_id`), `ok` e `issues` (`foreign_key_violations`, `missing_unique_indexes`, `broken_json_references`, `legacy_orphans_quarantined` informativo).
- Exposto aditivamente em `memd --check` (`schemaIntegrity`), `GET /v1/status` (`schemaIntegrity`) e `verifyBackup` (`checks.schemaVersion`, `checks.foreignKeyCheck`; `ok` inclui `foreign_keyOk`; erro sanitizado `foreign_key_check_falhou`). Diagnóstico não apaga dados nem reproduz conteúdo de notas/títulos.

### Testes T8.35/T8.36 (B2)
- **T8.35**: novo DB com FKs → `foreign_key_check` vazio, `schemaVersion=2`, migrações `[1,2]`, índices únicos presentes; FK rejeita `attention_rl_state` com projeto inexistente e aceita válido; `plan_steps` com `depends_on`/`note_ids` quebrados → `ok=false`, contagens em `jsonReferences.broken`, `issues` contém `broken_json_references`, dados preservados e relatório sem vazar título; quarentena contabilizada (`legacy_orphans_quarantined`).
- **T8.36**: DB legado (sem `schema_migrations`, sem FKs; `task_snapshots` antigo sem colunas E8; linhas válidas + órfãos em 5 tabelas) → abre `Store`, aplica v1+v2, preserva valores/colunas legadas, migra `task_snapshots` (defaults `session_id=''`, `workspace_id=''`, `context_json='{}'`, `freshness='nao_verificado'`), quarentena 5 órfãos por tabela, `foreign_key_check` vazio, FK ativa; reabrir Store é idempotente (2 migrações, 5 órfãos, 1 linha válida, sem duplicar); `backupDatabase`+`verifyBackup` ok com `schemaVersion=2` e `foreignKeyCheck.ok=true`. `v041-e2-integrity`/`backup-restore` preservados.

## 11. Benchmarks finais E8 — antes × depois

| Benchmark | Antes (baseline) | Depois (E8 B2) | Observação |
| --- | --- | --- | --- |
| `bench/attention.ts` | PASSOU — 6/6 vs 0/6; 12 tentativas desperdiçadas vs 0; 3 checkpoints/retomadas; stale 1; sinais 3; exploração 3 | **PASSOU** — 6/6 vs 0/6; 0 vs 12 tentativas; 3 checkpoints; 3 retomadas; stale 1; **sinais 6** (antes 3); exploração 3; `contextRecovered=3` | Sem mudança de pesos/fórmula. Sinais subiram de 3→6 por novos sinais periféricos determinísticos da E8.6 (ex.: dependências/unverified); gates preservados. Fixture de `bench/attention.ts` teve etapa dependente separada na Rodada A para respeitar E8.3 (sem alterar métricas/gates). |
| `bench/attention-sim.ts` | PASSOU — determinístico conclusão 50.6%, utilidade -4.915, tentativas 12.983; aprendido 54.7%, utilidade -4.682(? baseline -4.915); oráculo 54.4%; 11708 exemplos; pesos unblock=2.51595 switchCost=-1.78346 urgency=2.24511 effort=-0.29757 confiança=0.7249 | **PASSOU** — mesmos 11708 exemplos/4364 estados; determinístico 50.6%/-4.915/12.983; aprendido 54.7%/-4.682/12.983; oráculo 54.4%/-4.699/12.983; pesos idênticos | Política de pesos/benchmark inalterada; aging ficou em métrica/sombra; sem alegação de ganho cognitivo novo. |
| `bench/coordination.ts` | PASSOU 14/14 | **PASSOU 14/14** | Tabelas canônicas (`attention_*` etc.) inalteradas. |
| `bench/cognition.ts` | 23/23 ok | **23/23 ok** | Regressões cognitivas preservadas. |
| `bench/continuity.ts` | PASSOU — com 100% vs sem 40%; tokens 723 vs 277 | **PASSOU** — com 100% vs sem 40%; tokens 723 vs 277; contrato/checkpoint/nextAction/snapshot/resume/stale = true; `both_visible_tests_pass=1` | Ajuste de fixture: `resumeAttention` explícito usa a sessão que suspendeu (`ses_continuity_1`) porque E8.4 escopa snapshots por sessão/agente; sessão 2 continua sendo contexto/injeção. Números/gates preservados. |

Invariantes medidos: nenhum benchmark reportou violação de invariante própria; `v08-attention-integrity` cobre atomicidade, concorrência, isolamento, snapshot inconsistente, tarefa excluída, FKs/migração/quarentena.

## 12. Matriz final T8.1–T8.40 (E8 Rodadas A+B1+B2)

| Teste | Status | Cobertura |
| --- | --- | --- |
| T8.1 | PASS | Estado inicial OBSERVE/guard canTransition |
| T8.2 | PASS | Seleção válida/decision select |
| T8.3 | PASS | Candidato inexistente/fora da janela |
| T8.4 | PASS | Dependência pendente não executável; bloqueada crítica requer investigação |
| T8.5 | PASS | Suspensão válida/snapshot/contexto/checkpoint/decision |
| T8.6 | PASS | Suspensão sem checkpoint sem mutação |
| T8.7 | PASS | Limite de suspensões sem mutação parcial (checkpoint/estado/snapshot/decisions/RL) |
| T8.8 | PASS | Retomada válida/FOCUS/freshness atual |
| T8.9 | PASS | Retomada inexistente sem mutação |
| T8.10 | PASS | Retomada com commit alterado stale/desatualizado |
| T8.11 | PASS | Alteração local sem commit stale/desatualizado |
| T8.12 | PASS | Troca abaixo da histerese mantém foco |
| T8.13 | PASS | Troca acima da histerese com checkpoint/snapshot |
| T8.14 | PASS | Interrupção crítica sobrepõe histerese; bloqueada não executável |
| T8.15 | PASS | Troca sem checkpoint sem mutação |
| T8.16 | PASS | Alternância repetitiva consistente/sem snapshot duplicado; thrash guard |
| T8.17 | PASS | Progresso verificado FOCUS/continue |
| T8.18 | PASS | Ausência de progresso → REASSESS |
| T8.19 | PASS | Reavaliação após tentativas sem progresso; reassess inválido em REASSESS |
| T8.20 | PASS | Exploração válida/budget |
| T8.21 | PASS | Orçamento de exploração esgotado |
| T8.22 | PASS | Exploração preserva foco anterior |
| T8.23 | PASS | Erros periféricos recorrentes (tool_errors/failing_tests) |
| T8.24 | PASS | Dedup/escopo/ack/histórico/sem trocas automáticas |
| T8.25 | PASS | Isolamento entre sessões |
| T8.26 | PASS | Isolamento entre projetos |
| T8.27 | PASS | Isolamento entre workspaces (mesmo workID coexiste) |
| T8.28 | PASS | Reinício + reconciliação de active_work_id inválido sem retomada silenciosa |
| T8.29 | PASS | Falha intermediária de tx com rollback integral + retry |
| T8.30 | PASS | Operações concorrentes em dois Stores respeitam limite/consistência |
| T8.31 | PASS | Aging/antiga sem atendimento sem alterar score/elegibilidade |
| T8.32 | PASS | Neural shadow sem efeito no ranking |
| T8.33 | PASS | Modelo neural ausente/inválido → neural=0 sem crash |
| T8.34 | PASS | RL desativado sem aprendizado/estado |
| T8.35 | PASS | FKs/diagnóstico sanitizado/JSON refs/quarentena |
| T8.36 | PASS | Banco legado → migração v1→v2/FKs/quarentena/idempotência/backup |
| T8.37 | PASS | Snapshot inconsistente não derruba retomada |
| T8.38 | PASS | Tarefa excluída durante suspensão recusada sem corrupção |
| T8.39 | PASS | UCE read-only não altera atenção/checkpoint/snapshots |
| T8.40 | PASS | Recuperação/reinício preserva checkpoint/nextAction/resumeWhen/contexto |

`v08-attention-integrity.test.ts` total: **43 testes** (T8.1–T8.40 + 3 extras B1 de periferia/TTL/métricas).

## 13. Riscos residuais e recomendações de evolução cognitiva

- FKs adotadas apenas no subsistema de atenção; outras relações (notes/slots/plans/sessions) permanecem sem FK declarada para não quebrar dados/fixtures legados. Evolução: auditar por tabela e migrar com quarentena análoga.
- `checkDatabaseIntegrity` é diagnóstico heurístico para referências JSON (contagens, sem apagar/conteúdo); não substitui reparo transacional. `legacy_orphans` preserva payload legado (contém dados antigos) — backups/logs antigos permanecem fora de controle.
- Migrações v1/v2 testadas em DBs temporários; `SCHEMA`/rebuilds com `foreign_keys=OFF` apenas no runner e religado em `finally`; `foreign_key_check` vazio validado em novo/migrado/backup.
- Aging permanece em métrica/sombra (`candidate.aging`, `tasksUnattended`) sem alterar ranking/pesos; se no futuro virar prioridade efetiva, avaliar em `bench/attention-sim`/`attention` com evidência antes/depois.
- Neural em shadow (peso efetivo 0); RL desativado por default; qualquer ativação exige experimento/validação explícita. `attention_signals` ainda sem workspace/TTL por workspace dedicado (TTL global configurável implementado); `agingPerCycle` não altera score.
- Benchmarks não demonstram ganho cognitivo novo; `attention-sim` permanece estritamente determinado e `continuity` tem fixture ajustada à isolação de sessão (números preservados).

## 14. E8.9 — consolidação das ressalvas da E8

- `legacy_orphans` coberto por privacidade: `scrubLegacyOrphans` integrado a forget/purge (`cleanupDerivedArtifacts` transacional), `reconcileSuppression`, `buildImpactReport` (dryRun) e `scanSuppressionResidues`, com redaction campo a campo por statements/noteIDs e redaction conservadora por hash/fingerprint; escopo por projeto (órfão de projeto existente não afetado intacto; órfão sem projeto existente casa por statement/noteID), linhas preservadas, relatórios sanitizados. Ver `memd/test/v08-e89-consolidation.test.ts`.
- Falhas de migração deixaram de ser silenciosas: `schema_migration_failures` persistente, rollback integral da v2, retry na reabertura, `resolved_at` ao concluir, diagnóstico em `checkDatabaseIntegrity` (`migrationFailures`/`pendingMigrations`/issues `migration_failed`/`pending_migrations`) e em `--check`/`GET /v1/status`/`verifyBackup.checks`; `migrateTaskSnapshotsScoped` antigo removido (v2 é o caminho único, idempotente).
- Backlog E11/E12 apenas documentado em [BACKLOG-PROPOSTAS.md](BACKLOG-PROPOSTAS.md) (proposta/backlog; não altera plano oficial; não implementado). Riscos residuais: migrações testadas em tmpdir; quarentena preserva payload redigido/linha; backups antigos exigem reconcile; diagnóstico JSON refs heurístico.
