# Contexto, uso, relevância e orçamento (E9)

> Complemento ao [SISTEMA.md](SISTEMA.md) e ao [MULTIRAG.md](MULTIRAG.md). Referência arquitetural: segundo estudo do Dot (memória orientada por estado/decisão do AFM: OBSERVE/SELECT/FOCUS/REASSESS/EXPLORE/SUSPEND/RESUME, verificação e conclusão; recuperação frequentemente cortada sem crédito; uso efetivo observável versus desconhecido; validade/frescor por tipo de memória).

Este documento descreve o comportamento implementado na E9 (v0.8) sem alterar a FSM do AFM, os pesos de atenção, a configuração neural/RL ou o plano oficial. Nada aqui alega ganho cognitivo sem evidência: benchmarks medem mecanismos determinísticos e invariantes.

## 1. Seis momentos da memória

O funil distingue explicitamente seis momentos. O crédito de uso só ocorre no último (`utilizada`) e apenas quando há evidência observável.

| Momento | Definição | Onde aparece |
| --- | --- | --- |
| **Armazenada (stored)** | Notas válidas/elegíveis no escopo do projeto (`valid=1`, `archived=0`, projeto ou `scope='global'`) após privacidade/supressão. | `contextBudget.funnel.stored`, `contextBudget.storedNotes`, `telemetry.stages.storedNotes`, `telemetry.funnel.stored` (contagem; sem conteúdo). |
| **Recuperada (retrieved)** | Candidatos devolvidos pelos canais antes do orçamento (reflexo/RAG/plano/atenção/gatilhos). | `DynamicBlock.stages.retrievedNoteIDs`, `retrieval_usage.retrieved_note_ids_json`, `telemetry.stages.retrievedNotes`; `RagRetrievalResult.retrieved`. |
| **Selecionada (selected)** | Itens que passaram pelo orçamento/cotas do Multi-RAG e pelo plano/atenção antes de entrar no texto. | `DynamicBlock.stages.selectedNoteIDs`, `retrieval_usage.selected_note_ids_json`, `telemetry.stages.selectedNotes`. |
| **Incluída (included)** | Itens efetivamente escritos no bloco dinâmico (`onInclude`). Compatível com o contrato legado `dynamic.noteIDs`/`retrieval_usage.note_ids`. | `DynamicBlock.noteIDs`, `retrieval_usage.note_ids`, `included_note_ids_json`, `telemetry.stages.includedNotes`. |
| **Entregue (delivered)** | Incluídos cujo conteúdo está presente no texto final entregue (prefixo normalizado do enunciado/instrução/título localizado no bloco). | `DynamicBlock.stages.deliveredNoteIDs`, `retrieval_usage.delivered_note_ids_json`, `telemetry.stages.deliveredNotes`. |
| **Utilizada (used)** | Uso efetivo observável no turno/resultado: `usedNoteIDs` explícito ou referência determinística no texto/ações/evidências; caso contrário `unknown`. | `retrieval_usage.used_note_ids_json`, `telemetry.usedStatus/usedSource/usedCount`, `EndTurnResult.usedNoteIDs/usedStatus`. |

A memória pode ser recuperada e frequentemente cortada pelo orçamento (ou apenas entregue) **sem receber crédito**. O relatório de orçamento expõe `omittedCandidates`, `omittedByBudget`, `truncated` e `sections` para não mascarar cortes.

## 2. Uso observável × desconhecido

`utilizada` **não** é presumida por entrega nem por sucesso da tarefa:

1. **Explícito**: `EndTurnInput.usedNoteIDs` (ou `POST /v1/turn/end` `usedNoteIDs`) é intersectado com os IDs entregues na injeção daquele slot.
2. **Referência determinística e conservadora** (quando não há lista explícita): procura no texto/ações/evidências do turno (`assistantText`, ações/ferramentas, arquivos, comandos, erros) por:
   - ID da nota (token exato);
   - statement normalizado completo (quando ≥ 8 caracteres);
   - alias de `note_aliases`;
   - termos de conteúdo suficientes (≥ 75% dos termos significativos, mínimo 2; ou termo único longo ≥ 8), creditando apenas quando há **um único candidato inequívoco** e nenhuma correspondência direta. Correspondência direta (ID/statement/alias) tem prioridade e não é combinada com termos ambíguos.
3. **Desconhecido**: sem lista explícita e sem referência observável, `usedStatus="unknown"`, `used_note_ids_json` não recebe IDs, `notes.use_count`/`last_used_at`/`importance` não são alterados e `memory_utility`/`memory_outcomes` não recebem crédito.
4. **Fallback legado**: somente quando **não existe telemetria de injeção (`stageFunnel`) para o slot** (ex.: `startTurn` + `endTurn` sem `inject`), mantém-se o contrato histórico de `reflex_json`. Em fluxo real com `inject`, esse fallback não é usado.

