/** Primitivas determinísticas do Kernel cognitivo (missão, lease/fencing, orçamento, idempotência, HALT, checkpoints). */
import type { Store } from "../db.ts";
import { now, randomId } from "../util.ts";
import { appendCognitiveEvent, canonicalJson, sha256Canonical } from "./events.ts";
import {
  CognitionError,
  DEFAULT_MAX_APPLICATIONS,
  DEFAULT_MAX_CYCLES,
  type CognitiveBudgetRow,
  type CognitiveCheckpointRow,
  type CognitiveCriterion,
  type CognitiveLeaseRow,
  type CognitiveMissionRow,
  type CognitiveOperationRow,
  type HaltOutcome,
  type MissionState,
} from "./types.ts";

const HALT_OUTCOMES: readonly string[] = ["SUCCESS", "PARTIAL", "FAILURE", "BLOCKED", "TERMINATED"];
const DEFAULT_LEASE_TTL_MS = 60_000;

// ---------------------------------------------------------------------------
// Missão
// ---------------------------------------------------------------------------

export interface CreateCognitiveMissionInput {
  id?: string;
  projectID: string;
  sessionID?: string | null;
  workspaceID?: string | null;
  agentID?: string | null;
  role?: string | null;
  problem?: string | null;
  planID?: string | null;
  focus?: unknown;
  criteria?: CognitiveCriterion[];
  checklist?: unknown;
  pending?: string[];
  blockers?: string[];
  nextB?: unknown;
  evidence?: unknown;
  knowledge?: unknown;
  lastResult?: string | null;
  maxCycles?: number;
  maxApplications?: number;
}

export function getCognitiveMission(store: Store, missionID: string): CognitiveMissionRow | undefined {
  return store.get<CognitiveMissionRow>("SELECT * FROM cognitive_missions WHERE id = ?", [missionID]);
}

export function requireCognitiveMission(store: Store, missionID: string): CognitiveMissionRow {
  const mission = getCognitiveMission(store, missionID);
  if (!mission) {
    throw new CognitionError("missao_nao_encontrada", `missão não encontrada: ${missionID}`, { missionID });
  }
  return mission;
}

