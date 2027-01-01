/**
 * UCE/UCO — Universal Cognitive Engine / Universal Cognitive Operation (v0.5.0, E3).
 *
 * Ciclo cognitivo determinístico (sem LLM) sobre o estado real do memd:
 * OBSERVE -> FOCUS -> PROCESS -> INTERPRET -> EVALUATE -> ADAPT -> DECIDE.
 *
 * Imutabilidade: todos os adaptadores de leitura são READ-ONLY (SELECT / funções
 * puras). O ciclo grava apenas em `cognitive_cycles`, `cognitive_events`,
 * `cognitive_budgets` (consumo), `cognitive_operations` (idempotência) e no
 * `state_version` de `cognitive_missions`. Nunca altera tabelas canônicas
 * (plans, plan_steps, plan_runs, tasks, notes, whiteboard, checklist, episodes,
 * strategies, attention_*, slots, ledger_events, retrieval_usage, memory_outcomes).
 */
import type { Config } from "../config.ts";
import type { Store } from "../db.ts";
import { getProject } from "../core/projects.ts";
import { currentPlan, getPlan, type PlanStepView, type PlanView } from "../core/plans.ts";
import { getPlanRun, type PlanRunView } from "../core/orchestration.ts";
import { activeChecklist } from "../core/checklist.ts";
import { getBoard } from "../core/whiteboard.ts";
import { recommendStrategies } from "../core/strategies.ts";
import { buildMetacognitionReport } from "../metacognition.ts";
import { retrieveMultiRag } from "../rag/orchestrator.ts";
import { now, randomId, redact } from "../util.ts";
import { canonicalJson, appendCognitiveEvent } from "./events.ts";
import {
  assertMissionMutable,
  bumpStateVersion,
  consumeCognitiveBudget,
  getCognitiveBudget,
  parseCognitiveCriteria,
  requireCognitiveMission,
  runIdempotentOperation,
} from "./kernel.ts";
import { getCognitiveMissionView } from "./cos.ts";
import { parseFocus, type CognitiveMissionView } from "./uao-adapter.ts";
import {
  CognitionError,
  type CognitiveBudgetRow,
  type CognitiveCriterion,
  type CognitiveCycleRow,
  type CognitiveEventRow,
  type CognitiveMissionRow,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Contratos públicos
// ---------------------------------------------------------------------------

export type CognitiveRecommendation = "CONTINUE" | "WAIT" | "RECOVER" | "HALT_RECOMMENDED";
export type CognitiveProposedOutcome = "SUCCESS" | "PARTIAL" | "FAILURE" | "BLOCKED" | "TERMINATED";

export interface RunCognitiveCycleInput {
  missionID: string;
  operationID: string;
  actor?: string;
  projectID?: string;
  includeRag?: boolean;
  nowMs?: number;
}

export interface CognitiveCycleDecision {
  recommendation: CognitiveRecommendation;
  proposedOutcome?: CognitiveProposedOutcome;
  reason: string;
  nextAction?: string;
  strategy?: string;
}

export interface CognitiveCycleResult {
  cycleID: string;
  cycleNumber: number;
  cycle: CognitiveCycleRow;
  mission: CognitiveMissionView;
  stateVersion: number;
  stateVersionBefore: number;
  stateVersionAfter: number;
  decision: CognitiveCycleDecision;
  recommendation: CognitiveRecommendation;
  observation: Record<string, unknown>;
  focus: Record<string, unknown>;
  processing: Record<string, unknown>;
  interpretation: Record<string, unknown>;
  evaluation: Record<string, unknown>;
  adaptation: Record<string, unknown>;
  events: CognitiveEventRow[];
  budget: CognitiveBudgetRow | null;
  replayed?: boolean;
}

// ---------------------------------------------------------------------------
// Helpers determinísticos / sanitização
// ---------------------------------------------------------------------------

function sanitizeText(value: unknown, max = 240): string {
  const text = typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
  return redact(text).slice(0, max);
}

function parseStringArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string").map((item) => sanitizeText(item, 200));
  } catch {
    return [];
  }
}

function sanitizeRefs(refs: string[]): string[] {
  return refs.slice(0, 10).map((ref) => sanitizeText(ref, 120));
}

// ---------------------------------------------------------------------------
// Observação READ-ONLY
// ---------------------------------------------------------------------------

interface StepSummary {
  id: string;
  title: string;
  status: string;
  position: number;
}

function stepSummary(step: PlanStepView | null): StepSummary | null {
  if (!step) return null;
  return {
    id: step.id,
    title: sanitizeText(step.title, 160),
    status: step.status,
    position: step.position,
  };
}