`outcomes.attributeStepOutcome` credita, para linhas com `telemetry_json.stageFunnel=true`, apenas `used_note_ids_json` (uso observável). Linhas legadas sem telemetria de injeção continuam usando `note_ids` para compatibilidade. `use_count` só incrementa para IDs válidos, não suprimidos (`forgotten_notes`) e efetivamente observados.

## 3. Ranking, importância e explicação determinísticos

Implementação em `memd/src/core/ranking.ts` (extraído para evitar ciclo `notes↔search`):

- `noteImportance(note, ts)` é determinística: base por tipo (`decisao 0.7`, `preferencia/restricao 0.65`, `comando/licao 0.6`, `fato 0.55`), confirmações até 2, `times_seen` até 5, `use_count` até 10, penalidades para hipótese e para idade > 180 dias sem uso; clamp `[0.05, 1]`.
- `explainNoteRanking(note, projectID, ts, { stale?, policyBoost?, policyIntent? })` reconstrói:
  `boost = status × projectScope × confirmations × useCount × importance × age × validity × policy`.
  `factors` expõe cada fator; `validity` expõe estado/frescor/suficiência de evidência; `policyIntent`/`policyBoost` são opcionais e auditáveis.
- Ordem determinística (`compareRankedNotes`): `score desc → importance desc → use_count desc → updated_at desc → id asc`. `vectorSearch` desempata `score desc → noteID asc`; a base FTS também recebe desempate determinístico antes do RRF.
- `markNotesUsed` filtra `valid=1` e suprimidas, incrementa `use_count`/`last_used_at` e recalcula `importance` com `noteImportance`.
- `SearchHit.explanation` inclui `explanation` (fatores, `validity`, político quando aplicada).

### Validade e frescor por tipo

`noteValidity`/`noteEvidenceSufficiency` distinguem memória útil para investigação de evidência suficiente para declarar sucesso:

- `valid_until ≤ ts` → `expirada` (fator de validade 0,25; `sufficientForSuccess=false`; `insufficient`);
- `status='hipotese'` → `hipotese` (fator adicional 0,8; `sufficientForSuccess=false`; `investigation_only`);
- `stale` (revalidação) ou origem ferramenta → `desatualizada` (fator 0,65/0,7; `sufficientForSuccess=false`);
- confirmada, não expirada, não stale e não ferramenta → `atual/valida`, `sufficientForSuccess=true`.

Política por tipo (`typePolicy`): preferência até revogação; convenção/restrição enquanto vigente; decisão até substituição; resultado de teste enquanto condições aplicáveis; hipótese até confirmar/refutar; estado de tarefa até mudança significativa; experiência/lição sujeita a revalidação. A validade/frescor aparece na explicação do ranking (`explanation.validity`), no `RetrievedItem.metadata` do canal semântico (`validity`, `freshness`, `evidenceSufficiency`) e na telemetria de injeção (`evidence` + `deliveredValidity`, sem statements). O gate G de `bench/run.ts` (confirmada antes de hipótese) foi preservado.

## 4. Política de recuperação orientada pelo estado/ação do AFM

Implementação read-only em `memd/src/core/retrieval-policy.ts`, integrada ao `rag/orchestrator.ts` (consulta aumentada por termos fixos do template, canais extras elegíveis respeitando `rag.*`/privacidade, boosts por canal/tipo/status/prioridade/frescor/evidência) e ao ranking (`retrievalPolicyNoteBoost`). **Nunca** escreve em `attention_states`, `attention_decisions`, `task_snapshots` ou `plans`.