export function createCognitiveMission(store: Store, input: CreateCognitiveMissionInput): CognitiveMissionRow {
  const id = input.id && input.id.trim().length > 0 ? input.id : randomId("cms");
  const ts = now();
  return store.tx(() => {
    store.run(
      `INSERT INTO cognitive_missions(
         id, project_id, session_id, workspace_id, agent_id, role, problem, plan_id,
         state, state_version, focus_json, criteria_json, checklist_json, pending_json,
         blockers_json, next_b_json, evidence_json, knowledge_json, last_result, created_at, updated_at
       ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.projectID,
        input.sessionID ?? null,
        input.workspaceID ?? null,
        input.agentID ?? null,
        input.role ?? null,
        input.problem ?? null,
        input.planID ?? null,
        input.focus === undefined ? null : canonicalJson(input.focus),
        canonicalJson(input.criteria ?? []),
        canonicalJson(input.checklist ?? []),
        canonicalJson(input.pending ?? []),
        canonicalJson(input.blockers ?? []),
        input.nextB === undefined ? null : canonicalJson(input.nextB),
        input.evidence === undefined ? null : canonicalJson(input.evidence),
        input.knowledge === undefined ? null : canonicalJson(input.knowledge),
        input.lastResult === undefined ? null : input.lastResult,
        ts,
        ts,
      ],
    );
    initCognitiveBudget(store, id, {
      maxCycles: input.maxCycles,
      maxApplications: input.maxApplications,
    });
    appendCognitiveEvent(store, {
      projectID: input.projectID,
      missionID: id,
      type: "KERNEL.MISSION.CREATED",
      payload: {
        missionId: id,
        planId: input.planID ?? null,
        agentId: input.agentID ?? null,
        role: input.role ?? null,
      },
    });
    return requireCognitiveMission(store, id);
  });
}

export function assertMissionMutable(store: Store, missionID: string): CognitiveMissionRow {
  const mission = requireCognitiveMission(store, missionID);
  if (mission.state === "HALTED") {
    throw new CognitionError("mission_halted", `missão já encerrada (HALTED): ${missionID}`, {
      missionID,
      haltOutcome: mission.halt_outcome,
    });
  }
  return mission;
}

export interface CognitiveMissionStatePatch {
  state?: MissionState;
  focus?: unknown;
  criteria?: CognitiveCriterion[];
  checklist?: unknown;
  pending?: string[];
  blockers?: string[];
  nextB?: unknown;
  evidence?: unknown;
  knowledge?: unknown;
  lastResult?: string | null;
  haltOutcome?: HaltOutcome | null;
  haltReport?: unknown;
  haltedAt?: number | null;
}

export function updateCognitiveMissionState(
  store: Store,
  missionID: string,
  patch: CognitiveMissionStatePatch,
): CognitiveMissionRow {
  return store.tx(() => {
    const mission = assertMissionMutable(store, missionID);
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    const push = (column: string, value: string | number | null): void => {
      sets.push(`${column} = ?`);
      params.push(value);
    };
    if (patch.state !== undefined) push("state", patch.state);
    if (patch.focus !== undefined) push("focus_json", patch.focus === null ? null : canonicalJson(patch.focus));
    if (patch.criteria !== undefined) push("criteria_json", canonicalJson(patch.criteria));
    if (patch.checklist !== undefined) push("checklist_json", canonicalJson(patch.checklist));
    if (patch.pending !== undefined) push("pending_json", canonicalJson(patch.pending));
    if (patch.blockers !== undefined) push("blockers_json", canonicalJson(patch.blockers));
    if (patch.nextB !== undefined) push("next_b_json", patch.nextB === null ? null : canonicalJson(patch.nextB));
    if (patch.evidence !== undefined) push("evidence_json", patch.evidence === null ? null : canonicalJson(patch.evidence));
    if (patch.knowledge !== undefined) push("knowledge_json", patch.knowledge === null ? null : canonicalJson(patch.knowledge));
    if (patch.lastResult !== undefined) push("last_result", patch.lastResult);
    if (patch.haltOutcome !== undefined) push("halt_outcome", patch.haltOutcome);
    if (patch.haltReport !== undefined) {
      push("halt_report_json", patch.haltReport === null ? null : canonicalJson(patch.haltReport));
    }
    if (patch.haltedAt !== undefined) push("halted_at", patch.haltedAt);
    if (sets.length === 0) return mission;
    push("updated_at", now());
    params.push(missionID);
    store.run(`UPDATE cognitive_missions SET ${sets.join(", ")} WHERE id = ?`, params);
    return requireCognitiveMission(store, missionID);
  });
}

export function assertStateVersion(store: Store, missionID: string, expectedStateVersion: number): CognitiveMissionRow {
  const mission = requireCognitiveMission(store, missionID);
  if (mission.state_version !== expectedStateVersion) {
    throw new CognitionError(
      "stale_state",
      `state_version obsoleto: esperado ${expectedStateVersion}, atual ${mission.state_version}`,
      { missionID, expectedStateVersion, currentStateVersion: mission.state_version },
    );
  }
  return mission;
}

/** Incrementa state_version (em transação) e retorna o novo valor. */
export function bumpStateVersion(store: Store, missionID: string): number {
  return store.tx(() => {
    const mission = assertMissionMutable(store, missionID);
    const next = mission.state_version + 1;
    store.run("UPDATE cognitive_missions SET state_version = ?, updated_at = ? WHERE id = ?", [next, now(), missionID]);
    return next;
  });
}

// ---------------------------------------------------------------------------
// Lease / fencing
// ---------------------------------------------------------------------------

export interface AcquireCognitiveLeaseInput {
  projectID: string;
  resourceID: string;
  sessionID: string;
  ttlMs?: number;
  nowMs?: number;
}

export type AcquireCognitiveLeaseResult =
  | { ok: true; lease: CognitiveLeaseRow }
  | { ok: false; error: "lease_fenced" | "lease_held_by_other_session"; holder: CognitiveLeaseRow };

export function getCognitiveLease(store: Store, resourceID: string): CognitiveLeaseRow | undefined {
  return store.get<CognitiveLeaseRow>("SELECT * FROM cognitive_leases WHERE resource_id = ?", [resourceID]);
}

export function acquireCognitiveLease(
  store: Store,
  input: AcquireCognitiveLeaseInput,
): AcquireCognitiveLeaseResult {
  const ts = input.nowMs ?? now();
  const ttlMs = input.ttlMs !== undefined && input.ttlMs > 0 ? input.ttlMs : DEFAULT_LEASE_TTL_MS;
  return store.tx(() => {
    const existing = getCognitiveLease(store, input.resourceID);
    if (existing && existing.expires_at > ts) {
      if (existing.owner_session_id === input.sessionID && existing.project_id === input.projectID) {
        const nextToken = existing.fencing_token + 1;
        const expiresAt = ts + ttlMs;
        store.run(
          "UPDATE cognitive_leases SET fencing_token = ?, expires_at = ?, updated_at = ? WHERE resource_id = ?",
          [nextToken, expiresAt, ts, input.resourceID],
        );
        const lease = getCognitiveLease(store, input.resourceID) as CognitiveLeaseRow;
        appendCognitiveEvent(store, {
          projectID: input.projectID,
          type: "KERNEL.LEASE.ACQUIRED",
          payload: {
            resourceId: input.resourceID,
            sessionId: input.sessionID,
            fencingToken: lease.fencing_token,
            expiresAt: lease.expires_at,
            renewed: true,
          },
        });
        return { ok: true, lease };
      }
      return {
        ok: false,
        error: existing.project_id !== input.projectID ? "lease_fenced" : "lease_held_by_other_session",
        holder: existing,
      };
    }
    // Livre ou expirado: takeover permitido, token sempre incrementa.
    const nextToken = (existing?.fencing_token ?? 0) + 1;
    const expiresAt = ts + ttlMs;
    store.run(
      `INSERT INTO cognitive_leases(resource_id, project_id, owner_session_id, fencing_token, expires_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?)
       ON CONFLICT(resource_id) DO UPDATE SET
         project_id = excluded.project_id,
         owner_session_id = excluded.owner_session_id,
         fencing_token = excluded.fencing_token,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at`,
      [input.resourceID, input.projectID, input.sessionID, nextToken, expiresAt, ts],
    );
    const lease = getCognitiveLease(store, input.resourceID) as CognitiveLeaseRow;
    appendCognitiveEvent(store, {
      projectID: input.projectID,
      type: "KERNEL.LEASE.ACQUIRED",
      payload: {
        resourceId: input.resourceID,
        sessionId: input.sessionID,
        fencingToken: lease.fencing_token,
        expiresAt: lease.expires_at,
        renewed: false,
      },
    });
    return { ok: true, lease };
  });
}

export interface VerifyCognitiveLeaseInput {
  resourceID: string;
  projectID: string;
  sessionID: string;
  fencingToken?: number;
  nowMs?: number;
}

export function verifyCognitiveLease(store: Store, input: VerifyCognitiveLeaseInput): CognitiveLeaseRow {
  const ts = input.nowMs ?? now();
  const lease = getCognitiveLease(store, input.resourceID);
  if (!lease) {
    throw new CognitionError("lease_fenced", `lease inexistente para recurso ${input.resourceID}`, {
      resourceID: input.resourceID,
    });
  }
  if (lease.project_id !== input.projectID) {
    throw new CognitionError("lease_fenced", `lease pertence a outro projeto: ${input.resourceID}`, {
      resourceID: input.resourceID,
    });
  }
  if (lease.expires_at <= ts) {
    throw new CognitionError("lease_fenced", `lease expirado: ${input.resourceID}`, {
      resourceID: input.resourceID,
      expiresAt: lease.expires_at,
    });
  }
  if (lease.owner_session_id !== input.sessionID) {
    throw new CognitionError("lease_fenced", `lease pertence a outra sessão: ${input.resourceID}`, {
      resourceID: input.resourceID,
      ownerSessionID: lease.owner_session_id,
    });
  }
  if (input.fencingToken !== undefined && lease.fencing_token !== input.fencingToken) {
    throw new CognitionError("lease_fenced", `fencing token obsoleto: ${input.resourceID}`, {
      resourceID: input.resourceID,
      providedToken: input.fencingToken,
      currentToken: lease.fencing_token,
    });
  }
  return lease;
}

export interface ReleaseCognitiveLeaseInput {
  resourceID: string;
  projectID?: string;
  sessionID?: string;
  fencingToken?: number;
}

export function releaseCognitiveLease(store: Store, input: ReleaseCognitiveLeaseInput): boolean {
  return store.tx(() => {
    const lease = getCognitiveLease(store, input.resourceID);
    if (!lease) return false;
    if (input.projectID !== undefined && lease.project_id !== input.projectID) return false;
    if (input.sessionID !== undefined && lease.owner_session_id !== input.sessionID) return false;
    if (input.fencingToken !== undefined && lease.fencing_token !== input.fencingToken) return false;
    // Tombstone expirado: mantém o fencing_token monotônico por recurso (novo acquire incrementa).
    store.run("UPDATE cognitive_leases SET expires_at = 0, updated_at = ? WHERE resource_id = ?", [
      now(),
      input.resourceID,
    ]);
    appendCognitiveEvent(store, {
      projectID: lease.project_id,
      type: "KERNEL.LEASE.RELEASED",
      payload: {
        resourceId: input.resourceID,
        sessionId: lease.owner_session_id,
        fencingToken: lease.fencing_token,
      },
    });
    return true;
  });
}

// ---------------------------------------------------------------------------
// Orçamento
// ---------------------------------------------------------------------------

export interface InitCognitiveBudgetOptions {
  maxCycles?: number;
  maxApplications?: number;
}

export function initCognitiveBudget(
  store: Store,
  missionID: string,
  options: InitCognitiveBudgetOptions = {},
): CognitiveBudgetRow {
  const maxCycles = options.maxCycles ?? DEFAULT_MAX_CYCLES;
  const maxApplications = options.maxApplications ?? DEFAULT_MAX_APPLICATIONS;
  const ts = now();
  store.run(
    `INSERT INTO cognitive_budgets(mission_id, max_cycles, max_applications, cycles_used, applications_used, updated_at)
     VALUES(?, ?, ?, 0, 0, ?)
     ON CONFLICT(mission_id) DO UPDATE SET
       max_cycles = excluded.max_cycles,
       max_applications = excluded.max_applications,
       updated_at = excluded.updated_at`,
    [missionID, maxCycles, maxApplications, ts],
  );
  return getCognitiveBudget(store, missionID) as CognitiveBudgetRow;
}

export function getCognitiveBudget(store: Store, missionID: string): CognitiveBudgetRow | undefined {
  return store.get<CognitiveBudgetRow>("SELECT * FROM cognitive_budgets WHERE mission_id = ?", [missionID]);
}

export function consumeCognitiveBudget(
  store: Store,
  missionID: string,
  kind: "cycle" | "application",
): CognitiveBudgetRow {
  type Outcome =
    | { ok: true; budget: CognitiveBudgetRow }
    | { ok: false; used: number; max: number; missionProjectID: string };
  const outcome = store.tx<Outcome>(() => {
    const budget = getCognitiveBudget(store, missionID);
    if (!budget) {
      throw new CognitionError("missao_nao_encontrada", `orçamento não encontrado para missão: ${missionID}`, {
        missionID,
      });
    }
    const mission = getCognitiveMission(store, missionID);
    const missionProjectID = mission?.project_id ?? "";
    const ts = now();
    if (kind === "cycle") {
      if (budget.cycles_used >= budget.max_cycles) {
        return { ok: false, used: budget.cycles_used, max: budget.max_cycles, missionProjectID };
      }
      store.run(
        "UPDATE cognitive_budgets SET cycles_used = cycles_used + 1, updated_at = ? WHERE mission_id = ?",
        [ts, missionID],
      );
    } else {
      if (budget.applications_used >= budget.max_applications) {
        return { ok: false, used: budget.applications_used, max: budget.max_applications, missionProjectID };
      }
      store.run(
        "UPDATE cognitive_budgets SET applications_used = applications_used + 1, updated_at = ? WHERE mission_id = ?",
        [ts, missionID],
      );
    }
    return { ok: true, budget: getCognitiveBudget(store, missionID) as CognitiveBudgetRow };
  });

  if (!outcome.ok) {
    // Evento emitido fora da transação para persistir mesmo com o erro budget_exhausted.
    appendCognitiveEvent(store, {
      projectID: outcome.missionProjectID,
      missionID,
      type: "KERNEL.BUDGET.EXHAUSTED",
      payload: { kind, used: outcome.used, max: outcome.max },
    });
    const label = kind === "cycle" ? "ciclos" : "aplicações";
    throw new CognitionError(
      "budget_exhausted",
      `orçamento de ${label} esgotado (${outcome.used}/${outcome.max})`,
      { missionID, kind, used: outcome.used, max: outcome.max },
    );
  }
  return outcome.budget;
}

// ---------------------------------------------------------------------------
// Idempotência
// ---------------------------------------------------------------------------

export interface RunIdempotentOperationInput {
  missionID: string;
  operationID: string;
  request: unknown;
}

export interface RunIdempotentOperationResult<T> {
  replayed: boolean;
  response: T;
}

export function getCognitiveOperation(
  store: Store,
  missionID: string,
  operationID: string,
): CognitiveOperationRow | undefined {
  return store.get<CognitiveOperationRow>(
    "SELECT * FROM cognitive_operations WHERE mission_id = ? AND operation_id = ?",
    [missionID, operationID],
  );
}

/**
 * Executa `fn` uma única vez por (missionID, operationID). Replay com mesmo request devolve
 * a resposta persistida sem reexecutar; request divergente lança `operation_id_conflict`.
 */
export function runIdempotentOperation<T>(
  store: Store,
  input: RunIdempotentOperationInput,
  fn: () => T,
): RunIdempotentOperationResult<T> {
  if (typeof input.operationID !== "string" || input.operationID.trim().length === 0) {
    throw new CognitionError("halt_invalido", "operationID é obrigatório", { missionID: input.missionID });
  }
  const requestHash = sha256Canonical(input.request === undefined ? null : input.request);
  return store.tx(() => {
    const existing = getCognitiveOperation(store, input.missionID, input.operationID);
    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw new CognitionError(
          "operation_id_conflict",
          `operation_id reutilizado com request diferente: ${input.operationID}`,
          { missionID: input.missionID, operationID: input.operationID },
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(existing.response_json);
      } catch {
        parsed = existing.response_json;
      }
      return { replayed: true, response: parsed as T };
    }
    const response = fn();
    store.run(
      `INSERT INTO cognitive_operations(mission_id, operation_id, request_hash, response_json, created_at)
       VALUES(?, ?, ?, ?, ?)`,
      [
        input.missionID,
        input.operationID,
        requestHash,
        canonicalJson(response === undefined ? null : response),
        now(),
      ],
    );
    return { replayed: false, response };
  });
}

// ---------------------------------------------------------------------------
// HALT
// ---------------------------------------------------------------------------

export interface HaltCognitiveMissionInput {
  missionID: string;
  outcome: HaltOutcome;
  reasonCode: string;
  report?: unknown;
}

export function parseCognitiveCriteria(raw: string | null): CognitiveCriterion[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: CognitiveCriterion[] = [];
    for (const item of parsed) {
      if (typeof item !== "object" || item === null) continue;
      const record = item as Record<string, unknown>;
      if (typeof record.id !== "string") continue;
      out.push({
        id: record.id,
        condition: typeof record.condition === "string" ? record.condition : "",
        mandatory: record.mandatory !== false,
        status: (typeof record.status === "string" ? record.status : "OPEN") as CognitiveCriterion["status"],
        evidenceRefs: Array.isArray(record.evidenceRefs)
          ? record.evidenceRefs.filter((ref): ref is string => typeof ref === "string")
          : [],
      });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Encerra a missão (terminal). SUCCESS exige todos os critérios obrigatórios
 * (`mandatory !== false`) com status PASS e ao menos uma evidência referenciada.
 */
export function haltCognitiveMission(store: Store, input: HaltCognitiveMissionInput): CognitiveMissionRow {
  return store.tx(() => {
    const mission = requireCognitiveMission(store, input.missionID);
    if (mission.state === "HALTED") {
      throw new CognitionError("missao_ja_haltada", `missão já encerrada (HALTED): ${input.missionID}`, {
        missionID: input.missionID,
        haltOutcome: mission.halt_outcome,
      });
    }
    if (typeof input.outcome !== "string" || !HALT_OUTCOMES.includes(input.outcome)) {
      throw new CognitionError("halt_invalido", `outcome de HALT inválido: ${String(input.outcome)}`, {
        missionID: input.missionID,
        outcome: input.outcome,
      });
    }
    if (typeof input.reasonCode !== "string" || input.reasonCode.trim().length === 0) {
      throw new CognitionError("halt_invalido", "reasonCode é obrigatório para HALT", {
        missionID: input.missionID,
      });
    }

    if (input.outcome === "SUCCESS") {
      const criteria = parseCognitiveCriteria(mission.criteria_json);
      const mandatory = criteria.filter((criterion) => criterion.mandatory !== false);
      for (const criterion of mandatory) {
        const refs = Array.isArray(criterion.evidenceRefs) ? criterion.evidenceRefs : [];
        if (criterion.status !== "PASS" || refs.length === 0) {
          throw new CognitionError(
            "criterio_obrigatorio_pendente",
            `SUCCESS exige critério obrigatório PASS com evidência: ${criterion.id}`,
            { missionID: input.missionID, criterionId: criterion.id, status: criterion.status },
          );
        }
      }
    }

    const ts = now();
    const report = input.report === undefined ? { reasonCode: input.reasonCode } : input.report;
    store.run(
      `UPDATE cognitive_missions
       SET state = 'HALTED', halt_outcome = ?, halt_report_json = ?, halted_at = ?, updated_at = ?
       WHERE id = ?`,
      [input.outcome, canonicalJson(report), ts, ts, input.missionID],
    );
    appendCognitiveEvent(store, {
      projectID: mission.project_id,
      missionID: mission.id,
      type: "KERNEL.HALT",
      payload: {
        outcome: input.outcome,
        reasonCode: input.reasonCode,
        stateVersion: mission.state_version,
      },
    });
    return requireCognitiveMission(store, input.missionID);
  });
}

// ---------------------------------------------------------------------------
// Checkpoints
// ---------------------------------------------------------------------------

export interface CreateCognitiveCheckpointInput {
  missionID: string;
  cycleID?: string | null;
  stateVersion?: number;
  kind?: string;
  payload?: unknown;
}

export function getCognitiveCheckpoint(store: Store, id: string): CognitiveCheckpointRow | undefined {
  return store.get<CognitiveCheckpointRow>("SELECT * FROM cognitive_checkpoints WHERE id = ?", [id]);
}

export function createCognitiveCheckpoint(
  store: Store,
  input: CreateCognitiveCheckpointInput,
): CognitiveCheckpointRow {
  return store.tx(() => {
    const mission = requireCognitiveMission(store, input.missionID);
    const stateVersion = input.stateVersion ?? mission.state_version;
    const kind = input.kind ?? "GENERIC";
    const cycleID = input.cycleID ?? null;
    const payloadJSON = canonicalJson(input.payload === undefined ? null : input.payload);
    const hash = sha256Canonical({
      mission_id: mission.id,
      cycle_id: cycleID,
      state_version: stateVersion,
      kind,
      payload_json: payloadJSON,
    });
    const id = randomId("ccp");
    const ts = now();
    store.run(
      `INSERT INTO cognitive_checkpoints(id, mission_id, cycle_id, state_version, kind, payload_json, hash, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, mission.id, cycleID, stateVersion, kind, payloadJSON, hash, ts],
    );
    appendCognitiveEvent(store, {
      projectID: mission.project_id,
      missionID: mission.id,
      cycleID,
      type: "KERNEL.CHECKPOINT",
      payload: { checkpointId: id, kind, stateVersion, hash },
    });
    return getCognitiveCheckpoint(store, id) as CognitiveCheckpointRow;
  });
}
