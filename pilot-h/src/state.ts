import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import type {
  ChecklistItem,
  Criterion,
  EpistemicStatus,
  EvidenceItem,
  NextStep,
  OfficialState,
  Phase,
} from "./types.ts";
import type { UaoEnvelope, UaoValidationIssue, UaoValidationResult } from "./uao.ts";
import { validateUao } from "./uao.ts";

export interface CreateStateInput {
  role: string;
  problem: string;
  agentId?: string;
  missionId?: string;
  criteria?: Criterion[];
}

export interface ProposalRecord {
  proposalId: string;
  path: string;
  storedAt: string;
  envelope: unknown;
  validation: UaoValidationResult;
}

export interface ApplyOptions {
  nextB?: NextStep | null;
}

export interface ApplyOptionsForProposal {
  nextB?: NextStep | null;
}

export interface ApplyResult {
  ok: boolean;
  stateVersion: number;
  errors: UaoValidationIssue[];
  state?: OfficialState;
  proposalId?: string;
}

const PHASES: readonly string[] = ["ACTIVE", "BLOCKED", "HALTED", "DONE"];
const EVIDENCE_KINDS: readonly string[] = [
  "TEST_RESULT",
  "COMMAND_OUTPUT",
  "FILE",
  "OBSERVATION",
  "HUMAN_CONFIRMATION",
  "DERIVATION",
];

type PlainObject = Record<string, unknown>;

function isObject(value: unknown): value is PlainObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function dataPaths(dataDir: string): { dir: string; current: string; history: string; proposals: string } {
  return {
    dir: dataDir,
    current: join(dataDir, "current.json"),
    history: join(dataDir, "history.jsonl"),
    proposals: join(dataDir, "proposals"),
  };
}

export function ensureDataDir(dataDir: string): void {
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(dataPaths(dataDir).proposals, { recursive: true });
}

export function createInitialState(input: CreateStateInput): OfficialState {
  if (!isObject(input)) {
    throw new Error("createInitialState exige objeto de entrada");
  }
  if (!isNonEmptyString(input.role)) {
    throw new Error("role é obrigatório e não pode ser vazio");
  }
  if (!isNonEmptyString(input.problem)) {
    throw new Error("problem é obrigatório e não pode ser vazio");
  }
  const now = new Date().toISOString();
  const criteria: Criterion[] =
    input.criteria !== undefined
      ? deepClone(input.criteria)
      : [
          {
            id: "C1",
            condition: "Resolver o problema declarado com evidência verificável",
            mandatory: true,
            status: "OPEN",
            evidenceRefs: [],
          },
        ];
  return {
    stateVersion: 0,
    missionId: isNonEmptyString(input.missionId)
      ? input.missionId
      : `M-${Date.now()}-${randomBytes(4).toString("hex")}`,
    agentId: isNonEmptyString(input.agentId) ? input.agentId : "A-PROJETO-H",
    role: input.role,
    problem: input.problem,
    createdAt: now,
    updatedAt: now,
    phase: "ACTIVE",
    criteria,
    focus: { current: "" },
    checklist: [],
    evidence: [],
    knowledge: [],
    pending: [],
    blockers: [],
    nextB: null,
    lastResult: null,
    haltOutcome: null,
    haltReport: null,
  };
}

function validateLoadedState(value: unknown): string | null {
  if (!isObject(value)) return "estado deve ser objeto JSON";
  if (typeof value.stateVersion !== "number" || !Number.isInteger(value.stateVersion) || value.stateVersion < 0) {
    return "stateVersion deve ser inteiro >= 0";
  }
  for (const key of ["missionId", "agentId", "role", "problem"]) {
    if (!isNonEmptyString(value[key])) return `${key} deve ser string não vazia`;
  }
  if (typeof value.phase !== "string" || !PHASES.includes(value.phase)) {
    return `phase inválido: ${String(value.phase)}`;
  }
  if (!Array.isArray(value.criteria)) return "criteria deve ser array";
  for (const key of ["checklist", "evidence", "knowledge", "pending"]) {
    if (!Array.isArray(value[key])) return `${key} deve ser array`;
  }
  if (!isObject(value.focus) || typeof value.focus.current !== "string") {
    return "focus deve ser objeto com current string";
  }
  return null;
}

