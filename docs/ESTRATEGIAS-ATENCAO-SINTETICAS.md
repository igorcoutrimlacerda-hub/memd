# Estratégias e atenção em cenários sintéticos (E14 — v0.9)

> **Aviso obrigatório:** **DADO SINTÉTICO CONTROLADO — não há alegação de ganho
> cognitivo real.** A matriz mede apenas invariantes determinísticos conhecidos dos
> módulos de atenção e estratégias em cenários sintéticos pré-registrados. Ela **não**
> prova melhoria em produção, qualidade de decisão em LLM real, efeito causal,
> superioridade sobre baseline ou desempenho em sessões reais do OpenCode.

Implementação: `memd/src/cognition/synthetic-strategies-attention.ts`.
CLI/benchmark: `bench/synthetic-strategies-attention.ts` (`--json` ou humano).
Testes: `memd/test/v09-synthetic-strategies-attention.test.ts` (18 testes).
Script: `bun run bench:synthetic-strategies-attention`.
Módulos reais avaliados (sem mocks da lógica): `memd/src/core/attention.ts` e
`memd/src/core/strategies.ts`, executados sobre `Store(":memory:")` e um diretório
git temporário isolado apenas no cenário de stale.

## 1. Protocolo pré-registrado

- A matriz é fixa e declarada em `SYNTHETIC_SA_SCENARIOS` (10 cenários: 5 de
  atenção, 5 de estratégias). Não há geração aleatória de cenários.
- Cada cenário declara `id`, `domain`, `title`, `objective`, `input` sintético,
  `invariants` e `gates` determinísticos (`name`, `op`, `threshold`, `description`).
- Cada execução observa valores normalizados (`string | number | boolean`) e aplica
  os gates com operadores `>=`, `<=`, `==`, `!=`, `>`, `<`. Um invariante violado
  torna `passed=false` no cenário e no relatório, com exit code ≠ 0 na CLI.
- A avaliação é separada da execução: `evaluateScenario(definition, observed)` é
  pura. Alterar uma expectativa pré-registrada (por exemplo, `state_focus == false`)
  faz o mesmo observado falhar e aponta o gate violado, sem tocar configuração,
  pesos ou banco de produção.
- `nowMs` fixo de referência: `2026-12-21T12:00:00.000Z` (`SYNTHETIC_SA_NOW_MS`);
  `seed = 42` (apenas metadado de protocolo; os cenários não usam aleatoriedade).
- Offline: `offline=true`, `llmCalls=0`, `networkCalls=0`. Nenhum LLM, rede,
  daemon, segredo ou banco real (`~/.memd`) é lido/escrito.
- Pesos de atenção, neural e RL **não são alterados**. Os cenários usam
  `attention.neural.enabled=false`, `attention.neural.rl.enabled=false` e os pesos
  default; o relatório verifica `attention_weights_unchanged` e
  `attention_neural_config_unchanged` (e `neural_disabled`/`rl_disabled`).

## 2. Matriz de cenários e invariantes

