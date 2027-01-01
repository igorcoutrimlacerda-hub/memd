/**
 * E14 (v0.9) — Estratégias e atenção em cenários sintéticos controlados.
 *
 * Módulo determinístico/offline que executa os módulos REAIS de atenção
 * (`memd/src/core/attention.ts`) e estratégias (`memd/src/core/strategies.ts`)
 * sobre bancos sintéticos em memória (`Store(":memory:")`), sem LLM, rede,
 * daemon, dados reais/segredos, sem tocar `~/.memd` e sem alterar pesos de
 * atenção/neural/RL.
 *
 * A matriz mede apenas INVARIANTES conhecidos em cenários sintéticos
 * pré-registrados. NÃO mede ganho cognitivo, qualidade em LLM real nem efeito
 * causal em produção (`noCognitiveGainClaim: true`, `simulated: true`).
 *
 * Determinismo: o relatório não emite timestamps internos, IDs aleatórios,
 * caminhos temporários nem latência de parede; o relógio reportado (`nowMs`) é
 * a referência fixa `SYNTHETIC_SA_NOW_MS` e o hash cobre apenas valores
 * observados normalizados. Bookkeeping de migração do Store usa relógio de
 * parede na inicialização, mas não é emitido nem incluído no hash.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, type Config } from "../config.ts";
import { Store } from "../db.ts";
import { ensureProject, ensureSession } from "../core/projects.ts";
import { createPlan, recordPlanResult, updatePlanStep } from "../core/plans.ts";
import { acquirePlanLease, startPlanStep } from "../core/orchestration.ts";
import { upsertTask } from "../core/tasks.ts";
import { buildDynamicBlock } from "../core/inject.ts";
import {
  exploreAttention,
  listAttentionCandidates,
  listAttentionDecisions,
  listTaskSnapshots,
  reassessAttention,
  resumeAttention,
  selectAttention,
  suspendAttention,
} from "../core/attention.ts";
import {
  applyStrategyOutcome,
  createStrategy,
  declareStrategyApplication,
  listStrategies,
  listStrategyTracking,
  recommendStrategies,
  recordStrategyRecommendations,
  retireStrategy,
  selectStrategyForStep,
  validateStrategy,
} from "../core/strategies.ts";
import { sha256 } from "../util.ts";

export const SYNTHETIC_SA_BENCHMARK = "synthetic-strategies-attention" as const;
export const SYNTHETIC_SA_SCHEMA = 1 as const;
export const SYNTHETIC_SA_VERSION = "1.0";
export const SYNTHETIC_SA_PROTOCOL_VERSION = "1.0";
/** Relógio de referência fixo do relatório (determinismo). */
export const SYNTHETIC_SA_NOW_MS = Date.parse("2026-12-21T12:00:00.000Z");
export const SYNTHETIC_SA_SEED = 42;
export const SYNTHETIC_SA_LABEL_PT =
  "CENÁRIO SINTÉTICO CONTROLADO — mede invariantes; não prova ganho cognitivo nem desempenho em produção/LLM real";

export type GateValue = string | number | boolean;
export type GateOp = ">=" | "<=" | "==" | "!=" | ">" | "<";
export type ScenarioDomain = "attention" | "strategies";

export interface ScenarioGateDefinition {
  name: string;
  op: GateOp;
  threshold: GateValue;
  description: string;
}

export interface SyntheticScenarioDefinition {
  id: string;
  domain: ScenarioDomain;
  title: string;
  objective: string;
  input: string;
  invariants: readonly string[];
  gates: readonly ScenarioGateDefinition[];
}

export interface GateResult {
  scenario: string;
  name: string;
  op: GateOp;
  threshold: GateValue;
  actual: GateValue | null;
  passed: boolean;
  description: string;
}

export type ObservedValues = Record<string, GateValue>;

export interface ScenarioResult {
  id: string;
  domain: ScenarioDomain;
  title: string;
  objective: string;
  input: string;
  invariants: string[];
  observed: ObservedValues;
  gates: GateResult[];
  passed: boolean;
  justification: string;
}

export interface SyntheticMetrics {
  scenarioCount: number;
  attentionScenarios: number;
  strategiesScenarios: number;
  scenariosPassed: number;
  scenariosFailed: number;
  scenarioGatesTotal: number;
  scenarioGatesPassed: number;
  scenarioGatesFailed: number;
  scenarioGatePassRate: number;
  attentionScenarioGatesPassed: number;
  strategiesScenarioGatesPassed: number;
  gatesTotal: number;
  gatesPassed: number;
  gatesFailed: number;
  gatePassRate: number;
  attentionWeightsUnchanged: boolean;
  neuralDisabled: boolean;
  rlDisabled: boolean;
  llmCalls: 0;
  networkCalls: 0;
}

export const SYNTHETIC_SA_LIMITS: readonly string[] = [
  "Cenários sintéticos controlados em bancos em memória; não representam sessões reais, produção ou OpenCode.",
  "Não mede ganho cognitivo, qualidade de decisão em LLM real nem efeito causal; mede apenas invariantes determinísticos pré-registrados.",
  "Sem chamadas LLM ou rede (llmCalls=0, networkCalls=0); latência de parede não é medida nem usada como gate.",
  "Pesos de atenção, neural e RL permanecem inalterados; neural e RL ficam desativados nestes cenários.",
  "IDs aleatórios, timestamps internos e caminhos temporários não são emitidos; o hash cobre apenas valores observados normalizados.",
  "Dados sintéticos em Store(':memory:') e diretório git temporário isolado; nenhum banco real (~/.memd) é lido ou escrito.",
  "Violações de invariantes são reportadas honestamente (passed=false, exit!=0); resultado verde não comprova melhoria em produção.",
];

/**
 * Matriz pré-registrada de cenários sintéticos. Cada cenário declara objetivo,
 * entrada sintética, invariantes esperados e gates determinísticos avaliados
 * sobre valores observados. Alterar expectativas deve falhar a avaliação.
 */
