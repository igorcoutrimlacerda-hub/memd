import type { Config } from "../config.ts";
import type { Store } from "../db.ts";
import { verifyStepAcceptance } from "./orchestration.ts";
import { recommendStrategies } from "./strategies.ts";
import { loadAttentionNeuralModel, predictNeuralAttention } from "./attention-neural.ts";
import { predictAttentionRL, updateAttentionRL } from "./attention-rl.ts";
import { gitInfo, gitWorkingTreeDirty, normalizeWs, now, randomId, redact, sha1, worktreeFingerprint, workspaceIdentity } from "../util.ts";

export type AttentionPersistedState = "OBSERVE" | "FOCUS" | "REASSESS" | "SUSPEND" | "EXPLORE";
export type AttentionState = AttentionPersistedState;
export const ATTENTION_PERSISTED_STATES: readonly AttentionPersistedState[] = [
  "OBSERVE",
  "FOCUS",
  "REASSESS",
  "SUSPEND",
  "EXPLORE",
];
const PERSISTED_STATES = new Set<string>(ATTENTION_PERSISTED_STATES);

export type AttentionAction =
  | "observe"
  | "select"
  | "switch"
  | "continue"
  | "reconsider"
  | "suspend"
  | "resume"
  | "explore"
  | "reconcile";

export const ATTENTION_TRANSITIONS: Record<
  AttentionAction,
  { from: readonly AttentionPersistedState[]; to: AttentionPersistedState; guards: string[] }
> = {
  observe: { from: ATTENTION_PERSISTED_STATES, to: "OBSERVE", guards: [] },
  select: {
    from: ATTENTION_PERSISTED_STATES,
    to: "FOCUS",
    guards: ["candidato_executavel", "histerese", "checkpoint_em_troca"],
  },
  switch: {
    from: ATTENTION_PERSISTED_STATES,
    to: "FOCUS",
    guards: ["candidato_executavel", "histerese", "checkpoint_obrigatorio", "limite_tarefas_suspensas"],
  },
  continue: { from: ["FOCUS"], to: "FOCUS", guards: ["progresso_verificado"] },
  reconsider: { from: ["FOCUS"], to: "REASSESS", guards: ["trabalho_ativo"] },
  suspend: {
    from: ATTENTION_PERSISTED_STATES,
    to: "SUSPEND",
    guards: ["trabalho_ativo", "checkpoint_obrigatorio", "limite_tarefas_suspensas"],
  },
  resume: {
    from: ATTENTION_PERSISTED_STATES,
    to: "FOCUS",
    guards: ["snapshot_suspenso", "trabalho_existente_elegivel"],
  },
  explore: { from: ATTENTION_PERSISTED_STATES, to: "EXPLORE", guards: ["orcamento_exploracao"] },
  reconcile: { from: ATTENTION_PERSISTED_STATES, to: "OBSERVE", guards: ["trabalho_ativo_invalido"] },
};

export function canTransition(from: string, action: AttentionAction): boolean {
  const transition = ATTENTION_TRANSITIONS[action];
  if (!transition) return false;
  const normalized = PERSISTED_STATES.has(from) ? (from as AttentionPersistedState) : "OBSERVE";
  return transition.from.includes(normalized);
}

export type WorkEligibility =
  | "executavel"
  | "aguardando_dependencia"
  | "bloqueado"
  | "requer_investigacao"
  | "suspenso"
  | "concluido"
  | "invalido";

export type Freshness = "atual" | "desatualizado" | "nao_verificado";

interface AttentionStateRow {
  project_id: string;
  session_id: string;
  agent: string;
  state: string;
  active_work_id: string | null;
  active_progress: number;
  exploration_count: number;
  reassess_without_progress: number;
  quick_tasks_streak: number;
  last_progress_at: number | null;
  last_decision_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface AttentionStateView {
  projectID: string;
  sessionID: string;
  agent: string;
  state: AttentionState;
  activeWorkID: string | null;
  activeProgress: number;
  explorationCount: number;
  reassessWithoutProgress: number;
  quickTasksStreak: number;
  lastProgressAt: number | null;
  lastDecisionAt: number | null;
  updatedAt: number;
}

export interface WorkCandidate {
  workID: string;
  kind: "plan_step" | "task";
  title: string;
  planID?: string;
  stepID?: string;
  taskID?: string;
  status: string;
  score: number;
  reason: string;
  critical: boolean;
  quick: boolean;
  eligibility: WorkEligibility;
  executable: boolean;
  /** Métrica determinística de envelhecimento (0..1), consumindo attention.agingPerCycle; não altera o score padrão. */
  aging: number;
  factors: {
    importance: number;
    urgency: number;
    impact: number;
    unblock: number;
    effort: number;
    progress: number;
    confidence: number;
    wait: number;
    switchCost: number;
    learning: number;
    neural: number;
  };
}

export interface TaskSnapshotView {
  id: string;
  projectID: string;
  sessionID: string;
  agent: string;
  workspaceID: string;
  planID: string;
  stepID: string;
  taskID: string;
  workID: string;
  title: string;
  status: string;
  progress: Record<string, unknown>;
  context: Record<string, unknown>;
  files: string[];
  discoveries: string[];
  hypotheses: string[];
  attempts: Array<Record<string, unknown>>;
  nextAction: string;
  pauseReason: string;
  resumeWhen: string[];
  sourceCommit: string;
  workFingerprint: string;
  freshness: Freshness;
  stale: boolean;
  hash: string;
  createdAt: number;
  updatedAt: number;
}

function ensureAttentionState(store: Store, projectID: string, sessionID: string, agent: string): AttentionStateRow {
  const sid = sessionID ?? "";
  const role = agent || "software-engineer";
  const existing = store.get<AttentionStateRow>(
    "SELECT * FROM attention_states WHERE project_id = ? AND session_id = ? AND agent = ?",
    [projectID, sid, role],
  );
  if (existing) return existing;
  const ts = now();
  store.run(
    `INSERT INTO attention_states(project_id, session_id, agent, state, active_work_id, active_progress, exploration_count,
       reassess_without_progress, quick_tasks_streak, last_progress_at, last_decision_at, created_at, updated_at)
     VALUES(?, ?, ?, 'OBSERVE', NULL, 0, 0, 0, 0, NULL, NULL, ?, ?)`,
    [projectID, sid, role, ts, ts],
  );
  return store.get<AttentionStateRow>(
    "SELECT * FROM attention_states WHERE project_id = ? AND session_id = ? AND agent = ?",
    [projectID, sid, role],
  )!;
}

function stateView(row: AttentionStateRow): AttentionStateView {
  return {
    projectID: row.project_id,
    sessionID: row.session_id,
    agent: row.agent,
    state: (PERSISTED_STATES.has(row.state) ? row.state : "OBSERVE") as AttentionState,
    activeWorkID: row.active_work_id,
    activeProgress: row.active_progress,
    explorationCount: row.exploration_count,
    reassessWithoutProgress: row.reassess_without_progress,
    quickTasksStreak: row.quick_tasks_streak,
    lastProgressAt: row.last_progress_at,
    lastDecisionAt: row.last_decision_at,
    updatedAt: row.updated_at,
  };
}

class AttentionGuardError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "AttentionGuardError";
  }
}

function failAttention(code: string): never {
  throw new AttentionGuardError(code);
}

