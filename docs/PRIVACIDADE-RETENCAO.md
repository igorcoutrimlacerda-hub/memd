# Privacidade, esquecimento e retenção — E7/E7.1 (v0.8)

Documento operacional e de garantias sobre onde a memória é persistida, como esquecer/purgar de forma verificável, como o outbox/journal de supressão é mantido consistente e quais resíduos permanecem por limitação física/arquitetural. Complementa [SEGURANCA.md](SEGURANCA.md) e [OPERATIONS.md](OPERATIONS.md).

## 1. Matriz de persistência

Classificações: **Fonte original** (dado trazido pelo usuário/turno/arquivo), **Referência** (ponteiro/ID/hash), **Derivado** (índice/busca/resumo/grafo/snapshot/alias/embedding), **Cache reconstruível**, **Histórico**, **Auditoria**, **Cópia externa/fora de controle**.

| Tabela/coluna/arquivo | Classe | Conteúdo | Quem grava | Invalidação/limpeza |
| --- | --- | --- | --- | --- |
| `notes` (statement, evidence, conditions, agent_roles...) | Fonte original/registro | afirmação canônica | saveVerifiedNote/saveExplicit/import | archive: `valid=0, archived=1`; forget/purge: DELETE; restore: `valid=1` |
| `note_sources` / `note_files` | Referência | vínculo nota↔slot/arquivo | saveVerifiedNote | DELETE no forget/purge; sync/restore recria |
| `note_aliases` | Derivado | termos de busca gerados | semantic.enrichAliases | DELETE no forget/purge; enrichAliases ignora nota inexistente |
| `notes_fts` | Derivado (índice) | statement/evidence/aliases | Store.indexNote | REMOVE no archive/forget/purge (`unindexNote`) |
| `embeddings` | Derivado/cache | vetor hash/semântico da nota | ensureEmbedding/embedNotesSemantic | removeEmbedding no archive/forget/purge; rebuild só de notas válidas |
| `query_embeddings` | Cache | vetor de consulta (hash da query) | ensureQueryEmbedding | limpo no forget/purge (`queryEmbeddingsCleared`) |
| `slots`, `slots_fts` | Fonte original/turno | texto do usuário/assistente/ferramentas | startTurn/endTurn/pseudoSlot | forget/purge: redigem `user_text`/`assistant_text`/`actions_text`/`tools_json`/`files_json`/`usage_json`/`commands_json`/`errors_json`/`extract_result` e reindexam `slots_fts`, preservando a linha e conteúdo independente; leitura suprimida por hash/fingerprint; purge `removeTurns=true`: remove slot + `slots_fts`/`episode_slots`/`task_slots` |
| `episodes`/`episode_slots` | Derivado/histórico | objetivo/resultado/lição/sinais | segmentEpisodes | textos com statement redigidos (`[removido]`); linhas independentes preservadas |
| `tasks`/`task_slots` | Derivado/registro | título/next_steps/detalhe | upsertTask/updateTask | texto do statement redigido; tarefa independente preservada |
| `checklist`/`checklist_episodes` | Derivado | gatilho/instrução aprendida | candidateFromEpisode/approve | texto do statement redigido; checklist independente preservado |
| `whiteboard` (`content`, `note_ids_json`) | Fonte/derivado sem proveniência forte | estado compartilhado da sessão | putBoard | redação por linha/trecho (`[removido]`), preservando linhas independentes; `note_ids_json` limpo no cleanup; resíduos ambíguos reportados (fingerprint) sem apagar indiscriminadamente |
| `plans`/`plan_steps` (`note_ids`) | Registro + Referência | plano/etapas/ids de notas | createPlan/updatePlanStep | referência `note_ids` removida; plano/etapa independentes preservados; texto do statement redigido |
| `agent_strategies` (`source_note_ids`, textos) | Registro + Referência | estratégia/descrição | createStrategy | `source_note_ids` limpo; título/descrição redigidos; estratégia independente preservada |
| `agent_specializations` | Derivado/Referência | promoção de nota/role | promoteSpecialization | DELETE por `note_id`; demais especializações preservadas |
| `graph_nodes`/`graph_edges` | Derivado | relações do projeto | rebuildProjectGraph | nó/arestas da nota removidos; rebuild não recria nota ausente |
| `project_snapshots`/`module_snapshots`/`session_snapshot_state` | Cache/derivado | snapshot executivo/módulos/controle de injeção | buildProjectSnapshot/inject | DELETE no archive/forget/purge; rebuild só com notas válidas |
| `sessions` (`stable_text/hash/tokens`) | Cache de prompt | bloco estável congelado | inject | invalidateStable no archive/forget/purge; leitura aplica redação por hash; próximo inject recompõe sem a nota |
| `task_snapshots`/`attention_*`/`retrieval_usage`/`memory_outcomes`/`trigger_events` | Referência/derivado | referências `note_ids`/intenção/foco | atenção/outcomes/inject | `note_ids`/`reflex_json` da nota removidos; linhas independentes preservadas |
| `memory_utility`/`rag_feedback`/`rag_channel_stats` | Derivado/telemetria | utilidade/feedback/estatística | outcomes/rag | `memory_utility`/`rag_feedback` da nota removidos; estatísticas sem conteúdo |
| `revalidate_cache` | Cache | estado de revalidação | revalidate | removido por `note_id` |
| `discard_log` | Auditoria sanitizada | rejeições/erros (payload redigido) | jobs/extract/forget | payloads com statement redigidos para `[removido]` |
| `model_calls` | Auditoria/consumo | tokens/custo/desfecho/uso (`usage_status`, `applied`, `job_id`) | extractTurn/aliases/reflect/telemetria | sem conteúdo de nota/statement; não apagado por forget/purge |
| `documents`/`document_chunks`(+FTS)/`code_chunks`(+FTS) | Derivado do repositório | docs/código indexados | indexProjectRag | rebuild a partir do repo; secrets/ignored filtrados pelo indexador |
| `project_maps`/`module_maps` | Cache/derivado | mapa estrutural do repo | maps | reconstruível do repositório; sem statement de nota |
| `forgotten_notes` (`statement_hash`, `statement`, `content_retained`, `fingerprint_json`, `scope`, `source_note_id`) | Supressão/Referência | hash normalizado + fingerprint não reversível; **nunca conteúdo original em novos marcadores** | forget/purge/sync/relearn | FORGET e PURGE gravam `statement=''`, `content_retained=0` e `fingerprint_json` (hashes); `removeSuppressionMarkers` explícito admin remove marcador (registra `unsuppress`) |
| `suppression_outbox` (`event_id`, `journal_seq`, `project_id`, `statement_hash`, `op`, `note_id`, `scope`, `fingerprint_json`, `created_at`, `ack_at`) | Supressão/Outbox transacional | eventos `suppress`/`unsuppress` hash-only+`fingerprint` | enqueueSuppressionEvent / releaseSuppressionMarker | inserido na mesma transação SQLite; flush pós-commit (`flushSuppressionOutbox`) grava no journal e marca `ack_at`; pendente retenta no boot/flush; linhas nunca apagadas |
| `suppression-markers.jsonl` (sidecar no dir do DB) | Supressão/Journal hash-only v1 | `{v:1, event_id, journal_seq, op, action, project_id, statement_hash, note_id, scope, fingerprint, ts}`; nunca statement | flushSuppressionOutbox | escrita atômica tmp+fsync+rename; leitura tolerante; sem newline/parcial reparado; não contém statement |
| Meta (`suppression_journal_expected`, `suppression_journal_seq`, `suppression_journal_uncertain`, `suppression_uncertain:<project>`, `suppression_journal_last_error`) | Estado/observabilidade | expectativa/sequência/incerteza/erro sanitizado | sync/flush/reconcile | incerteza bloqueia leitura/RAG/inject/slots até reconciliação bem-sucedida; erro de I/O mantém outbox pendente |
| `cognitive_missions` (`knowledge_json`, `last_result`, `focus_json`) | Derivado/estado oficial | knowledge/candidatos/foco/último resultado | UCE/UAO | conteúdo com statement redigido; resíduos exatos detectados por hash/fingerprint; missão preservada |
| `cognitive_checkpoints`/`cognitive_operations`/`cognitive_messages`/`cognitive_tasks` | Histórico derivado | payload/response/mensagens/tarefas | COS/UCE/coordenação | payloads/textos redigidos; `cognitive_events` **não** é mutado |
| `cognitive_events` | Auditoria imutável (hash chain) | trilha encadeada de eventos | appendCognitiveEvent | não apagado/redigido por forget/purge (integridade verificável via `verifyCognitiveEventChain`/`--check`); não alimenta notas |
| `ledger_events` | Auditoria/histórico | eventos do ledger local | recordLedgerEvent | preservado/ordenado; payloads antigos redigidos; novos `note.forgotten` (`mode: forget|purge`)/`note.purged`/`note.relearned` sem statement (IDs/hashes) |
| `ledger_commits`/`ledger_links`/`ledger_sync` | Histórico/referência | commits/links/hash de sync | ledger | não apagados por forget/purge; sync respeita supressão |
| `projects`/`sessions`/`project_workspaces`/`tool_evidence` | Registro | metadados operacionais/evidências | API | metadados preservados; evidências não contêm statement de nota |
| Jobs `pendentes`/`rodando` (`jobs.payload`, `outcome`, `discard_reason`) | Obrigação/agendamento | trabalho a processar | enqueue/Worker | forget revalida na extração (saveVerifiedNote/applyGuarded); job vira processado/descartado/suspenso; sem recriação de nota suprimida |
| Backup gerenciado (`config.backupDir/*.db`) | Cópia externa gerida | cópia física SQLite (inclui notas antigas) | backupDatabase | NÃO apagado por forget/purge; `verifyBackup` integra journal externo (`suppressionJournal`/`missingMarkers`/`residualSuppressedNotes`/`suppressionUncertain`); restaurar só após reconciliar |
| Repo Git do ledger + histórico (`repos/<project>/`, commits antigos) | Cópia externa/histórico | snapshots de notas/planos/eventos | flushProjectLedger/sync | histórico Git NÃO é reescrito; `syncFromGit`/`restoreNoteSnapshot` rejeitam suprimidos; commits antigos podem conter cópias |
| Logs (`security.log`, `memd.log`, `plugin.log`) | Auditoria/observabilidade | metadados/eventos sanitizados | auditSecurity/daemon | não armazenam statement/token; rotação de log do plugin/daemon |
| Cache do plugin (`MemdClient.capabilities`, `adminCapabilities`, `sessions`, `PendingTurn`, caches de projeto/git) | Cache em memória | tokens e metadados/estado de turno/injeção | plugin | `applyInjection` substitui stable/dynamic por hash novo sem duplicar; `pending.injection` invalidado após tool `memory_*`; reinicia com o processo; prompt/cache do OpenCode está fora de controle |
| `exportMarkdown`/`/v1/export` | Saída derivada | markdown de notas/tarefas ativas | exportMarkdown | gerado sob demanda a partir do estado atual; sem notas suprimidas |