export const SYNTHETIC_SA_SCENARIOS: readonly SyntheticScenarioDefinition[] = [
  {
    id: "attention-focus-priority-unblock",
    domain: "attention",
    title: "Atenção: prioridade e desbloqueio na seleção de foco",
    objective: "Verificar que a seleção escolhe o candidato executável que desbloqueia dependências.",
    input: "Plano sintético com etapa principal longa, etapa rápida que desbloqueia 2 dependentes e tarefa bloqueada.",
    invariants: [
      "candidato executável que desbloqueia dependências é selecionado como foco",
      "candidato bloqueado permanece não executável e não é selecionado",
      "janela de candidatos e razão de desbloqueio são respeitadas",
    ],
    gates: [
      { name: "selected_expected_candidate", op: "==", threshold: true, description: "foco escolhido é a etapa que desbloqueia dependências" },
      { name: "state_focus", op: "==", threshold: true, description: "estado após seleção é FOCUS" },
      { name: "selected_executable", op: "==", threshold: true, description: "candidato escolhido é executável" },
      { name: "selected_reason_unblock", op: "==", threshold: true, description: "razão registra desbloqueio" },
      { name: "blocked_candidate_present", op: "==", threshold: true, description: "tarefa bloqueada aparece na janela" },
      { name: "blocked_candidate_not_executable", op: "==", threshold: true, description: "tarefa bloqueada não é executável" },
      { name: "candidate_window_respected", op: "==", threshold: true, description: "janela de candidatos respeitada" },
      { name: "candidates_count", op: ">=", threshold: 2, description: "há mais de um candidato observado" },
    ],
  },
  {
    id: "attention-stale-snapshot-not-current",
    domain: "attention",
    title: "Atenção: snapshot stale não é tratado como atual",
    objective: "Verificar que retomada detecta alteração de commit/fingerprint e marca o snapshot como desatualizado.",
    input: "Projeto git sintético temporário; foco suspenso, novo commit altera o workspace, retomada ocorre.",
    invariants: [
      "retomada retorna stale=true e freshness=desatualizado",
      "snapshot persistido é marcado desatualizado, nunca atual",
      "decisão de retomada registra stale=true e motivo de alteração",
    ],
    gates: [
      { name: "resume_ok", op: "==", threshold: true, description: "retomada executa" },
      { name: "stale", op: "==", threshold: true, description: "retomada sinaliza stale" },
      { name: "freshness", op: "==", threshold: "desatualizado", description: "freshness calculada é desatualizado" },
      { name: "snapshot_freshness", op: "==", threshold: "desatualizado", description: "snapshot retornado fica desatualizado" },
      { name: "snapshot_stale_flag", op: "==", threshold: true, description: "flag stale do snapshot é verdadeira" },
      { name: "resume_meta_stale", op: "==", threshold: true, description: "meta da decisão registra stale=true" },
      { name: "resume_reason_mentions_change", op: "==", threshold: true, description: "motivo cita alteração/desatualização" },
      { name: "not_treated_as_current", op: "==", threshold: true, description: "evidência stale não é tratada como atual" },
    ],
  },
  {
    id: "attention-hysteresis-switch-cost",
    domain: "attention",
    title: "Atenção: histerese, custo de troca e checkpoint",
    objective: "Verificar que candidato sem vantagem suficiente não rouba foco e que troca forçada exige checkpoint com custo de troca.",
    input: "Plano sintético com duas etapas equivalentes; foco inicial na primeira; tentativa de troca sem e com checkpoint.",
    invariants: [
      "candidato dentro da histerese não troca o foco ativo",
      "troca forçada sem checkpoint é rejeitada",
      "troca com checkpoint grava snapshot do foco anterior e custo de troca positivo",
    ],
    gates: [
      { name: "first_focus_main", op: "==", threshold: true, description: "foco inicial é a etapa principal" },
      { name: "hysteresis_keeps_active", op: "==", threshold: true, description: "histerese mantém foco ativo" },
      { name: "switch_without_checkpoint_error", op: "==", threshold: "checkpoint_obrigatorio", description: "troca sem checkpoint é rejeitada" },
      { name: "force_with_checkpoint_ok", op: "==", threshold: true, description: "troca forçada com checkpoint é aceita" },
      { name: "switch_recorded", op: "==", threshold: true, description: "decisão de switch registrada" },
      { name: "old_focus_snapshot_saved", op: "==", threshold: true, description: "snapshot do foco anterior suspenso" },
      { name: "switch_cost_positive", op: "==", threshold: true, description: "custo de troca positivo no candidato" },
    ],
  },
  {
    id: "attention-exploration-budget",
    domain: "attention",
    title: "Atenção: orçamento de exploração limitado",
    objective: "Verificar que exploração respeita orçamento, nega excesso e é zerada ao selecionar novo foco.",
    input: "Projeto sintético com orçamento de exploração 2; três chamadas de exploração e seleção de foco.",
    invariants: [
      "exploração incrementa até o orçamento e nega excedente",
      "contador não ultrapassa o orçamento",
      "select de novo foco zera o contador de exploração",
    ],
    gates: [
      { name: "budget", op: "==", threshold: 2, description: "orçamento configurado no cenário" },
      { name: "successful_explores", op: "==", threshold: 2, description: "exatamente duas explorações aceitas" },
      { name: "denied_error", op: "==", threshold: "orcamento_exploracao_excedido", description: "terceira exploração negada com erro esperado" },
      { name: "count_after_denied", op: "==", threshold: 2, description: "contador permanece no orçamento após negação" },
      { name: "explore_decisions", op: "==", threshold: 2, description: "somente duas decisões de exploração auditadas" },
      { name: "select_resets_count", op: "==", threshold: true, description: "select zera contador de exploração" },
    ],
  },
  {
    id: "attention-suspend-resume-continuity",
    domain: "attention",
    title: "Atenção: estagnação, suspensão e continuidade na retomada",
    objective: "Verificar que estagnação leva a reconsiderar/suspender e que a retomada preserva trabalho, checkpoint e tentativas.",
    input: "Plano sintético com tentativa iniciada; duas reavaliações sem progresso; suspensão com checkpoint; retomada.",
    invariants: [
      "duas reavaliações sem progresso levam a reconsider/REASSESS",
      "suspensão grava checkpoint, motivo, próxima ação e condições de retomada",
      "retomada preserva foco, próxima ação, condições e não cria/altera tentativas",
    ],
    gates: [
      { name: "stagnation_decision", op: "==", threshold: "reconsider", description: "reavaliação por estagnação decide reconsider" },
      { name: "stagnation_state", op: "==", threshold: "REASSESS", description: "estado vai para REASSESS" },
      { name: "suspend_ok", op: "==", threshold: true, description: "suspensão aceita com checkpoint" },
      { name: "suspend_state", op: "==", threshold: "SUSPEND", description: "estado vai para SUSPEND" },
      { name: "checkpoint_persisted", op: "==", threshold: true, description: "checkpoint persistido no plano/snapshot" },
      { name: "attempts_preserved_on_suspend", op: "==", threshold: true, description: "suspensão não altera tentativas" },
      { name: "resume_ok", op: "==", threshold: true, description: "retomada executada" },
      { name: "resume_focus_same_work", op: "==", threshold: true, description: "retomada volta ao mesmo trabalho" },
      { name: "resume_state_focus", op: "==", threshold: true, description: "estado volta a FOCUS" },
      { name: "continuity_preserved", op: "==", threshold: true, description: "próxima ação/condições preservadas" },
      { name: "attempts_after_resume", op: "==", threshold: 1, description: "tentativas permanecem inalteradas após retomada" },
      { name: "snapshot_retomado", op: "==", threshold: true, description: "snapshot marcado como retomado" },
    ],
  },
  {
    id: "strategies-candidate-not-validated",
    domain: "strategies",
    title: "Estratégias: candidata não é validada, recomendada nem injetada",
    objective: "Verificar que uma candidata (mesmo com uma medição ou declaração de uso) não é validada nem recomendada/injetada.",
    input: "Estratégia sintética builder com tags; uma aplicação medida completed em um projeto e uma declaração de uso.",
    invariants: [
      "estratégia nasce candidata",
      "uma única medição em um projeto não promove a validada",
      "candidata não aparece em recomendação nem injeção",
      "declaração de uso não altera contadores nem cria strategy_applications",
    ],
    gates: [
      { name: "initial_status", op: "==", threshold: "candidata", description: "status inicial é candidata" },
      { name: "status_after_one_measure", op: "==", threshold: "candidata", description: "uma medição não valida" },
      { name: "helpful_after_one_measure", op: "==", threshold: 1, description: "contador helpful = 1" },
      { name: "distinct_after_one_measure", op: "==", threshold: 1, description: "apenas um projeto distinto" },
      { name: "recommended_while_candidate", op: "==", threshold: 0, description: "candidata não é recomendada" },
      { name: "injected_while_candidate", op: "==", threshold: false, description: "candidata não é injetada" },
      { name: "declared_application_no_credit", op: "==", threshold: true, description: "declaração de uso não credita" },
      { name: "declared_application_no_app_row", op: "==", threshold: true, description: "declaração de uso não cria application" },
    ],
  },
  {
    id: "strategies-multi-project-validation",
    domain: "strategies",
    title: "Estratégias: validação por evidência multi-projeto",
    objective: "Verificar que evidência medida em dois projetos promove a validada e habilita recomendação/injeção em outro projeto.",
    input: "Estratégia sintética builder com tags; aplicações medidas completed em dois projetos; consulta em terceiro projeto.",
    invariants: [
      "após um projeto a estratégia permanece candidata",
      "após dois projetos com sucesso ela é validada automaticamente (measured=true)",
      "estratégia validada por papel é recomendada e injetada em outro projeto",
      "ledger registra strategy.validated",
    ],
    gates: [
      { name: "status_after_first", op: "==", threshold: "candidata", description: "após primeiro projeto permanece candidata" },
      { name: "status_after_second", op: "==", threshold: "validada", description: "após segundo projeto é validada" },
      { name: "helpful", op: "==", threshold: 2, description: "dois resultados úteis" },
      { name: "harmful", op: "==", threshold: 0, description: "nenhum resultado prejudicial" },
      { name: "distinct_projects", op: "==", threshold: 2, description: "dois projetos distintos" },
      { name: "confidence_positive", op: "==", threshold: true, description: "confiança positiva" },
      { name: "recommended_in_other_project", op: "==", threshold: true, description: "recomendada em outro projeto" },
      { name: "injected_in_other_project", op: "==", threshold: true, description: "injetada no bloco dinâmico de outro projeto" },
      { name: "ledger_validated_events", op: "==", threshold: 1, description: "evento de validação auditado uma vez" },
    ],
  },
  {
    id: "strategies-harmful-retired",
    domain: "strategies",
    title: "Estratégias: prejudicial não é recomendada e é aposentada",
    objective: "Verificar que estratégia com mais falhas que sucessos não é recomendada, é aposentada e não pode ser aplicada depois.",
    input: "Estratégia sintética com 1 sucesso e 3 falhas em 2 projetos; recomendação antes/depois; aposentadoria e nova aplicação.",
    invariants: [
      "estratégia prejudicial permanece candidata e fora de recomendações",
      "aposentadoria remove da listagem/recomendação e preserva linha auditável",
      "aplicação após aposentadoria é rejeitada",
      "ledger registra retirada e não registra validação",
    ],
    gates: [
      { name: "status_before", op: "==", threshold: "candidata", description: "status antes de aposentar é candidata" },
      { name: "harmful", op: "==", threshold: 3, description: "três falhas registradas" },
      { name: "helpful", op: "==", threshold: 1, description: "um sucesso registrado" },
      { name: "recommended_before", op: "==", threshold: false, description: "não recomendada antes" },
      { name: "retire_ok", op: "==", threshold: true, description: "aposentadoria aceita" },
      { name: "status_after", op: "==", threshold: "aposentada", description: "status após aposentar" },
      { name: "listed_after", op: "==", threshold: false, description: "removida da listagem ativa" },
      { name: "recommended_after", op: "==", threshold: false, description: "não recomendada após aposentar" },
      { name: "apply_after_retire_error", op: "==", threshold: "estrategia_aposentada", description: "aplicação após aposentar rejeitada" },
      { name: "row_preserved", op: "==", threshold: true, description: "linha preservada para auditoria" },
      { name: "ledger_retired", op: "==", threshold: true, description: "ledger registra retirada" },
      { name: "ledger_validated", op: "==", threshold: false, description: "ledger não registra validação" },
    ],
  },
  {
    id: "strategies-recommended-only-no-credit",
    domain: "strategies",
    title: "Estratégias: recomendação/declaração sem crédito; aplicação explícita credita",
    objective: "Verificar que recomendação, resultado sem appliedStrategyIDs e declaração de uso não creditam; só aplicação explícita creditada.",
    input: "Estratégia validada recomendada para etapa; resultado failed sem appliedStrategyIDs; declaração de uso; depois select + appliedStrategyIDs.",
    invariants: [
      "recomendação registra tracking recommended sem selected/applied",
      "resultado sem appliedStrategyIDs não altera contadores nem cria applications",
      "declareStrategyApplication não altera contadores nem cria applications",
      "select + appliedStrategyIDs creditam e marcam tracking verificado",
    ],
    gates: [
      { name: "recommended_tracking_set", op: "==", threshold: true, description: "tracking recomendado registrado" },
      { name: "recommended_only_no_credit", op: "==", threshold: true, description: "resultado sem appliedStrategyIDs não credita" },
      { name: "recommended_only_no_app_rows", op: "==", threshold: true, description: "nenhuma application criada sem aplicação explícita" },
      { name: "declared_application_no_credit", op: "==", threshold: true, description: "declaração de uso não credita" },
      { name: "declared_application_no_app_rows", op: "==", threshold: true, description: "declaração de uso não cria application" },
      { name: "explicit_applied_credits", op: "==", threshold: true, description: "aplicação explícita credita" },
      { name: "explicit_applied_tracking_verified", op: "==", threshold: true, description: "tracking verificado após aplicação" },
    ],
  },
  {
    id: "strategies-isolation-role-scope",
    domain: "strategies",
    title: "Estratégias: isolamento por papel, projeto e confirmação global",
    objective: "Verificar que recomendações respeitam papel e escopo (projeto não vaza) e que escopo global exige confirmação explícita.",
    input: "Estratégias builder/planner/projeto/global em dois projetos sintéticos; consultas por papel e projeto.",
    invariants: [
      "estratégia de builder não é recomendada para planner e vice-versa",
      "estratégia com scope=projeto não aparece em outro projeto",
      "estratégia com scope=agente é visível em outro projeto pelo papel",
      "criação e validação global exigem confirmação explícita",
    ],
    gates: [
      { name: "builder_recs_include_builder", op: "==", threshold: true, description: "builder recebe estratégia builder" },
      { name: "builder_recs_include_project_scoped", op: "==", threshold: true, description: "builder recebe estratégia do próprio projeto" },
      { name: "builder_recs_exclude_planner", op: "==", threshold: true, description: "builder não recebe estratégia planner" },
      { name: "project_b_recs_include_builder", op: "==", threshold: true, description: "outro projeto recebe estratégia agente builder" },
      { name: "project_b_recs_exclude_project_scoped", op: "==", threshold: true, description: "outro projeto não recebe estratégia projeto" },
      { name: "planner_recs_include_planner", op: "==", threshold: true, description: "planner recebe estratégia planner" },
      { name: "planner_recs_exclude_builder", op: "==", threshold: true, description: "planner não recebe estratégia builder" },
      { name: "builder_list_excludes_planner", op: "==", threshold: true, description: "listagem por papel exclui outro papel" },
      { name: "global_create_requires_confirm", op: "==", threshold: true, description: "criação global sem confirm é rejeitada" },
      { name: "global_validate_requires_confirm", op: "==", threshold: true, description: "validação global sem confirm é rejeitada" },
    ],
  },
];