| Estado/ação/intenção | Prioridades típicas | Canais preferidos | Expansão fixa | Notas |
| --- | --- | --- | --- | --- |
| OBSERVE / observe | objetivo, requisito, restrição, contrato | planning, semantic, document | objetivo/requisitos/restrições/critérios | — |
| SELECT / select (ações transitórias) | prioridade, dependência, pendência, passo | planning, semantic, procedural | prioridades/dependências/pendências/próximo passo | `SELECT` é ação transitória, não estado persistido |
| FOCUS / focus/continue | hipótese, código, última tentativa, erro | semantic, code, episodic | hipótese atual/código relevante/última tentativa | — |
| REASSESS / reassess/reconsider | tentativa, erro, hipótese, descartada, falha | episodic, planning, semantic, code | tentativas anteriores/erros/hipóteses descartadas/falha | prioriza histórico investigativo |
| EXPLORE / explore | alternativa, experiência, episódio, abordagem | episodic, semantic, document | alternativas/experiências semelhantes/abordagens | — |
| SUSPEND / suspend | estado confirmado, trabalho parcial, próximo passo, checkpoint | planning, semantic, episodic | estado confirmado/trabalho parcial/próximo passo | — |
| RESUME / resume (ação) | checkpoint, mudança, freshness, stale | planning, episodic, semantic | checkpoint/mudanças durante pausa/freshness/stale | `freshnessFirst=true`; estado FOCUS + ação `resume` persistida |
| Verificação / `intent=verification` | critério, aceite, evidência, teste | planning, procedural, document, semantic | critérios de aceite/evidências/testes | `evidenceStrict=true`; penaliza hipótese/stale/expirada |
| Conclusão / `intent=completion` | resultado, limitação, evidência, conclusão | planning, document, semantic | resultados comprovados/limitações/evidências | `evidenceStrict=true` |

A intenção é derivada nesta ordem: intenção/ação explícita (`intent`/`attentionAction` no corpo de `/v1/inject`/`/v1/rag/retrieve`), última ação persistida em `attention_decisions`, e estado atual em `attention_states` (consulta somente leitura; sem `ensureAttentionState`). Sem estado/ação ou com `attention.enabled=false`, aplica-se `policy.intent="generic"` (sem expansão, canais extras ou boosts). O AFM continua sendo o único dono das transições; a política apenas orienta a recuperação.

**Telemetria sanitizada**: `retrievalPolicy`/`policy` expõem `source`, `state`, `action`, `intent`, `priorities`, `channels`, `queryExpansionTerms` (termos fixos do template), `queryAugmented` booleano, `freshnessFirst`, `evidenceStrict`, `reasons`. A consulta do usuário, statements e segredos **nunca** são ecoados nem persistidos nesses campos.

## 5. Orçamento nominal × efetivo × compacto

Fonte única: `resolveContextBudget(config, compact)` em `memd/src/config.ts`.

- **Reconciliação do "2300" histórico**: `2300` é a soma dos **tetos nominais das seções dinâmicas** — `580` (especialização/adaptação/foco) + `560` (snapshot/estratégias) + `360` (plano/mapa) + `800` (whiteboard) = `2300` — e não um orçamento efetivo paralelo. As seções **disputam** o teto compartilhado de `1400` tokens dinâmicos (`min(injection.dynamicTokens=1400, rag.maxContextTokens=1400)`), então o total padrão real é `800` estáveis + `1400` dinâmicos compartilhados = `2200` (com `rag.enabled=false`, `800 + 1400 = 2200`; o teto do RAG limita o dinâmico, não soma). A soma nominal 2300 só seria atingível se as seções não competissem pelo mesmo espaço.
- **Hard caps por seção**: `preferenceTokens=220`, `projectTokens=420`, `taskTokens=140`, `planTokens=180`, `whiteboardTokens=800`, `maxHypotheses=2`, `agents.*` (220/180/180/140), `snapshot.*` (420/220).
- **Perfil compacto** (reduz estável/dinâmico/RAG/plano/quadro/agentes/snapshot): stable ≤ 350, dynamic/rag ≤ 450, plan ≤ 120, whiteboard ≤ 300, preference/project/task ≤ 350, agents adaptive ≤ 120 / dynamic ≤ 100 / specialization ≤ 100 / strategies ≤ 100, snapshot executive ≤ 220 / compact ≤ 220 (render compacto continua limitado a 180 tokens). `agents.ts` e demais construtores respeitam orçamento zero (sem mínimos ocultos).
- **Distribuição**: cotas por canal do Multi-RAG (`planning 14%`, `semantic 25%`, `procedural 7%`, `episodic 16%`, `temporal 6%`, `code 15%`, `document 7%`, `graph 10%`), `maxItemsPerChannel`, redistribuição em ordem de score; seções do bloco dinâmico registram `allocatedTokens`, `usedTokens`, `truncated`, `omitted` e motivo.
- **Truncamento/desperdício**: `contextBudget.used`/`wasted` reconciliam com o efetivo (`used + wasted = effective`); `truncated` cobre seção truncada, omissão por orçamento, candidatos recuperados não incluídos e teto atingido; `omittedCandidates`/`omittedByBudget` e `rag.candidates/selected/channels` ficam na telemetria.
- **Reserva estrutural**: o plano ativo e o snapshot essencial (recortes builder/planner) reservam espaço antes das seções opcionais no bloco dinâmico; o snapshot é renderizado com o recorte do papel e só é marcado como injetado se `appendBlock` realmente o incluir. Assim, o perfil compacto respeita `dynamic ≤ 450` sem rejeitar `recorte_planner` nem quebrar deduplicação/reinjeção.
- **Telemetria**: `InjectResult.contextBudget`/`budget` e `retrieval_usage.telemetry_json` guardam `nominal`, `effective`, `used`, `wasted`, `sections` (contagens/tokens/truncado), `funnel`, `retrievalPolicy` sanitizada, `evidence` e `deliveredValidity` (IDs/estado/frescor). Sem consulta/statement bruto.

