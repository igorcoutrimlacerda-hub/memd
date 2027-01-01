/**
 * Adaptador UAO <-> missão cognitiva.
 * - Converte linhas de `cognitive_missions` em OfficialState (shared/uao.ts).
 * - Aplica envelopes UAO de forma controlada via Kernel (idempotência, versionamento, budget).
 * Nunca altera `notes`: candidatos de memória ficam apenas em knowledge_json.
 */
import type { Store } from "../db.ts";
import {
  validateUao,
  type ChecklistItem,
  type Criterion,
  type CriterionStatus,
  type EpistemicStatus,
  type EvidenceItem,
  type FocusState,
  type KnowledgeItem,
  type NextStep,
  type OfficialState,
  type UaoEnvelope,
  type UaoEvidence,
  type UaoValidationIssue,
} from "../../../shared/uao.ts";
import {
  assertMissionMutable,
  assertStateVersion,
  bumpStateVersion,
  consumeCognitiveBudget,
  getCognitiveBudget,
  requireCognitiveMission,
  runIdempotentOperation,
  updateCognitiveMissionState,
  type CognitiveMissionStatePatch,
} from "./kernel.ts";
import { appendCognitiveEvent } from "./events.ts";
import { CognitionError, type CognitiveCriterion, type CognitiveMissionRow } from "./types.ts";