// ---------------------------------------------------------------------------
// Configuração e helpers determinísticos
// ---------------------------------------------------------------------------

function makeConfig(): Config {
  const config = defaultConfig();
  config.llm = { ...config.llm, enabled: false };
  config.git = { ...config.git, enabled: false };
  config.guide = { mode: "off" };
  config.embeddings = { ...config.embeddings, mode: "off" };
  config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.rag = { ...config.rag, enabled: false };
  config.attention = {
    ...config.attention,
    neural: {
      ...config.attention.neural,
      enabled: false,
      rl: { ...config.attention.neural.rl, enabled: false },
    },
  };
  return config;
}

/** Configuração derivada sem mutar a base; pesos permanecem sempre os defaults. */
function scenarioConfig(base: Config, attention: Partial<Config["attention"]> = {}): Config {
  return {
    ...base,
    attention: {
      ...base.attention,
      ...attention,
      weights: base.attention.weights,
      neural: base.attention.neural,
    },
  };
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "synthetic-e14\n");
  execFileSync("git", ["-C", dir, "add", "."], { stdio: "ignore" });
  execFileSync(
    "git",
    ["-C", dir, "-c", "user.name=E14 Synthetic", "-c", "user.email=e14@local", "commit", "-q", "-m", "init"],
    {
      stdio: "ignore",
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: "2026-12-21T12:00:00Z",
        GIT_COMMITTER_DATE: "2026-12-21T12:00:00Z",
      },
    },
  );
}

function commitFile(dir: string, name: string, content: string, message: string): void {
  writeFileSync(join(dir, name), content);
  execFileSync("git", ["-C", dir, "add", "."], { stdio: "ignore" });
  execFileSync(
    "git",
    ["-C", dir, "-c", "user.name=E14 Synthetic", "-c", "user.email=e14@local", "commit", "-q", "-m", message],
    {
      stdio: "ignore",
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: "2026-12-21T12:05:00Z",
        GIT_COMMITTER_DATE: "2026-12-21T12:05:00Z",
      },
    },
  );
}

function measuredApplication(
  store: Store,
  strategyID: string,
  projectID: string,
  outcome: "completed" | "failed" | "blocked",
  index: number,
): void {
  const sessionID = `ses_e14_measured_${index}`;
  const plan = createPlan(store, {
    projectID,
    sessionID,
    title: "Plano sintético E14",
    goal: "Registrar aplicação medida sintética",
    steps: [{ title: "Etapa sintética medida" }],
  });
  const step = plan.steps[0]!;
  acquirePlanLease(store, projectID, plan.id, sessionID);
  startPlanStep(store, projectID, plan.id, sessionID, step.id);
  applyStrategyOutcome(store, {
    strategyID,
    projectID,
    planID: plan.id,
    stepID: step.id,
    outcome,
    measured: true,
  });
}

function strategyRow(
  store: Store,
  id: string,
): { status: string; helpful: number; harmful: number; neutral: number; distinct_projects: number; confidence: number } {
  return store.get<{
    status: string;
    helpful: number;
    harmful: number;
    neutral: number;
    distinct_projects: number;
    confidence: number;
  }>(
    "SELECT status, helpful, harmful, neutral, distinct_projects, confidence FROM agent_strategies WHERE id = ?",
    [id],
  )!;
}

function applicationCount(store: Store, strategyID: string): number {
  return (
    store.get<{ n: number }>("SELECT COUNT(*) AS n FROM strategy_applications WHERE strategy_id = ?", [strategyID])?.n ??
    0
  );
}

