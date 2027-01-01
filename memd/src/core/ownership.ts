import type { JobRow, SlotRow } from "../db.ts";

export const SLOT_OWNERSHIP_MISMATCH = "slot_ownership_mismatch" as const;
export const OWNERSHIP_DIVERGENTE = "ownership_divergente" as const;
export const REFERENCIA_INCONSISTENTE = "referencia_inconsistente" as const;

export interface SlotOwner {
  projectID: string;
  sessionID: string;
}

/** Regra estrita: o slot pertence ao projeto E à sessão informados (não confia em slotID/messageID). */
export function ownsSlot(
  slot: Pick<SlotRow, "project_id" | "session_id">,
  owner: SlotOwner,
): boolean {
  return slot.project_id === owner.projectID && slot.session_id === owner.sessionID;
}

export function checkSlotOwnership(
  slot: Pick<SlotRow, "project_id" | "session_id">,
  owner: SlotOwner,
): { ok: true } | { ok: false; reason: typeof SLOT_OWNERSHIP_MISMATCH } {
  return ownsSlot(slot, owner) ? { ok: true } : { ok: false, reason: SLOT_OWNERSHIP_MISMATCH };
}

export function jobMatchesSlot(
  job: Pick<JobRow, "project_id" | "session_id">,
  slot: Pick<SlotRow, "project_id" | "session_id">,
): boolean {
  if (job.project_id !== null && job.project_id !== undefined && job.project_id !== "" && job.project_id !== slot.project_id) {
    return false;
  }
  if (job.session_id !== null && job.session_id !== undefined && job.session_id !== "" && job.session_id !== slot.session_id) {
    return false;
  }
  return true;
}

/** Recurso com project_id precisa pertencer exatamente ao projeto do escopo. */
export function ownsProjectResource(
  row: { project_id?: string | null } | null | undefined,
  projectID: string,
): boolean {
  return Boolean(row && projectID && row.project_id === projectID);
}

/** Recurso com project_id+session_id; sessão vazia/ausente não confere quando sessionID é exigido. */
export function ownsSessionResource(
  row: { project_id?: string | null; session_id?: string | null } | null | undefined,
  projectID: string,
  sessionID: string,
): boolean {
  return Boolean(row && projectID && row.project_id === projectID && (row.session_id ?? "") === sessionID);
}

export function assertSlotOwner(
  slot: Pick<SlotRow, "project_id" | "session_id"> | null | undefined,
  owner: SlotOwner,
): { ok: true; slot: Pick<SlotRow, "project_id" | "session_id"> } | { ok: false; reason: typeof SLOT_OWNERSHIP_MISMATCH } {
  if (!slot || !ownsSlot(slot, owner)) return { ok: false, reason: SLOT_OWNERSHIP_MISMATCH };
  return { ok: true, slot };
}

/**
 * Allowlist central de tabelas de recurso por project_id/session_id (isolamento de leitura/escrita).
 * Cada entrada mapeia nome lógico -> tabela e colunas confiáveis (nada vem do usuário).
 */
export const RESOURCE_TABLES = {
  notes: { table: "notes", projectColumn: "project_id", sessionColumn: null },
  checklist: { table: "checklist", projectColumn: "project_id", sessionColumn: null },
  episodes: { table: "episodes", projectColumn: "project_id", sessionColumn: "session_id" },
  agent_strategies: { table: "agent_strategies", projectColumn: "project_id", sessionColumn: null },
  whiteboard: { table: "whiteboard", projectColumn: "project_id", sessionColumn: "session_id" },
  agent_specializations: { table: "agent_specializations", projectColumn: "project_id", sessionColumn: null },
  plans: { table: "plans", projectColumn: "project_id", sessionColumn: null },
  plan_steps: { table: "plan_steps", projectColumn: "project_id", sessionColumn: null },
  tasks: { table: "tasks", projectColumn: "project_id", sessionColumn: null },
  tool_evidence: { table: "tool_evidence", projectColumn: "project_id", sessionColumn: "session_id" },
  slots: { table: "slots", projectColumn: "project_id", sessionColumn: "session_id" },
  sessions: { table: "sessions", projectColumn: "project_id", sessionColumn: null },
  attention_signals: { table: "attention_signals", projectColumn: "project_id", sessionColumn: "session_id" },
  task_snapshots: { table: "task_snapshots", projectColumn: "project_id", sessionColumn: null },
  cognitive_missions: { table: "cognitive_missions", projectColumn: "project_id", sessionColumn: "session_id" },
  cognitive_coordinations: { table: "cognitive_coordinations", projectColumn: "project_id", sessionColumn: null },
  cognitive_tasks: { table: "cognitive_tasks", projectColumn: "project_id", sessionColumn: null },
  cognitive_messages: { table: "cognitive_messages", projectColumn: "project_id", sessionColumn: null },
} as const;

export type ResourceTable = keyof typeof RESOURCE_TABLES;

export interface ResourceLookup {
  projectID: string;
  sessionID?: string | null;
}