const EPISTEMIC_STATUSES: readonly string[] = ["FACT", "DERIVED", "ASSUMED", "HYPOTHESIS", "UNKNOWN", "REFUTED"];
const CRITERION_STATUSES: readonly string[] = ["OPEN", "PASS", "BLOCKED", "FAIL"];
const CHECKLIST_STATUSES: readonly string[] = ["TODO", "DOING", "DONE", "BLOCKED"];
const EVIDENCE_KINDS: readonly string[] = [
  "TEST_RESULT",
  "COMMAND_OUTPUT",
  "FILE",
  "OBSERVATION",
  "HUMAN_CONFIRMATION",
  "DERIVATION",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonValue(raw: string | null): unknown {
  if (raw === null || raw === undefined || raw === "") return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function readJsonArray(raw: string | null): unknown[] {
  const parsed = readJsonValue(raw);
  return Array.isArray(parsed) ? parsed : [];
}

function parseStringArray(raw: string | null): string[] {
  const parsed = readJsonValue(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === "string");
}

function normalizeEpistemic(value: unknown): EpistemicStatus {
  return typeof value === "string" && EPISTEMIC_STATUSES.includes(value) ? (value as EpistemicStatus) : "UNKNOWN";
}

function normalizeEvidenceKind(value: unknown): EvidenceItem["kind"] {
  return typeof value === "string" && EVIDENCE_KINDS.includes(value) ? (value as EvidenceItem["kind"]) : "OBSERVATION";
}

function normalizeSourceString(value: unknown): string {
  if (typeof value === "string") return value;
  if (isRecord(value) && Array.isArray(value.refs)) {
    return value.refs.filter((item): item is string => typeof item === "string").join(",");
  }
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

export function parseCriteria(raw: string | null): CognitiveCriterion[] {
  const parsed = readJsonValue(raw);
  if (!Array.isArray(parsed)) return [];
  const out: CognitiveCriterion[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    if (typeof item.id !== "string" || item.id.trim().length === 0) continue;
    const status =
      typeof item.status === "string" && CRITERION_STATUSES.includes(item.status)
        ? (item.status as CognitiveCriterion["status"])
        : "OPEN";
    const evidenceRefs = Array.isArray(item.evidenceRefs)
      ? item.evidenceRefs.filter((ref): ref is string => typeof ref === "string")
      : [];
    out.push({
      id: item.id,
      condition: typeof item.condition === "string" ? item.condition : "",
      mandatory: item.mandatory !== false,
      status,
      evidenceRefs,
    });
  }
  return out;
}

export function parseChecklist(raw: string | null): ChecklistItem[] {
  const parsed = readJsonValue(raw);
  if (!Array.isArray(parsed)) return [];
  const out: ChecklistItem[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    if (typeof item.id !== "string" || item.id.trim().length === 0) continue;
    const status =
      typeof item.status === "string" && CHECKLIST_STATUSES.includes(item.status)
        ? (item.status as ChecklistItem["status"])
        : "TODO";
    out.push({
      id: item.id,
      description: typeof item.description === "string" ? item.description : "",
      status,
    });
  }
  return out;
}

export function parseEvidence(raw: string | null): EvidenceItem[] {
  const parsed = readJsonValue(raw);
  if (!Array.isArray(parsed)) return [];
  const out: EvidenceItem[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    const id =
      typeof item.id === "string" && item.id.trim().length > 0
        ? item.id
        : typeof item.evidence_id === "string" && item.evidence_id.trim().length > 0
          ? item.evidence_id
          : "";
    if (!id) continue;
    const evidence: EvidenceItem = {
      id,
      kind: normalizeEvidenceKind(item.kind ?? item.type),
      claim: typeof item.claim === "string" ? item.claim : "",
      source: normalizeSourceString(item.source ?? item.source_refs),
      epistemic: normalizeEpistemic(item.epistemic ?? item.epistemic_status),
    };
    if (typeof item.scope === "string") evidence.scope = item.scope;
    if (Array.isArray(item.limitations)) {
      evidence.limitations = item.limitations.filter((value): value is string => typeof value === "string");
    }
    out.push(evidence);
  }
  return out;
}

export function parseKnowledge(raw: string | null): KnowledgeItem[] {
  const parsed = readJsonValue(raw);
  if (!Array.isArray(parsed)) return [];
  const out: KnowledgeItem[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    const ref = typeof item.ref === "string" ? item.ref : typeof item.candidate_id === "string" ? item.candidate_id : "";
    if (!ref) continue;
    out.push({
      ref,
      statement: typeof item.statement === "string" ? item.statement : "",
      epistemic: normalizeEpistemic(item.epistemic ?? item.epistemic_status),
      origin: typeof item.origin === "string" ? item.origin : "",
    });
  }
  return out;
}

export function parseFocus(raw: string | null): Record<string, unknown> {
  const parsed = readJsonValue(raw);
  if (!isRecord(parsed)) return { current: "" };
  const focus: Record<string, unknown> = {
    current: typeof parsed.current === "string" ? parsed.current : "",
  };
  if (typeof parsed.rationale === "string") focus.rationale = parsed.rationale;
  if (typeof parsed.strategy === "string") focus.strategy = parsed.strategy;
  if (typeof parsed.nextAction === "string") focus.nextAction = parsed.nextAction;
  if (Array.isArray(parsed.deferred)) {
    focus.deferred = parsed.deferred.filter((value): value is string => typeof value === "string");
  }
  return focus;
}

function parseFocusForOfficial(raw: string | null): FocusState {
  const focus = parseFocus(raw);
  const state: FocusState = { current: typeof focus.current === "string" ? focus.current : "" };
  if (typeof focus.rationale === "string") state.rationale = focus.rationale;
  if (Array.isArray(focus.deferred)) {
    state.deferred = focus.deferred.filter((value): value is string => typeof value === "string");
  }
  return state;
}

function parseNextB(raw: string | null): NextStep | null {
  const parsed = readJsonValue(raw);
  if (!isRecord(parsed)) return null;
  return parsed as unknown as NextStep;
}

function parseHaltReport(raw: string | null): Record<string, unknown> | null {
  const parsed = readJsonValue(raw);
  return isRecord(parsed) ? parsed : null;
}

/**
 * Converte a missão persistida no OfficialState esperado por validateUao (shared/uao.ts).
 */
export function missionToOfficialState(mission: CognitiveMissionRow): OfficialState {
  const phase: OfficialState["phase"] =
    mission.state === "HALTED" ? "HALTED" : mission.state === "SUSPENDED" ? "BLOCKED" : "ACTIVE";
  const criteria: Criterion[] = parseCriteria(mission.criteria_json).map((criterion) => ({
    id: criterion.id,
    condition: criterion.condition,
    mandatory: criterion.mandatory !== false,
    status: criterion.status as CriterionStatus,
    evidenceRefs: [...criterion.evidenceRefs],
  }));
  return {
    stateVersion: mission.state_version,
    missionId: mission.id,
    agentId: mission.agent_id ?? "",
    role: mission.role ?? "",
    problem: mission.problem ?? "",
    createdAt: new Date(mission.created_at).toISOString(),
    updatedAt: new Date(mission.updated_at).toISOString(),
    phase,
    criteria,
    focus: parseFocusForOfficial(mission.focus_json),
    checklist: parseChecklist(mission.checklist_json),
    evidence: parseEvidence(mission.evidence_json),
    knowledge: parseKnowledge(mission.knowledge_json),
    pending: parseStringArray(mission.pending_json),
    blockers: parseStringArray(mission.blockers_json),
    nextB: parseNextB(mission.next_b_json),
    lastResult: mission.last_result ?? null,
    haltOutcome: mission.halt_outcome ?? null,
    haltReport: parseHaltReport(mission.halt_report_json),
  };
}

export interface CognitiveBudgetView {
  maxCycles: number;
  maxApplications: number;
  cyclesUsed: number;
  applicationsUsed: number;
}

export interface CognitiveMissionView {
  id: string;
  projectID: string;
  sessionID: string | null;
  workspaceID: string | null;
  agentID: string;
  role: string;
  problem: string;
  planID: string | null;
  state: CognitiveMissionRow["state"];
  haltOutcome: CognitiveMissionRow["halt_outcome"];
  stateVersion: number;
  focus: Record<string, unknown>;
  criteria: CognitiveCriterion[];
  checklist: ChecklistItem[];
  evidence: EvidenceItem[];
  knowledge: KnowledgeItem[];
  pending: string[];
  blockers: string[];
  nextB: NextStep | null;
  lastResult: string | null;
  haltReport: Record<string, unknown> | null;
  createdAt: number;
  updatedAt: number;
  haltedAt: number | null;
  budget: CognitiveBudgetView | null;
  officialState: OfficialState;
}

export function missionToView(store: Store, mission: CognitiveMissionRow): CognitiveMissionView {
  const budgetRow = getCognitiveBudget(store, mission.id);
  return {
    id: mission.id,
    projectID: mission.project_id,
    sessionID: mission.session_id,
    workspaceID: mission.workspace_id,
    agentID: mission.agent_id ?? "",
    role: mission.role ?? "",
    problem: mission.problem ?? "",
    planID: mission.plan_id,
    state: mission.state,
    haltOutcome: mission.halt_outcome,
    stateVersion: mission.state_version,
    focus: parseFocus(mission.focus_json),
    criteria: parseCriteria(mission.criteria_json),
    checklist: parseChecklist(mission.checklist_json),
    evidence: parseEvidence(mission.evidence_json),
    knowledge: parseKnowledge(mission.knowledge_json),
    pending: parseStringArray(mission.pending_json),
    blockers: parseStringArray(mission.blockers_json),
    nextB: parseNextB(mission.next_b_json),
    lastResult: mission.last_result ?? null,
    haltReport: parseHaltReport(mission.halt_report_json),
    createdAt: mission.created_at,
    updatedAt: mission.updated_at,
    haltedAt: mission.halted_at,
    budget: budgetRow
      ? {
          maxCycles: budgetRow.max_cycles,
          maxApplications: budgetRow.max_applications,
          cyclesUsed: budgetRow.cycles_used,
          applicationsUsed: budgetRow.applications_used,
        }
      : null,
    officialState: missionToOfficialState(mission),
  };
}

// ---------------------------------------------------------------------------
// Apply de envelope UAO
// ---------------------------------------------------------------------------

export interface ApplyUaoEnvelopeInput {
  missionID: string;
  projectID?: string;
  operationID: string;
  expectedStateVersion: number;
  envelope: unknown;
}

export interface ApplyUaoEnvelopeResult {
  mission: CognitiveMissionView;
  missionID: string;
  applied: true;
  stateVersion: number;
  operationID: string;
  counts: {
    evidenceAdded: number;
    checksApplied: number;
    checklistUpdates: number;
    memoryCandidates: number;
  };
  replayed: boolean;
}

function uaoError(message: string, issues: UaoValidationIssue[]): CognitionError {
  return new CognitionError("uao_invalido", message, { issues });
}

function evidenceIdOf(item: unknown): string | null {
  if (!isRecord(item)) return null;
  if (typeof item.id === "string" && item.id.trim().length > 0) return item.id;
  if (typeof item.evidence_id === "string" && item.evidence_id.trim().length > 0) return item.evidence_id;
  return null;
}

function storedEvidenceFromEnvelope(ev: UaoEvidence): Record<string, unknown> {
  const source = normalizeSourceString(ev.source);
  const stored: Record<string, unknown> = {
    id: ev.evidence_id,
    kind: ev.type,
    type: ev.type,
    claim: ev.claim,
    source,
    epistemic: ev.epistemic_status,
    epistemic_status: ev.epistemic_status,
  };
  if (typeof ev.scope === "string") stored.scope = ev.scope;
  if (Array.isArray(ev.limitations)) stored.limitations = [...ev.limitations];
  if (typeof ev.verification_status === "string") stored.verification_status = ev.verification_status;
  return stored;
}

export function applyUaoEnvelope(store: Store, input: ApplyUaoEnvelopeInput): ApplyUaoEnvelopeResult {
  if (typeof input.operationID !== "string" || input.operationID.trim().length === 0) {
    throw new CognitionError("entrada_invalida", "operationID é obrigatório", { field: "operationID" });
  }
  if (!Number.isInteger(input.expectedStateVersion) || input.expectedStateVersion < 0) {
    throw new CognitionError("entrada_invalida", "expectedStateVersion deve ser inteiro >= 0", {
      field: "expectedStateVersion",
    });
  }
  let envelopeValue: unknown = input.envelope;
  if (typeof input.envelope === "string") {
    try {
      envelopeValue = JSON.parse(input.envelope) as unknown;
    } catch {
      throw uaoError("envelope JSON inválido", [
        { code: "E001", message: "JSON inválido: não foi possível interpretar o envelope", path: "$" },
      ]);
    }
  }
  const operationID = input.operationID.trim();
  const expectedStateVersion = input.expectedStateVersion;
  const result = runIdempotentOperation<Record<string, unknown>>(
    store,
    {
      missionID: input.missionID,
      operationID,
      request: { expectedStateVersion, envelope: envelopeValue ?? null },
    },
    () => {
      const mission = requireCognitiveMission(store, input.missionID);
      if (input.projectID !== undefined && mission.project_id !== input.projectID) {
        throw new CognitionError("missao_nao_encontrada", `missão não encontrada no projeto: ${input.missionID}`, {
          missionID: input.missionID,
          projectID: input.projectID,
        });
      }
      assertMissionMutable(store, input.missionID);
      assertStateVersion(store, input.missionID, expectedStateVersion);

      if (!isRecord(envelopeValue)) {
        throw uaoError("envelope deve ser um objeto JSON", [
          { code: "E001", message: "envelope deve ser um objeto JSON", path: "$" },
        ]);
      }
      const header = envelopeValue.header;
      if (!isRecord(header)) {
        throw uaoError("header ausente ou inválido", [
          { code: "E002", message: "header deve ser objeto", path: "$.header" },
        ]);
      }
      const headerIssues: UaoValidationIssue[] = [];
      if (header.operation_id !== operationID) {
        headerIssues.push({
          code: "E002",
          message: "header.operation_id difere do operationID da requisição",
          path: "$.header.operation_id",
        });
      }
      if (header.expected_state_version !== expectedStateVersion) {
        headerIssues.push({
          code: "E002",
          message: "header.expected_state_version difere de expectedStateVersion da requisição",
          path: "$.header.expected_state_version",
        });
      }
      if (headerIssues.length > 0) {
        throw uaoError("cabeçalho UAO incompatível com a requisição", headerIssues);
      }

      const officialState = missionToOfficialState(mission);
      const validation = validateUao(envelopeValue, officialState);
      if (!validation.ok) {
        throw uaoError("envelope UAO inválido", validation.errors);
      }
      const envelope = envelopeValue as unknown as UaoEnvelope;

      consumeCognitiveBudget(store, input.missionID, "application");

      // ---- evidências (dedupe por id, preservando anteriores) ----
      const mergedEvidence = readJsonArray(mission.evidence_json).slice();
      const knownEvidenceIDs = new Set<string>();
      for (const item of mergedEvidence) {
        const id = evidenceIdOf(item);
        if (id) knownEvidenceIDs.add(id);
      }
      let evidenceAdded = 0;
      for (const ev of envelope.evidence) {
        if (knownEvidenceIDs.has(ev.evidence_id)) continue;
        knownEvidenceIDs.add(ev.evidence_id);
        mergedEvidence.push(storedEvidenceFromEnvelope(ev));
        evidenceAdded += 1;
      }

      // ---- critérios a partir de checks EXECUTED PASS/FAIL ----
      const criteria = parseCriteria(mission.criteria_json);
      let checksApplied = 0;
      for (const check of envelope.verification.checks) {
        if (check.execution_status !== "EXECUTED") continue;
        if (check.result !== "PASS" && check.result !== "FAIL") continue;
        const criterion = criteria.find((item) => item.id === check.criterion_id);
        if (!criterion) continue;
        criterion.status = check.result;
        const refs = new Set(criterion.evidenceRefs);
        for (const ref of check.evidence_refs) refs.add(ref);
        criterion.evidenceRefs = [...refs];
        checksApplied += 1;
      }

      // ---- state_proposal ----
      const checklist = parseChecklist(mission.checklist_json);
      let pending = parseStringArray(mission.pending_json);
      let blockers = parseStringArray(mission.blockers_json);
      let checklistUpdates = 0;
      if (envelope.state_proposal) {
        const proposal = envelope.state_proposal;
        pending = [...proposal.pending];
        blockers = [...proposal.blockers];
        for (const update of proposal.checklist_updates) {
          const item = checklist.find((entry) => entry.id === update.item_id);
          if (!item) continue;
          item.status = update.proposed_status;
          checklistUpdates += 1;
        }
        for (const id of proposal.completed) {
          const criterion = criteria.find((entry) => entry.id === id);
          if (criterion) criterion.status = "PASS";
          const item = checklist.find((entry) => entry.id === id);
          if (item) item.status = "DONE";
        }
      }

      // ---- focus_proposal ----
      let focusPatch: Record<string, unknown> | undefined;
      if (envelope.focus_proposal) {
        focusPatch = {
          current: envelope.focus_proposal.recommended_focus,
          rationale: envelope.focus_proposal.rationale,
          strategy: envelope.focus_proposal.recommended_strategy,
          nextAction: envelope.focus_proposal.recommended_next_action,
        };
      }

      // ---- memory_candidates -> SOMENTE knowledge_json (nunca notes) ----
      const mergedKnowledge = readJsonArray(mission.knowledge_json).slice();
      const knownKnowledge = new Set<string>();
      for (const item of mergedKnowledge) {
        if (!isRecord(item)) continue;
        const ref = typeof item.ref === "string" ? item.ref : "";
        const origin = typeof item.origin === "string" ? item.origin : "";
        if (ref || origin) knownKnowledge.add(`${ref}|${origin}`);
      }
      const knowledgeOrigin = `uao_memory_candidate:${operationID}`;
      let memoryCandidatesAdded = 0;
      for (const candidate of envelope.memory_candidates) {
        const key = `${candidate.candidate_id}|${knowledgeOrigin}`;
        if (!knownKnowledge.has(key)) {
          knownKnowledge.add(key);
          mergedKnowledge.push({
            ref: candidate.candidate_id,
            statement: candidate.statement,
            epistemic: candidate.epistemic_status,
            origin: knowledgeOrigin,
          });
          memoryCandidatesAdded += 1;
        }
        appendCognitiveEvent(store, {
          projectID: mission.project_id,
          missionID: mission.id,
          type: "UCE.MEMORY.CANDIDATE",
          payload: {
            operationID,
            candidateId: candidate.candidate_id,
            ref: candidate.candidate_id,
            type: candidate.type,
            epistemic: candidate.epistemic_status,
            origin: knowledgeOrigin,
          },
        });
      }

      const patch: CognitiveMissionStatePatch = {
        criteria,
        evidence: mergedEvidence,
        knowledge: mergedKnowledge,
      };
      if (envelope.state_proposal) {
        patch.pending = pending;
        patch.blockers = blockers;
        patch.checklist = checklist;
      }
      if (focusPatch !== undefined) patch.focus = focusPatch;
      if (envelope.result !== null) patch.lastResult = envelope.result.summary;

      updateCognitiveMissionState(store, input.missionID, patch);
      const newVersion = bumpStateVersion(store, input.missionID);
      const counts = {
        evidenceAdded,
        checksApplied,
        checklistUpdates,
        memoryCandidates: memoryCandidatesAdded,
      };
      appendCognitiveEvent(store, {
        projectID: mission.project_id,
        missionID: mission.id,
        type: "UCE.APPLY",
        actor: mission.agent_id ?? null,
        payload: {
          operationID,
          stateVersion: newVersion,
          counts,
        },
      });

      const updated = requireCognitiveMission(store, input.missionID);
      return {
        // `replayed` é adicionado pelo wrapper (não fica no cache para não variar em replay).
        mission: missionToView(store, updated),
        missionID: updated.id,
        applied: true,
        stateVersion: newVersion,
        operationID,
        counts,
      };
    },
  );
  const cached = result.response as Record<string, unknown>;
  return {
    ...(cached as unknown as Omit<ApplyUaoEnvelopeResult, "replayed">),
    replayed: result.replayed,
  };
}