interface PlanObservation {
  planID: string;
  title: string;
  status: string;
  currentStepID: string | null;
  stepCounts: { total: number; concluida: number; pendente: number; fazendo: number; bloqueada: number };
  currentStep: StepSummary | null;
  nextReadyStep: StepSummary | null;
  readyStepIDs: string[];
  blockedSteps: StepSummary[];
  run: {
    id: string;
    state: string;
    currentStepID: string | null;
    noProgressCycles: number;
    failedAttemptsCurrentStep: number;
  } | null;
}

interface PlanComputation {
  observation: PlanObservation;
  currentStep: StepSummary | null;
  nextReadyStep: StepSummary | null;
  blockedSteps: StepSummary[];
  run: PlanRunView | null;
  plan: PlanView;
}

/**
 * Leitura pura do plano: usa apenas getPlan/currentPlan/getPlanRun (SELECT).
 * Não chama nextPlanStep/ensurePlanRun (que criam plan_runs e ledger_events).
 */
function observePlanReadOnly(store: Store, projectID: string, mission: CognitiveMissionRow): PlanComputation | null {
  let plan: PlanView | undefined;
  if (mission.plan_id) {
    plan = getPlan(store, projectID, mission.plan_id);
  } else {
    plan = currentPlan(store, projectID);
  }
  if (!plan) return null;

  const byID = new Map(plan.steps.map((step) => [step.id, step]));
  const readySteps = plan.steps.filter(
    (step) =>
      step.status === "pendente" &&
      step.dependsOn.every((dep) => byID.get(dep)?.status === "concluida"),
  );
  const doing = plan.steps.find((step) => step.status === "fazendo") ?? null;
  const currentStep =
    plan.steps.find((step) => step.id === plan.currentStepID) ?? doing ?? readySteps[0] ?? null;
  const blockedSteps = plan.steps.filter((step) => step.status === "bloqueada");
  const run = getPlanRun(store, projectID, plan.id) ?? null;

  const stepCounts = {
    total: plan.steps.length,
    concluida: plan.steps.filter((step) => step.status === "concluida").length,
    pendente: plan.steps.filter((step) => step.status === "pendente").length,
    fazendo: plan.steps.filter((step) => step.status === "fazendo").length,
    bloqueada: blockedSteps.length,
  };

  const observation: PlanObservation = {
    planID: plan.id,
    title: sanitizeText(plan.title, 160),
    status: plan.status,
    currentStepID: plan.currentStepID,
    stepCounts,
    currentStep: stepSummary(currentStep),
    nextReadyStep: stepSummary(readySteps[0] ?? null),
    readyStepIDs: readySteps.map((step) => step.id),
    blockedSteps: blockedSteps.map((step) => stepSummary(step) as StepSummary),
    run: run
      ? {
          id: run.id,
          state: run.state,
          currentStepID: run.currentStepID,
          noProgressCycles: run.noProgressCycles,
          failedAttemptsCurrentStep: run.failedAttemptsCurrentStep,
        }
      : null,
  };

  return {
    observation,
    currentStep: stepSummary(currentStep),
    nextReadyStep: stepSummary(readySteps[0] ?? null),
    blockedSteps: blockedSteps.map((step) => stepSummary(step) as StepSummary),
    run,
    plan,
  };
}

interface AttentionObservation {
  state: {
    state: string;
    activeWorkID: string | null;
    activeProgress: number;
    explorationCount: number;
    reassessWithoutProgress: number;
    quickTasksStreak: number;
    lastProgressAt: number | null;
    lastDecisionAt: number | null;
    updatedAt: number;
  } | null;
  signals: Array<{
    id: string;
    kind: string;
    severity: string;
    workID: string;
    message: string;
    createdAt: number;
  }>;
  candidates: Array<{ workID: string; source: string; detail: string | null }>;
}

/**
 * Leitura direta de attention_* via SELECT (nunca ensureAttentionState /
 * listAttentionCandidates / getAttentionState, que inserem em attention_states).
 */