## 6. Degradação semântica controlada (T10)

`embeddings.ensureQueryEmbeddingDetailed` retorna `{ ok, status, degraded, reason?, fallback?, model? }` com `status` em `ok|disabled|no_query|restricted|unavailable|not_checked`. Em indisponibilidade/erro do provedor, não grava `query_embeddings` inválido, sinaliza degradação (`degradation` em `InjectResult`; `semanticProvider`/`degradation` em `/v1/inject`, `/v1/rag/retrieve`) e mantém o fallback lexical/hash local (`privacy.restricted` bloqueia o provedor externo sem chamada). `ensureQueryEmbedding` booleano foi preservado para compatibilidade.

## 7. Testes T9

`memd/test/v08-ranking-usage.test.ts` (11 testes):

- E9.1 funil sob orçamento apertado + `retrieval_usage`/telemetria;
- E9.2 `used=unknown` sem crédito, referência observável e `usedNoteIDs` explícito, cortados não creditam, replay idempotente e fallback legado sem `inject`;
- E9.3 `attributeStepOutcome` só credita uso observável (delivered sem uso não gera `memory_utility`/`memory_outcomes`);
- E9.4 ranking determinístico, explicação reconstrutível, `markNotesUsed`/importance e inválida/suprimida;
- E9.5 orçamento nominal×efetivo/compacto, `rag.enabled=false`, agentes com orçamento zero;
- E9.6 distribuição/truncamentos/desperdício e IDs omitidos fora de included/delivered/crédito;
- E9.7 degradação semântica (provedor 500 local, porta fechada/restricted sem chamada e sem query embedding inválido) + rotas;
- E9.8 defaults neurais/RL/pesos de atenção inalterados;
- E9.9 seis momentos com `stored`, nota inválida fora e memória cortada sem crédito;
- E9.10 política AFM (`REASSESS`, `RESUME`, verificação, fallback genérico) read-only (snapshot de tabelas AFM inalterado);
- E9.11 validade/frescor: expirada/hipótese/desatualizada vs confirmada/válida, gate de ranking e telemetria.

Regressões obrigatórias: `token-budget`, `context-budget-exposure`, `v08-privacy-forget` (T7.1–T7.36, incluindo T7.35/T7.36 sem vazamento de consulta), `v08-e71-privacy-consistency`, `v08-e89-consolidation`, `v08-attention-integrity`, `v041-e2-integrity`, `backup-restore`, `turn-idempotency`, `v08-turn-atomicity`, `v08-job-recovery`, `outcomes`, `rag`, `agent-context`, suíte `memd/test`, `plugin/test`.

## 8. Benchmarks — antes/depois (números reais)

Sem alegação de ganho cognitivo: os benchmarks abaixo são determinísticos/sintéticos e medem mecanismos/invariantes. "Antes" = baseline do checkpoint E8.9; "E9" = execução E9; "E10" = execução atual (Rodadas A+B, inclui o gate `bench:ci`).