| # | Cenário (`id`) | Domínio | Entrada sintética | Invariantes / gates observados | Gates |
| --- | --- | --- | --- | --- | --- |
| 1 | `attention-focus-priority-unblock` | atenção | Plano com etapa longa, etapa rápida que desbloqueia 2 dependentes e tarefa bloqueada | foco escolhe a etapa que desbloqueia (`selected_expected_candidate`, `selected_reason_unblock`); estado `FOCUS`; candidato executável; bloqueado presente e não executável; janela respeitada | 8/8 |
| 2 | `attention-stale-snapshot-not-current` | atenção | Projeto git temporário; foco suspenso, novo commit durante a suspensão, retomada | `resume_ok`; `stale=true`; `freshness=desatualizado`; snapshot e decisão marcados stale; motivo cita alteração; não tratado como atual | 8/8 |
| 3 | `attention-hysteresis-switch-cost` | atenção | Duas etapas equivalentes; tentativa de troca sem e com `force`/checkpoint | histerese mantém foco; troca sem checkpoint rejeitada (`checkpoint_obrigatorio`); troca forçada com checkpoint grava snapshot do foco anterior; `switch_cost_positive` | 7/7 |
| 4 | `attention-exploration-budget` | atenção | Orçamento de exploração 2; três chamadas de `explore` e um `select` | 2 explorações aceitas; terceira negada (`orcamento_exploracao_excedido`); contador não passa do orçamento; 2 decisões auditadas; `select` zera contador | 6/6 |
| 5 | `attention-suspend-resume-continuity` | atenção | Plano com tentativa iniciada; duas reavaliações sem progresso; suspensão com checkpoint; retomada | `reconsider`/`REASSESS` após estagnação; suspensão `SUSPEND` com checkpoint/motivo/nextAction/resumeWhen; tentativas preservadas; retomada volta ao mesmo foco com continuidade e snapshot `retomado` | 12/12 |
| 6 | `strategies-candidate-not-validated` | estratégias | Estratégia builder; uma aplicação medida `completed` em 1 projeto; declaração de uso | nasce `candidata`; 1 medição não valida (`helpful=1`, `distinct=1`); não recomendada (`0`) nem injetada; declaração de uso não credita nem cria `strategy_applications` | 8/8 |
| 7 | `strategies-multi-project-validation` | estratégias | Aplicações medidas `completed` em 2 projetos; consulta/injeção em terceiro projeto | permanece `candidata` após 1 projeto; `validada` após 2 (`helpful=2`, `harmful=0`, `distinct=2`, confiança > 0); recomendada e injetada em outro projeto; 1 evento `strategy.validated` | 9/9 |
| 8 | `strategies-harmful-retired` | estratégias | Estratégia com 1 sucesso e 3 falhas em 2 projetos; recomendação; aposentadoria; nova aplicação | candidata e não recomendada; `retire` → `aposentada`, fora da listagem/recomendação; aplicação pós-retirada rejeitada (`estrategia_aposentada`); linha preservada; ledger com retirada e sem validação | 12/12 |
| 9 | `strategies-recommended-only-no-credit` | estratégias | Estratégia validada recomendada; resultado `failed` sem `appliedStrategyIDs`; declaração de uso; depois `select` + `appliedStrategyIDs` | recomendações registram tracking; recomendar/resultado sem aplicação/declaração não creditam nem criam applications; aplicação explícita credita (`harmful+1`, 1 application) e marca tracking verificado | 7/7 |
| 10 | `strategies-isolation-role-scope` | estratégias | Estratégias builder/planner/projeto/global em dois projetos; consultas por papel/projeto | builder não recebe planner e vice-versa; `scope=projeto` não vaza para outro projeto; `scope=agente` é visível por papel em outro projeto; criação e validação `global` exigem confirmação explícita | 10/10 |

## 3. Gates e métricas

Saída estruturada (`--json`) com:

- identificação: `schema=1`, `benchmark="synthetic-strategies-attention"`,
  `version="1.0"`, `protocolVersion="1.0"`, `label`, `syntheticData=true`,
  `simulated=true`, `noCognitiveGainClaim=true`, `evidence=false`, `offline=true`,
  `llmCalls=0`, `networkCalls=0`, `nowMs`, `seed`;
- `methodology`: modo offline determinístico, módulos avaliados, observação sobre
  bancos sintéticos, ausência de braço de ganho cognitivo e nota de limite;
- `scenarios`: por cenário, `observed`, `gates` (`name`, `op`, `threshold`, `actual`,
  `passed`, `description`), `passed` e `justification`;
- `metrics`:
  - `scenarioCount`, `attentionScenarios`, `strategiesScenarios`,
    `scenariosPassed`, `scenariosFailed`;
  - `scenarioGatesTotal/Passed/Failed`, `scenarioGatePassRate` (arredondada a 3
    casas), `attentionScenarioGatesPassed`, `strategiesScenarioGatesPassed`;
  - `gatesTotal/Passed/Failed`, `gatePassRate` (inclui gates globais);
  - `attentionWeightsUnchanged`, `neuralDisabled`, `rlDisabled`, `llmCalls`,
    `networkCalls`;
- `gates`: todos os gates dos cenários (com `scenario=<id>`) mais 12 gates globais
  (`scenarios_min >= 8`, `scenarios_all_passed`, `attention_scenarios_min >= 5`,
  `strategies_scenarios_min >= 5`, `attention_weights_unchanged`,
  `attention_neural_config_unchanged`, `neural_disabled`, `rl_disabled`,
  `llm_calls == 0`, `network_calls == 0`, `synthetic_only`, `no_cognitive_gain_claim`);
- `passed`: verdadeiro somente se todos os cenários e gates passarem;
- `hash`: `sha256(JSON.stringify(core))`, onde `core` exclui `hash`, `manifest` e
  `reproducible`; `manifest = "synthetic-strategies-attention@1.0:<hash>"`;
- `reproducible`: verdadeiro somente se duas execuções internas completas gerarem
  o mesmo `core` e o mesmo `hash`;
- `limits`: limites declarados (cenários sintéticos, sem LLM/rede, sem ganho
  cognitivo, pesos/neural/RL intactos, sem IDs/timestamps/caminhos temporários,
  sem `~/.memd`, violações reportadas com `passed=false`/exit ≠ 0).

## 4. Resultados reais observados

Execução de referência (ambiente offline, `Store(":memory:")`):

