/**
 * Projeto H — observador independente e consultivo (E11, v0.9).
 *
 * Módulo PURO de leitura:
 * - apenas SELECTs; nunca escreve em tabelas, arquivos, rede ou LLM;
 * - sem autoridade sobre estado oficial: não troca foco, plano, tarefas nem
 *   permissões (`observer.authority = "none"`, `applied = false`, `readOnly = true`);
 * - relógio injetável (`nowMs`) para determinismo; `hash`/`manifestID` derivam
 *   do conteúdo observado (excluindo o próprio hash);
 * - sinais separam progresso investigativo, operacional e verificável — atividade
 *   ou uso de ferramenta NÃO é progresso verificado;
 * - alertas/recomendações citam apenas referências de evidência existentes no
 *   banco (IDs reais de tool_evidence/attempt/step/criterion/decision/etc.);
 *   auto-declaração textual nunca conta como prova;
 * - privacidade: nunca expõe texto bruto de notas, slots, usuário, comandos ou
 *   segredos; usa IDs, hashes, contadores e clipes redigidos (`redact` + `clip`).
 *
 * Limites conhecidos:
 * - não valida `git_commit:` diretamente no git (usa o `commit_sha` oficial da
 *   etapa/resultado); evidência empírica primária é `tool_evidence:<id>`;
 * - janela padrão de 30 dias (`days`), limitada a [1, 365], ou `sinceMs` explícito;
 * - consultas de listas são limitadas (500/5000 linhas) de forma determinística.
 */
import type { Config } from "../config.ts";
import type { Store } from "../db.ts";
import { currentPlan, type PlanView } from "../core/plans.ts";
import { getAttentionCalibration, getAttentionMetrics, listAttentionSignals } from "../core/attention.ts";
import { parseStoredCriteria } from "../core/evidence.ts";
import { clip, estimateTokens, redact, sha1 } from "../util.ts";

export const PROJETO_H_OBSERVER_VERSION = "e11";
export const PROJETO_H_OBSERVER_NAME = "projeto-h-observer";

/** Limites determinísticos (documentados em docs/PROJETO-H-OBSERVADOR.md). */
export const OBSERVER_STAGNATION_MIN_CYCLES = 2;
export const OBSERVER_STAGNATION_MIN_ATTEMPTS = 3;
export const OBSERVER_STAGNATION_MIN_RECONSIDER = 2;
export const OBSERVER_STEP_ATTEMPT_LIMIT = 3; // alinhado a MAX_STEP_ATTEMPTS (orchestration.ts)
export const OBSERVER_NO_PROGRESS_STOP_CYCLES = 5; // alinhado a MAX_NO_PROGRESS_CYCLES (orchestration.ts)
export const OBSERVER_REPETITION_FAILED_MIN = 2;
export const OBSERVER_REPETITION_ERROR_MIN = 2;
export const OBSERVER_THRASH_SWITCHES_MIN = 2;
export const OBSERVER_AUX_BUDGET_WARN_RATIO = 0.8;

export type ObserverSeverity = "high" | "warn" | "info";
export type ObserverDecision = "continue" | "stop" | "reassess";

export interface ProjetoHObserverInput {
  projectID: string;
  sessionID?: string;
  agent?: string;
  sinceMs?: number;
  days?: number;
  nowMs?: number;
}

export interface ProjetoHObserverMeta {
  name: string;
  version: string;
  mode: "observation";
  authority: "none";
  readOnly: true;
  applied: false;
  writeCapable: false;
  canChangeFocus: false;
  canChangePlan: false;
  note: string;
}

export interface ObserverAlert {
  id: string;
  kind: string;
  severity: ObserverSeverity;
  message: string;
  evidenceRefs: string[];
  rationale: string;
  suggestedAction: string;
  stopReason?: string;
}

export interface ObserverReason {
  id: string;
  decision: ObserverDecision;
  reason: string;
  evidenceRefs: string[];
}

export interface VerifiedStepProgress {
  stepID: string;
  planID: string;
  title: string;
  criteria: string[];
  evidenceRefs: string[];
  verifiedBy: string[];
  verifiedAt: number;
}

export interface ProjetoHObservation {
  observer: ProjetoHObserverMeta;
  generatedAt: number;
  projectID: string;
  projectExists: boolean;
  window: { sinceMs: number; days: number };
  scope: { sessionID: string | null; agent: string | null };
  hash: string;
  manifestID: string;
  signals: {
    work: Record<string, unknown>;
    attention: Record<string, unknown>;
    progress: {
      investigative: { count: number; signals: string[]; evidenceRefs: string[]; note: string };
      operational: { count: number; toolEvents: number; attemptsStarted: number; evidenceRefs: string[]; note: string };
      verifiable: { count: number; steps: VerifiedStepProgress[]; evidenceRefs: string[]; note: string };
      classification: string;
    };
    stagnation: {
      stagnant: boolean;
      noVerifiableProgress: boolean;
      activityObserved: boolean;
      noProgressCycles: number;
      attemptsInWindow: number;
      reason: string;
      evidenceRefs: string[];
    };
    repetition: {
      unproductive: boolean;
      failedAttemptsByStep: Array<{
        planID: string;
        stepID: string;
        failed: number;
        attemptIDs: string[];
        evidenceRefs: string[];
      }>;
      repeatedErrors: Array<{ errorHash: string; tool: string; count: number; evidenceRefs: string[] }>;
      thrash: {
        unproductive: boolean;
        switches: number;
        switchesWithoutProgress: number;
        decisionIDs: string[];
        evidenceRefs: string[];
      };
    };
    resources: {
      tokens: { input: number; output: number; reasoning: number; cacheRead: number; total: number };
      costUsd: number;
      calls: number;
      avgLatencyMs: number;
      byKind: Record<string, { calls: number; inputTokens: number; outputTokens: number; costUsd: number; avgLatencyMs: number }>;
      auxBudget: {
        dayTokens: number;
        dayCalls: number;
        tokenLimit: number;
        callLimit: number;
        tokenRatio: number;
        callRatio: number;
        exceeded: boolean;
        warn: boolean;
      };
      tools: { total: number; completed: number; errors: number; errorRate: number; byTool: Array<{ tool: string; calls: number }> };
      retrievalUsage: number;
      evidenceRefs: string[];
    };
    scope: {
      plan: { id: string; title: string; goal: string; scope: string; acceptance: string; status: string } | null;
      declared: { files: string[]; modules: string[]; scopePaths: string[] };
      observedPaths: Array<{ path: string; evidenceRefs: string[] }>;
      outOfScope: Array<{ path: string; evidenceRefs: string[] }>;
      mismatchedSnapshots: Array<{ id: string; planID: string; activePlanID: string; evidenceRefs: string[] }>;
      evaluated: boolean;
      deviated: boolean;
      rule: string;
      evidenceRefs: string[];
    };
  };
  alerts: ObserverAlert[];
  recommendations: ObserverAlert[];
  reasons: {
    continue: ObserverReason[];
    stop: ObserverReason[];
    reassess: ObserverReason[];
  };
  summary: {
    status: "no_data" | "ok" | "attention" | "attention_required";
    verificationStatus: "no_activity" | "activity_only" | "verified";
    alerts: { total: number; high: number; warn: number; info: number };
    recommendations: number;
  };
}

interface AttentionDecisionRow {
  id: string;
  session_id: string;
  agent: string;
  action: string;
  from_state: string;
  to_state: string;
  from_work_id: string | null;
  to_work_id: string | null;
  progress_delta: number;
  meta_json: string;
  created_at: number;
}

interface AttemptRow {
  id: string;
  plan_id: string;
  step_id: string;
  session_id: string | null;
  attempt: number;
  status: string;
  summary: string;
  result_json: string | null;
  started_at: number;
  finished_at: number | null;
}

interface ToolEvidenceRow {
  id: string;
  session_id: string;
  tool: string;
  status: string;
  input_json: string;
  output_json: string;
  commit_sha: string;
  created_at: number;
}

interface SnapshotRow {
  id: string;
  session_id: string;
  agent: string;
  plan_id: string;
  step_id: string;
  work_id: string;
  status: string;
  freshness: string;
  files_json: string;
  discoveries_json: string;
  hypotheses_json: string;
  updated_at: number;
}

