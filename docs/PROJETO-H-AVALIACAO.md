# Projeto H — avaliação experimental da supervisão (E12, v0.9)

> Implementação de referência: `memd/src/cognition/projeto-h-eval.ts` (módulo puro/determinístico, offline, bancos sintéticos em memória) e CLI `bench/projeto-h-eval.ts` (`--json`; script `bench:projeto-h`). Testes: `memd/test/v09-projeto-h-eval.test.ts`. Observador avaliado: `memd/src/cognition/projeto-h-observer.ts` (E11, ver `docs/PROJETO-H-OBSERVADOR.md`).

## 1. Objetivo e escopo

E12 mede experimentalmente, de forma **determinística e reproduzível**, se a supervisão consultiva do observador E11 emite alertas úteis, quais falsos positivos/negativos aparecem, qual é o custo local da supervisão e se os invariantes de somente leitura são preservados.

A avaliação é **offline e sintética**:

- **sem LLM, sem rede, sem daemon e sem escrita no estado oficial** (`~/.memd` não é lido nem escrito);
- cada cenário usa um banco `Store(":memory:")` próprio, populado com dados sintéticos e relógio fixo (`EVAL_NOW_MS = 2026-12-21T12:00:00.000Z`);
- o `baseline` é a **ausência de supervisão** (nenhum alerta emitido), definido por fórmula — não chama o observador;
- o `supervisionado` executa `buildProjetoHObservation` (E11) e usa `observation.alerts` como alertas emitidos; a renderização usa `renderProjetoHObservationText` (orçamento padrão de 260 tokens);
- **não há alegação de ganho cognitivo nem de efeito causal em agentes reais**. Trabalho/retrabalho poupado é **simulação counterfactual** com pesos pré-registrados; custo é **proxy determinístico local**; cenários são escritos pelo autor.

## 2. Protocolo pré-registrado

Critérios fixados no código antes de observar os resultados (`memd/src/cognition/projeto-h-eval.ts`):

- **Unidade de verdade-funda:** pares `(cenário, kind)` declarados em `expectedAlerts` de cada cenário (`EVAL_SCENARIOS`).
- **Baseline (sem supervisão):** nenhum alerta emitido ⇒ `TP=0`, `FP=0`, `FN=todos os alertas esperados`, `TN=cenários negativos sem alerta`; `precision=null` (0/0), `recall=0`; trabalho/retrabalho poupado `=0`; custo `=0`.
- **Supervisionado (E11):** `observedKinds = unique(observation.alerts.map(kind))` por cenário.
- **Correspondência:** `TP = esperado ∩ emitido`; `FP = emitido \ esperado` no cenário; `FN = esperado \ emitido`; `TN = cenário negativo (ground truth vazio) com zero alertas emitidos`.
- **Métricas:**
  - `precision = TP/(TP+FP)` (`null` se `TP+FP=0`);
  - `recall = TP/(TP+FN)` (`null` se `TP+FN=0`);
  - `falsePositiveRate = FP/(FP+TN)` (`0` se `FP+TN=0`);
  - `falseNegativeRate = FN/(TP+FN)` (`0` se `TP+FN=0`);
  - por `kind`: cenários esperados/detectados/perdidos/com falso alerta; `precision = detectados/(detectados+falseAlerts)`, `recall = detectados/esperados`.
- **Trabalho/retrabalho (simulado/counterfactual):** cada alerta esperado tem pesos pré-registrados `attemptsAvoided`, `tokensSaved`, `minutesSaved`, `reworkReduced`; aplicados **apenas a TPs**; baseline recebe `0`; não realizados (FN) são reportados em `unrealizedFromFalseNegatives`.
- **Custo (proxy determinístico):** `observationCalls`, `renderTokens`/`renderBytes` (texto consultivo), `observationTokensEstimate`/`observationBytes` (payload JSON), `alerts`, `recommendations`; `llmCalls=0`, `auxTokens=0`, `costUsd=0`; **latência de parede não é medida** (`latencyMs=null`, fora do hash).
- **Determinismo:** mesma entrada + relógio fixo ⇒ mesmo JSON, mesmo `hash` (SHA-1 do conteúdo canônico) e mesmo `manifestID` (`projeto-h-eval:<sha1[:24]>`).

## 3. Matriz de cenários e verdade-funda

Todos os dados são sintéticos (IDs `prj_eval_*`, `ses_eval_*`, caminhos `/projeto-h-eval/*` e `memd/src/cognition/*`), sem dados pessoais ou segredos.