**Resíduos honestos**: cópias físicas em backups antigos, commits/histórico Git, caches do prompt/modelo no OpenCode, logs já rotacionados/sistemas externos e a trilha imutável `cognitive_events` podem conter referências históricas. O memd não apaga backups reais nem reescreve Git; reconcilia antes de expor.

## 2. Contratos de ciclo de vida

### ARCHIVE
- **Pré-condição**: nota válida (`valid=1`) do projeto.
- **Autorização**: rota `/v1/notes/archive` (`memory:write` + escopo projeto).
- **Efeitos**: `notes.valid=0, archived=1`; remove `notes_fts` e `embeddings`; invalida bloco estável; remove snapshots derivados; audita `note.archived` (sem statement).
- **Reversível**: sim, via RESTORE (se `replaced_by IS NULL`).
- **Falha**: operações locais; retry idempotente.

### REPLACE
- **Pré-condição**: nota antiga válida no mesmo projeto e nova proposta válida (`replaces`).
- **Autorização**: `saveVerifiedNote`/extração/usuário (`memory:write`).
- **Efeitos**: nova nota criada; antiga `valid=0, replaced_by=<nova>`; audita `note.replaced`; busca/injeção usam a nova.
- **Reversível**: não automático; pode arquivar/restaurar manualmente conforme política.
- **Limitações**: histórico antigo permanece em ledger/Git/backups.