| Benchmark | Antes (baseline E8.9) | E9 | E10 (atual) | Observação |
| --- | --- | --- | --- | --- |
| `bench/run.ts` | PASSOU | PASSOU | PASSOU | Gate G (confirmada antes de hipótese) 36/36; tokens estáveis 300/dinâmicos 360 (≤1400). |
| `bench/strategies.ts` | PASSOU (0,967; 30 validadas; dynamic 257) | PASSOU (0,967; 30 validadas; dynamic 257) | PASSOU (0,967; 30 validadas; dynamic 257) | Sem regressão. |
| `bench/experience.ts` | PASSOU (8/8 vs 3/8 vs 3/8; 26 tokens/estratégia) | PASSOU (8/8 vs 3/8 vs 3/8; 26 tokens/estratégia) | PASSOU (8/8 vs 3/8 vs 3/8; 26 tokens/estratégia) | Sem regressão. |
| `bench/attention.ts` | PASSOU (6/6 vs 0/6; 0 vs 12 desperdícios; 3 checkpoints/retomadas) | PASSOU (mesmos números) | PASSOU (mesmos números; stale 1; sinais 6; exploração 3) | Pesos/FSM inalterados. |
| `bench/attention-sim.ts` | PASSOU (11708/4364; 50,6%/-4,915; aprendido 54,7%/-4,682; oráculo 54,4%/-4,699) | PASSOU (mesmos números/pesos) | PASSOU (mesmos números/pesos) | Determinístico; sem alegação de ganho. |
| `bench/coordination.ts` | PASSOU (14/14) | PASSOU (14/14) | PASSOU (14/14) | — |
| `bench/cognition.ts` | PASSOU (23/23) | PASSOU (23/23) | PASSOU (23/23) | — |
| `bench/continuity.ts` | PASSOU (100%/40%; 723/277 tokens) | PASSOU (100%/40%; 723/277 tokens) | PASSOU (100%/40%; **737/292 tokens**) | +14/+15 tokens vêm da linha de ausência da E10 (`memoryAbsence`/“Nenhuma memória relevante encontrada para esta consulta.”, ~15 tokens por `ceil(chars/4)`) injetada quando `memoryFound=false`; aceite 100% vs 40% e gate `with_context_tokens_bounded ≤1800` mantidos. |
| `bench/caaa.ts` | PASSOU | PASSOU | PASSOU | Tetos por camada preservados. |
| `bench/snapshot.ts` | PASSOU (dynamic 510/452/523; snapshot 107/68/...) | PASSOU (dynamic 510/385/421; snapshot 107/68/143) | PASSOU (dynamic **525/400/435**; snapshot 107/68/143) | Compacto reduz agentes/plano e reserva snapshot; gates `recorte_builder=1`, `recorte_planner=1`, dedup/reinjeção/prefixo estável=1, `tokens_*` e `dynamic_planner=435 ≤450` passam. O acréscimo de +15 tokens por recorte vem da linha de ausência da E10 (`memoryFound=false` nesse cenário; ~15 tokens por `ceil(chars/4)`), com snapshot tokens inalterados (107/68/143); 510/452/523 é baseline histórico anterior. |
| `bench/alias-recall.ts` (histórico E9, cópia do banco real) | — | com aliases 179/233 (76,8%); sem 35/233 (15,0%); controle 103/211 (anterior 184/233=79,0%; 103/210) | — | **Baseline histórico (não-CI, não comparável ao congelado E10)**. Fonte era cópia do banco real (`MEMD_DB`); o banco tinha 211 notas válidas depois (vs 210) e o ranking E9 aplica validade/desempate determinístico. Não é portão; pequena variação documentada, sem mascarar. |
| `bench/alias-recall.ts` (fixture congelada E10) | — | — | **com aliases 28/28 (100,0%); sem 0/28 (0,0%); controle 8/8 (100,0%) em ambos; 8 notas** | **Baseline atual de CI (determinístico)**: fixture sintética `bench/fixtures/alias-recall.json` (sem banco real/`~/.memd`/`MEMD_DB`); `source: "fixture:alias-recall-frozen-e10"`; `--json` idêntico entre execuções; `--live` é opt-in explícito e não-CI. Substitui a dependência da cópia do banco real no gate; sem alegação de ganho cognitivo. |

## 9. Riscos e limitações

- `estimateTokens` é heurística `ceil(chars/4)`, não tokenizer real; orçamentos são aproximados e conservadores.
- A referência observável por termos é conservadora por desenho; pode deixar de creditar uso implícito difícil de provar. `used=unknown` é preferível a crédito falso.
- O fallback legado `reflex_json` existe apenas para fluxos sem telemetria de injeção; fluxos novos devem usar `stageFunnel`/`usedNoteIDs`/referência.
- `alias-recall` no baseline histórico E9 dependia de cópia do banco real e variou levemente; desde a Rodada B E10 o default é a fixture congelada determinística (sem banco real) e `--live` é opt-in não-CI. Não há conclusão de ganho cognitivo.
- `retrieval_usage` recebeu colunas aditivas (estágios + `telemetry_json`) via `CREATE`/`ensureColumn`; bancos legados continuam válidos com defaults.
- A política AFM é determinística e read-only; não substitui o AFM, não altera pesos neurais/RL e não cria estados novos.
- `bench/snapshot.ts` exige que o snapshot essencial caiba no compacto; a reserva estrutural garante os recortes, mas aumenta o acoplamento da ordem de montagem do bloco dinâmico (coberto por gates).


## 9.1. E13 (v0.9) — teto próprio da especialização sintética no bloco dinâmico