interface AttentionStateRow {
  session_id: string;
  agent: string;
  state: string;
  active_work_id: string | null;
  active_progress: number;
  exploration_count: number;
  reassess_without_progress: number;
  last_progress_at: number | null;
  last_decision_at: number | null;
  updated_at: number;
}

interface PlanRunRow {
  id: string;
  plan_id: string;
  state: string;
  current_step_id: string | null;
  no_progress_cycles: number;
  last_progress_at: number;
  updated_at: number;
}

interface VerifiedStepRow {
  id: string;
  plan_id: string;
  title: string;
  status: string;
  done_when: string;
  result_json: string | null;
  commit_sha: string | null;
  updated_at: number;
}

const INVESTIGATIVE_TOOL_RE =
  /(read|search|grep|glob|find|list|inspect|explore|fetch|web|rag|retriev|memory_search|memory_inspect|memory_recall|memory_get)/i;

function sanitizeText(value: unknown, max: number): string {
  return clip(redact(String(value ?? "")).replace(/\s+/g, " ").trim(), max);
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // ignore malformed JSON
  }
  return null;
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function normalizePath(value: string): string {
  return value
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "");
}

function sanitizePath(value: string): string {
  return clip(redact(normalizePath(value)), 200);
}

function pathMatchesScope(path: string, scopePath: string): boolean {
  if (!path || !scopePath) return false;
  if (path === scopePath) return true;
  return path.startsWith(`${scopePath}/`) || scopePath.startsWith(`${path}/`);
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values.filter((item) => item.length > 0))].sort();
}

function extractScopePaths(text: string): string[] {
  const tokens = text
    .split(/[\s,;()[\]{}"'`]+/)
    .map((token) => token.trim().replace(/^[./]+/, "").replace(/[.:]+$/, ""))
    .filter(Boolean);
  return uniqueSorted(
    tokens
      .filter((token) => !/^https?:\/\//i.test(token))
      .filter((token) => token.includes("/") || /^[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/.test(token))
      .map((token) => token.replace(/[),;]+$/, "")),
  );
}

function collectPathsFromEvidence(inputJson: string): string[] {
  const obj = parseJsonObject(inputJson);
  if (!obj) return [];
  const out: string[] = [];
  for (const key of ["path", "file", "filePath", "file_path", "target"]) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) out.push(normalizePath(value));
  }
  for (const key of ["files", "paths", "filesChanged"]) {
    const value = obj[key];
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      if (typeof item === "string" && item.trim()) out.push(normalizePath(item));
    }
  }
  return out.filter((item) => item.length > 0 && item.length <= 400);
}

function errorSignature(outputJson: string, tool: string): string | null {
  const obj = parseJsonObject(outputJson);
  let text = "";
  if (obj) {
    for (const key of ["error", "message", "stderr", "stderrText", "detail"]) {
      const value = obj[key];
      if (typeof value === "string" && value.trim()) text += ` ${value}`;
    }
    if (!text && typeof obj.exitCode === "number") text = `exit:${obj.exitCode}`;
    if (!text) text = JSON.stringify(obj);
  } else if (outputJson.trim()) {
    text = outputJson;
  }
  const cleaned = redact(text).replace(/\s+/g, " ").trim();
  const basis = cleaned || `tool:${tool}`;
  return sha1(basis).slice(0, 12);
}

const SCOPE_RULE =
  "desvio = caminho observado fora do escopo declarado (plan.scope + step.module_paths + step.files_json) " +
  "ou snapshot vinculado a plano diferente do plano ativo";

function observerMeta(): ProjetoHObserverMeta {
  return {
    name: PROJETO_H_OBSERVER_NAME,
    version: PROJETO_H_OBSERVER_VERSION,
    mode: "observation",
    authority: "none",
    readOnly: true,
    applied: false,
    writeCapable: false,
    canChangeFocus: false,
    canChangePlan: false,
    note: "Observador consultivo somente leitura; nunca executa ações nem altera estado oficial.",
  };
}

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

/**
 * Constrói uma observação consultiva do Projeto H para o projeto.
 * Somente SELECTs; nenhuma mutação de estado, foco, plano, tarefa ou permissão.
 */
