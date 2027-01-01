/**
 * Contrato UAO v1.0 + tipos de estado oficiais (puro: sem fs/rede, sem dependências de runtime).
 * Compartilhado entre pilot-h e memd (camada cognitiva).
 */

export type EpistemicStatus = "FACT" | "DERIVED" | "ASSUMED" | "HYPOTHESIS" | "UNKNOWN" | "REFUTED";
export type CriterionStatus = "OPEN" | "PASS" | "BLOCKED" | "FAIL";
export type Phase = "ACTIVE" | "BLOCKED" | "HALTED" | "DONE";

export interface Criterion {
  id: string;
  condition: string;
  mandatory: boolean;
  status: CriterionStatus;
  evidenceRefs: string[];
}

export interface EvidenceItem {
  id: string;
  kind: "TEST_RESULT" | "COMMAND_OUTPUT" | "FILE" | "OBSERVATION" | "HUMAN_CONFIRMATION" | "DERIVATION";
  claim: string;
  source: string;
  epistemic: EpistemicStatus;
  scope?: string;
  limitations?: string[];
}

export interface KnowledgeItem {
  ref: string;
  statement: string;
  epistemic: EpistemicStatus;
  origin: string;
}

export interface ChecklistItem {
  id: string;
  description: string;
  status: "TODO" | "DOING" | "DONE" | "BLOCKED";
}

export interface NextStep {
  description: string;
  expectedResult: string;
  verificationMethod: string;
  operationType?: string;
}

export interface FocusState {
  current: string;
  rationale?: string;
  deferred?: string[];
}

export interface OfficialState {
  stateVersion: number; // inteiro >= 0
  missionId: string;
  agentId: string; // ex.: "A-PROJETO-H"
  role: string; // estável, imutável após criação
  problem: string; // estável, imutável após criação
  createdAt: string; // ISO
  updatedAt: string; // ISO
  phase: Phase;
  criteria: Criterion[];
  focus: FocusState;
  checklist: ChecklistItem[];
  evidence: EvidenceItem[];
  knowledge: KnowledgeItem[]; // conhecimento recuperado/anotado; NUNCA autoridade
  pending: string[];
  blockers?: string[];
  nextB: NextStep | null;
  lastResult: string | null;
  haltOutcome?: "SUCCESS" | "PARTIAL" | "FAILURE" | "BLOCKED" | "TERMINATED" | null;
  haltReport?: Record<string, unknown> | null;
}


export type OperationOutcome = "MATCH" | "PARTIAL" | "FAILURE" | "BLOCKED";
export type ControlRecommendation =
  | "CONTINUE"
  | "REQUEST_MEMORY"
  | "REQUEST_TOOL"
  | "REQUEST_AGENT"
  | "REQUEST_CLARIFICATION"
  | "REQUEST_APPROVAL"
  | "REQUEST_RECOVERY"
  | "WAIT"
  | "HALT";

export interface UaoHeader {
  contract_version: "1.0";
  agent_id: string;
  mission_id: string;
  task_id: string;
  operation_id: string;
  cycle_id: number;
  attempt_id: number;
  prompt_manifest_id: string;
  expected_state_version: number;
}

export interface UaoEvidence {
  evidence_id: string;
  type: string;
  claim: string;
  source: { refs?: string[] } | string;
  epistemic_status: EpistemicStatus;
  scope?: string;
  limitations?: string[];
  verification_status?: "UNVERIFIED" | "VERIFIED" | "INVALID";
}

export interface UaoCheck {
  check_id: string;
  criterion_id: string;
  method: string;
  execution_status: "NOT_RUN" | "EXECUTED" | "UNAVAILABLE" | "INVALID";
  result: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_EVALUATED";
  expected?: string;
  observed?: string;
  evidence_refs: string[];
  limitations?: string[];
}

export interface UaoVerification {
  checks: UaoCheck[];
  limitations: string[];
}

export interface UaoChecklistUpdate {
  item_id: string;
  proposed_status: "TODO" | "DOING" | "DONE" | "BLOCKED";
  evidence_refs?: string[];
}

export interface UaoStateProposal {
  expected_version: number;
  completed: string[];
  pending: string[];
  blockers: string[];
  checklist_updates: UaoChecklistUpdate[];
}

export interface UaoMemoryCandidate {
  candidate_id: string;
  type: string;
  statement: string;
  epistemic_status: EpistemicStatus;
  source_refs?: { slots?: number[]; evidence?: string[] };
  suggested_boards?: string[];
  applicability?: string;
  limitations?: string[];
  importance_hint?: string;
}

export interface UaoFocusProposal {
  recommended_focus: string;
  recommended_strategy: string;
  recommended_next_action: string;
  rationale: string;
  supporting_evidence_refs?: string[];
  priority_hint?: string;
}

export type UaoRequestType =
  | "REQUEST_MEMORY"
  | "REQUEST_TOOL"
  | "REQUEST_AGENT"
  | "REQUEST_CLARIFICATION"
  | "REQUEST_APPROVAL"
  | "REQUEST_RECOVERY"
  | "REQUEST_RESOURCE"
  | "REQUEST_REVISION"
  | "REQUEST_FOCUS";

export interface UaoRequest {
  request_id: string;
  type: UaoRequestType;
  operation?: string;
  arguments?: Record<string, unknown>;
  purpose?: string;
  required?: boolean;
  priority_hint?: string;
  expected_result?: string;
}