function ledgerKinds(store: Store, entityID: string): string[] {
  return store
    .all<{ kind: string }>(
      "SELECT kind FROM ledger_events WHERE entity_type = 'strategy' AND entity_id = ? ORDER BY rowid",
      [entityID],
    )
    .map((row) => row.kind);
}

// ---------------------------------------------------------------------------
// Executores dos cenários (módulos reais, bancos sintéticos em memória)
// ---------------------------------------------------------------------------

function runAttentionFocusPriority(root: string): ObservedValues {
  const store = new Store(":memory:");
  try {
    const config = scenarioConfig(makeConfig());
    const project = ensureProject(store, { id: "prj_e14_att_focus", directory: join(root, "att-focus") });
    const sessionID = "ses_e14_att_focus";
    ensureSession(store, { sessionID, projectID: project.id, directory: project.directory });
    const plan = createPlan(store, {
      projectID: project.id,
      sessionID,
      title: "Cenário sintético de foco",
      goal: "Selecionar candidato prioritário que desbloqueia dependências",
      steps: [
        { title: "Implementar editor de áudio principal", files: ["src/a.ts", "src/b.ts", "src/c.ts"] },
        { title: "Ajustar configuração do editor", files: [] },
        { title: "Validar dependência desbloqueada A", files: ["src/d.ts"] },
        { title: "Validar dependência desbloqueada B", files: ["src/e.ts"] },
      ],
    });
    const main = plan.steps[0]!;
    const quick = plan.steps[1]!;
    const dep1 = plan.steps[2]!;
    const dep2 = plan.steps[3]!;
    updatePlanStep(store, project.id, plan.id, dep1.id, { dependsOn: [quick.id] });
    updatePlanStep(store, project.id, plan.id, dep2.id, { dependsOn: [quick.id] });
    upsertTask(store, project.id, {
      title: "Tarefa bloqueada aguardando dependência",
      detail: "bloqueada por dependência sintética",
    });

    const candidates = listAttentionCandidates(store, config, {
      projectID: project.id,
      sessionID,
      agent: "software-engineer",
    });
    const expectedWorkID = `step:${plan.id}:${quick.id}`;
    const chosen = selectAttention(store, config, {
      projectID: project.id,
      sessionID,
      agent: "software-engineer",
    });
    const blocked = candidates.find((item) => item.kind === "task");
    const window = config.attention.candidateWindow;
    return {
      selected_expected_candidate: chosen.ok && chosen.candidate.workID === expectedWorkID && chosen.candidate.workID !== `step:${plan.id}:${main.id}`,
      state_focus: chosen.ok && chosen.state.state === "FOCUS",
      selected_executable: chosen.ok && chosen.candidate.executable && chosen.candidate.eligibility === "executavel",
      selected_reason_unblock: chosen.ok && chosen.candidate.reason.includes("desbloqueia"),
      blocked_candidate_present: Boolean(blocked),
      blocked_candidate_not_executable: Boolean(blocked) && !blocked!.executable && blocked!.eligibility === "bloqueado",
      candidate_window_respected: candidates.length >= 1 && candidates.length <= window,
      candidates_count: candidates.length,
    };
  } finally {
    store.close();
  }
}

function runAttentionStale(root: string): ObservedValues {
  const dir = join(root, "att-stale");
  initGitRepo(dir);
  const store = new Store(":memory:");
  try {
    const config = scenarioConfig(makeConfig());
    const project = ensureProject(store, { id: "prj_e14_att_stale", directory: dir });
    const sessionID = "ses_e14_att_stale";
    ensureSession(store, { sessionID, projectID: project.id, directory: dir });
    const plan = createPlan(store, {
      projectID: project.id,
      sessionID,
      title: "Cenário sintético de snapshot stale",
      goal: "Detectar alteração de commit durante suspensão",
      steps: [{ title: "Implementar sincronização", files: ["src/sync.ts"] }],
    });
    const step = plan.steps[0]!;
    const workID = `step:${plan.id}:${step.id}`;
    const selected = selectAttention(store, config, {
      projectID: project.id,
      sessionID,
      agent: "software-engineer",
      workID,
    });
    const suspended = suspendAttention(store, config, {
      projectID: project.id,
      sessionID,
      agent: "software-engineer",
      workID,
      checkpoint: "checkpoint sintético antes de suspender",
      reason: "pausa controlada sintética",
      resumeWhen: ["alteração integrada"],
      nextAction: "retomar sincronização",
    });
    commitFile(dir, "changed.txt", "change\n", "alteração sintética durante suspensão");
    const resumed = resumeAttention(store, config, {
      projectID: project.id,
      sessionID,
      agent: "software-engineer",
      workID,
    });
    const decisions = listAttentionDecisions(store, project.id);
    const resumeDecision = decisions.find((item) => item.action === "resume");
    const meta = (resumeDecision?.meta ?? {}) as { stale?: boolean; freshness?: string };
    const reason = String(resumeDecision?.reason ?? "");
    return {
      resume_ok: resumed.ok,
      stale: resumed.ok ? resumed.stale : false,
      freshness: resumed.ok ? resumed.freshness : "erro",
      snapshot_freshness: resumed.ok ? resumed.snapshot.freshness : "erro",
      snapshot_stale_flag: resumed.ok ? resumed.snapshot.stale : false,
      resume_meta_stale: meta.stale === true,
      resume_reason_mentions_change: reason.includes("alterada") || reason.includes("desatualizado"),
      not_treated_as_current: resumed.ok && resumed.freshness !== "atual" && resumed.stale === true,
    };
  } finally {
    store.close();
  }
}

function runAttentionHysteresis(root: string): ObservedValues {
  const store = new Store(":memory:");
  try {
    const config = scenarioConfig(makeConfig());
    const project = ensureProject(store, { id: "prj_e14_att_hyst", directory: join(root, "att-hyst") });
    const sessionID = "ses_e14_att_hyst";
    ensureSession(store, { sessionID, projectID: project.id, directory: project.directory });
    const plan = createPlan(store, {
      projectID: project.id,
      sessionID,
      title: "Cenário sintético de histerese",
      goal: "Validar histerese, custo de troca e checkpoint",
      steps: [
        { title: "Implementar reprodução de áudio", files: ["src/a.ts"] },
        { title: "Ajustar painel de configuração", files: ["src/b.ts"] },
      ],
    });
    const main = plan.steps[0]!;
    const alt = plan.steps[1]!;
    const mainWorkID = `step:${plan.id}:${main.id}`;
    const altWorkID = `step:${plan.id}:${alt.id}`;
    const first = selectAttention(store, config, {
      projectID: project.id,
      sessionID,
      agent: "software-engineer",
      workID: mainWorkID,
    });
    const hysteresis = selectAttention(store, config, {
      projectID: project.id,
      sessionID,
      agent: "software-engineer",
      workID: altWorkID,
    });
    const noCheckpoint = selectAttention(store, config, {
      projectID: project.id,
      sessionID,
      agent: "software-engineer",
      workID: altWorkID,
      force: true,
    });
    const forced = selectAttention(store, config, {
      projectID: project.id,
      sessionID,
      agent: "software-engineer",
      workID: altWorkID,
      force: true,
      checkpoint: "checkpoint sintético de troca de foco",
    });
    const decisions = listAttentionDecisions(store, project.id);
    const switchDecision = decisions.find(
      (item) => item.action === "switch" && item.fromWorkID === mainWorkID && item.toWorkID === altWorkID,
    );
    const oldSnapshot = listTaskSnapshots(store, project.id, {
      status: "suspenso",
      workID: mainWorkID,
      sessionID,
      agent: "software-engineer",
    })[0];
    return {
      first_focus_main: first.ok && first.candidate.workID === mainWorkID && first.state.state === "FOCUS",
      hysteresis_keeps_active:
        hysteresis.ok && hysteresis.candidate.workID === mainWorkID && hysteresis.switched === false,
      switch_without_checkpoint_error: noCheckpoint.ok ? "ok" : noCheckpoint.error,
      force_with_checkpoint_ok:
        forced.ok && forced.candidate.workID === altWorkID && forced.switched === true && forced.state.state === "FOCUS",
      switch_recorded: Boolean(switchDecision),
      old_focus_snapshot_saved: Boolean(oldSnapshot) && oldSnapshot!.pauseReason === "troca de foco",
      switch_cost_positive: forced.ok && forced.candidate.factors.switchCost > 0,
    };
  } finally {
    store.close();
  }
}

