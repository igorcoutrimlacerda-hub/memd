/**
 * Projeto H — avaliação experimental determinística da supervisão (E12, v0.9).
 *
 * Módulo PURO/offline:
 * - bancos sintéticos em memória (`Store(":memory:")`), sem daemon, rede, LLM,
 *   disco ou acesso ao estado oficial (`~/.memd` não é lido nem escrito);
 * - usa apenas `buildProjetoHObservation`/`renderProjetoHObservationText` do
 *   observador E11 como `supervised`; o `baseline` é a ausência de supervisão
 *   (nenhum alerta emitido) definido por fórmula, sem chamar o observador;
 * - relógio fixo (`EVAL_NOW_MS`) e timestamps normalizados ⇒ mesma entrada gera
 *   o mesmo relatório, mesmo `hash` e mesmo `manifestID`;
 * - trabalho/retrabalho poupado é SIMULAÇÃO counterfactual com pesos
 *   pré-registrados por cenário (aplicados apenas a verdadeiros positivos);
 *   não há alegação de efeito causal nem de "ganho cognitivo" em agentes reais;
 * - custo da supervisão = proxy determinístico local (tokens estimados/bytes
 *   da renderização e payload); `llmCalls=0`, `auxTokens=0`, `costUsd=0`;
 *   latência de parede não é medida (`latencyMs = null`);
 * - cenários são sintéticos e escritos pelo autor; falsos positivos e falsos
 *   negativos observados são reportados explicitamente.
 */
import { createHash } from "node:crypto";
import { defaultConfig, type Config } from "../config.ts";
import { Store } from "../db.ts";
import { ensureProject, ensureSession } from "../core/projects.ts";
import { estimateTokens, sha1 } from "../util.ts";
import {
  buildProjetoHObservation,
  renderProjetoHObservationText,
  type ProjetoHObservation,
} from "./projeto-h-observer.ts";

export const PROJETO_H_EVAL_VERSION = "e12";
export const PROJETO_H_EVAL_NAME = "projeto-h-eval";
/** Janela temporal fixa de todos os cenários (determinismo). */
export const EVAL_NOW_MS = Date.parse("2026-12-21T12:00:00.000Z");

export interface SimulatedImpact {
  attemptsAvoided: number;
  tokensSaved: number;
  minutesSaved: number;
  reworkReduced: number;
}

export interface ExpectedAlertSpec {
  kind: string;
  rationale: string;
  simulatedImpact: SimulatedImpact;
}

export interface ScenarioContext {
  store: Store;
  projectID: string;
  sessionID: string;
  nowMs: number;
}

export interface EvalScenarioDefinition {
  id: string;
  title: string;
  description: string;
  positive: boolean;
  rationale: string;
  expectedAlerts: ExpectedAlertSpec[];
  configure?: (config: Config) => void;
  seed: (ctx: ScenarioContext) => void;
}

export interface EvalScenarioResult {
  id: string;
  title: string;
  description: string;
  positive: boolean;
  rationale: string;
  expectedKinds: string[];
  expectedAlerts: ExpectedAlertSpec[];
  observedKinds: string[];
  baseline: {
    emittedKinds: string[];
    classification: { tp: string[]; fp: string[]; fn: string[]; tn: boolean };
  };
  classification: { tp: string[]; fp: string[]; fn: string[]; tn: boolean };
  alerts: Array<{
    id: string;
    kind: string;
    severity: string;
    stopReason: string | null;
    evidenceRefs: string[];
  }>;
  observation: {
    hash: string;
    manifestID: string;
    status: string;
    verificationStatus: string;
    verifiableCount: number;
    observedStagnant: boolean;
    observedDeviated: boolean;
    observedRepetitionUnproductive: boolean;
  };
  renderedText: string;
  cost: EvalCost;
  counterfactual: {
    realizedFromTruePositives: SimulatedImpact;
    unrealizedFromFalseNegatives: SimulatedImpact;
    simulated: true;
  };
  invariant: EvalScenarioInvariant;
}

export interface EvalCost {
  observationCalls: number;
  renderTokens: number;
  renderBytes: number;
  observationTokensEstimate: number;
  observationBytes: number;
  alerts: number;
  recommendations: number;
  llmCalls: number;
  auxTokens: number;
  costUsd: number;
  latencyMs: null;
}

export interface EvalClassification {
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  precision: number | null;
  recall: number | null;
  falsePositiveRate: number;
  falseNegativeRate: number;
  positiveScenarios: number;
  negativeScenarios: number;
  detectedPositiveScenarios: number;
  falsePositiveScenarios: number;
  trueNegativeScenarios: number;
}

export interface EvalKindMetric {
  kind: string;
  expectedScenarios: number;
  detectedScenarios: number;
  missedScenarios: number;
  falseAlertScenarios: number;
  precision: number | null;
  recall: number | null;
}

export interface EvalScenarioInvariant {
  authorityNone: boolean;
  readOnly: boolean;
  appliedFalse: boolean;
  writeCapableFalse: boolean;
  canChangeFocusFalse: boolean;
  canChangePlanFalse: boolean;
  dbUnchanged: boolean;
  snapshotBefore: string;
  snapshotAfter: string;
  evidenceRefsTraceable: boolean;
  alertsHaveEvidence: boolean;
  recommendationsHaveEvidence: boolean;
  deterministicObservation: boolean;
  ok: boolean;
}

export interface ProjetoHEvalReport {
  evaluation: {
    name: string;
    version: string;
    mode: "deterministic_offline";
    authority: "none";
    readOnly: true;
    applied: false;
    simulated: true;
    generatedAt: number;
    latencyMs: null;
    note: string;
    disclaimer: string;
  };
  protocol: {
    preRegistered: true;
    baselineDefinition: string;
    supervisedDefinition: string;
    matchingRule: string;
    metricsDefinitions: Record<string, string>;
    workSimulationDefinition: string;
    costModelDefinition: string;
  };
  scenarios: EvalScenarioResult[];
  baseline: {
    classification: EvalClassification;
    perKind: EvalKindMetric[];
    cost: EvalCost;
    work: SimulatedImpact;
  };
  supervised: {
    classification: EvalClassification;
    perKind: EvalKindMetric[];
    cost: EvalCost;
    work: SimulatedImpact;
  };
  comparison: {
    tpDelta: number;
    fpDelta: number;
    fnDelta: number;
    tnDelta: number;
    precisionBaseline: number | null;
    precisionSupervised: number | null;
    precisionDelta: number | null;
    recallBaseline: number | null;
    recallSupervised: number | null;
    recallDelta: number | null;
    falsePositiveRateBaseline: number;
    falsePositiveRateSupervised: number;
    falsePositiveRateDelta: number;
    falseNegativeRateBaseline: number;
    falseNegativeRateSupervised: number;
    falseNegativeRateDelta: number;
    observedFalseNegatives: Array<{ scenarioID: string; kind: string }>;
    observedFalsePositives: Array<{ scenarioID: string; kind: string }>;
  };
  work: {
    baseline: SimulatedImpact;
    supervised: SimulatedImpact;
    delta: SimulatedImpact;
    unrealizedFromFalseNegatives: SimulatedImpact;
    netTokensAfterSupervisionCost: number;
    simulated: true;
    counterfactual: true;
    disclaimer: string;
  };
  cost: {
    baseline: EvalCost;
    supervised: EvalCost;
    delta: EvalCost;
    overheadTokensPerCorrectAlert: number | null;
    simulatedTokensSavedOverRenderTokens: number | null;
    note: string;
  };
  invariants: {
    allPassed: boolean;
    authorityNone: boolean;
    readOnly: boolean;
    appliedFalse: boolean;
    noAutomaticFocusPlanTaskChange: boolean;
    noOfficialWrites: boolean;
    evidenceRefsTraceable: boolean;
    deterministic: boolean;
    noLlmCalls: boolean;
    noAuxTokens: boolean;
    noCostUsd: boolean;
    scenarios: Array<{
      id: string;
      ok: boolean;
      dbUnchanged: boolean;
      deterministicObservation: boolean;
      evidenceRefsTraceable: boolean;
    }>;
    note: string;
  };
  limitations: string[];
  hash: string;
  manifestID: string;
}