function observeAttentionReadOnly(
  store: Store,
  projectID: string,
  sessionID: string | null,
  agentID: string | null,
): AttentionObservation {
  const agent = agentID && agentID.trim().length > 0 ? agentID.trim() : "software-engineer";
  const sid = sessionID ?? "";
  const row =
    store.get<{
      state: string;
      active_work_id: string | null;
      active_progress: number;
      exploration_count: number;
      reassess_without_progress: number;
      quick_tasks_streak: number;
      last_progress_at: number | null;
      last_decision_at: number | null;
      updated_at: number;
    }>(
      `SELECT state, active_work_id, active_progress, exploration_count, reassess_without_progress,
              quick_tasks_streak, last_progress_at, last_decision_at, updated_at
         FROM attention_states
        WHERE project_id = ? AND session_id = ? AND agent = ?`,
      [projectID, sid, agent],
    ) ??
    store.get<{
      state: string;
      active_work_id: string | null;
      active_progress: number;
      exploration_count: number;
      reassess_without_progress: number;
      quick_tasks_streak: number;
      last_progress_at: number | null;
      last_decision_at: number | null;
      updated_at: number;
    }>(
      `SELECT state, active_work_id, active_progress, exploration_count, reassess_without_progress,
              quick_tasks_streak, last_progress_at, last_decision_at, updated_at
         FROM attention_states
        WHERE project_id = ?
        ORDER BY updated_at DESC, session_id ASC, agent ASC
        LIMIT 1`,
      [projectID],
    );

  const state = row
    ? {
        state: row.state,
        activeWorkID: row.active_work_id,
        activeProgress: row.active_progress,
        explorationCount: row.exploration_count,
        reassessWithoutProgress: row.reassess_without_progress,
        quickTasksStreak: row.quick_tasks_streak,
        lastProgressAt: row.last_progress_at,
        lastDecisionAt: row.last_decision_at,
        updatedAt: row.updated_at,
      }
    : null;

  const signalRows = store.all<{
    id: string;
    kind: string;
    severity: string;
    work_id: string;
    message: string;
    created_at: number;
  }>(
    `SELECT id, kind, severity, work_id, message, created_at
       FROM attention_signals
      WHERE project_id = ? AND status = 'pendente'
      ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END, updated_at DESC, id ASC
      LIMIT 5`,
    [projectID],
  );
  const signals = signalRows.map((signal) => ({
    id: signal.id,
    kind: signal.kind,
    severity: signal.severity,
    workID: signal.work_id,
    message: sanitizeText(signal.message, 200),
    createdAt: signal.created_at,
  }));

  const candidates: Array<{ workID: string; source: string; detail: string | null }> = [];
  const seen = new Set<string>();
  if (state?.activeWorkID) {
    seen.add(state.activeWorkID);
    candidates.push({ workID: state.activeWorkID, source: "attention_state.active_work_id", detail: null });
  }
  for (const signal of signals) {
    if (!signal.workID || seen.has(signal.workID)) continue;
    seen.add(signal.workID);
    candidates.push({ workID: signal.workID, source: "attention_signal", detail: signal.kind });
  }
  return { state, signals, candidates: candidates.slice(0, 5) };
}

interface ChecklistObservationItem {
  id: string;
  trigger: string;
  instruction: string;
}

function observeChecklistReadOnly(store: Store, projectID: string): ChecklistObservationItem[] {
  return activeChecklist(store, projectID, 5).map((block) => ({
    id: block.id,
    trigger: sanitizeText(block.trigger, 120),
    instruction: sanitizeText(block.instruction, 160),
  }));
}

function observeWhiteboardReadOnly(
  store: Store,
  projectID: string,
  sessionID: string | null,
): { version: number; length: number; updatedAt: number } | null {
  if (!sessionID) return null;
  const board = getBoard(store, projectID, sessionID);
  if (!board) return null;
  return { version: board.version, length: board.content.length, updatedAt: board.updated_at };
}

interface StrategyObservationItem {
  id: string;
  title: string;
  status: string;
  confidence: number;
  matchScore: number;
  reason: string;
}

function observeStrategiesReadOnly(
  store: Store,
  projectID: string,
  mission: CognitiveMissionRow,
): StrategyObservationItem[] {
  const strategies = recommendStrategies(store, projectID, {
    role: mission.role ?? undefined,
    query: mission.problem ?? "",
    limit: 3,
  });
  return strategies.map((strategy) => ({
    id: strategy.id,
    title: sanitizeText(strategy.title, 160),
    status: strategy.status,
    confidence: strategy.confidence,
    matchScore: strategy.matchScore,
    reason: sanitizeText(strategy.reason, 200),
  }));
}

interface MetacognitionObservationItem {
  id: string;
  severity: string;
  title: string;
}

function observeMetacognitionReadOnly(
  store: Store,
  config: Config,
  projectID: string,
  ts: number,
): MetacognitionObservationItem[] {
  const report = buildMetacognitionReport(store, projectID, { now: ts, config });
  return report.recommendations.slice(0, 5).map((recommendation) => ({
    id: recommendation.id,
    severity: recommendation.severity,
    title: sanitizeText(recommendation.title, 160),
  }));
}

interface LedgerObservationItem {
  kind: string;
  entityType: string;
  entityID: string;
  createdAt: number;
}