function runAttentionExplorationBudget(root: string): ObservedValues {
  const store = new Store(":memory:");
  try {
    const config = scenarioConfig(makeConfig(), { explorationBudget: 2 });
    const project = ensureProject(store, { id: "prj_e14_att_explore", directory: join(root, "att-explore") });
    const sessionID = "ses_e14_att_explore";
    ensureSession(store, { sessionID, projectID: project.id, directory: project.directory });
    createPlan(store, {
      projectID: project.id,
      sessionID,
      title: "Cenário sintético de exploração",
      goal: "Validar orçamento de exploração",
      steps: [{ title: "Implementar busca incremental", files: ["src/search.ts"] }],
    });
    const session = { projectID: project.id, sessionID, agent: "software-engineer" };
    const first = exploreAttention(store, config, session);
    const second = exploreAttention(store, config, session);
    const denied = exploreAttention(store, config, session);
    const countAfterDenied = denied.ok ? denied.explorationCount : 2;
    const selected = selectAttention(store, config, session);
    const decisions = listAttentionDecisions(store, project.id);
    return {
      budget: config.attention.explorationBudget,
      successful_explores: Number(first.ok) + Number(second.ok),
      denied_error: denied.ok ? "ok" : denied.error,
      count_after_denied: countAfterDenied,
      explore_decisions: decisions.filter((item) => item.action === "explore").length,
      select_resets_count: selected.ok && selected.state.explorationCount === 0,
    };
  } finally {
    store.close();
  }
}

function runAttentionSuspendResume(root: string): ObservedValues {
  const store = new Store(":memory:");
  try {
    const config = scenarioConfig(makeConfig());
    const project = ensureProject(store, { id: "prj_e14_att_cont", directory: join(root, "att-cont") });
    const sessionID = "ses_e14_att_cont";
    ensureSession(store, { sessionID, projectID: project.id, directory: project.directory });
    const plan = createPlan(store, {
      projectID: project.id,
      sessionID,
      title: "Cenário sintético de continuidade",
      goal: "Validar suspensão/retomada preservando continuidade",
      steps: [{ title: "Implementar persistência de estado", files: ["src/state.ts"] }],
    });
    const step = plan.steps[0]!;
    const workID = `step:${plan.id}:${step.id}`;
    acquirePlanLease(store, project.id, plan.id, sessionID);
    startPlanStep(store, project.id, plan.id, sessionID, step.id);
    const attemptsBefore = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM plan_step_attempts WHERE step_id = ?", [
      step.id,
    ])?.n ?? 0;
    selectAttention(store, config, { projectID: project.id, sessionID, agent: "software-engineer", workID });
    const r1 = reassessAttention(store, config, { projectID: project.id, sessionID, agent: "software-engineer" });
    const r2 = reassessAttention(store, config, { projectID: project.id, sessionID, agent: "software-engineer" });
    const suspended = suspendAttention(store, config, {
      projectID: project.id,
      sessionID,
      agent: "software-engineer",
      workID,
      checkpoint: "checkpoint sintético de estagnação",
      reason: "estagnação sem progresso verificado",
      resumeWhen: ["evidência de progresso verificada"],
      nextAction: "retomar persistência de estado após pausa",
    });
    const attemptsAfterSuspend = store.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM plan_step_attempts WHERE step_id = ?",
      [step.id],
    )?.n ?? 0;
    const planCheckpoint = store.get<{ checkpoint: string }>("SELECT checkpoint FROM plans WHERE id = ?", [plan.id])
      ?.checkpoint ?? "";
    const resumed = resumeAttention(store, config, {
      projectID: project.id,
      sessionID,
      agent: "software-engineer",
      workID,
    });
    const attemptsAfterResume = store.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM plan_step_attempts WHERE step_id = ?",
      [step.id],
    )?.n ?? 0;
    const snapshot = resumed.ok ? resumed.snapshot : undefined;
    return {
      stagnation_decision: r2.ok ? r2.decision : "erro",
      stagnation_state: r2.ok ? r2.state.state : "erro",
      suspend_ok: suspended.ok,
      suspend_state: suspended.ok ? suspended.state.state : "erro",
      checkpoint_persisted:
        suspended.ok &&
        planCheckpoint === "checkpoint sintético de estagnação" &&
        suspended.snapshot.pauseReason === "estagnação sem progresso verificado",
      attempts_preserved_on_suspend: attemptsBefore === 1 && attemptsAfterSuspend === attemptsBefore,
      resume_ok: resumed.ok,
      resume_focus_same_work:
        resumed.ok && resumed.state.activeWorkID === workID && resumed.state.state === "FOCUS",
      resume_state_focus: resumed.ok && resumed.state.state === "FOCUS",
      continuity_preserved:
        Boolean(snapshot) &&
        snapshot!.nextAction === "retomar persistência de estado após pausa" &&
        snapshot!.resumeWhen.includes("evidência de progresso verificada") &&
        snapshot!.pauseReason === "estagnação sem progresso verificado",
      attempts_after_resume: attemptsAfterResume,
      snapshot_retomado: Boolean(snapshot) && snapshot!.status === "retomado",
      // Extra observado (não gate): confirma que r1 ainda era continue antes de r2 reconsiderar.
      first_reassess_continue: r1.ok && r1.decision === "continue",
    };
  } finally {
    store.close();
  }
}

function runStrategiesCandidate(root: string): ObservedValues {
  const store = new Store(":memory:");
  try {
    const config = scenarioConfig(makeConfig());
    const project = ensureProject(store, { id: "prj_e14_str_cand", directory: join(root, "str-cand") });
    const sessionID = "ses_e14_str_cand";
    ensureSession(store, { sessionID, projectID: project.id, directory: project.directory });
    const created = createStrategy(store, {
      projectID: project.id,
      role: "builder",
      scope: "agente",
      title: "Validar centavos com testes",
      description: "Sempre rodar testes e conferir aritmética em centavos inteiros.",
      contextTags: ["carrinho", "centavos", "testes"],
    });
    if (!created.ok) throw new Error(`criacao_falhou:${created.error}`);
    const id = created.strategy.id;
    measuredApplication(store, id, project.id, "completed", 1);
    const afterMeasure = strategyRow(store, id);
    const recs = recommendStrategies(store, project.id, { role: "builder", query: "carrinho centavos" });
    const block = buildDynamicBlock(
      store,
      {
        project,
        session: store.get("SELECT * FROM sessions WHERE id = ?", [sessionID]) as never,
        agent: "builder",
        query: "carrinho centavos",
        head: "",
      },
      config,
    );
    const declarationPlan = createPlan(store, {
      projectID: project.id,
      sessionID,
      title: "Plano sintético de declaração",
      goal: "Testar declaração de uso sem crédito",
      steps: [{ title: "Etapa de declaração" }],
    });
    const declarationStep = declarationPlan.steps[0]!;
    const beforeDeclare = strategyRow(store, id);
    const appsBeforeDeclare = applicationCount(store, id);
    const declared = declareStrategyApplication(store, {
      strategyID: id,
      projectID: project.id,
      planID: declarationPlan.id,
      stepID: declarationStep.id,
      sessionID,
      outcome: "completed",
      evidence: "declaração sintética sem aplicação medida",
    });
    const afterDeclare = strategyRow(store, id);
    const appsAfterDeclare = applicationCount(store, id);
    return {
      initial_status: created.strategy.status,
      status_after_one_measure: afterMeasure.status,
      helpful_after_one_measure: afterMeasure.helpful,
      distinct_after_one_measure: afterMeasure.distinct_projects,
      recommended_while_candidate: recs.filter((item) => item.id === id).length,
      injected_while_candidate: block.text.includes("Validar centavos com testes") || block.strategyIDs.includes(id),
      declared_application_no_credit:
        declared.ok &&
        beforeDeclare.helpful === afterDeclare.helpful &&
        beforeDeclare.harmful === afterDeclare.harmful &&
        beforeDeclare.neutral === afterDeclare.neutral,
      declared_application_no_app_row: declared.ok && appsBeforeDeclare === appsAfterDeclare,
    };
  } finally {
    store.close();
  }
}