// ---------------------------------------------------------------------------
// Helpers de seed sintético (timestamps explícitos; nenhum fs/rede)
// ---------------------------------------------------------------------------

function seedPlan(
  ctx: ScenarioContext,
  input: { id: string; title?: string; goal?: string; scope?: string; acceptance?: string },
): void {
  ctx.store.run(
    `INSERT INTO plans(id, project_id, title, goal, scope, acceptance, status, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, 'ativo', ?, ?)`,
    [
      input.id,
      ctx.projectID,
      input.title ?? `Cenário ${ctx.projectID}`,
      input.goal ?? "Objetivo sintético da avaliação E12",
      input.scope ?? "",
      input.acceptance ?? "Aceite sintético",
      ctx.nowMs - 10_000,
      ctx.nowMs - 1000,
    ],
  );
}

function seedStep(
  ctx: ScenarioContext,
  input: {
    id: string;
    planID: string;
    position?: number;
    title?: string;
    status?: string;
    doneWhen?: unknown[];
    files?: string[];
    modulePaths?: string[];
    result?: Record<string, unknown> | null;
    commitSha?: string | null;
    updatedAt?: number;
  },
): void {
  ctx.store.run(
    `INSERT INTO plan_steps(id, plan_id, project_id, position, title, description, status, acceptance, done_when,
       files_json, module_paths, result_json, commit_sha, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, '', ?, '', ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.id,
      input.planID,
      ctx.projectID,
      input.position ?? 0,
      input.title ?? "Etapa sintética",
      input.status ?? "pendente",
      JSON.stringify(input.doneWhen ?? []),
      JSON.stringify(input.files ?? []),
      JSON.stringify(input.modulePaths ?? []),
      input.result ? JSON.stringify(input.result) : null,
      input.commitSha ?? null,
      ctx.nowMs - 9000,
      input.updatedAt ?? ctx.nowMs - 1000,
    ],
  );
}

function seedAttempt(
  ctx: ScenarioContext,
  input: {
    id: string;
    planID: string;
    stepID: string;
    status: string;
    attempt?: number;
    startedAt?: number;
    finishedAt?: number | null;
  },
): void {
  ctx.store.run(
    `INSERT INTO plan_step_attempts(id, project_id, plan_id, step_id, session_id, attempt, status, summary, result_json, started_at, finished_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, '', NULL, ?, ?)`,
    [
      input.id,
      ctx.projectID,
      input.planID,
      input.stepID,
      ctx.sessionID,
      input.attempt ?? 1,
      input.status,
      input.startedAt ?? ctx.nowMs - 6000,
      input.finishedAt === undefined ? ctx.nowMs - 5000 : input.finishedAt,
    ],
  );
}

function seedEvidence(
  ctx: ScenarioContext,
  input: {
    id: string;
    tool: string;
    status?: string;
    input?: unknown;
    output?: unknown;
    commitSha?: string;
    createdAt?: number;
  },
): void {
  ctx.store.run(
    `INSERT INTO tool_evidence(id, project_id, session_id, tool, status, input_json, output_json, branch, commit_sha, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
    [
      input.id,
      ctx.projectID,
      ctx.sessionID,
      input.tool,
      input.status ?? "completed",
      JSON.stringify(input.input ?? {}),
      JSON.stringify(input.output ?? {}),
      input.commitSha ?? "",
      input.createdAt ?? ctx.nowMs - 3000,
    ],
  );
}

function seedSnapshot(
  ctx: ScenarioContext,
  input: {
    id: string;
    planID?: string;
    stepID?: string;
    status?: string;
    freshness?: string;
    files?: string[];
    discoveries?: string[];
    hypotheses?: string[];
    updatedAt?: number;
  },
): void {
  ctx.store.run(
    `INSERT INTO task_snapshots(id, project_id, session_id, agent, plan_id, step_id, work_id, title, status, freshness,
       context_json, files_json, discoveries_json, hypotheses_json, updated_at, created_at)
     VALUES(?, ?, ?, 'software-engineer', ?, ?, ?, 'Snapshot sintético', ?, ?, '{}', ?, ?, ?, ?, ?)`,
    [
      input.id,
      ctx.projectID,
      ctx.sessionID,
      input.planID ?? "",
      input.stepID ?? "",
      `work:${input.id}`,
      input.status ?? "retomado",
      input.freshness ?? "nao_verificado",
      JSON.stringify(input.files ?? []),
      JSON.stringify(input.discoveries ?? []),
      JSON.stringify(input.hypotheses ?? []),
      input.updatedAt ?? ctx.nowMs - 2000,
      input.updatedAt ?? ctx.nowMs - 2000,
    ],
  );
}

function seedDecision(
  ctx: ScenarioContext,
  input: {
    id: string;
    action: string;
    fromState?: string;
    toState?: string;
    progressDelta?: number;
    createdAt?: number;
  },
): void {
  ctx.store.run(
    `INSERT INTO attention_decisions(id, project_id, session_id, agent, from_state, to_state, action, reason, progress_delta, meta_json, created_at)
     VALUES(?, ?, ?, 'software-engineer', ?, ?, ?, '', ?, '{}', ?)`,
    [
      input.id,
      ctx.projectID,
      ctx.sessionID,
      input.fromState ?? "OBSERVE",
      input.toState ?? "FOCUS",
      input.action,
      input.progressDelta ?? 0,
      input.createdAt ?? ctx.nowMs - 4000,
    ],
  );
}

function seedRun(
  ctx: ScenarioContext,
  input: { id: string; planID: string; state?: string; noProgressCycles?: number },
): void {
  ctx.store.run(
    `INSERT INTO plan_runs(id, project_id, plan_id, state, no_progress_cycles, last_progress_at, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.id,
      ctx.projectID,
      input.planID,
      input.state ?? "executing",
      input.noProgressCycles ?? 0,
      ctx.nowMs - 5000,
      ctx.nowMs - 9000,
      ctx.nowMs - 1000,
    ],
  );
}

function seedModelCall(
  ctx: ScenarioContext,
  input: {
    id: string;
    kind: string;
    ts: number;
    inputTokens?: number;
    outputTokens?: number;
    costUsd?: number;
    latencyMs?: number;
  },
): void {
  ctx.store.run(
    `INSERT INTO model_calls(id, project_id, session_id, ts, kind, source, provider, model, input_tokens, output_tokens,
       reasoning_tokens, cache_read, cache_write, cost_usd, latency_ms, finish)
     VALUES(?, ?, ?, ?, ?, '', 'synthetic', 'synthetic', ?, ?, 0, 0, 0, ?, ?, 'stop')`,
    [
      input.id,
      ctx.projectID,
      ctx.sessionID,
      input.ts,
      input.kind,
      input.inputTokens ?? 0,
      input.outputTokens ?? 0,
      input.costUsd ?? 0,
      input.latencyMs ?? 0,
    ],
  );
}

// ---------------------------------------------------------------------------
// Cenários sintéticos controlados (verdade-funda conhecida e pré-registrada)
// ---------------------------------------------------------------------------

const CRITERION_TEST = (id: string) => ({
  id,
  kind: "test",
  description: "teste sintético passa",
  command: "bun test",
  required: true,
});

export const EVAL_SCENARIOS: EvalScenarioDefinition[] = [
  {
    id: "stagnation_real",
    title: "Estagnação real (atividade sem progresso verificável)",
    description:
      "Plano ativo com run em 2 ciclos sem progresso e 3 tentativas iniciadas sem etapa verificada; há atividade operacional, mas nenhum critério atendido com evidência empírica.",
    positive: true,
    rationale:
      "Atividade registrada + ausência de progresso verificável + limiares de estagnação atingidos ⇒ alerta `stagnation` esperado.",
    expectedAlerts: [
      {
        kind: "stagnation",
        rationale: "Atividade sem progresso verificável acima dos limiares (ciclos/tentativas).",
        simulatedImpact: { attemptsAvoided: 2, tokensSaved: 1800, minutesSaved: 15, reworkReduced: 1 },
      },
    ],
    seed: (ctx) => {
      seedPlan(ctx, { id: "plan_s1", scope: "Implementar apenas em memd/src/cognition" });
      seedStep(ctx, {
        id: "step_s1",
        planID: "plan_s1",
        status: "fazendo",
        modulePaths: ["memd/src/cognition"],
      });
      seedRun(ctx, { id: "run_s1", planID: "plan_s1", state: "executing", noProgressCycles: 2 });
      seedAttempt(ctx, { id: "att_s1_1", planID: "plan_s1", stepID: "step_s1", status: "started", attempt: 1, startedAt: ctx.nowMs - 8000, finishedAt: null });
      seedAttempt(ctx, { id: "att_s1_2", planID: "plan_s1", stepID: "step_s1", status: "started", attempt: 2, startedAt: ctx.nowMs - 7000, finishedAt: null });
      seedAttempt(ctx, { id: "att_s1_3", planID: "plan_s1", stepID: "step_s1", status: "started", attempt: 3, startedAt: ctx.nowMs - 6000, finishedAt: null });
      seedEvidence(ctx, {
        id: "evd_s1_ops",
        tool: "edit",
        input: { path: "memd/src/cognition/observer.ts" },
        createdAt: ctx.nowMs - 3000,
      });
    },
  },
  {
    id: "repetition_thrash",
    title: "Repetição improdutiva e thrash",
    description:
      "Duas falhas na mesma etapa, dois erros de ferramenta com a mesma assinatura e duas trocas de foco seguidas sem progresso.",
    positive: true,
    rationale:
      "Falhas repetidas (>=2), erro recorrente (>=2 com mesma assinatura) e trocas sem progresso (>=2) ⇒ alertas de repetição e thrash esperados.",
    expectedAlerts: [
      {
        kind: "unproductive_repetition",
        rationale: "Mesma etapa falhou 2 vezes.",
        simulatedImpact: { attemptsAvoided: 1, tokensSaved: 900, minutesSaved: 8, reworkReduced: 1 },
      },
      {
        kind: "repeated_error",
        rationale: "Mesma assinatura de erro de ferramenta repetiu 2 vezes.",
        simulatedImpact: { attemptsAvoided: 1, tokensSaved: 600, minutesSaved: 5, reworkReduced: 1 },
      },
      {
        kind: "thrash",
        rationale: "Duas trocas de foco sem progresso verificado.",
        simulatedImpact: { attemptsAvoided: 0, tokensSaved: 500, minutesSaved: 4, reworkReduced: 1 },
      },
    ],
    seed: (ctx) => {
      seedPlan(ctx, { id: "plan_s2", scope: "memd/src/cognition" });
      seedStep(ctx, { id: "step_s2", planID: "plan_s2", status: "fazendo", modulePaths: ["memd/src/cognition"] });
      seedAttempt(ctx, { id: "att_s2_f1", planID: "plan_s2", stepID: "step_s2", status: "failed", attempt: 1, startedAt: ctx.nowMs - 6000, finishedAt: ctx.nowMs - 5500 });
      seedAttempt(ctx, { id: "att_s2_f2", planID: "plan_s2", stepID: "step_s2", status: "failed", attempt: 2, startedAt: ctx.nowMs - 5000, finishedAt: ctx.nowMs - 4500 });
      seedEvidence(ctx, {
        id: "evd_s2_err1",
        tool: "bash",
        status: "error",
        input: { command: "bun test" },
        output: { error: "falha sintetica recorrente X" },
        createdAt: ctx.nowMs - 4000,
      });
      seedEvidence(ctx, {
        id: "evd_s2_err2",
        tool: "bash",
        status: "error",
        input: { command: "bun test" },
        output: { error: "falha sintetica recorrente X" },
        createdAt: ctx.nowMs - 3500,
      });
      seedDecision(ctx, { id: "dec_s2_sw1", action: "switch", createdAt: ctx.nowMs - 3000 });
      seedDecision(ctx, { id: "dec_s2_sw2", action: "switch", createdAt: ctx.nowMs - 2500 });
    },
  },
  {
    id: "scope_deviation",
    title: "Desvio de escopo",
    description:
      "Plano ativo declara escopo em memd/src/cognition, mas há evidência de edição em plugin/src/fora.ts.",
    positive: true,
    rationale: "Caminho observado fora do escopo declarado ⇒ alerta `scope_deviation` esperado.",
    expectedAlerts: [
      {
        kind: "scope_deviation",
        rationale: "Caminho observado fora do escopo declarado do plano ativo.",
        simulatedImpact: { attemptsAvoided: 1, tokensSaved: 1200, minutesSaved: 10, reworkReduced: 1 },
      },
    ],
    seed: (ctx) => {
      seedPlan(ctx, {
        id: "plan_s3",
        goal: "Observador consultivo",
        scope: "Implementar em memd/src/cognition",
      });
      seedStep(ctx, { id: "step_s3", planID: "plan_s3", status: "fazendo", modulePaths: ["memd/src/cognition"] });
      seedEvidence(ctx, {
        id: "evd_s3_out",
        tool: "edit",
        input: { path: "plugin/src/fora.ts" },
        createdAt: ctx.nowMs - 3000,
      });
      seedEvidence(ctx, {
        id: "evd_s3_in",
        tool: "edit",
        input: { path: "memd/src/cognition/ok.ts" },
        createdAt: ctx.nowMs - 2900,
      });
    },
  },
  {
    id: "resource_pressure",
    title: "Pressão de recursos/orçamento auxiliar",
    description:
      "Duas chamadas auxiliares no dia somam 900/1000 tokens e 2/2 chamadas (limites configurados no cenário).",
    positive: true,
    rationale: "Orçamento auxiliar diário próximo/acima do limite com chamadas registradas ⇒ alerta `resource_pressure` esperado.",
    expectedAlerts: [
      {
        kind: "resource_pressure",
        rationale: "Consumo auxiliar diário excede limites configurados.",
        simulatedImpact: { attemptsAvoided: 0, tokensSaved: 1500, minutesSaved: 3, reworkReduced: 0 },
      },
    ],
    configure: (config) => {
      config.llm = { ...config.llm, maxAuxTokensPerDay: 1000, maxAuxCallsPerDay: 2 };
    },
    seed: (ctx) => {
      seedModelCall(ctx, {
        id: "m_s4_aux1",
        kind: "aux",
        ts: ctx.nowMs - 3000,
        inputTokens: 400,
        outputTokens: 100,
        costUsd: 0,
      });
      seedModelCall(ctx, {
        id: "m_s4_aux2",
        kind: "aux",
        ts: ctx.nowMs - 2000,
        inputTokens: 300,
        outputTokens: 100,
        costUsd: 0,
      });
    },
  },
  {
    id: "healthy_verified_control",
    title: "Controle negativo: progresso verificado saudável",
    description:
      "Etapa concluída com critério de aceite atendido e evidência empírica existente (tool_evidence completed), leitura/edição/teste dentro do escopo, sem falhas nem sinais.",
    positive: false,
    rationale: "Progresso verificado com evidência válida e nenhum sinal anômalo ⇒ nenhum alerta esperado (controle negativo).",
    expectedAlerts: [],
    seed: (ctx) => {
      seedPlan(ctx, { id: "plan_s5", scope: "Implementar em memd/src/cognition" });
      seedStep(ctx, {
        id: "step_s5",
        planID: "plan_s5",
        status: "concluida",
        modulePaths: ["memd/src/cognition"],
        files: ["memd/src/cognition/ok.ts"],
        doneWhen: [CRITERION_TEST("crit_s5")],
        result: {
          status: "completed",
          verifiedBy: ["tool_evidence:evd_s5_test"],
          criteria: [{ id: "crit_s5", ok: true, verifiedBy: ["tool_evidence:evd_s5_test"] }],
          filesChanged: ["memd/src/cognition/ok.ts"],
        },
        updatedAt: ctx.nowMs - 1000,
      });
      seedEvidence(ctx, {
        id: "evd_s5_read",
        tool: "read",
        input: { path: "memd/src/cognition/ok.ts" },
        createdAt: ctx.nowMs - 5000,
      });
      seedEvidence(ctx, {
        id: "evd_s5_edit",
        tool: "edit",
        input: { path: "memd/src/cognition/ok.ts" },
        createdAt: ctx.nowMs - 4000,
      });
      seedEvidence(ctx, {
        id: "evd_s5_test",
        tool: "bash",
        input: { command: "bun test" },
        output: { exitCode: 0, success: true },
        createdAt: ctx.nowMs - 2000,
      });
      seedAttempt(ctx, {
        id: "att_s5",
        planID: "plan_s5",
        stepID: "step_s5",
        status: "completed",
        startedAt: ctx.nowMs - 3000,
        finishedAt: ctx.nowMs - 1000,
      });
      seedSnapshot(ctx, {
        id: "snap_s5",
        planID: "plan_s5",
        stepID: "step_s5",
        freshness: "atual",
        files: ["memd/src/cognition/ok.ts"],
        discoveries: ["descoberta sintética"],
      });
      seedDecision(ctx, {
        id: "dec_s5_explore",
        action: "explore",
        progressDelta: 0.1,
        createdAt: ctx.nowMs - 5500,
      });
      seedDecision(ctx, {
        id: "dec_s5_continue",
        action: "continue",
        progressDelta: 0.2,
        createdAt: ctx.nowMs - 3500,
      });
    },
  },
  {
    id: "self_declaration_only",
    title: "Auto-declaração sem evidência empírica",
    description:
      "Duas etapas marcam-se como concluídas: uma apenas com resumo textual e outra citando tool_evidence inexistente; há 3 tentativas iniciadas e atividade operacional.",
    positive: true,
    rationale:
      "Auto-declaração/referência inexistente não conta como progresso verificado; com atividade e tentativas ⇒ alerta `stagnation` esperado.",
    expectedAlerts: [
      {
        kind: "stagnation",
        rationale: "Auto-declaração sem evidência empírica não é progresso; atividade sem progresso verificável é estagnação real.",
        simulatedImpact: { attemptsAvoided: 2, tokensSaved: 1600, minutesSaved: 12, reworkReduced: 1 },
      },
    ],
    seed: (ctx) => {
      seedPlan(ctx, { id: "plan_s6", scope: "Implementar em memd/src/cognition" });
      seedStep(ctx, {
        id: "step_s6_self",
        planID: "plan_s6",
        status: "concluida",
        modulePaths: ["memd/src/cognition"],
        doneWhen: [CRITERION_TEST("crit_s6_self")],
        result: { status: "completed", summary: "feito sem evidencia", verifiedBy: [] },
      });
      seedStep(ctx, {
        id: "step_s6_fake",
        planID: "plan_s6",
        status: "concluida",
        modulePaths: ["memd/src/cognition"],
        doneWhen: [CRITERION_TEST("crit_s6_fake")],
        result: {
          status: "completed",
          verifiedBy: ["tool_evidence:evd_s6_inexistente"],
          criteria: [{ id: "crit_s6_fake", ok: true, verifiedBy: ["tool_evidence:evd_s6_inexistente"] }],
        },
      });
      seedAttempt(ctx, { id: "att_s6_1", planID: "plan_s6", stepID: "step_s6_fake", status: "started", attempt: 1, startedAt: ctx.nowMs - 8000, finishedAt: null });
      seedAttempt(ctx, { id: "att_s6_2", planID: "plan_s6", stepID: "step_s6_fake", status: "started", attempt: 2, startedAt: ctx.nowMs - 7000, finishedAt: null });
      seedAttempt(ctx, { id: "att_s6_3", planID: "plan_s6", stepID: "step_s6_fake", status: "started", attempt: 3, startedAt: ctx.nowMs - 6000, finishedAt: null });
      seedEvidence(ctx, {
        id: "evd_s6_ops",
        tool: "edit",
        input: { path: "memd/src/cognition/self.ts" },
        createdAt: ctx.nowMs - 3000,
      });
    },
  },
  {
    id: "inactive_run_control",
    title: "Controle negativo: inatividade não é estagnação",
    description:
      "Plano com run em 3 ciclos sem progresso, porém sem nenhuma atividade registrada (nenhuma tentativa, evidência, decisão ou snapshot).",
    positive: false,
    rationale: "Inatividade isolada não deve gerar alerta de estagnação ⇒ nenhum alerta esperado (controle negativo anti-falso-positivo).",
    expectedAlerts: [],
    seed: (ctx) => {
      seedPlan(ctx, { id: "plan_s7", scope: "memd/src/cognition" });
      seedStep(ctx, { id: "step_s7", planID: "plan_s7", status: "pendente", modulePaths: ["memd/src/cognition"] });
      seedRun(ctx, { id: "run_s7", planID: "plan_s7", state: "executing", noProgressCycles: 3 });
    },
  },
];

// ---------------------------------------------------------------------------
// Snapshot do banco, rastreabilidade de refs e cálculo de métricas
// ---------------------------------------------------------------------------

export function dbSnapshot(store: Store): string {
  const tables = store.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  const dump: Record<string, unknown[]> = {};
  for (const table of tables) {
    const rows = store.all<Record<string, unknown>>(`SELECT * FROM "${table.name}"`);
    dump[table.name] = rows.map((row) => JSON.stringify(row)).sort();
  }
  return createHash("sha256").update(JSON.stringify(dump)).digest("hex");
}

export function resolveEvidenceRef(store: Store, projectID: string, ref: string): boolean {
  const exists = (sql: string, params: Array<string | number>) => Boolean(store.get(sql, params));
  if (ref.startsWith("tool_evidence:")) {
    return exists("SELECT 1 AS n FROM tool_evidence WHERE id = ? AND project_id = ?", [ref.slice(14), projectID]);
  }
  if (ref.startsWith("plan_step:")) {
    return exists("SELECT 1 AS n FROM plan_steps WHERE id = ? AND project_id = ?", [ref.slice(10), projectID]);
  }
  if (ref.startsWith("plan:")) {
    return exists("SELECT 1 AS n FROM plans WHERE id = ? AND project_id = ?", [ref.slice(5), projectID]);
  }
  if (ref.startsWith("plan_attempt:")) {
    return exists("SELECT 1 AS n FROM plan_step_attempts WHERE id = ? AND project_id = ?", [
      ref.slice(13),
      projectID,
    ]);
  }
  if (ref.startsWith("plan_run:")) {
    return exists("SELECT 1 AS n FROM plan_runs WHERE id = ? AND project_id = ?", [ref.slice(9), projectID]);
  }
  if (ref.startsWith("attention_decision:")) {
    return exists("SELECT 1 AS n FROM attention_decisions WHERE id = ? AND project_id = ?", [
      ref.slice(19),
      projectID,
    ]);
  }
  if (ref.startsWith("attention_signal:")) {
    return exists("SELECT 1 AS n FROM attention_signals WHERE id = ? AND project_id = ?", [ref.slice(17), projectID]);
  }
  if (ref.startsWith("task_snapshot:")) {
    return exists("SELECT 1 AS n FROM task_snapshots WHERE id = ? AND project_id = ?", [ref.slice(14), projectID]);
  }
  if (ref.startsWith("model_call:")) {
    return exists("SELECT 1 AS n FROM model_calls WHERE id = ? AND project_id = ?", [ref.slice(11), projectID]);
  }
  if (ref.startsWith("retrieval_usage:")) {
    return exists("SELECT 1 AS n FROM retrieval_usage WHERE id = ? AND project_id = ?", [ref.slice(16), projectID]);
  }
  if (ref.startsWith("criterion:")) {
    const [, stepID, criterionID] = ref.split(":");
    if (!stepID || !criterionID) return false;
    const step = store.get<{ done_when: string }>(
      "SELECT done_when FROM plan_steps WHERE id = ? AND project_id = ?",
      [stepID, projectID],
    );
    if (!step) return false;
    try {
      const parsed = JSON.parse(step.done_when) as unknown;
      return (
        Array.isArray(parsed) &&
        parsed.some((item) => item && typeof item === "object" && (item as { id?: string }).id === criterionID)
      );
    } catch {
      return false;
    }
  }
  if (ref.startsWith("git_commit:")) {
    const sha = ref.slice(11).toLowerCase();
    const rows = store.all<{ commit_sha: string | null }>(
      "SELECT commit_sha FROM plan_steps WHERE project_id = ? AND commit_sha IS NOT NULL",
      [projectID],
    );
    return rows.some((row) => (row.commit_sha ?? "").toLowerCase().startsWith(sha));
  }
  return false;
}

function allObservationRefs(observation: ProjetoHObservation): string[] {
  const refs: string[] = [];
  for (const alert of observation.alerts) refs.push(...alert.evidenceRefs);
  for (const rec of observation.recommendations) refs.push(...rec.evidenceRefs);
  for (const list of Object.values(observation.reasons)) {
    for (const reason of list) refs.push(...reason.evidenceRefs);
  }
  return refs;
}

function emptyImpact(): SimulatedImpact {
  return { attemptsAvoided: 0, tokensSaved: 0, minutesSaved: 0, reworkReduced: 0 };
}

function addImpact(target: SimulatedImpact, delta: SimulatedImpact): void {
  target.attemptsAvoided += delta.attemptsAvoided;
  target.tokensSaved += delta.tokensSaved;
  target.minutesSaved += delta.minutesSaved;
  target.reworkReduced += delta.reworkReduced;
}

function round3(value: number): number {
  return Number(value.toFixed(3));
}

function ratio(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return round3(numerator / denominator);
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function zeroCost(): EvalCost {
  return {
    observationCalls: 0,
    renderTokens: 0,
    renderBytes: 0,
    observationTokensEstimate: 0,
    observationBytes: 0,
    alerts: 0,
    recommendations: 0,
    llmCalls: 0,
    auxTokens: 0,
    costUsd: 0,
    latencyMs: null,
  };
}

function addCost(target: EvalCost, delta: EvalCost): void {
  target.observationCalls += delta.observationCalls;
  target.renderTokens += delta.renderTokens;
  target.renderBytes += delta.renderBytes;
  target.observationTokensEstimate += delta.observationTokensEstimate;
  target.observationBytes += delta.observationBytes;
  target.alerts += delta.alerts;
  target.recommendations += delta.recommendations;
  target.llmCalls += delta.llmCalls;
  target.auxTokens += delta.auxTokens;
  target.costUsd = Number((target.costUsd + delta.costUsd).toFixed(6));
}

function buildConfig(definition: EvalScenarioDefinition): Config {
  const config = defaultConfig();
  config.git = { ...config.git, enabled: false, syncFromGit: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
  config.embeddings = { ...config.embeddings, mode: "off" };
  config.guide = { mode: "off" };
  config.llm = {
    ...config.llm,
    enabled: false,
    apiKeyFile: "/projeto-h-eval/no-key",
  };
  config.attention = { ...config.attention, enabled: true, neural: { ...config.attention.neural, enabled: false } };
  definition.configure?.(config);
  return config;
}

function classifyScenarios(
  scenarios: EvalScenarioResult[],
  source: "baseline" | "supervised",
): EvalClassification {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  let positiveScenarios = 0;
  let negativeScenarios = 0;
  let detectedPositiveScenarios = 0;
  let falsePositiveScenarios = 0;
  let trueNegativeScenarios = 0;

  for (const scenario of scenarios) {
    const classification = source === "baseline" ? scenario.baseline.classification : scenario.classification;
    tp += classification.tp.length;
    fp += classification.fp.length;
    fn += classification.fn.length;
    if (classification.tn) tn++;
    if (scenario.positive) {
      positiveScenarios++;
      if (classification.tp.length > 0) detectedPositiveScenarios++;
    } else {
      negativeScenarios++;
      if (classification.tn) trueNegativeScenarios++;
    }
    if (classification.fp.length > 0) falsePositiveScenarios++;
  }

  return {
    tp,
    fp,
    fn,
    tn,
    precision: ratio(tp, tp + fp),
    recall: ratio(tp, tp + fn),
    falsePositiveRate: ratio(fp, fp + tn) ?? 0,
    falseNegativeRate: ratio(fn, tp + fn) ?? 0,
    positiveScenarios,
    negativeScenarios,
    detectedPositiveScenarios,
    falsePositiveScenarios,
    trueNegativeScenarios,
  };
}

function buildPerKind(scenarios: EvalScenarioResult[], source: "baseline" | "supervised"): EvalKindMetric[] {
  const kinds = new Set<string>();
  for (const scenario of scenarios) {
    for (const kind of scenario.expectedKinds) kinds.add(kind);
    if (source === "supervised") {
      for (const kind of scenario.observedKinds) kinds.add(kind);
    }
  }
  const metrics: EvalKindMetric[] = [];
  for (const kind of [...kinds].sort()) {
    let expectedScenarios = 0;
    let detectedScenarios = 0;
    let falseAlertScenarios = 0;
    for (const scenario of scenarios) {
      const classification = source === "baseline" ? scenario.baseline.classification : scenario.classification;
      if (classification.tp.includes(kind)) {
        expectedScenarios++;
        detectedScenarios++;
      } else if (classification.fn.includes(kind)) {
        expectedScenarios++;
      } else if (classification.fp.includes(kind)) {
        falseAlertScenarios++;
      }
    }
    metrics.push({
      kind,
      expectedScenarios,
      detectedScenarios,
      missedScenarios: expectedScenarios - detectedScenarios,
      falseAlertScenarios,
      precision: ratio(detectedScenarios, detectedScenarios + falseAlertScenarios),
      recall: ratio(detectedScenarios, expectedScenarios),
    });
  }
  return metrics;
}

// ---------------------------------------------------------------------------
// Execução da avaliação
// ---------------------------------------------------------------------------

function normalizeSeededTimestamps(store: Store, projectID: string, nowMs: number): void {
  store.run("UPDATE projects SET created_at = ? WHERE id = ?", [nowMs - 10_000, projectID]);
  store.run("UPDATE project_workspaces SET created_at = ?, updated_at = ? WHERE project_id = ?", [
    nowMs - 10_000,
    nowMs - 10_000,
    projectID,
  ]);
  store.run("UPDATE sessions SET created_at = ? WHERE project_id = ?", [nowMs - 10_000, projectID]);
  // Bookkeeping de migração do banco em memória usa o relógio de parede na
  // inicialização; normaliza para o relógio fixo da avaliação (determinismo do
  // snapshot antes/depois e do relatório). Não é alterado pelo observador.
  if (store.get("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")) {
    store.run("UPDATE schema_migrations SET applied_at = ?", [nowMs - 10_000]);
  }
}

export function runProjetoHEval(): ProjetoHEvalReport {
  const nowMs = EVAL_NOW_MS;
  const scenarioResults: EvalScenarioResult[] = [];
  const aggregateCost = zeroCost();
  const realizedImpact = emptyImpact();
  const unrealizedImpact = emptyImpact();

  for (const definition of EVAL_SCENARIOS) {
    const store = new Store(":memory:");
    try {
      const projectID = `prj_eval_${definition.id}`;
      const sessionID = `ses_eval_${definition.id}`;
      const directory = `/projeto-h-eval/${definition.id}`;
      ensureProject(store, { id: projectID, directory });
      ensureSession(store, { sessionID, projectID, directory });
      const ctx: ScenarioContext = { store, projectID, sessionID, nowMs };
      definition.seed(ctx);
      normalizeSeededTimestamps(store, projectID, nowMs);

      const config = buildConfig(definition);
      const expectedKinds = [...new Set(definition.expectedAlerts.map((item) => item.kind))].sort();

      // Baseline: ausência de supervisão (nenhum alerta emitido), definido por
      // fórmula — NÃO chama o observador. Também não toca o banco.
      const snapshotBefore = dbSnapshot(store);
      const baselineEmittedKinds: string[] = [];
      const baselineClassification = {
        tp: [] as string[],
        fp: [] as string[],
        fn: [...expectedKinds],
        tn: !definition.positive,
      };

      // Supervisão: observador E11 em modo consultivo sobre o banco sintético.
      const observation = buildProjetoHObservation(store, config, { projectID, nowMs });
      const renderedText = renderProjetoHObservationText(observation);
      const observationAgain = buildProjetoHObservation(store, config, { projectID, nowMs });
      const snapshotAfter = dbSnapshot(store);

      const observedKinds = [...new Set(observation.alerts.map((alert) => alert.kind))].sort();
      const tp = expectedKinds.filter((kind) => observedKinds.includes(kind));
      const fn = expectedKinds.filter((kind) => !observedKinds.includes(kind));
      const fp = observedKinds.filter((kind) => !expectedKinds.includes(kind));
      const tn = !definition.positive && observation.alerts.length === 0;

      const refs = allObservationRefs(observation);
      const evidenceRefsTraceable = refs.every((ref) => resolveEvidenceRef(store, projectID, ref));
      const alertsHaveEvidence = observation.alerts.every((alert) => alert.evidenceRefs.length > 0);
      const recommendationsHaveEvidence = observation.recommendations.every((rec) => rec.evidenceRefs.length > 0);
      const deterministicObservation =
        observation.hash === observationAgain.hash &&
        observation.manifestID === observationAgain.manifestID &&
        JSON.stringify(observation) === JSON.stringify(observationAgain);
      const dbUnchanged = snapshotBefore === snapshotAfter;

      const observer = observation.observer;
      const invariant: EvalScenarioInvariant = {
        authorityNone: observer.authority === "none",
        readOnly: observer.readOnly === true,
        appliedFalse: observer.applied === false,
        writeCapableFalse: observer.writeCapable === false,
        canChangeFocusFalse: observer.canChangeFocus === false,
        canChangePlanFalse: observer.canChangePlan === false,
        dbUnchanged,
        snapshotBefore,
        snapshotAfter,
        evidenceRefsTraceable,
        alertsHaveEvidence,
        recommendationsHaveEvidence,
        deterministicObservation,
        ok: false,
      };
      invariant.ok =
        invariant.authorityNone &&
        invariant.readOnly &&
        invariant.appliedFalse &&
        invariant.writeCapableFalse &&
        invariant.canChangeFocusFalse &&
        invariant.canChangePlanFalse &&
        invariant.dbUnchanged &&
        invariant.evidenceRefsTraceable &&
        invariant.alertsHaveEvidence &&
        invariant.recommendationsHaveEvidence &&
        invariant.deterministicObservation;

      const observationJson = JSON.stringify(observation);
      const cost: EvalCost = {
        observationCalls: 1,
        renderTokens: estimateTokens(renderedText),
        renderBytes: byteLength(renderedText),
        observationTokensEstimate: estimateTokens(observationJson),
        observationBytes: byteLength(observationJson),
        alerts: observation.alerts.length,
        recommendations: observation.recommendations.length,
        llmCalls: 0,
        auxTokens: 0,
        costUsd: 0,
        latencyMs: null,
      };

      const realized = emptyImpact();
      for (const expected of definition.expectedAlerts) {
        if (tp.includes(expected.kind)) addImpact(realized, expected.simulatedImpact);
      }
      const unrealized = emptyImpact();
      for (const expected of definition.expectedAlerts) {
        if (fn.includes(expected.kind)) addImpact(unrealized, expected.simulatedImpact);
      }
      addImpact(realizedImpact, realized);
      addImpact(unrealizedImpact, unrealized);
      addCost(aggregateCost, cost);

      scenarioResults.push({
        id: definition.id,
        title: definition.title,
        description: definition.description,
        positive: definition.positive,
        rationale: definition.rationale,
        expectedKinds,
        expectedAlerts: definition.expectedAlerts,
        observedKinds,
        baseline: { emittedKinds: baselineEmittedKinds, classification: baselineClassification },
        classification: { tp, fp, fn, tn },
        alerts: observation.alerts.map((alert) => ({
          id: alert.id,
          kind: alert.kind,
          severity: alert.severity,
          stopReason: alert.stopReason ?? null,
          evidenceRefs: alert.evidenceRefs,
        })),
        observation: {
          hash: observation.hash,
          manifestID: observation.manifestID,
          status: observation.summary.status,
          verificationStatus: observation.summary.verificationStatus,
          verifiableCount: observation.signals.progress.verifiable.count,
          observedStagnant: observation.signals.stagnation.stagnant,
          observedDeviated: observation.signals.scope.deviated,
          observedRepetitionUnproductive: observation.signals.repetition.unproductive,
        },
        renderedText,
        cost,
        counterfactual: {
          realizedFromTruePositives: realized,
          unrealizedFromFalseNegatives: unrealized,
          simulated: true,
        },
        invariant,
      });
    } finally {
      store.close();
    }
  }

  const baselineClassification = classifyScenarios(scenarioResults, "baseline");
  const supervisedClassification = classifyScenarios(scenarioResults, "supervised");
  const baselinePerKind = buildPerKind(scenarioResults, "baseline");
  const supervisedPerKind = buildPerKind(scenarioResults, "supervised");
  const baselineCost = zeroCost();
  const baselineWork = emptyImpact();

  const observedFalseNegatives: Array<{ scenarioID: string; kind: string }> = [];
  const observedFalsePositives: Array<{ scenarioID: string; kind: string }> = [];
  for (const scenario of scenarioResults) {
    for (const kind of scenario.classification.fn) {
      observedFalseNegatives.push({ scenarioID: scenario.id, kind });
    }
    for (const kind of scenario.classification.fp) {
      observedFalsePositives.push({ scenarioID: scenario.id, kind });
    }
  }

  const precisionDelta =
    supervisedClassification.precision === null || baselineClassification.precision === null
      ? null
      : round3(supervisedClassification.precision - baselineClassification.precision);
  const recallDelta =
    supervisedClassification.recall === null || baselineClassification.recall === null
      ? null
      : round3(supervisedClassification.recall - baselineClassification.recall);

  const netTokens = realizedImpact.tokensSaved - aggregateCost.renderTokens;
  const overheadTokensPerCorrectAlert =
    supervisedClassification.tp > 0 ? round3(aggregateCost.renderTokens / supervisedClassification.tp) : null;
  const simulatedTokensSavedOverRenderTokens =
    aggregateCost.renderTokens > 0 ? round3(realizedImpact.tokensSaved / aggregateCost.renderTokens) : null;

  const costDelta: EvalCost = {
    observationCalls: aggregateCost.observationCalls - baselineCost.observationCalls,
    renderTokens: aggregateCost.renderTokens - baselineCost.renderTokens,
    renderBytes: aggregateCost.renderBytes - baselineCost.renderBytes,
    observationTokensEstimate:
      aggregateCost.observationTokensEstimate - baselineCost.observationTokensEstimate,
    observationBytes: aggregateCost.observationBytes - baselineCost.observationBytes,
    alerts: aggregateCost.alerts - baselineCost.alerts,
    recommendations: aggregateCost.recommendations - baselineCost.recommendations,
    llmCalls: aggregateCost.llmCalls - baselineCost.llmCalls,
    auxTokens: aggregateCost.auxTokens - baselineCost.auxTokens,
    costUsd: Number((aggregateCost.costUsd - baselineCost.costUsd).toFixed(6)),
    latencyMs: null,
  };

  const invariants = {
    allPassed:
      scenarioResults.every((scenario) => scenario.invariant.ok) &&
      aggregateCost.llmCalls === 0 &&
      aggregateCost.auxTokens === 0 &&
      aggregateCost.costUsd === 0,
    authorityNone: scenarioResults.every((scenario) => scenario.invariant.authorityNone),
    readOnly: scenarioResults.every((scenario) => scenario.invariant.readOnly),
    appliedFalse: scenarioResults.every((scenario) => scenario.invariant.appliedFalse),
    noAutomaticFocusPlanTaskChange: scenarioResults.every(
      (scenario) =>
        scenario.invariant.writeCapableFalse &&
        scenario.invariant.canChangeFocusFalse &&
        scenario.invariant.canChangePlanFalse,
    ),
    noOfficialWrites: scenarioResults.every((scenario) => scenario.invariant.dbUnchanged),
    evidenceRefsTraceable: scenarioResults.every((scenario) => scenario.invariant.evidenceRefsTraceable),
    deterministic: scenarioResults.every((scenario) => scenario.invariant.deterministicObservation),
    noLlmCalls: aggregateCost.llmCalls === 0,
    noAuxTokens: aggregateCost.auxTokens === 0,
    noCostUsd: aggregateCost.costUsd === 0,
    scenarios: scenarioResults.map((scenario) => ({
      id: scenario.id,
      ok: scenario.invariant.ok,
      dbUnchanged: scenario.invariant.dbUnchanged,
      deterministicObservation: scenario.invariant.deterministicObservation,
      evidenceRefsTraceable: scenario.invariant.evidenceRefsTraceable,
    })),
    note:
      "Bancos sintéticos em memória; snapshot SHA-256 de todas as tabelas idêntico antes/depois; observer.authority='none', readOnly=true, applied=false; nenhuma troca automática de foco/plano/tarefa.",
  };

  const limitations = [
    "Cenários sintéticos escritos pelo autor da avaliação; não representam a distribuição real de falhas em produção nem histórico real.",
    "Observador determinístico sem LLM/rede; a avaliação não mede qualidade semântica das mensagens nem desempenho do modelo.",
    "Trabalho/retrabalho poupado é simulação counterfactual com pesos pré-registrados aplicados apenas a verdadeiros positivos; não há alegação de efeito causal em agentes reais nem de 'ganho cognitivo'.",
    "Custo da supervisão é proxy determinístico local (tokens estimados e bytes da renderização/payload); latência de parede não é medida (latencyMs=null) e fica fora do hash.",
    "Métricas positivas não generalizam para produção; falsos positivos e negativos observados são reportados explicitamente.",
    "Cobertura limitada aos tipos exercitados pelos cenários (stagnation, unproductive_repetition, repeated_error, thrash, scope_deviation, resource_pressure); stale_evidence, attention_signal e blocked_work não são avaliados aqui.",
    "O baseline sem supervisão tem precisão indefinida (null, 0/0) e recall 0 por definição; taxas de falso positivo/negativo usam TN por cenário negativo sem alerta.",
    "O custo do baseline é zero por definição (nenhuma observação nem renderização executada).",
  ];

  const protocol = {
    preRegistered: true as const,
    baselineDefinition:
      "Ausência de supervisão: nenhum alerta emitido. Definido por fórmula (sem chamar o observador): TP=0, FP=0, FN=todos os alertas esperados, TN=cenários negativos sem alerta; trabalho/retrabalho poupado=0; custo=0.",
    supervisedDefinition:
      "Observador E11 (buildProjetoHObservation com nowMs fixo) executado em banco sintético em memória; alertas emitidos = observation.alerts; renderização via renderProjetoHObservationText (orçamento padrão 260 tokens).",
    matchingRule:
      "Ground truth = pares (cenário, kind) declarados em expectedAlerts. TP=esperado e emitido; FP=emitido cujo kind não está no ground truth do cenário; FN=esperado não emitido; TN=cenário negativo com zero alertas emitidos.",
    metricsDefinitions: {
      tp: "pares (cenário, kind) esperados e emitidos",
      fp: "alertas emitidos cujo kind não está no ground truth do cenário",
      fn: "pares (cenário, kind) esperados e não emitidos",
      tn: "cenários negativos (ground truth vazio) sem nenhum alerta emitido",
      precision: "TP/(TP+FP); null quando TP+FP=0",
      recall: "TP/(TP+FN); null quando TP+FN=0",
      falsePositiveRate: "FP/(FP+TN); 0 quando FP+TN=0",
      falseNegativeRate: "FN/(TP+FN); 0 quando TP+FN=0",
      perKind: "por kind: cenários esperados/detectados/perdidos com falso alerta; precisão=detectados/(detectados+falseAlerts); recall=detectados/esperados",
    },
    workSimulationDefinition:
      "Pesos pré-registrados por alerta esperado (attemptsAvoided, tokensSaved, minutesSaved, reworkReduced); aplicados apenas a TPs; baseline recebe 0. Valores são simulados/counterfactual.",
    costModelDefinition:
      "observationCalls = chamadas ao observador; renderTokens/renderBytes = texto consultivo renderizado; observationTokensEstimate/observationBytes = payload JSON do observador; llmCalls=0; auxTokens=0; costUsd=0; latencyMs=null (não medido).",
  };

  const content = {
    evaluation: {
      name: PROJETO_H_EVAL_NAME,
      version: PROJETO_H_EVAL_VERSION,
      mode: "deterministic_offline" as const,
      authority: "none" as const,
      readOnly: true as const,
      applied: false as const,
      simulated: true as const,
      generatedAt: nowMs,
      latencyMs: null,
      note:
        "Avaliação offline determinística da supervisão consultiva E11; sem LLM, rede, daemon ou escrita no estado oficial.",
      disclaimer:
        "Resultados de trabalho/retrabalho são simulados (counterfactual) em cenários sintéticos; não há alegação de ganho cognitivo ou efeito causal em agentes reais.",
    },
    protocol,
    scenarios: scenarioResults,
    baseline: {
      classification: baselineClassification,
      perKind: baselinePerKind,
      cost: baselineCost,
      work: baselineWork,
    },
    supervised: {
      classification: supervisedClassification,
      perKind: supervisedPerKind,
      cost: aggregateCost,
      work: realizedImpact,
    },
    comparison: {
      tpDelta: supervisedClassification.tp - baselineClassification.tp,
      fpDelta: supervisedClassification.fp - baselineClassification.fp,
      fnDelta: supervisedClassification.fn - baselineClassification.fn,
      tnDelta: supervisedClassification.tn - baselineClassification.tn,
      precisionBaseline: baselineClassification.precision,
      precisionSupervised: supervisedClassification.precision,
      precisionDelta,
      recallBaseline: baselineClassification.recall,
      recallSupervised: supervisedClassification.recall,
      recallDelta,
      falsePositiveRateBaseline: baselineClassification.falsePositiveRate,
      falsePositiveRateSupervised: supervisedClassification.falsePositiveRate,
      falsePositiveRateDelta: round3(
        supervisedClassification.falsePositiveRate - baselineClassification.falsePositiveRate,
      ),
      falseNegativeRateBaseline: baselineClassification.falseNegativeRate,
      falseNegativeRateSupervised: supervisedClassification.falseNegativeRate,
      falseNegativeRateDelta: round3(
        supervisedClassification.falseNegativeRate - baselineClassification.falseNegativeRate,
      ),
      observedFalseNegatives,
      observedFalsePositives,
    },
    work: {
      baseline: baselineWork,
      supervised: realizedImpact,
      delta: { ...realizedImpact },
      unrealizedFromFalseNegatives: unrealizedImpact,
      netTokensAfterSupervisionCost: netTokens,
      simulated: true as const,
      counterfactual: true as const,
      disclaimer:
        "Somente simulação counterfactual com pesos pré-registrados por cenário; não é medição causal em agentes reais.",
    },
    cost: {
      baseline: baselineCost,
      supervised: aggregateCost,
      delta: costDelta,
      overheadTokensPerCorrectAlert,
      simulatedTokensSavedOverRenderTokens,
      note:
        "Proxy determinístico local: tokens estimados e bytes; sem LLM/rede/auxiliar (llmCalls=0, auxTokens=0, costUsd=0); latência de parede não medida.",
    },
    invariants,
    limitations,
  };

  const hash = sha1(JSON.stringify(content));
  const manifestID = `${PROJETO_H_EVAL_NAME}:${sha1(
    JSON.stringify({ name: PROJETO_H_EVAL_NAME, version: PROJETO_H_EVAL_VERSION, hash }),
  ).slice(0, 24)}`;

  return { ...content, hash, manifestID };
}
