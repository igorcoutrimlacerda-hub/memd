# Projeto H — observador consultivo (E11, v0.9)

> Implementação de referência: `memd/src/cognition/projeto-h-observer.ts` (puro/determinístico, somente SELECTs, sem fs de escrita, rede ou LLM) e rota `GET /v1/cognition/projeto-h/observe` em `memd/src/http.ts`. Testes: `memd/test/v09-projeto-h-observer.test.ts`.

## 1. Objetivo e escopo

O observador do Projeto H (E11) acompanha o processo de trabalho dos agentes de forma **independente e consultiva**, em **modo de observação**. Ele lê o estado persistido (atenção/AFM, planos, tentativas, evidências de ferramenta, telemetria de modelos, recuperação e snapshots), produz sinais e alertas fundamentados em evidências reais e sugere continuar, parar ou reavaliar.

O observador **não tem autoridade**:

- `observer.mode = "observation"`, `observer.authority = "none"`, `observer.readOnly = true`, `observer.applied = false`, `observer.writeCapable = false`, `observer.canChangeFocus = false`, `observer.canChangePlan = false`;
- não executa escrita no banco, não altera plano/etapas/tarefas/foco/sinais/permissões, não chama LLM nem rede e não aplica sugestões;
- decisões e ações continuam exclusivamente com o Software Engineer/usuário e as ferramentas oficiais existentes.

## 2. Entrada, determinismo e manifesto

Assinatura:

```ts
buildProjetoHObservation(store, config, {
  projectID, sessionID?, agent?, sinceMs?, days?, nowMs?
})
```

- `nowMs` é o relógio injetável (padrão `Date.now()`); a janela padrão é `days = 30` (limitada a `[1, 365]`) ou `sinceMs` explícito;
- mesma entrada + mesmo estado do banco + mesmo `nowMs` ⇒ mesma saída, mesmo `hash` (sha1 do conteúdo canônico) e mesmo `manifestID` (`projeto-h-observer:<sha1[:24]>`);
- a rota aceita `projectID` (obrigatório), `sessionID`, `agent`, `days`, `sinceMs`, `nowMs` opcionais e valida o escopo de sessão pelo projeto (`assertSessionProject`).

## 3. Sinais

| Sinal | Fonte | Conteúdo |
| --- | --- | --- |
| `attention` | `getAttentionMetrics`, `getAttentionCalibration`, `attention_states`, `task_snapshots`, `attention_signals` | estado/decisões, trocas e retomadas, sinais periféricos pendentes, snapshots (suspensos/retomados/desatualizados), calibração consultiva (`applied: false`) |
| `progress.investigative` | decisões `explore`/`observe`, ferramentas de leitura/busca/exploração, descobertas/hipóteses em snapshots, `retrieval_usage` | sinais de exploração/descoberta com refs |
| `progress.operational` | `tool_evidence` não investigativo (execução/edição/teste), `plan_step_attempts` | atividade/execução; **não** é progresso verificado |
| `progress.verifiable` | `plan_steps` concluídas + critérios (`done_when`) + evidência empírica existente | progresso verificado com IDs de etapa/critério/evidência |
| `stagnation` | run (`no_progress_cycles`), tentativas e decisões `reconsider` sem progresso | estagnação real = atividade registrada **sem** progresso verificável; inatividade isolada não é estagnação |
| `repetition` | `plan_step_attempts` falhas por etapa, erros de `tool_evidence`, trocas de foco sem progresso | repetição improdutiva: falhas repetidas, erros recorrentes (por hash), thrash |
| `resources` | `model_calls`, `tool_evidence`, `retrieval_usage`, orçamento auxiliar diário | tokens/custo/latência/chamadas por tipo, ferramentas/erros, uso de recuperação, pressão do orçamento auxiliar |
| `scope` | `plans.scope`, `plan_steps.module_paths/files_json`, caminhos observados em `tool_evidence`/`task_snapshots`/resultados, `task_snapshots.plan_id` | desvio determinístico de objetivo/escopo |
| `work` | `plans`, `plan_steps`, `plan_runs` | plano ativo, contagens de etapas, run ativo, bloqueios |

### Regra de progresso verificável (anti-auto-declaração)

Uma etapa só conta como progresso verificável quando:

1. está `concluida` no estado oficial; e
2. os critérios de aceite obrigatórios (`done_when`) aparecem com `ok: true` no resultado; e
3. há ao menos uma referência **empírica resolvível** no banco: `tool_evidence:<id>` existente com status `completed` (ou `git_commit:<sha>` coerente com `commit_sha` oficial da etapa/resultado).

Auto-declaração textual (`summary`, `verifiedBy: []`, `manual:*`, referência a `tool_evidence` inexistente, `tests.passed` sem evidência) **não** conta como prova.

### Regra de desvio de escopo (determinística)

- escopo declarado = caminhos extraídos de `plans.scope` + `plan_steps.module_paths` + `plan_steps.files_json`;
- caminhos observados = chaves estruturadas de caminho em `tool_evidence.input_json` (`path`, `file`, `filePath`, `file_path`, `target`, `files`, `paths`), `task_snapshots.files_json` e `filesChanged` de resultados;
- desvio = caminho observado fora do escopo declarado (quando ambos existem) **ou** snapshot vinculado a plano diferente do plano ativo. Sem escopo declarado ou sem caminhos observados, o sinal não é avaliado (não fabrica alerta).

### Limiares determinísticos