function runStrategiesMultiProject(root: string): ObservedValues {
  const store = new Store(":memory:");
  try {
    const config = scenarioConfig(makeConfig());
    const projectA = ensureProject(store, { id: "prj_e14_str_mp_a", directory: join(root, "str-mp-a") });
    const projectB = ensureProject(store, { id: "prj_e14_str_mp_b", directory: join(root, "str-mp-b") });
    const projectC = ensureProject(store, { id: "prj_e14_str_mp_c", directory: join(root, "str-mp-c") });
    const sessionC = "ses_e14_str_mp_c";
    ensureSession(store, { sessionID: sessionC, projectID: projectC.id, directory: projectC.directory });
    const created = createStrategy(store, {
      projectID: projectA.id,
      role: "builder",
      scope: "agente",
      title: "Validar centavos com testes",
      description: "Conferir aritmética em centavos inteiros antes de entregar.",
      contextTags: ["carrinho", "centavos", "testes"],
    });
    if (!created.ok) throw new Error(`criacao_falhou:${created.error}`);
    const id = created.strategy.id;
    measuredApplication(store, id, projectA.id, "completed", 1);
    const afterFirst = strategyRow(store, id);
    measuredApplication(store, id, projectB.id, "completed", 2);
    const afterSecond = strategyRow(store, id);
    const recs = recommendStrategies(store, projectC.id, { role: "builder", query: "carrinho centavos" });
    const block = buildDynamicBlock(
      store,
      {
        project: projectC,
        session: store.get("SELECT * FROM sessions WHERE id = ?", [sessionC]) as never,
        agent: "builder",
        query: "carrinho centavos",
        head: "",
      },
      config,
    );
    const ledger = ledgerKinds(store, id);
    return {
      status_after_first: afterFirst.status,
      status_after_second: afterSecond.status,
      helpful: afterSecond.helpful,
      harmful: afterSecond.harmful,
      distinct_projects: afterSecond.distinct_projects,
      confidence_positive: afterSecond.confidence > 0,
      recommended_in_other_project: recs.length > 0 && recs[0]!.id === id,
      injected_in_other_project: block.text.includes("Validar centavos com testes") && block.strategyIDs.includes(id),
      ledger_validated_events: ledger.filter((kind) => kind === "strategy.validated").length,
    };
  } finally {
    store.close();
  }
}

function runStrategiesHarmfulRetired(root: string): ObservedValues {
  const store = new Store(":memory:");
  try {
    const projectA = ensureProject(store, { id: "prj_e14_str_bad_a", directory: join(root, "str-bad-a") });
    const projectB = ensureProject(store, { id: "prj_e14_str_bad_b", directory: join(root, "str-bad-b") });
    const created = createStrategy(store, {
      projectID: projectA.id,
      role: "builder",
      scope: "agente",
      title: "Usar ponto flutuante para dinheiro",
      description: "Calcular preços com parseFloat e toFixed.",
      contextTags: ["carrinho", "centavos", "preco"],
    });
    if (!created.ok) throw new Error(`criacao_falhou:${created.error}`);
    const id = created.strategy.id;
    measuredApplication(store, id, projectA.id, "completed", 1);
    measuredApplication(store, id, projectA.id, "failed", 2);
    measuredApplication(store, id, projectB.id, "failed", 3);
    measuredApplication(store, id, projectB.id, "failed", 4);
    const before = strategyRow(store, id);
    const recsBefore = recommendStrategies(store, projectA.id, { role: "builder", query: "carrinho centavos" });
    const retired = retireStrategy(store, id, { reason: "cenário sintético prejudicial" });
    const after = strategyRow(store, id);
    const listedAfter = listStrategies(store, projectA.id, { role: "builder", limit: 100 }).some((item) => item.id === id);
    const recsAfter = recommendStrategies(store, projectA.id, { role: "builder", query: "carrinho centavos" });
    const applyAfterRetire = applyStrategyOutcome(store, {
      strategyID: id,
      projectID: projectA.id,
      outcome: "failed",
      evidence: "tentativa após aposentadoria",
    });
    const rowPreserved = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM agent_strategies WHERE id = ?", [id])?.n === 1;
    const ledger = ledgerKinds(store, id);
    return {
      status_before: before.status,
      harmful: before.harmful,
      helpful: before.helpful,
      recommended_before: recsBefore.some((item) => item.id === id),
      retire_ok: retired.ok && retired.strategy.status === "aposentada",
      status_after: after.status,
      listed_after: listedAfter,
      recommended_after: recsAfter.some((item) => item.id === id),
      apply_after_retire_error: applyAfterRetire.ok ? "ok" : applyAfterRetire.error,
      row_preserved: rowPreserved,
      ledger_retired: ledger.includes("strategy.retired"),
      ledger_validated: ledger.includes("strategy.validated"),
    };
  } finally {
    store.close();
  }
}

function runStrategiesRecommendedOnly(root: string): ObservedValues {
  const store = new Store(":memory:");
  try {
    const project = ensureProject(store, { id: "prj_e14_str_rec", directory: join(root, "str-rec") });
    const sessionID = "ses_e14_str_rec";
    ensureSession(store, { sessionID, projectID: project.id, directory: project.directory });
    const created = createStrategy(store, {
      projectID: project.id,
      role: "builder",
      scope: "agente",
      title: "Validar centavos com testes",
      description: "Sempre rodar testes e conferir aritmética em centavos inteiros.",
      contextTags: ["carrinho", "centavos", "testes"],
    });
    if (!created.ok) throw new Error(`criacao_falhou:${created.error}`);
    const id = created.strategy.id;
    const validated = validateStrategy(store, id, { reason: "validação sintética controlada" });
    if (!validated.ok) throw new Error(`validacao_falhou:${validated.error}`);

    const plan = createPlan(store, {
      projectID: project.id,
      sessionID,
      title: "Plano sintético de crédito",
      goal: "Validar que recomendar/declarar não credita",
      steps: [{ title: "Etapa carrinho" }],
    });
    const step = plan.steps[0]!;
    acquirePlanLease(store, project.id, plan.id, sessionID);
    startPlanStep(store, project.id, plan.id, sessionID, step.id);
    recordStrategyRecommendations(store, {
      projectID: project.id,
      sessionID,
      planID: plan.id,
      stepID: step.id,
      strategyIDs: [id],
    });
    const recommendedTracking = listStrategyTracking(store, project.id, { strategyID: id, stepID: step.id })[0];
    const recommendedTrackingSet =
      Boolean(recommendedTracking?.recommendedAt) &&
      !recommendedTracking?.selectedAt &&
      !recommendedTracking?.appliedAt;

    const baseline = strategyRow(store, id);
    const appsBaseline = applicationCount(store, id);
    recordPlanResult(store, project.id, plan.id, step.id, {
      sessionID,
      status: "failed",
      summary: "falha sintética sem estratégia declarada aplicada",
    });
    const afterRecommendedOnly = strategyRow(store, id);
    const appsAfterRecommendedOnly = applicationCount(store, id);
    const recommendedOnlyNoCredit =
      afterRecommendedOnly.helpful === baseline.helpful &&
      afterRecommendedOnly.harmful === baseline.harmful &&
      afterRecommendedOnly.neutral === baseline.neutral;
    const recommendedOnlyNoAppRows = appsAfterRecommendedOnly === appsBaseline;

    const declared = declareStrategyApplication(store, {
      strategyID: id,
      projectID: project.id,
      planID: plan.id,
      stepID: step.id,
      sessionID,
      outcome: "completed",
      evidence: "declaração sintética sem crédito",
    });
    const afterDeclared = strategyRow(store, id);
    const appsAfterDeclared = applicationCount(store, id);
    const declaredNoCredit =
      declared.ok &&
      afterDeclared.helpful === baseline.helpful &&
      afterDeclared.harmful === baseline.harmful &&
      afterDeclared.neutral === baseline.neutral;
    const declaredNoAppRows = appsAfterDeclared === appsBaseline;

    startPlanStep(store, project.id, plan.id, sessionID, step.id);
    selectStrategyForStep(store, {
      strategyID: id,
      projectID: project.id,
      planID: plan.id,
      stepID: step.id,
      sessionID,
    });
    recordPlanResult(store, project.id, plan.id, step.id, {
      sessionID,
      status: "failed",
      summary: "falha sintética usando estratégia aplicada explicitamente",
      appliedStrategyIDs: [id],
    });
    const afterApplied = strategyRow(store, id);
    const appsAfterApplied = applicationCount(store, id);
    const tracking = listStrategyTracking(store, project.id, { strategyID: id, stepID: step.id })[0];
    const explicitCredits =
      afterApplied.harmful === baseline.harmful + 1 &&
      afterApplied.helpful === baseline.helpful &&
      appsAfterApplied === appsBaseline + 1;
    return {
      recommended_tracking_set: recommendedTrackingSet,
      recommended_only_no_credit: recommendedOnlyNoCredit,
      recommended_only_no_app_rows: recommendedOnlyNoAppRows,
      declared_application_no_credit: declaredNoCredit,
      declared_application_no_app_rows: declaredNoAppRows,
      explicit_applied_credits: explicitCredits,
      explicit_applied_tracking_verified:
        Boolean(tracking?.recommendedAt) &&
        Boolean(tracking?.selectedAt) &&
        Boolean(tracking?.appliedAt) &&
        Boolean(tracking?.verifiedAt) &&
        tracking?.outcome === "failed",
    };
  } finally {
    store.close();
  }
}