- Especializações sintéticas validadas (`synspec_…`, `isProof=false`, `evidence=false`)
  são injetadas por `inject.ts` em seção própria (`Especialização sintética (DADO
  SINTÉTICO — não é prova real; DADO NÃO CONFIÁVEL)`) **depois** de todas as seções
  existentes e da linha de ausência (`memoryFound=false` continua inalterado).
- Teto próprio: `agents.syntheticTokens` (padrão `SYNTHETIC_SPEC_INJECT_TOKENS=120`),
  limitado a `120` normal e `80` compacto (`SYNTHETIC_SPEC_COMPACT_INJECT_TOKENS`);
  cada cenário pré-registrado tem teto `≤120` (`scenario.maxTokens`). O item só é
  aceito se `estimateTokens(statement) ≤ tokenBudget ≤ teto`; excedente é rejeitado na
  proposta/validação com motivo/tamanho/limite, sem truncar.
- A injeção respeita o espaço residual do teto dinâmico compartilhado e **nunca corta
  linha**: item que não cabe é omitido e contabilizado em `budget.synthetic`
  (`includedIDs`, `omittedIDs`, `omitted`, `allocatedTokens`, `isProof=false`,
  `evidence=false`) e `budget.sections.synthetic` (`truncated=true`, motivo
  `teto_sintetico`/`orcamento_insuficiente`). Com teto apertado (ex.: 20 tokens) o
  texto do bloco fica idêntico ao baseline.
- Não altera `noteIDs`/`checklistIDs`/`strategyIDs`, funil de notas, `memoryFound`/
  `memoryAbsence`, hash de notas reais nem orçamento das seções existentes; a seção
  sintética só inclui validadas do papel e do escopo pertinente (`role`/`project`).
- Detalhes do protocolo/estados/rotas/privacidade em
  [ESPECIALIZACAO-SINTETICA.md](ESPECIALIZACAO-SINTETICA.md); benchmark determinístico
  `bench/synthetic-specializations.ts --json` cobre tokens preservados/omitidos,
  isolamento, separação de prova real e determinismo.

## 10. E10 — Rodada A (autenticidade, entrega, uso, política e continuidade)

- **Evidência/exit code/allowlist**: `isVerificationCommandText` usa parser seguro sem shell (rejeita `;`, `&&`, `||`, `|`, `&`, `>`, `<`, `$(...)`, `${...}`/expansões `$`, backticks, quebras de linha, wrappers `sh -c`/`bash -c`/`env`/`echo`/`true`/`false`/`exit` e flags inline `-e/-p`; `$()`/backtick também são recusados dentro de aspas duplas — `bun test "$(echo ok)"`/``bun test "`echo ok`"`` — e só aspas simples são literais permitidos), aceita atribuições iniciais e runners allowlistados (`bun`, `opencode-cli`, `npm`, `pnpm`, `yarn`, `node`, `pytest`, `cargo`, `go`, `make`, `tsc`, etc.) com ação de verificação; `exitCode`/`exit_code` numérico tem precedência absoluta (não-zero falha mesmo com `success:true`/`status: completed`), e `exitCode:0` só é sucesso sem flags de falha. Aplicado em critérios de plano e aceite.
- **Entrega preparada × aplicada**: `inject` gera `deliveryID` e persiste `delivery_status='prepared'` em `retrieval_usage`; `POST /v1/inject/ack` (bearer, rota de leitura, ownership por projeto/sessão/slot, idempotente) marca `applied`/`plugin_confirmed_at`/`applied_by_plugin`. O plugin só chama ack após `applyInjection` efetivo (não chama sem userText/injeção vazia/falha); prepared sem ack permanece `prepared`.
- **Uso declarado/inferido/desconhecido**: separado em colunas/telemetria (`declared_used_note_ids_json`, `inferred_used_note_ids_json`, `used_status`, `useClassification`/`useClassificationCounts`) e em `memory_outcomes` (`declared_note_ids`/`inferred_note_ids`). `usedNoteIDs` explícito → `declared`; referência distintiva inequívoca (statement completo ≥24 chars/ID/alias/termos distintivos ≥75%, sem termos genéricos) → `inferred`; coincidência genérica/sem referência → `unknown` sem crédito.
- **Política AFM**: `latestAction` só é considerada se `created_at >= attention_states.updated_at` e a ação for compatível com o estado atual; ação antiga/inconsistente é ignorada (`acao_afm_antiga_ignorada`), com fallback para estado/política genérica. Leitura estritamente read-only.
- **Ausência/revalidação/contradição/retomada**: ausência de memória expõe `memoryFound=false`/`memoryAbsence='no_relevant_memory'` e linha sanitizada no bloco preparado; validade expirada/stale/contestada marca `revalidationRequired=true`, `conflict=true` e `sufficientForSuccess=false` (revalidada volta a valer); retomada entre sessões preserva objetivo/restrições/checkpoint via snapshot/workingState/inject; provedor semântico local indisponível degrada em prazo curto para fallback local sem gravar `query_embeddings` inválido.
- **Testes**: `memd/test/v08-ci-contract.test.ts` (T10; Rodada A: E10.1–E10.10) + plugin `injection-refresh` (33/0) cobrindo ack, preparada-não-aplicada, allowlist/exit code, uso/coincidência, AFM antiga/recente, ausência, revalidação, contradição, retomada e prazo de degradação. CI/workflow, `bench:ci`, manifesto/artifacts e fixture congelada do alias-recall foram fechados na Rodada B (seção 11).