### FORGET (hash-only)
- **Pré-condição**: IDs confirmados (ou candidatos + confirmação); nota do projeto ou global.
- **Autorização**: `/v1/forget` (`memory:write` projeto) ou `forgetNotes`; preview sem confirmação não remove.
- **Efeitos (transação)**: DELETE da nota + `note_sources`/`note_files`/`note_aliases`/`notes_fts`/`embeddings`; remove grafo/especializações/`revalidate_cache`/`memory_utility`/`rag_feedback`; limpa refs (`plan_steps.note_ids`, `agent_strategies.source_note_ids`, `retrieval_usage`, `memory_outcomes`, `trigger_events`, `slots.reflex_json`, `whiteboard.note_ids_json`); redige slots (campos textuais/JSON, inclusive `files_json`/`usage_json`/`extract_result`) e reindexa `slots_fts`; redige whiteboard (linha/trecho, preservando independentes), remove snapshots, `sessions.stable_*`, redige `knowledge_json`/checkpoints/operations/messages/tasks, episódios/checklist/estratégias/tarefas/etapas; redige `ledger_events`/`discard_log` antigos e grava `note.forgotten` com `payload.mode='forget'` sem statement; cria marcador `forgotten_notes` **hash-only** (`statement=''`, `content_retained=0`, `fingerprint_json` com hashes não reversíveis) e enfileira evento `suppress` no `suppression_outbox` **na mesma transação** (incluindo `fingerprint`). Flush do outbox para o sidecar ocorre após o commit.
- **Nota global**: afeta todos os projetos existentes (marcadores/eventos em todos); nota local afeta apenas o projeto.
- **Reversível**: não; relearn explícito (seção 3).
- **Falha**: `forgetNotes` roda em `store.tx`; exceção reverte tudo (nota/derivados/marcador/outbox). Flush nunca ocorre dentro da transação.
- **Idempotência**: repetir retorna `deleted=0` sem erro e sem duplicar evento/marcador.