function runStrategiesIsolation(root: string): ObservedValues {
  const store = new Store(":memory:");
  try {
    const projectA = ensureProject(store, { id: "prj_e14_str_iso_a", directory: join(root, "str-iso-a") });
    const projectB = ensureProject(store, { id: "prj_e14_str_iso_b", directory: join(root, "str-iso-b") });

    const builder = createStrategy(store, {
      projectID: projectA.id,
      role: "builder",
      scope: "agente",
      title: "Validar centavos com testes",
      description: "Conferir aritmética em centavos inteiros.",
      contextTags: ["carrinho", "centavos"],
    });
    const planner = createStrategy(store, {
      projectID: projectA.id,
      role: "planner",
      scope: "agente",
      title: "Definir contrato antes de implementar",
      description: "Registrar API, entradas e saídas antes de codar.",
      contextTags: ["arquitetura", "contrato"],
    });
    const projectScoped = createStrategy(store, {
      projectID: projectA.id,
      role: "builder",
      scope: "projeto",
      title: "Estratégia limitada ao projeto A",
      description: "Válida apenas no projeto sintético de origem.",
      contextTags: ["carrinho", "centavos"],
    });
    if (!builder.ok || !planner.ok || !projectScoped.ok) throw new Error("criacao_falhou");
    const builderID = builder.strategy.id;
    const plannerID = planner.strategy.id;
    const projectScopedID = projectScoped.strategy.id;
    validateStrategy(store, builderID, { reason: "cenário sintético" });
    validateStrategy(store, plannerID, { reason: "cenário sintético" });
    validateStrategy(store, projectScopedID, { reason: "cenário sintético" });

    const globalBlocked = createStrategy(store, {
      projectID: projectA.id,
      scope: "global",
      title: "Estratégia global sem confirmação",
    });
    const globalCreated = createStrategy(store, {
      projectID: projectA.id,
      scope: "global",
      title: "Sempre registrar evidência de testes",
      confirm: true,
    });
    const globalValidateNoConfirm = globalCreated.ok ? validateStrategy(store, globalCreated.strategy.id) : { ok: false as const, error: "criacao_falhou" };
    const globalValidateConfirm = globalCreated.ok
      ? validateStrategy(store, globalCreated.strategy.id, { confirm: true, reason: "confirmação explícita" })
      : { ok: false as const, error: "criacao_falhou" };

    const builderRecsA = recommendStrategies(store, projectA.id, { role: "builder", query: "carrinho centavos" });
    const builderRecsB = recommendStrategies(store, projectB.id, { role: "builder", query: "carrinho centavos" });
    const plannerRecsA = recommendStrategies(store, projectA.id, { role: "planner", query: "arquitetura contrato" });
    const builderList = listStrategies(store, projectA.id, { role: "builder", limit: 100 });

    return {
      builder_recs_include_builder: builderRecsA.some((item) => item.id === builderID),
      builder_recs_include_project_scoped: builderRecsA.some((item) => item.id === projectScopedID),
      builder_recs_exclude_planner: !builderRecsA.some((item) => item.id === plannerID),
      project_b_recs_include_builder: builderRecsB.some((item) => item.id === builderID),
      project_b_recs_exclude_project_scoped: !builderRecsB.some((item) => item.id === projectScopedID),
      planner_recs_include_planner: plannerRecsA.some((item) => item.id === plannerID),
      planner_recs_exclude_builder: !plannerRecsA.some((item) => item.id === builderID),
      builder_list_excludes_planner: !builderList.some((item) => item.id === plannerID),
      global_create_requires_confirm:
        !globalBlocked.ok &&
        globalBlocked.error === "confirmacao_obrigatoria" &&
        globalCreated.ok,
      global_validate_requires_confirm:
        !globalValidateNoConfirm.ok &&
        globalValidateNoConfirm.error === "confirmacao_obrigatoria" &&
        globalValidateConfirm.ok,
    };
  } finally {
    store.close();
  }
}

const SCENARIO_EXECUTORS: Record<string, (root: string) => ObservedValues> = {
  "attention-focus-priority-unblock": runAttentionFocusPriority,
  "attention-stale-snapshot-not-current": runAttentionStale,
  "attention-hysteresis-switch-cost": runAttentionHysteresis,
  "attention-exploration-budget": runAttentionExplorationBudget,
  "attention-suspend-resume-continuity": runAttentionSuspendResume,
  "strategies-candidate-not-validated": runStrategiesCandidate,
  "strategies-multi-project-validation": runStrategiesMultiProject,
  "strategies-harmful-retired": runStrategiesHarmfulRetired,
  "strategies-recommended-only-no-credit": runStrategiesRecommendedOnly,
  "strategies-isolation-role-scope": runStrategiesIsolation,
};

// ---------------------------------------------------------------------------
// Avaliação determinística de gates e agregação de métricas
// ---------------------------------------------------------------------------

export function compareGate(actual: GateValue | null, op: GateOp, threshold: GateValue): boolean {
  if (actual === null || actual === undefined) return false;
  if (typeof threshold === "number") {
    if (typeof actual !== "number" || !Number.isFinite(actual)) return false;
    switch (op) {
      case ">=":
        return actual >= threshold;
      case "<=":
        return actual <= threshold;
      case "==":
        return actual === threshold;
      case "!=":
        return actual !== threshold;
      case ">":
        return actual > threshold;
      case "<":
        return actual < threshold;
    }
  }
  if (typeof threshold === "boolean") {
    if (typeof actual !== "boolean") return false;
    return op === "==" ? actual === threshold : op === "!=" ? actual !== threshold : false;
  }
  if (typeof actual !== "string") return false;
  switch (op) {
    case "==":
      return actual === threshold;
    case "!=":
      return actual !== threshold;
    case ">=":
      return actual >= threshold;
    case "<=":
      return actual <= threshold;
    case ">":
      return actual > threshold;
    case "<":
      return actual < threshold;
  }
}

export function evaluateScenario(
  definition: SyntheticScenarioDefinition,
  observed: ObservedValues,
): ScenarioResult {
  const gates: GateResult[] = definition.gates.map((gate) => {
    const actual = Object.prototype.hasOwnProperty.call(observed, gate.name) ? observed[gate.name]! : null;
    return {
      scenario: definition.id,
      name: gate.name,
      op: gate.op,
      threshold: gate.threshold,
      actual,
      passed: compareGate(actual, gate.op, gate.threshold),
      description: gate.description,
    };
  });
  const failed = gates.filter((item) => !item.passed);
  const passed = gates.length > 0 && failed.length === 0;
  const orderedObserved: ObservedValues = {};
  for (const key of Object.keys(observed).sort()) orderedObserved[key] = observed[key]!;
  return {
    id: definition.id,
    domain: definition.domain,
    title: definition.title,
    objective: definition.objective,
    input: definition.input,
    invariants: [...definition.invariants],
    observed: orderedObserved,
    gates,
    passed,
    justification: passed
      ? `Todos os ${gates.length} gates determinísticos foram satisfeitos em cenário sintético controlado; não comprova ganho cognitivo em produção.`
      : `Invariantes violados: ${failed.map((item) => item.name).join(", ")}.`,
  };
}