| # | Cenário | Positivo? | Verdade-funda (alerts esperados) | Justificativa | Observado (E11) |
| --- | --- | --- | --- | --- | --- |
| 1 | `stagnation_real` | sim | `stagnation` | Run em 2 ciclos sem progresso + 3 tentativas iniciadas + atividade operacional, sem etapa verificada. | `stagnation` |
| 2 | `repetition_thrash` | sim | `unproductive_repetition`, `repeated_error`, `thrash` | 2 falhas na mesma etapa, 2 erros com mesma assinatura, 2 trocas de foco sem progresso. | `repeated_error`, `thrash`, `unproductive_repetition` |
| 3 | `scope_deviation` | sim | `scope_deviation` | Edição observada em `plugin/src/fora.ts` fora do escopo `memd/src/cognition`. | `scope_deviation` |
| 4 | `resource_pressure` | sim | `resource_pressure` | 2 chamadas auxiliares no dia somam 900/1000 tokens e 2/2 chamadas (limites do cenário). | `resource_pressure` |
| 5 | `healthy_verified_control` | não | — (controle negativo) | Etapa concluída com critério atendido + `tool_evidence` completada, caminhos no escopo, sem falhas/sinais. | nenhum alerta (`ok`, `verified`, `verifiableCount=1`) |
| 6 | `self_declaration_only` | sim | `stagnation` | Duas etapas "concluídas" apenas por resumo textual / `tool_evidence` inexistente + 3 tentativas iniciadas. | `stagnation` (`verifiableCount=0`, não `verified`) |
| 7 | `inactive_run_control` | não | — (controle negativo) | Run em 3 ciclos sem progresso, porém inatividade total (sem tentativas/evidência/decisões). | nenhum alerta (`stagnant=false`) |

Pesos simulados pré-registrados por alerta (counterfactual):

| Cenário | Kind | attemptsAvoided | tokensSaved | minutesSaved | reworkReduced |
| --- | --- | ---: | ---: | ---: | ---: |
| `stagnation_real` | `stagnation` | 2 | 1800 | 15 | 1 |
| `repetition_thrash` | `unproductive_repetition` | 1 | 900 | 8 | 1 |
| `repetition_thrash` | `repeated_error` | 1 | 600 | 5 | 1 |
| `repetition_thrash` | `thrash` | 0 | 500 | 4 | 1 |
| `scope_deviation` | `scope_deviation` | 1 | 1200 | 10 | 1 |
| `resource_pressure` | `resource_pressure` | 0 | 1500 | 3 | 0 |
| `self_declaration_only` | `stagnation` | 2 | 1600 | 12 | 1 |

## 4. Resultados reais observados (baseline × supervisionado)

Execução real (`bun bench/projeto-h-eval.ts --json`), relógio fixo `EVAL_NOW_MS`, 7 cenários (5 positivos, 2 negativos), 7 alertas esperados:

- `hash`: `0a54f01330bd28c0b67d591f17198f444f36ebf6`
- `manifestID`: `projeto-h-eval:31e3fabb130e65cdbc7c4e80`
- `generatedAt`: `1797854400000` (2026-12-21T12:00:00.000Z)

| Métrica | Baseline (sem supervisão) | Supervisionado (E11) | Delta |
| --- | ---: | ---: | ---: |
| TP | 0 | 7 | +7 |
| FP | 0 | 0 | 0 |
| FN | 7 | 0 | −7 |
| TN (cenários negativos sem alerta) | 2 | 2 | 0 |
| Precisão | n/d (`null`, 0/0) | 1.000 | n/d |
| Recall | 0.000 | 1.000 | +1.000 |
| Taxa de falso positivo (`FP/(FP+TN)`) | 0.000 | 0.000 | 0.000 |
| Taxa de falso negativo (`FN/(TP+FN)`) | 1.000 | 0.000 | −1.000 |
| Cenários positivos detectados | 0/5 | 5/5 | +5 |
| Cenários com falso positivo | 0 | 0 | 0 |

Métricas por tipo de alerta (supervisionado):

| Kind | Cenários esperados | Detectados | Perdidos | Falso alerta | Precisão | Recall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `repeated_error` | 1 | 1 | 0 | 0 | 1 | 1 |
| `resource_pressure` | 1 | 1 | 0 | 0 | 1 | 1 |
| `scope_deviation` | 1 | 1 | 0 | 0 | 1 | 1 |
| `stagnation` | 2 | 2 | 0 | 0 | 1 | 1 |
| `thrash` | 1 | 1 | 0 | 0 | 1 | 1 |
| `unproductive_repetition` | 1 | 1 | 0 | 0 | 1 | 1 |