function recordTransitionFailure(
  store: Store,
  input: {
    projectID: string;
    sessionID: string;
    agent: string;
    action: string;
    error: string;
    workID?: string | null;
  },
): void {
  try {
    const row = readAttentionState(store, input.projectID, input.sessionID, input.agent);
    store.run(
      `INSERT INTO attention_transition_failures(id, project_id, session_id, agent, action, from_state, work_id, error, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        randomId("afail"),
        input.projectID,
        input.sessionID,
        input.agent,
        input.action,
        row.state,
        input.workID ?? row.active_work_id ?? "",
        input.error,
        now(),
      ],
    );
  } catch {
    // observabilidade nunca deve derrubar a transição
  }
}

function readAttentionState(store: Store, projectID: string, sessionID: string, agent: string): AttentionStateRow {
  const sid = sessionID ?? "";
  const role = agent || "software-engineer";
  const existing = store.get<AttentionStateRow>(
    "SELECT * FROM attention_states WHERE project_id = ? AND session_id = ? AND agent = ?",
    [projectID, sid, role],
  );
  if (existing) return existing;
  const ts = now();
  return {
    project_id: projectID,
    session_id: sid,
    agent: role,
    state: "OBSERVE",
    active_work_id: null,
    active_progress: 0,
    exploration_count: 0,
    reassess_without_progress: 0,
    quick_tasks_streak: 0,
    last_progress_at: null,
    last_decision_at: null,
    created_at: ts,
    updated_at: ts,
  };
}

function suspendedWorkIDs(store: Store, projectID: string, sessionID: string, agent: string): Set<string> {
  return new Set(
    listTaskSnapshots(store, projectID, { status: "suspenso", sessionID, agent, limit: 100 }).map(
      (item) => item.workID,
    ),
  );
}

function classifyWork(
  store: Store,
  projectID: string,
  workID: string,
  suspendedSet: Set<string>,
): { exists: boolean; eligibility: WorkEligibility; executable: boolean } {
  if (workID.startsWith("step:")) {
    const [, planID, stepID] = workID.split(":");
    if (!planID || !stepID) return { exists: false, eligibility: "invalido", executable: false };
    const step = store.get<{
      id: string;
      plan_id: string;
      title: string;
      description: string | null;
      status: string;
      depends_on: string;
      acceptance: string | null;
    }>(
      `SELECT s.id, s.plan_id, s.title, s.description, s.status, s.depends_on, s.acceptance
         FROM plan_steps s JOIN plans p ON p.id = s.plan_id
        WHERE s.id = ? AND s.plan_id = ? AND s.project_id = ? AND p.project_id = ?`,
      [stepID, planID, projectID, projectID],
    );
    if (!step) return { exists: false, eligibility: "invalido", executable: false };
    if (suspendedSet.has(workID) || step.status === "suspensa" || step.status === "pausada") {
      return { exists: true, eligibility: "suspenso", executable: false };
    }
    if (step.status === "concluida") return { exists: true, eligibility: "concluido", executable: false };
    const text = `${step.title} ${step.description ?? ""} ${step.acceptance ?? ""}`;
    if (step.status === "bloqueada") {
      return {
        exists: true,
        eligibility: isCriticalText(text) ? "requer_investigacao" : "bloqueado",
        executable: false,
      };
    }
    if (step.status !== "pendente" && step.status !== "fazendo") {
      return { exists: true, eligibility: "invalido", executable: false };
    }
    const deps = parseList(step.depends_on);
    if (deps.length > 0) {
      const byID = new Map(
        store
          .all<{ id: string; status: string }>("SELECT id, status FROM plan_steps WHERE plan_id = ?", [planID])
          .map((row) => [row.id, row.status]),
      );
      if (deps.some((dep) => byID.get(dep) !== "concluida")) {
        return { exists: true, eligibility: "aguardando_dependencia", executable: false };
      }
    }
    return { exists: true, eligibility: "executavel", executable: true };
  }
  if (workID.startsWith("task:")) {
    const taskID = workID.slice("task:".length);
    if (!taskID) return { exists: false, eligibility: "invalido", executable: false };
    const task = store.get<{ id: string; title: string; detail: string | null; state: string }>(
      "SELECT id, title, detail, state FROM tasks WHERE id = ? AND project_id = ?",
      [taskID, projectID],
    );
    if (!task) return { exists: false, eligibility: "invalido", executable: false };
    if (suspendedSet.has(workID)) return { exists: true, eligibility: "suspenso", executable: false };
    if (task.state === "concluida") return { exists: true, eligibility: "concluido", executable: false };
    if (task.state !== "aberta") return { exists: true, eligibility: "invalido", executable: false };
    const text = `${task.title} ${task.detail ?? ""}`;
    const blocked = /\b(bloquead[ao]s?|blocker|impedid[ao]s?|travad[ao]s?|bloqueia)\b/i.test(text);
    if (blocked) {
      return {
        exists: true,
        eligibility: isCriticalText(text) ? "requer_investigacao" : "bloqueado",
        executable: false,
      };
    }
    return { exists: true, eligibility: "executavel", executable: true };
  }
  return { exists: false, eligibility: "invalido", executable: false };
}

function reconcileStateRow(store: Store, row: AttentionStateRow, ts: number): AttentionStateRow {
  let invalidWorkID: string | null = null;
  let reason = "";
  if (!PERSISTED_STATES.has(row.state)) reason = "estado_invalido";
  if (row.active_work_id) {
    const suspended = suspendedWorkIDs(store, row.project_id, row.session_id, row.agent);
    const info = classifyWork(store, row.project_id, row.active_work_id, suspended);
    if (!info.exists || info.eligibility === "concluido" || info.eligibility === "invalido") {
      invalidWorkID = row.active_work_id;
      reason = !info.exists
        ? "trabalho_ativo_inexistente"
        : `trabalho_ativo_${info.eligibility}`;
    }
  }
  if (!reason) return row;
  const exists = Boolean(
    store.get("SELECT 1 AS n FROM attention_states WHERE project_id = ? AND session_id = ? AND agent = ?", [
      row.project_id,
      row.session_id,
      row.agent,
    ]),
  );
  if (!exists) {
    return { ...row, state: "OBSERVE", active_work_id: null, active_progress: 0, reassess_without_progress: 0 };
  }
  store.run(
    `UPDATE attention_states SET state = 'OBSERVE', active_work_id = NULL, active_progress = 0,
       reassess_without_progress = 0, updated_at = ?, last_decision_at = ?
     WHERE project_id = ? AND session_id = ? AND agent = ?`,
    [ts, ts, row.project_id, row.session_id, row.agent],
  );
  recordDecision(store, {
    projectID: row.project_id,
    sessionID: row.session_id,
    agent: row.agent,
    fromState: row.state,
    toState: "OBSERVE",
    fromWorkID: invalidWorkID ?? row.active_work_id,
    action: "reconcile",
    reason,
    meta: { invalidWorkID, reason },
  });
  return store.get<AttentionStateRow>(
    "SELECT * FROM attention_states WHERE project_id = ? AND session_id = ? AND agent = ?",
    [row.project_id, row.session_id, row.agent],
  )!;
}

/** Reconciliação de leitura/boot: active_work_id inexistente/concluído/inválido volta a OBSERVE sem retomar nada. */
export function reconcileAttentionState(
  store: Store,
  input: { projectID?: string; sessionID?: string; agent?: string } = {},
): { reconciled: number; states: AttentionStateView[] } {
  return store.tx(() => {
    const clauses = ["1 = 1"];
    const params: Array<string | number> = [];
    if (input.projectID) {
      clauses.push("project_id = ?");
      params.push(input.projectID);
    }
    if (input.sessionID !== undefined) {
      clauses.push("session_id = ?");
      params.push(input.sessionID);
    }
    if (input.agent) {
      clauses.push("agent = ?");
      params.push(input.agent);
    }
    const rows = store.all<AttentionStateRow>(
      `SELECT * FROM attention_states WHERE ${clauses.join(" AND ")}`,
      params,
    );
    let reconciled = 0;
    const states: AttentionStateView[] = [];
    const ts = now();
    for (const row of rows) {
      const next = reconcileStateRow(store, row, ts);
      if (next.state !== row.state || (next.active_work_id ?? "") !== (row.active_work_id ?? "")) reconciled++;
      states.push(stateView(next));
    }
    return { reconciled, states };
  });
}

function parseList(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function parseJson(raw: string | null | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw ?? "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function normalizeWeight(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function isCriticalText(text: string): boolean {
  return /\b(critico|crítico|critical|urgente|urgencia|urgência|blocker|bloqueia)\b/i.test(text) || /perda de (dados|arquivos)/i.test(text);
}

function candidateScore(
  store: Store,
  config: Config,
  projectID: string,
  fields: {
    workID: string;
    kind: "plan_step" | "task";
    title: string;
    description: string;
    status: string;
    files: string[];
    unblocks: number;
    doneWhen: number;
    createdAt: number;
    activeWorkID: string | null;
    activeFiles: string[];
    role: string;
  },
): WorkCandidate {
  const w = config.attention?.weights;
  const weights = {
    importance: normalizeWeight(w?.importance, 1),
    urgency: normalizeWeight(w?.urgency, 0.8),
    impact: normalizeWeight(w?.impact, 0.7),
    unblock: normalizeWeight(w?.unblock, 0.8),
    effort: normalizeWeight(w?.effort, -0.4),
    progress: normalizeWeight(w?.progress, 0.6),
    confidence: normalizeWeight(w?.confidence, 0.6),
    wait: normalizeWeight(w?.wait, 0.5),
    switchCost: normalizeWeight(w?.switchCost, -0.7),
    learning: normalizeWeight(w?.learning, 0.4),
    neural: normalizeWeight(w?.neural, 0),
  };
  const text = `${fields.title} ${fields.description}`.toLowerCase();
  const critical = isCriticalText(text) || fields.status === "bloqueada";
  const importance = Math.min(1, 0.55 + (isCriticalText(fields.title) ? 0.25 : 0) + (fields.status === "fazendo" ? 0.15 : 0));
  const urgency = Math.min(1, 0.4 + (isCriticalText(text) ? 0.35 : 0) + (fields.status === "bloqueada" ? 0.2 : 0));
  const unblock = Math.min(1, fields.unblocks / 3);
  const impact = Math.min(1, 0.3 + unblock * 0.6 + (fields.files.length > 0 ? 0.1 : 0));
  const effort = Math.min(1, (fields.files.length + (fields.kind === "task" ? 0.5 : 1)) / 4);
  const quick = effort <= 0.35;
  let progress = 0;
  if (fields.kind === "plan_step" && fields.doneWhen > 0) {
    const stepID = fields.workID.split(":")[2] ?? "";
    const verification = verifyStepAcceptance(store, projectID, stepID);
    const passed = verification.results.filter((item) => item.ok).length;
    progress = Math.min(1, passed / Math.max(1, fields.doneWhen));
  } else if (fields.kind === "plan_step") {
    progress = fields.status === "fazendo" ? 0.2 : 0;
  } else {
    progress = 0;
  }
  const strategies = recommendStrategies(store, projectID, { role: fields.role, query: fields.title, limit: 1 });
  const confidence = strategies.length > 0 ? Math.max(0, Math.min(1, strategies[0]!.confidence)) : 0.3;
  const waitingHours = Math.max(0, (now() - fields.createdAt) / 3_600_000);
  const wait = Math.min(1, waitingHours / 24);
  const switching = fields.activeWorkID && fields.activeWorkID !== fields.workID;
  const switchCost = switching ? Math.min(1, 0.25 + fields.activeFiles.length * 0.15) : 0;
  const learning = Math.min(1, (1 - confidence) * 0.6 + (fields.doneWhen > 0 ? 0.2 : 0));

  const baseFactors = { importance, urgency, impact, unblock, effort, progress, confidence, wait, switchCost, learning };
  let neural = 0;
  const neuralShadow = config.attention?.neural?.shadow !== false;
  if (config.attention?.neural?.enabled && (weights.neural !== 0 || neuralShadow)) {
    try {
      const model = loadAttentionNeuralModel(config.attention.neural.modelPath);
      if (model) {
        const predicted = predictNeuralAttention(model, baseFactors);
        neural = Math.max(0, Math.min(1, predicted));
      }
    } catch {
      neural = 0;
    }
  }
  if (config.attention?.neural?.rl?.enabled) {
    neural = Math.max(0, Math.min(1, neural + predictAttentionRL(store, config, projectID, baseFactors)));
  }
  const factors = { ...baseFactors, neural };
  // Em shadow mode o fator é computado e auditado, mas não altera a decisão.
  const effectiveNeuralWeight = neuralShadow ? 0 : weights.neural;
  const score = Number(
    (
      (weights.importance * importance +
        weights.urgency * urgency +
        weights.impact * impact +
        weights.unblock * unblock +
        weights.effort * effort +
        weights.progress * progress +
        weights.confidence * confidence +
        weights.wait * wait +
        weights.switchCost * switchCost +
        weights.learning * learning +
        effectiveNeuralWeight * neural) *
      100
    ).toFixed(2),
  );
  const reasonParts: string[] = [];
  if (unblock >= 0.33) reasonParts.push(`desbloqueia ${fields.unblocks} item(ns)`);
  if (critical) reasonParts.push("crítico/urgente");
  if (quick) reasonParts.push("rápido");
  if (progress > 0) reasonParts.push(`progresso verificado ${Math.round(progress * 100)}%`);
  if (strategyMatch(strategies)) reasonParts.push("estratégia validada disponível");
  if (wait >= 0.5) reasonParts.push("aguardando há tempo");
  const reason = reasonParts.length > 0 ? reasonParts.join("; ") : "prioridade padrão";
  return {
    workID: fields.workID,
    kind: fields.kind,
    title: fields.title,
    ...(fields.kind === "plan_step" ? { planID: fields.workID.split(":")[1], stepID: fields.workID.split(":")[2] } : {}),
    ...(fields.kind === "task" ? { taskID: fields.workID.replace(/^task:/, "") } : {}),
    status: fields.status,
    score,
    reason,
    critical,
    quick,
    eligibility: "executavel",
    executable: true,
    aging: 0,
    factors,
  };
}

function strategyMatch(strategies: ReturnType<typeof recommendStrategies>): boolean {
  return strategies.length > 0 && strategies[0]!.helpful > 0;
}

export function listAttentionCandidates(
  store: Store,
  config: Config,
  input: { projectID: string; sessionID?: string; agent?: string; includeTasks?: boolean },
): WorkCandidate[] {
  const projectID = input.projectID;
  const sessionID = input.sessionID ?? "";
  const role = input.agent ?? "software-engineer";
  const state = readAttentionState(store, projectID, sessionID, role);
  const activeWorkID = state.active_work_id;
  const suspended = suspendedWorkIDs(store, projectID, sessionID, role);
  const decisionCycles =
    store.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM attention_decisions WHERE project_id = ? AND session_id = ? AND agent = ?",
      [projectID, sessionID, role],
    )?.n ?? 0;
  const agingPerCycle = config.attention?.agingPerCycle ?? 2;
  const computeAging = (createdAt: number): number => {
    const waitingHours = Math.max(0, (now() - createdAt) / 3_600_000);
    return Number(
      Math.min(1, waitingHours / 48 + (decisionCycles * agingPerCycle) / 100).toFixed(3),
    );
  };
  let activeFiles: string[] = [];
  if (activeWorkID) {
    const existing = listTaskSnapshots(store, projectID, { workID: activeWorkID, sessionID, agent: role, limit: 1 })[0];
    activeFiles = existing?.files ?? [];
  }

  const plan = store.get<{ id: string; current_step_id: string | null }>(
    "SELECT id, current_step_id FROM plans WHERE project_id = ? AND status = 'ativo' ORDER BY updated_at DESC LIMIT 1",
    [projectID],
  );
  const activePlanID = plan?.id ?? "";
  const steps = plan
    ? store.all<{
        id: string;
        plan_id: string;
        title: string;
        description: string;
        status: string;
        depends_on: string;
        acceptance: string;
        done_when: string;
        files_json: string;
        created_at: number;
      }>("SELECT * FROM plan_steps WHERE plan_id = ? ORDER BY position, created_at", [plan.id])
    : [];
  const dependents = new Map<string, number>();
  for (const step of steps) {
    for (const dep of parseList(step.depends_on)) dependents.set(dep, (dependents.get(dep) ?? 0) + 1);
  }
  const indexedCandidates: WorkCandidate[] = [];
  for (const step of steps) {
    let doneWhen = 0;
    try {
      const parsed = JSON.parse(step.done_when) as unknown;
      doneWhen = Array.isArray(parsed) ? parsed.length : 0;
    } catch {
      doneWhen = 0;
    }
    const workID = `step:${activePlanID}:${step.id}`;
    const base = candidateScore(store, config, projectID, {
      workID,
      kind: "plan_step",
      title: step.title,
      description: step.description || step.acceptance,
      status: step.status,
      files: parseList(step.files_json),
      unblocks: dependents.get(step.id) ?? 0,
      doneWhen,
      createdAt: step.created_at,
      activeWorkID,
      activeFiles,
      role,
    });
    const info = classifyWork(store, projectID, workID, suspended);
    const aging = computeAging(step.created_at);
    indexedCandidates.push({
      ...base,
      eligibility: info.eligibility,
      executable: info.executable,
      aging,
      reason: info.eligibility === "requer_investigacao" ? `${base.reason}; requer investigação` : base.reason,
    });
  }
  if (input.includeTasks !== false) {
    const tasks = store.all<{ id: string; title: string; detail: string | null; state: string; created_at: number }>(
      "SELECT id, title, detail, state, created_at FROM tasks WHERE project_id = ? ORDER BY created_at LIMIT 50",
      [projectID],
    );
    for (const task of tasks) {
      const workID = `task:${task.id}`;
      const base = candidateScore(store, config, projectID, {
        workID,
        kind: "task",
        title: task.title,
        description: task.detail ?? "",
        status: task.state,
        files: [],
        unblocks: 0,
        doneWhen: 0,
        createdAt: task.created_at,
        activeWorkID,
        activeFiles,
        role,
      });
      const info = classifyWork(store, projectID, workID, suspended);
      indexedCandidates.push({
        ...base,
        eligibility: info.eligibility,
        executable: info.executable,
        aging: computeAging(task.created_at),
        reason: info.eligibility === "requer_investigacao" ? `${base.reason}; requer investigação` : base.reason,
      });
    }
  }
  indexedCandidates.sort((a, b) => b.score - a.score || a.workID.localeCompare(b.workID));
  const window = Math.max(1, Math.min(20, config.attention?.candidateWindow ?? 6));
  return indexedCandidates.slice(0, window);
}

function listTasksSnapshots(store: Store, projectID: string): TaskSnapshotView[] {
  return listTaskSnapshots(store, projectID);
}

interface TaskSnapshotRow {
  id: string;
  project_id: string;
  session_id?: string;
  agent?: string;
  workspace_id?: string;
  plan_id: string;
  step_id: string;
  task_id: string;
  work_id: string;
  title: string;
  status: string;
  progress_json: string;
  context_json?: string;
  files_json: string;
  discoveries_json: string;
  hypotheses_json: string;
  attempts_json: string;
  next_action: string;
  pause_reason: string;
  resume_when_json: string;
  source_commit: string;
  work_fingerprint?: string;
  freshness?: string;
  hash: string;
  created_at: number;
  updated_at: number;
}

function snapshotView(row: TaskSnapshotRow): TaskSnapshotView {
  const freshness: Freshness =
    row.freshness === "atual" || row.freshness === "desatualizado" ? row.freshness : "nao_verificado";
  return {
    id: row.id,
    projectID: row.project_id,
    sessionID: row.session_id ?? "",
    agent: row.agent ?? "software-engineer",
    workspaceID: row.workspace_id ?? "",
    planID: row.plan_id,
    stepID: row.step_id,
    taskID: row.task_id,
    workID: row.work_id,
    title: row.title,
    status: row.status,
    progress: parseJson(row.progress_json),
    context: parseJson(row.context_json),
    files: parseList(row.files_json),
    discoveries: parseList(row.discoveries_json),
    hypotheses: parseList(row.hypotheses_json),
    attempts: (() => {
      try {
        const parsed = JSON.parse(row.attempts_json) as unknown;
        return Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [];
      } catch {
        return [];
      }
    })(),
    nextAction: row.next_action,
    pauseReason: row.pause_reason,
    resumeWhen: parseList(row.resume_when_json),
    sourceCommit: row.source_commit,
    workFingerprint: row.work_fingerprint ?? "",
    freshness,
    stale: freshness === "desatualizado",
    hash: row.hash,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listTaskSnapshots(
  store: Store,
  projectID: string,
  options: {
    status?: string;
    workID?: string;
    sessionID?: string;
    agent?: string;
    workspaceID?: string;
    limit?: number;
  } = {},
): TaskSnapshotView[] {
  const clauses = ["project_id = ?"];
  const params: Array<string | number> = [projectID];
  if (options.status) {
    clauses.push("status = ?");
    params.push(options.status);
  }
  if (options.workID) {
    clauses.push("work_id = ?");
    params.push(options.workID);
  }
  if (options.sessionID !== undefined) {
    clauses.push("(session_id = ? OR session_id = '')");
    params.push(options.sessionID);
  }
  if (options.agent !== undefined) {
    clauses.push("(agent = ? OR agent = '')");
    params.push(options.agent);
  }
  if (options.workspaceID !== undefined) {
    clauses.push("(workspace_id = ? OR workspace_id = '')");
    params.push(options.workspaceID);
  }
  const rows = store.all<TaskSnapshotRow>(
    `SELECT * FROM task_snapshots WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC LIMIT ?`,
    [...params, Math.max(1, Math.min(100, options.limit ?? 50))],
  );
  return rows.map(snapshotView);
}

export function listAttentionDecisions(store: Store, projectID: string, limit = 100): Array<Record<string, unknown>> {
  return store.all<{
    id: string;
    project_id: string;
    session_id: string;
    agent: string;
    from_state: string;
    to_state: string;
    from_work_id: string | null;
    to_work_id: string | null;
    action: string;
    reason: string;
    score: number;
    switch_cost: number;
    progress_delta: number;
    meta_json: string;
    created_at: number;
  }>("SELECT * FROM attention_decisions WHERE project_id = ? ORDER BY created_at DESC LIMIT ?", [projectID, Math.max(1, Math.min(200, limit))]).map((row) => ({
    id: row.id,
    projectID: row.project_id,
    sessionID: row.session_id,
    agent: row.agent,
    fromState: row.from_state,
    toState: row.to_state,
    fromWorkID: row.from_work_id,
    toWorkID: row.to_work_id,
    action: row.action,
    reason: row.reason,
    score: row.score,
    switchCost: row.switch_cost,
    progressDelta: row.progress_delta,
    meta: parseJson(row.meta_json),
    createdAt: row.created_at,
  }));
}

function recordDecision(
  store: Store,
  input: {
    projectID: string;
    sessionID: string;
    agent: string;
    fromState: string;
    toState: string;
    fromWorkID?: string | null;
    toWorkID?: string | null;
    action: string;
    reason: string;
    score?: number;
    switchCost?: number;
    progressDelta?: number;
    meta?: unknown;
  },
): void {
  store.run(
    `INSERT INTO attention_decisions(id, project_id, session_id, agent, from_state, to_state, from_work_id, to_work_id, action, reason, score, switch_cost, progress_delta, meta_json, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      randomId("adec"),
      input.projectID,
      input.sessionID,
      input.agent,
      input.fromState,
      input.toState,
      input.fromWorkID ?? null,
      input.toWorkID ?? null,
      input.action,
      input.reason,
      input.score ?? 0,
      input.switchCost ?? 0,
      input.progressDelta ?? 0,
      JSON.stringify(input.meta ?? {}),
      now(),
    ],
  );
}

export function getAttentionState(
  store: Store,
  config: Config,
  input: { projectID: string; sessionID?: string; agent?: string },
): { state: AttentionStateView; candidates: WorkCandidate[]; signals: AttentionSignalView[] } {
  return store.tx(() => {
    const sid = input.sessionID ?? "";
    const role = input.agent ?? "software-engineer";
    let row = ensureAttentionState(store, input.projectID, sid, role);
    row = reconcileStateRow(store, row, now());
    return {
      state: stateView(row),
      candidates: listAttentionCandidates(store, config, {
        projectID: input.projectID,
        sessionID: row.session_id,
        agent: row.agent,
      }),
      signals: listAttentionSignals(store, input.projectID, {
        sessionID: row.session_id,
        agent: row.agent,
        status: "pendente",
        limit: 10,
      }),
    };
  });
}

export function observeAttention(
  store: Store,
  config: Config,
  input: { projectID: string; sessionID?: string; agent?: string },
): { state: AttentionStateView; candidates: WorkCandidate[]; signals: AttentionSignalView[] } {
  return store.tx(() => {
    const ts = now();
    const sid = input.sessionID ?? "";
    const role = input.agent ?? "software-engineer";
    let row = ensureAttentionState(store, input.projectID, sid, role);
    row = reconcileStateRow(store, row, ts);
    store.run(
      "UPDATE attention_states SET state = 'OBSERVE', updated_at = ?, last_decision_at = ? WHERE project_id = ? AND session_id = ? AND agent = ?",
      [ts, ts, row.project_id, row.session_id, row.agent],
    );
    recordDecision(store, {
      projectID: row.project_id,
      sessionID: row.session_id,
      agent: row.agent,
      fromState: row.state,
      toState: "OBSERVE",
      action: "observe",
      reason: "observar cenário e candidatos",
    });
    const next = ensureAttentionState(store, row.project_id, row.session_id, row.agent);
    return {
      state: stateView(next),
      candidates: listAttentionCandidates(store, config, {
        projectID: row.project_id,
        sessionID: row.session_id,
        agent: row.agent,
      }),
      signals: listAttentionSignals(store, row.project_id, {
        sessionID: row.session_id,
        agent: row.agent,
        status: "pendente",
        limit: 10,
      }),
    };
  });
}

interface WorkDetails {
  exists: boolean;
  eligibility: WorkEligibility;
  executable: boolean;
  title: string;
  description: string;
  status: string;
  files: string[];
  progress: Record<string, unknown>;
  attempts: Array<Record<string, unknown>>;
  planID?: string;
  stepID?: string;
  taskID?: string;
  objective: string;
  acceptance: string;
  dependencies: Array<{ id: string; title: string; status: string }>;
  workspaceID: string;
  attempt: { id?: string; attempt?: number; status?: string } | null;
  fingerprint: string;
  sourceCommit: string;
  context: Record<string, unknown>;
}

function emptyWorkDetails(workID: string, eligibility: WorkEligibility = "invalido"): WorkDetails {
  return {
    exists: false,
    eligibility,
    executable: false,
    title: workID,
    description: "",
    status: "",
    files: [],
    progress: {},
    attempts: [],
    objective: "",
    acceptance: "",
    dependencies: [],
    workspaceID: "",
    attempt: null,
    fingerprint: "",
    sourceCommit: "",
    context: {},
  };
}

function sessionWorkspaceInfo(
  store: Store,
  projectID: string,
  sessionID: string,
): { workspaceID: string; directory: string } {
  const project = store.get<{ directory: string }>("SELECT directory FROM projects WHERE id = ?", [projectID]);
  const fallbackDir = project?.directory ?? ".";
  const session = sessionID
    ? store.get<{ directory: string; workspace_id?: string }>(
        "SELECT directory, workspace_id FROM sessions WHERE id = ? AND project_id = ?",
        [sessionID, projectID],
      )
    : undefined;
  const directory = session?.directory || fallbackDir;
  let workspaceID = session?.workspace_id || "";
  if (workspaceID) {
    const row = store.get<{ id: string }>(
      "SELECT id FROM project_workspaces WHERE id = ? AND project_id = ?",
      [workspaceID, projectID],
    );
    if (!row) workspaceID = "";
  }
  if (!workspaceID) {
    const row = store.get<{ id: string }>(
      "SELECT id FROM project_workspaces WHERE project_id = ? AND directory = ?",
      [projectID, directory],
    );
    workspaceID = row?.id || workspaceIdentity(projectID, directory);
  }
  return { workspaceID, directory };
}

function findWorkDetails(
  store: Store,
  projectID: string,
  workID: string,
  sessionID = "",
  agent = "software-engineer",
  suspendedSet?: Set<string>,
): WorkDetails {
  const suspended = suspendedSet ?? suspendedWorkIDs(store, projectID, sessionID, agent);
  const info = classifyWork(store, projectID, workID, suspended);
  if (!info.exists) return emptyWorkDetails(workID, info.eligibility);
  const project = store.get<{ directory: string }>("SELECT directory FROM projects WHERE id = ?", [projectID]);
  const projectDir = project?.directory ?? ".";
  const sourceCommit = gitInfo(projectDir).commit;
  if (workID.startsWith("step:")) {
    const [, planID, stepID] = workID.split(":");
    if (!planID || !stepID) return emptyWorkDetails(workID);
    const step = store.get<{
      id: string;
      plan_id: string;
      title: string;
      description: string | null;
      status: string;
      acceptance: string | null;
      done_when: string;
      files_json: string;
      depends_on: string;
      updated_at: number;
    }>("SELECT * FROM plan_steps WHERE id = ? AND plan_id = ? AND project_id = ?", [stepID, planID, projectID]);
    if (!step) return emptyWorkDetails(workID);
    const plan = store.get<{ goal: string; title: string }>(
      "SELECT goal, title FROM plans WHERE id = ? AND project_id = ?",
      [planID, projectID],
    );
    const verification = verifyStepAcceptance(store, projectID, stepID);
    const attemptRows = store.all<{
      id: string;
      attempt: number;
      status: string;
      summary: string | null;
      started_at: number;
      finished_at: number | null;
      workspace_id?: string;
    }>(
      "SELECT id, attempt, status, summary, started_at, finished_at, workspace_id FROM plan_step_attempts WHERE step_id = ? AND project_id = ? ORDER BY started_at, rowid",
      [stepID, projectID],
    );
    const attempts = attemptRows.map((row) => ({
      id: row.id,
      attempt: row.attempt,
      status: row.status,
      summary: redact(normalizeWs(row.summary ?? "")).slice(0, 300),
      started_at: row.started_at,
      finished_at: row.finished_at,
      workspace_id: row.workspace_id ?? "",
    }));
    const latest = attemptRows[attemptRows.length - 1];
    const wsInfo = sessionWorkspaceInfo(store, projectID, sessionID);
    const workspaceID = latest?.workspace_id || wsInfo.workspaceID;
    const wsRow = workspaceID
      ? store.get<{ directory: string }>(
          "SELECT directory FROM project_workspaces WHERE id = ? AND project_id = ?",
          [workspaceID, projectID],
        )
      : undefined;
    const workspaceDir = wsRow?.directory ?? wsInfo.directory ?? projectDir;
    const files = parseList(step.files_json);
    const deps = parseList(step.depends_on).map((dep) => {
      const depStep = store.get<{ title: string; status: string }>(
        "SELECT title, status FROM plan_steps WHERE id = ? AND plan_id = ?",
        [dep, planID],
      );
      return { id: dep, title: depStep?.title ?? dep, status: depStep?.status ?? "inexistente" };
    });
    const doneWhen = (() => {
      try {
        const parsed = JSON.parse(step.done_when) as unknown;
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    })();
    const baseFp = worktreeFingerprint(workspaceDir, files);
    const stageFp = sha1(
      [step.updated_at ?? 0, step.status ?? "", deps.map((d) => `${d.id}:${d.status}`).join(","), workspaceID].join("|"),
    );
    const fingerprint = baseFp ? sha1(`${baseFp}|${stageFp}`) : "";
    const criteria = Array.isArray(verification.results)
      ? verification.results.slice(0, 20).map((item) => {
          const rec = item as unknown as Record<string, unknown>;
          return { id: rec.id ?? null, ok: rec.ok === true, kind: rec.kind ?? null };
        })
      : [];
    const objective = plan?.goal || plan?.title || step.title;
    const acceptance = step.acceptance ?? "";
    const context: Record<string, unknown> = {
      objective: redact(normalizeWs(objective)).slice(0, 500),
      planID,
      stepID,
      attempt: latest ? { id: latest.id, attempt: latest.attempt, status: latest.status } : null,
      latestAttemptNumber: latest?.attempt ?? attempts.length,
      acceptance: redact(normalizeWs(acceptance)).slice(0, 500),
      doneWhen: doneWhen.map((item) => {
        const rec = item as unknown as Record<string, unknown>;
        return {
          id: rec.id ?? null,
          kind: rec.kind ?? null,
          description: typeof rec.description === "string" ? redact(rec.description).slice(0, 200) : undefined,
        };
      }),
      dependencies: deps,
      workspaceID,
      criteria,
      previousAttempts: attempts.length,
      evidence: { criteriaCount: criteria.length, ok: verification.ok === true },
      sourceCommit,
    };
    return {
      ...info,
      title: step.title,
      description: step.description ?? "",
      status: step.status,
      files,
      progress: { criteria: verification.results, ok: verification.ok },
      attempts,
      planID,
      stepID,
      objective,
      acceptance,
      dependencies: deps,
      workspaceID,
      attempt: latest ? { id: latest.id, attempt: latest.attempt, status: latest.status } : null,
      fingerprint,
      sourceCommit,
      context,
    };
  }
  const taskID = workID.replace(/^task:/, "");
  const task = store.get<{ title: string; detail: string | null; state: string; updated_at: number }>(
    "SELECT title, detail, state, updated_at FROM tasks WHERE id = ? AND project_id = ?",
    [taskID, projectID],
  );
  if (!task) return emptyWorkDetails(workID);
  const wsInfo = sessionWorkspaceInfo(store, projectID, sessionID);
  const baseFp = worktreeFingerprint(wsInfo.directory, []);
  const stageFp = sha1([task.updated_at ?? 0, task.state, wsInfo.workspaceID].join("|"));
  const fingerprint = baseFp ? sha1(`${baseFp}|${stageFp}`) : "";
  const objective = task.detail || task.title;
  const context: Record<string, unknown> = {
    objective: redact(normalizeWs(objective)).slice(0, 500),
    taskID,
    workspaceID: wsInfo.workspaceID,
    acceptance: "",
    dependencies: [],
    criteria: [],
    previousAttempts: 0,
    sourceCommit,
  };
  return {
    ...info,
    title: task.title,
    description: task.detail ?? "",
    status: task.state,
    files: [],
    progress: {},
    attempts: [],
    taskID,
    objective,
    acceptance: "",
    dependencies: [],
    workspaceID: wsInfo.workspaceID,
    attempt: null,
    fingerprint,
    sourceCommit,
    context,
  };
}

function computeFreshness(snapshot: TaskSnapshotView, currentFingerprint: string, currentCommit: string): Freshness {
  const commitComparable = Boolean(snapshot.sourceCommit && currentCommit);
  const fpComparable = Boolean(snapshot.workFingerprint && currentFingerprint);
  if (
    (commitComparable && snapshot.sourceCommit !== currentCommit) ||
    (fpComparable && snapshot.workFingerprint !== currentFingerprint)
  ) {
    return "desatualizado";
  }
  if (!commitComparable && !fpComparable) return "nao_verificado";
  return "atual";
}

function upsertTaskSnapshot(
  store: Store,
  input: {
    projectID: string;
    sessionID?: string;
    agent?: string;
    workspaceID?: string;
    workID: string;
    planID?: string;
    stepID?: string;
    taskID?: string;
    title: string;
    status: string;
    progress: Record<string, unknown>;
    context?: Record<string, unknown>;
    files: string[];
    discoveries: string[];
    hypotheses: string[];
    attempts: Array<Record<string, unknown>>;
    nextAction: string;
    pauseReason: string;
    resumeWhen: string[];
    workFingerprint?: string;
    freshness?: Freshness;
    sourceCommit?: string;
  },
): TaskSnapshotView {
  const ts = now();
  const sessionID = input.sessionID ?? "";
  const agent = input.agent ?? "software-engineer";
  const workspaceID = input.workspaceID ?? "";
  const projectDir =
    store.get<{ directory: string }>("SELECT directory FROM projects WHERE id = ?", [input.projectID])?.directory ?? "";
  const sourceCommit = input.sourceCommit ?? gitInfo(projectDir).commit;
  const freshness: Freshness =
    input.freshness ?? (input.workFingerprint ? "atual" : "nao_verificado");
  const hash = randomId("tsnap_hash");
  const existing = store.get<{ id: string }>(
    "SELECT id FROM task_snapshots WHERE project_id = ? AND session_id = ? AND agent = ? AND workspace_id = ? AND work_id = ?",
    [input.projectID, sessionID, agent, workspaceID, input.workID],
  );
  const id = existing?.id ?? randomId("tsnap");
  const payload = {
    plan_id: input.planID ?? "",
    step_id: input.stepID ?? "",
    task_id: input.taskID ?? "",
    title: input.title,
    status: input.status,
    progress_json: JSON.stringify(input.progress ?? {}),
    context_json: JSON.stringify(input.context ?? {}),
    files_json: JSON.stringify(input.files ?? []),
    discoveries_json: JSON.stringify(input.discoveries ?? []),
    hypotheses_json: JSON.stringify(input.hypotheses ?? []),
    attempts_json: JSON.stringify(input.attempts ?? []),
    next_action: normalizeWs(redact(input.nextAction ?? "")).slice(0, 1000),
    pause_reason: normalizeWs(redact(input.pauseReason ?? "")).slice(0, 500),
    resume_when_json: JSON.stringify(input.resumeWhen ?? []),
    source_commit: sourceCommit,
    work_fingerprint: input.workFingerprint ?? "",
    freshness,
    hash,
    updated_at: ts,
  };
  if (existing) {
    store.run(
      `UPDATE task_snapshots SET plan_id = ?, step_id = ?, task_id = ?, title = ?, status = ?, progress_json = ?, context_json = ?,
         files_json = ?, discoveries_json = ?, hypotheses_json = ?, attempts_json = ?, next_action = ?, pause_reason = ?, resume_when_json = ?,
         source_commit = ?, work_fingerprint = ?, freshness = ?, hash = ?, updated_at = ? WHERE id = ?`,
      [
        payload.plan_id,
        payload.step_id,
        payload.task_id,
        payload.title,
        payload.status,
        payload.progress_json,
        payload.context_json,
        payload.files_json,
        payload.discoveries_json,
        payload.hypotheses_json,
        payload.attempts_json,
        payload.next_action,
        payload.pause_reason,
        payload.resume_when_json,
        payload.source_commit,
        payload.work_fingerprint,
        payload.freshness,
        payload.hash,
        payload.updated_at,
        id,
      ],
    );
  } else {
    store.run(
      `INSERT INTO task_snapshots(id, project_id, session_id, agent, workspace_id, plan_id, step_id, task_id, work_id, title, status,
         progress_json, context_json, files_json, discoveries_json, hypotheses_json, attempts_json, next_action, pause_reason, resume_when_json,
         source_commit, work_fingerprint, freshness, hash, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.projectID,
        sessionID,
        agent,
        workspaceID,
        payload.plan_id,
        payload.step_id,
        payload.task_id,
        input.workID,
        payload.title,
        payload.status,
        payload.progress_json,
        payload.context_json,
        payload.files_json,
        payload.discoveries_json,
        payload.hypotheses_json,
        payload.attempts_json,
        payload.next_action,
        payload.pause_reason,
        payload.resume_when_json,
        payload.source_commit,
        payload.work_fingerprint,
        payload.freshness,
        payload.hash,
        ts,
        payload.updated_at,
      ],
    );
  }
  return snapshotView(store.get<TaskSnapshotRow>("SELECT * FROM task_snapshots WHERE id = ?", [id])!);
}

export function suspendAttention(
  store: Store,
  config: Config,
  input: {
    projectID: string;
    sessionID?: string;
    agent?: string;
    workID?: string;
    checkpoint?: string;
    reason?: string;
    resumeWhen?: string[];
    nextAction?: string;
  },
): { ok: true; state: AttentionStateView; snapshot: TaskSnapshotView } | { ok: false; error: string } {
  try {
    return store.tx(() => {
      const ts = now();
      const sid = input.sessionID ?? "";
      const role = input.agent ?? "software-engineer";
      let row = reconcileStateRow(
        store,
        readAttentionState(store, input.projectID, sid, role),
        ts,
      );
      const workID = input.workID || row.active_work_id;
      if (!workID) failAttention("nenhum_trabalho_ativo");
      const detail = findWorkDetails(store, row.project_id, workID, row.session_id, row.agent);
      if (!detail.exists) failAttention("trabalho_inexistente");
      const checkpoint = normalizeWs(input.checkpoint ?? "");
      if (!checkpoint) failAttention("checkpoint_obrigatorio");
      const suspendedCount = listTaskSnapshots(store, row.project_id, {
        status: "suspenso",
        sessionID: row.session_id,
        agent: row.agent,
        limit: 100,
      }).filter((item) => item.workID !== workID).length;
      const maxSuspended = config.attention?.maxSuspendedPerAgent ?? 3;
      if (suspendedCount >= maxSuspended) failAttention("limite_tarefas_suspensas");

      ensureAttentionState(store, row.project_id, row.session_id, row.agent);
      if (detail.planID) {
        store.run("UPDATE plans SET checkpoint = ?, updated_at = ? WHERE id = ? AND project_id = ?", [
          checkpoint,
          ts,
          detail.planID,
          row.project_id,
        ]);
      }
      const snapshot = upsertTaskSnapshot(store, {
        projectID: row.project_id,
        sessionID: row.session_id,
        agent: row.agent,
        workspaceID: detail.workspaceID,
        workID,
        planID: detail.planID,
        stepID: detail.stepID,
        taskID: detail.taskID,
        title: detail.title,
        status: "suspenso",
        progress: detail.progress,
        context: detail.context,
        files: detail.files,
        discoveries: [],
        hypotheses: [],
        attempts: detail.attempts,
        nextAction: input.nextAction ?? "",
        pauseReason: input.reason ?? "",
        resumeWhen: input.resumeWhen ?? [],
        workFingerprint: detail.fingerprint,
        freshness: detail.fingerprint || detail.sourceCommit ? "atual" : "nao_verificado",
        sourceCommit: detail.sourceCommit,
      });
      store.run(
        "UPDATE attention_states SET state = 'SUSPEND', active_work_id = NULL, updated_at = ?, last_decision_at = ? WHERE project_id = ? AND session_id = ? AND agent = ?",
        [ts, ts, row.project_id, row.session_id, row.agent],
      );
      recordDecision(store, {
        projectID: row.project_id,
        sessionID: row.session_id,
        agent: row.agent,
        fromState: row.state,
        toState: "SUSPEND",
        fromWorkID: workID,
        toWorkID: null,
        action: "suspend",
        reason: input.reason ?? "suspensão",
        meta: { snapshotID: snapshot.id, eligibility: detail.eligibility, checkpoint: checkpoint.slice(0, 200) },
      });
      const next = ensureAttentionState(store, row.project_id, row.session_id, row.agent);
      return { ok: true as const, state: stateView(next), snapshot };
    });
  } catch (error) {
    if (error instanceof AttentionGuardError) {
      recordTransitionFailure(store, {
        projectID: input.projectID,
        sessionID: input.sessionID ?? "",
        agent: input.agent ?? "software-engineer",
        action: "suspend",
        error: error.code,
        workID: (input as { workID?: string }).workID ?? null,
      });
      return { ok: false, error: error.code };
    }
    throw error;
  }
}

export function selectAttention(
  store: Store,
  config: Config,
  input: {
    projectID: string;
    sessionID?: string;
    agent?: string;
    workID?: string;
    checkpoint?: string;
    force?: boolean;
  },
): { ok: true; state: AttentionStateView; candidate: WorkCandidate; candidates: WorkCandidate[]; switched: boolean; needsReassess?: boolean } | { ok: false; error: string } {
  try {
    return store.tx(() => {
      const ts = now();
      const sid = input.sessionID ?? "";
      const role = input.agent ?? "software-engineer";
      let row = reconcileStateRow(store, readAttentionState(store, input.projectID, sid, role), ts);
      const candidates = listAttentionCandidates(store, config, {
        projectID: row.project_id,
        sessionID: row.session_id,
        agent: row.agent,
      });
      if (candidates.length === 0) failAttention("nenhum_candidato");
      const executable = candidates.filter((item) => item.executable);
      let chosen: WorkCandidate | undefined;
      let chosenSuspendedSnapshot: TaskSnapshotView | undefined;
      if (input.workID) {
        const requested = candidates.find((item) => item.workID === input.workID);
        if (!requested) failAttention("trabalho_inexistente_ou_fora_da_janela");
        if (!requested.executable) {
          const suspendedSnapshot = listTaskSnapshots(store, row.project_id, {
            status: "suspenso",
            workID: requested.workID,
            sessionID: row.session_id,
            agent: row.agent,
            limit: 1,
          })[0];
          const softSwitch = suspendedSnapshot?.pauseReason === "troca de foco";
          const willSwitch = Boolean(row.active_work_id && row.active_work_id !== requested.workID);
          const hasCheckpoint = normalizeWs(input.checkpoint ?? "").length > 0;
          if (!(requested.eligibility === "suspenso" && softSwitch && willSwitch && hasCheckpoint)) {
            failAttention("trabalho_nao_executavel");
          }
          chosenSuspendedSnapshot = suspendedSnapshot;
        }
        chosen = requested;
      } else {
        if (executable.length === 0) failAttention("nenhum_candidato_executavel");
        chosen = executable[0]!;
      }
      const active = row.active_work_id
        ? candidates.find((item) => item.workID === row.active_work_id)
        : undefined;
      if (active && active.executable && active.workID !== chosen.workID && !input.force && !chosen.critical) {
        const hysteresis = config.attention?.hysteresis ?? 12;
        if (chosen.score < active.score + hysteresis) chosen = active;
      }
      const switching = Boolean(row.active_work_id && row.active_work_id !== chosen.workID);
      let thrashDetected = false;
      if (switching && row.active_work_id) {
        const recent = store.all<{ from_work_id: string | null; to_work_id: string | null }>(
          `SELECT from_work_id, to_work_id FROM attention_decisions
            WHERE project_id = ? AND session_id = ? AND agent = ? AND action = 'switch'
            ORDER BY created_at DESC, rowid DESC LIMIT 6`,
          [row.project_id, row.session_id, row.agent],
        );
        const pair = [row.active_work_id, chosen.workID].sort().join("|");
        const alternations = recent.filter((item) => {
          const a = item.from_work_id ?? "";
          const b = item.to_work_id ?? "";
          return Boolean(a && b && [a, b].sort().join("|") === pair);
        }).length;
        thrashDetected = alternations >= 3;
        if (thrashDetected && !input.force) failAttention("alternancia_repetitiva");
      }
      let checkpoint = "";
      let oldDetails: WorkDetails | undefined;
      if (switching && row.active_work_id) {
        checkpoint = normalizeWs(input.checkpoint ?? "");
        if (!checkpoint) failAttention("checkpoint_obrigatorio");
        const maxSuspended = config.attention?.maxSuspendedPerAgent ?? 3;
        const suspendedCount = listTaskSnapshots(store, row.project_id, {
          status: "suspenso",
          sessionID: row.session_id,
          agent: row.agent,
          limit: 100,
        }).filter((item) => item.workID !== row.active_work_id).length;
        if (suspendedCount >= maxSuspended) failAttention("limite_tarefas_suspensas");
        oldDetails = findWorkDetails(store, row.project_id, row.active_work_id, row.session_id, row.agent);
        if (!oldDetails.exists) failAttention("trabalho_ativo_invalido");
      }
      ensureAttentionState(store, row.project_id, row.session_id, row.agent);
      if (chosenSuspendedSnapshot) {
        // Retorno explícito a trabalho pausado por troca de foco (exige workID+checkpoint acima).
        store.run("UPDATE task_snapshots SET status = 'retomado', updated_at = ? WHERE id = ?", [
          ts,
          chosenSuspendedSnapshot.id,
        ]);
      }
      if (switching && oldDetails && row.active_work_id) {
        upsertTaskSnapshot(store, {
          projectID: row.project_id,
          sessionID: row.session_id,
          agent: row.agent,
          workspaceID: oldDetails.workspaceID,
          workID: row.active_work_id,
          planID: oldDetails.planID,
          stepID: oldDetails.stepID,
          taskID: oldDetails.taskID,
          title: oldDetails.title,
          status: "suspenso",
          progress: oldDetails.progress,
          context: oldDetails.context,
          files: oldDetails.files,
          discoveries: [],
          hypotheses: [],
          attempts: oldDetails.attempts,
          nextAction: "",
          pauseReason: "troca de foco",
          resumeWhen: [],
          workFingerprint: oldDetails.fingerprint,
          freshness: oldDetails.fingerprint || oldDetails.sourceCommit ? "atual" : "nao_verificado",
          sourceCommit: oldDetails.sourceCommit,
        });
        if (oldDetails.planID) {
          store.run("UPDATE plans SET checkpoint = ?, updated_at = ? WHERE id = ? AND project_id = ?", [
            checkpoint,
            ts,
            oldDetails.planID,
            row.project_id,
          ]);
        }
      }
      const quickStreak = chosen.quick ? row.quick_tasks_streak + 1 : 0;
      store.run(
        `UPDATE attention_states SET state = 'FOCUS', active_work_id = ?, active_progress = ?, exploration_count = 0,
           reassess_without_progress = 0, quick_tasks_streak = ?, updated_at = ?, last_decision_at = ?
         WHERE project_id = ? AND session_id = ? AND agent = ?`,
        [
          chosen.workID,
          chosen.factors.progress,
          quickStreak,
          ts,
          ts,
          row.project_id,
          row.session_id,
          row.agent,
        ],
      );
      recordDecision(store, {
        projectID: row.project_id,
        sessionID: row.session_id,
        agent: row.agent,
        fromState: row.state,
        toState: "FOCUS",
        fromWorkID: row.active_work_id,
        toWorkID: chosen.workID,
        action: switching ? "switch" : "select",
        reason: chosen.reason,
        score: chosen.score,
        switchCost: chosen.factors.switchCost,
        meta: { factors: chosen.factors, quickStreak, eligibility: chosen.eligibility, executable: chosen.executable, critical: chosen.critical, thrashDetected },
      });
      const needsReassess = quickStreak >= (config.attention?.quickTasksBeforeReassess ?? 2);
      const next = ensureAttentionState(store, row.project_id, row.session_id, row.agent);
      return {
        ok: true as const,
        state: stateView(next),
        candidate: chosen,
        candidates,
        switched: switching,
        ...(needsReassess ? { needsReassess: true } : {}),
      };
    });
  } catch (error) {
    if (error instanceof AttentionGuardError) {
      recordTransitionFailure(store, {
        projectID: input.projectID,
        sessionID: input.sessionID ?? "",
        agent: input.agent ?? "software-engineer",
        action: "select",
        error: error.code,
        workID: (input as { workID?: string }).workID ?? null,
      });
      return { ok: false, error: error.code };
    }
    throw error;
  }
}

export function reassessAttention(
  store: Store,
  config: Config,
  input: { projectID: string; sessionID?: string; agent?: string },
): { ok: true; state: AttentionStateView; decision: "continue" | "reconsider"; progressDelta: number; candidates: WorkCandidate[]; switchSuggested?: WorkCandidate } | { ok: false; error: string } {
  try {
    return store.tx(() => {
      const ts = now();
      const sid = input.sessionID ?? "";
      const role = input.agent ?? "software-engineer";
      const row = reconcileStateRow(store, readAttentionState(store, input.projectID, sid, role), ts);
      if (row.state !== "FOCUS") failAttention("estado_invalido_para_reavaliar");
      if (!row.active_work_id) failAttention("nenhum_trabalho_ativo");
      const candidates = listAttentionCandidates(store, config, {
        projectID: row.project_id,
        sessionID: row.session_id,
        agent: row.agent,
      });
      const active = candidates.find((item) => item.workID === row.active_work_id);
      const bestAlternative = candidates.find(
        (item) => item.workID !== row.active_work_id && item.executable,
      );
      const hysteresis = config.attention?.hysteresis ?? 12;
      const scoreGap = active && bestAlternative ? Number((bestAlternative.score - active.score).toFixed(2)) : 0;
      const criticalOverride = Boolean(active && bestAlternative?.critical);
      const switchSuggested = Boolean(active && bestAlternative && (criticalOverride || scoreGap >= hysteresis));
      const progressDelta = active ? Number((active.factors.progress - row.active_progress).toFixed(3)) : 0;
      let withoutProgress = row.reassess_without_progress;
      let lastProgress = row.last_progress_at;
      let decision: "continue" | "reconsider" = "continue";
      let nextState: AttentionPersistedState = "FOCUS";
      if (active && progressDelta >= 0.05) {
        withoutProgress = 0;
        lastProgress = ts;
      } else {
        withoutProgress += 1;
        if (withoutProgress >= (config.attention?.reassessWithoutProgress ?? 2)) {
          decision = "reconsider";
          nextState = "REASSESS";
        }
      }
      if (switchSuggested && decision !== "reconsider") {
        decision = "reconsider";
        nextState = "REASSESS";
      }
      if (config.attention?.neural?.rl?.enabled && active) {
        const reward = progressDelta >= 0.05 ? Math.min(1, progressDelta) : decision === "reconsider" ? -0.05 : 0;
        if (reward !== 0) updateAttentionRL(store, config, row.project_id, { factors: active.factors, reward });
      }
      const reason =
        decision === "reconsider"
          ? switchSuggested
            ? `alternativa ${bestAlternative!.workID} supera o foco ativo em ${scoreGap} pontos${criticalOverride ? " (crítica)" : ""}`
            : "sem progresso verificado suficiente"
          : "progresso ou tentativa mantida";
      store.run(
        `UPDATE attention_states SET state = ?, active_progress = ?, reassess_without_progress = ?, last_progress_at = ?,
           updated_at = ?, last_decision_at = ? WHERE project_id = ? AND session_id = ? AND agent = ?`,
        [
          nextState,
          active?.factors.progress ?? row.active_progress,
          withoutProgress,
          lastProgress,
          ts,
          ts,
          row.project_id,
          row.session_id,
          row.agent,
        ],
      );
      recordDecision(store, {
        projectID: row.project_id,
        sessionID: row.session_id,
        agent: row.agent,
        fromState: row.state,
        toState: nextState,
        fromWorkID: row.active_work_id,
        toWorkID: row.active_work_id,
        action: decision,
        reason,
        score: active?.score ?? 0,
        progressDelta,
        meta: {
          withoutProgress,
          ...(bestAlternative
            ? {
                bestAlternativeWorkID: bestAlternative.workID,
                scoreGap,
                criticalOverride,
                switchSuggested,
              }
            : {}),
        },
      });
      const next = ensureAttentionState(store, row.project_id, row.session_id, row.agent);
      return {
        ok: true as const,
        state: stateView(next),
        decision,
        progressDelta,
        candidates,
        ...(switchSuggested && bestAlternative ? { switchSuggested: bestAlternative } : {}),
      };
    });
  } catch (error) {
    if (error instanceof AttentionGuardError) {
      recordTransitionFailure(store, {
        projectID: input.projectID,
        sessionID: input.sessionID ?? "",
        agent: input.agent ?? "software-engineer",
        action: "reassess",
        error: error.code,
        workID: (input as { workID?: string }).workID ?? null,
      });
      return { ok: false, error: error.code };
    }
    throw error;
  }
}

export function resumeAttention(
  store: Store,
  config: Config,
  input: { projectID: string; sessionID?: string; agent?: string; workID?: string },
): { ok: true; state: AttentionStateView; snapshot: TaskSnapshotView; stale: boolean; freshness: Freshness } | { ok: false; error: string } {
  try {
    return store.tx(() => {
      const ts = now();
      const sid = input.sessionID ?? "";
      const role = input.agent ?? "software-engineer";
      const row = reconcileStateRow(store, readAttentionState(store, input.projectID, sid, role), ts);
      const snapshot = listTaskSnapshots(store, row.project_id, {
        ...(input.workID ? { workID: input.workID } : {}),
        status: "suspenso",
        sessionID: row.session_id,
        agent: row.agent,
        limit: 1,
      })[0];
      if (!snapshot) failAttention("nenhuma_tarefa_suspensa");
      const detail = findWorkDetails(store, row.project_id, snapshot.workID, row.session_id, row.agent);
      if (!detail.exists) failAttention("trabalho_inexistente");
      if (detail.eligibility === "concluido") failAttention("trabalho_concluido");
      if (detail.eligibility === "invalido") failAttention("trabalho_invalido");
      const currentCommit = gitInfo(
        store.get<{ directory: string }>("SELECT directory FROM projects WHERE id = ?", [row.project_id])?.directory ?? "",
      ).commit;
      const freshness = computeFreshness(snapshot, detail.fingerprint, currentCommit);
      const stale = freshness === "desatualizado";
      ensureAttentionState(store, row.project_id, row.session_id, row.agent);
      store.run(
        "UPDATE task_snapshots SET status = 'retomado', freshness = ?, updated_at = ? WHERE id = ?",
        [freshness, ts, snapshot.id],
      );
      store.run(
        `UPDATE attention_states SET state = 'FOCUS', active_work_id = ?, active_progress = ?, reassess_without_progress = 0,
           updated_at = ?, last_decision_at = ? WHERE project_id = ? AND session_id = ? AND agent = ?`,
        [
          snapshot.workID,
          Number((snapshot.progress as { progressScore?: number }).progressScore ?? 0),
          ts,
          ts,
          row.project_id,
          row.session_id,
          row.agent,
        ],
      );
      recordDecision(store, {
        projectID: row.project_id,
        sessionID: row.session_id,
        agent: row.agent,
        fromState: row.state,
        toState: "FOCUS",
        fromWorkID: row.active_work_id,
        toWorkID: snapshot.workID,
        action: "resume",
        reason:
          freshness === "desatualizado"
            ? "retomada com código/etapa alterada desde a suspensão"
            : "retomada de tarefa suspensa",
        meta: { stale, freshness, snapshotID: snapshot.id },
      });
      const next = ensureAttentionState(store, row.project_id, row.session_id, row.agent);
      const updatedSnapshot = snapshotView(
        store.get<TaskSnapshotRow>("SELECT * FROM task_snapshots WHERE id = ?", [snapshot.id])!,
      );
      return {
        ok: true as const,
        state: stateView(next),
        snapshot: updatedSnapshot,
        stale,
        freshness,
      };
    });
  } catch (error) {
    if (error instanceof AttentionGuardError) {
      recordTransitionFailure(store, {
        projectID: input.projectID,
        sessionID: input.sessionID ?? "",
        agent: input.agent ?? "software-engineer",
        action: "resume",
        error: error.code,
        workID: (input as { workID?: string }).workID ?? null,
      });
      return { ok: false, error: error.code };
    }
    throw error;
  }
}

export function exploreAttention(
  store: Store,
  config: Config,
  input: { projectID: string; sessionID?: string; agent?: string },
): { ok: true; state: AttentionStateView; explorationCount: number; budget: number; candidates: WorkCandidate[] } | { ok: false; error: string } {
  try {
    return store.tx(() => {
      const ts = now();
      const sid = input.sessionID ?? "";
      const role = input.agent ?? "software-engineer";
      const row = reconcileStateRow(store, readAttentionState(store, input.projectID, sid, role), ts);
      const budget = Math.max(1, config.attention?.explorationBudget ?? 3);
      if (row.exploration_count >= budget) failAttention("orcamento_exploracao_excedido");
      ensureAttentionState(store, row.project_id, row.session_id, row.agent);
      store.run(
        "UPDATE attention_states SET state = 'EXPLORE', exploration_count = exploration_count + 1, updated_at = ?, last_decision_at = ? WHERE project_id = ? AND session_id = ? AND agent = ?",
        [ts, ts, row.project_id, row.session_id, row.agent],
      );
      recordDecision(store, {
        projectID: row.project_id,
        sessionID: row.session_id,
        agent: row.agent,
        fromState: row.state,
        toState: "EXPLORE",
        fromWorkID: row.active_work_id,
        action: "explore",
        reason: "buscar novas possibilidades/estratégias",
        meta: { explorationCount: row.exploration_count + 1, budget },
      });
      const next = ensureAttentionState(store, row.project_id, row.session_id, row.agent);
      return {
        ok: true as const,
        state: stateView(next),
        explorationCount: next.exploration_count,
        budget,
        candidates: listAttentionCandidates(store, config, {
          projectID: row.project_id,
          sessionID: row.session_id,
          agent: row.agent,
        }),
      };
    });
  } catch (error) {
    if (error instanceof AttentionGuardError) {
      recordTransitionFailure(store, {
        projectID: input.projectID,
        sessionID: input.sessionID ?? "",
        agent: input.agent ?? "software-engineer",
        action: "explore",
        error: error.code,
        workID: (input as { workID?: string }).workID ?? null,
      });
      return { ok: false, error: error.code };
    }
    throw error;
  }
}

export interface AttentionSignalView {
  id: string;
  projectID: string;
  sessionID: string;
  agent: string;
  kind: string;
  severity: string;
  workID: string;
  message: string;
  status: string;
  meta: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

interface AttentionSignalRow {
  id: string;
  project_id: string;
  session_id: string;
  agent: string;
  kind: string;
  severity: string;
  work_id: string;
  message: string;
  status: string;
  meta_json: string;
  created_at: number;
  updated_at: number;
}

function signalView(row: AttentionSignalRow): AttentionSignalView {
  return {
    id: row.id,
    projectID: row.project_id,
    sessionID: row.session_id,
    agent: row.agent,
    kind: row.kind,
    severity: row.severity,
    workID: row.work_id,
    message: row.message,
    status: row.status,
    meta: parseJson(row.meta_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listAttentionSignals(
  store: Store,
  projectID: string,
  options: { status?: string; sessionID?: string; agent?: string; kind?: string; limit?: number } = {},
): AttentionSignalView[] {
  const clauses = ["project_id = ?"];
  const params: Array<string | number> = [projectID];
  if (options.status) {
    clauses.push("status = ?");
    params.push(options.status);
  }
  if (options.kind) {
    clauses.push("kind = ?");
    params.push(options.kind);
  }
  if (options.sessionID !== undefined) {
    clauses.push("(session_id = ? OR session_id = '')");
    params.push(options.sessionID);
  }
  if (options.agent !== undefined) {
    clauses.push("(agent = ? OR agent = '')");
    params.push(options.agent);
  }
  const rows = store.all<AttentionSignalRow>(
    `SELECT * FROM attention_signals WHERE ${clauses.join(" AND ")} ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END, updated_at DESC LIMIT ?`,
    [...params, Math.max(1, Math.min(200, options.limit ?? 50))],
  );
  return rows.map(signalView);
}

export function ackAttentionSignal(
  store: Store,
  input: { projectID: string; id?: string; kind?: string; all?: boolean },
): { ok: true; acknowledged: number } | { ok: false; error: string } {
  const ts = now();
  if (input.id) {
    const result = store.run(
      "UPDATE attention_signals SET status = 'reconhecido', updated_at = ? WHERE id = ? AND project_id = ? AND status = 'pendente'",
      [ts, input.id, input.projectID],
    );
    const changes = (result as { changes?: number } | undefined)?.changes ?? 0;
    if (changes === 0) return { ok: false, error: "sinal_inexistente_ou_ja_reconhecido" };
    return { ok: true, acknowledged: changes };
  }
  if (!input.all && !input.kind) return { ok: false, error: "id_ou_kind_ou_all_obrigatorio" };
  const result = input.kind
    ? store.run(
        "UPDATE attention_signals SET status = 'reconhecido', updated_at = ? WHERE project_id = ? AND kind = ? AND status = 'pendente'",
        [ts, input.projectID, input.kind],
      )
    : store.run(
        "UPDATE attention_signals SET status = 'reconhecido', updated_at = ? WHERE project_id = ? AND status = 'pendente'",
        [ts, input.projectID],
      );
  const changes = (result as { changes?: number } | undefined)?.changes ?? 0;
  return { ok: true, acknowledged: changes };
}

const SCANNED_SIGNAL_KINDS = [
  "stalled",
  "blocked_work",
  "critical_task",
  "tool_errors",
  "failing_tests",
  "blocked_dependencies",
  "unverified_changes",
  "workspace_conflict",
  "stale_snapshot",
  "forgotten_suspended",
  "plan_blocked",
] as const;

/**
 * Monitor de atenção periférica determinístico (sem LLM): observa eventos do memd
 * (estagnação, bloqueios, tarefas críticas, erros de ferramenta, snapshots stale e runs
 * bloqueados), mantém sinais pendentes deduplicados em `attention_signals` e resolve
 * automaticamente sinais cuja condição desapareceu.
 */
export function scanAttentionSignals(
  store: Store,
  config: Config,
  projectID?: string,
): { created: number; updated: number; resolved: number; expired: number; signals: AttentionSignalView[] } {
  if (config.attention?.enabled === false) return { created: 0, updated: 0, resolved: 0, expired: 0, signals: [] };
  const ts = now();
  const projects = projectID
    ? store.all<{ id: string; directory: string }>("SELECT id, directory FROM projects WHERE id = ? AND excluded = 0", [projectID])
    : store.all<{ id: string; directory: string }>("SELECT id, directory FROM projects WHERE excluded = 0 ORDER BY id");
  let created = 0;
  let updated = 0;
  let resolved = 0;
  let expired = 0;
  const threshold = Math.max(1, config.attention?.reassessWithoutProgress ?? 2);
  const errorThreshold = Math.max(1, config.attention?.peripheralErrorThreshold ?? 3);
  const windowMs = Math.max(1, config.attention?.peripheralWindowMinutes ?? 15) * 60_000;
  const signalTtlMs = Math.max(1, config.attention?.peripheralSignalTtlMinutes ?? 60) * 60_000;
  const forgottenHours = Math.max(1, config.attention?.suspendedForgottenHours ?? 24);

  for (const project of projects) {
    const projectStates = store.all<AttentionStateRow>("SELECT * FROM attention_states WHERE project_id = ?", [project.id]);
    const info = gitInfo(project.directory);
    const touched = new Set<string>();
    const upsert = (
      state: { session_id: string; agent: string },
      kind: string,
      severity: string,
      workID: string,
      message: string,
      meta: Record<string, unknown> = {},
    ): void => {
      const key = `${state.session_id}|${state.agent}|${kind}|${workID}`;
      if (touched.has(key)) return;
      touched.add(key);
      const existing = store.get<AttentionSignalRow>(
        "SELECT * FROM attention_signals WHERE project_id = ? AND session_id = ? AND agent = ? AND kind = ? AND work_id = ? AND status = 'pendente' LIMIT 1",
        [project.id, state.session_id, state.agent, kind, workID],
      );
      if (existing) {
        if (existing.message !== message || existing.severity !== severity || existing.meta_json !== JSON.stringify(meta)) {
          store.run(
            "UPDATE attention_signals SET severity = ?, message = ?, meta_json = ?, updated_at = ? WHERE id = ?",
            [severity, message, JSON.stringify(meta), ts, existing.id],
          );
          updated++;
        }
        return;
      }
      store.run(
        `INSERT INTO attention_signals(id, project_id, session_id, agent, kind, severity, work_id, message, status, meta_json, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'pendente', ?, ?, ?)`,
        [randomId("asig"), project.id, state.session_id, state.agent, kind, severity, workID, message, JSON.stringify(meta), ts, ts],
      );
      created++;
    };

    // Recent tool errors are a per-project peripheral signal.
    const recentErrors = store.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM tool_evidence WHERE project_id = ? AND status = 'error' AND created_at >= ?",
      [project.id, ts - windowMs],
    )?.n ?? 0;
    const openTasks = store.all<{ id: string; title: string; detail: string | null }>(
      "SELECT id, title, detail FROM tasks WHERE project_id = ? AND state = 'aberta' ORDER BY created_at LIMIT 100",
      [project.id],
    );
    const criticalTasks = openTasks.filter((task) => isCriticalText(`${task.title} ${task.detail ?? ""}`));
    const suspended = listTaskSnapshots(store, project.id, { status: "suspenso", limit: 50 });
    const staleSuspended = suspended.filter((item) => {
      if (item.freshness === "desatualizado" || item.stale) return true;
      if (info.commit && item.sourceCommit && item.sourceCommit !== info.commit) return true;
      if (item.workFingerprint) {
        try {
          const details = findWorkDetails(store, project.id, item.workID, item.sessionID, item.agent);
          if (details.fingerprint && details.fingerprint !== item.workFingerprint) return true;
        } catch {
          // ignore
        }
      }
      return false;
    });

    for (const state of projectStates) {
      const base = { session_id: state.session_id, agent: state.agent };
      const activeWorkID = state.active_work_id ?? "";
      if (activeWorkID) {
        if (state.state === "REASSESS" || state.reassess_without_progress >= threshold) {
          upsert(
            base,
            "stalled",
            "warn",
            activeWorkID,
            `Foco ${activeWorkID} sem progresso verificado (${state.reassess_without_progress} reavaliação(ões) sem progresso).`,
            { state: state.state, reassessWithoutProgress: state.reassess_without_progress, threshold },
          );
        }
        if (activeWorkID.startsWith("step:")) {
          const [, planID, stepID] = activeWorkID.split(":");
          const step = stepID
            ? store.get<{ title: string; status: string }>("SELECT title, status FROM plan_steps WHERE id = ? AND plan_id = ?", [stepID, planID ?? ""])
            : undefined;
          const run = planID
            ? store.get<{ state: string; no_progress_cycles: number }>(
                "SELECT state, no_progress_cycles FROM plan_runs WHERE project_id = ? AND plan_id = ? ORDER BY updated_at DESC LIMIT 1",
                [project.id, planID],
              )
            : undefined;
          if (step?.status === "bloqueada" || run?.state === "blocked") {
            upsert(
              base,
              "blocked_work",
              "high",
              activeWorkID,
              `Trabalho ativo bloqueado: ${step?.title ?? activeWorkID}${run?.state === "blocked" ? " (run bloqueado)" : ""}.`,
              { stepStatus: step?.status, runState: run?.state, noProgressCycles: run?.no_progress_cycles ?? 0 },
            );
          }
        }
        if (recentErrors >= errorThreshold) {
          upsert(
            base,
            "tool_errors",
            "warn",
            activeWorkID,
            `${recentErrors} erro(s) de ferramenta nos últimos ${Math.round(windowMs / 60_000)} min durante o foco atual.`,
            { recentErrors, threshold: errorThreshold, windowMinutes: Math.round(windowMs / 60_000) },
          );
        }
      }
      if (!activeWorkID && recentErrors >= errorThreshold) {
        upsert(
          base,
          "tool_errors",
          "warn",
          "",
          `${recentErrors} erro(s) de ferramenta nos últimos ${Math.round(windowMs / 60_000)} min.`,
          { recentErrors, threshold: errorThreshold, windowMinutes: Math.round(windowMs / 60_000) },
        );
      }
      const activeTitle = (() => {
        if (!activeWorkID) return "";
        if (activeWorkID.startsWith("step:")) {
          const stepID = activeWorkID.split(":")[2] ?? "";
          return store.get<{ title: string }>("SELECT title FROM plan_steps WHERE id = ?", [stepID])?.title ?? activeWorkID;
        }
        if (activeWorkID.startsWith("task:")) {
          const taskID = activeWorkID.slice("task:".length);
          return store.get<{ title: string }>("SELECT title FROM tasks WHERE id = ?", [taskID])?.title ?? activeWorkID;
        }
        return activeWorkID;
      })();
      if (!activeWorkID || !isCriticalText(activeTitle)) {
        for (const task of criticalTasks) {
          if (activeWorkID === `task:${task.id}`) continue;
          upsert(
            base,
            "critical_task",
            "high",
            `task:${task.id}`,
            `Tarefa crítica aberta fora do foco atual: ${task.title}.`,
            { activeWorkID: activeWorkID || null, taskID: task.id },
          );
        }
      }
      for (const item of staleSuspended) {
        upsert(
          base,
          "stale_snapshot",
          "info",
          item.workID,
          `Tarefa suspensa ${item.title || item.workID} tem snapshot de commit anterior (${item.sourceCommit.slice(0, 8)}); revisar ao retomar.`,
          { snapshotID: item.id, sourceCommit: item.sourceCommit, currentCommit: info.commit },
        );
      }
    }

    // Blocked runs without an active state are still project-level peripheral signals.
    const blockedRuns = store.all<{ id: string; plan_id: string; session_id: string | null; state: string; no_progress_cycles: number }>(
      "SELECT id, plan_id, session_id, state, no_progress_cycles FROM plan_runs WHERE project_id = ? AND state = 'blocked' ORDER BY updated_at DESC LIMIT 10",
      [project.id],
    );
    for (const run of blockedRuns) {
      upsert(
        { session_id: run.session_id ?? "", agent: "software-engineer" },
        "plan_blocked",
        "high",
        `plan:${run.plan_id}`,
        `Run do plano ${run.plan_id} bloqueado (${run.no_progress_cycles} ciclo(s) sem progresso).`,
        { runID: run.id, noProgressCycles: run.no_progress_cycles },
      );
    }

    // E8.6: sinais periféricos adicionais (determinísticos, sem LLM, sem alterar foco/estado).
    const projectBase = { session_id: "", agent: "software-engineer" };
    const recentEvidence = store.all<{ tool: string; status: string; input_json: string; output_json: string }>(
      "SELECT tool, status, input_json, output_json FROM tool_evidence WHERE project_id = ? AND created_at >= ?",
      [project.id, ts - windowMs],
    );
    const testFailureNames = recentEvidence.filter(
      (item) =>
        item.status === "error" &&
        /test|pytest|jest|vitest|bun test|npm test|yarn test/i.test(
          `${item.tool} ${item.input_json} ${item.output_json}`,
        ),
    );
    if (testFailureNames.length > 0) {
      upsert(
        projectBase,
        "failing_tests",
        testFailureNames.length >= errorThreshold ? "high" : "warn",
        "",
        `${testFailureNames.length} falha(s) de teste/verificação nos últimos ${Math.round(windowMs / 60_000)} min.`,
        { count: testFailureNames.length, threshold: errorThreshold, windowMinutes: Math.round(windowMs / 60_000) },
      );
    }
    const activePlans = store.all<{ id: string }>(
      "SELECT id FROM plans WHERE project_id = ? AND status = 'ativo' ORDER BY updated_at DESC LIMIT 5",
      [project.id],
    );
    for (const plan of activePlans) {
      const stepRows = store.all<{ id: string; status: string; depends_on: string }>(
        "SELECT id, status, depends_on FROM plan_steps WHERE plan_id = ? AND project_id = ?",
        [plan.id, project.id],
      );
      const byID = new Map(stepRows.map((row) => [row.id, row]));
      for (const step of stepRows) {
        if (step.status !== "pendente" && step.status !== "fazendo") continue;
        const deps = parseList(step.depends_on);
        const blockedDeps = deps.filter((dep) => {
          const target = byID.get(dep);
          return !target || target.status === "bloqueada" || target.status === "suspensa";
        });
        if (blockedDeps.length > 0) {
          upsert(
            projectBase,
            "blocked_dependencies",
            "warn",
            `step:${plan.id}:${step.id}`,
            `Etapa ${step.id} aguarda dependência(s) bloqueada(s)/inexistente(s): ${blockedDeps.join(", ")}.`,
            { planID: plan.id, stepID: step.id, blockedDependencies: blockedDeps },
          );
        }
      }
    }
    const dirty = gitWorkingTreeDirty(project.directory, ["."]);
    if (dirty) {
      const recentTestSuccess = recentEvidence.some(
        (item) =>
          item.status !== "error" &&
          /test|pytest|jest|vitest|bun test|npm test|yarn test/i.test(
            `${item.tool} ${item.input_json} ${item.output_json}`,
          ),
      );
      if (!recentTestSuccess) {
        upsert(
          projectBase,
          "unverified_changes",
          "warn",
          "",
          "Alterações locais no worktree sem verificação de testes bem-sucedida recente.",
          { windowMinutes: Math.round(windowMs / 60_000) },
        );
      }
    }
    const conflicts = store.all<{ plan_id: string; step_id: string; n: number }>(
      `SELECT plan_id, step_id, COUNT(DISTINCT workspace_id) AS n
         FROM plan_step_attempts
        WHERE project_id = ? AND (finished_at IS NULL OR status = 'started')
        GROUP BY plan_id, step_id HAVING n > 1`,
      [project.id],
    );
    for (const conflict of conflicts) {
      upsert(
        projectBase,
        "workspace_conflict",
        "high",
        `step:${conflict.plan_id}:${conflict.step_id}`,
        `Etapa ${conflict.step_id} tem ${conflict.n} workspaces ativos distintos.`,
        { planID: conflict.plan_id, stepID: conflict.step_id, workspaces: conflict.n },
      );
    }
    for (const item of suspended) {
      const ageHours = (ts - item.updatedAt) / 3_600_000;
      if (ageHours >= forgottenHours) {
        upsert(
          { session_id: item.sessionID || "", agent: item.agent || "software-engineer" },
          "forgotten_suspended",
          "warn",
          item.workID,
          `Tarefa suspensa ${item.title || item.workID} sem retomada há ${Math.round(ageHours)}h.`,
          { snapshotID: item.id, ageHours: Number(ageHours.toFixed(2)), thresholdHours: forgottenHours },
        );
      }
    }

    // Auto-resolve pending scanner signals whose condition disappeared.
    const pending = store.all<AttentionSignalRow>(
      "SELECT * FROM attention_signals WHERE project_id = ? AND status = 'pendente'",
      [project.id],
    );
    for (const row of pending) {
      if (!(SCANNED_SIGNAL_KINDS as readonly string[]).includes(row.kind)) continue;
      const key = `${row.session_id}|${row.agent}|${row.kind}|${row.work_id}`;
      if (touched.has(key)) continue;
      const lastActivity = row.updated_at || row.created_at;
      if (ts - lastActivity > signalTtlMs) {
        store.run("UPDATE attention_signals SET status = 'expirado', updated_at = ? WHERE id = ?", [ts, row.id]);
        expired++;
      } else {
        store.run("UPDATE attention_signals SET status = 'resolvido', updated_at = ? WHERE id = ?", [ts, row.id]);
        resolved++;
      }
    }
  }
  const signals = projectID
    ? listAttentionSignals(store, projectID, { limit: 100 })
    : store.all<{ project_id: string }>("SELECT DISTINCT project_id FROM attention_signals WHERE status = 'pendente'")
        .flatMap((row) => listAttentionSignals(store, row.project_id, { status: "pendente", limit: 50 }));
  return { created, updated, resolved, expired, signals };
}

export interface AttentionCalibrationSuggestion {
  parameter: string;
  current: number;
  suggested: number;
  reason: string;
  evidence: Record<string, unknown>;
}

export interface AttentionCalibrationReport {
  projectID: string | null;
  generatedAt: number;
  minSamples: number;
  metrics: {
    decisions: number;
    progressEvents: number;
    focusSamples: number;
    focusSuccesses: number;
    focusFailures: number;
    focusSuccessRate: number;
    switchSamples: number;
    switchSuccesses: number;
    switchSuccessRate: number;
    resumeSamples: number;
    resumeSuccesses: number;
    resumeSuccessRate: number;
    staleResumes: number;
    staleResumeRate: number;
    avgSwitchCost: number;
    exploreCount: number;
  };
  suggestions: AttentionCalibrationSuggestion[];
  advice: string[];
  suggestedPatch: {
    hysteresis?: number;
    explorationBudget?: number;
    maxSuspendedPerAgent?: number;
    weights?: { switchCost?: number };
  };
  applied: false;
}

interface CalibrationDecisionRow {
  id: string;
  project_id: string;
  session_id: string;
  agent: string;
  action: string;
  from_work_id: string | null;
  to_work_id: string | null;
  switch_cost: number;
  progress_delta: number;
  meta_json: string;
  created_at: number;
}

/**
 * Calibração determinística e somente-leitura do AFM a partir de `attention_decisions`.
 * Avalia se trocas/retomadas foram seguidas de progresso verificado antes da próxima
 * mudança de foco e sugere ajustes limitados de histerese, custo de troca, exploração
 * e suspensões. Nunca altera a configuração automaticamente (`applied: false`).
 */
export function getAttentionCalibration(
  store: Store,
  config: Config,
  input: { projectID?: string; minSamples?: number } = {},
): AttentionCalibrationReport {
  const minSamples = Math.max(1, Math.min(50, input.minSamples ?? 2));
  const projectID = input.projectID ?? null;
  const rows = projectID
    ? store.all<CalibrationDecisionRow>(
        `SELECT id, project_id, session_id, agent, action, from_work_id, to_work_id, switch_cost, progress_delta, meta_json, created_at
           FROM attention_decisions WHERE project_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 5000`,
        [projectID],
      )
    : store.all<CalibrationDecisionRow>(
        `SELECT id, project_id, session_id, agent, action, from_work_id, to_work_id, switch_cost, progress_delta, meta_json, created_at
           FROM attention_decisions ORDER BY created_at ASC, rowid ASC LIMIT 5000`,
      );

  const groups = new Map<string, CalibrationDecisionRow[]>();
  for (const row of rows) {
    const key = `${row.project_id}|${row.session_id}|${row.agent}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }

  let progressEvents = 0;
  let switchSamples = 0;
  let switchSuccesses = 0;
  let resumeSamples = 0;
  let resumeSuccesses = 0;
  let staleResumes = 0;
  let switchCostSum = 0;
  let switchCostSamples = 0;
  let exploreCount = 0;
  const focusChanging = new Set(["switch", "resume", "suspend", "explore", "observe"]);

  for (const decisions of groups.values()) {
    let pending: CalibrationDecisionRow | null = null;
    const finalize = (success: boolean): void => {
      if (!pending) return;
      if (pending.action === "switch") {
        switchSamples++;
        if (success) switchSuccesses++;
      } else if (pending.action === "resume") {
        resumeSamples++;
        if (success) resumeSuccesses++;
      }
      pending = null;
    };
    for (const row of decisions) {
      if (row.action === "explore") exploreCount++;
      if (row.action === "resume" && row.meta_json.includes('"stale":true')) staleResumes++;
      if (focusChanging.has(row.action)) {
        finalize(false);
        if (row.action === "switch" || row.action === "resume") {
          pending = row;
          if (row.action === "switch") {
            switchCostSum += row.switch_cost ?? 0;
            switchCostSamples++;
          }
        }
        continue;
      }
      if (row.action === "continue" || row.action === "reconsider") {
        if ((row.progress_delta ?? 0) >= 0.05) {
          progressEvents++;
          finalize(true);
        }
      }
    }
    finalize(false);
  }

  const focusSamples = switchSamples + resumeSamples;
  const focusSuccesses = switchSuccesses + resumeSuccesses;
  const focusFailures = focusSamples - focusSuccesses;
  const focusSuccessRate = focusSamples > 0 ? focusSuccesses / focusSamples : 0;
  const switchSuccessRate = switchSamples > 0 ? switchSuccesses / switchSamples : 0;
  const resumeSuccessRate = resumeSamples > 0 ? resumeSuccesses / resumeSamples : 0;
  const staleResumeRate = resumeSamples > 0 ? staleResumes / resumeSamples : 0;
  const avgSwitchCost = switchCostSamples > 0 ? switchCostSum / switchCostSamples : 0;

  const metrics: AttentionCalibrationReport["metrics"] = {
    decisions: rows.length,
    progressEvents,
    focusSamples,
    focusSuccesses,
    focusFailures,
    focusSuccessRate: Number(focusSuccessRate.toFixed(3)),
    switchSamples,
    switchSuccesses,
    switchSuccessRate: Number(switchSuccessRate.toFixed(3)),
    resumeSamples,
    resumeSuccesses,
    resumeSuccessRate: Number(resumeSuccessRate.toFixed(3)),
    staleResumes,
    staleResumeRate: Number(staleResumeRate.toFixed(3)),
    avgSwitchCost: Number(avgSwitchCost.toFixed(3)),
    exploreCount,
  };

  const suggestions: AttentionCalibrationSuggestion[] = [];
  const advice: string[] = [];
  const suggestedPatch: AttentionCalibrationReport["suggestedPatch"] = {};
  const currentHysteresis = config.attention?.hysteresis ?? 12;
  const currentSwitchCostWeight = config.attention?.weights?.switchCost ?? -0.7;
  const currentExplorationBudget = config.attention?.explorationBudget ?? 3;
  const currentMaxSuspended = config.attention?.maxSuspendedPerAgent ?? 3;

  if (focusSamples >= minSamples && focusSuccessRate < 0.5) {
    const hysteresis = Math.min(40, Math.max(currentHysteresis + 3, Math.round(currentHysteresis * 1.25)));
    if (hysteresis > currentHysteresis) {
      suggestions.push({
        parameter: "hysteresis",
        current: currentHysteresis,
        suggested: hysteresis,
        reason: `Apenas ${Math.round(focusSuccessRate * 100)}% das mudanças de foco/retomadas foram seguidas de progresso verificado (${focusSuccesses}/${focusSamples}).`,
        evidence: { focusSamples, focusSuccesses, switchSamples, resumeSamples, focusSuccessRate: metrics.focusSuccessRate },
      });
      suggestedPatch.hysteresis = hysteresis;
    }
    const switchCostWeight = Math.max(-1.5, Math.min(-0.1, Number((currentSwitchCostWeight * 1.2).toFixed(2))));
    if (switchCostWeight < currentSwitchCostWeight) {
      suggestions.push({
        parameter: "weights.switchCost",
        current: currentSwitchCostWeight,
        suggested: switchCostWeight,
        reason: "Aumentar o peso negativo do custo de troca para reduzir alternâncias improdutivas.",
        evidence: { focusSuccessRate: metrics.focusSuccessRate, avgSwitchCost: metrics.avgSwitchCost },
      });
      suggestedPatch.weights = { switchCost: switchCostWeight };
    }
  }
  if (resumeSamples >= minSamples && resumeSuccessRate < 0.5 && currentMaxSuspended > 1) {
    const maxSuspended = Math.max(1, currentMaxSuspended - 1);
    suggestions.push({
      parameter: "maxSuspendedPerAgent",
      current: currentMaxSuspended,
      suggested: maxSuspended,
      reason: `Apenas ${Math.round(resumeSuccessRate * 100)}% das retomadas geraram progresso verificado (${resumeSuccesses}/${resumeSamples}).`,
      evidence: { resumeSamples, resumeSuccesses, resumeSuccessRate: metrics.resumeSuccessRate, staleResumes },
    });
    suggestedPatch.maxSuspendedPerAgent = maxSuspended;
  }
  if (staleResumes >= 2 && staleResumeRate >= 0.5) {
    advice.push(
      `Revalidar arquivos/evidências ao retomar: ${staleResumes} de ${resumeSamples} retomadas tinham snapshot stale (commit mudou).`,
    );
  }
  if (exploreCount >= 2 && focusSamples >= minSamples && focusSuccessRate < 0.5 && currentExplorationBudget > 1) {
    const explorationBudget = Math.max(1, currentExplorationBudget - 1);
    suggestions.push({
      parameter: "explorationBudget",
      current: currentExplorationBudget,
      suggested: explorationBudget,
      reason: `Exploração ocorreu ${exploreCount} vez(es) com baixa taxa de progresso após mudanças de foco.`,
      evidence: { exploreCount, focusSuccessRate: metrics.focusSuccessRate },
    });
    suggestedPatch.explorationBudget = explorationBudget;
  }
  if (suggestions.length === 0) {
    advice.push("Amostra insuficiente ou desempenho adequado: manter a configuração atual.");
  }

  return {
    projectID,
    generatedAt: now(),
    minSamples,
    metrics,
    suggestions,
    advice,
    suggestedPatch,
    applied: false,
  };
}

export interface AttentionMetrics {
  projectID: string;
  sessionID: string | null;
  agent: string | null;
  generatedAt: number;
  decisions: number;
  focusTimeMs: number;
  avgFocusMs: number;
  focusPeriods: number;
  switches: number;
  switchesWithoutProgress: number;
  suspensions: number;
  resumes: number;
  successfulResumes: number;
  staleResumes: number;
  tasksWaiting: number;
  tasksUnattended: number;
  verifiedProgress: number;
  criticalInterruptions: number;
  explorationsConsumed: number;
  checkpointsOutdated: number;
  peripheralSignals: {
    total: number;
    pending: number;
    acknowledged: number;
    resolved: number;
    expired: number;
    byKind: Record<string, number>;
    bySeverity: Record<string, number>;
  };
  transitionFailures: { total: number; byError: Record<string, number> };
  agingPerCycle: number;
}

interface MetricDecisionRow {
  action: string;
  from_state: string;
  to_state: string;
  from_work_id: string | null;
  to_work_id: string | null;
  progress_delta: number;
  meta_json: string;
  created_at: number;
}

/** Métricas sanitizadas do AFM (IDs/contadores/tempos/estados; nunca conteúdo de notas/turnos). */
export function getAttentionMetrics(
  store: Store,
  config: Config,
  input: { projectID: string; sessionID?: string; agent?: string; sinceMs?: number },
): AttentionMetrics {
  const projectID = input.projectID;
  const sessionID = input.sessionID ?? null;
  const agent = input.agent ?? null;
  const since = input.sinceMs ?? 0;
  const clauses = ["project_id = ?", "created_at >= ?"];
  const params: Array<string | number> = [projectID, since];
  if (sessionID !== null) {
    clauses.push("session_id = ?");
    params.push(sessionID);
  }
  if (agent !== null) {
    clauses.push("agent = ?");
    params.push(agent);
  }
  const decisions = store.all<MetricDecisionRow>(
    `SELECT action, from_state, to_state, from_work_id, to_work_id, progress_delta, meta_json, created_at
       FROM attention_decisions WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC, rowid ASC LIMIT 5000`,
    params,
  );
  const ts = now();
  let focusStart: number | null = null;
  let focusTimeMs = 0;
  let focusPeriods = 0;
  let switches = 0;
  let switchesWithoutProgress = 0;
  let pendingSwitch = false;
  let suspensions = 0;
  let resumes = 0;
  let staleResumes = 0;
  let verifiedProgress = 0;
  let criticalInterruptions = 0;
  let explorationsConsumed = 0;
  const closeFocus = (at: number): void => {
    if (focusStart !== null) {
      focusTimeMs += Math.max(0, at - focusStart);
      focusPeriods++;
      focusStart = null;
    }
  };
  for (const row of decisions) {
    const meta = parseJson(row.meta_json);
    if (row.action === "select" || row.action === "switch" || row.action === "resume") {
      closeFocus(row.created_at);
      focusStart = row.created_at;
    } else if (row.action === "suspend" || row.action === "reconsider" || row.action === "observe" || row.action === "explore") {
      closeFocus(row.created_at);
    }
    if (row.action === "switch") {
      switches++;
      if (pendingSwitch) switchesWithoutProgress++;
      pendingSwitch = true;
      if (meta.critical === true) criticalInterruptions++;
    } else if (row.action === "select") {
      if (meta.critical === true) criticalInterruptions++;
    } else if (row.action === "resume") {
      resumes++;
      if (meta.stale === true) staleResumes++;
      if (pendingSwitch) {
        switchesWithoutProgress++;
        pendingSwitch = false;
      }
    } else if (row.action === "suspend" || row.action === "reconsider" || row.action === "explore" || row.action === "observe") {
      if (pendingSwitch) {
        switchesWithoutProgress++;
        pendingSwitch = false;
      }
    } else if (row.action === "continue" || row.action === "reconsider") {
      if ((row.progress_delta ?? 0) >= 0.05) {
        verifiedProgress++;
        if (pendingSwitch) pendingSwitch = false;
      }
    }
    if (row.action === "suspend") suspensions++;
    if (row.action === "explore") explorationsConsumed++;
  }
  if (pendingSwitch) switchesWithoutProgress++;
  const current = readAttentionState(store, projectID, sessionID ?? "", agent ?? "software-engineer");
  if (current.state === "FOCUS") {
    focusStart = focusStart ?? current.last_decision_at ?? ts;
    closeFocus(ts);
  } else if (focusStart !== null) {
    closeFocus(ts);
  }
  const snapshots = listTaskSnapshots(store, projectID, {
    ...(sessionID !== null ? { sessionID } : {}),
    ...(agent !== null ? { agent } : {}),
    limit: 100,
  });
  const suspended = snapshots.filter((item) => item.status === "suspenso");
  const project = store.get<{ directory: string }>("SELECT directory FROM projects WHERE id = ?", [projectID]);
  const currentCommit = gitInfo(project?.directory ?? "").commit;
  const checkpointsOutdated = suspended.filter(
    (item) =>
      item.freshness === "desatualizado" ||
      item.stale ||
      Boolean(item.sourceCommit && currentCommit && item.sourceCommit !== currentCommit),
  ).length;
  const candidates = listAttentionCandidates(store, config, {
    projectID,
    sessionID: sessionID ?? "",
    agent: agent ?? "software-engineer",
  });
  const tasksUnattended = candidates.filter(
    (item) => item.aging >= 0.5 && item.eligibility !== "concluido" && item.eligibility !== "invalido",
  ).length;
  const signalClauses = ["project_id = ?"];
  const signalParams: Array<string | number> = [projectID];
  if (sessionID !== null) {
    signalClauses.push("(session_id = ? OR session_id = '')");
    signalParams.push(sessionID);
  }
  if (agent !== null) {
    signalClauses.push("(agent = ? OR agent = '')");
    signalParams.push(agent);
  }
  const signals = store.all<{ kind: string; severity: string; status: string }>(
    `SELECT kind, severity, status FROM attention_signals WHERE ${signalClauses.join(" AND ")}`,
    signalParams,
  );
  const peripheralSignals: AttentionMetrics["peripheralSignals"] = {
    total: signals.length,
    pending: 0,
    acknowledged: 0,
    resolved: 0,
    expired: 0,
    byKind: {},
    bySeverity: {},
  };
  for (const signal of signals) {
    if (signal.status === "pendente") peripheralSignals.pending++;
    else if (signal.status === "reconhecido") peripheralSignals.acknowledged++;
    else if (signal.status === "resolvido") peripheralSignals.resolved++;
    else if (signal.status === "expirado") peripheralSignals.expired++;
    peripheralSignals.byKind[signal.kind] = (peripheralSignals.byKind[signal.kind] ?? 0) + 1;
    peripheralSignals.bySeverity[signal.severity] = (peripheralSignals.bySeverity[signal.severity] ?? 0) + 1;
  }
  const failureClauses = ["project_id = ?", "created_at >= ?"];
  const failureParams: Array<string | number> = [projectID, since];
  if (sessionID !== null) {
    failureClauses.push("session_id = ?");
    failureParams.push(sessionID);
  }
  if (agent !== null) {
    failureClauses.push("agent = ?");
    failureParams.push(agent);
  }
  const failures = store.all<{ error: string }>(
    `SELECT error FROM attention_transition_failures WHERE ${failureClauses.join(" AND ")}`,
    failureParams,
  );
  const failureByError: Record<string, number> = {};
  for (const failure of failures) failureByError[failure.error] = (failureByError[failure.error] ?? 0) + 1;
  return {
    projectID,
    sessionID,
    agent,
    generatedAt: ts,
    decisions: decisions.length,
    focusTimeMs,
    avgFocusMs: focusPeriods > 0 ? Math.round(focusTimeMs / focusPeriods) : 0,
    focusPeriods,
    switches,
    switchesWithoutProgress,
    suspensions,
    resumes,
    successfulResumes: Math.max(0, resumes - staleResumes),
    staleResumes,
    tasksWaiting: suspended.length,
    tasksUnattended,
    verifiedProgress,
    criticalInterruptions,
    explorationsConsumed,
    checkpointsOutdated,
    peripheralSignals,
    transitionFailures: { total: failures.length, byError: failureByError },
    agingPerCycle: config.attention?.agingPerCycle ?? 2,
  };
}