export function buildProjetoHObservation(
  store: Store,
  config: Config,
  input: ProjetoHObserverInput,
): ProjetoHObservation {
  const projectID = String(input.projectID ?? "").trim();
  if (!projectID) throw new Error("projectID_obrigatorio");

  const generatedAt =
    typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? Math.floor(input.nowMs) : Date.now();
  const days = clampInt(input.days ?? 30, 1, 365);
  const sinceMs =
    typeof input.sinceMs === "number" && Number.isFinite(input.sinceMs)
      ? Math.max(0, Math.floor(input.sinceMs))
      : generatedAt - days * 24 * 60 * 60 * 1000;
  const sessionID = typeof input.sessionID === "string" && input.sessionID.trim() ? input.sessionID.trim() : undefined;
  const agent = typeof input.agent === "string" && input.agent.trim() ? input.agent.trim() : undefined;

  const projectExists = Boolean(store.get("SELECT 1 AS n FROM projects WHERE id = ?", [projectID]));

  // -------------------------------------------------------------------------
  // SELECTs base (janela + escopo opcional de sessão/agente)
  // -------------------------------------------------------------------------
  const stateClauses = ["project_id = ?"];
  const stateParams: Array<string | number> = [projectID];
  if (sessionID) {
    stateClauses.push("session_id = ?");
    stateParams.push(sessionID);
  }
  if (agent) {
    stateClauses.push("agent = ?");
    stateParams.push(agent);
  }
  const stateRows = store.all<AttentionStateRow>(
    `SELECT session_id, agent, state, active_work_id, active_progress, exploration_count, reassess_without_progress,
            last_progress_at, last_decision_at, updated_at
       FROM attention_states WHERE ${stateClauses.join(" AND ")} ORDER BY session_id ASC, agent ASC LIMIT 200`,
    stateParams,
  );

  const decisionClauses = ["project_id = ?", "created_at >= ?"];
  const decisionParams: Array<string | number> = [projectID, sinceMs];
  if (sessionID) {
    decisionClauses.push("session_id = ?");
    decisionParams.push(sessionID);
  }
  if (agent) {
    decisionClauses.push("agent = ?");
    decisionParams.push(agent);
  }
  const decisions = store.all<AttentionDecisionRow>(
    `SELECT id, session_id, agent, action, from_state, to_state, from_work_id, to_work_id, progress_delta, meta_json, created_at
       FROM attention_decisions WHERE ${decisionClauses.join(" AND ")}
      ORDER BY created_at ASC, rowid ASC LIMIT 5000`,
    decisionParams,
  );

  const snapshotClauses = ["project_id = ?"];
  const snapshotParams: Array<string | number> = [projectID];
  if (sessionID) {
    snapshotClauses.push("(session_id = ? OR session_id = '')");
    snapshotParams.push(sessionID);
  }
  if (agent) {
    snapshotClauses.push("(agent = ? OR agent = '')");
    snapshotParams.push(agent);
  }
  const snapshotRows = store.all<SnapshotRow>(
    `SELECT id, session_id, agent, plan_id, step_id, work_id, status, freshness, files_json, discoveries_json,
            hypotheses_json, updated_at
       FROM task_snapshots WHERE ${snapshotClauses.join(" AND ")}
      ORDER BY updated_at DESC, id ASC LIMIT 500`,
    snapshotParams,
  );

  const attemptClauses = ["project_id = ?", "started_at >= ?"];
  const attemptParams: Array<string | number> = [projectID, sinceMs];
  if (sessionID) {
    attemptClauses.push("session_id = ?");
    attemptParams.push(sessionID);
  }
  const attempts = store.all<AttemptRow>(
    `SELECT id, plan_id, step_id, session_id, attempt, status, summary, result_json, started_at, finished_at
       FROM plan_step_attempts WHERE ${attemptClauses.join(" AND ")}
      ORDER BY started_at ASC, rowid ASC LIMIT 2000`,
    attemptParams,
  );

  const evidenceClauses = ["project_id = ?", "created_at >= ?"];
  const evidenceParams: Array<string | number> = [projectID, sinceMs];
  if (sessionID) {
    evidenceClauses.push("session_id = ?");
    evidenceParams.push(sessionID);
  }
  const evidenceRows = store.all<ToolEvidenceRow>(
    `SELECT id, session_id, tool, status, input_json, output_json, commit_sha, created_at
       FROM tool_evidence WHERE ${evidenceClauses.join(" AND ")}
      ORDER BY created_at ASC, rowid ASC LIMIT 5000`,
    evidenceParams,
  );

  const verifiedStepRows = store.all<VerifiedStepRow>(
    `SELECT s.id, s.plan_id, s.title, s.status, s.done_when, s.result_json, s.commit_sha, s.updated_at
       FROM plan_steps s JOIN plans p ON p.id = s.plan_id AND p.project_id = s.project_id
      WHERE s.project_id = ? AND s.status = 'concluida' AND s.updated_at >= ?
      ORDER BY s.updated_at ASC, s.id ASC LIMIT 500`,
    [projectID, sinceMs],
  );

  const runRows = store.all<PlanRunRow>(
    `SELECT id, plan_id, state, current_step_id, no_progress_cycles, last_progress_at, updated_at
       FROM plan_runs WHERE project_id = ? ORDER BY updated_at DESC, id ASC LIMIT 100`,
    [projectID],
  );

  const pendingSignals = listAttentionSignals(store, projectID, {
    status: "pendente",
    ...(sessionID ? { sessionID } : {}),
    ...(agent ? { agent } : {}),
    limit: 100,
  });

  const activePlan: PlanView | undefined = currentPlan(store, projectID);

  // -------------------------------------------------------------------------
  // Atenção (reaproveita métricas e calibração determinísticas do AFM)
  // -------------------------------------------------------------------------
  const attentionMetrics = getAttentionMetrics(store, config, {
    projectID,
    ...(sessionID ? { sessionID } : {}),
    ...(agent ? { agent } : {}),
    sinceMs,
  });
  const calibration = getAttentionCalibration(store, config, { projectID, minSamples: 2 });

  const snapshotCounts = { suspendido: 0, retomado: 0 };
  void snapshotCounts;
  const snapshotByStatus: Record<string, number> = {};
  const snapshotByFreshness: Record<string, number> = {};
  let staleSnapshots = 0;
  for (const row of snapshotRows) {
    snapshotByStatus[row.status] = (snapshotByStatus[row.status] ?? 0) + 1;
    const freshness = row.freshness || "nao_verificado";
    snapshotByFreshness[freshness] = (snapshotByFreshness[freshness] ?? 0) + 1;
    if (freshness === "desatualizado") staleSnapshots++;
  }

  const pendingByKind: Record<string, number> = {};
  const pendingBySeverity: Record<string, number> = {};
  const pendingSignalRefs: string[] = [];
  for (const signal of pendingSignals) {
    pendingByKind[signal.kind] = (pendingByKind[signal.kind] ?? 0) + 1;
    pendingBySeverity[signal.severity] = (pendingBySeverity[signal.severity] ?? 0) + 1;
    pendingSignalRefs.push(`attention_signal:${signal.id}`);
  }

  const attentionSignal = {
    metrics: {
      decisions: attentionMetrics.decisions,
      focusPeriods: attentionMetrics.focusPeriods,
      switches: attentionMetrics.switches,
      switchesWithoutProgress: attentionMetrics.switchesWithoutProgress,
      suspensions: attentionMetrics.suspensions,
      resumes: attentionMetrics.resumes,
      successfulResumes: attentionMetrics.successfulResumes,
      staleResumes: attentionMetrics.staleResumes,
      tasksWaiting: attentionMetrics.tasksWaiting,
      verifiedProgress: attentionMetrics.verifiedProgress,
      criticalInterruptions: attentionMetrics.criticalInterruptions,
      explorationsConsumed: attentionMetrics.explorationsConsumed,
      peripheralSignals: attentionMetrics.peripheralSignals,
      transitionFailures: attentionMetrics.transitionFailures,
      agingPerCycle: attentionMetrics.agingPerCycle,
    },
    calibration: {
      metrics: calibration.metrics,
      suggestions: calibration.suggestions,
      advice: calibration.advice,
      applied: false as const,
    },
    states: stateRows.map((row) => ({
      sessionID: sanitizeText(row.session_id, 80),
      agent: sanitizeText(row.agent, 80),
      state: row.state,
      activeWorkID: row.active_work_id ? sanitizeText(row.active_work_id, 120) : null,
      activeProgress: row.active_progress,
      explorationCount: row.exploration_count,
      reassessWithoutProgress: row.reassess_without_progress,
      lastProgressAt: row.last_progress_at,
      lastDecisionAt: row.last_decision_at,
      updatedAt: row.updated_at,
    })),
    snapshots: {
      total: snapshotRows.length,
      suspended: snapshotByStatus.suspenso ?? 0,
      resumed: snapshotByStatus.retomado ?? 0,
      stale: staleSnapshots,
      byStatus: snapshotByStatus,
      byFreshness: snapshotByFreshness,
      staleRefs: snapshotRows
        .filter((row) => (row.freshness || "nao_verificado") === "desatualizado")
        .slice(0, 20)
        .map((row) => `task_snapshot:${row.id}`),
    },
    pendingSignals: {
      total: pendingSignals.length,
      byKind: pendingByKind,
      bySeverity: pendingBySeverity,
      refs: pendingSignalRefs.slice(0, 20),
    },
  };

  // -------------------------------------------------------------------------
  // Progresso: investigativo × operacional × verificável
  // -------------------------------------------------------------------------
  const investigativeRefs: string[] = [];
  const investigativeSignals: string[] = [];

  for (const decision of decisions) {
    if (decision.action === "explore" || decision.action === "observe") {
      const ref = `attention_decision:${decision.id}`;
      investigativeSignals.push(ref);
      investigativeRefs.push(ref);
    }
  }
  for (const row of evidenceRows) {
    if (!INVESTIGATIVE_TOOL_RE.test(row.tool)) continue;
    const ref = `tool_evidence:${row.id}`;
    investigativeSignals.push(`tool:${row.tool}`);
    investigativeRefs.push(ref);
  }
  for (const snap of snapshotRows) {
    const discoveries = parseJsonStringArray(snap.discoveries_json);
    const hypotheses = parseJsonStringArray(snap.hypotheses_json);
    if (discoveries.length > 0 || hypotheses.length > 0) {
      const ref = `task_snapshot:${snap.id}`;
      investigativeSignals.push(ref);
      investigativeRefs.push(ref);
    }
  }
  const retrievalClauses = ["project_id = ?", "created_at >= ?"];
  const retrievalParams: Array<string | number> = [projectID, sinceMs];
  if (sessionID) {
    retrievalClauses.push("session_id = ?");
    retrievalParams.push(sessionID);
  }
  const retrievalRows = store.all<{ id: string }>(
    `SELECT id FROM retrieval_usage WHERE ${retrievalClauses.join(" AND ")} ORDER BY created_at ASC, id ASC LIMIT 500`,
    retrievalParams,
  );
  for (const row of retrievalRows) {
    const ref = `retrieval_usage:${row.id}`;
    investigativeSignals.push(ref);
    investigativeRefs.push(ref);
  }

  const operationalRefs: string[] = [];
  let operationalToolEvents = 0;
  for (const row of evidenceRows) {
    if (INVESTIGATIVE_TOOL_RE.test(row.tool)) continue;
    operationalToolEvents++;
    if (operationalRefs.length < 200) operationalRefs.push(`tool_evidence:${row.id}`);
  }
  for (const attempt of attempts) {
    if (operationalRefs.length < 400) operationalRefs.push(`plan_attempt:${attempt.id}`);
  }
  const operationalCount = operationalToolEvents + attempts.length;

  const toolEvidenceStatus = new Map<string, string>();
  for (const row of evidenceRows) toolEvidenceStatus.set(row.id, row.status);

  const completedAttemptByStep = new Map<string, AttemptRow>();
  for (const attempt of attempts) {
    if (attempt.status !== "completed") continue;
    const key = `${attempt.plan_id}:${attempt.step_id}`;
    completedAttemptByStep.set(key, attempt);
  }

  const verifiedSteps: VerifiedStepProgress[] = [];
  const verifiedRefs: string[] = [];
  for (const step of verifiedStepRows) {
    const criteria = parseStoredCriteria(step.done_when ?? "[]");
    const latestAttempt = completedAttemptByStep.get(`${step.plan_id}:${step.id}`);
    const result =
      parseJsonObject(step.result_json) ??
      parseJsonObject(latestAttempt?.result_json ?? null) ??
      null;
    if (!result) continue;

    // Critérios de aceite: quando existem, todos os obrigatórios precisam estar
    // comprovadamente ok no resultado (não basta auto-declaração de conclusão).
    const criteriaResults = Array.isArray(result.criteria)
      ? (result.criteria as Array<Record<string, unknown>>)
      : [];
    if (criteria.length > 0) {
      const required = criteria.filter((criterion) => criterion.required !== false);
      const okIDs = new Set(
        criteriaResults
          .filter((item) => item && typeof item === "object" && item.ok === true && typeof item.id === "string")
          .map((item) => item.id as string),
      );
      if (required.some((criterion) => !okIDs.has(criterion.id))) continue;
    }

    const rawRefs: string[] = [];
    if (Array.isArray(result.verifiedBy)) {
      for (const item of result.verifiedBy) if (typeof item === "string") rawRefs.push(item);
    }
    for (const item of criteriaResults) {
      if (!item || typeof item !== "object") continue;
      if (Array.isArray(item.verifiedBy)) {
        for (const ref of item.verifiedBy) if (typeof ref === "string") rawRefs.push(ref);
      }
    }
    const resultCommit = typeof result.commitSha === "string" ? result.commitSha.trim() : "";
    const stepCommit = (step.commit_sha ?? "").trim();

    const validatedRefs: string[] = [];
    for (const ref of rawRefs) {
      if (ref.startsWith("tool_evidence:")) {
        const id = ref.slice("tool_evidence:".length);
        if (!id || id.length > 160) continue;
        const row = store.get<{ status: string }>(
          "SELECT status FROM tool_evidence WHERE id = ? AND project_id = ?",
          [id, projectID],
        );
        if (row && row.status === "completed") validatedRefs.push(`tool_evidence:${id}`);
        continue;
      }
      if (ref.startsWith("git_commit:")) {
        const sha = ref.slice("git_commit:".length).trim();
        if (!/^[0-9a-fA-F]{7,40}$/.test(sha)) continue;
        const official = stepCommit || resultCommit;
        if (!official) continue;
        if (official.toLowerCase().startsWith(sha.toLowerCase()) || sha.toLowerCase().startsWith(official.toLowerCase())) {
          validatedRefs.push(`git_commit:${sha.toLowerCase()}`);
        }
        continue;
      }
      // `manual:`, `file:`, `file_content:`, `slots:` e texto livre NÃO são
      // aceitos como evidência empírica primária do observador.
    }

    if (validatedRefs.length === 0) continue;
    const uniqueVerified = uniqueSorted(validatedRefs);
    const stepRefs = [`plan_step:${step.id}`, ...criteria.map((c) => `criterion:${step.id}:${c.id}`), ...uniqueVerified];
    verifiedSteps.push({
      stepID: step.id,
      planID: step.plan_id,
      title: sanitizeText(step.title, 120),
      criteria: criteria.map((criterion) => criterion.id),
      evidenceRefs: stepRefs,
      verifiedBy: uniqueVerified,
      verifiedAt: step.updated_at,
    });
    for (const ref of stepRefs) verifiedRefs.push(ref);
  }
  const uniqueVerifiedRefs = uniqueSorted(verifiedRefs);
  const verifiableCount = verifiedSteps.length;

  const progressSignal = {
    investigative: {
      count: investigativeSignals.length,
      signals: investigativeSignals.slice(0, 100),
      evidenceRefs: uniqueSorted(investigativeRefs).slice(0, 200),
      note: "Exploração/leitura, decisões observe/explore, descobertas/hipóteses em snapshots e uso de recuperação.",
    },
    operational: {
      count: operationalCount,
      toolEvents: operationalToolEvents,
      attemptsStarted: attempts.length,
      evidenceRefs: operationalRefs,
      note: "Atividade operacional (execuções/edições/tentativas) não equivale a progresso verificado.",
    },
    verifiable: {
      count: verifiableCount,
      steps: verifiedSteps,
      evidenceRefs: uniqueVerifiedRefs,
      note: "Progresso verificável exige etapa concluída com critérios atendidos e evidência empírica existente (tool_evidence/git_commit oficial).",
    },
    classification:
      "investigativo (exploração/descoberta) ≠ operacional (execução/edição/tentativa) ≠ verificável (critérios atendidos + evidência confirmada).",
  };

  // -------------------------------------------------------------------------
  // Trabalho/planos
  // -------------------------------------------------------------------------
  const activeRun = activePlan ? runRows.find((row) => row.plan_id === activePlan.id) ?? null : null;
  const maxNoProgressCycles = runRows.reduce((max, row) => Math.max(max, row.no_progress_cycles ?? 0), 0);
  const stepCounts = { total: 0, pendente: 0, fazendo: 0, bloqueada: 0, concluida: 0 };
  const blockedStepRefs: string[] = [];
  if (activePlan) {
    for (const step of activePlan.steps) {
      stepCounts.total++;
      if (step.status === "pendente") stepCounts.pendente++;
      else if (step.status === "fazendo") stepCounts.fazendo++;
      else if (step.status === "bloqueada") {
        stepCounts.bloqueada++;
        blockedStepRefs.push(`plan_step:${step.id}`);
      } else if (step.status === "concluida") stepCounts.concluida++;
    }
  }
  const blockedRunRefs = runRows.filter((row) => row.state === "blocked").map((row) => `plan_run:${row.id}`);

  const workSignal = {
    activePlan: activePlan
      ? {
          id: activePlan.id,
          title: sanitizeText(activePlan.title, 120),
          status: activePlan.status,
          currentStepID: activePlan.currentStepID,
          steps: stepCounts,
          run: activeRun
            ? {
                id: activeRun.id,
                state: activeRun.state,
                noProgressCycles: activeRun.no_progress_cycles,
                currentStepID: activeRun.current_step_id,
                updatedAt: activeRun.updated_at,
              }
            : null,
        }
      : null,
    planCount: store.get<{ n: number }>("SELECT COUNT(*) AS n FROM plans WHERE project_id = ?", [projectID])?.n ?? 0,
    runs: {
      total: runRows.length,
      blocked: runRows.filter((row) => row.state === "blocked").length,
      completed: runRows.filter((row) => row.state === "completed").length,
      maxNoProgressCycles,
    },
    blockedSteps: blockedStepRefs,
    blockedRuns: blockedRunRefs,
  };

  // -------------------------------------------------------------------------
  // Estagnação real (atividade sem progresso verificável)
  // -------------------------------------------------------------------------
  const noProgressCycles = activeRun?.no_progress_cycles ?? maxNoProgressCycles;
  const reconsiderWithoutProgress = decisions.filter(
    (row) => row.action === "reconsider" && (row.progress_delta ?? 0) < 0.05,
  );
  const activityObserved =
    attempts.length > 0 || operationalToolEvents > 0 || decisions.length > 0 || evidenceRows.length > 0;
  const noVerifiableProgress = verifiableCount === 0;
  const stagnantByRun = noProgressCycles >= OBSERVER_STAGNATION_MIN_CYCLES;
  const stagnantByAttempts = attempts.length >= OBSERVER_STAGNATION_MIN_ATTEMPTS;
  const stagnantByReconsider = reconsiderWithoutProgress.length >= OBSERVER_STAGNATION_MIN_RECONSIDER;
  const stagnant =
    activityObserved && noVerifiableProgress && (stagnantByRun || stagnantByAttempts || stagnantByReconsider);

  const stagnationRefs: string[] = [];
  if (activeRun) stagnationRefs.push(`plan_run:${activeRun.id}`);
  else if (stagnantByRun) {
    const topRun = runRows.find((row) => row.no_progress_cycles >= OBSERVER_STAGNATION_MIN_CYCLES);
    if (topRun) stagnationRefs.push(`plan_run:${topRun.id}`);
  }
  for (const attempt of attempts.slice(0, 10)) stagnationRefs.push(`plan_attempt:${attempt.id}`);
  for (const decision of reconsiderWithoutProgress.slice(0, 10)) {
    stagnationRefs.push(`attention_decision:${decision.id}`);
  }

  let stagnationReason = "sem atividade observada no período (inatividade não é estagnação)";
  if (!activityObserved) {
    stagnationReason = "sem atividade observada no período (inatividade não é estagnação)";
  } else if (stagnant) {
    stagnationReason = `atividade observada sem progresso verificável (${attempts.length} tentativa(s), ${noProgressCycles} ciclo(s) sem progresso, ${reconsiderWithoutProgress.length} reavaliação(ões) sem progresso)`;
  } else if (!noVerifiableProgress) {
    stagnationReason = `há progresso verificável no período (${verifiableCount} etapa(s) com evidência empírica)`;
  } else {
    stagnationReason = "atividade observada abaixo dos limites de estagnação (ciclos/tentativas insuficientes)";
  }

  const stagnationSignal = {
    stagnant,
    noVerifiableProgress,
    activityObserved,
    noProgressCycles,
    attemptsInWindow: attempts.length,
    reason: stagnationReason,
    evidenceRefs: stagnant ? uniqueSorted(stagnationRefs) : [],
  };

  // -------------------------------------------------------------------------
  // Repetição improdutiva
  // -------------------------------------------------------------------------
  const failedByStep = new Map<string, AttemptRow[]>();
  for (const attempt of attempts) {
    if (attempt.status !== "failed") continue;
    const key = `${attempt.plan_id}:${attempt.step_id}`;
    const list = failedByStep.get(key) ?? [];
    list.push(attempt);
    failedByStep.set(key, list);
  }
  const failedAttemptsByStep = [...failedByStep.entries()]
    .filter(([, list]) => list.length >= OBSERVER_REPETITION_FAILED_MIN)
    .map(([key, list]) => {
      const [planID, stepID] = key.split(":");
      const attemptIDs = list.map((attempt) => attempt.id);
      return {
        planID: planID ?? "",
        stepID: stepID ?? "",
        failed: list.length,
        attemptIDs,
        evidenceRefs: attemptIDs.map((id) => `plan_attempt:${id}`),
      };
    })
    .sort((a, b) => b.failed - a.failed || a.planID.localeCompare(b.planID) || a.stepID.localeCompare(b.stepID));

  const errorGroups = new Map<string, { tool: string; ids: string[] }>();
  for (const row of evidenceRows) {
    if (row.status !== "error") continue;
    const hash = errorSignature(row.output_json, row.tool);
    if (!hash) continue;
    const group = errorGroups.get(hash) ?? { tool: sanitizeText(row.tool, 60), ids: [] };
    group.ids.push(row.id);
    errorGroups.set(hash, group);
  }
  const repeatedErrors = [...errorGroups.entries()]
    .filter(([, group]) => group.ids.length >= OBSERVER_REPETITION_ERROR_MIN)
    .map(([errorHash, group]) => ({
      errorHash,
      tool: group.tool,
      count: group.ids.length,
      evidenceRefs: group.ids.slice(0, 20).map((id) => `tool_evidence:${id}`),
    }))
    .sort((a, b) => b.count - a.count || a.errorHash.localeCompare(b.errorHash));

  const switchDecisions = decisions.filter((row) => row.action === "switch");
  const thrashDecisionIDs = switchDecisions.slice(0, 20).map((row) => row.id);
  const switchesWithoutProgress = attentionMetrics.switchesWithoutProgress;
  const thrashUnproductive =
    switchesWithoutProgress >= OBSERVER_THRASH_SWITCHES_MIN ||
    (switchDecisions.length >= 3 && verifiableCount === 0);
  const thrash = {
    unproductive: thrashUnproductive,
    switches: switchDecisions.length,
    switchesWithoutProgress,
    decisionIDs: thrashDecisionIDs,
    evidenceRefs: thrashDecisionIDs.map((id) => `attention_decision:${id}`),
  };

  const repetitionSignal = {
    unproductive: failedAttemptsByStep.length > 0 || repeatedErrors.length > 0 || thrash.unproductive,
    failedAttemptsByStep,
    repeatedErrors,
    thrash,
  };

  // -------------------------------------------------------------------------
  // Recursos (tokens, custo, latência, ferramentas, auxiliares)
  // -------------------------------------------------------------------------
  const modelClauses = ["project_id = ?", "ts >= ?"];
  const modelParams: Array<string | number> = [projectID, sinceMs];
  if (sessionID) {
    modelClauses.push("session_id = ?");
    modelParams.push(sessionID);
  }
  const modelByKind = store.all<{
    kind: string;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cacheRead: number;
    costUsd: number;
    avgLatencyMs: number;
  }>(
    `SELECT kind, COUNT(*) AS calls, COALESCE(SUM(input_tokens), 0) AS inputTokens,
            COALESCE(SUM(output_tokens), 0) AS outputTokens, COALESCE(SUM(reasoning_tokens), 0) AS reasoningTokens,
            COALESCE(SUM(cache_read), 0) AS cacheRead, COALESCE(SUM(cost_usd), 0) AS costUsd,
            COALESCE(AVG(latency_ms), 0) AS avgLatencyMs
       FROM model_calls WHERE ${modelClauses.join(" AND ")} GROUP BY kind ORDER BY kind ASC`,
    modelParams,
  );

  let totalCalls = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let totalReasoning = 0;
  let totalCacheRead = 0;
  let totalCost = 0;
  let latencyWeighted = 0;
  const byKind: Record<
    string,
    { calls: number; inputTokens: number; outputTokens: number; costUsd: number; avgLatencyMs: number }
  > = {};
  for (const row of modelByKind) {
    totalCalls += row.calls;
    totalInput += row.inputTokens;
    totalOutput += row.outputTokens;
    totalReasoning += row.reasoningTokens;
    totalCacheRead += row.cacheRead;
    totalCost += row.costUsd;
    latencyWeighted += row.avgLatencyMs * row.calls;
    byKind[row.kind] = {
      calls: row.calls,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      costUsd: Number(row.costUsd.toFixed(6)),
      avgLatencyMs: Math.round(row.avgLatencyMs),
    };
  }
  const avgLatencyMs = totalCalls > 0 ? Math.round(latencyWeighted / totalCalls) : 0;

  const dayStart = (() => {
    const day = new Date(generatedAt);
    day.setUTCHours(0, 0, 0, 0);
    return day.getTime();
  })();
  const dayEnd = dayStart + 24 * 60 * 60 * 1000;
  const auxDay = store.get<{ calls: number; tokens: number }>(
    `SELECT COUNT(*) AS calls, COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens
       FROM model_calls WHERE kind = 'aux' AND ts >= ? AND ts < ?`,
    [dayStart, dayEnd],
  ) ?? { calls: 0, tokens: 0 };
  const tokenLimit = Math.max(0, config.llm.maxAuxTokensPerDay ?? 0);
  const callLimit = Math.max(0, config.llm.maxAuxCallsPerDay ?? 0);
  const tokenRatio = tokenLimit > 0 ? Number((auxDay.tokens / tokenLimit).toFixed(3)) : 0;
  const callRatio = callLimit > 0 ? Number((auxDay.calls / callLimit).toFixed(3)) : 0;
  const auxExceeded =
    (tokenLimit > 0 && auxDay.tokens >= tokenLimit) || (callLimit > 0 && auxDay.calls >= callLimit);
  const auxWarn =
    auxExceeded ||
    (tokenLimit > 0 && tokenRatio >= OBSERVER_AUX_BUDGET_WARN_RATIO) ||
    (callLimit > 0 && callRatio >= OBSERVER_AUX_BUDGET_WARN_RATIO);
  const auxCallRows = store.all<{ id: string }>(
    `SELECT id FROM model_calls WHERE kind = 'aux' AND ts >= ? AND ts < ? ORDER BY ts DESC, id ASC LIMIT 10`,
    [dayStart, dayEnd],
  );
  const recentModelRows = store.all<{ id: string }>(
    `SELECT id FROM model_calls WHERE ${modelClauses.join(" AND ")} ORDER BY ts DESC, id ASC LIMIT 10`,
    modelParams,
  );

  const toolByTool = new Map<string, number>();
  let toolCompleted = 0;
  let toolErrors = 0;
  for (const row of evidenceRows) {
    toolByTool.set(row.tool, (toolByTool.get(row.tool) ?? 0) + 1);
    if (row.status === "completed") toolCompleted++;
    if (row.status === "error") toolErrors++;
  }
  const toolsByCalls = [...toolByTool.entries()]
    .map(([tool, calls]) => ({ tool: sanitizeText(tool, 60), calls }))
    .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool))
    .slice(0, 10);

  const resourcesSignal = {
    tokens: {
      input: totalInput,
      output: totalOutput,
      reasoning: totalReasoning,
      cacheRead: totalCacheRead,
      total: totalInput + totalOutput + totalReasoning,
    },
    costUsd: Number(totalCost.toFixed(6)),
    calls: totalCalls,
    avgLatencyMs,
    byKind,
    auxBudget: {
      dayTokens: auxDay.tokens,
      dayCalls: auxDay.calls,
      tokenLimit,
      callLimit,
      tokenRatio,
      callRatio,
      exceeded: auxExceeded,
      warn: auxWarn,
    },
    tools: {
      total: evidenceRows.length,
      completed: toolCompleted,
      errors: toolErrors,
      errorRate: evidenceRows.length > 0 ? Number((toolErrors / evidenceRows.length).toFixed(3)) : 0,
      byTool: toolsByCalls,
    },
    retrievalUsage: retrievalRows.length,
    evidenceRefs: uniqueSorted(recentModelRows.map((row) => `model_call:${row.id}`)),
  };

  // -------------------------------------------------------------------------
  // Desvio de objetivo/escopo (determinístico e documentado)
  // -------------------------------------------------------------------------
  const declaredFiles: string[] = [];
  const declaredModules: string[] = [];
  const declaredScopePaths: string[] = [];
  if (activePlan) {
    for (const step of activePlan.steps) {
      for (const file of step.files) {
        const normalized = normalizePath(file);
        if (normalized) declaredFiles.push(normalized);
      }
      for (const mod of step.modulePaths) {
        const normalized = normalizePath(mod);
        if (normalized) declaredModules.push(normalized);
      }
    }
    declaredScopePaths.push(...extractScopePaths(activePlan.scope ?? ""));
  }
  const declaredFilesOut = uniqueSorted(declaredFiles.map(sanitizePath));
  const declaredModulesOut = uniqueSorted(declaredModules.map(sanitizePath));
  const declaredScopePathsOut = uniqueSorted(declaredScopePaths.map(sanitizePath));
  const declaredMatchSet = uniqueSorted([...declaredFiles, ...declaredModules, ...declaredScopePaths]);

  const observedMap = new Map<string, Set<string>>();
  const addObserved = (rawPath: string, ref: string): void => {
    const normalized = normalizePath(rawPath);
    if (!normalized) return;
    const set = observedMap.get(normalized) ?? new Set<string>();
    set.add(ref);
    observedMap.set(normalized, set);
  };
  for (const row of evidenceRows) {
    for (const path of collectPathsFromEvidence(row.input_json)) addObserved(path, `tool_evidence:${row.id}`);
  }
  for (const snap of snapshotRows) {
    for (const file of parseJsonStringArray(snap.files_json)) addObserved(file, `task_snapshot:${snap.id}`);
  }
  for (const step of verifiedStepRows) {
    const result = parseJsonObject(step.result_json);
    if (!result) continue;
    const changed = result.filesChanged;
    if (!Array.isArray(changed)) continue;
    for (const file of changed) {
      if (typeof file === "string" && file.trim()) addObserved(file, `plan_step:${step.id}`);
    }
  }

  const observedPaths = [...observedMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, 100)
    .map(([path, refs]) => ({ path: sanitizePath(path), evidenceRefs: uniqueSorted([...refs]).slice(0, 5) }));

  const outOfScope =
    activePlan && declaredMatchSet.length > 0
      ? [...observedMap.entries()]
          .filter(([path]) => !declaredMatchSet.some((scopePath) => pathMatchesScope(path, scopePath)))
          .sort(([a], [b]) => a.localeCompare(b))
          .slice(0, 50)
          .map(([path, refs]) => ({ path: sanitizePath(path), evidenceRefs: uniqueSorted([...refs]).slice(0, 5) }))
      : [];

  const mismatchedSnapshots =
    activePlan
      ? snapshotRows
          .filter((row) => row.plan_id && row.plan_id !== activePlan.id)
          .slice(0, 20)
          .map((row) => ({
            id: row.id,
            planID: sanitizeText(row.plan_id, 120),
            activePlanID: activePlan.id,
            evidenceRefs: [`task_snapshot:${row.id}`],
          }))
      : [];

  const observedExists = observedMap.size > 0;
  const scopeEvaluated = Boolean(activePlan) && declaredMatchSet.length > 0 && observedExists;
  const scopeDeviated = outOfScope.length > 0 || mismatchedSnapshots.length > 0;
  const scopeRefs: string[] = [];
  if (activePlan) scopeRefs.push(`plan:${activePlan.id}`);
  for (const item of outOfScope) scopeRefs.push(...item.evidenceRefs);
  for (const item of mismatchedSnapshots) scopeRefs.push(...item.evidenceRefs);

  const scopeSignal = {
    plan: activePlan
      ? {
          id: activePlan.id,
          title: sanitizeText(activePlan.title, 120),
          goal: sanitizeText(activePlan.goal, 200),
          scope: sanitizeText(activePlan.scope, 200),
          acceptance: sanitizeText(activePlan.acceptance, 200),
          status: activePlan.status,
        }
      : null,
    declared: {
      files: declaredFilesOut.slice(0, 100),
      modules: declaredModulesOut.slice(0, 100),
      scopePaths: declaredScopePathsOut.slice(0, 100),
    },
    observedPaths,
    outOfScope,
    mismatchedSnapshots,
    evaluated: scopeEvaluated,
    deviated: scopeDeviated,
    rule: SCOPE_RULE,
    evidenceRefs: uniqueSorted(scopeRefs),
  };

  // -------------------------------------------------------------------------
  // Alertas e recomendações (somente com evidências reais)
  // -------------------------------------------------------------------------
  const alerts: ObserverAlert[] = [];
  const failedAtLimitEntries = failedAttemptsByStep.filter((entry) => entry.failed >= OBSERVER_STEP_ATTEMPT_LIMIT);

  if (stagnationSignal.stagnant && stagnationSignal.evidenceRefs.length > 0) {
    const atLimit = failedAtLimitEntries.length > 0;
    alerts.push({
      id: "stagnation",
      kind: "stagnation",
      severity: atLimit ? "high" : "warn",
      message: `Sem progresso verificável com atividade observada (${attempts.length} tentativa(s), ${noProgressCycles} ciclo(s) sem progresso).`,
      evidenceRefs: stagnationSignal.evidenceRefs,
      rationale:
        "Estagnação real exige atividade registrada (tentativas/ciclos/decisões) sem progresso verificável; inatividade isolada não gera alerta.",
      suggestedAction:
        "Reavaliar foco/estratégia e a etapa ativa; registrar evidência verificável ou replanejar antes de repetir tentativas.",
      ...(atLimit ? { stopReason: "estagnacao_com_tentativas_no_limite" } : {}),
    });
  }

  for (const entry of failedAttemptsByStep) {
    const atLimit = entry.failed >= OBSERVER_STEP_ATTEMPT_LIMIT;
    const stepRef = store.get("SELECT 1 AS n FROM plan_steps WHERE id = ? AND project_id = ?", [entry.stepID, projectID])
      ? [`plan_step:${entry.stepID}`]
      : [];
    alerts.push({
      id: `repetition:attempts:${entry.planID}:${entry.stepID}`,
      kind: "unproductive_repetition",
      severity: atLimit ? "high" : "warn",
      message: `Etapa ${entry.stepID} falhou ${entry.failed} vez(es)${atLimit ? ` (limite ${OBSERVER_STEP_ATTEMPT_LIMIT})` : ""}.`,
      evidenceRefs: uniqueSorted([...entry.evidenceRefs, ...stepRef]),
      rationale: "Falhas repetidas na mesma etapa caracterizam repetição improdutiva; tentativas são evidência registrada.",
      suggestedAction: atLimit
        ? "Parar de repetir a mesma tentativa: decompor a etapa ou revisar o plano antes de tentar novamente."
        : "Revisar a causa da falha antes de nova tentativa.",
      ...(atLimit ? { stopReason: "etapa_atingiu_limite_de_tentativas" } : {}),
    });
  }

  for (const error of repeatedErrors) {
    alerts.push({
      id: `repetition:error:${error.errorHash}`,
      kind: "repeated_error",
      severity: "warn",
      message: `Erro com assinatura ${error.errorHash} repetiu ${error.count} vez(es) (ferramenta ${error.tool}).`,
      evidenceRefs: error.evidenceRefs,
      rationale: "Assinatura normalizada e redigida do erro; o texto bruto não é exposto por privacidade.",
      suggestedAction: "Investigar a causa raiz do erro recorrente e registrar evidência da correção.",
    });
  }

  if (thrash.unproductive && thrash.evidenceRefs.length > 0) {
    alerts.push({
      id: "repetition:thrash",
      kind: "thrash",
      severity: "warn",
      message: `Trocas de foco improdutivas: ${switchesWithoutProgress} troca(s) sem progresso em ${thrash.switches} troca(s) registradas.`,
      evidenceRefs: thrash.evidenceRefs,
      rationale: "Alternância de foco sem progresso verificado entre as decisões de atenção.",
      suggestedAction: "Reavaliar prioridades e reduzir alternância; concluir ou suspender explicitamente o trabalho atual.",
    });
  }

  if (outOfScope.length > 0 && activePlan) {
    alerts.push({
      id: "scope:out_of_scope",
      kind: "scope_deviation",
      severity: "warn",
      message: `${outOfScope.length} caminho(s) observado(s) fora do escopo declarado do plano ativo.`,
      evidenceRefs: uniqueSorted([`plan:${activePlan.id}`, ...outOfScope.flatMap((item) => item.evidenceRefs)]),
      rationale: SCOPE_RULE,
      suggestedAction: "Confirmar com o responsável e revisar escopo/plano antes de prosseguir fora do escopo.",
    });
  }

  if (mismatchedSnapshots.length > 0 && activePlan) {
    alerts.push({
      id: "scope:plan_mismatch",
      kind: "scope_deviation",
      severity: "info",
      message: `${mismatchedSnapshots.length} snapshot(s) vinculado(s) a outro plano, diferente do plano ativo.`,
      evidenceRefs: uniqueSorted([`plan:${activePlan.id}`, ...mismatchedSnapshots.map((item) => `task_snapshot:${item.id}`)]),
      rationale: SCOPE_RULE,
      suggestedAction: "Verificar se snapshots antigos devem ser encerrados ou reavaliados antes de retomar.",
    });
  }

  const staleSnapshotRefs = snapshotRows
    .filter((row) => (row.freshness || "nao_verificado") === "desatualizado")
    .slice(0, 20)
    .map((row) => `task_snapshot:${row.id}`);
  if (staleSnapshotRefs.length > 0) {
    alerts.push({
      id: "attention:stale_snapshots",
      kind: "stale_evidence",
      severity: "warn",
      message: `${staleSnapshotRefs.length} snapshot(s) de tarefa com evidência desatualizada.`,
      evidenceRefs: staleSnapshotRefs,
      rationale: "Frescor registrado no Task Snapshot indica código/commit anterior ao atual.",
      suggestedAction: "Revalidar arquivos/evidências antes de retomar a tarefa suspensa.",
    });
  }

  const highSignals = pendingSignals.filter((signal) => signal.severity === "high");
  const warnSignals = pendingSignals.filter((signal) => signal.severity === "warn");
  if (highSignals.length > 0) {
    alerts.push({
      id: "attention:high_signals",
      kind: "attention_signal",
      severity: "high",
      message: `${highSignals.length} sinal(is) periférico(s) de severidade alta pendente(s).`,
      evidenceRefs: highSignals.slice(0, 20).map((signal) => `attention_signal:${signal.id}`),
      rationale: "Sinais periféricos pendentes registrados pelo AFM.",
      suggestedAction: "Revisar sinais com memory_focus signals e decidir reassess/suspend/resume explicitamente.",
    });
  } else if (warnSignals.length >= 2) {
    alerts.push({
      id: "attention:pending_signals",
      kind: "attention_signal",
      severity: "warn",
      message: `${warnSignals.length} sinal(is) periférico(s) de alerta pendente(s).`,
      evidenceRefs: warnSignals.slice(0, 20).map((signal) => `attention_signal:${signal.id}`),
      rationale: "Sinais periféricos pendentes registrados pelo AFM.",
      suggestedAction: "Revisar sinais antes de insistir no foco atual.",
    });
  }

  if (auxWarn && auxCallRows.length > 0) {
    alerts.push({
      id: "resources:aux_budget",
      kind: "resource_pressure",
      severity: auxExceeded ? "high" : "warn",
      message: `Orçamento auxiliar diário ${auxExceeded ? "excedido" : "próximo do limite"}: ${auxDay.tokens}/${tokenLimit} tokens e ${auxDay.calls}/${callLimit} chamadas.`,
      evidenceRefs: auxCallRows.map((row) => `model_call:${row.id}`),
      rationale: "Consumo diário de chamadas auxiliares comparado aos limites configurados.",
      suggestedAction: "Reduzir chamadas auxiliares e priorizar extração determinística antes de novo uso.",
      ...(auxExceeded ? { stopReason: "orcamento_auxiliar_excedido" } : {}),
    });
  }

  if (blockedStepRefs.length > 0 || blockedRunRefs.length > 0) {
    alerts.push({
      id: "work:blocked",
      kind: "blocked_work",
      severity: "high",
      message: `${blockedStepRefs.length} etapa(s) e ${blockedRunRefs.length} run(s) bloqueado(s).`,
      evidenceRefs: uniqueSorted([...blockedStepRefs, ...blockedRunRefs]),
      rationale: "Trabalho bloqueado registrado em plan_steps/plan_runs.",
      suggestedAction: "Replanejar a etapa bloqueada antes de continuar a execução.",
      stopReason: "trabalho_bloqueado",
    });
  }

  const severityOrder: Record<ObserverSeverity, number> = { high: 0, warn: 1, info: 2 };
  const sortAlerts = (list: ObserverAlert[]): ObserverAlert[] =>
    [...list].sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity] || a.id.localeCompare(b.id));
  const sortedAlerts = sortAlerts(alerts);

  // -------------------------------------------------------------------------
  // Razões auditáveis de continuar / parar / reavaliar
  // -------------------------------------------------------------------------
  const reasons: ProjetoHObservation["reasons"] = { continue: [], stop: [], reassess: [] };

  if (verifiableCount > 0 && uniqueVerifiedRefs.length > 0) {
    reasons.continue.push({
      id: "progress:verifiable",
      decision: "continue",
      reason: `Há ${verifiableCount} etapa(s) com progresso verificável no período (critérios atendidos + evidência empírica).`,
      evidenceRefs: uniqueVerifiedRefs,
    });
  }
  if (activePlan && !stagnationSignal.stagnant && blockedStepRefs.length === 0 && blockedRunRefs.length === 0) {
    const currentStep =
      activePlan.steps.find((step) => step.id === activePlan.currentStepID) ??
      activePlan.steps.find((step) => step.status === "fazendo") ??
      activePlan.steps.find((step) => step.status === "pendente");
    if (currentStep) {
      reasons.continue.push({
        id: "plan:active_step",
        decision: "continue",
        reason: "Plano ativo com etapa elegível sem bloqueio nem estagnação detectada.",
        evidenceRefs: [`plan:${activePlan.id}`, `plan_step:${currentStep.id}`],
      });
    }
  }

  for (const entry of failedAtLimitEntries) {
    const stepRef = store.get("SELECT 1 AS n FROM plan_steps WHERE id = ? AND project_id = ?", [entry.stepID, projectID])
      ? [`plan_step:${entry.stepID}`]
      : [];
    reasons.stop.push({
      id: `stop:attempts:${entry.planID}:${entry.stepID}`,
      decision: "stop",
      reason: `Etapa ${entry.stepID} atingiu o limite de ${OBSERVER_STEP_ATTEMPT_LIMIT} tentativas falhas.`,
      evidenceRefs: uniqueSorted([...entry.evidenceRefs, ...stepRef]),
    });
  }
  if (blockedStepRefs.length > 0 || blockedRunRefs.length > 0) {
    reasons.stop.push({
      id: "stop:blocked",
      decision: "stop",
      reason: "Há etapa(s) ou run(s) bloqueado(s) que exigem replanejamento.",
      evidenceRefs: uniqueSorted([...blockedStepRefs, ...blockedRunRefs]),
    });
  }
  if (stagnationSignal.stagnant && noProgressCycles >= OBSERVER_NO_PROGRESS_STOP_CYCLES && stagnationSignal.evidenceRefs.length > 0) {
    reasons.stop.push({
      id: "stop:stagnation_cycles",
      decision: "stop",
      reason: `Run atingiu ${noProgressCycles} ciclos sem progresso (limite ${OBSERVER_NO_PROGRESS_STOP_CYCLES}).`,
      evidenceRefs: stagnationSignal.evidenceRefs,
    });
  }

  if (stagnationSignal.stagnant && stagnationSignal.evidenceRefs.length > 0) {
    reasons.reassess.push({
      id: "reassess:stagnation",
      decision: "reassess",
      reason: stagnationReason,
      evidenceRefs: stagnationSignal.evidenceRefs,
    });
  }
  if (thrash.unproductive && thrash.evidenceRefs.length > 0) {
    reasons.reassess.push({
      id: "reassess:thrash",
      decision: "reassess",
      reason: "Alternância de foco sem progresso verificado.",
      evidenceRefs: thrash.evidenceRefs,
    });
  }
  for (const error of repeatedErrors) {
    reasons.reassess.push({
      id: `reassess:error:${error.errorHash}`,
      decision: "reassess",
      reason: `Erro recorrente (assinatura ${error.errorHash}, ${error.count}x).`,
      evidenceRefs: error.evidenceRefs,
    });
  }
  if (outOfScope.length > 0 && activePlan) {
    reasons.reassess.push({
      id: "reassess:scope_out_of_scope",
      decision: "reassess",
      reason: "Caminhos observados fora do escopo declarado do plano ativo.",
      evidenceRefs: uniqueSorted([`plan:${activePlan.id}`, ...outOfScope.flatMap((item) => item.evidenceRefs)]),
    });
  }
  if (mismatchedSnapshots.length > 0 && activePlan) {
    reasons.reassess.push({
      id: "reassess:scope_plan_mismatch",
      decision: "reassess",
      reason: "Snapshots vinculados a outro plano diferente do ativo.",
      evidenceRefs: uniqueSorted([`plan:${activePlan.id}`, ...mismatchedSnapshots.map((item) => `task_snapshot:${item.id}`)]),
    });
  }
  if (staleSnapshotRefs.length > 0) {
    reasons.reassess.push({
      id: "reassess:stale_snapshots",
      decision: "reassess",
      reason: "Snapshots com evidência desatualizada antes de retomar.",
      evidenceRefs: staleSnapshotRefs,
    });
  }
  if (highSignals.length > 0) {
    reasons.reassess.push({
      id: "reassess:high_signals",
      decision: "reassess",
      reason: "Sinais periféricos de severidade alta pendentes.",
      evidenceRefs: highSignals.slice(0, 20).map((signal) => `attention_signal:${signal.id}`),
    });
  }
  if (auxWarn && auxCallRows.length > 0) {
    reasons.reassess.push({
      id: "reassess:resources",
      decision: "reassess",
      reason: "Orçamento auxiliar próximo do limite ou excedido.",
      evidenceRefs: auxCallRows.map((row) => `model_call:${row.id}`),
    });
  }

  // Recomendações = alertas acionáveis + recomendações positivas rastreáveis.
  const recommendations: ObserverAlert[] = [...sortedAlerts];
  if (verifiableCount > 0 && uniqueVerifiedRefs.length > 0) {
    recommendations.push({
      id: "continue:verified_progress",
      kind: "continue",
      severity: "info",
      message: `Prosseguir com base em ${verifiableCount} etapa(s) com progresso verificável no período.`,
      evidenceRefs: uniqueVerifiedRefs,
      rationale:
        "Progresso verificável exige critérios de aceite atendidos e evidência empírica existente no banco; auto-declaração não conta.",
      suggestedAction: "Seguir para a próxima etapa mantendo evidências rastreáveis.",
    });
  }
  const sortedRecommendations = sortAlerts(recommendations);

  const highCount = sortedAlerts.filter((item) => item.severity === "high").length;
  const warnCount = sortedAlerts.filter((item) => item.severity === "warn").length;
  const infoCount = sortedAlerts.filter((item) => item.severity === "info").length;
  const summaryStatus: ProjetoHObservation["summary"]["status"] =
    highCount > 0
      ? "attention_required"
      : sortedAlerts.length > 0
        ? "attention"
        : !activityObserved && verifiableCount === 0 && !activePlan
          ? "no_data"
          : "ok";
  const verificationStatus: ProjetoHObservation["summary"]["verificationStatus"] =
    verifiableCount > 0 ? "verified" : activityObserved ? "activity_only" : "no_activity";

  const signals: ProjetoHObservation["signals"] = {
    work: workSignal,
    attention: attentionSignal,
    progress: progressSignal,
    stagnation: stagnationSignal,
    repetition: repetitionSignal,
    resources: resourcesSignal,
    scope: scopeSignal,
  };
  const observer = observerMeta();
  const summary: ProjetoHObservation["summary"] = {
    status: summaryStatus,
    verificationStatus,
    alerts: { total: sortedAlerts.length, high: highCount, warn: warnCount, info: infoCount },
    recommendations: sortedRecommendations.length,
  };

  const hashPayload = {
    observer,
    generatedAt,
    projectID,
    projectExists,
    window: { sinceMs, days },
    scope: { sessionID: sessionID ?? null, agent: agent ?? null },
    signals,
    alerts: sortedAlerts,
    recommendations: sortedRecommendations,
    reasons,
    summary,
  };
  const hash = sha1(JSON.stringify(hashPayload));
  const manifestID = `${PROJETO_H_OBSERVER_NAME}:${sha1(
    JSON.stringify({ projectID, hash, version: PROJETO_H_OBSERVER_VERSION }),
  ).slice(0, 24)}`;

  return {
    observer,
    generatedAt,
    projectID,
    projectExists,
    window: { sinceMs, days },
    scope: { sessionID: sessionID ?? null, agent: agent ?? null },
    hash,
    manifestID,
    signals,
    alerts: sortedAlerts,
    recommendations: sortedRecommendations,
    reasons,
    summary,
  };
}