`OBSERVER_STAGNATION_MIN_CYCLES = 2`, `OBSERVER_STAGNATION_MIN_ATTEMPTS = 3`, `OBSERVER_STAGNATION_MIN_RECONSIDER = 2`, `OBSERVER_STEP_ATTEMPT_LIMIT = 3`, `OBSERVER_NO_PROGRESS_STOP_CYCLES = 5`, `OBSERVER_REPETITION_FAILED_MIN = 2`, `OBSERVER_REPETITION_ERROR_MIN = 2`, `OBSERVER_THRASH_SWITCHES_MIN = 2`, `OBSERVER_AUX_BUDGET_WARN_RATIO = 0.8`.

## 4. Alertas, recomendações e razões

Cada item de `alerts`/`recommendations` tem:

```json
{
  "id": "determinístico",
  "kind": "stagnation | unproductive_repetition | repeated_error | thrash | scope_deviation | stale_evidence | attention_signal | resource_pressure | blocked_work | continue",
  "severity": "high | warn | info",
  "message": "resumo sanitizado",
  "evidenceRefs": ["tool_evidence:...", "plan_attempt:...", "plan_step:...", "criterion:...", "attention_decision:...", "plan_run:...", "task_snapshot:...", "model_call:...", "attention_signal:...", "retrieval_usage:..."],
  "rationale": "justificativa auditável",
  "suggestedAction": "ação consultiva sugerida",
  "stopReason": "opcional"
}
```

- ordenação determinística: severidade (`high` → `warn` → `info`) e depois `id`;
- `reasons` agrupa `continue`, `stop` e `reassess`, cada um com `reason` e `evidenceRefs` reais;
- toda `evidenceRefs` referencia ID existente no banco (verificado nos testes); sem sinal/evidência, o array fica vazio (não há alerta fabricado);
- `recommendations` replica os alertas acionáveis e acrescenta `continue:verified_progress` apenas quando há progresso verificável real.

## 5. Privacidade e sanitização

- o observador **não lê** texto de notas, turnos/slots, mensagens de usuário ou corpo de comandos; trabalha com IDs, contadores, hashes e campos estruturados;
- textos de plano/exibição passam por `redact(...)` + `clip(...)`; segredos conhecidos (`sk-*`, chaves, tokens, senhas, `Bearer ...`) são redigidos;
- erros recorrentes são agrupados por **hash** da assinatura normalizada e redigida (`sha1[:12]`); o texto bruto do erro nunca é exposto;
- campos sensíveis como `attention_signals.message`, `attention_decisions.reason`, `task_snapshots.title/context` e resumos de resultado não são copiados para a saída;
- limites: a sanitização cobre formatos conhecidos de segredo e campos estruturados; caminhos exibidos são redigidos/clipados, mas nomes de arquivo são necessários para o sinal de escopo.

## 6. API

```http
GET /v1/cognition/projeto-h/observe?projectID=...&sessionID=...&agent=...&days=30&sinceMs=...&nowMs=...
Authorization: Bearer <token>
```

- exige bearer (401 sem token, padrão global do `memd`);
- `projectID` obrigatório (400 `projectID_obrigatorio`), projeto inexistente → 404 `projeto_inexistente`;
- `days` fora de `[1, 365]` → 400 `days_invalido`; `sinceMs` inválido → 400 `sinceMs_invalido`; `nowMs` inválido → 400 `nowMs_invalido`; sessão de outro projeto → 403 `session_projeto_divergente`;
- resposta: `{ projectID, observation, text, tokens }`; `text` é renderização sanitizada e limitada por orçamento de tokens (`renderProjetoHObservationText`, padrão 260 tokens);
- a rota é somente leitura e não altera o banco (verificado por snapshot antes/depois nos testes).

## 7. Limites conhecidos

- `git_commit:<sha>` não é validado diretamente contra o repositório git pelo módulo; aceita-se apenas quando coerente com o `commit_sha` oficial registrado na etapa/resultado. A evidência empírica primária é `tool_evidence:<id>` com status `completed`;
- a calibração de atenção (`getAttentionCalibration`) é agregada por projeto (não por sessão/agente);
- o orçamento auxiliar diário considera o consumo global do dia (como o limite real do `memd`), não apenas o projeto;
- listas são limitadas deterministicamente (até 500/5000 linhas; até 100 caminhos observados/exibidos);
- o módulo não conversa com o plugin/OpenCode e não expõe tool dedicada nesta etapa; a superfície é o módulo + rota GET.

## 8. Diferença entre E11 (observador) e E12 (avaliação experimental)

- **E11 (este documento)**: produz a observação consultiva, determinística e somente leitura, com sinais/alertas/recomendações rastreáveis e sem qualquer ação ou escrita oficial.
- **E12 (avaliação experimental)**: mede experimentalmente se a supervisão consultiva agrega valor real — precisão/recall de alertas, falsos positivos/negativos, trabalho economizado, custo da supervisão, impacto em invariantes e comparação antes/depois com critérios pré-registrados. E12 é uma etapa distinta e não é implementada por este módulo; nenhum ganho cognitivo é declarado sem evidência experimental. Implementação e resultados reais: `memd/src/cognition/projeto-h-eval.ts`, `bench/projeto-h-eval.ts` e `docs/PROJETO-H-AVALIACAO.md`.

## 9. Verificação

- `memd/test/v09-projeto-h-observer.test.ts`: observação vazia sem alertas fabricados; separação investigativo/operacional/verificável; estagnação real vs inatividade; repetição improdutiva (falhas, erros recorrentes, thrash); desvio de escopo; recursos; recomendações/razões com refs reais; rejeição de auto-declaração; privacidade/sanitização; read-only (snapshot do banco antes/depois no módulo e na rota); auth/validação/determinismo da rota.
- Comandos: `typecheck`, `test memd/test/v09-projeto-h-observer.test.ts` e suíte completa `test memd/test`.