### PURGE
- **Pré-condição**: IDs existentes + `body.confirm === true` + capability admin `purpose=notes_purge`, `operation=notes:purge`, `resources` canônicos (`noteIDs` ordenados/únicos) + confirmação administrativa single-use válida (ver SEGURANCA/OPERATIONS).
- **Autorização**: `POST /v1/notes/purge` (admin + confirmação) ou `purgeNotes`.
- **Efeitos**: mesmos do FORGET (hash-only + fingerprint, cleanup completo, `note.forgotten` com `payload.mode='purge'`) **e** evento de auditoria adicional `note.purged`; consumo single-use na mesma transação; `removeTurns=false` (padrão) redige texto/FTS/JSON do slot preservando a linha e conteúdo independente; `removeTurns=true` remove slot/`slots_fts`/rels; `removeSuppressionMarkers` só explícito admin (remove hash e registra `unsuppress` no outbox — default false).
- **Reversível**: irreversível nos dados ativos; resíduos em backups/Git/auditoria imutável permanecem (documentado).
- **Falha/rollback**: transação atômica; falha reverte nota/derivados/marcador/outbox/consumo da confirmação; retry com mesma confirmação/capability funciona.
- **Idempotência**: repetição retorna `purged=0`; reutilizar confirmação single-use → 403 `confirmacao_utilizada`.

### RESTORE
- **Pré-condição**: nota em `valid=0, archived=1, replaced_by IS NULL` (restore de archive) ou snapshot de ledger (`restoreFromLedger`/`restoreNoteSnapshot`).
- **Autorização**: `/v1/notes/restore` (`memory:write` projeto); `restoreNotes`; ledger restore exige admin `ledger_admin` + `ledger:restore` + confirmação single-use + `confirm:true`. Após forget/purge, exige autorização explícita de relembrar (`allowForgotten:true` + `confirm:true` na rota; `{allowForgotten:true}` nas funções) — sync automático nunca usa.
- **Efeitos**: reindexa FTS/embedding, remove marcador do projeto e enfileira `unsuppress` no outbox (flush pós-commit), audita `note.restored`/`note.relearned`; snapshots/stable invalidados.
- **Supressão**: `syncFromGit`/`restoreNoteSnapshot(mode="sync")` sempre rejeita `nota_esquecida`; `restoreFromLedger` sem `allowForgotten` retorna `nota_esquecida`; restauração de backup antigo deve rodar `reconcileSuppression` antes de expor.
- **Falha**: sem mutação parcial; restore ledger em falha reverte consumo da confirmação (compensação `used_at=NULL`).