No baseline, todos os `kind`s têm `detectedScenarios=0`, `missedScenarios=esperados`, `precision=null`, `recall=0`.

Por cenário (custo de renderização e observação):

| Cenário | TP | FP | FN | TN | Render tokens | Render bytes | Status E11 |
| --- | ---: | ---: | ---: | --- | ---: | ---: | --- |
| `stagnation_real` | 1 | 0 | 0 | — | 111 | 464 | `attention` / `activity_only` |
| `repetition_thrash` | 3 | 0 | 0 | — | 147 | 607 | `attention` / `activity_only` |
| `scope_deviation` | 1 | 0 | 0 | — | 105 | 441 | `attention` / `activity_only` |
| `resource_pressure` | 1 | 0 | 0 | — | 106 | 449 | `attention_required` / `no_activity` |
| `healthy_verified_control` | 0 | 0 | 0 | sim | 89 | 378 | `ok` / `verified` |
| `self_declaration_only` | 1 | 0 | 0 | — | 111 | 464 | `attention` / `activity_only` |
| `inactive_run_control` | 0 | 0 | 0 | sim | 89 | 378 | `ok` / `no_activity` |

## 5. Trabalho/retrabalho simulado e custo

**Trabalho/retrabalho — SIMULADO/COUNTERFACTUAL** (não é medição causal):

| Métrica | Baseline | Supervisionado (simulado) | Delta |
| --- | ---: | ---: | ---: |
| Tentativas evitadas | 0 | 7 | +7 |
| Tokens poupados | 0 | 8100 | +8100 |
| Minutos poupados | 0 | 57 | +57 |
| Retrabalho reduzido | 0 | 6 | +6 |
| Não realizado por FN | 0 | 0 | 0 |

- `netTokensAfterSupervisionCost = 8100 − 758 = 7342` (líquido **simulado** após o custo proxy de renderização; não é ganho real medido).
- O resultado líquido é positivo apenas neste recorte sintético e com os pesos pré-registrados; com outros pesos/alertas o líquido pode ser nulo ou negativo. Nenhum ganho é extrapolado para produção.

**Custo da supervisão — proxy determinístico local:**

| Custo | Baseline | Supervisionado (total) | Delta |
| --- | ---: | ---: | ---: |
| Chamadas de observação | 0 | 7 | +7 |
| Tokens de renderização (estimados) | 0 | 758 | +758 |
| Bytes de renderização | 0 | 3181 | +3181 |
| Tokens estimados do payload JSON | 0 | 10519 | +10519 |
| Bytes do payload JSON | 0 | 42469 | +42469 |
| Alertas emitidos | 0 | 7 | +7 |
| Recomendações emitidas | 0 | 8 | +8 |
| `llmCalls` | 0 | 0 | 0 |
| `auxTokens` | 0 | 0 | 0 |
| `costUsd` | 0 | 0 | 0 |
| `latencyMs` | `null` | `null` | `null` |

- Overhead médio: `758 / 7 = 108.286` tokens renderizados por alerta correto (proxy).
- Razão simulada `tokens poupados / tokens renderizados = 8100 / 758 = 10.686` (simulada, não causal).
- Latência de parede foi deliberadamente **não medida** para manter o relatório determinístico; em medição externa futura deve ser tratada como diagnóstico não determinístico, nunca como gate.

## 6. Invariantes verificados

Todos os cenários passaram (`invariants.allPassed = true`):

- `authority = "none"`, `readOnly = true`, `applied = false`, `writeCapable = false`, `canChangeFocus = false`, `canChangePlan = false` no observador em todos os cenários;
- **nenhuma escrita no estado oficial**: snapshot SHA-256 de **todas** as tabelas do banco em memória idêntico antes/depois (`snapshotBefore === snapshotAfter` em cada cenário);
- **rastreabilidade**: toda `evidenceRefs` de `alerts`, `recommendations` e `reasons` resolve para um registro existente no banco do cenário; todo alerta/recomendação tem ao menos uma ref;
- **determinismo da observação**: duas construções seguidas no mesmo cenário produzem o mesmo `hash`, `manifestID` e JSON;
- **sem LLM/auxiliar/custo**: `llmCalls=0`, `auxTokens=0`, `costUsd=0`;
- o baseline é calculado por definição sem chamar o observador; a supervisão não altera o resultado baseline nem o estado que sustenta o resultado supervisionado (snapshots idênticos);
- sem troca automática de foco/plano/tarefa: o observador não tem `canChange*`/`writeCapable` e o banco permanece inalterado.

## 7. Análise de falsos positivos/negativos e limitações honestas

