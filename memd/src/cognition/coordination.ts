/**
 * Núcleo determinístico de coordenação multi-agente (v0.7).
 *
 * - Persistência lógica apenas em tabelas aditivas:
 *   cognitive_coordinations / cognitive_tasks / cognitive_agents / cognitive_messages,
 *   mais cognitive_leases/cognitive_operations/cognitive_checkpoints/cognitive_events via Kernel.
 * - Sem LLM, sem rede, sem execução de agentes ou ferramentas.
 * - Nunca altera tabelas canônicas (plans, plan_steps, notes, tasks, whiteboard, checklist,
 *   attention_*, ledger_events, ...). Referências a plano/missão são apenas validadas.
 * - `advanceCoordination` não consome orçamento UCE (cycles/applications).
 */
import type { SqlParam, Store } from "../db.ts";
import { now, randomId } from "../util.ts";
import { getPlan } from "../core/plans.ts";
import { evaluateAcceptanceEvidence, type AcceptanceEvaluation } from "../core/evidence.ts";
import {
  acceptanceStillValid,
  checkDelegationIntegrity,
  firstTaskDelegation,
  latestDelegationRevision,
  latestTaskDelegation,
  recordTaskDelegation,
} from "./delegation.ts";
import { appendCognitiveEvent, canonicalJson } from "./events.ts";

export {
  acceptanceStillValid,
  checkDelegationIntegrity,
  firstTaskDelegation,
  latestDelegationRevision,
  latestTaskDelegation,
  recordTaskDelegation,
};
export {
  criteriaHash,
  criteriaSnapshot,
  latestAttemptBinding,
  listTaskDelegations,
  missionIdentityHash,
  missionMaterialChange,
  missionRequirementsHash,
} from "./delegation.ts";
export type {
  AcceptanceValidityInput,
  AcceptanceValidityResult,
  DelegationBasis,
  DelegationIntegrityResult,
  MissionCriterionSnapshot,
  TaskDelegationView,
} from "./delegation.ts";
import {
  acquireCognitiveLease,
  assertMissionMutable,
  createCognitiveCheckpoint,
  getCognitiveBudget,
  releaseCognitiveLease,
  requireCognitiveMission,
  runIdempotentOperation,
  verifyCognitiveLease,
} from "./kernel.ts";
import {
  CognitionError,
  DEFAULT_COORDINATION_LIMITS,
  type CognitiveBudgetRow,
  type CognitiveCheckpointRow,
  type CoordinationAgentRow,
  type CoordinationAgentView,
  type CoordinationCounts,
  type CoordinationLimits,
  type CoordinationMessageKind,
  type CoordinationMessageRow,
  type CoordinationMessageStatus,
  type CoordinationMessageView,
  type CoordinationNextAction,
  type CoordinationRow,
  type CoordinationStateView,
  type CoordinationTaskRow,
  type CoordinationTaskStatus,
  type CoordinationTaskView,
  type CoordinationView,
  type HaltOutcome,
} from "./types.ts";

const HALT_OUTCOMES: readonly string[] = ["SUCCESS", "PARTIAL", "FAILURE", "BLOCKED", "TERMINATED"];
const MESSAGE_KINDS: readonly string[] = ["TASK", "RESULT", "HANDOFF", "EVIDENCE", "REQUEST", "NOTICE"];
const ALL_TASK_STATUSES: readonly CoordinationTaskStatus[] = [
  "PENDING",
  "READY",
  "CLAIMED",
  "RUNNING",
  "SUBMITTED",
  "VERIFYING",
  "ACCEPTED",
  "FAILED",
  "BLOCKED",
  "CANCELLED",
];
const LEAD_EDITABLE_STATUSES: readonly string[] = ["PENDING", "READY", "BLOCKED", "CANCELLED"];
const ACTIVE_TASK_STATUSES: readonly CoordinationTaskStatus[] = [
  "READY",
  "CLAIMED",
  "RUNNING",
  "SUBMITTED",
  "VERIFYING",
];
const LEASE_RESOURCE_PREFIX = "task:";

// ---------------------------------------------------------------------------
// Helpers de parsing / validação
// ---------------------------------------------------------------------------

function parseJson(raw: string | null | undefined): unknown {
  if (raw === null || raw === undefined || raw === "") return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function parseStringList(raw: string | null | undefined): string[] {
  const parsed = parseJson(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === "string");
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new CognitionError("entrada_invalida", `${field} é obrigatório`, { field });
  }
  return value.trim();
}