## 3. Retenção mínima, fingerprint e relearn explícito

- **Supressão mínima**: `forgotten_notes.statement_hash = sha1(normalizeWs(statement).toLowerCase())` por projeto; impede reimportação (`syncFromGit`/`restoreNoteSnapshot`) e reaprendizagem (`saveVerifiedNote` rejeita `nota_esquecida` para qualquer fonte).
- **FORGET = PURGE (hash-only)**: ambos gravam `statement=''`, `content_retained=0` e `fingerprint_json` — nenhum conteúdo sensível original é retido em novos marcadores. A diferença permanece na autorização/auditoria: PURGE exige admin single-use/`confirm:true`, limpa mais derivados e grava `note.purged`/`mode='purge'`; FORGET grava `note.forgotten`/`mode='forget'`. Marcadores legados com `content_retained=1`/`statement` podem existir e seguem funcionando (documentado como legado; não são reescritos automaticamente).
- **Fingerprint não reversível**: `fingerprint_json`/`fingerprint` contém apenas hashes (`statementHash` + SHAs de shingles normalizados de 2–3 palavras). Serve para detectar resíduos sem proveniência (whiteboard/knowledge/snapshots/slots) em `scanSuppressionResidues`/`buildImpactReport`/`redactWhiteboardResidues` sem reter/reproduzir o statement. **Limitação**: marcadores legados sem fingerprint não permitem detecção por similaridade (apenas por statement textual legado ou hash exato).
- **Leitura por hash**: `redactSuppressedText`/`redactSuppressedSlot` redigem texto de slot/derivados quando o hash normalizado do texto/linha casa com marcador suprimido (ou por statement textual legado), mesmo com `statement=''`. Aplicado em `slotContext`, `searchNotes`/`searchSlots`, `buildStableBlock`/`buildDynamicBlock`/`inject`/`workingState` e `GET /v1/slots`; `searchNotes` também omite notas cujo hash esteja suprimido.
- **`removeSuppressionMarkers`**: opção explícita admin (rota purge exige `body.removeSuppressionMarkers===true` + capability/confirmação admin); remove marcadores do projeto e registra `unsuppress` no outbox/journal. Nunca é automático em purge. Mesmo assim, cópias antigas (backup/Git/logs/outros sistemas) podem permanecer — não há promessa de apagamento absoluto físico.
- **Relearn explícito**: `saveExplicit(..., { allowForgotten: true, config })`, `restoreNotes(..., {allowForgotten:true, config})`, `restoreFromLedger(..., allowForgotten:true)` ou `/v1/remember` `{allowForgotten:true, confirm:true}` removem o marcador do projeto, enfileiram `unsuppress`, gravam no journal e auditam `note.relearned` (sem statement). Extração/modelo nunca recebem `allowForgotten`.
- **Global**: nota global esquecida cria marcador/evento em todos os projetos existentes afetados; nota local não afeta outros projetos; notas globais não relacionadas permanecem compartilhadas.
- **Auditoria**: `ledger_events` preservados/ordenados; payloads antigos redigidos (`[removido]`) em forget/purge; novos eventos só IDs/hashes/mode. `cognitive_events` é imutável (não mutado; sem statement novo). `model_calls` sem conteúdo.

## 4. Outbox transacional e journal determinístico (E7.1)