function observeLedgerReadOnly(store: Store, projectID: string): LedgerObservationItem[] {
  return store
    .all<{ kind: string; entity_type: string; entity_id: string; created_at: number }>(
      `SELECT kind, entity_type, entity_id, created_at
         FROM ledger_events
        WHERE project_id = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT 5`,
      [projectID],
    )
    .map((row) => ({
      kind: row.kind,
      entityType: row.entity_type,
      entityID: row.entity_id,
      createdAt: row.created_at,
    }));
}

interface RagObservation {
  routed: string[];
  selectedCount: number;
  items: Array<{ channel: string; entityType: string; entityID: string; title: string; score: number }>;
}

function observeRagOptional(
  store: Store,
  config: Config,
  projectID: string,
  mission: CognitiveMissionRow,
): RagObservation | null {
  try {
    const project = getProject(store, projectID);
    const result = retrieveMultiRag(store, config, {
      projectID,
      projectDir: project?.directory ?? "",
      query: mission.problem ?? "",
    });
    return {
      routed: result.routed.slice(),
      selectedCount: result.selected.length,
      items: result.selected.slice(0, 5).map((item) => ({
        channel: item.channel,
        entityType: item.entityType,
        entityID: item.entityID,
        title: sanitizeText(item.title, 120),
        score: item.score,
      })),
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Ciclo UCE/UCO
// ---------------------------------------------------------------------------

export function runCognitiveCycle(
  store: Store,
  config: Config,
  input: RunCognitiveCycleInput,
): CognitiveCycleResult {
  const missionID = typeof input.missionID === "string" ? input.missionID.trim() : "";
  const operationID = typeof input.operationID === "string" ? input.operationID.trim() : "";
  const actor = typeof input.actor === "string" && input.actor.trim().length > 0 ? input.actor.trim() : null;
  const projectIDInput =
    typeof input.projectID === "string" && input.projectID.trim().length > 0 ? input.projectID.trim() : undefined;
  const includeRag = input.includeRag === true;
  const ts = typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : now();

  if (missionID.length === 0) {
    throw new CognitionError("entrada_invalida", "missionID é obrigatório", { field: "missionID" });
  }
  if (operationID.length === 0) {
    throw new CognitionError("entrada_invalida", "operationID é obrigatório", { field: "operationID" });
  }

  const result = runIdempotentOperation<CognitiveCycleResult>(
    store,
    {
      missionID,
      operationID,
      request: { missionID, actor, includeRag },
    },
    () => {
      // 1. Validação + budget -------------------------------------------------
      const mission = requireCognitiveMission(store, missionID);
      if (projectIDInput !== undefined && mission.project_id !== projectIDInput) {
        throw new CognitionError("missao_nao_encontrada", `missão não encontrada no projeto: ${missionID}`, {
          missionID,
          projectID: projectIDInput,
        });
      }
      assertMissionMutable(store, missionID);
      consumeCognitiveBudget(store, missionID, "cycle");

      const projectID = mission.project_id;
      const missionStateVersionBefore = mission.state_version;

      // 2. OBSERVE (read-only) ------------------------------------------------
      const missionOfficialFocus = parseFocus(mission.focus_json);
      const missionFocusCurrent =
        typeof missionOfficialFocus.current === "string" ? sanitizeText(missionOfficialFocus.current, 240) : "";
      const criteria: CognitiveCriterion[] = parseCognitiveCriteria(mission.criteria_json);
      const pending = parseStringArray(mission.pending_json);
      const blockers = parseStringArray(mission.blockers_json);

      const missionObservation = {
        id: mission.id,
        state: mission.state,
        stateVersion: mission.state_version,
        role: mission.role,
        problem: sanitizeText(mission.problem ?? "", 300),
        planID: mission.plan_id,
        focus: {
          current: missionFocusCurrent,
          strategy: typeof missionOfficialFocus.strategy === "string" ? sanitizeText(missionOfficialFocus.strategy, 120) : null,
          nextAction:
            typeof missionOfficialFocus.nextAction === "string"
              ? sanitizeText(missionOfficialFocus.nextAction, 200)
              : null,
        },
        criteria: criteria.map((criterion) => ({
          id: criterion.id,
          condition: sanitizeText(criterion.condition, 200),
          mandatory: criterion.mandatory !== false,
          status: criterion.status,
          evidenceRefs: sanitizeRefs(criterion.evidenceRefs),
        })),
        pending,
        blockers,
      };

      const planComputation = observePlanReadOnly(store, projectID, mission);
      const planObservation = planComputation?.observation ?? null;

      const attention = observeAttentionReadOnly(store, projectID, mission.session_id, mission.agent_id);
      const checklist = observeChecklistReadOnly(store, projectID);
      const whiteboard = observeWhiteboardReadOnly(store, projectID, mission.session_id);
      const strategies = observeStrategiesReadOnly(store, projectID, mission);
      const metacognition = observeMetacognitionReadOnly(store, config, projectID, ts);
      const ledger = observeLedgerReadOnly(store, projectID);
      const rag = includeRag ? observeRagOptional(store, config, projectID, mission) : null;

      const observation: Record<string, unknown> = {
        capturedAt: ts,
        mission: missionObservation,
        plan: planObservation,
        attention,
        checklist,
        whiteboard,
        strategies,
        metacognition: { recommendations: metacognition },
        ledger: { recent: ledger },
        includeRag,
        rag,
      };

      // 3. FOCUS --------------------------------------------------------------
      const attentionCandidateWorkID =
        attention.state?.activeWorkID ??
        attention.signals.find((signal) => signal.workID.length > 0)?.workID ??
        attention.candidates[0]?.workID ??
        null;
      const planStepForFocus =
        planComputation?.nextReadyStep ?? planComputation?.currentStep ?? null;

      let focusPrimary = "";
      let focusSource: "attention_candidate" | "plan_step" | "mission_focus" | "mission_problem" | "none" = "none";
      const focusSources: string[] = [];
      if (attentionCandidateWorkID) {
        focusPrimary = sanitizeText(attentionCandidateWorkID, 240);
        focusSource = "attention_candidate";
        focusSources.push("attention");
      } else if (planStepForFocus) {
        focusPrimary = planStepForFocus.title || planStepForFocus.id;
        focusSource = "plan_step";
        focusSources.push("plan");
      } else if (missionFocusCurrent.length > 0) {
        focusPrimary = missionFocusCurrent;
        focusSource = "mission_focus";
        focusSources.push("mission.focus");
      } else if ((mission.problem ?? "").trim().length > 0) {
        focusPrimary = sanitizeText(mission.problem ?? "", 240);
        focusSource = "mission_problem";
        focusSources.push("mission.problem");
      }
      if (planComputation) focusSources.push("plan");
      if (missionFocusCurrent.length > 0 && !focusSources.includes("mission.focus")) focusSources.push("mission.focus");
      if (attention.state || attention.signals.length > 0) {
        if (!focusSources.includes("attention")) focusSources.push("attention");
      }
      if ((mission.problem ?? "").trim().length > 0 && !focusSources.includes("mission.problem")) {
        focusSources.push("mission.problem");
      }

      const focus: Record<string, unknown> = {
        primary: focusPrimary,
        source: focusSource,
        planID: planObservation?.planID ?? null,
        stepID: planStepForFocus?.id ?? null,
        attentionWorkID: attentionCandidateWorkID,
        missionFocus: missionFocusCurrent.length > 0 ? missionFocusCurrent : null,
        sources: focusSources,
      };

      // 4. PROCESS (UCO) ------------------------------------------------------
      const cycleNumber =
        (store.get<{ n: number }>(
          "SELECT COALESCE(MAX(cycle_number), 0) AS n FROM cognitive_cycles WHERE mission_id = ?",
          [missionID],
        )?.n ?? 0) + 1;

      const processing: Record<string, unknown> = {
        operationType: "CYCLE",
        operationID,
        cycleNumber,
        objective: focusPrimary.length > 0 ? focusPrimary : sanitizeText(mission.problem ?? "", 240),
        inputs: {
          planID: planObservation?.planID ?? null,
          stepID: planStepForFocus?.id ?? null,
          attentionState: attention.state?.state ?? null,
          checklistIDs: checklist.map((item) => item.id),
          strategyIDs: strategies.map((strategy) => strategy.id),
          whiteboardVersion: whiteboard?.version ?? null,
        },
        modelRef: "deterministic",
      };

      // 5. INTERPRET ----------------------------------------------------------
      const mandatory = criteria.filter((criterion) => criterion.mandatory !== false);
      const optional = criteria.filter((criterion) => criterion.mandatory === false);
      const countByStatus = (list: CognitiveCriterion[], status: CognitiveCriterion["status"]): number =>
        list.filter((criterion) => criterion.status === status).length;
      const pass = countByStatus(criteria, "PASS");
      const open = countByStatus(criteria, "OPEN");
      const blockedCount = countByStatus(criteria, "BLOCKED");
      const fail = countByStatus(criteria, "FAIL");
      const mandatoryPassWithEvidence = mandatory.filter(
        (criterion) => criterion.status === "PASS" && criterion.evidenceRefs.length > 0,
      ).length;

      const planBlockedSteps = planComputation?.blockedSteps ?? [];
      const run = planComputation?.run ?? null;
      const currentStep = planComputation?.currentStep ?? null;
      const nextReadyStep = planComputation?.nextReadyStep ?? null;

      const blocking =
        blockers.length > 0 ||
        planBlockedSteps.length > 0 ||
        run?.state === "blocked" ||
        currentStep?.status === "bloqueada";

      interface Finding {
        id: string;
        epistemic: "FACT" | "DERIVED" | "UNKNOWN";
        statement: string;
        data?: Record<string, unknown>;
      }
      const findings: Finding[] = [];

      if (blockers.length > 0) {
        findings.push({
          id: "mission_blockers",
          epistemic: "FACT",
          statement: `missão possui ${blockers.length} blocker(s)`,
          data: { count: blockers.length },
        });
      }
      if (mandatory.length > 0) {
        const pendingMandatory = mandatory.filter(
          (criterion) => criterion.status !== "PASS" || criterion.evidenceRefs.length === 0,
        );
        findings.push({
          id: "mandatory_criteria",
          epistemic: "DERIVED",
          statement:
            pendingMandatory.length === 0
              ? "todos os critérios obrigatórios estão PASS com evidência"
              : `${pendingMandatory.length} de ${mandatory.length} critério(s) obrigatório(s) pendente(s)`,
          data: { total: mandatory.length, pending: pendingMandatory.map((criterion) => criterion.id) },
        });
      } else {
        findings.push({
          id: "mandatory_criteria_absent",
          epistemic: "UNKNOWN",
          statement: "missão sem critérios obrigatórios definidos",
        });
      }
      if (pending.length > 0) {
        findings.push({
          id: "mission_pending",
          epistemic: "FACT",
          statement: `missão possui ${pending.length} pendência(s)`,
          data: { count: pending.length },
        });
      }
      if (planObservation) {
        if (planBlockedSteps.length > 0) {
          findings.push({
            id: "plan_blocked_steps",
            epistemic: "FACT",
            statement: `plano possui ${planBlockedSteps.length} etapa(s) bloqueada(s)`,
            data: { stepIDs: planBlockedSteps.map((step) => step.id) },
          });
        }
        if (run?.state === "blocked") {
          findings.push({
            id: "run_blocked",
            epistemic: "FACT",
            statement: `run do plano está blocked`,
            data: { runID: run.id },
          });
        }
        if ((run?.noProgressCycles ?? 0) > 0) {
          findings.push({
            id: "no_progress_cycles",
            epistemic: "FACT",
            statement: `run sem progresso há ${run?.noProgressCycles ?? 0} ciclo(s)`,
            data: { noProgressCycles: run?.noProgressCycles ?? 0 },
          });
        }
        if ((run?.failedAttemptsCurrentStep ?? 0) > 0) {
          findings.push({
            id: "failed_attempts",
            epistemic: "FACT",
            statement: `${run?.failedAttemptsCurrentStep ?? 0} tentativa(s) falha(s) na etapa atual`,
            data: { failedAttempts: run?.failedAttemptsCurrentStep ?? 0 },
          });
        }
        if (nextReadyStep) {
          findings.push({
            id: "next_ready_step",
            epistemic: "FACT",
            statement: `próxima etapa pronta: ${nextReadyStep.title || nextReadyStep.id}`,
            data: { stepID: nextReadyStep.id },
          });
        } else if (!currentStep && planBlockedSteps.length === 0) {
          findings.push({
            id: "plan_no_next_step",
            epistemic: "DERIVED",
            statement: "plano sem próxima etapa pronta",
            data: { stepCount: planObservation.stepCounts.total },
          });
        }
      } else {
        findings.push({
          id: "plan_absent",
          epistemic: "UNKNOWN",
          statement: "missão sem plano associado",
        });
      }
      if (attention.candidates.length > 0 || attention.signals.length > 0) {
        findings.push({
          id: "attention_candidates",
          epistemic: "FACT",
          statement: `${attention.candidates.length} candidato(s) de atenção e ${attention.signals.length} sinal(is) pendente(s)`,
          data: { candidates: attention.candidates.length, signals: attention.signals.length },
        });
      }
      if (strategies.length > 0) {
        findings.push({
          id: "strategies_recommended",
          epistemic: "DERIVED",
          statement: `${strategies.length} estratégia(s) recomendada(s) para o contexto`,
          data: { strategyIDs: strategies.map((strategy) => strategy.id) },
        });
      }

      const interpretation: Record<string, unknown> = { findings };

      // 6. EVALUATE -----------------------------------------------------------
      const evaluation: Record<string, unknown> = {
        criteria: {
          total: criteria.length,
          mandatory: mandatory.length,
          optional: optional.length,
          pass,
          open,
          blocked: blockedCount,
          fail,
          mandatoryPass: countByStatus(mandatory, "PASS"),
          mandatoryOpen: countByStatus(mandatory, "OPEN"),
          mandatoryBlocked: countByStatus(mandatory, "BLOCKED"),
          mandatoryFail: countByStatus(mandatory, "FAIL"),
          mandatoryPassWithEvidence,
        },
        progress:
          criteria.length > 0
            ? {
                passed: pass,
                total: criteria.length,
                ratio: Number((pass / criteria.length).toFixed(3)),
              }
            : null,
        plan: planComputation
          ? {
              planID: planComputation.observation.planID,
              stepCounts: planComputation.observation.stepCounts,
              readySteps: planComputation.observation.readyStepIDs.length,
              blockedSteps: planBlockedSteps.length,
              currentStepID: currentStep?.id ?? null,
              runState: run?.state ?? null,
              noProgressCycles: run?.noProgressCycles ?? 0,
            }
          : null,
        pending: pending.length,
        blockers: blockers.length,
      };

      // 7. ADAPT (não escreve em strategies) ----------------------------------
      const recommendedStrategy = strategies.length > 0 ? strategies[0]! : null;
      const failedAttempts = run?.failedAttemptsCurrentStep ?? 0;
      const noProgress = run?.noProgressCycles ?? 0;
      let heuristic: string;
      if (blocking) {
        heuristic = "revision";
      } else if (failedAttempts > 0 || noProgress >= 2) {
        heuristic = "recovery";
      } else if (!planObservation && missionFocusCurrent.length === 0 && criteria.length === 0) {
        heuristic = "information_gathering";
      } else if (nextReadyStep && !blocking) {
        heuristic = "direct_execution";
      } else {
        heuristic = "continue";
      }
      const adaptationStrategy = recommendedStrategy ? recommendedStrategy.id : heuristic;
      const adaptationRationale = recommendedStrategy
        ? `estratégia recomendada ${recommendedStrategy.id} (${recommendedStrategy.reason})`
        : `heurística determinística: ${heuristic}`;
      const adaptation: Record<string, unknown> = {
        strategy: adaptationStrategy,
        strategyID: recommendedStrategy ? recommendedStrategy.id : null,
        source: recommendedStrategy ? "recommended" : "heuristic",
        heuristic,
        rationale: sanitizeText(adaptationRationale, 240),
      };

      // 8. DECIDE -------------------------------------------------------------
      const mandatoryAllPassWithEvidence =
        mandatory.length > 0 &&
        mandatory.every((criterion) => criterion.status === "PASS" && criterion.evidenceRefs.length > 0);
      const successReady = mandatoryAllPassWithEvidence && pending.length === 0;

      const hasReadyStep = Boolean(nextReadyStep);
      const hasAttentionCandidate =
        attention.candidates.length > 0 || Boolean(attention.state?.activeWorkID) || attention.signals.length > 0;
      const hasMissionFocus = missionFocusCurrent.length > 0;
      const currentStepDoing = currentStep?.status === "fazendo";

      let decision: CognitiveCycleDecision;
      if (blocking) {
        const blockingReasons: string[] = [];
        if (blockers.length > 0) blockingReasons.push(`${blockers.length} blocker(s) na missão`);
        if (planBlockedSteps.length > 0) blockingReasons.push(`${planBlockedSteps.length} etapa(s) bloqueada(s) no plano`);
        if (run?.state === "blocked") blockingReasons.push("run do plano em estado blocked");
        if (currentStep?.status === "bloqueada") blockingReasons.push(`etapa atual ${currentStep.id} bloqueada`);
        decision = {
          recommendation: "HALT_RECOMMENDED",
          proposedOutcome: "BLOCKED",
          reason: `bloqueio detectado: ${blockingReasons.join("; ")}`,
          nextAction: "revisar bloqueios e replanejar antes de continuar",
          strategy: adaptationStrategy,
        };
      } else if (successReady) {
        decision = {
          recommendation: "HALT_RECOMMENDED",
          proposedOutcome: "SUCCESS",
          reason: "todos os critérios obrigatórios estão PASS com evidência e não há pendências",
          nextAction: "registrar HALT com outcome SUCCESS",
          strategy: adaptationStrategy,
        };
      } else if (hasReadyStep || hasAttentionCandidate || hasMissionFocus || currentStepDoing) {
        const continueReasons: string[] = [];
        if (hasReadyStep) continueReasons.push(`próxima etapa pronta: ${nextReadyStep!.id}`);
        if (hasAttentionCandidate) continueReasons.push("candidato de atenção disponível");
        if (hasMissionFocus) continueReasons.push("foco atual da missão definido");
        if (currentStepDoing) continueReasons.push(`etapa atual ${currentStep!.id} em execução`);
        const nextAction = hasReadyStep
          ? `executar etapa ${nextReadyStep!.id}`
          : currentStepDoing
            ? `concluir etapa ${currentStep!.id}`
            : hasMissionFocus
              ? `executar foco: ${missionFocusCurrent}`
              : "seguir candidato de atenção";
        decision = {
          recommendation: "CONTINUE",
          reason: `há trabalho acionável: ${continueReasons.join("; ")}`,
          nextAction,
          strategy: adaptationStrategy,
        };
      } else {
        decision = {
          recommendation: "WAIT",
          reason: "sem próxima etapa pronta, sem candidato de atenção, sem foco atual e sem etapa em execução",
          nextAction: "aguardar definição de próxima ação",
          strategy: adaptationStrategy,
        };
      }

      // 9. Persistência (apenas tabelas cognitivas + state_version) -----------
      const cycleID = randomId("cyc");
      const stateVersionAfter = bumpStateVersion(store, missionID);
      const stateVersionBefore = missionStateVersionBefore;

      store.run(
        `INSERT INTO cognitive_cycles(
           id, mission_id, project_id, cycle_number, operation_id, state_version_before, state_version_after,
           observation_json, focus_json, processing_json, interpretation_json, evaluation_json,
           adaptation_json, decision_json, control_recommendation, created_at
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          cycleID,
          missionID,
          projectID,
          cycleNumber,
          operationID,
          stateVersionBefore,
          stateVersionAfter,
          canonicalJson(observation),
          canonicalJson(focus),
          canonicalJson(processing),
          canonicalJson(interpretation),
          canonicalJson(evaluation),
          canonicalJson(adaptation),
          canonicalJson(decision),
          decision.recommendation,
          ts,
        ],
      );

      const events: CognitiveEventRow[] = [];
      const emit = (type: string, payload: Record<string, unknown>): void => {
        events.push(
          appendCognitiveEvent(store, {
            projectID,
            missionID,
            cycleID,
            type,
            actor,
            payload: {
              cycleNumber,
              operationID,
              ...payload,
            },
          }),
        );
      };

      emit("UCO.OPEN", { stateVersionBefore, stateVersionAfter });
      emit("UCE.OBSERVE", {
        planID: planObservation?.planID ?? null,
        attentionState: attention.state?.state ?? null,
        checklistCount: checklist.length,
        strategyCount: strategies.length,
        ledgerCount: ledger.length,
        includeRag,
        ragSelected: rag?.selectedCount ?? null,
      });
      emit("UCE.FOCUS", {
        primary: focusPrimary,
        source: focusSource,
        stepID: planStepForFocus?.id ?? null,
      });
      emit("UCE.PROCESS", {
        operationType: "CYCLE",
        modelRef: "deterministic",
        objective: processing.objective,
      });
      emit("UCE.INTERPRET", {
        findingCount: findings.length,
        findingIDs: findings.map((finding) => finding.id),
      });
      emit("UCE.EVALUATE", {
        criteriaTotal: criteria.length,
        pass,
        open,
        blocked: blockedCount,
        fail,
        progress: evaluation.progress,
      });
      emit("UCE.ADAPT", {
        strategy: adaptationStrategy,
        source: adaptation.source,
        heuristic,
      });
      emit("UCE.DECIDE", {
        recommendation: decision.recommendation,
        proposedOutcome: decision.proposedOutcome ?? null,
        reason: sanitizeText(decision.reason, 240),
      });
      emit("UCO.COMPLETED", {
        cycleID,
        stateVersionAfter,
        recommendation: decision.recommendation,
      });

      const cycleRow = store.get<CognitiveCycleRow>("SELECT * FROM cognitive_cycles WHERE id = ?", [
        cycleID,
      ]) as CognitiveCycleRow;
      const missionView = getCognitiveMissionView(store, missionID, projectID);
      const budget = getCognitiveBudget(store, missionID) ?? null;

      return {
        cycleID,
        cycleNumber,
        cycle: cycleRow,
        mission: missionView,
        stateVersion: stateVersionAfter,
        stateVersionBefore,
        stateVersionAfter,
        decision,
        recommendation: decision.recommendation,
        observation,
        focus,
        processing,
        interpretation,
        evaluation,
        adaptation,
        events,
        budget,
      };
    },
  );

  return { ...result.response, replayed: result.replayed };
}