/**
 * Valida que o recurso `id` da tabela (allowlist) pertence ao projeto/sessão oficial persistido.
 * Retorna `true` para recurso existente e pertencente ao escopo; `false` se ausente ou divergente.
 */
export function resourceBelongsToScope(
  store: { get<T>(sql: string, params?: Array<string | number | null>): T | undefined },
  table: ResourceTable,
  id: string,
  scope: ResourceLookup,
): boolean {
  if (!id || !scope.projectID) return false;
  const spec = RESOURCE_TABLES[table];
  const row = store.get<{ project_id?: string | null; session_id?: string | null }>(
    `SELECT * FROM ${spec.table} WHERE ${spec.table === "whiteboard" ? "project_id = ? AND session_id = ?" : "id = ?"}`,
    spec.table === "whiteboard" ? [scope.projectID, id] : [id],
  );
  if (!row) return false;
  if (row.project_id !== scope.projectID) return false;
  if (scope.sessionID !== undefined && scope.sessionID !== null && scope.sessionID !== "" && spec.sessionColumn) {
    if ((row.session_id ?? "") !== scope.sessionID) return false;
  }
  return true;
}

export function workspaceBelongsToProject(
  store: { get<T>(sql: string, params?: Array<string | number | null>): T | undefined },
  workspaceID: string,
  projectID: string,
): boolean {
  if (!workspaceID || !projectID) return false;
  return Boolean(
    store.get<{ id: string }>("SELECT id FROM project_workspaces WHERE id = ? AND project_id = ?", [
      workspaceID,
      projectID,
    ]),
  );
}

/** Step pertence ao projeto via plan_steps.project_id E plans.project_id coerentes. */
export function stepBelongsToProject(
  store: { get<T>(sql: string, params?: Array<string | number | null>): T | undefined },
  projectID: string,
  planID: string,
  stepID: string,
): boolean {
  if (!projectID || !planID || !stepID) return false;
  const row = store.get<{ project_id: string; plan_id: string }>(
    "SELECT project_id, plan_id FROM plan_steps WHERE id = ? AND plan_id = ?",
    [stepID, planID],
  );
  if (!row || row.project_id !== projectID) return false;
  return Boolean(store.get<{ id: string }>("SELECT id FROM plans WHERE id = ? AND project_id = ?", [planID, projectID]));
}

export function planBelongsToProject(
  store: { get<T>(sql: string, params?: Array<string | number | null>): T | undefined },
  planID: string,
  projectID: string,
): boolean {
  if (!planID || !projectID) return false;
  return Boolean(store.get<{ id: string }>("SELECT id FROM plans WHERE id = ? AND project_id = ?", [planID, projectID]));
}

/** Evidência pertence ao projeto (e à sessão, quando informada). */
export function evidenceBelongsToScope(
  store: { get<T>(sql: string, params?: Array<string | number | null>): T | undefined },
  evidenceID: string,
  projectID: string,
  sessionID?: string | null,
): boolean {
  if (!evidenceID || !projectID) return false;
  const row = store.get<{ project_id: string; session_id: string }>(
    "SELECT project_id, session_id FROM tool_evidence WHERE id = ?",
    [evidenceID],
  );
  if (!row || row.project_id !== projectID) return false;
  if (sessionID !== undefined && sessionID !== null && sessionID !== "") {
    return row.session_id === sessionID;
  }
  return true;
}

/** Resolve o dono persistido de um recurso via allowlist central (projectID/sessionID). */
export function resourceOwner(
  store: { get<T>(sql: string, params?: Array<string | number | null>): T | undefined },
  table: ResourceTable,
  id: string,
): { projectID: string; sessionID: string | null } | undefined {
  if (!id) return undefined;
  const spec = RESOURCE_TABLES[table];
  const row = store.get<{ project_id: string; session_id: string | null }>(
    `SELECT project_id, ${spec.sessionColumn ? "session_id" : "'' AS session_id"} FROM ${spec.table} WHERE id = ?`,
    [id],
  );
  if (!row || !row.project_id) return undefined;
  return { projectID: row.project_id, sessionID: spec.sessionColumn ? (row.session_id ?? null) : null };
}

/** Retorna a linha do recurso somente se pertencer ao escopo (404/403 sem vazar existência). */
export function findResourceInScope<T extends { project_id?: string | null; session_id?: string | null }>(
  store: { get<R>(sql: string, params?: Array<string | number | null>): R | undefined },
  table: ResourceTable,
  id: string,
  scope: ResourceLookup,
): T | undefined {
  if (!id || !scope.projectID) return undefined;
  const spec = RESOURCE_TABLES[table];
  const row = store.get<T & { project_id?: string | null; session_id?: string | null }>(
    `SELECT * FROM ${spec.table} WHERE id = ?`,
    [id],
  );
  if (!row || row.project_id !== scope.projectID) return undefined;
  if (scope.sessionID && spec.sessionColumn && (row.session_id ?? "") !== scope.sessionID) return undefined;
  return row;
}