- **Outbox SQLite (`suppression_outbox`)**: cada evento (`suppress`/`unsuppress`) é inserido na mesma transação que altera `forgotten_notes`/nota (forget, purge, relearn, restore/ledger/reconcile). Campos: `event_id` único, `journal_seq` monotônico (máximo observado em meta/outbox/journal + 1), `project_id`, `statement_hash`, `op`, `note_id`, `scope`, `fingerprint_json`, `created_at`, `ack_at`. Nenhum sidecar é escrito dentro da transação.
- **Flush pós-commit (`flushSuppressionOutbox`)**: chamado onde aplicável após commit (rotas HTTP de forget/purge/restore/remember/ledger-restore, funções de domínio com `config`, boot/reconcile, scan). Grava o journal em ordem determinística `(journal_seq, ts, event_id)` com escrita atômica `tmp + fsync + rename` (e fsync do diretório best-effort); marca `ack_at` somente após gravação válida; eventos já presentes no sidecar (mesmo `event_id`) não duplicam; falha de I/O mantém pendente para retry/boot e registra diagnóstico sanitizado em `suppression_journal_last_error`. `inTransaction` adia o flush para não escrever sidecar dentro de tx. Sem `config`, a operação ainda registra o outbox no DB e o próximo boot/flush com config sincroniza.
- **Journal v1 (`suppression-markers.jsonl`)**: hash-only, linhas JSON com `{v:1, event_id, journal_seq, op, action, project_id, statement_hash, note_id, scope, fingerprint, ts}`; nunca statement/conteúdo.
- **Leitura tolerante**: linha final truncada/JSON parcial é ignorada (`truncatedTail`) sem perder o prefixo válido; linha final válida sem `\n` é aceita e reparada (`missingTrailingNewline`); linhas inválidas no meio são contadas (`corruptLines`, `readable=false`); duplicatas por `event_id` são deduplicadas (`duplicateIds`); eventos fora de ordem são detectados (`outOfOrder`) e reordenados deterministicamente; semântica **último evento vence** por `(project_id, statement_hash)`.
- **Convergência (`syncSuppressionJournal`/`syncSuppressionMarkers`/`reconcileSuppression`)**: funde outbox + journal + DB de forma idempotente; importa eventos válidos do journal para o outbox (ack); garante outbox para marcadores legados (calculando fingerprint do statement legado quando aplicável, sem gravar statement); aplica `suppress` (insere marcador hash-only se ausente) e `unsuppress` (remove marcador sem ressuscitar nota) em `forgotten_notes`; recalcula `journal_seq` máximo observado; converge em reaberturas/restaurações.
- **Sidecar ausente**: se outbox/marcadores existem, o flush reconstrói o journal hash-only sem perder supressão. Se o journal era esperado (`suppression_journal_expected=1`) e não há evidência para reconstruí-lo (sem outbox/marcadores), marca incerteza (ver seção 5).
- **Recuperação determinística coberta por testes**: rollback antes do commit não gera outbox/sidecar; commit sem flush + flush no boot grava exatamente uma vez; linha final parcial/sem newline/linha inválida no meio são reparadas preservando válidos; duplicados/fora de ordem convergem pelo último evento; relearn→suppress converge; backup pré-forget reconciliado suprime antes de expor.

## 5. Incerteza e bloqueio de exposição