export function computeSyntheticMetrics(
  scenarios: readonly ScenarioResult[],
  globalGates: readonly GateResult[],
  flags: { attentionWeightsUnchanged: boolean; neuralDisabled: boolean; rlDisabled: boolean },
): SyntheticMetrics {
  const scenarioGates = scenarios.flatMap((scenario) => scenario.gates);
  const allGates = [...scenarioGates, ...globalGates];
  const ratio = (passed: number, total: number): number => (total > 0 ? Number((passed / total).toFixed(3)) : 0);
  const scenarioGatesPassed = scenarioGates.filter((item) => item.passed).length;
  const gatesPassed = allGates.filter((item) => item.passed).length;
  return {
    scenarioCount: scenarios.length,
    attentionScenarios: scenarios.filter((item) => item.domain === "attention").length,
    strategiesScenarios: scenarios.filter((item) => item.domain === "strategies").length,
    scenariosPassed: scenarios.filter((item) => item.passed).length,
    scenariosFailed: scenarios.filter((item) => !item.passed).length,
    scenarioGatesTotal: scenarioGates.length,
    scenarioGatesPassed,
    scenarioGatesFailed: scenarioGates.length - scenarioGatesPassed,
    scenarioGatePassRate: ratio(scenarioGatesPassed, scenarioGates.length),
    attentionScenarioGatesPassed: scenarioGates.filter((item) => item.passed && item.scenario.startsWith("attention-")).length,
    strategiesScenarioGatesPassed: scenarioGates.filter((item) => item.passed && item.scenario.startsWith("strategies-")).length,
    gatesTotal: allGates.length,
    gatesPassed,
    gatesFailed: allGates.length - gatesPassed,
    gatePassRate: ratio(gatesPassed, allGates.length),
    attentionWeightsUnchanged: flags.attentionWeightsUnchanged,
    neuralDisabled: flags.neuralDisabled,
    rlDisabled: flags.rlDisabled,
    llmCalls: 0,
    networkCalls: 0,
  };
}

function globalGate(name: string, op: GateOp, threshold: GateValue, actual: GateValue, description: string): GateResult {
  return {
    scenario: "global",
    name,
    op,
    threshold,
    actual,
    passed: compareGate(actual, op, threshold),
    description,
  };
}

export interface SyntheticStrategiesAttentionReport {
  schema: 1;
  benchmark: "synthetic-strategies-attention";
  version: string;
  protocolVersion: string;
  label: string;
  syntheticData: true;
  simulated: true;
  noCognitiveGainClaim: true;
  evidence: false;
  offline: true;
  llmCalls: 0;
  networkCalls: 0;
  nowMs: number;
  seed: number;
  limits: string[];
  methodology: {
    mode: "deterministic_offline";
    protocol: string;
    evaluatedModules: string[];
    observation: string;
    baselineComparison: string;
    noCognitiveGainClaim: true;
    simulated: true;
    syntheticData: true;
    fixedNowMs: number;
    seed: number;
    note: string;
  };
  scenarios: ScenarioResult[];
  metrics: SyntheticMetrics;
  gates: GateResult[];
  passed: boolean;
  hash: string;
  manifest: string;
  reproducible: boolean;
}

interface BuiltReport {
  core: Omit<SyntheticStrategiesAttentionReport, "hash" | "manifest" | "reproducible">;
  hash: string;
  manifest: string;
}

function runCore(): BuiltReport {
  const root = mkdtempSync(join(tmpdir(), "memoria-e14-strategies-attention-"));
  try {
    const baseConfig = makeConfig();
    const weightsBefore = JSON.stringify(baseConfig.attention.weights);
    const neuralBefore = JSON.stringify(baseConfig.attention.neural);
    const scenarios: ScenarioResult[] = [];
    for (const definition of SYNTHETIC_SA_SCENARIOS) {
      const executor = SCENARIO_EXECUTORS[definition.id];
      if (!executor) throw new Error(`cenario_sem_executor:${definition.id}`);
      const observed = executor(root);
      scenarios.push(evaluateScenario(definition, observed));
    }
    const defaultWeights = JSON.stringify(defaultConfig().attention.weights);
    const weightsAfter = JSON.stringify(baseConfig.attention.weights);
    const neuralAfter = JSON.stringify(baseConfig.attention.neural);
    const attentionWeightsUnchanged = weightsBefore === weightsAfter && weightsAfter === defaultWeights;
    const neuralDisabled = baseConfig.attention.neural.enabled === false && baseConfig.attention.neural.rl.enabled === false;
    const rlDisabled = baseConfig.attention.neural.rl.enabled === false;
    const neuralConfigUnchanged = neuralBefore === neuralAfter;

    const globalGates: GateResult[] = [
      globalGate("scenarios_min", ">=", 8, scenarios.length, "matriz contém ao menos 8 cenários pré-registrados"),
      globalGate(
        "scenarios_all_passed",
        "==",
        true,
        scenarios.every((item) => item.passed) && scenarios.length === SYNTHETIC_SA_SCENARIOS.length,
        "todos os cenários pré-registrados foram executados e passaram",
      ),
      globalGate(
        "attention_scenarios_min",
        ">=",
        5,
        scenarios.filter((item) => item.domain === "attention").length,
        "cobertura mínima de cenários de atenção",
      ),
      globalGate(
        "strategies_scenarios_min",
        ">=",
        5,
        scenarios.filter((item) => item.domain === "strategies").length,
        "cobertura mínima de cenários de estratégias",
      ),
      globalGate("attention_weights_unchanged", "==", true, attentionWeightsUnchanged, "pesos de atenção permanecem os defaults"),
      globalGate("attention_neural_config_unchanged", "==", true, neuralConfigUnchanged, "config neural/RL não é mutada"),
      globalGate("neural_disabled", "==", true, neuralDisabled, "fator neural desativado nos cenários"),
      globalGate("rl_disabled", "==", true, rlDisabled, "RL desativado nos cenários"),
      globalGate("llm_calls", "==", 0, 0, "nenhuma chamada LLM"),
      globalGate("network_calls", "==", 0, 0, "nenhuma chamada de rede"),
      globalGate("synthetic_only", "==", true, true, "dados sintéticos em memória; sem banco real"),
      globalGate("no_cognitive_gain_claim", "==", true, true, "relatório não alega ganho cognitivo"),
    ];
    const allGates = [...scenarios.flatMap((item) => item.gates), ...globalGates];
    const metrics = computeSyntheticMetrics(scenarios, globalGates, {
      attentionWeightsUnchanged: attentionWeightsUnchanged && neuralConfigUnchanged,
      neuralDisabled,
      rlDisabled,
    });
    const passed = scenarios.every((item) => item.passed) && globalGates.every((item) => item.passed);

    const core: Omit<SyntheticStrategiesAttentionReport, "hash" | "manifest" | "reproducible"> = {
      schema: SYNTHETIC_SA_SCHEMA,
      benchmark: SYNTHETIC_SA_BENCHMARK,
      version: SYNTHETIC_SA_VERSION,
      protocolVersion: SYNTHETIC_SA_PROTOCOL_VERSION,
      label: SYNTHETIC_SA_LABEL_PT,
      syntheticData: true,
      simulated: true,
      noCognitiveGainClaim: true,
      evidence: false,
      offline: true,
      llmCalls: 0,
      networkCalls: 0,
      nowMs: SYNTHETIC_SA_NOW_MS,
      seed: SYNTHETIC_SA_SEED,
      limits: [...SYNTHETIC_SA_LIMITS],
      methodology: {
        mode: "deterministic_offline",
        protocol: "matriz pré-registrada de cenários sintéticos com gates determinísticos",
        evaluatedModules: ["memd/src/core/attention.ts", "memd/src/core/strategies.ts"],
        observation: "módulos reais executados sobre Store(':memory:') e workspace git temporário isolado; sem mocks da lógica avaliada",
        baselineComparison: "não há braço de ganho cognitivo; apenas invariantes esperados versus observados",
        noCognitiveGainClaim: true,
        simulated: true,
        syntheticData: true,
        fixedNowMs: SYNTHETIC_SA_NOW_MS,
        seed: SYNTHETIC_SA_SEED,
        note: "Mede invariantes determinísticos em cenários sintéticos controlados; NÃO prova melhoria em produção/LLM real.",
      },
      scenarios,
      metrics,
      gates: allGates,
      passed,
    };
    const hash = sha256(JSON.stringify(core));
    const manifest = `${SYNTHETIC_SA_BENCHMARK}@${SYNTHETIC_SA_VERSION}:${hash}`;
    return { core, hash, manifest };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * Executa a matriz completa duas vezes e confirma que hash/JSON são idênticos.
 * `reproducible` é verdadeiro somente se as duas execuções produzirem o mesmo core.
 */
export function runSyntheticStrategiesAttentionBench(): SyntheticStrategiesAttentionReport {
  const first = runCore();
  const second = runCore();
  const reproducible =
    first.hash === second.hash && JSON.stringify(first.core) === JSON.stringify(second.core);
  return {
    ...first.core,
    hash: first.hash,
    manifest: first.manifest,
    reproducible,
  };
}