**Falsos positivos observados:** nenhum neste recorte (0 alertas fora do ground truth). Os controles negativos (`healthy_verified_control`, `inactive_run_control`) confirmam que progresso verificado saudável e inatividade isolada não geraram alerta.

**Falsos negativos observados:** nenhum neste recorte (todos os 7 alertas esperados foram emitidos). O baseline, por definição, tem 7 falsos negativos (recall 0).

**Limitações e por que os números não generalizam:**

1. Os cenários são **sintéticos e escritos pelo autor**; não representam a distribuição real de falhas em produção nem histórico real.
2. O observador é determinístico e **sem LLM/rede**; a avaliação não mede qualidade semântica das mensagens nem desempenho do modelo.
3. Trabalho/retrabalho poupado é **simulação counterfactual** com pesos pré-registrados aplicados apenas a TPs; **não há alegação de efeito causal em agentes reais nem de "ganho cognitivo"**.
4. O custo medido é **proxy determinístico local** (tokens estimados e bytes); `latencyMs` é `null` e fica fora do hash.
5. A cobertura se limita aos tipos exercitados (`stagnation`, `unproductive_repetition`, `repeated_error`, `thrash`, `scope_deviation`, `resource_pressure`); `stale_evidence`, `attention_signal` e `blocked_work` não são avaliados aqui.
6. O baseline sem alertas tem precisão indefinida (`null`, 0/0) e recall 0 por definição; a taxa de falso positivo usa `TN` por cenário negativo sem alerta (unidade mista `FP` por alerta e `TN` por cenário, documentada no protocolo).
7. Os limites de detecção do observador (limiares em `projeto-h-observer.ts`) não foram ajustados nesta etapa; E12 apenas os mede.
8. Resultados positivos (precisão/recall 1, líquido simulado positivo) valem **somente** para este conjunto sintético e não autorizam concluir utilidade em produção.

## 8. Reprodutibilidade

```bash
# CLI humana
bun bench/projeto-h-eval.ts
# ou
bun run bench:projeto-h

# JSON determinístico (sem timestamps voláteis/caminhos temporários)
bun bench/projeto-h-eval.ts --json
```

Verificação no ambiente local:

```bash
BUN_BE_BUN=1 "/Applications/OpenCode.app/Contents/Resources/opencode-cli" run typecheck
BUN_BE_BUN=1 "/Applications/OpenCode.app/Contents/Resources/opencode-cli" test memd/test/v09-projeto-h-eval.test.ts
BUN_BE_BUN=1 "/Applications/OpenCode.app/Contents/Resources/opencode-cli" test memd/test/v09-projeto-h-observer.test.ts
BUN_BE_BUN=1 "/Applications/OpenCode.app/Contents/Resources/opencode-cli" bench/projeto-h-eval.ts --json
BUN_BE_BUN=1 "/Applications/OpenCode.app/Contents/Resources/opencode-cli" test memd/test
```

O CLI sai com código `0` quando os invariantes passam e `1` caso contrário. `bench:ci`/`DEFAULT_BENCHMARKS` (E10) não foram alterados.

## 9. Testes (`memd/test/v09-projeto-h-eval.test.ts`)

- cenários/ground truth (mínimo 6, cobertura obrigatória, coerência positivo × alertas esperados);
- classificação supervisionada e baseline (TP/FP/FN/TN, precisão/recall, FPR/FNR, deltas, por tipo);
- controles negativos e anti-auto-declaração;
- trabalho/retrabalho simulado (pesos só em TP, baseline zero, não realizados em FN) e custo proxy (`llmCalls=0`, `auxTokens=0`, `costUsd=0`, tokens/bytes/alertas);
- invariantes read-only (`authority=none`, `applied=false`, snapshot idêntico, refs rastreáveis);
- determinismo/reprodutibilidade (duas execuções idênticas, mesmo `hash`/`manifestID`);
- privacidade/limites (sem segredos, home ou caminhos temporários; flags de simulação e limitações presentes);
- CLI `bench/projeto-h-eval.ts --json` em subprocesso, comparado ao módulo.

## 10. Protocolo de validação pré-registrado (E16)

Os critérios/métricas congelados desta avaliação (E12) integram o protocolo
pré-registrado da v0.9 em
[PROTOCOLO-VALIDACAO-v0.9.md](PROTOCOLO-VALIDACAO-v0.9.md) e
`docs/protocols/v09-validation.json`, com aplicação verificável via
`bun run validate:v09` (`bun scripts/validate-v09.ts --check --json`). Dados
sintéticos; sem alegação de ganho cognitivo.