- **Flags/meta**: `suppression_journal_uncertain=1` e `suppression_uncertain:<projectID>=1` sinalizam incerteza quando o journal era esperado e está ausente/corrompido sem reconstrução segura (ver também `verifyBackup`). `isSuppressionUncertain(store, projectID?)` consulta as flags.
- **Bloqueio até reconciliação**: enquanto incerto, leitura/injeção retornam vazio/bloqueado para o projeto: `searchNotes`/`searchSlots` → `[]`; `slotContext` → `""`; `stableNotes`/`buildStableBlock` → sem notas; `buildDynamicBlock`/`inject` → bloco sem conteúdo; `workingState` → aviso sem conteúdo; rotas `GET /v1/notes`/`GET /v1/slots` → `[]` + `suppressionUncertain:true`; `POST /v1/rag/retrieve` → `items/channels` vazios + `suppressionUncertain:true`. `reconcileSuppression` bem-sucedido limpa as flags; falha/incerteza persiste.
- **Backup/journal (`verifyBackup`)**: lê o journal no contexto do `config` (sem mutar backup/DB reais) e compara com os marcadores do backup (cópia isolada temporária). `checks` aditivos: `suppressionJournal` (`present`, `readable`, `events`, `corruptLines`, `truncatedTail`, `effectiveSuppressions`, `missingMarkers`, `legacyExpected`), `suppressionUncertain`, além de `residualSuppressedNotes`/`suppressionOk` (notas ativas do backup que casam com marcadores do backup **ou** com supressões efetivas do journal). Erros sanitizados: `residuos_suprimidos`, `suppression_journal_diverge` (backup sem marcador exigido pelo journal), `suppression_incerta` (journal ausente quando esperado ou corrompido). DB legado sem sidecar e sem expectativa de journal (`suppression_journal_expected`/outbox ausentes) permanece `ok=true` (backup-restore 2/0 preservado). Restaurar backup antigo: copiar para DB temporário → abrir `Store` → `reconcileSuppression(store, config)` → só então servir/injetar.
- **Observabilidade**: `scanSuppressionResidues(store, config, projectID?)` retorna contadores sanitizados (`markers`, `activeNoteResidues`, `whiteboardPotential`, `snapshotResidues`, `knowledgeResidues`, `slotResidues`, `uncertain`) sem reproduzir conteúdo; detecta knowledge/snapshots por hash exato e whiteboard/slots por hash/fingerprint (shingles), sem apagar/redigir (dryRun). Exposto em `--check` (`suppressionResidues`). `buildImpactReport` (dryRun) usa fingerprints e limitações sem statement.

## 6. Recuperação, backup e Git

- **Boot**: `main.ts` executa `reconcileSuppression(store, config)` após abrir DB/reembedar: sincroniza outbox/journal, suprime notas ativas/reimportadas que casam com marcadores, redige derivados/whiteboard e audita `note.suppressed_reconciled` sem conteúdo; flush pós-commit grava o journal.
- **Backup antigo**: fluxo recomendado acima. `verifyBackup` integra journal (seção 5); resíduos físicos no arquivo de backup permanecem documentados (não são apagados).
- **Git**: `syncFromGit`/`restoreNoteSnapshot(mode="sync")` respeitam `forgotten_notes`; restore/relearn explícito no ledger usa `releaseSuppressionMarker` na tx e flush pós-commit; purge/forget mantêm hash bloqueando importações futuras; histórico Git/commits antigos não são reescritos.
- **Plugin**: `plugin/index.ts` `applyInjection` substitui o bloco `stable` existente in-place quando texto/hash muda (sem duplicar e sem manter texto antigo), remove o bloco quando vazio, e substitui o `dynamic` marcado (`memoria-dinamica`) sem acúmulo; o hook `context` renova `client.inject` a cada contexto (para detectar hash novo após esquecimento) e tools `memory_*` invalidam `pending.injection`. O prompt/cache do modelo no OpenCode permanece fora de controle do memd.

## 7. Limites honestos

- `cognitive_events` é imutável; histórico Git/commits antigos; backups físicos antigos (não apagados); logs rotacionados; caches/prompt/modelo do OpenCode fora de controle do memd.
- Marcadores legados com `statement`/`content_retained=1` e sidecars antigos sem fingerprint continuam suportados, mas não são reescritos/minimizados automaticamente nem permitem detecção de similaridade por fingerprint.
- Em purge/forget `removeTurns=false`, a linha do slot permanece com texto/FTS/JSON redigidos; `removeTurns=true` remove fisicamente. Leitores (`slotContext`/`searchSlots`/`inject`/`GET /v1/slots`) suprimem também por hash/fingerprint mesmo se uma cópia física ainda contiver o texto.
- Backups antigos/commits Git antigos/logs rotacionados/caches OpenCode podem conter cópias físicas; reconciliação/redação no boot e `verifyBackup` não apagam cópias externas — nada garante apagamento absoluto.
- Falha de I/O no flush mantém outbox pendente e registra erro sanitizado; não há perda silenciosa, mas o sidecar pode ficar defasado até retry/boot.

## 8. Verificação