## 11. E10 — Rodada B (CI, benchmark determinístico, manifesto/artefatos e fixture congelada)

- **CI** (`.github/workflows/ci.yml`): `bun run typecheck` → `bun test memd/test` → `bun test plugin/test` → `bun run bench:ci` → `bun run bench:artifacts:check`; `permissions: contents: read`, `DEEPSEEK_API_KEY: ""`, sem segredos/release/publicação/push automáticos e sem mascaramento (`|| true`/`exit 0`). `bench:ci` roda os 11 benchmarks em ~6 s locais (timeout do job 15 min).
- **`bench:ci`** (`scripts/bench-ci.ts`): runner offline/determinístico sem shell, com exit code real por benchmark (`{ benchmark, command, exitCode, passed, signal, timedOut, error? }` em `--json`); falha/sinal/timeout/erro propagam exit != 0 (nunca força 0); resumo sanitizado. Lista: `run`, `strategies`, `experience`, `attention`, `attention-sim`, `coordination`, `cognition`, `continuity`, `caaa`, `snapshot`, `alias-recall` (fixture congelada). Thresholds/gates inalterados.
- **Manifesto/artefatos** (`scripts/versioned-results.ts --check`): offline, somente leitura, tolera ausência de `~/.memd/models`; valida manifesto ausente/inválido/schema, path traversal/caminho inválido, nome/extensão proibidos (inclusive `policy.excludedNames/excludedExtensions`), ausente, bytes/sha256 divergentes, extra não listado, segredo (`scanSecrets`), limite por arquivo (256 KB) e total (2 MB); diagnóstico sanitizado e exit != 0. `--root <dir>`/`VERSIONED_RESULTS_ROOT`/`checkVersionedResults(root)` permitem testes em tmpdir sem tocar `bench/results/versioned`. Baseline do repo: 37 artefatos, 494033 bytes, 9 datasets.
- **Baseline congelado do alias-recall**: fixture `bench/fixtures/alias-recall.json` (8 notas sintéticas) → 28 consultas de alias: **28/28 (100,0%) com aliases vs 0/28 (0,0%) sem aliases**; controle **8/8 (100,0%) em ambos**; `--json` idêntico entre execuções com `HOME`/`MEMD_DB` inválidos; `--live` explícito opcional (não-CI). O baseline E9 em cópia do banco real (179/233=76,8% vs 35/233=15,0%; controle 103/211) é histórico/não comparável.
- **Reconciliação de orçamento mantida**: `2300` nominais (`580` especialização/adaptação/foco + `560` snapshot/estratégias + `360` plano/mapa + `800` whiteboard) disputam `1400` dinâmicos compartilhados, resultando em `800` estáveis + `1400` dinâmicos = `2200` total (com `rag.enabled=false`); `2300` não é orçamento efetivo paralelo.
- **Testes**: `memd/test/v08-ci-contract.test.ts` (T10; E10.11–E10.18 cobrem CI, scripts, artifacts check real, falhas controladas em tmpdir, runner `bench:ci` simulado/real, fixture congelada, docs/release/roadmap). Release v0.8 é manual (sem push/publicação automática); comandos e checklist em [OPERATIONS.md](OPERATIONS.md).

## 12. E15 — Calibração e artefatos reproduzíveis (v0.9)

- **Baselines congelados v0.9** (`bench/baselines/v09/`, família `v0.9-synthetic-deterministic`, **fora** de `bench/results/versioned` para preservar o check legado E10): `manifest.json` + 3 artefatos JSON compactos (**25126 bytes** no total; limites 256 KB/arquivo e 2 MB/total), com identidade, benchmark, `protocolVersion`, `nowMs`/`seed` fixos, comando de reprodução, `reportHash`/`reportManifest`, projeção compacta de métricas/gates, `hash` interno sha256, `sourceRevision` honesto (base `e328e89a5c37f2a8be78ec1a3cceeb04a2b8f2be`, worktree v0.9 não commitado, `artifactCommit=null`), `comparability` e `limits`.

