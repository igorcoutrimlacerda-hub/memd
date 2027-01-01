/** Tipos da camada cognitiva aditiva (v0.5.0). Linhas SQLite + estado de missão + erros tipados. */

export type MissionState = "ACTIVE" | "SUSPENDED" | "HALTED";
export type HaltOutcome = "SUCCESS" | "PARTIAL" | "FAILURE" | "BLOCKED" | "TERMINATED";
export type CognitiveCriterionStatus = "OPEN" | "PASS" | "BLOCKED" | "FAIL";

export interface CognitiveCriterion {
  id: string;
  condition: string;
  mandatory?: boolean;
  status: CognitiveCriterionStatus;
  evidenceRefs: string[];
}

export const DEFAULT_MAX_CYCLES = 20;
export const DEFAULT_MAX_APPLICATIONS = 20;

export interface CognitiveMissionRow {
  id: string;
  project_id: string;
  session_id: string | null;
  workspace_id: string | null;
  agent_id: string | null;
  role: string | null;
  problem: string | null;
  plan_id: string | null;
  state: MissionState;
  halt_outcome: HaltOutcome | null;
  halt_report_json: string | null;
  state_version: number;
  focus_json: string | null;
  criteria_json: string | null;
  checklist_json: string | null;
  pending_json: string | null;
  blockers_json: string | null;
  next_b_json: string | null;
  evidence_json: string | null;
  knowledge_json: string | null;
  last_result: string | null;
  created_at: number;
  updated_at: number;
  halted_at: number | null;
}

export interface CognitiveCycleRow {
  id: string;
  mission_id: string;
  project_id: string;
  cycle_number: number;
  operation_id: string | null;
  state_version_before: number | null;
  state_version_after: number | null;
  observation_json: string | null;
  focus_json: string | null;
  processing_json: string | null;
  interpretation_json: string | null;
  evaluation_json: string | null;
  adaptation_json: string | null;
  decision_json: string | null;
  control_recommendation: string | null;
  created_at: number;
}

export interface CognitiveEventRow {
  seq: number;
  id: string;
  project_id: string;
  mission_id: string | null;
  cycle_id: string | null;
  type: string;
  actor: string | null;
  payload_json: string | null;
  prev_hash: string | null;
  hash: string;
  created_at: number;
}

export interface CognitiveOperationRow {
  mission_id: string;
  operation_id: string;
  request_hash: string;
  response_json: string;
  created_at: number;
}

export interface CognitiveLeaseRow {
  resource_id: string;
  project_id: string;
  owner_session_id: string;
  fencing_token: number;
  expires_at: number;
  updated_at: number;
}

export interface CognitiveCheckpointRow {
  id: string;
  mission_id: string;
  cycle_id: string | null;
  state_version: number | null;
  kind: string | null;
  payload_json: string | null;
  hash: string | null;
  created_at: number;
}

export interface CognitiveBudgetRow {
  mission_id: string;
  max_cycles: number;
  max_applications: number;
  cycles_used: number;
  applications_used: number;
  updated_at: number;
}

// ---------------------------------------------------------------------------
// Coordenação multi-agente determinística (v0.7)
// ---------------------------------------------------------------------------

export type CoordinationState = "ACTIVE" | "HALTED";
export type CoordinationTaskStatus =
  | "PENDING"
  | "READY"
  | "CLAIMED"
  | "RUNNING"
  | "SUBMITTED"
  | "VERIFYING"
  | "ACCEPTED"
  | "FAILED"
  | "BLOCKED"
  | "CANCELLED";
export type CoordinationAgentStatus = "IDLE" | "BUSY" | "WAITING" | "STOPPED";
export type CoordinationMessageKind = "TASK" | "RESULT" | "HANDOFF" | "EVIDENCE" | "REQUEST" | "NOTICE";
export type CoordinationMessageStatus = "PENDING" | "CONSUMED";
export type CoordinationNextAction = "DISPATCH" | "WAIT" | "IDLE" | "HALT_RECOMMENDED" | "HALTED";