- `memd/test/v08-privacy-forget.test.ts`: T7.1–T7.36 (36 testes) cobrindo archive/replace/forget/purge/restore, FTS/embeddings/aliases/grafo/snapshots/whiteboard/knowledge, extração e LLM em voo, Git temp, backup antigo + reconcile, dryRun/recibo sanitizado, cadeia cognitiva/ledger, global compartilhado, resíduos, relearn explícito, banco legado, cancelamento de confirmação, preservação de planos/tarefas, não reinjeção por todos os canais e T7.36 (purge default redige slots/FTS preservando linha/conteúdo independente; removeTurns=true remove slot; marcador hash-only).
- `memd/test/v08-e71-privacy-consistency.test.ts`: E71.1–E71.12 (12 testes): rollback antes do commit; commit sem flush + idempotência; parcial/truncado/sem newline/linha inválida + reparo atômico; sidecar ausente (reconstrução) e incerteza/bloqueio de leitura/RAG/inject/slots + reconcile; duplicados; fora de ordem; relearn→unsuppress→suppress + extração bloqueada; backup pré-forget + reconcile; FORGET×PURGE×RESTORE×RELEARN hash-only/auditoria; `files_json` + FTS + slot tardio; `verifyBackup` journal consistente/resíduo/divergência/incerteza/legado; fingerprint sem reproduzir statement.
- `plugin/test/injection-refresh.test.ts`: substituição in-place do bloco stable por hash novo, remoção de stable vazio, dynamic sem duplicação e dois cenários com fake server local (contexto read-only e writer + invalidação `pending.injection` após tool `memory_*`).
- Ajustes legados documentados (sem enfraquecer asserções): `v08-privacy-forget` T7.35 e `describe` T7.1–T7.36; `v041-e5-integrity` e `privacy-forget` 02B/02C validam marcador por `statement_hash` com `statement=''`/`content_retained=0`; purge valida `note.purged`.
- Suítes correlatas permanecem verdes: `privacy-forget` (4), `backup-restore` (2), `v08-e61-consolidation` (9), `v08-authz` (34), `v041-e5-integrity` (4), `v08-job-recovery`, `v08-turn-atomicity`, `v040-*`/`security`, `coordination/cognition`, `plugin/test` e benchmarks.

## 9. E8.9 — `legacy_orphans` (quarentena) coberto por privacidade

- `legacy_orphans` (payload de linhas órfãs quarentenadas na migração v2) passou a ser redigido por `scrubLegacyOrphans` em `memd/src/core/retention.ts`, sem apagar linhas:
  * **forget/purge (transacional, via `cleanupDerivedArtifacts`)**: com statements/noteIDs em memória, redige campo a campo (`[removido]`), remove referências a `noteIDs`/`note_id`/`noteID`/`source_note_ids` preservando campos independentes/metadados (`table_name`, `row_id`, `reason`, `created_at`, título/contexto não relacionados). Notas globais usam `matchAnyProject`; órfãos de projeto existente não afetado ficam intactos; órfãos cujo `project_id` não existe mais em `projects` são redigidos quando casam por statement/noteID (evita resíduo sensível de projeto removido).
  * **reconcileSuppression (pós-backup/restauração)**: usa marcadores hash-only/fingerprint (hash do statement + shingles 2–3 palavras); se o payload contém resíduo por hash/fingerprint, substitui o payload inteiro por `{"redacted":true,"reason":"politica_privacidade"}`; órfãos independentes permanecem intactos. `legacyOrphansRedacted` é somado ao resultado.
  * **dryRun/scan**: `buildImpactReport` expõe `counts.legacyOrphanEntries`/`counts.legacyOrphanResidues` (e `legacyOrphanResidues` no topo) sem mutar; `scanSuppressionResidues` expõe `legacyOrphanResidues` sem mutar e sem reproduzir statement.
  * **relatórios**: `checkDatabaseIntegrity`/`--check` continuam apenas contando órfãos por tabela (sem payload/statement); backups após forget/purge não contêm statement em `legacy_orphans`; cópia de backup antigo deve passar por `reconcileSuppression` antes de expor.
- `removeSuppressionMarkers`/relearn: órfãos já redigidos não recuperam conteúdo; não há promessa de apagar cópias externas/backups antigos. Testes E8.9 em `memd/test/v08-e89-consolidation.test.ts`.
