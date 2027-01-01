/**
 * Delegações imutáveis por tarefa/tentativa e validade do aceite (v0.8).
 *
 * Registra em `cognitive_delegations` (apenas INSERT) o snapshot de critérios,
 * requisitos materiais da missão, identidade da missão, manifesto UPS e vínculo
 * tarefa↔tentativa↔workspace no momento da delegação/claim.
 */
import { createHash } from "node:crypto";
import type { Store } from "../db.ts";
import { now, randomId } from "../util.ts";
import type { CoordinationTaskRow } from "./types.ts";
import {
  evaluateAcceptanceEvidence,
  inspectStoredCriteria,
  resolveStepScope,
  type AcceptanceEvaluation,
  type StoredCriterion,
} from "../core/evidence.ts";
import { resolveWorkspace } from "../core/projects.ts";
import { canonicalJson } from "./events.ts";
import { parseCognitiveCriteria } from "./kernel.ts";

function hashCanonical(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export interface CriteriaSnapshot {
  task: StoredCriterion[];
  step: StoredCriterion[];
  taskInvalid: boolean;
  stepInvalid: boolean;
  planStepMissing: boolean;
}

export function criteriaSnapshot(
  store: Store,
  projectID: string,
  doneWhenJSON: string | null | undefined,
  planStepID: string | null | undefined,
): CriteriaSnapshot {
  const taskInspection = inspectStoredCriteria(doneWhenJSON);
  let step: StoredCriterion[] = [];
  let stepInvalid = false;
  let planStepMissing = false;
  if (planStepID) {
    const scope = resolveStepScope(store, projectID, planStepID);
    if (!scope.found) planStepMissing = true;
    else {
      step = scope.criteria;
      stepInvalid = scope.criteriaInvalid;
    }
  }
  return { task: taskInspection.criteria, step, taskInvalid: taskInspection.invalid, stepInvalid, planStepMissing };
}

export function criteriaHash(
  store: Store,
  projectID: string,
  doneWhenJSON: string | null | undefined,
  planStepID: string | null | undefined,
): string {
  const snapshot = criteriaSnapshot(store, projectID, doneWhenJSON, planStepID);
  return hashCanonical({ task: snapshot.task, step: snapshot.step });
}

interface MissionHashRow {
  id: string;
  role: string | null;
  problem: string | null;
  criteria_json: string | null;
  state_version: number;
}

function getMissionHashRow(store: Store, missionID: string | null | undefined): MissionHashRow | undefined {
  if (!missionID) return undefined;
  return store.get<MissionHashRow>(
    "SELECT id, role, problem, criteria_json, state_version FROM cognitive_missions WHERE id = ?",
    [missionID],
  );
}

export function missionRequirementsHash(store: Store, missionID: string | null | undefined): string {
  const row = getMissionHashRow(store, missionID);
  const criteria = parseCognitiveCriteria(row?.criteria_json ?? null).map((criterion) => ({
    id: criterion.id,
    condition: criterion.condition,
    mandatory: criterion.mandatory !== false,
  }));
  return hashCanonical({
    missionID: missionID ?? null,
    role: row?.role ?? null,
    problem: row?.problem ?? null,
    criteria,
  });
}

export function missionIdentityHash(store: Store, missionID: string | null | undefined): string {
  const row = getMissionHashRow(store, missionID);
  return hashCanonical({
    missionID: missionID ?? null,
    role: row?.role ?? null,
    problem: row?.problem ?? null,
  });
}

export function missionMaterialChange(
  store: Store,
  basis: DelegationBasis,
  missionID: string | null | undefined,
): string | null {
  const prev = Array.isArray(basis.missionCriteria) ? basis.missionCriteria : null;
  if (!prev) {
    return missionRequirementsHash(store, missionID) !== basis.missionRequirementsHash
      ? "requisitos_da_missao_alterados"
      : null;
  }
  const row = getMissionHashRow(store, missionID);
  const current = parseCognitiveCriteria(row?.criteria_json ?? null).map((criterion) => ({
    id: criterion.id,
    condition: criterion.condition,
    mandatory: criterion.mandatory !== false,
    status: criterion.status,
  }));
  const prevByID = new Map(prev.map((criterion) => [criterion.id, criterion]));
  const currentIDs = new Set(current.map((criterion) => criterion.id));
  for (const old of prev) {
    if (!currentIDs.has(old.id)) return "requisitos_da_missao_alterados";
  }
  for (const criterion of current) {
    const old = prevByID.get(criterion.id);
    if (!old) {
      if (criterion.status !== "PASS") return "requisitos_da_missao_alterados";
      continue;
    }
    if (
      old.condition !== criterion.condition ||
      (old.mandatory !== false) !== (criterion.mandatory !== false)
    ) {
      return "requisitos_da_missao_alterados";
    }
  }
  return null;
}

function effectiveMissionID(store: Store, taskRow: CoordinationTaskRow): string | null {
  if (taskRow.mission_id && taskRow.mission_id.trim().length > 0) return taskRow.mission_id;
  return (
    store.get<{ mission_id: string }>("SELECT mission_id FROM cognitive_coordinations WHERE id = ?", [
      taskRow.coordination_id,
    ])?.mission_id ?? null
  );
}

function effectivePlanID(store: Store, taskRow: CoordinationTaskRow): string | null {
  if (taskRow.plan_id && taskRow.plan_id.trim().length > 0) return taskRow.plan_id;
  return (
    store.get<{ plan_id: string | null }>("SELECT plan_id FROM cognitive_coordinations WHERE id = ?", [
      taskRow.coordination_id,
    ])?.plan_id ?? null
  );
}

function latestStepAttemptRow(
  store: Store,
  projectID: string,
  planStepID: string | null | undefined,
): { id: string; workspace_id: string; started_at: number } | undefined {
  if (!planStepID) return undefined;
  return store.get<{ id: string; workspace_id: string; started_at: number }>(
    "SELECT id, workspace_id, started_at FROM plan_step_attempts WHERE project_id = ? AND step_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
    [projectID, planStepID],
  );
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function uniqueStrings(values: string[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

export interface MissionCriterionSnapshot {
  id: string;
  condition: string;
  mandatory: boolean;
  status: string;
}

export interface DelegationBasis {
  taskCriteriaHash: string;
  stepCriteriaHash: string;
  criteriaHash: string;
  missionRequirementsHash: string;
  missionIdentityHash: string;
  missionCriteria?: MissionCriterionSnapshot[];
  manifestID: string;
  taskID: string;
  planStepID: string | null;
  attemptCount: number;
  stepAttemptID: string;
  workspaceID: string;
}

export interface TaskDelegationView {
  id: string;
  taskID: string;
  coordinationID: string;
  projectID: string;
  missionID: string | null;
  planID: string | null;
  planStepID: string | null;
  kind: "delegation" | "attempt" | string;
  attemptCount: number;
  stepAttemptID: string;
  workspaceID: string;
  criteriaHash: string;
  missionMaterialHash: string;
  manifestID: string;
  stateVersion: number;
  basis: DelegationBasis;
  createdAt: number;
}

interface DelegationRow {
  id: string;
  task_id: string;
  coordination_id: string;
  project_id: string;
  mission_id: string | null;
  plan_id: string | null;
  plan_step_id: string | null;
  kind: string;
  attempt_count: number;
  step_attempt_id: string;
  workspace_id: string;
  criteria_hash: string;
  mission_material_hash: string;
  manifest_id: string;
  state_version: number;
  basis_json: string;
  created_at: number;
}

function rowToDelegationView(row: DelegationRow): TaskDelegationView {
  const raw = parseJsonObject(row.basis_json) ?? {};
  const str = (key: string, fallback: string): string => (typeof raw[key] === "string" ? (raw[key] as string) : fallback);
  const num = (key: string, fallback: number): number => (typeof raw[key] === "number" ? (raw[key] as number) : fallback);
  const missionCriteria = Array.isArray(raw.missionCriteria)
    ? raw.missionCriteria
        .filter((item): item is Record<string, unknown> => isRecord(item))
        .map((item) => ({
          id: typeof item.id === "string" ? item.id : "",
          condition: typeof item.condition === "string" ? item.condition : "",
          mandatory: item.mandatory !== false,
          status: typeof item.status === "string" ? item.status : "OPEN",
        }))
    : undefined;
  const basis: DelegationBasis = {
    taskCriteriaHash: str("taskCriteriaHash", ""),
    stepCriteriaHash: str("stepCriteriaHash", ""),
    criteriaHash: str("criteriaHash", row.criteria_hash),
    missionRequirementsHash: str("missionRequirementsHash", row.mission_material_hash),
    missionIdentityHash: str("missionIdentityHash", ""),
    ...(missionCriteria !== undefined ? { missionCriteria } : {}),
    manifestID: str("manifestID", row.manifest_id),
    taskID: str("taskID", row.task_id),
    planStepID: typeof raw.planStepID === "string" ? raw.planStepID : row.plan_step_id,
    attemptCount: num("attemptCount", row.attempt_count),
    stepAttemptID: str("stepAttemptID", row.step_attempt_id),
    workspaceID: str("workspaceID", row.workspace_id),
  };
  return {
    id: row.id,
    taskID: row.task_id,
    coordinationID: row.coordination_id,
    projectID: row.project_id,
    missionID: row.mission_id,
    planID: row.plan_id,
    planStepID: row.plan_step_id,
    kind: row.kind,
    attemptCount: row.attempt_count,
    stepAttemptID: row.step_attempt_id,
    workspaceID: row.workspace_id,
    criteriaHash: row.criteria_hash,
    missionMaterialHash: row.mission_material_hash,
    manifestID: row.manifest_id,
    stateVersion: row.state_version,
    basis,
    createdAt: row.created_at,
  };
}

export function listTaskDelegations(store: Store, taskID: string): TaskDelegationView[] {
  return store
    .all<DelegationRow>(
      "SELECT * FROM cognitive_delegations WHERE task_id = ? ORDER BY created_at ASC, rowid ASC",
      [taskID],
    )
    .map(rowToDelegationView);
}

export function latestTaskDelegation(store: Store, taskID: string): TaskDelegationView | undefined {
  const row = store.get<DelegationRow>(
    "SELECT * FROM cognitive_delegations WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    [taskID],
  );
  return row ? rowToDelegationView(row) : undefined;
}

export function firstTaskDelegation(store: Store, taskID: string): TaskDelegationView | undefined {
  const row = store.get<DelegationRow>(
    "SELECT * FROM cognitive_delegations WHERE task_id = ? AND kind = 'delegation' ORDER BY created_at ASC, rowid ASC LIMIT 1",
    [taskID],
  );
  return row ? rowToDelegationView(row) : undefined;
}

export function latestDelegationRevision(store: Store, taskID: string): TaskDelegationView | undefined {
  const row = store.get<DelegationRow>(
    "SELECT * FROM cognitive_delegations WHERE task_id = ? AND kind = 'delegation' ORDER BY created_at DESC, rowid DESC LIMIT 1",
    [taskID],
  );
  return row ? rowToDelegationView(row) : undefined;
}

export function latestAttemptBinding(store: Store, taskID: string): TaskDelegationView | undefined {
  const row = store.get<DelegationRow>(
    "SELECT * FROM cognitive_delegations WHERE task_id = ? AND kind = 'attempt' ORDER BY created_at DESC, rowid DESC LIMIT 1",
    [taskID],
  );
  return row ? rowToDelegationView(row) : undefined;
}

export interface RecordTaskDelegationInput {
  taskRow: CoordinationTaskRow;
  kind: "delegation" | "attempt";
  attemptCount: number;
  manifestID?: string;
  nowMs?: number;
}

export function recordTaskDelegation(store: Store, input: RecordTaskDelegationInput): TaskDelegationView {
  const taskRow = input.taskRow;
  const projectID = taskRow.project_id;
  const snapshot = criteriaSnapshot(store, projectID, taskRow.done_when_json, taskRow.plan_step_id);
  const taskCriteriaHash = hashCanonical(snapshot.task);
  const stepCriteriaHash = hashCanonical(snapshot.step);
  const currentCriteriaHash = hashCanonical({ task: snapshot.task, step: snapshot.step });
  const missionID = effectiveMissionID(store, taskRow);
  const planID = effectivePlanID(store, taskRow);
  const requirementsHash = missionRequirementsHash(store, missionID);
  const identityHash = missionIdentityHash(store, missionID);
  const missionRow = getMissionHashRow(store, missionID);
  const stateVersion = missionRow?.state_version ?? 0;
  const missionCriteria = parseCognitiveCriteria(missionRow?.criteria_json ?? null).map((criterion) => ({
    id: criterion.id,
    condition: criterion.condition,
    mandatory: criterion.mandatory !== false,
    status: criterion.status,
  }));

  const attemptRow = latestStepAttemptRow(store, projectID, taskRow.plan_step_id);
  const stepAttemptID = attemptRow?.id ?? "";
  let workspaceID = "";
  if (taskRow.plan_step_id) {
    const stepScope = resolveStepScope(store, projectID, taskRow.plan_step_id);
    if (stepScope.found) workspaceID = stepScope.scope.workspaceID;
  }
  if (!workspaceID) {
    const project = store.get<{ directory: string }>("SELECT directory FROM projects WHERE id = ?", [projectID]);
    workspaceID = resolveWorkspace(store, projectID, { directory: project?.directory ?? "." }).id;
  }

  let manifestID = input.manifestID ?? "";
  if (!manifestID && input.kind === "attempt") {
    manifestID = latestTaskDelegation(store, taskRow.id)?.manifestID ?? firstTaskDelegation(store, taskRow.id)?.manifestID ?? "";
  }

  const basis: DelegationBasis = {
    taskCriteriaHash,
    stepCriteriaHash,
    criteriaHash: currentCriteriaHash,
    missionRequirementsHash: requirementsHash,
    missionIdentityHash: identityHash,
    missionCriteria,
    manifestID,
    taskID: taskRow.id,
    planStepID: taskRow.plan_step_id,
    attemptCount: input.attemptCount,
    stepAttemptID,
    workspaceID,
  };
  const id = randomId("cdl");
  const ts = input.nowMs ?? now();
  store.run(
    `INSERT INTO cognitive_delegations(
       id, task_id, coordination_id, project_id, mission_id, plan_id, plan_step_id, kind,
       attempt_count, step_attempt_id, workspace_id, criteria_hash, mission_material_hash,
       manifest_id, state_version, basis_json, created_at
     ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      taskRow.id,
      taskRow.coordination_id,
      projectID,
      missionID,
      planID,
      taskRow.plan_step_id,
      input.kind,
      input.attemptCount,
      stepAttemptID,
      workspaceID,
      currentCriteriaHash,
      requirementsHash,
      manifestID,
      stateVersion,
      canonicalJson(basis),
      ts,
    ],
  );
  const row = store.get<DelegationRow>("SELECT * FROM cognitive_delegations WHERE id = ?", [id]);
  if (!row) throw new Error("falha ao registrar delegação");
  return rowToDelegationView(row);
}

export interface DelegationIntegrityResult {
  ok: boolean;
  reasons: string[];
  delegation?: TaskDelegationView;
  delegationID?: string;
}

export function checkDelegationIntegrity(
  store: Store,
  taskRow: CoordinationTaskRow,
  opts: { includeMissionRequirements: boolean },
): DelegationIntegrityResult {
  void opts;
  const all = listTaskDelegations(store, taskRow.id);
  if (all.length === 0) return { ok: true, reasons: [], delegation: undefined };
  const baseline = latestDelegationRevision(store, taskRow.id) ?? latestTaskDelegation(store, taskRow.id);
  const reasons: string[] = [];
  const addReason = (reason: string): void => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  if (taskRow.plan_step_id) {
    const scope = resolveStepScope(store, taskRow.project_id, taskRow.plan_step_id);
    if (!scope.found) addReason("verificacao_passo_indisponivel");
    else if (scope.criteriaInvalid) addReason("criterio_invalido");
  }
  if (inspectStoredCriteria(taskRow.done_when_json).invalid) addReason("criterio_invalido");

  const snapshot = criteriaSnapshot(store, taskRow.project_id, taskRow.done_when_json, taskRow.plan_step_id);
  const currentCriteriaHash = hashCanonical({ task: snapshot.task, step: snapshot.step });
  if (!baseline) return { ok: reasons.length === 0, reasons };

  if (baseline.criteriaHash !== currentCriteriaHash) addReason("criterios_alterados");

  const missionID = effectiveMissionID(store, taskRow);
  const materialReason = missionMaterialChange(store, baseline.basis, missionID);
  if (materialReason !== null) addReason(materialReason);
  if (missionIdentityHash(store, missionID) !== baseline.basis.missionIdentityHash) {
    addReason("requisitos_da_missao_alterados");
  }

  const binding = latestAttemptBinding(store, taskRow.id) ?? baseline;
  const currentAttemptRow = latestStepAttemptRow(store, taskRow.project_id, taskRow.plan_step_id);
  const currentStepAttemptID = currentAttemptRow?.id ?? "";
  let skipWorkspaceCheck = false;
  if (binding.stepAttemptID !== "") {
    if (binding.stepAttemptID !== currentStepAttemptID) addReason("tentativa_substituida");
  } else if (taskRow.plan_step_id) {
    if (!currentAttemptRow) {
      skipWorkspaceCheck = true;
    } else {
      const firstAfterBinding = store.get<{ id: string }>(
        `SELECT id FROM plan_step_attempts
          WHERE project_id = ? AND step_id = ? AND started_at >= ?
          ORDER BY started_at ASC, rowid ASC LIMIT 1`,
        [taskRow.project_id, taskRow.plan_step_id, binding.createdAt],
      );
      if (!firstAfterBinding || firstAfterBinding.id !== currentAttemptRow.id) {
        addReason("tentativa_substituida");
      } else {
        skipWorkspaceCheck = true;
      }
    }
  }

  let currentWorkspaceID = currentAttemptRow?.workspace_id ?? "";
  if (!currentWorkspaceID) {
    const project = store.get<{ directory: string }>("SELECT directory FROM projects WHERE id = ?", [
      taskRow.project_id,
    ]);
    currentWorkspaceID = resolveWorkspace(store, taskRow.project_id, { directory: project?.directory ?? "." }).id;
  }
  if (!skipWorkspaceCheck && binding.workspaceID && binding.workspaceID !== currentWorkspaceID) {
    addReason("workspace_alterado");
  }
  if (binding.kind === "attempt" && taskRow.attempt_count !== binding.attemptCount) addReason("tentativa_alterada");

  return { ok: reasons.length === 0, reasons, delegation: baseline, delegationID: baseline.id };
}

export interface AcceptanceValidityInput {
  taskID: string;
  projectID?: string;
  coordinationID?: string;
}

export interface AcceptanceValidityResult {
  valid: boolean;
  reasons: string[];
  missingRequired: string[];
  limitations: string[];
  verifiedBy: string[];
  evaluation: AcceptanceEvaluation | null;
  delegationID: string | null;
  checkedAt: number;
}

function findTaskRowForValidity(store: Store, input: AcceptanceValidityInput): CoordinationTaskRow | undefined {
  const clauses = ["id = ?"];
  const params: string[] = [input.taskID];
  if (input.projectID !== undefined) {
    clauses.push("project_id = ?");
    params.push(input.projectID);
  }
  if (input.coordinationID !== undefined) {
    clauses.push("coordination_id = ?");
    params.push(input.coordinationID);
  }
  return store.get<CoordinationTaskRow>(
    `SELECT * FROM cognitive_tasks WHERE ${clauses.join(" AND ")}`,
    params,
  );
}

export function acceptanceStillValid(store: Store, input: AcceptanceValidityInput): AcceptanceValidityResult {
  const checkedAt = now();
  const taskRow = findTaskRowForValidity(store, input);
  if (!taskRow) {
    return {
      valid: false,
      reasons: ["tarefa_nao_encontrada"],
      missingRequired: [],
      limitations: [],
      verifiedBy: [],
      evaluation: null,
      delegationID: null,
      checkedAt,
    };
  }
  if (taskRow.status !== "ACCEPTED") {
    return {
      valid: false,
      reasons: ["tarefa_nao_aceita"],
      missingRequired: [],
      limitations: [],
      verifiedBy: [],
      evaluation: null,
      delegationID: null,
      checkedAt,
    };
  }

  const reasons: string[] = [];
  const addReason = (reason: string): void => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  const extraLimitations: string[] = [];

  const integrity = checkDelegationIntegrity(store, taskRow, { includeMissionRequirements: true });
  if (!integrity.ok) {
    for (const reason of integrity.reasons) addReason(reason);
  }
  if (integrity.delegation === undefined) extraLimitations.push("delegacao_ausente");
  const delegationID = integrity.delegation?.id ?? latestTaskDelegation(store, taskRow.id)?.id ?? null;

  const payload = parseJsonObject(taskRow.payload_json);
  const verification = payload && isRecord(payload.verification) ? payload.verification : null;
  if (!verification) {
    addReason("verificacao_ausente");
    return {
      valid: false,
      reasons,
      missingRequired: [],
      limitations: uniqueStrings([...extraLimitations, "verificacao_ausente"]),
      verifiedBy: [],
      evaluation: null,
      delegationID,
      checkedAt,
    };
  }

  const evidenceRefs =
    stringArray(verification.evidenceRefs) ?? stringArray(payload?.evidenceRefs) ?? [];
  const manualConfirmations = stringArray(verification.manualConfirmations) ?? [];
  const testsRaw = isRecord(verification.tests) ? verification.tests : undefined;
  const tests = testsRaw
    ? {
        ...(typeof testsRaw.command === "string" ? { command: testsRaw.command } : {}),
        ...(typeof testsRaw.passed === "boolean" ? { passed: testsRaw.passed } : {}),
        ...(typeof testsRaw.output === "string" ? { output: testsRaw.output } : {}),
      }
    : undefined;
  const commitSha = typeof verification.commitSha === "string" ? verification.commitSha : undefined;

  const evaluation = evaluateAcceptanceEvidence(store, {
    projectID: taskRow.project_id,
    task: {
      id: taskRow.id,
      planID: taskRow.plan_id,
      planStepID: taskRow.plan_step_id,
      doneWhenJSON: taskRow.done_when_json,
      createdAt: taskRow.created_at,
    },
    evidenceRefs,
    manualConfirmations,
    ...(tests !== undefined ? { tests } : {}),
    ...(commitSha !== undefined ? { commitSha } : {}),
  });
  if (!evaluation.verified) addReason("evidencia_invalidada");
  const limitations = uniqueStrings([...evaluation.limitations, ...extraLimitations]);
  const valid = reasons.length === 0 && evaluation.verified;
  return {
    valid,
    reasons,
    missingRequired: evaluation.missingRequired,
    limitations,
    verifiedBy: evaluation.verifiedBy,
    evaluation,
    delegationID,
    checkedAt,
  };
}