export interface CoordinationLimits {
  maxTasks: number;
  maxAgents: number;
  maxDepth: number;
  maxAttempts: number;
  maxTicks: number;
  leaseTtlMs: number;
}

export const DEFAULT_COORDINATION_LIMITS: CoordinationLimits = {
  maxTasks: 20,
  maxAgents: 4,
  maxDepth: 1,
  maxAttempts: 3,
  maxTicks: 20,
  leaseTtlMs: 60_000,
};

export interface CoordinationRow {
  id: string;
  project_id: string;
  mission_id: string;
  plan_id: string | null;
  state: CoordinationState;
  state_version: number;
  limits_json: string | null;
  tick_count: number;
  halt_outcome: HaltOutcome | null;
  halt_reason: string | null;
  created_at: number;
  updated_at: number;
  halted_at: number | null;
}

export interface CoordinationTaskRow {
  id: string;
  coordination_id: string;
  project_id: string;
  mission_id: string | null;
  plan_id: string | null;
  plan_step_id: string | null;
  title: string;
  description: string | null;
  acceptance: string | null;
  done_when_json: string | null;
  role_required: string | null;
  depends_on_json: string | null;
  status: CoordinationTaskStatus;
  claimed_by: string | null;
  fencing_token: number | null;
  lease_expires_at: number | null;
  attempt_count: number;
  max_attempts: number;
  payload_json: string | null;
  created_at: number;
  updated_at: number;
}

export interface CoordinationAgentRow {
  id: string;
  coordination_id: string;
  project_id: string;
  role: string;
  status: CoordinationAgentStatus;
  parent_agent_id: string | null;
  depth: number;
  budget_json: string | null;
  created_at: number;
  updated_at: number;
  last_seen_at: number | null;
}

export interface CoordinationMessageRow {
  id: string;
  coordination_id: string;
  project_id: string;
  from_agent_id: string | null;
  to_agent_id: string | null;
  task_id: string | null;
  mission_id: string | null;
  kind: CoordinationMessageKind;
  payload_json: string | null;
  status: CoordinationMessageStatus;
  operation_id: string | null;
  created_at: number;
  consumed_at: number | null;
}

export interface CoordinationView {
  id: string;
  projectID: string;
  missionID: string;
  planID: string | null;
  state: CoordinationState;
  stateVersion: number;
  limits: CoordinationLimits;
  tickCount: number;
  haltOutcome: HaltOutcome | null;
  haltReason: string | null;
  createdAt: number;
  updatedAt: number;
  haltedAt: number | null;
}

export interface CoordinationTaskView {
  id: string;
  coordinationID: string;
  projectID: string;
  missionID: string | null;
  planID: string | null;
  planStepID: string | null;
  title: string;
  description: string | null;
  acceptance: string | null;
  doneWhen: unknown;
  roleRequired: string | null;
  dependsOn: string[];
  status: CoordinationTaskStatus;
  claimedBy: string | null;
  fencingToken: number | null;
  leaseExpiresAt: number | null;
  attemptCount: number;
  maxAttempts: number;
  payload: unknown;
  createdAt: number;
  updatedAt: number;
}

export interface CoordinationAgentView {
  id: string;
  coordinationID: string;
  projectID: string;
  role: string;
  status: CoordinationAgentStatus;
  parentAgentID: string | null;
  depth: number;
  budget: unknown;
  createdAt: number;
  updatedAt: number;
  lastSeenAt: number | null;
}

export interface CoordinationMessageView {
  id: string;
  coordinationID: string;
  projectID: string;
  fromAgentID: string | null;
  toAgentID: string | null;
  taskID: string | null;
  missionID: string | null;
  kind: CoordinationMessageKind;
  payload: unknown;
  status: CoordinationMessageStatus;
  operationID: string | null;
  createdAt: number;
  consumedAt: number | null;
}