/** Renderização textual sanitizada e limitada por orçamento de tokens. */
export function renderProjetoHObservationText(observation: ProjetoHObservation, tokensBudget = 260): string {
  const progress = observation.signals.progress;
  const attention = observation.signals.attention as {
    states?: Array<{ state?: string; agent?: string }>;
    snapshots?: { total?: number; stale?: number };
    pendingSignals?: { total?: number };
  };
  const resources = observation.signals.resources;
  const stagnation = observation.signals.stagnation;
  const repetition = observation.signals.repetition;
  const scope = observation.signals.scope;

  const lines: string[] = [];
  lines.push(`Projeto H (observação · autoridade nenhuma) · hash ${observation.hash.slice(0, 8)}`);
  lines.push(
    `Progresso: investigativo ${progress.investigative.count} · operacional ${progress.operational.count} · verificável ${progress.verifiable.count}`,
  );
  lines.push(
    `Atenção: ${attention.states?.length ?? 0} estado(s) · ${attention.pendingSignals?.total ?? 0} sinal(is) pendente(s) · ${attention.snapshots?.total ?? 0} snapshot(s)${attention.snapshots?.stale ? ` (${attention.snapshots.stale} stale)` : ""}`,
  );
  lines.push(
    `Estagnação: ${stagnation.stagnant ? "sim" : "não"} · repetição improdutiva: ${repetition.unproductive ? "sim" : "não"} · desvio de escopo: ${scope.deviated ? "sim" : "não"}`,
  );
  lines.push(
    `Recursos: ${resources.calls} chamada(s) · ${resources.tokens.total} tokens · $${resources.costUsd} · ferramentas ${resources.tools.total} (${resources.tools.errors} erro(s))`,
  );
  if (observation.alerts.length > 0) {
    lines.push("Alertas:");
    for (const alert of observation.alerts.slice(0, 5)) {
      lines.push(`- [${alert.severity}] ${alert.kind}: ${clip(alert.message, 160)}`);
    }
  } else {
    lines.push("Alertas: nenhum sinal com evidência.");
  }
  const maxChars = Math.max(160, tokensBudget * 4);
  let text = lines.join("\n");
  if (estimateTokens(text) > tokensBudget || text.length > maxChars) {
    const out: string[] = [];
    for (const line of lines) {
      const next = [...out, line].join("\n");
      if (out.length > 0 && (estimateTokens(next) > tokensBudget || next.length > maxChars)) break;
      out.push(line);
    }
    text = out.join("\n");
    if (text.length > maxChars) text = `${text.slice(0, maxChars - 1).trimEnd()}…`;
  }
  return text;
}