function optionalTrimmed(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeStringList(raw: unknown, field: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new CognitionError("entrada_invalida", `${field} deve ser array`, { field });
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new CognitionError("entrada_invalida", `${field} deve conter strings`, { field });
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function optionalOperationID(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new CognitionError("entrada_invalida", "operationID deve ser string não vazia", { field: "operationID" });
  }
  return value.trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseCoordinationLimits(raw: string | null | undefined): CoordinationLimits {
  const base: CoordinationLimits = { ...DEFAULT_COORDINATION_LIMITS };
  const parsed = parseJson(raw);
  if (!isRecord(parsed)) return base;
  const pick = (key: keyof CoordinationLimits, min: number, max: number): number => {
    const value = parsed[key];
    if (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max) return value;
    return base[key];
  };
  return {
    maxTasks: pick("maxTasks", 1, 1000),
    maxAgents: pick("maxAgents", 1, 100),
    maxDepth: pick("maxDepth", 0, 10),
    maxAttempts: pick("maxAttempts", 1, 20),
    maxTicks: pick("maxTicks", 1, 1000),
    leaseTtlMs: pick("leaseTtlMs", 1, 86_400_000),
  };
}

function normalizeLimitsInput(raw: unknown): CoordinationLimits {
  const base: CoordinationLimits = { ...DEFAULT_COORDINATION_LIMITS };
  if (raw === undefined || raw === null) return base;
  if (!isRecord(raw)) {
    throw new CognitionError("entrada_invalida", "limits deve ser objeto", { field: "limits" });
  }
  const validate = (key: keyof CoordinationLimits, min: number, max: number): number => {
    const value = raw[key];
    if (value === undefined || value === null) return base[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      throw new CognitionError("entrada_invalida", `limits.${key} deve ser inteiro entre ${min} e ${max}`, {
        field: `limits.${key}`,
        min,
        max,
      });
    }
    return value;
  };
  return {
    maxTasks: validate("maxTasks", 1, 1000),
    maxAgents: validate("maxAgents", 1, 100),
    maxDepth: validate("maxDepth", 0, 10),
    maxAttempts: validate("maxAttempts", 1, 20),
    maxTicks: validate("maxTicks", 1, 1000),
    leaseTtlMs: validate("leaseTtlMs", 1, 86_400_000),
  };
}

// ---------------------------------------------------------------------------
// Conversores linha -> view
// ---------------------------------------------------------------------------

function rowToCoordinationView(row: CoordinationRow): CoordinationView {
  return {
    id: row.id,
    projectID: row.project_id,
    missionID: row.mission_id,
    planID: row.plan_id,
    state: row.state,
    stateVersion: row.state_version,
    limits: parseCoordinationLimits(row.limits_json),
    tickCount: row.tick_count,
    haltOutcome: row.halt_outcome,
    haltReason: row.halt_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    haltedAt: row.halted_at,
  };
}

function rowToTaskView(row: CoordinationTaskRow): CoordinationTaskView {
  return {
    id: row.id,
    coordinationID: row.coordination_id,
    projectID: row.project_id,
    missionID: row.mission_id,
    planID: row.plan_id,
    planStepID: row.plan_step_id,
    title: row.title,
    description: row.description,
    acceptance: row.acceptance,
    doneWhen: parseJson(row.done_when_json),
    roleRequired: row.role_required,
    dependsOn: parseStringList(row.depends_on_json),
    status: row.status,
    claimedBy: row.claimed_by,
    fencingToken: row.fencing_token,
    leaseExpiresAt: row.lease_expires_at,
    attemptCount: row.attempt_count,
    maxAttempts: row.max_attempts,
    payload: parseJson(row.payload_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToAgentView(row: CoordinationAgentRow): CoordinationAgentView {
  return {
    id: row.id,
    coordinationID: row.coordination_id,
    projectID: row.project_id,
    role: row.role,
    status: row.status,
    parentAgentID: row.parent_agent_id,
    depth: row.depth,
    budget: parseJson(row.budget_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastSeenAt: row.last_seen_at,
  };
}

function rowToMessageView(row: CoordinationMessageRow): CoordinationMessageView {
  return {
    id: row.id,
    coordinationID: row.coordination_id,
    projectID: row.project_id,
    fromAgentID: row.from_agent_id,
    toAgentID: row.to_agent_id,
    taskID: row.task_id,
    missionID: row.mission_id,
    kind: row.kind,
    payload: parseJson(row.payload_json),
    status: row.status,
    operationID: row.operation_id,
    createdAt: row.created_at,
    consumedAt: row.consumed_at,
  };
}

// ---------------------------------------------------------------------------
// Leitura / consultas internas
// ---------------------------------------------------------------------------

function getTaskRow(store: Store, coordinationID: string, taskID: string): CoordinationTaskRow | undefined {
  return store.get<CoordinationTaskRow>("SELECT * FROM cognitive_tasks WHERE id = ? AND coordination_id = ?", [
    taskID,
    coordinationID,
  ]);
}

function requireTaskRow(store: Store, coordinationID: string, taskID: string): CoordinationTaskRow {
  const row = getTaskRow(store, coordinationID, taskID);
  if (!row) {
    throw new CognitionError("tarefa_nao_encontrada", `tarefa não encontrada: ${taskID}`, {
      coordinationID,
      taskID,
    });
  }
  return row;
}

function getAgentRow(store: Store, coordinationID: string, agentID: string): CoordinationAgentRow | undefined {
  return store.get<CoordinationAgentRow>("SELECT * FROM cognitive_agents WHERE id = ? AND coordination_id = ?", [
    agentID,
    coordinationID,
  ]);
}

function requireAgentRow(store: Store, coordinationID: string, agentID: string): CoordinationAgentRow {
  const row = getAgentRow(store, coordinationID, agentID);
  if (!row) {
    throw new CognitionError("agente_nao_encontrado", `agente não encontrado: ${agentID}`, {
      coordinationID,
      agentID,
    });
  }
  return row;
}

function requireMessageRow(store: Store, coordinationID: string, messageID: string): CoordinationMessageRow {
  const row = store.get<CoordinationMessageRow>("SELECT * FROM cognitive_messages WHERE id = ? AND coordination_id = ?", [
    messageID,
    coordinationID,
  ]);
  if (!row) {
    throw new CognitionError("mensagem_nao_encontrada", `mensagem não encontrada: ${messageID}`, {
      coordinationID,
      messageID,
    });
  }
  return row;
}

function listTaskViews(store: Store, coordinationID: string): CoordinationTaskView[] {
  return store
    .all<CoordinationTaskRow>(
      "SELECT * FROM cognitive_tasks WHERE coordination_id = ? ORDER BY created_at ASC, rowid ASC",
      [coordinationID],
    )
    .map(rowToTaskView);
}

function listAgentViews(store: Store, coordinationID: string): CoordinationAgentView[] {
  return store
    .all<CoordinationAgentRow>(
      "SELECT * FROM cognitive_agents WHERE coordination_id = ? ORDER BY created_at ASC, rowid ASC",
      [coordinationID],
    )
    .map(rowToAgentView);
}

export function getCoordinationRow(
  store: Store,
  coordinationID: string,
  projectID?: string,
): CoordinationRow | undefined {
  const row = store.get<CoordinationRow>("SELECT * FROM cognitive_coordinations WHERE id = ?", [coordinationID]);
  if (!row) return undefined;
  if (projectID !== undefined && row.project_id !== projectID) return undefined;
  return row;
}

export function requireCoordinationRow(store: Store, coordinationID: string, projectID?: string): CoordinationRow {
  const id = requireNonEmpty(coordinationID, "coordinationID");
  const row = getCoordinationRow(store, id, projectID);
  if (!row) {
    throw new CognitionError("coordenacao_nao_encontrada", `coordenação não encontrada: ${id}`, {
      coordinationID: id,
      projectID: projectID ?? null,
    });
  }
  return row;
}

/** Coordenação encerrada (HALTED) é terminal: toda mutação falha com `coordenacao_haltada` (409). */
export function assertCoordinationMutable(store: Store, coordinationID: string, projectID?: string): CoordinationRow {
  const row = requireCoordinationRow(store, coordinationID, projectID);
  if (row.state === "HALTED") {
    throw new CognitionError("coordenacao_haltada", `coordenação encerrada (HALTED): ${row.id}`, {
      coordinationID: row.id,
      haltOutcome: row.halt_outcome,
      haltReason: row.halt_reason,
    });
  }
  return row;
}

export function getCoordination(
  store: Store,
  coordinationID: string,
  projectID?: string,
): CoordinationView | undefined {
  const row = getCoordinationRow(store, coordinationID, projectID);
  return row ? rowToCoordinationView(row) : undefined;
}

export function listCoordinations(store: Store, projectID: string, missionID?: string): CoordinationView[] {
  const rows = missionID
    ? store.all<CoordinationRow>(
        "SELECT * FROM cognitive_coordinations WHERE project_id = ? AND mission_id = ? ORDER BY created_at ASC, rowid DESC",
        [projectID, missionID],
      )
    : store.all<CoordinationRow>(
        "SELECT * FROM cognitive_coordinations WHERE project_id = ? ORDER BY created_at ASC, rowid DESC",
        [projectID],
      );
  return rows.map(rowToCoordinationView);
}

export interface ListMessagesInput {
  coordinationID: string;
  status?: CoordinationMessageStatus;
  toAgentID?: string;
  taskID?: string;
  kind?: CoordinationMessageKind;
}

export function listMessages(store: Store, input: ListMessagesInput): CoordinationMessageView[] {
  const coordinationID = requireNonEmpty(input.coordinationID, "coordinationID");
  const where: string[] = ["coordination_id = ?"];
  const params: SqlParam[] = [coordinationID];
  if (input.status !== undefined) {
    where.push("status = ?");
    params.push(input.status);
  }
  if (input.toAgentID !== undefined) {
    where.push("to_agent_id = ?");
    params.push(input.toAgentID);
  }
  if (input.taskID !== undefined) {
    where.push("task_id = ?");
    params.push(input.taskID);
  }
  if (input.kind !== undefined) {
    where.push("kind = ?");
    params.push(input.kind);
  }
  return store
    .all<CoordinationMessageRow>(
      `SELECT * FROM cognitive_messages WHERE ${where.join(" AND ")} ORDER BY created_at ASC, rowid ASC`,
      params,
    )
    .map(rowToMessageView);
}

function touchCoordination(store: Store, coordinationID: string, ts: number): void {
  store.run("UPDATE cognitive_coordinations SET state_version = state_version + 1, updated_at = ? WHERE id = ?", [
    ts,
    coordinationID,
  ]);
}

function emitCoordEvent(
  store: Store,
  coord: { id: string; project_id: string; mission_id: string },
  type: string,
  payload: Record<string, unknown>,
  actor?: string | null,
): void {
  appendCognitiveEvent(store, {
    projectID: coord.project_id,
    missionID: coord.mission_id,
    type,
    actor: actor ?? null,
    payload: { coordinationID: coord.id, ...payload },
  });
}

function withOperation<T>(
  store: Store,
  missionID: string,
  operationID: string | undefined,
  request: unknown,
  fn: () => T,
): T {
  if (operationID === undefined) return fn();
  return runIdempotentOperation(store, { missionID, operationID, request }, fn).response;
}

// ---------------------------------------------------------------------------
// Derivação de próximo passo (determinística)
// ---------------------------------------------------------------------------

interface DerivedStatus {
  nextAction: CoordinationNextAction;
  proposedOutcome: HaltOutcome | null;
  stalled: boolean;
  deadlock: boolean;
  nextTaskID: string | null;
  blockers: string[];
}

function deriveCoordinationStatus(
  store: Store,
  coord: CoordinationRow,
  tasks: CoordinationTaskView[],
): DerivedStatus {
  const limits = parseCoordinationLimits(coord.limits_json);
  if (coord.state === "HALTED") {
    return {
      nextAction: "HALTED",
      proposedOutcome: coord.halt_outcome,
      stalled: false,
      deadlock: false,
      nextTaskID: null,
      blockers: [],
    };
  }
  const stalled = coord.tick_count > limits.maxTicks;
  const allAccepted = tasks.length > 0 && tasks.every((task) => task.status === "ACCEPTED");
  const byID = new Map<string, CoordinationTaskView>();
  for (const task of tasks) byID.set(task.id, task);

  const blockers: string[] = [];
  for (const task of tasks) {
    if (task.status === "BLOCKED") {
      blockers.push(`task:${task.id}:bloqueada`);
    } else if (task.status === "PENDING") {
      for (const depID of task.dependsOn) {
        const dep = byID.get(depID);
        if (!dep) {
          blockers.push(`task:${task.id}:dependencia_invalida:${depID}`);
        } else if (dep.status !== "ACCEPTED") {
          const impossible = dep.status === "FAILED" || dep.status === "CANCELLED" || dep.status === "BLOCKED";
          blockers.push(`task:${task.id}:${impossible ? "dependencia_impossivel" : "aguardando"}:${depID}`);
        }
      }
    } else if (task.status === "FAILED") {
      blockers.push(`task:${task.id}:falhou`);
    } else if (task.status === "CANCELLED") {
      blockers.push(`task:${task.id}:cancelada`);
    }
  }

  if (stalled) {
    blockers.push("coord:max_ticks_excedido");
    return {
      nextAction: "HALT_RECOMMENDED",
      proposedOutcome: "BLOCKED",
      stalled: true,
      deadlock: false,
      nextTaskID: null,
      blockers,
    };
  }
  if (allAccepted) {
    let hasInvalidAcceptance = false;
    for (const task of tasks) {
      const validity = acceptanceStillValid(store, {
        taskID: task.id,
        projectID: coord.project_id,
        coordinationID: coord.id,
      });
      if (!validity.valid) {
        hasInvalidAcceptance = true;
        blockers.push(`task:${task.id}:aceite_invalido:${validity.reasons[0] ?? "invalidado"}`);
      }
    }
    if (hasInvalidAcceptance) {
      return {
        nextAction: "HALT_RECOMMENDED",
        proposedOutcome: "BLOCKED",
        stalled: false,
        deadlock: false,
        nextTaskID: null,
        blockers,
      };
    }
    return {
      nextAction: "HALT_RECOMMENDED",
      proposedOutcome: "SUCCESS",
      stalled: false,
      deadlock: false,
      nextTaskID: null,
      blockers,
    };
  }
  const ready = tasks.filter((task) => task.status === "READY");
  const active = tasks.filter((task) => ACTIVE_TASK_STATUSES.includes(task.status) && task.status !== "READY");
  const firstReady = ready[0];
  if (firstReady) {
    return {
      nextAction: "DISPATCH",
      proposedOutcome: null,
      stalled: false,
      deadlock: false,
      nextTaskID: firstReady.id,
      blockers,
    };
  }
  if (active.length > 0) {
    return {
      nextAction: "WAIT",
      proposedOutcome: null,
      stalled: false,
      deadlock: false,
      nextTaskID: null,
      blockers,
    };
  }
  if (tasks.length > 0) {
    blockers.push("coord:deadlock");
    return {
      nextAction: "HALT_RECOMMENDED",
      proposedOutcome: "BLOCKED",
      stalled: false,
      deadlock: true,
      nextTaskID: null,
      blockers,
    };
  }
  return {
    nextAction: "IDLE",
    proposedOutcome: null,
    stalled: false,
    deadlock: false,
    nextTaskID: null,
    blockers,
  };
}

export function getCoordinationView(store: Store, coordinationID: string, projectID?: string): CoordinationStateView {
  const row = requireCoordinationRow(store, coordinationID, projectID);
  const limits = parseCoordinationLimits(row.limits_json);
  const coordination = rowToCoordinationView(row);
  const tasks = listTaskViews(store, row.id);
  const agents = listAgentViews(store, row.id);
  const messages = listMessages(store, { coordinationID: row.id });
  const inbox = messages.filter((message) => message.status === "PENDING");
  const derived = deriveCoordinationStatus(store, row, tasks);
  const tasksByStatus = {} as Record<CoordinationTaskStatus, number>;
  for (const status of ALL_TASK_STATUSES) tasksByStatus[status] = 0;
  for (const task of tasks) tasksByStatus[task.status] += 1;
  const counts: CoordinationCounts = {
    tasks: tasks.length,
    agents: agents.length,
    messages: messages.length,
    pendingMessages: inbox.length,
    tasksByStatus,
  };
  const nextTask = derived.nextTaskID ? (tasks.find((task) => task.id === derived.nextTaskID) ?? null) : null;
  return {
    coordination,
    tasks,
    agents,
    messages,
    inbox,
    counts,
    nextTask,
    nextAction: derived.nextAction,
    proposedOutcome: derived.proposedOutcome,
    stalled: derived.stalled,
    deadlock: derived.deadlock,
    blockers: derived.blockers,
    limits,
    budget: getCognitiveBudget(store, row.mission_id) ?? null,
  };
}

// ---------------------------------------------------------------------------
// Criação de coordenação
// ---------------------------------------------------------------------------

export interface CreateCoordinationInput {
  projectID: string;
  missionID: string;
  planID?: string | null;
  limits?: Partial<CoordinationLimits> | Record<string, unknown>;
  operationID?: string;
  nowMs?: number;
}

export function createCoordination(store: Store, input: CreateCoordinationInput): CoordinationStateView {
  const projectID = requireNonEmpty(input.projectID, "projectID");
  const missionID = requireNonEmpty(input.missionID, "missionID");
  const limits = normalizeLimitsInput(input.limits);
  const requestedPlanID = optionalTrimmed(input.planID);
  const operationID = optionalOperationID(input.operationID);

  const run = (): CoordinationStateView =>
    store.tx(() => {
      const mission = requireCognitiveMission(store, missionID);
      if (mission.project_id !== projectID) {
        throw new CognitionError("missao_nao_encontrada", `missão não encontrada no projeto: ${missionID}`, {
          missionID,
          projectID,
        });
      }
      assertMissionMutable(store, missionID);
      const planID = requestedPlanID ?? optionalTrimmed(mission.plan_id);
      if (planID !== null && !getPlan(store, projectID, planID)) {
        throw new CognitionError("plano_inexistente", `plano não encontrado: ${planID}`, { projectID, planID });
      }
      const ts = input.nowMs ?? now();
      const id = randomId("crd");
      store.run(
        `INSERT INTO cognitive_coordinations(
           id, project_id, mission_id, plan_id, state, state_version, limits_json, tick_count,
           halt_outcome, halt_reason, created_at, updated_at, halted_at
         ) VALUES(?, ?, ?, ?, 'ACTIVE', 0, ?, 0, NULL, NULL, ?, ?, NULL)`,
        [id, projectID, missionID, planID, canonicalJson(limits), ts, ts],
      );
      emitCoordEvent(store, { id, project_id: projectID, mission_id: missionID }, "COORD.CREATED", {
        missionID,
        planID,
        limits,
      });
      return getCoordinationView(store, id, projectID);
    });

  const request = { op: "createCoordination", projectID, missionID, planID: requestedPlanID, limits };
  return withOperation(store, missionID, operationID, request, run);
}

// ---------------------------------------------------------------------------
// Agentes
// ---------------------------------------------------------------------------

export interface RegisterAgentInput {
  coordinationID: string;
  projectID?: string;
  role: string;
  parentAgentID?: string | null;
  budget?: unknown;
  operationID?: string;
  nowMs?: number;
}

export function registerAgent(store: Store, input: RegisterAgentInput): CoordinationAgentView {
  const coordinationID = requireNonEmpty(input.coordinationID, "coordinationID");
  const role = requireNonEmpty(input.role, "role");
  const parentAgentID = optionalTrimmed(input.parentAgentID);
  const operationID = optionalOperationID(input.operationID);
  const coord = requireCoordinationRow(store, coordinationID, input.projectID);

  const request = {
    op: "registerAgent",
    coordinationID: coord.id,
    role,
    parentAgentID,
    budget: input.budget === undefined ? null : input.budget,
  };
  return withOperation(store, coord.mission_id, operationID, request, () =>
    store.tx(() => {
      const current = assertCoordinationMutable(store, coord.id, input.projectID);
      const limits = parseCoordinationLimits(current.limits_json);
      let depth = 0;
      if (parentAgentID !== null) {
        const parent = requireAgentRow(store, current.id, parentAgentID);
        depth = parent.depth + 1;
      }
      if (depth > limits.maxDepth) {
        throw new CognitionError("profundidade_excedida", `profundidade ${depth} excede o limite ${limits.maxDepth}`, {
          coordinationID: current.id,
          depth,
          maxDepth: limits.maxDepth,
        });
      }
      const agentCount =
        store.get<{ c: number }>("SELECT COUNT(*) AS c FROM cognitive_agents WHERE coordination_id = ?", [current.id])
          ?.c ?? 0;
      if (agentCount >= limits.maxAgents) {
        throw new CognitionError("limite_agentes_excedido", `limite de agentes excedido (${limits.maxAgents})`, {
          coordinationID: current.id,
          limit: limits.maxAgents,
        });
      }
      const ts = input.nowMs ?? now();
      const id = randomId("cag");
      store.run(
        `INSERT INTO cognitive_agents(
           id, coordination_id, project_id, role, status, parent_agent_id, depth, budget_json,
           created_at, updated_at, last_seen_at
         ) VALUES(?, ?, ?, ?, 'IDLE', ?, ?, ?, ?, ?, ?)`,
        [
          id,
          current.id,
          current.project_id,
          role,
          parentAgentID,
          depth,
          canonicalJson(input.budget === undefined ? null : input.budget),
          ts,
          ts,
          ts,
        ],
      );
      touchCoordination(store, current.id, ts);
      emitCoordEvent(store, current, "COORD.AGENT.REGISTERED", {
        agentID: id,
        role,
        parentAgentID,
        depth,
      });
      return rowToAgentView(requireAgentRow(store, current.id, id));
    }),
  );
}

// ---------------------------------------------------------------------------
// Tarefas
// ---------------------------------------------------------------------------

function hasDependencyCycle(graph: Map<string, string[]>, startID: string): boolean {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    const deps = graph.get(id) ?? [];
    for (const dep of deps) {
      if (visit(dep)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  return visit(startID);
}

function validateDependencies(
  store: Store,
  coordinationID: string,
  taskID: string,
  deps: string[],
  allTasks?: CoordinationTaskRow[],
): void {
  for (const dep of deps) {
    if (dep === taskID) {
      throw new CognitionError("dependencia_invalida", `tarefa não pode depender de si mesma: ${dep}`, {
        coordinationID,
        taskID,
        dependency: dep,
      });
    }
    const row = store.get<{ id: string }>("SELECT id FROM cognitive_tasks WHERE id = ? AND coordination_id = ?", [
      dep,
      coordinationID,
    ]);
    if (!row) {
      throw new CognitionError("dependencia_invalida", `dependência inexistente: ${dep}`, {
        coordinationID,
        taskID,
        dependency: dep,
      });
    }
  }
  if (deps.length === 0) return;
  const rows =
    allTasks ??
    store.all<CoordinationTaskRow>("SELECT * FROM cognitive_tasks WHERE coordination_id = ?", [coordinationID]);
  const graph = new Map<string, string[]>();
  for (const row of rows) graph.set(row.id, parseStringList(row.depends_on_json));
  graph.set(taskID, deps);
  if (hasDependencyCycle(graph, taskID)) {
    throw new CognitionError("ciclo_dependencia", `ciclo de dependência detectado envolvendo ${taskID}`, {
      coordinationID,
      taskID,
      dependsOn: deps,
    });
  }
}

function missingAcceptedDependencies(store: Store, coordinationID: string, deps: string[]): string[] {
  const missing: string[] = [];
  for (const dep of deps) {
    const row = store.get<{ status: CoordinationTaskStatus }>(
      "SELECT status FROM cognitive_tasks WHERE id = ? AND coordination_id = ?",
      [dep, coordinationID],
    );
    if (!row || row.status !== "ACCEPTED") missing.push(dep);
  }
  return missing;
}

export interface AddTaskInput {
  id?: string;
  coordinationID: string;
  projectID?: string;
  operationID?: string;
  title: string;
  description?: string | null;
  acceptance?: string | null;
  doneWhen?: unknown;
  roleRequired?: string | null;
  dependsOn?: string[];
  planID?: string | null;
  planStepID?: string | null;
  missionID?: string | null;
  maxAttempts?: number;
  payload?: unknown;
  nowMs?: number;
}

export function addTask(store: Store, input: AddTaskInput): CoordinationTaskView {
  const coordinationID = requireNonEmpty(input.coordinationID, "coordinationID");
  const title = requireNonEmpty(input.title, "title");
  const explicitID = optionalTrimmed(input.id);
  const dependsOn = normalizeStringList(input.dependsOn, "dependsOn");
  const description = input.description === undefined ? undefined : input.description === null ? null : String(input.description);
  const acceptance = input.acceptance === undefined ? undefined : input.acceptance === null ? null : String(input.acceptance);
  const roleRequired = input.roleRequired === undefined ? undefined : optionalTrimmed(input.roleRequired);
  const planIDInput = input.planID === undefined ? undefined : optionalTrimmed(input.planID);
  const planStepID = optionalTrimmed(input.planStepID);
  const childMissionID = optionalTrimmed(input.missionID);
  const maxAttemptsInput = input.maxAttempts;
  if (
    maxAttemptsInput !== undefined &&
    (typeof maxAttemptsInput !== "number" || !Number.isInteger(maxAttemptsInput) || maxAttemptsInput < 1 || maxAttemptsInput > 100)
  ) {
    throw new CognitionError("entrada_invalida", "maxAttempts deve ser inteiro entre 1 e 100", {
      field: "maxAttempts",
    });
  }
  const doneWhen = input.doneWhen === undefined ? null : input.doneWhen;
  const payload = input.payload === undefined ? null : input.payload;
  const operationID = optionalOperationID(input.operationID);
  const coord = requireCoordinationRow(store, coordinationID, input.projectID);

  const request = {
    op: "addTask",
    coordinationID: coord.id,
    id: explicitID,
    title,
    description: description ?? null,
    acceptance: acceptance ?? null,
    doneWhen,
    roleRequired: roleRequired ?? null,
    dependsOn,
    planID: planIDInput ?? null,
    planStepID,
    missionID: childMissionID,
    maxAttempts: maxAttemptsInput ?? null,
    payload,
  };

  return withOperation(store, coord.mission_id, operationID, request, () =>
    store.tx(() => {
      const current = assertCoordinationMutable(store, coord.id, input.projectID);
      const limits = parseCoordinationLimits(current.limits_json);
      const taskCount =
        store.get<{ c: number }>("SELECT COUNT(*) AS c FROM cognitive_tasks WHERE coordination_id = ?", [current.id])
          ?.c ?? 0;
      if (taskCount >= limits.maxTasks) {
        throw new CognitionError("limite_tarefas_excedido", `limite de tarefas excedido (${limits.maxTasks})`, {
          coordinationID: current.id,
          limit: limits.maxTasks,
        });
      }
      const id = explicitID ?? randomId("ctk");
      if (explicitID !== null) {
        const existing = getTaskRow(store, current.id, explicitID);
        if (existing) {
          throw new CognitionError("entrada_invalida", `id de tarefa já existe na coordenação: ${explicitID}`, {
            field: "id",
            coordinationID: current.id,
            taskID: explicitID,
          });
        }
      }
      validateDependencies(store, current.id, id, dependsOn);

      // Plano / etapa: apenas valida referência, nunca altera plans/plan_steps.
      let planID: string | null = current.plan_id;
      if (planIDInput !== undefined) {
        planID = planIDInput;
        if (planID !== null && !getPlan(store, current.project_id, planID)) {
          throw new CognitionError("plano_inexistente", `plano não encontrado: ${planID}`, {
            projectID: current.project_id,
            planID,
          });
        }
      }
      if (planStepID !== null) {
        if (planID === null) {
          const mission = requireCognitiveMission(store, current.mission_id);
          planID = optionalTrimmed(mission.plan_id);
        }
        if (planID === null) {
          throw new CognitionError("plano_inexistente", "planStepID exige um plano associado", {
            coordinationID: current.id,
            planStepID,
          });
        }
        const plan = getPlan(store, current.project_id, planID);
        if (!plan) {
          throw new CognitionError("plano_inexistente", `plano não encontrado: ${planID}`, {
            projectID: current.project_id,
            planID,
          });
        }
        if (!plan.steps.some((step) => step.id === planStepID)) {
          throw new CognitionError("entrada_invalida", `passo não encontrado no plano: ${planStepID}`, {
            field: "planStepID",
            planID,
            planStepID,
          });
        }
      }
      if (childMissionID !== null) {
        const childMission = requireCognitiveMission(store, childMissionID);
        if (childMission.project_id !== current.project_id) {
          throw new CognitionError("missao_nao_encontrada", `missão não encontrada no projeto: ${childMissionID}`, {
            missionID: childMissionID,
            projectID: current.project_id,
          });
        }
      }

      const ts = input.nowMs ?? now();
      const status: CoordinationTaskStatus = dependsOn.length === 0 ? "READY" : "PENDING";
      const maxAttempts = maxAttemptsInput ?? limits.maxAttempts;
      store.run(
        `INSERT INTO cognitive_tasks(
           id, coordination_id, project_id, mission_id, plan_id, plan_step_id, title, description, acceptance,
           done_when_json, role_required, depends_on_json, status, claimed_by, fencing_token, lease_expires_at,
           attempt_count, max_attempts, payload_json, created_at, updated_at
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, ?, ?, ?, ?)`,
        [
          id,
          current.id,
          current.project_id,
          childMissionID,
          planID,
          planStepID,
          title,
          description ?? null,
          acceptance ?? null,
          canonicalJson(doneWhen),
          roleRequired ?? null,
          canonicalJson(dependsOn),
          status,
          maxAttempts,
          canonicalJson(payload),
          ts,
          ts,
        ],
      );
      const taskRow = requireTaskRow(store, current.id, id);
      const payloadRecord = isRecord(payload) ? payload : null;
      recordTaskDelegation(store, {
        taskRow,
        kind: "delegation",
        attemptCount: 0,
        ...(payloadRecord && typeof payloadRecord.promptManifestID === "string"
          ? { manifestID: payloadRecord.promptManifestID }
          : {}),
        nowMs: ts,
      });
      touchCoordination(store, current.id, ts);
      emitCoordEvent(store, current, "COORD.TASK.ADDED", {
        taskID: id,
        title,
        status,
        dependsOn,
        roleRequired: roleRequired ?? null,
        planID,
        planStepID,
        missionID: childMissionID,
      });
      return rowToTaskView(taskRow);
    }),
  );
}

export interface UpdateTaskInput {
  coordinationID: string;
  projectID?: string;
  taskID: string;
  operationID?: string;
  title?: string;
  description?: string | null;
  acceptance?: string | null;
  doneWhen?: unknown;
  roleRequired?: string | null;
  status?: CoordinationTaskStatus;
  dependsOn?: string[];
  nowMs?: number;
}

export function updateTask(store: Store, input: UpdateTaskInput): CoordinationTaskView {
  const coordinationID = requireNonEmpty(input.coordinationID, "coordinationID");
  const taskID = requireNonEmpty(input.taskID, "taskID");
  const operationID = optionalOperationID(input.operationID);
  const titleInput = input.title === undefined ? undefined : requireNonEmpty(input.title, "title");
  const dependsOnInput = input.dependsOn === undefined ? undefined : normalizeStringList(input.dependsOn, "dependsOn");
  const coord = requireCoordinationRow(store, coordinationID, input.projectID);

  const request = {
    op: "updateTask",
    coordinationID: coord.id,
    taskID,
    title: titleInput ?? null,
    hasDescription: input.description !== undefined,
    description: input.description === undefined ? null : input.description,
    hasAcceptance: input.acceptance !== undefined,
    acceptance: input.acceptance === undefined ? null : input.acceptance,
    hasDoneWhen: input.doneWhen !== undefined,
    doneWhen: input.doneWhen === undefined ? null : input.doneWhen,
    hasRoleRequired: input.roleRequired !== undefined,
    roleRequired: input.roleRequired === undefined ? null : input.roleRequired,
    status: input.status ?? null,
    dependsOn: dependsOnInput ?? null,
  };

  return withOperation(store, coord.mission_id, operationID, request, () =>
    store.tx(() => {
      const current = assertCoordinationMutable(store, coord.id, input.projectID);
      const task = requireTaskRow(store, current.id, taskID);
      if (!["PENDING", "READY", "BLOCKED", "CANCELLED"].includes(task.status)) {
        throw new CognitionError("transicao_invalida", `tarefa em estado não editável: ${task.status}`, {
          coordinationID: current.id,
          taskID: task.id,
          status: task.status,
        });
      }
      const currentDeps = parseStringList(task.depends_on_json);
      let nextDeps = currentDeps;
      if (dependsOnInput !== undefined) {
        const allRows = store.all<CoordinationTaskRow>("SELECT * FROM cognitive_tasks WHERE coordination_id = ?", [
          current.id,
        ]);
        validateDependencies(store, current.id, task.id, dependsOnInput, allRows);
        nextDeps = dependsOnInput;
      }

      let nextStatus: CoordinationTaskStatus = task.status;
      if (input.status !== undefined) {
        if (!LEAD_EDITABLE_STATUSES.includes(input.status)) {
          throw new CognitionError("transicao_invalida", `transição manual para ${input.status} não permitida`, {
            coordinationID: current.id,
            taskID: task.id,
            status: input.status,
          });
        }
        if (input.status === "READY") {
          const missing = missingAcceptedDependencies(store, current.id, nextDeps);
          if (missing.length > 0) {
            throw new CognitionError("tarefa_nao_pronta", `dependências não aceitas: ${missing.join(", ")}`, {
              coordinationID: current.id,
              taskID: task.id,
              missing,
            });
          }
        }
        nextStatus = input.status;
      } else if (dependsOnInput !== undefined && (task.status === "PENDING" || task.status === "READY")) {
        const missing = missingAcceptedDependencies(store, current.id, nextDeps);
        nextStatus = missing.length === 0 ? "READY" : "PENDING";
      }

      const sets: string[] = [];
      const params: SqlParam[] = [];
      const changed: string[] = [];
      const push = (column: string, value: SqlParam, field: string): void => {
        sets.push(`${column} = ?`);
        params.push(value);
        changed.push(field);
      };
      if (titleInput !== undefined) push("title", titleInput, "title");
      if (input.description !== undefined) push("description", input.description, "description");
      if (input.acceptance !== undefined) push("acceptance", input.acceptance, "acceptance");
      if (input.doneWhen !== undefined) {
        push("done_when_json", canonicalJson(input.doneWhen === null ? null : input.doneWhen), "doneWhen");
      }
      if (input.roleRequired !== undefined) push("role_required", optionalTrimmed(input.roleRequired), "roleRequired");
      if (dependsOnInput !== undefined) push("depends_on_json", canonicalJson(nextDeps), "dependsOn");
      if (nextStatus !== task.status) push("status", nextStatus, "status");
      if (sets.length === 0) return rowToTaskView(task);
      const ts = input.nowMs ?? now();
      push("updated_at", ts, "updatedAt");
      params.push(task.id);
      store.run(`UPDATE cognitive_tasks SET ${sets.join(", ")} WHERE id = ?`, params);
      const updatedTaskRow = requireTaskRow(store, current.id, task.id);
      if (input.doneWhen !== undefined) {
        recordTaskDelegation(store, {
          taskRow: updatedTaskRow,
          kind: "delegation",
          attemptCount: 0,
          manifestID: latestDelegationRevision(store, task.id)?.manifestID,
          nowMs: ts,
        });
      }
      touchCoordination(store, current.id, ts);
      emitCoordEvent(store, current, "COORD.TASK.UPDATED", {
        taskID: task.id,
        fields: changed,
        status: nextStatus,
      });
      return rowToTaskView(updatedTaskRow);
    }),
  );
}

// ---------------------------------------------------------------------------
// Claim / release / submit (lease Kernel por tarefa)
// ---------------------------------------------------------------------------

export interface ClaimTaskInput {
  coordinationID: string;
  projectID?: string;
  taskID: string;
  agentID: string;
  operationID?: string;
  ttlMs?: number;
  nowMs?: number;
}

export interface ClaimTaskResult {
  task: CoordinationTaskView;
  agent: CoordinationAgentView;
  lease: {
    resourceID: string;
    projectID: string;
    sessionID: string;
    fencingToken: number;
    expiresAt: number;
  };
}

export function claimTask(store: Store, input: ClaimTaskInput): ClaimTaskResult {
  const coordinationID = requireNonEmpty(input.coordinationID, "coordinationID");
  const taskID = requireNonEmpty(input.taskID, "taskID");
  const agentID = requireNonEmpty(input.agentID, "agentID");
  const ttlInput = input.ttlMs;
  if (
    ttlInput !== undefined &&
    (typeof ttlInput !== "number" || !Number.isInteger(ttlInput) || ttlInput < 1 || ttlInput > 86_400_000)
  ) {
    throw new CognitionError("entrada_invalida", "ttlMs deve ser inteiro positivo", { field: "ttlMs" });
  }
  const operationID = optionalOperationID(input.operationID);
  const coord = requireCoordinationRow(store, coordinationID, input.projectID);

  const request = {
    op: "claimTask",
    coordinationID: coord.id,
    taskID,
    agentID,
    ttlMs: ttlInput ?? null,
  };

  return withOperation(store, coord.mission_id, operationID, request, () =>
    store.tx(() => {
      const current = assertCoordinationMutable(store, coord.id, input.projectID);
      const limits = parseCoordinationLimits(current.limits_json);
      const agent = requireAgentRow(store, current.id, agentID);
      const task = requireTaskRow(store, current.id, taskID);
      if (task.status === "PENDING") {
        throw new CognitionError("tarefa_nao_pronta", `tarefa ainda não está pronta: ${task.id}`, {
          coordinationID: current.id,
          taskID: task.id,
          status: task.status,
        });
      }
      if (task.status === "CLAIMED" || task.status === "RUNNING") {
        throw new CognitionError("tarefa_em_uso", `tarefa já reivindicada: ${task.id}`, {
          coordinationID: current.id,
          taskID: task.id,
          holder: {
            agentID: task.claimed_by,
            fencingToken: task.fencing_token,
            leaseExpiresAt: task.lease_expires_at,
          },
        });
      }
      if (task.attempt_count >= task.max_attempts) {
        throw new CognitionError("tentativas_excedidas", `tentativas esgotadas para a tarefa: ${task.id}`, {
          coordinationID: current.id,
          taskID: task.id,
          attemptCount: task.attempt_count,
          maxAttempts: task.max_attempts,
        });
      }
      if (task.status !== "READY") {
        throw new CognitionError("transicao_invalida", `tarefa não pode ser reivindicada em ${task.status}`, {
          coordinationID: current.id,
          taskID: task.id,
          status: task.status,
        });
      }
      if (task.role_required !== null && task.role_required !== agent.role) {
        throw new CognitionError(
          "papel_incompativel",
          `papel ${agent.role} incompatível com o exigido ${task.role_required}`,
          {
            coordinationID: current.id,
            taskID: task.id,
            agentID: agent.id,
            requiredRole: task.role_required,
            actualRole: agent.role,
          },
        );
      }
      const ts = input.nowMs ?? now();
      const ttlMs = ttlInput ?? limits.leaseTtlMs;
      const resourceID = `${LEASE_RESOURCE_PREFIX}${task.id}`;
      const acquired = acquireCognitiveLease(store, {
        projectID: current.project_id,
        resourceID,
        sessionID: agent.id,
        ttlMs,
        nowMs: ts,
      });
      if (!acquired.ok) {
        throw new CognitionError("tarefa_em_uso", `tarefa em uso: ${task.id}`, {
          coordinationID: current.id,
          taskID: task.id,
          error: acquired.error,
          holder: {
            agentID: acquired.holder.owner_session_id,
            fencingToken: acquired.holder.fencing_token,
            leaseExpiresAt: acquired.holder.expires_at,
          },
        });
      }
      const lease = acquired.lease;
      const nextAttempt = task.attempt_count + 1;
      store.run(
        `UPDATE cognitive_tasks
         SET status = 'CLAIMED', claimed_by = ?, fencing_token = ?, lease_expires_at = ?,
             attempt_count = ?, updated_at = ?
         WHERE id = ?`,
        [agent.id, lease.fencing_token, lease.expires_at, nextAttempt, ts, task.id],
      );
      recordTaskDelegation(store, {
        taskRow: requireTaskRow(store, current.id, task.id),
        kind: "attempt",
        attemptCount: nextAttempt,
        manifestID: latestTaskDelegation(store, task.id)?.manifestID,
        nowMs: ts,
      });
      store.run("UPDATE cognitive_agents SET status = 'BUSY', updated_at = ?, last_seen_at = ? WHERE id = ?", [
        ts,
        ts,
        agent.id,
      ]);
      touchCoordination(store, current.id, ts);
      emitCoordEvent(
        store,
        current,
        "COORD.CLAIMED",
        {
          taskID: task.id,
          agentID: agent.id,
          attemptCount: nextAttempt,
          fencingToken: lease.fencing_token,
          leaseExpiresAt: lease.expires_at,
        },
        agent.id,
      );
      return {
        task: rowToTaskView(requireTaskRow(store, current.id, task.id)),
        agent: rowToAgentView(requireAgentRow(store, current.id, agent.id)),
        lease: {
          resourceID,
          projectID: current.project_id,
          sessionID: agent.id,
          fencingToken: lease.fencing_token,
          expiresAt: lease.expires_at,
        },
      };
    }),
  );
}

export interface ReleaseTaskInput {
  coordinationID: string;
  projectID?: string;
  taskID: string;
  agentID: string;
  operationID?: string;
  reason?: string | null;
  nowMs?: number;
}

export interface ReleaseTaskResult {
  task: CoordinationTaskView;
  agent: CoordinationAgentView;
}

export function releaseTask(store: Store, input: ReleaseTaskInput): ReleaseTaskResult {
  const coordinationID = requireNonEmpty(input.coordinationID, "coordinationID");
  const taskID = requireNonEmpty(input.taskID, "taskID");
  const agentID = requireNonEmpty(input.agentID, "agentID");
  const reason = optionalTrimmed(input.reason);
  const operationID = optionalOperationID(input.operationID);
  const coord = requireCoordinationRow(store, coordinationID, input.projectID);

  const request = {
    op: "releaseTask",
    coordinationID: coord.id,
    taskID,
    agentID,
    reason,
  };

  return withOperation(store, coord.mission_id, operationID, request, () =>
    store.tx(() => {
      const current = assertCoordinationMutable(store, coord.id, input.projectID);
      const agent = requireAgentRow(store, current.id, agentID);
      const task = requireTaskRow(store, current.id, taskID);
      if (task.status !== "CLAIMED" && task.status !== "RUNNING") {
        throw new CognitionError("transicao_invalida", `tarefa não está reivindicada: ${task.status}`, {
          coordinationID: current.id,
          taskID: task.id,
          status: task.status,
        });
      }
      if (task.claimed_by !== agent.id) {
        throw new CognitionError("tarefa_em_uso", `tarefa reivindicada por outro agente: ${task.claimed_by ?? "?"}`, {
          coordinationID: current.id,
          taskID: task.id,
          holder: {
            agentID: task.claimed_by,
            fencingToken: task.fencing_token,
            leaseExpiresAt: task.lease_expires_at,
          },
        });
      }
      const resourceID = `${LEASE_RESOURCE_PREFIX}${task.id}`;
      const releaseArgs: {
        resourceID: string;
        projectID: string;
        sessionID: string;
        fencingToken?: number;
      } = {
        resourceID,
        projectID: current.project_id,
        sessionID: agent.id,
      };
      if (task.fencing_token !== null) releaseArgs.fencingToken = task.fencing_token;
      const released = releaseCognitiveLease(store, releaseArgs);
      if (!released) {
        throw new CognitionError("tarefa_em_uso", `lease inválido ao liberar tarefa: ${task.id}`, {
          coordinationID: current.id,
          taskID: task.id,
          agentID: agent.id,
          cause: "lease_fenced",
        });
      }
      const ts = input.nowMs ?? now();
      const nextStatus: CoordinationTaskStatus = task.attempt_count < task.max_attempts ? "READY" : "FAILED";
      store.run(
        `UPDATE cognitive_tasks
         SET status = ?, claimed_by = NULL, fencing_token = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE id = ?`,
        [nextStatus, ts, task.id],
      );
      store.run(
        `UPDATE cognitive_agents
         SET status = CASE WHEN status = 'STOPPED' THEN 'STOPPED' ELSE 'IDLE' END,
             updated_at = ?, last_seen_at = ?
         WHERE id = ?`,
        [ts, ts, agent.id],
      );
      touchCoordination(store, current.id, ts);
      emitCoordEvent(
        store,
        current,
        "COORD.RELEASED",
        { taskID: task.id, agentID: agent.id, reason, status: nextStatus },
        agent.id,
      );
      return {
        task: rowToTaskView(requireTaskRow(store, current.id, task.id)),
        agent: rowToAgentView(requireAgentRow(store, current.id, agent.id)),
      };
    }),
  );
}

export interface SubmitTaskInput {
  coordinationID: string;
  projectID?: string;
  taskID: string;
  agentID: string;
  operationID?: string;
  summary?: string | null;
  evidenceRefs?: string[];
  payload?: unknown;
  nowMs?: number;
}

export interface SubmitTaskResult {
  task: CoordinationTaskView;
  agent: CoordinationAgentView;
}

export function submitTask(store: Store, input: SubmitTaskInput): SubmitTaskResult {
  const coordinationID = requireNonEmpty(input.coordinationID, "coordinationID");
  const taskID = requireNonEmpty(input.taskID, "taskID");
  const agentID = requireNonEmpty(input.agentID, "agentID");
  const evidenceRefs = normalizeStringList(input.evidenceRefs, "evidenceRefs");
  const summary = input.summary === undefined || input.summary === null ? null : String(input.summary);
  const payload = input.payload === undefined ? null : input.payload;
  const operationID = optionalOperationID(input.operationID);
  const coord = requireCoordinationRow(store, coordinationID, input.projectID);

  const request = {
    op: "submitTask",
    coordinationID: coord.id,
    taskID,
    agentID,
    summary,
    evidenceRefs,
    payload,
  };

  return withOperation(store, coord.mission_id, operationID, request, () =>
    store.tx(() => {
      const current = assertCoordinationMutable(store, coord.id, input.projectID);
      const agent = requireAgentRow(store, current.id, agentID);
      const task = requireTaskRow(store, current.id, taskID);
      if (task.status !== "CLAIMED" && task.status !== "RUNNING") {
        throw new CognitionError("transicao_invalida", `tarefa não está em execução: ${task.status}`, {
          coordinationID: current.id,
          taskID: task.id,
          status: task.status,
        });
      }
      if (task.claimed_by !== agent.id) {
        throw new CognitionError("tarefa_em_uso", `tarefa reivindicada por outro agente: ${task.claimed_by ?? "?"}`, {
          coordinationID: current.id,
          taskID: task.id,
          holder: {
            agentID: task.claimed_by,
            fencingToken: task.fencing_token,
            leaseExpiresAt: task.lease_expires_at,
          },
        });
      }
      const ts = input.nowMs ?? now();
      const resourceID = `${LEASE_RESOURCE_PREFIX}${task.id}`;
      try {
        verifyCognitiveLease(store, {
          resourceID,
          projectID: current.project_id,
          sessionID: agent.id,
          ...(task.fencing_token !== null ? { fencingToken: task.fencing_token } : {}),
          nowMs: ts,
        });
      } catch (error) {
        if (error instanceof CognitionError) {
          throw new CognitionError("tarefa_em_uso", `lease inválido para submissão: ${task.id}`, {
            coordinationID: current.id,
            taskID: task.id,
            agentID: agent.id,
            cause: error.code,
          });
        }
        throw error;
      }
      const released = releaseCognitiveLease(store, {
        resourceID,
        projectID: current.project_id,
        sessionID: agent.id,
        ...(task.fencing_token !== null ? { fencingToken: task.fencing_token } : {}),
      });
      if (!released) {
        throw new CognitionError("tarefa_em_uso", `lease inválido ao liberar submissão: ${task.id}`, {
          coordinationID: current.id,
          taskID: task.id,
          agentID: agent.id,
          cause: "lease_fenced",
        });
      }
      const resultPayload = {
        summary,
        evidenceRefs,
        submittedBy: agent.id,
        submittedAt: ts,
        payload,
      };
      store.run(
        `UPDATE cognitive_tasks
         SET status = 'SUBMITTED', payload_json = ?, fencing_token = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE id = ?`,
        [canonicalJson(resultPayload), ts, task.id],
      );
      store.run(
        `UPDATE cognitive_agents
         SET status = CASE WHEN status = 'STOPPED' THEN 'STOPPED' ELSE 'IDLE' END,
             updated_at = ?, last_seen_at = ?
         WHERE id = ?`,
        [ts, ts, agent.id],
      );
      touchCoordination(store, current.id, ts);
      emitCoordEvent(
        store,
        current,
        "COORD.SUBMITTED",
        { taskID: task.id, agentID: agent.id, summary, evidenceRefs },
        agent.id,
      );
      return {
        task: rowToTaskView(requireTaskRow(store, current.id, task.id)),
        agent: rowToAgentView(requireAgentRow(store, current.id, agent.id)),
      };
    }),
  );
}

// ---------------------------------------------------------------------------
// Mensagens
// ---------------------------------------------------------------------------

export interface SendMessageInput {
  coordinationID: string;
  projectID?: string;
  fromAgentID?: string | null;
  toAgentID?: string | null;
  taskID?: string | null;
  missionID?: string | null;
  kind: CoordinationMessageKind;
  payload?: unknown;
  operationID?: string;
  nowMs?: number;
}

export function sendMessage(store: Store, input: SendMessageInput): CoordinationMessageView {
  const coordinationID = requireNonEmpty(input.coordinationID, "coordinationID");
  if (typeof input.kind !== "string" || !MESSAGE_KINDS.includes(input.kind)) {
    throw new CognitionError("entrada_invalida", `kind de mensagem inválido: ${String(input.kind)}`, {
      field: "kind",
    });
  }
  const fromAgentID = optionalTrimmed(input.fromAgentID);
  const toAgentID = optionalTrimmed(input.toAgentID);
  const taskID = optionalTrimmed(input.taskID);
  const missionID = optionalTrimmed(input.missionID);
  const payload = input.payload === undefined ? null : input.payload;
  const operationID = optionalOperationID(input.operationID);
  const coord = requireCoordinationRow(store, coordinationID, input.projectID);

  const request = {
    op: "sendMessage",
    coordinationID: coord.id,
    fromAgentID,
    toAgentID,
    taskID,
    missionID,
    kind: input.kind,
    payload,
  };

  return withOperation(store, coord.mission_id, operationID, request, () =>
    store.tx(() => {
      const current = assertCoordinationMutable(store, coord.id, input.projectID);
      if (fromAgentID !== null) requireAgentRow(store, current.id, fromAgentID);
      if (toAgentID !== null) requireAgentRow(store, current.id, toAgentID);
      if (taskID !== null) requireTaskRow(store, current.id, taskID);
      if (missionID !== null) {
        const mission = requireCognitiveMission(store, missionID);
        if (mission.project_id !== current.project_id) {
          throw new CognitionError("missao_nao_encontrada", `missão não encontrada no projeto: ${missionID}`, {
            missionID,
            projectID: current.project_id,
          });
        }
      }
      const ts = input.nowMs ?? now();
      const id = randomId("cmg");
      store.run(
        `INSERT INTO cognitive_messages(
           id, coordination_id, project_id, from_agent_id, to_agent_id, task_id, mission_id, kind,
           payload_json, status, operation_id, created_at, consumed_at
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, NULL)`,
        [
          id,
          current.id,
          current.project_id,
          fromAgentID,
          toAgentID,
          taskID,
          missionID,
          input.kind,
          canonicalJson(payload),
          operationID ?? null,
          ts,
        ],
      );
      touchCoordination(store, current.id, ts);
      emitCoordEvent(
        store,
        current,
        "COORD.MESSAGE.SENT",
        { messageID: id, kind: input.kind, fromAgentID, toAgentID, taskID },
        fromAgentID,
      );
      return rowToMessageView(requireMessageRow(store, current.id, id));
    }),
  );
}

export interface ConsumeMessageInput {
  coordinationID: string;
  projectID?: string;
  messageID: string;
  agentID?: string | null;
  operationID?: string;
  nowMs?: number;
}

export function consumeMessage(store: Store, input: ConsumeMessageInput): CoordinationMessageView {
  const coordinationID = requireNonEmpty(input.coordinationID, "coordinationID");
  const messageID = requireNonEmpty(input.messageID, "messageID");
  const agentID = optionalTrimmed(input.agentID);
  const operationID = optionalOperationID(input.operationID);
  const coord = requireCoordinationRow(store, coordinationID, input.projectID);

  const request = {
    op: "consumeMessage",
    coordinationID: coord.id,
    messageID,
    agentID,
  };

  return withOperation(store, coord.mission_id, operationID, request, () =>
    store.tx(() => {
      const current = assertCoordinationMutable(store, coord.id, input.projectID);
      if (agentID !== null) requireAgentRow(store, current.id, agentID);
      const message = requireMessageRow(store, current.id, messageID);
      if (message.to_agent_id !== null && agentID !== null && message.to_agent_id !== agentID) {
        throw new CognitionError("papel_incompativel", `mensagem destinada a outro agente: ${message.to_agent_id}`, {
          coordinationID: current.id,
          messageID: message.id,
          toAgentID: message.to_agent_id,
          agentID,
        });
      }
      if (message.status !== "PENDING") {
        throw new CognitionError("transicao_invalida", `mensagem já consumida: ${message.id}`, {
          coordinationID: current.id,
          messageID: message.id,
          status: message.status,
        });
      }
      const ts = input.nowMs ?? now();
      store.run("UPDATE cognitive_messages SET status = 'CONSUMED', consumed_at = ? WHERE id = ?", [ts, message.id]);
      touchCoordination(store, current.id, ts);
      emitCoordEvent(
        store,
        current,
        "COORD.MESSAGE.CONSUMED",
        { messageID: message.id, agentID },
        agentID,
      );
      return rowToMessageView(requireMessageRow(store, current.id, message.id));
    }),
  );
}

// ---------------------------------------------------------------------------
// Advance (tick determinístico; não executa nada; não consome budget UCE)
// ---------------------------------------------------------------------------

export interface AdvanceCoordinationInput {
  coordinationID: string;
  projectID?: string;
  operationID?: string;
  actorAgentID?: string | null;
  nowMs?: number;
}

export interface AdvanceCoordinationResult {
  coordination: CoordinationView;
  view: CoordinationStateView;
  nextAction: CoordinationNextAction;
  proposedOutcome: HaltOutcome | null;
  task: CoordinationTaskView | null;
  message: CoordinationMessageView | null;
  blockers: string[];
  tickCount: number;
  stalled: boolean;
  deadlock: boolean;
  inbox: CoordinationMessageView[];
  limits: CoordinationLimits;
  budget: CognitiveBudgetRow | null;
}

export function advanceCoordination(store: Store, input: AdvanceCoordinationInput): AdvanceCoordinationResult {
  const coordinationID = requireNonEmpty(input.coordinationID, "coordinationID");
  const actorAgentID = optionalTrimmed(input.actorAgentID);
  const operationID = optionalOperationID(input.operationID);
  const coord = requireCoordinationRow(store, coordinationID, input.projectID);

  const request = {
    op: "advanceCoordination",
    coordinationID: coord.id,
    actorAgentID,
  };

  return withOperation(store, coord.mission_id, operationID, request, () =>
    store.tx(() => {
      const current = assertCoordinationMutable(store, coord.id, input.projectID);
      if (actorAgentID !== null) requireAgentRow(store, current.id, actorAgentID);
      const limits = parseCoordinationLimits(current.limits_json);
      const ts = input.nowMs ?? now();
      const newTick = current.tick_count + 1;
      store.run(
        "UPDATE cognitive_coordinations SET tick_count = ?, state_version = state_version + 1, updated_at = ? WHERE id = ?",
        [newTick, ts, current.id],
     );
      const stalled = newTick > limits.maxTicks;

      // 1) Expira leases vencidos de tarefas CLAIMED/RUNNING.
      const expiring = store.all<CoordinationTaskRow>(
        `SELECT * FROM cognitive_tasks
         WHERE coordination_id = ? AND status IN ('CLAIMED', 'RUNNING')
           AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
         ORDER BY created_at ASC, rowid ASC`,
        [current.id, ts],
      );
      for (const row of expiring) {
        if (row.claimed_by !== null) {
          releaseCognitiveLease(store, {
            resourceID: `${LEASE_RESOURCE_PREFIX}${row.id}`,
            projectID: current.project_id,
            ...(row.fencing_token !== null ? { fencingToken: row.fencing_token } : {}),
          });
        }
        const nextStatus: CoordinationTaskStatus = row.attempt_count < row.max_attempts ? "READY" : "FAILED";
        store.run(
          `UPDATE cognitive_tasks
           SET status = ?, claimed_by = NULL, fencing_token = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE id = ?`,
          [nextStatus, ts, row.id],
        );
        if (row.claimed_by !== null) {
          store.run(
            `UPDATE cognitive_agents
             SET status = CASE WHEN status = 'STOPPED' THEN 'STOPPED' ELSE 'IDLE' END,
                 updated_at = ?
             WHERE id = ? AND coordination_id = ?`,
            [ts, row.claimed_by, current.id],
          );
        }
        emitCoordEvent(store, current, "COORD.LEASE.EXPIRED", {
          taskID: row.id,
          agentID: row.claimed_by,
          attemptCount: row.attempt_count,
          status: nextStatus,
        });
      }

      // 2) Promove PENDING cujas dependências estão todas ACCEPTED.
      const pendingRows = store.all<CoordinationTaskRow>(
        "SELECT * FROM cognitive_tasks WHERE coordination_id = ? AND status = 'PENDING' ORDER BY created_at ASC, rowid ASC",
        [current.id],
      );
      for (const row of pendingRows) {
        const deps = parseStringList(row.depends_on_json);
        if (deps.length === 0) {
          store.run("UPDATE cognitive_tasks SET status = 'READY', updated_at = ? WHERE id = ?", [ts, row.id]);
          continue;
        }
        const missing = missingAcceptedDependencies(store, current.id, deps);
        if (missing.length === 0) {
          store.run("UPDATE cognitive_tasks SET status = 'READY', updated_at = ? WHERE id = ?", [ts, row.id]);
        }
      }

      // 3) Deriva próximo passo a partir do estado atualizado.
      const updatedCoord = requireCoordinationRow(store, current.id, input.projectID);
      const tasks = listTaskViews(store, current.id);
      const derived = deriveCoordinationStatus(store, updatedCoord, tasks);
      let selectedTask: CoordinationTaskView | null = null;
      let selectedMessage: CoordinationMessageView | null = null;

      if (derived.stalled) {
        emitCoordEvent(store, current, "COORD.STALLED", {
          tickCount: newTick,
          maxTicks: limits.maxTicks,
          blockers: derived.blockers,
        });
      } else if (derived.deadlock) {
        emitCoordEvent(store, current, "COORD.DEADLOCK", {
          tickCount: newTick,
          blockers: derived.blockers,
        });
      } else if (derived.nextTaskID !== null) {
        const nextTask = tasks.find((task) => task.id === derived.nextTaskID) ?? null;
        if (nextTask) {
          selectedTask = nextTask;
          const existingMessage = store.get<CoordinationMessageRow>(
            `SELECT * FROM cognitive_messages
             WHERE coordination_id = ? AND task_id = ? AND kind = 'TASK' AND status = 'PENDING'
             ORDER BY created_at ASC, rowid ASC LIMIT 1`,
            [current.id, nextTask.id],
          );
          let messageRow: CoordinationMessageRow;
          if (existingMessage) {
            messageRow = existingMessage;
          } else {
            const messageID = randomId("cmg");
            const payloadData = {
              coordinationID: current.id,
              taskID: nextTask.id,
              roleRequired: nextTask.roleRequired,
              title: nextTask.title,
              acceptance: nextTask.acceptance,
              doneWhen: nextTask.doneWhen,
            };
            store.run(
              `INSERT INTO cognitive_messages(
                 id, coordination_id, project_id, from_agent_id, to_agent_id, task_id, mission_id, kind,
                 payload_json, status, operation_id, created_at, consumed_at
               ) VALUES(?, ?, ?, ?, NULL, ?, ?, 'TASK', ?, 'PENDING', NULL, ?, NULL)`,
              [
                messageID,
                current.id,
                current.project_id,
                actorAgentID,
                nextTask.id,
                nextTask.missionID,
                canonicalJson(payloadData),
                ts,
              ],
            );
            messageRow = requireMessageRow(store, current.id, messageID);
            emitCoordEvent(
              store,
              current,
              "COORD.MESSAGE.SENT",
              { messageID, kind: "TASK", taskID: nextTask.id, source: "advance" },
              actorAgentID,
            );
          }
          selectedMessage = rowToMessageView(messageRow);
        }
      }

      const nextAction: CoordinationNextAction = derived.stalled ? "HALT_RECOMMENDED" : derived.nextAction;
      const proposedOutcome: HaltOutcome | null = derived.stalled ? "BLOCKED" : derived.proposedOutcome;

      emitCoordEvent(
        store,
        current,
        "COORD.ADVANCED",
        {
          tickCount: newTick,
          nextAction,
          proposedOutcome,
          stalled: derived.stalled,
          deadlock: derived.deadlock,
          taskID: selectedTask ? selectedTask.id : null,
        },
        actorAgentID,
      );

      const view = getCoordinationView(store, current.id, current.project_id);
      const task = selectedTask ? (view.tasks.find((item) => item.id === selectedTask?.id) ?? null) : null;
      const message = selectedMessage
        ? (view.messages.find((item) => item.id === selectedMessage?.id) ?? selectedMessage)
        : null;
      return {
        coordination: view.coordination,
        view,
        nextAction,
        proposedOutcome,
        task,
        message,
        blockers: derived.blockers,
        tickCount: newTick,
        stalled: derived.stalled,
        deadlock: derived.deadlock,
        inbox: view.inbox,
        limits: view.limits,
        budget: view.budget,
      };
    }),
  );
}

// ---------------------------------------------------------------------------
// Verificação independente
// ---------------------------------------------------------------------------

export interface VerifyCoordinationTaskInput {
  coordinationID: string;
  projectID?: string;
  taskID: string;
  verifierAgentID: string;
  decision: "ACCEPT" | "REJECT";
  evidenceRefs?: string[];
  limitations?: string[];
  manualConfirmations?: string[];
  tests?: { command?: string; passed?: boolean; output?: string };
  commitSha?: string;
  operationID?: string;
  nowMs?: number;
}

export interface VerifyCoordinationTaskResult {
  accepted: boolean;
  status: "ACCEPTED" | "REJECTED" | "UNVERIFIED";
  unverified: boolean;
  task: CoordinationTaskView;
  verification: Record<string, unknown> | null;
  limitations: string[];
  evaluation: AcceptanceEvaluation;
}

function emptyAcceptanceEvaluation(): AcceptanceEvaluation {
  return {
    verified: false,
    mode: "independent",
    verifiedBy: [],
    verifiedCriteria: [],
    missingRequired: [],
    missingOptional: [],
    invalidEvidence: [],
    limitations: [],
    results: [],
  };
}

export function verifyCoordinationTask(
  store: Store,
  input: VerifyCoordinationTaskInput,
): VerifyCoordinationTaskResult {
  const coordinationID = requireNonEmpty(input.coordinationID, "coordinationID");
  const taskID = requireNonEmpty(input.taskID, "taskID");
  if (input.decision !== "ACCEPT" && input.decision !== "REJECT") {
    throw new CognitionError("entrada_invalida", `decision inválido: ${String(input.decision)}`, {
      field: "decision",
    });
  }
  if (typeof input.verifierAgentID !== "string" || input.verifierAgentID.trim().length === 0) {
    throw new CognitionError("verificador_invalido", "verifierAgentID é obrigatório", {
      field: "verifierAgentID",
    });
  }
  const verifierAgentID = input.verifierAgentID.trim();
  const inputRefs =
    input.evidenceRefs === undefined ? undefined : normalizeStringList(input.evidenceRefs, "evidenceRefs");
  const inputLimitations = normalizeStringList(input.limitations, "limitations");
  const manualConfirmations = normalizeStringList(input.manualConfirmations, "manualConfirmations");
  if (input.tests !== undefined && !isRecord(input.tests)) {
    throw new CognitionError("entrada_invalida", "tests deve ser objeto", { field: "tests" });
  }
  if (input.commitSha !== undefined && typeof input.commitSha !== "string") {
    throw new CognitionError("entrada_invalida", "commitSha deve ser string", { field: "commitSha" });
  }
  const operationID = optionalOperationID(input.operationID);
  const coord = requireCoordinationRow(store, coordinationID, input.projectID);

  const request = {
    op: "verifyCoordinationTask",
    coordinationID: coord.id,
    taskID,
    verifierAgentID,
    decision: input.decision,
    evidenceRefs: inputRefs ?? null,
    limitations: inputLimitations,
    ...(manualConfirmations.length > 0 ? { manualConfirmations } : {}),
    ...(input.tests !== undefined ? { tests: input.tests } : {}),
    ...(input.commitSha !== undefined ? { commitSha: input.commitSha } : {}),
  };

  return withOperation(store, coord.mission_id, operationID, request, () =>
    store.tx(() => {
      const current = assertCoordinationMutable(store, coord.id, input.projectID);
      const task = requireTaskRow(store, current.id, taskID);
      const verifier = requireAgentRow(store, current.id, verifierAgentID);
      if (task.status !== "SUBMITTED") {
        throw new CognitionError("transicao_invalida", `tarefa não está SUBMITTED: ${task.status}`, {
          coordinationID: current.id,
          taskID: task.id,
          status: task.status,
        });
      }
      const executorAgentID = task.claimed_by;
      if (executorAgentID !== null && executorAgentID === verifier.id) {
        throw new CognitionError("auto_verificacao", "executor não pode verificar a própria tarefa", {
          coordinationID: current.id,
          taskID: task.id,
          agentID: verifier.id,
        });
      }
      const ts = input.nowMs ?? now();
      const submissionRaw = parseJson(task.payload_json);
      const submission = isRecord(submissionRaw) ? submissionRaw : {};
      const submissionRefs = Array.isArray(submission.evidenceRefs)
        ? submission.evidenceRefs.filter((item): item is string => typeof item === "string")
        : [];
      const evidenceRefs = inputRefs !== undefined ? inputRefs : submissionRefs;

      const setIdle = (): void => {
        store.run(
          `UPDATE cognitive_agents
           SET status = CASE WHEN status = 'STOPPED' THEN 'STOPPED' ELSE 'IDLE' END,
               updated_at = ?, last_seen_at = ?
           WHERE id = ?`,
          [ts, ts, verifier.id],
        );
      };

      if (input.decision === "REJECT") {
        const verification: Record<string, unknown> = {
          status: "REJECTED",
          verifierAgentID: verifier.id,
          executorAgentID,
          evidenceRefs,
          limitations: inputLimitations,
          rejectedAt: ts,
        };
        store.run("UPDATE cognitive_tasks SET status = 'FAILED', payload_json = ?, updated_at = ? WHERE id = ?", [
          canonicalJson({ ...submission, verification }),
          ts,
          task.id,
        ]);
        setIdle();
        touchCoordination(store, current.id, ts);
        emitCoordEvent(
          store,
          current,
          "COORD.REJECTED",
          { taskID: task.id, verifierAgentID: verifier.id, executorAgentID, limitations: inputLimitations },
          verifier.id,
        );
        return {
          accepted: false,
          status: "REJECTED" as const,
          unverified: false,
          task: rowToTaskView(requireTaskRow(store, current.id, task.id)),
          verification,
          limitations: inputLimitations,
          evaluation: emptyAcceptanceEvaluation(),
        };
      }

      const integrity = checkDelegationIntegrity(store, task, { includeMissionRequirements: true });
      const integrityReasons = [...integrity.reasons];
      const submissionPayload = isRecord(submission.payload) ? submission.payload : null;
      const subManifest =
        submissionPayload && typeof submissionPayload.promptManifestID === "string"
          ? submissionPayload.promptManifestID.trim()
          : "";
      const delegationManifest = (integrity.delegation?.manifestID ?? "").trim();
      if (delegationManifest !== "") {
        const addIntegrityReason = (reason: string): void => {
          if (!integrityReasons.includes(reason)) integrityReasons.push(reason);
        };
        if (!/^[0-9a-f]{64}$/i.test(delegationManifest)) {
          addIntegrityReason("manifesto_invalido");
        } else if (!subManifest) {
          addIntegrityReason("manifesto_submissao_ausente");
        } else if (!/^[0-9a-f]{64}$/i.test(subManifest)) {
          addIntegrityReason("manifesto_invalido");
        } else if (subManifest.toLowerCase() !== delegationManifest.toLowerCase()) {
          addIntegrityReason("manifesto_submissao_divergente");
        }
      }
      if (!integrity.ok || integrityReasons.length > 0) {
        const limitations = [...inputLimitations];
        for (const reason of integrityReasons) {
          if (!limitations.includes(reason)) limitations.push(reason);
        }
        const failureEvaluation: AcceptanceEvaluation = {
          verified: false,
          mode: "criteria",
          verifiedBy: [],
          verifiedCriteria: [],
          missingRequired: [],
          missingOptional: [],
          invalidEvidence: [],
          limitations: [...integrityReasons],
          results: [],
        };
        emitCoordEvent(
          store,
          current,
          "COORD.UNVERIFIED",
          { taskID: task.id, verifierAgentID: verifier.id, executorAgentID, evidenceRefs, limitations },
          verifier.id,
        );
        return {
          accepted: false,
          status: "UNVERIFIED" as const,
          unverified: true,
          task: rowToTaskView(requireTaskRow(store, current.id, task.id)),
          verification: null,
          limitations,
          evaluation: failureEvaluation,
        };
      }

      const evaluation = evaluateAcceptanceEvidence(store, {
        projectID: current.project_id,
        task: {
          id: task.id,
          planID: task.plan_id,
          planStepID: task.plan_step_id,
          doneWhenJSON: task.done_when_json,
          createdAt: task.created_at,
        },
        evidenceRefs,
        manualConfirmations,
        ...(input.tests !== undefined ? { tests: input.tests } : {}),
        ...(input.commitSha !== undefined ? { commitSha: input.commitSha } : {}),
      });
      const limitations = [...inputLimitations];
      for (const item of evaluation.limitations) {
        if (!limitations.includes(item)) limitations.push(item);
      }
      if (!evaluation.verified) {
        emitCoordEvent(
          store,
          current,
          "COORD.UNVERIFIED",
          { taskID: task.id, verifierAgentID: verifier.id, executorAgentID, evidenceRefs, limitations },
          verifier.id,
        );
        return {
          accepted: false,
          status: "UNVERIFIED" as const,
          unverified: true,
          task: rowToTaskView(requireTaskRow(store, current.id, task.id)),
          verification: null,
          limitations,
          evaluation,
        };
      }

      const verification: Record<string, unknown> = {
        status: "VERIFIED",
        verifierAgentID: verifier.id,
        executorAgentID,
        evidenceRefs,
        verifiedBy: evaluation.verifiedBy,
        limitations,
        verifiedAt: ts,
        evaluation,
        ...(manualConfirmations.length > 0 ? { manualConfirmations } : {}),
        ...(input.tests !== undefined ? { tests: input.tests } : {}),
        ...(input.commitSha !== undefined ? { commitSha: input.commitSha } : {}),
        delegationID: integrity.delegation?.id ?? firstTaskDelegation(store, task.id)?.id ?? null,
      };
      store.run("UPDATE cognitive_tasks SET status = 'ACCEPTED', payload_json = ?, updated_at = ? WHERE id = ?", [
        canonicalJson({ ...submission, verification }),
        ts,
        task.id,
      ]);
      setIdle();
      touchCoordination(store, current.id, ts);
      emitCoordEvent(
        store,
        current,
        "COORD.VERIFIED",
        {
          taskID: task.id,
          verifierAgentID: verifier.id,
          executorAgentID,
          evidenceRefs,
          verifiedBy: evaluation.verifiedBy,
        },
        verifier.id,
      );
      emitCoordEvent(
        store,
        current,
        "COORD.ACCEPTED",
        { taskID: task.id, verifierAgentID: verifier.id, executorAgentID },
        verifier.id,
      );
      return {
        accepted: true,
        status: "ACCEPTED" as const,
        unverified: false,
        task: rowToTaskView(requireTaskRow(store, current.id, task.id)),
        verification,
        limitations,
        evaluation,
      };
    }),
  );
}

export interface ReopenCoordinationTaskInput {
  coordinationID: string;
  taskID: string;
  projectID?: string;
  reason?: string;
  operationID?: string;
  nowMs?: number;
}

export interface ReopenCoordinationTaskResult {
  reopened: true;
  task: CoordinationTaskView;
  previousVerification: Record<string, unknown> | null;
  reasons: string[];
  limitations: string[];
}

export function reopenCoordinationTask(
  store: Store,
  input: ReopenCoordinationTaskInput,
): ReopenCoordinationTaskResult {
  const coordinationID = requireNonEmpty(input.coordinationID, "coordinationID");
  const taskID = requireNonEmpty(input.taskID, "taskID");
  const reason = optionalTrimmed(input.reason);
  const operationID = optionalOperationID(input.operationID);
  const coord = requireCoordinationRow(store, coordinationID, input.projectID);
  const request = { op: "reopenCoordinationTask", coordinationID: coord.id, taskID, reason };

  return withOperation(store, coord.mission_id, operationID, request, () =>
    store.tx(() => {
      const current = assertCoordinationMutable(store, coord.id, input.projectID);
      const task = requireTaskRow(store, current.id, taskID);
      if (task.status !== "ACCEPTED") {
        throw new CognitionError("reabertura_invalida", `tarefa não está ACCEPTED: ${task.status}`, {
          coordinationID: current.id,
          taskID: task.id,
          status: task.status,
        });
      }
      const validity = acceptanceStillValid(store, {
        taskID: task.id,
        projectID: current.project_id,
        coordinationID: current.id,
      });
      if (validity.valid) {
        throw new CognitionError("reabertura_invalida", "aceite ainda válido não pode ser reaberto", {
          coordinationID: current.id,
          taskID: task.id,
        });
      }
      const ts = input.nowMs ?? now();
      const submissionRaw = parseJson(task.payload_json);
      const submission = isRecord(submissionRaw) ? submissionRaw : {};
      const previousRaw = submission.verification;
      const previous = isRecord(previousRaw) ? previousRaw : null;
      const historyBefore = Array.isArray(submission.approvalHistory) ? submission.approvalHistory : [];
      const approvalHistory = [...historyBefore, ...(previous ? [previous] : [])];
      const newPayload = {
        ...submission,
        verification: null,
        approvalHistory,
        reopenedAt: ts,
        reopenReasons: validity.reasons,
      };
      store.run("UPDATE cognitive_tasks SET status = 'SUBMITTED', payload_json = ?, updated_at = ? WHERE id = ?", [
        canonicalJson(newPayload),
        ts,
        task.id,
      ]);
      touchCoordination(store, current.id, ts);
      emitCoordEvent(
        store,
        current,
        "COORD.REOPENED",
        {
          taskID: task.id,
          reasons: validity.reasons,
          previousVerifiedAt: previous?.verifiedAt ?? null,
          reason: reason ?? null,
        },
        null,
      );
      return {
        reopened: true as const,
        task: rowToTaskView(requireTaskRow(store, current.id, task.id)),
        previousVerification: previous,
        reasons: validity.reasons,
        limitations: validity.limitations,
      };
    }),
  );
}

// ---------------------------------------------------------------------------
// HALT (terminal) e resume
// ---------------------------------------------------------------------------

export interface HaltCoordinationInput {
  coordinationID: string;
  projectID?: string;
  operationID?: string;
  outcome: HaltOutcome;
  reasonCode: string;
  report?: unknown;
  nowMs?: number;
}

export interface HaltCoordinationResult {
  view: CoordinationStateView;
  checkpointID: string;
}

export function haltCoordination(store: Store, input: HaltCoordinationInput): HaltCoordinationResult {
  const coordinationID = requireNonEmpty(input.coordinationID, "coordinationID");
  if (typeof input.outcome !== "string" || !HALT_OUTCOMES.includes(input.outcome)) {
    throw new CognitionError("halt_invalido", `outcome de HALT inválido: ${String(input.outcome)}`, {
      field: "outcome",
    });
  }
  if (typeof input.reasonCode !== "string" || input.reasonCode.trim().length === 0) {
    throw new CognitionError("halt_invalido", "reasonCode é obrigatório para HALT", {
      field: "reasonCode",
    });
  }
  const reasonCode = input.reasonCode.trim();
  const report = input.report === undefined ? null : input.report;
  const operationID = optionalOperationID(input.operationID);
  const coord = requireCoordinationRow(store, coordinationID, input.projectID);

  const request = {
    op: "haltCoordination",
    coordinationID: coord.id,
    outcome: input.outcome,
    reasonCode,
    report,
  };

  return withOperation(store, coord.mission_id, operationID, request, () =>
    store.tx(() => {
      const current = requireCoordinationRow(store, coord.id, input.projectID);
      if (current.state === "HALTED") {
        throw new CognitionError("coordenacao_ja_haltada", `coordenação já encerrada (HALTED): ${current.id}`, {
          coordinationID: current.id,
          haltOutcome: current.halt_outcome,
        });
      }
      const tasks = listTaskViews(store, current.id);
      if (input.outcome === "SUCCESS") {
        if (tasks.length === 0) {
          throw new CognitionError("sem_tarefas", "SUCCESS exige ao menos uma tarefa", {
            coordinationID: current.id,
          });
        }
        const pending = tasks.filter((task) => task.status !== "ACCEPTED");
        if (pending.length > 0) {
          throw new CognitionError("tarefas_pendentes", "SUCCESS exige todas as tarefas ACCEPTED", {
            coordinationID: current.id,
            pending: pending.map((task) => ({ taskID: task.id, status: task.status })),
          });
        }
        const invalidAcceptances: Array<{ taskID: string; reasons: string[] }> = [];
        for (const task of tasks) {
          const validity = acceptanceStillValid(store, {
            taskID: task.id,
            projectID: current.project_id,
            coordinationID: current.id,
          });
          if (!validity.valid) invalidAcceptances.push({ taskID: task.id, reasons: validity.reasons });
        }
        if (invalidAcceptances.length > 0) {
          throw new CognitionError("aceite_invalidado", "SUCCESS exige aceites ainda válidos", {
            coordinationID: current.id,
            invalid: invalidAcceptances,
          });
        }
      }
      const ts = input.nowMs ?? now();

      // Libera leases restantes das tarefas e encerra agentes.
      const claimedTasks = store.all<CoordinationTaskRow>(
        "SELECT * FROM cognitive_tasks WHERE coordination_id = ? AND (status IN ('CLAIMED', 'RUNNING') OR claimed_by IS NOT NULL)",
        [current.id],
      );
      for (const task of claimedTasks) {
        releaseCognitiveLease(store, {
          resourceID: `${LEASE_RESOURCE_PREFIX}${task.id}`,
          projectID: current.project_id,
        });
      }
      store.run("UPDATE cognitive_agents SET status = 'STOPPED', updated_at = ? WHERE coordination_id = ?", [
        ts,
        current.id,
      ]);
      store.run(
        `UPDATE cognitive_coordinations
         SET state = 'HALTED', state_version = state_version + 1, halt_outcome = ?, halt_reason = ?,
             halted_at = ?, updated_at = ?
         WHERE id = ?`,
        [input.outcome, reasonCode, ts, ts, current.id],
      );

      const updatedCoord = requireCoordinationRow(store, current.id, current.project_id);
      const snapshot = {
        coordinationID: current.id,
        projectID: current.project_id,
        missionID: current.mission_id,
        planID: current.plan_id,
        state: "HALTED",
        haltOutcome: input.outcome,
        reasonCode,
        report,
        tasks: listTaskViews(store, current.id),
        agents: listAgentViews(store, current.id),
        messageCount:
          store.get<{ c: number }>("SELECT COUNT(*) AS c FROM cognitive_messages WHERE coordination_id = ?", [
            current.id,
          ])?.c ?? 0,
      };
      const checkpoint = createCognitiveCheckpoint(store, {
        missionID: current.mission_id,
        kind: "COORD",
        stateVersion: updatedCoord.state_version,
        payload: snapshot,
      });
      emitCoordEvent(store, current, "COORD.HALTED", {
        outcome: input.outcome,
        reasonCode,
        report,
        checkpointID: checkpoint.id,
      });
      return {
        view: getCoordinationView(store, current.id, current.project_id),
        checkpointID: checkpoint.id,
      };
    }),
  );
}

export interface ResumeCoordinationInput {
  coordinationID: string;
  projectID?: string;
  operationID?: string;
  nowMs?: number;
}

export interface ResumeCoordinationResult {
  view: CoordinationStateView;
  nextAction: CoordinationNextAction;
  proposedOutcome: HaltOutcome | null;
  checkpoint: CognitiveCheckpointRow | null;
}

export function resumeCoordination(store: Store, input: ResumeCoordinationInput): ResumeCoordinationResult {
  const coordinationID = requireNonEmpty(input.coordinationID, "coordinationID");
  const operationID = optionalOperationID(input.operationID);
  const coord = requireCoordinationRow(store, coordinationID, input.projectID);

  const request = { op: "resumeCoordination", coordinationID: coord.id };

  return withOperation(store, coord.mission_id, operationID, request, () =>
    store.tx(() => {
      const current = requireCoordinationRow(store, coord.id, input.projectID);
      if (current.state === "HALTED") {
        throw new CognitionError("coordenacao_haltada", `coordenação encerrada (HALTED): ${current.id}`, {
          coordinationID: current.id,
          haltOutcome: current.halt_outcome,
          haltReason: current.halt_reason,
        });
      }
      const ts = input.nowMs ?? now();
      touchCoordination(store, current.id, ts);
      emitCoordEvent(store, current, "COORD.RESUMED", { tickCount: current.tick_count });
      const view = getCoordinationView(store, current.id, current.project_id);
      const checkpoint =
        store.get<CognitiveCheckpointRow>(
          `SELECT * FROM cognitive_checkpoints
           WHERE mission_id = ? AND kind = 'COORD'
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          [current.mission_id],
        ) ?? null;
      return {
        view,
        nextAction: view.nextAction,
        proposedOutcome: view.proposedOutcome,
        checkpoint,
      };
    }),
  );
}