export interface CoordinationCounts {
  tasks: number;
  agents: number;
  messages: number;
  pendingMessages: number;
  tasksByStatus: Record<CoordinationTaskStatus, number>;
}

export interface CoordinationStateView {
  coordination: CoordinationView;
  tasks: CoordinationTaskView[];
  agents: CoordinationAgentView[];
  messages: CoordinationMessageView[];
  inbox: CoordinationMessageView[];
  counts: CoordinationCounts;
  nextTask: CoordinationTaskView | null;
  nextAction: CoordinationNextAction;
  proposedOutcome: HaltOutcome | null;
  stalled: boolean;
  deadlock: boolean;
  blockers: string[];
  limits: CoordinationLimits;
  budget: CognitiveBudgetRow | null;
}

export type CognitionErrorCode =
  | "missao_nao_encontrada"
  | "stale_state"
  | "operation_id_conflict"
  | "lease_fenced"
  | "lease_held_by_other_session"
  | "mission_halted"
  | "budget_exhausted"
  | "criterio_obrigatorio_pendente"
  | "halt_invalido"
  | "missao_ja_haltada"
  | "uao_invalido"
  | "entrada_invalida"
  | "plano_inexistente"
  | "uca_invalido"
  | "uca_nao_encontrado"
  | "uca_tipo_nao_suportado"
  | "checkpoint_nao_encontrado"
  | "coordenacao_nao_encontrada"
  | "tarefa_nao_encontrada"
  | "agente_nao_encontrado"
  | "mensagem_nao_encontrada"
  | "coordenacao_haltada"
  | "coordenacao_ja_haltada"
  | "limite_tarefas_excedido"
  | "limite_agentes_excedido"
  | "profundidade_excedida"
  | "dependencia_invalida"
  | "ciclo_dependencia"
  | "transicao_invalida"
  | "tarefa_em_uso"
  | "tarefa_nao_pronta"
  | "papel_incompativel"
  | "tentativas_excedidas"
  | "auto_verificacao"
  | "verificador_invalido"
  | "tarefas_pendentes"
  | "sem_tarefas"
  | "aceite_invalidado"
  | "reabertura_invalida";

const STATUS_BY_CODE: Record<CognitionErrorCode, number> = {
  missao_nao_encontrada: 404,
  stale_state: 409,
  operation_id_conflict: 409,
  lease_fenced: 409,
  lease_held_by_other_session: 409,
  mission_halted: 409,
  budget_exhausted: 429,
  criterio_obrigatorio_pendente: 409,
  halt_invalido: 400,
  missao_ja_haltada: 409,
  uao_invalido: 422,
  entrada_invalida: 400,
  plano_inexistente: 404,
  uca_invalido: 400,
  uca_nao_encontrado: 404,
  uca_tipo_nao_suportado: 400,
  checkpoint_nao_encontrado: 404,
  coordenacao_nao_encontrada: 404,
  tarefa_nao_encontrada: 404,
  agente_nao_encontrado: 404,
  mensagem_nao_encontrada: 404,
  coordenacao_haltada: 409,
  coordenacao_ja_haltada: 409,
  limite_tarefas_excedido: 409,
  limite_agentes_excedido: 409,
  profundidade_excedida: 409,
  dependencia_invalida: 400,
  ciclo_dependencia: 400,
  transicao_invalida: 409,
  tarefa_em_uso: 409,
  tarefa_nao_pronta: 409,
  papel_incompativel: 403,
  tentativas_excedidas: 409,
  auto_verificacao: 409,
  verificador_invalido: 400,
  tarefas_pendentes: 409,
  sem_tarefas: 409,
  aceite_invalidado: 409,
  reabertura_invalida: 409,
};

export class CognitionError extends Error {
  readonly code: CognitionErrorCode;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(code: CognitionErrorCode, message?: string, details?: Record<string, unknown>) {
    super(message ?? code);
    this.name = "CognitionError";
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    if (details !== undefined) this.details = details;
  }
}