export interface UaoHaltProposal {
  proposed_outcome: "SUCCESS" | "PARTIAL" | "FAILURE" | "BLOCKED" | "TERMINATED";
  reason_code: string;
  completed_deliverables?: string[];
  incomplete_deliverables?: string[];
  satisfied_criteria: string[];
  unsatisfied_criteria: string[];
  evidence_refs: string[];
  known_failures?: string[];
  unresolved_dependencies?: string[];
  external_effects?: { confirmed?: string[]; uncertain?: string[] };
  continuation_recommendations?: string[];
}

export interface UaoControl {
  recommendation: ControlRecommendation;
  reason: string;
  halt: UaoHaltProposal | null;
}

export interface UaoEnvelope {
  header: UaoHeader;
  operation_outcome: OperationOutcome;
  result: { type: string; schema_version: string; summary: string; payload: Record<string, unknown> } | null;
  evidence: UaoEvidence[];
  verification: UaoVerification;
  state_proposal: UaoStateProposal | null;
  memory_candidates: UaoMemoryCandidate[];
  focus_proposal: UaoFocusProposal | null;
  requests: UaoRequest[];
  control: UaoControl;
}

export interface UaoValidationIssue {
  code: string;
  rule?: string;
  message: string;
  path?: string;
}

export interface UaoValidationResult {
  ok: boolean;
  errors: UaoValidationIssue[];
  not_checked: string[];
}

const NOT_CHECKED = ["SV11", "SV12", "SV13", "SV14"];

const EPISTEMIC_STATUSES: readonly string[] = ["FACT", "DERIVED", "ASSUMED", "HYPOTHESIS", "UNKNOWN", "REFUTED"];
const OPERATION_OUTCOMES: readonly string[] = ["MATCH", "PARTIAL", "FAILURE", "BLOCKED"];
const EXECUTION_STATUSES: readonly string[] = ["NOT_RUN", "EXECUTED", "UNAVAILABLE", "INVALID"];
const CHECK_RESULTS: readonly string[] = ["PASS", "FAIL", "INCONCLUSIVE", "NOT_EVALUATED"];
const CHECKLIST_STATUSES: readonly string[] = ["TODO", "DOING", "DONE", "BLOCKED"];
const VERIFICATION_STATUSES: readonly string[] = ["UNVERIFIED", "VERIFIED", "INVALID"];
const RECOMMENDATIONS: readonly string[] = [
  "CONTINUE",
  "REQUEST_MEMORY",
  "REQUEST_TOOL",
  "REQUEST_AGENT",
  "REQUEST_CLARIFICATION",
  "REQUEST_APPROVAL",
  "REQUEST_RECOVERY",
  "WAIT",
  "HALT",
];
const REQUEST_TYPES: readonly string[] = [
  "REQUEST_MEMORY",
  "REQUEST_TOOL",
  "REQUEST_AGENT",
  "REQUEST_CLARIFICATION",
  "REQUEST_APPROVAL",
  "REQUEST_RECOVERY",
  "REQUEST_RESOURCE",
  "REQUEST_REVISION",
  "REQUEST_FOCUS",
];
const HALT_OUTCOMES: readonly string[] = ["SUCCESS", "PARTIAL", "FAILURE", "BLOCKED", "TERMINATED"];

const ROOT_KEYS = [
  "header",
  "operation_outcome",
  "result",
  "evidence",
  "verification",
  "state_proposal",
  "memory_candidates",
  "focus_proposal",
  "requests",
  "control",
];
const HEADER_KEYS = [
  "contract_version",
  "agent_id",
  "mission_id",
  "task_id",
  "operation_id",
  "cycle_id",
  "attempt_id",
  "prompt_manifest_id",
  "expected_state_version",
];
const RESULT_KEYS = ["type", "schema_version", "summary", "payload"];
const CHECK_KEYS = ["check_id", "criterion_id", "method", "execution_status", "result", "evidence_refs"];
const CHECK_OPTIONAL_KEYS = ["expected", "observed", "limitations"];
const STATE_PROPOSAL_KEYS = ["expected_version", "completed", "pending", "blockers", "checklist_updates"];
const CHECKLIST_UPDATE_KEYS = ["item_id", "proposed_status"];
const FOCUS_KEYS = ["recommended_focus", "recommended_strategy", "recommended_next_action", "rationale"];
const FOCUS_OPTIONAL_KEYS = ["supporting_evidence_refs", "priority_hint"];
const CONTROL_KEYS = ["recommendation", "reason", "halt"];
const HALT_REQUIRED_KEYS = [
  "proposed_outcome",
  "reason_code",
  "satisfied_criteria",
  "unsatisfied_criteria",
  "evidence_refs",
];
const HALT_OPTIONAL_KEYS = [
  "completed_deliverables",
  "incomplete_deliverables",
  "known_failures",
  "unresolved_dependencies",
  "external_effects",
  "continuation_recommendations",
];

type PlainObject = Record<string, unknown>;

function isObject(value: unknown): value is PlainObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => isNonEmptyString(item));
}

/**
 * Valida o UAO v1.0 de forma determinística e conservadora (SV01–SV10).
 * SV11–SV14 (identidade Runtime, referências persistentes, autorização real,
 * transações) NÃO são verificados neste piloto e são sempre reportados em
 * `not_checked`.
 */