export function loadState(dataDir: string): OfficialState | null {
  const { current } = dataPaths(dataDir);
  if (!existsSync(current)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(current, "utf8"));
  } catch {
    throw new Error(`estado oficial inválido (JSON malformado): ${current}`);
  }
  const problem = validateLoadedState(parsed);
  if (problem !== null) {
    throw new Error(`estado oficial inválido: ${problem}`);
  }
  return parsed as OfficialState;
}

export function saveStateAtomic(dataDir: string, state: OfficialState): void {
  ensureDataDir(dataDir);
  const { current } = dataPaths(dataDir);
  const tmp = `${current}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  renameSync(tmp, current);
}

export function appendHistory(dataDir: string, event: Record<string, unknown>): void {
  ensureDataDir(dataDir);
  const payload: Record<string, unknown> =
    Object.prototype.hasOwnProperty.call(event, "at") ? event : { ...event, at: new Date().toISOString() };
  appendFileSync(dataPaths(dataDir).history, `${JSON.stringify(payload)}\n`, "utf8");
}

function safeOperationId(id: unknown): string | null {
  if (typeof id !== "string") return null;
  if (id.length === 0 || id.length > 128) return null;
  if (!/^[A-Za-z0-9._-]+$/.test(id)) return null;
  if (id === "." || id === ".." || id.includes("..")) return null;
  return id;
}

function deriveProposalId(operationId: unknown): string {
  const safe = safeOperationId(operationId);
  if (safe !== null) return safe;
  if (typeof operationId === "string" && operationId.length > 0) {
    return `op-${createHash("sha256").update(operationId).digest("hex").slice(0, 24)}`;
  }
  return `op-${Date.now()}-${randomBytes(6).toString("hex")}`;
}

function extractOperationId(input: unknown): unknown {
  if (isObject(input)) {
    const header = input.header;
    if (isObject(header)) return header.operation_id;
    return undefined;
  }
  if (typeof input === "string") {
    try {
      const parsed: unknown = JSON.parse(input);
      if (isObject(parsed) && isObject(parsed.header)) return parsed.header.operation_id;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function propose(dataDir: string, input: unknown): ProposalRecord {
  const state = loadState(dataDir);
  if (state === null) {
    throw new Error("não é possível propor: estado oficial ausente");
  }
  const validation = validateUao(input, state);
  const proposalId = deriveProposalId(extractOperationId(input));
  const storedAt = new Date().toISOString();
  const storedEnvelope = input === undefined ? null : input;
  const path = join(dataPaths(dataDir).proposals, `${proposalId}.json`);
  const record: ProposalRecord = {
    proposalId,
    path,
    storedAt,
    envelope: storedEnvelope,
    validation,
  };
  ensureDataDir(dataDir);
  writeFileSync(
    path,
    JSON.stringify(
      {
        proposalId,
        storedAt,
        envelope: storedEnvelope,
        validation,
      },
      null,
      2,
    ),
    "utf8",
  );
  appendHistory(dataDir, { type: "proposal.stored", proposalId, valid: validation.ok });
  return record;
}

export function loadProposal(dataDir: string, proposalId: string): ProposalRecord | null {
  const safe = safeOperationId(proposalId);
  if (safe === null) return null;
  const path = join(dataPaths(dataDir).proposals, `${safe}.json`);
  if (!existsSync(path)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`proposta inválida (JSON malformado): ${safe}`);
  }
  if (!isObject(parsed) || typeof parsed.proposalId !== "string" || typeof parsed.storedAt !== "string" || !isObject(parsed.validation)) {
    throw new Error(`registro de proposta inválido: ${safe}`);
  }
  return {
    proposalId: parsed.proposalId,
    path,
    storedAt: parsed.storedAt,
    envelope: parsed.envelope === undefined ? null : parsed.envelope,
    validation: parsed.validation as unknown as UaoValidationResult,
  };
}

function parseEnvelope(raw: unknown): { envelope: UaoEnvelope | null; parseError: string | null } {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return { envelope: null, parseError: "JSON inválido" };
    }
  }
  if (!isObject(value)) return { envelope: null, parseError: "envelope deve ser objeto" };
  return { envelope: value as unknown as UaoEnvelope, parseError: null };
}

function toEvidenceItem(raw: Record<string, unknown>): EvidenceItem {
  const rawKind = raw.type as string;
  const kind = (EVIDENCE_KINDS.includes(rawKind) ? rawKind : "OBSERVATION") as EvidenceItem["kind"];
  const sourceRaw = raw.source;
  let source = "";
  if (typeof sourceRaw === "string") {
    source = sourceRaw;
  } else if (isObject(sourceRaw) && Array.isArray(sourceRaw.refs)) {
    source = (sourceRaw.refs as string[]).join(", ");
  }
  const item: EvidenceItem = {
    id: raw.evidence_id as string,
    kind,
    claim: raw.claim as string,
    source,
    epistemic: raw.epistemic_status as EpistemicStatus,
  };
  if (typeof raw.scope === "string") item.scope = raw.scope;
  if (Array.isArray(raw.limitations)) item.limitations = (raw.limitations as string[]).slice();
  return item;
}

function evidenceKey(item: EvidenceItem): string {
  return JSON.stringify([
    item.id,
    item.kind,
    item.claim,
    item.source,
    item.epistemic,
    item.scope ?? null,
    item.limitations ?? null,
  ]);
}

export function applyProposal(dataDir: string, proposalId: string, opts: ApplyOptions = {}): ApplyResult {
  const state = loadState(dataDir);
  if (state === null) {
    return {
      ok: false,
      stateVersion: 0,
      errors: [{ code: "E010", message: "estado oficial ausente" }],
      proposalId,
    };
  }

  const proposal = loadProposal(dataDir, proposalId);
  if (proposal === null) {
    const errors: UaoValidationIssue[] = [{ code: "E011", message: `proposta não encontrada: ${proposalId}` }];
    appendHistory(dataDir, { type: "apply.rejected", proposalId, errors, stateVersion: state.stateVersion });
    return { ok: false, stateVersion: state.stateVersion, errors, proposalId };
  }

  const validation = validateUao(proposal.envelope, state);
  const errors: UaoValidationIssue[] = [...validation.errors];
  const parsed = parseEnvelope(proposal.envelope);

  if (errors.length === 0 && parsed.envelope !== null) {
    const envEvidence = parsed.envelope.evidence.map((ev) =>
      toEvidenceItem(ev as unknown as Record<string, unknown>),
    );
    const existingById = new Map<string, EvidenceItem>(state.evidence.map((item) => [item.id, item]));
    const conflicts: string[] = [];
    for (const item of envEvidence) {
      const existing = existingById.get(item.id);
      if (existing !== undefined && evidenceKey(existing) !== evidenceKey(item)) {
        conflicts.push(item.id);
      }
    }
    if (conflicts.length > 0) {
      errors.push({
        code: "E012",
        message: `evidência com id já existente e conteúdo divergente: ${conflicts.join(", ")}`,
      });
    }
  }

  if (errors.length > 0 || parsed.envelope === null) {
    if (errors.length === 0) {
      errors.push({ code: "E001", message: parsed.parseError ?? "envelope inválido" });
    }
    appendHistory(dataDir, { type: "apply.rejected", proposalId, errors, stateVersion: state.stateVersion });
    return { ok: false, stateVersion: state.stateVersion, errors, proposalId };
  }

  const envelope = parsed.envelope;
  const next = deepClone(state);

  // missão/identidade/role/problem/createdAt preservados (next é clone de state)

  // evidence: append com dedupe por id (conteúdo já verificado)
  const existingEvidenceIds = new Set<string>(next.evidence.map((item) => item.id));
  for (const rawEv of envelope.evidence) {
    const item = toEvidenceItem(rawEv as unknown as Record<string, unknown>);
    if (!existingEvidenceIds.has(item.id)) {
      next.evidence.push(item);
      existingEvidenceIds.add(item.id);
    }
  }

  // criteria: aplicar checks do envelope
  for (const criterion of next.criteria) {
    const criterionChecks = envelope.verification.checks.filter((check) => check.criterion_id === criterion.id);
    if (criterionChecks.length === 0) continue;
    const passCheck = criterionChecks.find(
      (check) =>
        check.result === "PASS" &&
        check.execution_status === "EXECUTED" &&
        check.evidence_refs.length > 0,
    );
    if (passCheck !== undefined) {
      criterion.status = "PASS";
      for (const ref of passCheck.evidence_refs) {
        if (!criterion.evidenceRefs.includes(ref)) criterion.evidenceRefs.push(ref);
      }
      continue;
    }
    const failCheck = criterionChecks.find(
      (check) => check.result === "FAIL" && check.execution_status === "EXECUTED",
    );
    if (failCheck !== undefined) {
      criterion.status = "FAIL";
    }
  }

  // state_proposal
  const sp = envelope.state_proposal;
  if (sp !== null) {
    next.pending = [...sp.pending];
    next.blockers = [...sp.blockers];
    for (const update of sp.checklist_updates) {
      const item: ChecklistItem | undefined = next.checklist.find((entry) => entry.id === update.item_id);
      if (item !== undefined) item.status = update.proposed_status;
    }
    for (const id of sp.completed) {
      const item: ChecklistItem | undefined = next.checklist.find((entry) => entry.id === id);
      if (item !== undefined) item.status = "DONE";
    }
  }

  // focus_proposal
  const fp = envelope.focus_proposal;
  if (fp !== null) {
    next.focus = {
      ...next.focus,
      current: fp.recommended_focus,
      rationale: fp.rationale,
    };
  }

  // opts.nextB
  if (opts.nextB !== undefined) {
    next.nextB = opts.nextB;
  }

  // control / HALT
  let nextPhase: Phase = next.phase;
  let nextHaltOutcome = next.haltOutcome ?? null;
  let nextHaltReport = next.haltReport ?? null;
  if (envelope.control.recommendation === "HALT" && envelope.control.halt !== null) {
    const halt = envelope.control.halt;
    nextHaltOutcome = halt.proposed_outcome;
    nextHaltReport = halt as unknown as Record<string, unknown>;
    nextPhase = halt.proposed_outcome === "SUCCESS" ? "DONE" : "HALTED";
  }
  next.phase = nextPhase;
  next.haltOutcome = nextHaltOutcome;
  next.haltReport = nextHaltReport;

  if (envelope.result !== null) {
    next.lastResult = envelope.result.summary;
  }

  next.updatedAt = new Date().toISOString();
  const nextVersion = state.stateVersion + 1;
  next.stateVersion = nextVersion;

  saveStateAtomic(dataDir, next);
  appendHistory(dataDir, {
    type: "apply.committed",
    proposalId,
    stateVersion: nextVersion,
    operationId: envelope.header.operation_id,
    outcome: envelope.operation_outcome,
    phase: next.phase,
  });

  return { ok: true, stateVersion: nextVersion, errors: [], state: next, proposalId };
}

export function resumeFromCheckpoint(dataDir: string): { ok: boolean; state?: OfficialState; error?: string } {
  let state: OfficialState | null;
  try {
    state = loadState(dataDir);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (state === null) {
    return { ok: false, error: "estado oficial ausente: não há checkpoint para retomar" };
  }
  const problem = validateLoadedState(state);
  if (problem !== null) {
    return { ok: false, error: `estado oficial inválido: ${problem}` };
  }
  return { ok: true, state };
}