- **Cenários:** 10/10 verdes (5 atenção, 5 estratégias).
- **Gates de cenário:** 87/87 (atenção 41/41; estratégias 46/46).
- **Gates totais (cenários + 12 globais):** 99/99; `gatePassRate=1`.
- **Observados-chave:** seleção escolhe etapa que desbloqueia; `stale=true` com
  `freshness=desatualizado`; troca sem checkpoint rejeitada e com checkpoint aceita
  com custo de troca positivo; 2 explorações aceitas e terceira negada; estagnação
  `reconsider`/`REASSESS` → suspensão com checkpoint → retomada preservando foco,
  próximo passo e tentativas; candidata `helpful=1`/`distinct=1` não recomendada nem
  injetada; multi-projeto `validada` (`helpful=2`, `harmless=0`, `distinct=2`) e
  injetada em outro projeto; prejudicial com `harmful=3`/`helpful=1` aposentada e
  rejeitada após retirada; recomendação/declaração sem crédito e aplicação explícita
  creditando; isolamento por papel/projeto e confirmação global.
- **Pesos/neural/RL:** `attentionWeightsUnchanged=true`, `neuralDisabled=true`,
  `rlDisabled=true`, `llmCalls=0`, `networkCalls=0`.
- **Hash da execução de referência:**
  `43068d4e299ce59d75e6fbb82a29d713629048607e6c819756c875ca67384a39`;
  **manifest:**
  `synthetic-strategies-attention@1.0:43068d4e299ce59d75e6fbb82a29d713629048607e6c819756c875ca67384a39`;
  `reproducible=true`.
- **Resultado nulo/negativo honesto:** não há braço de ganho cognitivo nem
  comparação contra baseline real. A matriz é uma checagem de regressão/invariantes;
  se um gate falhar, o relatório aponta o cenário/gate violado e exit code ≠ 0.

## 5. Determinismo e reprodução

- Duas invocações `bun bench/synthetic-strategies-attention.ts --json` produzem
  saídas **idênticas byte a byte** (verificado com `cmp`), com o mesmo `hash`,
  `manifest` e `reproducible=true`.
- O relatório **não emite** timestamps internos, IDs aleatórios (`plan_`, `step`,
  `strat_`, `ses_`, etc.), caminhos temporários (`tmpdir()`), `homedir()` nem
  latência de parede; o relógio fixo é apenas a referência `nowMs` declarada.
- O bookkeeping de migração do `Store` em memória usa relógio de parede na
  inicialização (`schema_migrations.applied_at`), mas não é emitido nem coberto pelo
  hash — a mesma disciplina adotada na avaliação E12.
- Os cenários rodam em banco sintético por cenário (`Store(":memory:")`). O único
  cenário com disco usa `mkdtempSync` isolado e commits git com datas/identidade
  fixas; o diretório é removido ao final e o caminho/hash de commit não entra no
  relatório. A CLI testada com `MEMD_HOME` alternativo não cria arquivos nele.
- Testes verificam hash recomputável, duas execuções completas idênticas, CLI
  `--json` duas vezes com `stdout` idêntico, saída sem `tmpdir()`/`homedir()`/segredos,
  e detecção de violação por expectativa alterada no avaliador puro.

## 6. Limitações explícitas

- **Sem alegação de ganho cognitivo:** a matriz mede invariantes determinísticos em
  cenários sintéticos controlados; não demonstra melhora de decisão, produtividade,
  qualidade ou custo em agentes/LLM reais.
- **Escopo reduzido:** cobre os invariantes pré-registrados listados acima; não
  substitui testes unitários existentes de atenção/estratégias nem benchmarks
  `bench/attention.ts`, `bench/attention-sim.ts` ou `bench/strategies.ts`.
- **Dados sintéticos:** os cenários são escritos no código, sem dados reais ou
  segredos; não usam `~/.memd`, banco real, LLM ou rede.
- **Pesos congelados:** os cenários não avaliam peso neural, RL online ou calibração
  adaptativa; neural e RL ficam desativados e os pesos default são verificados como
  inalterados.
- **Latência/custo:** não medidos (`latencyMs` ausente); apenas contadores
  declarativos `llmCalls=0` e `networkCalls=0`.
- **Integração:** o script `bench:synthetic-strategies-attention` é adicional e não
  altera `bench:ci` nem `DEFAULT_BENCHMARKS` (11 benchmarks da E10). A v0.8, o bloco
  canônico e os documentos E-SPAWN/E11/E12/E13 permanecem preservados.

## 7. Reprodução

```bash
bun run bench:synthetic-strategies-attention
bun run bench:synthetic-strategies-attention --json
bun test memd/test/v09-synthetic-strategies-attention.test.ts
bun run typecheck
bun run bench:artifacts:check
```