export function validateUao(input: unknown, state: OfficialState): UaoValidationResult {
  const errors: UaoValidationIssue[] = [];
  const not_checked = [...NOT_CHECKED];

  const addError = (code: string, message: string, path?: string, rule?: string): void => {
    const issue: UaoValidationIssue = { code, message };
    if (rule !== undefined) issue.rule = rule;
    if (path !== undefined) issue.path = path;
    errors.push(issue);
  };

  const structuralError = (message: string, path?: string): void => {
    addError("E002", message, path);
  };

  const checkKeys = (
    obj: PlainObject,
    required: readonly string[],
    optional: readonly string[],
    path: string,
    code = "E002",
  ): void => {
    for (const key of required) {
      if (!Object.prototype.hasOwnProperty.call(obj, key)) {
        addError(code, `campo obrigatório ausente: ${key}`, `${path}.${key}`);
      }
    }
    const allowed = new Set<string>([...required, ...optional]);
    for (const key of Object.keys(obj)) {
      if (!allowed.has(key)) {
        addError(code, `campo extra não permitido: ${key}`, `${path}.${key}`);
      }
    }
  };

  let rootRaw: unknown = input;
  if (typeof rootRaw === "string") {
    try {
      rootRaw = JSON.parse(rootRaw);
    } catch {
      addError("E001", "JSON inválido: não foi possível interpretar o envelope", "$");
      return { ok: false, errors, not_checked };
    }
  }
  if (!isObject(rootRaw)) {
    addError("E001", "envelope deve ser um objeto JSON", "$");
    return { ok: false, errors, not_checked };
  }
  const root: PlainObject = rootRaw;

  // ---- Validação estrutural ----
  checkKeys(root, ROOT_KEYS, [], "$", "E001");

  const outcomeRaw = root.operation_outcome;
  if (typeof outcomeRaw !== "string" || !OPERATION_OUTCOMES.includes(outcomeRaw)) {
    structuralError(`operation_outcome inválido: ${String(outcomeRaw)}`, "$.operation_outcome");
  }

  // header
  const headerRaw = root.header;
  if (!isObject(headerRaw)) {
    structuralError("header deve ser objeto", "$.header");
  } else {
    checkKeys(headerRaw, HEADER_KEYS, [], "$.header");
    if (headerRaw.contract_version !== "1.0") {
      structuralError("header.contract_version deve ser \"1.0\"", "$.header.contract_version");
    }
    for (const key of ["agent_id", "mission_id", "task_id", "operation_id", "prompt_manifest_id"]) {
      if (!isNonEmptyString(headerRaw[key])) {
        structuralError(`header.${key} deve ser string não vazia`, `$.header.${key}`);
      }
    }
    if (!isInteger(headerRaw.cycle_id) || (headerRaw.cycle_id as number) < 0) {
      structuralError("header.cycle_id deve ser inteiro >= 0", "$.header.cycle_id");
    }
    if (!isInteger(headerRaw.attempt_id) || (headerRaw.attempt_id as number) < 1) {
      structuralError("header.attempt_id deve ser inteiro >= 1", "$.header.attempt_id");
    }
    if (!isInteger(headerRaw.expected_state_version) || (headerRaw.expected_state_version as number) < 0) {
      structuralError("header.expected_state_version deve ser inteiro >= 0", "$.header.expected_state_version");
    }
  }

  // result
  const resultRaw = root.result;
  if (resultRaw !== null) {
    if (!isObject(resultRaw)) {
      structuralError("result deve ser objeto ou null", "$.result");
    } else {
      checkKeys(resultRaw, RESULT_KEYS, [], "$.result");
      for (const key of ["type", "schema_version"]) {
        if (!isNonEmptyString(resultRaw[key])) {
          structuralError(`result.${key} deve ser string não vazia`, `$.result.${key}`);
        }
      }
      if (!isString(resultRaw.summary)) {
        structuralError("result.summary deve ser string", "$.result.summary");
      }
      if (!isObject(resultRaw.payload)) {
        structuralError("result.payload deve ser objeto", "$.result.payload");
      }
    }
  }

  // evidence
  const evidenceRaw = root.evidence;
  if (!Array.isArray(evidenceRaw)) {
    structuralError("evidence deve ser array", "$.evidence");
  } else {
    evidenceRaw.forEach((ev, index) => {
      const path = `$.evidence[${index}]`;
      if (!isObject(ev)) {
        structuralError("item de evidence deve ser objeto", path);
        return;
      }
      for (const key of ["evidence_id", "type", "claim", "source", "epistemic_status"]) {
        if (!Object.prototype.hasOwnProperty.call(ev, key)) {
          structuralError(`campo obrigatório ausente: ${key}`, `${path}.${key}`);
        }
      }
      if (!isNonEmptyString(ev.evidence_id)) structuralError("evidence_id deve ser string não vazia", `${path}.evidence_id`);
      if (!isNonEmptyString(ev.type)) structuralError("type deve ser string não vazia", `${path}.type`);
      if (!isNonEmptyString(ev.claim)) structuralError("claim deve ser string não vazia", `${path}.claim`);
      if (typeof ev.source === "string") {
        if (ev.source.trim().length === 0) structuralError("source deve ser string não vazia", `${path}.source`);
      } else if (isObject(ev.source)) {
        checkKeys(ev.source, [], ["refs"], `${path}.source`);
        if (Object.prototype.hasOwnProperty.call(ev.source, "refs") && !isStringArray(ev.source.refs)) {
          structuralError("source.refs deve ser array de strings", `${path}.source.refs`);
        }
      } else {
        structuralError("source deve ser string ou objeto { refs }", `${path}.source`);
      }
      if (typeof ev.epistemic_status !== "string" || !EPISTEMIC_STATUSES.includes(ev.epistemic_status)) {
        structuralError(`epistemic_status inválido: ${String(ev.epistemic_status)}`, `${path}.epistemic_status`);
      }
      if (Object.prototype.hasOwnProperty.call(ev, "scope") && !isString(ev.scope)) {
        structuralError("scope deve ser string", `${path}.scope`);
      }
      if (Object.prototype.hasOwnProperty.call(ev, "limitations") && !isStringArray(ev.limitations)) {
        structuralError("limitations deve ser array de strings", `${path}.limitations`);
      }
      if (
        Object.prototype.hasOwnProperty.call(ev, "verification_status") &&
        (typeof ev.verification_status !== "string" || !VERIFICATION_STATUSES.includes(ev.verification_status))
      ) {
        structuralError("verification_status inválido", `${path}.verification_status`);
      }
    });
  }

  // verification
  const verificationRaw = root.verification;
  if (!isObject(verificationRaw)) {
    structuralError("verification deve ser objeto", "$.verification");
  } else {
    checkKeys(verificationRaw, ["checks", "limitations"], [], "$.verification");
    if (!Array.isArray(verificationRaw.checks)) {
      structuralError("verification.checks deve ser array", "$.verification.checks");
    } else {
      verificationRaw.checks.forEach((check, index) => {
        const path = `$.verification.checks[${index}]`;
        if (!isObject(check)) {
          structuralError("check deve ser objeto", path);
          return;
        }
        checkKeys(check, CHECK_KEYS, CHECK_OPTIONAL_KEYS, path);
        if (!isNonEmptyString(check.check_id)) structuralError("check_id deve ser string não vazia", `${path}.check_id`);
        if (!isNonEmptyString(check.criterion_id)) {
          structuralError("criterion_id deve ser string não vazia", `${path}.criterion_id`);
        }
        if (!isNonEmptyString(check.method)) structuralError("method deve ser string não vazia", `${path}.method`);
        if (typeof check.execution_status !== "string" || !EXECUTION_STATUSES.includes(check.execution_status)) {
          structuralError(`execution_status inválido: ${String(check.execution_status)}`, `${path}.execution_status`);
        }
        if (typeof check.result !== "string" || !CHECK_RESULTS.includes(check.result)) {
          structuralError(`result inválido: ${String(check.result)}`, `${path}.result`);
        }
        if (!isNonEmptyStringArray(check.evidence_refs)) {
          structuralError("evidence_refs deve ser array de strings não vazias", `${path}.evidence_refs`);
        }
        if (Object.prototype.hasOwnProperty.call(check, "expected") && !isString(check.expected)) {
          structuralError("expected deve ser string", `${path}.expected`);
        }
        if (Object.prototype.hasOwnProperty.call(check, "observed") && !isString(check.observed)) {
          structuralError("observed deve ser string", `${path}.observed`);
        }
        if (Object.prototype.hasOwnProperty.call(check, "limitations") && !isStringArray(check.limitations)) {
          structuralError("limitations deve ser array de strings", `${path}.limitations`);
        }
      });
    }
    if (!isStringArray(verificationRaw.limitations)) {
      structuralError("verification.limitations deve ser array de strings", "$.verification.limitations");
    }
  }

  // state_proposal
  const stateProposalRaw = root.state_proposal;
  if (stateProposalRaw !== null) {
    if (!isObject(stateProposalRaw)) {
      structuralError("state_proposal deve ser objeto ou null", "$.state_proposal");
    } else {
      checkKeys(stateProposalRaw, STATE_PROPOSAL_KEYS, [], "$.state_proposal");
      if (!isInteger(stateProposalRaw.expected_version) || (stateProposalRaw.expected_version as number) < 0) {
        structuralError("state_proposal.expected_version deve ser inteiro >= 0", "$.state_proposal.expected_version");
      }
      for (const key of ["completed", "pending", "blockers"]) {
        if (!isStringArray(stateProposalRaw[key])) {
          structuralError(`state_proposal.${key} deve ser array de strings`, `$.state_proposal.${key}`);
        }
      }
      if (!Array.isArray(stateProposalRaw.checklist_updates)) {
        structuralError("state_proposal.checklist_updates deve ser array", "$.state_proposal.checklist_updates");
      } else {
        stateProposalRaw.checklist_updates.forEach((update, index) => {
          const path = `$.state_proposal.checklist_updates[${index}]`;
          if (!isObject(update)) {
            structuralError("checklist_update deve ser objeto", path);
            return;
          }
          checkKeys(update, CHECKLIST_UPDATE_KEYS, ["evidence_refs"], path);
          if (!isNonEmptyString(update.item_id)) structuralError("item_id deve ser string não vazia", `${path}.item_id`);
          if (typeof update.proposed_status !== "string" || !CHECKLIST_STATUSES.includes(update.proposed_status)) {
            structuralError(`proposed_status inválido: ${String(update.proposed_status)}`, `${path}.proposed_status`);
          }
          if (
            Object.prototype.hasOwnProperty.call(update, "evidence_refs") &&
            !isNonEmptyStringArray(update.evidence_refs)
          ) {
            structuralError("evidence_refs deve ser array de strings não vazias", `${path}.evidence_refs`);
          }
        });
      }
    }
  }

  // memory_candidates
  const memoryCandidatesRaw = root.memory_candidates;
  if (!Array.isArray(memoryCandidatesRaw)) {
    structuralError("memory_candidates deve ser array", "$.memory_candidates");
  } else {
    memoryCandidatesRaw.forEach((candidate, index) => {
      const path = `$.memory_candidates[${index}]`;
      if (!isObject(candidate)) {
        structuralError("memory_candidate deve ser objeto", path);
        return;
      }
      for (const key of ["candidate_id", "type", "statement", "epistemic_status"]) {
        if (!Object.prototype.hasOwnProperty.call(candidate, key)) {
          structuralError(`campo obrigatório ausente: ${key}`, `${path}.${key}`);
        }
      }
      if (!isNonEmptyString(candidate.candidate_id)) {
        structuralError("candidate_id deve ser string não vazia", `${path}.candidate_id`);
      }
      if (!isNonEmptyString(candidate.type)) structuralError("type deve ser string não vazia", `${path}.type`);
      if (!isNonEmptyString(candidate.statement)) structuralError("statement deve ser string não vazia", `${path}.statement`);
      if (typeof candidate.epistemic_status !== "string" || !EPISTEMIC_STATUSES.includes(candidate.epistemic_status)) {
        structuralError(`epistemic_status inválido: ${String(candidate.epistemic_status)}`, `${path}.epistemic_status`);
      }
      if (Object.prototype.hasOwnProperty.call(candidate, "source_refs")) {
        const sourceRefs = candidate.source_refs;
        if (!isObject(sourceRefs)) {
          structuralError("source_refs deve ser objeto", `${path}.source_refs`);
        } else {
          checkKeys(sourceRefs, [], ["slots", "evidence"], `${path}.source_refs`);
          if (Object.prototype.hasOwnProperty.call(sourceRefs, "slots")) {
            const slots = sourceRefs.slots;
            if (!Array.isArray(slots) || !slots.every((slot) => typeof slot === "number" && Number.isInteger(slot))) {
              structuralError("source_refs.slots deve ser array de inteiros", `${path}.source_refs.slots`);
            }
          }
          if (
            Object.prototype.hasOwnProperty.call(sourceRefs, "evidence") &&
            !isNonEmptyStringArray(sourceRefs.evidence)
          ) {
            structuralError("source_refs.evidence deve ser array de strings não vazias", `${path}.source_refs.evidence`);
          }
        }
      }
      if (Object.prototype.hasOwnProperty.call(candidate, "suggested_boards") && !isStringArray(candidate.suggested_boards)) {
        structuralError("suggested_boards deve ser array de strings", `${path}.suggested_boards`);
      }
      if (Object.prototype.hasOwnProperty.call(candidate, "applicability") && !isString(candidate.applicability)) {
        structuralError("applicability deve ser string", `${path}.applicability`);
      }
      if (Object.prototype.hasOwnProperty.call(candidate, "limitations") && !isStringArray(candidate.limitations)) {
        structuralError("limitations deve ser array de strings", `${path}.limitations`);
      }
      if (Object.prototype.hasOwnProperty.call(candidate, "importance_hint") && !isString(candidate.importance_hint)) {
        structuralError("importance_hint deve ser string", `${path}.importance_hint`);
      }
    });
  }

  // focus_proposal
  const focusProposalRaw = root.focus_proposal;
  if (focusProposalRaw !== null) {
    if (!isObject(focusProposalRaw)) {
      structuralError("focus_proposal deve ser objeto ou null", "$.focus_proposal");
    } else {
      checkKeys(focusProposalRaw, FOCUS_KEYS, FOCUS_OPTIONAL_KEYS, "$.focus_proposal");
      for (const key of FOCUS_KEYS) {
        if (!isNonEmptyString(focusProposalRaw[key])) {
          structuralError(`focus_proposal.${key} deve ser string não vazia`, `$.focus_proposal.${key}`);
        }
      }
      if (
        Object.prototype.hasOwnProperty.call(focusProposalRaw, "supporting_evidence_refs") &&
        !isNonEmptyStringArray(focusProposalRaw.supporting_evidence_refs)
      ) {
        structuralError(
          "focus_proposal.supporting_evidence_refs deve ser array de strings não vazias",
          "$.focus_proposal.supporting_evidence_refs",
        );
      }
      if (
        Object.prototype.hasOwnProperty.call(focusProposalRaw, "priority_hint") &&
        !isString(focusProposalRaw.priority_hint)
      ) {
        structuralError("focus_proposal.priority_hint deve ser string", "$.focus_proposal.priority_hint");
      }
    }
  }

  // requests
  const requestsRaw = root.requests;
  if (!Array.isArray(requestsRaw)) {
    structuralError("requests deve ser array", "$.requests");
  } else {
    requestsRaw.forEach((request, index) => {
      const path = `$.requests[${index}]`;
      if (!isObject(request)) {
        structuralError("request deve ser objeto", path);
        return;
      }
      checkKeys(
        request,
        ["request_id", "type"],
        ["operation", "arguments", "purpose", "required", "priority_hint", "expected_result"],
        path,
      );
      if (!isNonEmptyString(request.request_id)) {
        structuralError("request_id deve ser string não vazia", `${path}.request_id`);
      }
      if (typeof request.type !== "string") {
        structuralError("request.type deve ser string", `${path}.type`);
      }
      if (Object.prototype.hasOwnProperty.call(request, "operation") && !isString(request.operation)) {
        structuralError("request.operation deve ser string", `${path}.operation`);
      }
      if (Object.prototype.hasOwnProperty.call(request, "arguments") && !isObject(request.arguments)) {
        structuralError("request.arguments deve ser objeto", `${path}.arguments`);
      }
      if (Object.prototype.hasOwnProperty.call(request, "purpose") && !isString(request.purpose)) {
        structuralError("request.purpose deve ser string", `${path}.purpose`);
      }
      if (Object.prototype.hasOwnProperty.call(request, "required") && typeof request.required !== "boolean") {
        structuralError("request.required deve ser booleano", `${path}.required`);
      }
      if (Object.prototype.hasOwnProperty.call(request, "priority_hint") && !isString(request.priority_hint)) {
        structuralError("request.priority_hint deve ser string", `${path}.priority_hint`);
      }
      if (Object.prototype.hasOwnProperty.call(request, "expected_result") && !isString(request.expected_result)) {
        structuralError("request.expected_result deve ser string", `${path}.expected_result`);
      }
    });
  }

  // control
  const controlRaw = root.control;
  if (!isObject(controlRaw)) {
    structuralError("control deve ser objeto", "$.control");
  } else {
    checkKeys(controlRaw, CONTROL_KEYS, [], "$.control");
    if (typeof controlRaw.recommendation !== "string" || !RECOMMENDATIONS.includes(controlRaw.recommendation)) {
      structuralError(`control.recommendation inválido: ${String(controlRaw.recommendation)}`, "$.control.recommendation");
    }
    if (!isNonEmptyString(controlRaw.reason)) {
      structuralError("control.reason deve ser string não vazia", "$.control.reason");
    }
    const haltRaw = controlRaw.halt;
    if (haltRaw !== null) {
      if (!isObject(haltRaw)) {
        structuralError("control.halt deve ser objeto ou null", "$.control.halt");
      } else {
        checkKeys(haltRaw, HALT_REQUIRED_KEYS, HALT_OPTIONAL_KEYS, "$.control.halt");
        if (typeof haltRaw.proposed_outcome !== "string" || !HALT_OUTCOMES.includes(haltRaw.proposed_outcome)) {
          structuralError(
            `halt.proposed_outcome inválido: ${String(haltRaw.proposed_outcome)}`,
            "$.control.halt.proposed_outcome",
          );
        }
        if (!isNonEmptyString(haltRaw.reason_code)) {
          structuralError("halt.reason_code deve ser string não vazia", "$.control.halt.reason_code");
        }
        for (const key of ["satisfied_criteria", "unsatisfied_criteria"]) {
          if (!isStringArray(haltRaw[key])) {
            structuralError(`halt.${key} deve ser array de strings`, `$.control.halt.${key}`);
          }
        }
        if (!isNonEmptyStringArray(haltRaw.evidence_refs)) {
          structuralError("halt.evidence_refs deve ser array de strings não vazias", "$.control.halt.evidence_refs");
        }
        for (const key of [
          "completed_deliverables",
          "incomplete_deliverables",
          "known_failures",
          "unresolved_dependencies",
          "continuation_recommendations",
        ]) {
          if (Object.prototype.hasOwnProperty.call(haltRaw, key) && !isStringArray(haltRaw[key])) {
            structuralError(`halt.${key} deve ser array de strings`, `$.control.halt.${key}`);
          }
        }
        if (Object.prototype.hasOwnProperty.call(haltRaw, "external_effects")) {
          const effects = haltRaw.external_effects;
          if (!isObject(effects)) {
            structuralError("halt.external_effects deve ser objeto", "$.control.halt.external_effects");
          } else {
            checkKeys(effects, [], ["confirmed", "uncertain"], "$.control.halt.external_effects");
            for (const key of ["confirmed", "uncertain"]) {
              if (Object.prototype.hasOwnProperty.call(effects, key) && !isStringArray(effects[key])) {
                structuralError(
                  `halt.external_effects.${key} deve ser array de strings`,
                  `$.control.halt.external_effects.${key}`,
                );
              }
            }
          }
        }
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, not_checked };
  }

  // ---- Validação semântica (SV01–SV10) ----
  const ruleError = (rule: string, message: string, path?: string): void => {
    addError(`E${rule.slice(2).padStart(3, "0")}`, message, path, rule);
  };

  const header = root.header as PlainObject;
  const outcome = root.operation_outcome as OperationOutcome;
  const result = root.result as PlainObject | null;
  const evidence = root.evidence as PlainObject[];
  const verification = root.verification as PlainObject;
  const checks = verification.checks as PlainObject[];
  const stateProposal = root.state_proposal as PlainObject | null;
  const memoryCandidates = root.memory_candidates as PlainObject[];
  const focusProposal = root.focus_proposal as PlainObject | null;
  const requests = root.requests as PlainObject[];
  const control = root.control as PlainObject;
  const halt = control.halt as PlainObject | null;
  const rec = control.recommendation as string;

  // SV01
  if (outcome === "MATCH") {
    if (result === null) {
      ruleError("SV01", "operation_outcome MATCH exige result não nulo", "$.result");
    } else {
      if (!isNonEmptyString(result.summary)) {
        ruleError("SV01", "MATCH exige result.summary não vazio", "$.result.summary");
      }
      if (!isObject(result.payload)) {
        ruleError("SV01", "MATCH exige result.payload objeto", "$.result.payload");
      }
    }
  }

  // SV02
  if (rec === "HALT") {
    if (halt === null) {
      ruleError("SV02", "control.recommendation HALT exige control.halt objeto", "$.control.halt");
    }
  } else if (halt !== null) {
    ruleError("SV02", "control.halt deve ser null quando recommendation não é HALT", "$.control.halt");
  }

  // SV03
  for (let i = 0; i < requests.length; i++) {
    const request = requests[i] as PlainObject;
    if (typeof request.type !== "string" || !REQUEST_TYPES.includes(request.type)) {
      ruleError("SV03", `tipo de request inválido: ${String(request.type)}`, `$.requests[${i}].type`);
    }
  }
  if (rec.startsWith("REQUEST_")) {
    const found = requests.some((request) => request.type === rec);
    if (!found) {
      ruleError("SV03", `recommendation ${rec} exige entrada correspondente em requests`, "$.requests");
    }
  }

  // SV04 / SV05
  for (let i = 0; i < checks.length; i++) {
    const check = checks[i] as PlainObject;
    const path = `$.verification.checks[${i}]`;
    if (check.result === "PASS") {
      if (check.execution_status !== "EXECUTED") {
        ruleError(
          "SV04",
          `check PASS exige execution_status EXECUTED (recebido ${String(check.execution_status)})`,
          `${path}.execution_status`,
        );
      }
      const refs = check.evidence_refs as string[];
      if (refs.length === 0) {
        ruleError("SV05", "check PASS exige evidence_refs não vazio", `${path}.evidence_refs`);
      }
    }
  }

  // SV06
  if (header.expected_state_version !== state.stateVersion) {
    ruleError(
      "SV06",
      `expected_state_version (${String(header.expected_state_version)}) difere do estado oficial (${state.stateVersion})`,
      "$.header.expected_state_version",
    );
  }
  if (header.mission_id !== state.missionId) {
    ruleError("SV06", "header.mission_id diverge do estado oficial", "$.header.mission_id");
  }
  if (header.agent_id !== state.agentId) {
    ruleError("SV06", "header.agent_id diverge do estado oficial", "$.header.agent_id");
  }
  if (stateProposal !== null && stateProposal.expected_version !== header.expected_state_version) {
    ruleError(
      "SV06",
      "state_proposal.expected_version difere de header.expected_state_version",
      "$.state_proposal.expected_version",
    );
  }

  // SV07
  const checkUniqueIds = (ids: string[], label: string, path: string): void => {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) {
        ruleError("SV07", `id duplicado em ${label}: ${id}`, path);
      } else {
        seen.add(id);
      }
    }
  };
  checkUniqueIds(
    evidence.map((ev) => ev.evidence_id as string),
    "evidence",
    "$.evidence",
  );
  checkUniqueIds(
    checks.map((check) => check.check_id as string),
    "verification.checks",
    "$.verification.checks",
  );
  checkUniqueIds(
    memoryCandidates.map((candidate) => candidate.candidate_id as string),
    "memory_candidates",
    "$.memory_candidates",
  );
  checkUniqueIds(
    requests.map((request) => request.request_id as string),
    "requests",
    "$.requests",
  );
  if (stateProposal !== null) {
    for (const key of ["completed", "pending", "blockers"]) {
      checkUniqueIds(
        stateProposal[key] as string[],
        `state_proposal.${key}`,
        `$.state_proposal.${key}`,
      );
    }
  }

  // SV08
  if (stateProposal !== null) {
    const completed = stateProposal.completed as string[];
    const pending = stateProposal.pending as string[];
    const blockers = stateProposal.blockers as string[];
    const proposedBlocked = new Set<string>([...pending, ...blockers]);
    const statePending = new Set<string>(Array.isArray(state.pending) ? state.pending : []);
    const stateBlockedChecklist = new Set<string>(
      (Array.isArray(state.checklist) ? state.checklist : [])
        .filter((item) => item.status === "BLOCKED")
        .map((item) => item.id),
    );
    for (const id of completed) {
      if (proposedBlocked.has(id)) {
        ruleError("SV08", `item ${id} não pode estar em completed e pending/blockers`, "$.state_proposal.completed");
      }
      if (statePending.has(id) || stateBlockedChecklist.has(id)) {
        ruleError("SV08", `item ${id} está declarado pendente/bloqueado no estado e não pode ser completed`, "$.state_proposal.completed");
      }
    }
  }

  // SV09
  const knownEvidenceIds = new Set<string>();
  for (const ev of evidence) knownEvidenceIds.add(ev.evidence_id as string);
  for (const ev of Array.isArray(state.evidence) ? state.evidence : []) knownEvidenceIds.add(ev.id);

  const knownCriteriaIds = new Set<string>(
    (Array.isArray(state.criteria) ? state.criteria : []).map((criterion) => criterion.id),
  );
  const knownChecklistIds = new Set<string>(
    (Array.isArray(state.checklist) ? state.checklist : []).map((item) => item.id),
  );

  const checkEvidenceRefs = (refs: unknown, path: string): void => {
    if (!Array.isArray(refs)) return;
    for (const ref of refs) {
      if (typeof ref !== "string" || !knownEvidenceIds.has(ref)) {
        ruleError("SV09", `referência de evidência inexistente: ${String(ref)}`, path);
      }
    }
  };

  for (let i = 0; i < checks.length; i++) {
    const check = checks[i] as PlainObject;
    const path = `$.verification.checks[${i}]`;
    checkEvidenceRefs(check.evidence_refs, `${path}.evidence_refs`);
    if (!knownCriteriaIds.has(check.criterion_id as string)) {
      ruleError("SV09", `criterion_id desconhecido: ${String(check.criterion_id)}`, `${path}.criterion_id`);
    }
  }

  if (halt !== null) {
    checkEvidenceRefs(halt.evidence_refs, "$.control.halt.evidence_refs");
    for (const [key, list] of [
      ["satisfied_criteria", halt.satisfied_criteria],
      ["unsatisfied_criteria", halt.unsatisfied_criteria],
    ] as const) {
      for (const id of list as string[]) {
        if (!knownCriteriaIds.has(id)) {
          ruleError("SV09", `critério desconhecido em halt.${key}: ${id}`, `$.control.halt.${key}`);
        }
      }
    }
  }

  if (stateProposal !== null) {
    const updates = stateProposal.checklist_updates as PlainObject[];
    for (let i = 0; i < updates.length; i++) {
      const update = updates[i] as PlainObject;
      const path = `$.state_proposal.checklist_updates[${i}]`;
      if (!knownChecklistIds.has(update.item_id as string)) {
        ruleError("SV09", `checklist_updates.item_id desconhecido: ${String(update.item_id)}`, `${path}.item_id`);
      }
      checkEvidenceRefs(update.evidence_refs, `${path}.evidence_refs`);
    }
  }

  if (focusProposal !== null) {
    checkEvidenceRefs(focusProposal.supporting_evidence_refs, "$.focus_proposal.supporting_evidence_refs");
  }

  for (let i = 0; i < memoryCandidates.length; i++) {
    const candidate = memoryCandidates[i] as PlainObject;
    const sourceRefs = candidate.source_refs;
    if (isObject(sourceRefs)) {
      checkEvidenceRefs(sourceRefs.evidence, `$.memory_candidates[${i}].source_refs.evidence`);
    }
  }

  // SV10
  if (halt !== null) {
    const satisfied = halt.satisfied_criteria as string[];
    const unsatisfied = halt.unsatisfied_criteria as string[];
    const unsatisfiedSet = new Set<string>(unsatisfied);
    for (const id of satisfied) {
      if (unsatisfiedSet.has(id)) {
        ruleError(
          "SV10",
          `critério ${id} não pode estar simultaneamente em satisfied_criteria e unsatisfied_criteria`,
          "$.control.halt",
        );
      }
    }

    if (rec === "HALT" && halt.proposed_outcome === "SUCCESS") {
      const mandatoryCriteria = (Array.isArray(state.criteria) ? state.criteria : []).filter(
        (criterion) => criterion.mandatory === true,
      );
      for (const criterion of mandatoryCriteria) {
        const passCheck = checks.find((check) => {
          if (check.criterion_id !== criterion.id) return false;
          if (check.result !== "PASS" || check.execution_status !== "EXECUTED") return false;
          const refs = check.evidence_refs;
          if (!Array.isArray(refs) || refs.length === 0) return false;
          return refs.every((ref) => typeof ref === "string" && knownEvidenceIds.has(ref));
        });
        if (!passCheck) {
          ruleError(
            "SV10",
            `SUCCESS exige check PASS/EXECUTED com evidência válida para critério obrigatório ${criterion.id}`,
            "$.verification.checks",
          );
        }
        if (!satisfied.includes(criterion.id)) {
          ruleError(
            "SV10",
            `halt.satisfied_criteria omite critério obrigatório ${criterion.id}`,
            "$.control.halt.satisfied_criteria",
          );
        }
      }

      if (unsatisfied.length > 0) {
        ruleError("SV10", "SUCCESS exige halt.unsatisfied_criteria vazio", "$.control.halt.unsatisfied_criteria");
      }
      if ((halt.evidence_refs as string[]).length === 0) {
        ruleError("SV10", "SUCCESS exige halt.evidence_refs não vazio", "$.control.halt.evidence_refs");
      }
      if (
        Array.isArray(halt.incomplete_deliverables) &&
        (halt.incomplete_deliverables as string[]).length > 0
      ) {
        ruleError("SV10", "SUCCESS exige incomplete_deliverables vazio", "$.control.halt.incomplete_deliverables");
      }
      if (
        Array.isArray(halt.unresolved_dependencies) &&
        (halt.unresolved_dependencies as string[]).length > 0
      ) {
        ruleError("SV10", "SUCCESS exige unresolved_dependencies vazio", "$.control.halt.unresolved_dependencies");
      }

      if (stateProposal === null) {
        ruleError("SV10", "SUCCESS exige state_proposal não nulo", "$.state_proposal");
      } else {
        if ((stateProposal.pending as string[]).length > 0) {
          ruleError("SV10", "SUCCESS exige state_proposal.pending vazio", "$.state_proposal.pending");
        }
        if ((stateProposal.blockers as string[]).length > 0) {
          ruleError("SV10", "SUCCESS exige state_proposal.blockers vazio", "$.state_proposal.blockers");
        }
      }

      // (e) se o estado atual tem pending e o state_proposal não o limpa explicitamente
      const statePending = Array.isArray(state.pending) ? state.pending : [];
      if (statePending.length > 0 && stateProposal === null) {
        ruleError(
          "SV10",
          "SUCCESS com estado atual possuindo pending exige state_proposal que limpe pending",
          "$.state_proposal.pending",
        );
      }
    }
  }

  return { ok: errors.length === 0, errors, not_checked };
}