| Baseline | Benchmark / protocolo | nowMs / seed | Métricas/gates essenciais | Hash de projeção (`hash`) | Arquivo (bytes / sha256) |
| --- | --- | --- | --- | --- | --- |
| `projeto-h-eval.json` | E12 / `e12` | `1797854400000` / `null` | 7 cenários (5+/2−); baseline TP=0/FP=0/FN=7/TN=2 (recall 0); supervisionado TP=7/FP=0/FN=0/TN=2 (precisão 1, recall 1); `renderTokens=758`, `renderBytes=3181`, `llmCalls=0`, `auxTokens=0`, `costUsd=0`, `latencyMs=null`; trabalho simulado counterfactual (tokens 8100, líquido 7342); gates 11/11 | `16b7053aaf53128940f925bda3dd519b08c5f6a5f0c3cd3bab46cc53765be1f4` | 7645 / `b57385b472bacf27aa90f155a87f2f0f7631cd59a839bd266f1fb3f8e07230d5` |
| `synthetic-specializations.json` | E13 / `1.0` | `1797854400000` / `seed-42` | 3 cenários; propostas válidas 3, rejeitadas 17 (motivos cobertos); tokens cap justo 0/2 e cap normal 2/0 sem truncar; isolamento e separação de prova ok; determinismo id/fingerprint/hash; gates 46/46; `evidence=false`, `isProof=false`, `llmCalls=0`, `networkCalls=0` | `a458cb053a494bf34c690001b8f794072262a07f7b0833d27740eff19b4866e3` | 6832 / `4032b6004f039225c326e93717cf68c33a8deb083846aaf91af3f789a3b0adfc` |
| `synthetic-strategies-attention.json` | E14 / `1.0` | `1797854400000` / `42` | 10/10 cenários (5 atenção + 5 estratégias); 87 gates de cenário + 12 globais = 99/99; pesos inalterados; neural/RL desligados; `llmCalls=0`, `networkCalls=0`; `noCognitiveGainClaim=true` | `9958aeb7b09ca5d932e01aec35678d506e88fb9321b3df099fbbb548066ddae3` | 10649 / `915945bde042c727921030ef170b5495e26a881053948ddb412b3b9461a81533` |

- **Check/compare offline** (`scripts/reproducible-baselines.ts`; `bench:baselines:check`, `bench:baselines:compare`, `bench:baselines:collect` manual/não-CI): `--check` valida manifesto/schema/policy, caminhos/path traversal, nomes/extensões proibidos, ausente, bytes/sha256, hash interno, metadados, extra não listado, limites (256 KB/2 MB), `scanSecrets` e privacidade (homedir/tmpdir/URLs/caminhos privados); baseline do repo: `OK: 3 baselines v0.9 verificados (25126 bytes), família v0.9-synthetic-deterministic`. `--compare` executa os benchmarks E12/E13/E14 em memória (sem rede/LLM/shell/banco real) e compara hashes/métricas/gates; drift/tamper → exit != 0; saída `OK: 3 baselines v0.9 comparados (...); hashes, métricas e gates idênticos ao congelado`. `--root`/`REPRODUCIBLE_BASELINES_ROOT` isolam testes em tmpdir; `--collect` nunca roda em CI.
- **Comparabilidade**: só compara mesmo benchmark + mesma `protocolVersion` + mesmos cenários (`nowMs`/`seed` fixos) + mesma métrica/gate. O baseline congelado E10 do `alias-recall` (fixture 28/28) é família separada e **não comparável**; baselines históricos/live (ex.: `alias-recall` E9 em cópia do banco real) ficam fora; sem alegação de ganho cognitivo. Legado E10 preservado: `bench:artifacts:check` continua 37 artefatos / 494033 bytes / 9 datasets; `bench:ci`/`DEFAULT_BENCHMARKS` (11 benchmarks) inalterados.
- **Testes/docs**: `memd/test/v09-reproducible-baselines.test.ts` (check/compare reais, determinismo, falhas controladas em tmpdir com exit real e sem mutação, drift/tamper, privacidade, comparabilidade, legado E10, scripts); detalhes, reprodução e rollback em [ARTEFATOS-REPRODUZIVEIS.md](ARTEFATOS-REPRODUZIVEIS.md). Seções E10 acima permanecem válidas e não foram alteradas.
