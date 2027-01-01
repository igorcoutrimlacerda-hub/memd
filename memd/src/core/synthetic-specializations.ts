/**
 * E13 (v0.9) — Especialização sintética controlada.
 *
 * Protocolo determinístico para propor/validar/retirar especializações sintéticas
 * por papel com origem inequívoca e teto de tokens preservado. Sem rede, LLM ou
 * custo. Estas linhas vivem em tabela própria (`synthetic_specializations`),
 * nunca são prova/evidência de execução real (`isProof=false`, `evidence=false`,
 * `evidenceKind="synthetic"`) e nunca são gravadas em `notes`, `tool_evidence`,
 * `agent_specializations` ou `memory_outcomes`.
 */
import type { Store } from "../db.ts";
import type { AgentRole } from "../agents.ts";
import { sensitiveContentReason } from "./confidentiality.ts";
import { recordLedgerEvent } from "../ledger-events.ts";
import { estimateTokens, normalizeWs, now as nowMs, redact, sha256 } from "../util.ts";

export const SYNTHETIC_PROTOCOL_VERSION = "1.0";
export const SYNTHETIC_PROTOCOL_GENERATOR = "memd-synthetic-specialization-protocol";
export const SYNTHETIC_SPEC_MAX_TOKENS = 120;
export const SYNTHETIC_SPEC_INJECT_TOKENS = 120;
export const SYNTHETIC_SPEC_COMPACT_INJECT_TOKENS = 80;
export const SYNTHETIC_SPEC_KIND = "specialization";
export const SYNTHETIC_EVIDENCE_KIND = "synthetic";
export const SYNTHETIC_ID_PREFIX = "synspec_";
export const SYNTHETIC_LABEL_PT = "DADO SINTÉTICO — não é prova/evidência de execução real";
export const SYNTHETIC_LABEL_EN = "SYNTHETIC DATA — not proof/real execution evidence";

export type SyntheticRole = AgentRole;
export type SyntheticStatus = "proposed" | "validated" | "rejected" | "retired";
export type SyntheticScope = "role" | "project";

export interface SyntheticScenario {
  id: string;
  role: SyntheticRole;
  description: string;
  contextTags: string[];
  maxTokens: number;
}

/**
 * Cenários sintéticos pré-registrados. A validação exige um cenário desta lista
 * (e o papel correspondente); nenhum cenário é inferido ou aceito pelo cliente.
 */
export const SYNTHETIC_SCENARIOS: readonly SyntheticScenario[] = [
  {
    id: "builder-verify-before-claim",
    role: "builder",
    description: "Antes de declarar sucesso, rodar teste/typecheck e registrar a saída real.",
    contextTags: ["teste", "testes", "typecheck", "validacao", "entrega"],
    maxTokens: 80,
  },
  {
    id: "planner-scope-before-plan",
    role: "planner",
    description: "Antes de detalhar o plano, delimitar escopo/aceite e dependências em leitura.",
    contextTags: ["plano", "escopo", "dependencia", "aceite"],
    maxTokens: 80,
  },
  {
    id: "se-evidence-before-memory",
    role: "software-engineer",
    description: "Registrar memória apenas após confirmar evidência real e separar hipóteses.",
    contextTags: ["memoria", "evidencia", "verificacao", "checkpoint"],
    maxTokens: 96,
  },
];

const SCENARIO_BY_ID = new Map(SYNTHETIC_SCENARIOS.map((scenario) => [scenario.id, scenario]));
const SUPPORTED_PROTOCOL_VERSIONS = new Set([SYNTHETIC_PROTOCOL_VERSION]);
const KNOWN_ROLES = new Set<SyntheticRole>(["software-engineer", "planner", "builder"]);
const GENERIC_ORIGINS = new Set([
  "",
  "-",
  "?",
  "n/a",
  "na",
  "none",
  "null",
  "undefined",
  "unknown",
  "desconhecido",
  "generic",
  "generico",
  "genérico",
  "anonymous",
  "anon",
  "auto",
  "system",
  "sistema",
  "default",
  "padrao",
  "padrão",
  "test",
  "synthetic",
  "sintetico",
  "sintético",
]);

export function isSyntheticSpecializationID(id: string | null | undefined): boolean {
  return typeof id === "string" && id.startsWith(SYNTHETIC_ID_PREFIX);
}

export function syntheticScenario(id: string | null | undefined): SyntheticScenario | undefined {
  return id ? SCENARIO_BY_ID.get(id) : undefined;
}

function parseStrictRole(raw: string | null | undefined): SyntheticRole | undefined {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "planner" || value === "plan") return "planner";
  if (value === "builder" || value === "build") return "builder";
  if (value === "software-engineer") return "software-engineer";
  return undefined;
}

function originValue(raw: unknown, max = 120): string {
  if (typeof raw !== "string") return "";
  return normalizeWs(raw).slice(0, max);
}

function isGenericOrigin(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized.length < 3) return true;
  return GENERIC_ORIGINS.has(normalized);
}

function sanitizeSyntheticStatement(raw: string): string {
  const collapsed = normalizeWs(redact(raw));
  // Neutraliza delimitadores de bloco/instrução que poderiam confundir a fronteira de dado.
  return collapsed.replace(/<(\/?)(SYNTHETIC|ESPAWN|STATE|SYSTEM)[^>]*>/gi, "[$1$2]");
}

export interface SyntheticSpecializationRow {
  id: string;
  synthetic: number;
  kind: string;
  role: string;
  scope: string;
  project_id: string;
  generator: string;
  protocol_version: string;
  scenario_id: string;
  seed: string;
  source_label: string;
  statement: string;
  token_budget: number;
  estimated_tokens: number;
  status: string;
  is_proof: number;
  evidence_kind: string;
  fingerprint: string;
  content_hash: string;
  validation_attempts: number;
  validated_at: number | null;
  rejected_at: number | null;
  retired_at: number | null;
  reject_reason: string | null;
  retire_reason: string | null;
  created_at: number;
  updated_at: number;
}

export interface SyntheticSpecializationRecord {
  id: string;
  synthetic: true;
  kind: "specialization";
  role: SyntheticRole;
  scope: SyntheticScope;
  projectID: string;
  generator: string;
  protocolVersion: string;
  scenarioId: string;
  seed: string;
  sourceLabel: string;
  content: string;
  statement: string;
  tokenBudget: number;
  estimatedTokens: number;
  status: SyntheticStatus;
  isProof: false;
  evidence: false;
  evidenceKind: "synthetic";
  fingerprint: string;
  hash: string;
  validationAttempts: number;
  createdAt: number;
  updatedAt: number;
  validatedAt: number | null;
  rejectedAt: number | null;
  retiredAt: number | null;
  rejectReason: string | null;
  retireReason: string | null;
}

function toRecord(row: SyntheticSpecializationRow): SyntheticSpecializationRecord {
  return {
    id: row.id,
    synthetic: true,
    kind: SYNTHETIC_SPEC_KIND,
    role: row.role as SyntheticRole,
    scope: row.scope === "project" ? "project" : "role",
    projectID: row.project_id,
    generator: row.generator,
    protocolVersion: row.protocol_version,
    scenarioId: row.scenario_id,
    seed: row.seed,
    sourceLabel: row.source_label,
    content: row.statement,
    statement: row.statement,
    tokenBudget: row.token_budget,
    estimatedTokens: row.estimated_tokens,
    status: row.status as SyntheticStatus,
    isProof: false,
    evidence: false,
    evidenceKind: SYNTHETIC_EVIDENCE_KIND,
    fingerprint: row.fingerprint,
    hash: row.content_hash,
    validationAttempts: row.validation_attempts,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    validatedAt: row.validated_at,
    rejectedAt: row.rejected_at,
    retiredAt: row.retired_at,
    rejectReason: row.reject_reason,
    retireReason: row.retire_reason,
  };
}

export interface SyntheticFingerprintInput {
  role: string;
  scope: string;
  projectID: string;
  generator: string;
  protocolVersion: string;
  scenarioId: string;
  seed: string;
  sourceLabel: string;
  statement: string;
  tokenBudget: number;
}

/** Hash determinístico de origem+conteúdo+orçamento (ordem fixa, sem timestamps). */
export function computeSyntheticFingerprint(input: SyntheticFingerprintInput): string {
  const canonical = JSON.stringify([
    SYNTHETIC_SPEC_KIND,
    input.role,
    input.scope,
    input.projectID,
    input.generator,
    input.protocolVersion,
    input.scenarioId,
    input.seed,
    input.sourceLabel,
    normalizeWs(input.statement),
    input.tokenBudget,
  ]);
  return sha256(canonical);
}

export function computeSyntheticContentHash(statement: string): string {
  return sha256(normalizeWs(statement));
}

export interface ProposeSyntheticInput {
  projectID?: string;
  scope?: string;
  role?: string;
  kind?: string;
  generator?: string;
  protocolVersion?: string;
  scenarioId?: string;
  seed?: string | number;
  sourceLabel?: string;
  statement?: string;
  content?: string;
  tokenBudget?: number;
  maxTokens?: number;
  nowMs?: number;
}

export type ProposeSyntheticResult =
  | { ok: true; record: SyntheticSpecializationRecord; created: boolean }
  | { ok: false; error: string; details?: Record<string, unknown> };

/**
 * Propõe uma especialização sintética (status inicial `proposed`, nunca auto-validada).
 * Valida papel conhecido, origem/protocolo/cenário pré-registrados, conteúdo não vazio,
 * ausência de conteúdo sensível e orçamento de tokens (estimativa via `estimateTokens`).
 * Rejeições de orçamento reportam motivo/tamanho/limite e nunca truncam silenciosamente.
 */
export function proposeSyntheticSpecialization(store: Store, input: ProposeSyntheticInput): ProposeSyntheticResult {
  const role = parseStrictRole(input.role);
  if (!role) return { ok: false, error: "role_invalido" };
  if (input.kind !== undefined && input.kind !== SYNTHETIC_SPEC_KIND) {
    return { ok: false, error: "kind_invalido" };
  }
  const scopeRaw = (input.scope ?? "role").trim().toLowerCase();
  if (scopeRaw !== "role" && scopeRaw !== "project") return { ok: false, error: "scope_invalido" };
  const scope: SyntheticScope = scopeRaw;
  const projectID = scope === "project" ? (input.projectID ?? "").trim() : "";
  if (scope === "project" && !projectID) return { ok: false, error: "projectID_obrigatorio_para_scope_project" };

  const generator = originValue(input.generator, 120);
  if (isGenericOrigin(generator)) return { ok: false, error: "origem_generator_invalida" };
  const sourceLabel = originValue(input.sourceLabel, 160);
  if (isGenericOrigin(sourceLabel)) return { ok: false, error: "origem_sourceLabel_invalida" };
  const protocolVersion = originValue(input.protocolVersion, 20);
  if (!protocolVersion) return { ok: false, error: "protocolo_ausente" };
  if (!SUPPORTED_PROTOCOL_VERSIONS.has(protocolVersion)) {
    return { ok: false, error: "protocolo_nao_suportado", details: { protocolVersion } };
  }
  const scenarioId = originValue(input.scenarioId, 120);
  if (!scenarioId) return { ok: false, error: "cenario_ausente" };
  const scenario = syntheticScenario(scenarioId);
  if (!scenario) return { ok: false, error: "cenario_nao_preregistrado", details: { scenarioId } };
  if (scenario.role !== role) {
    return { ok: false, error: "cenario_papel_incompativel", details: { scenarioId, expectedRole: scenario.role, role } };
  }
  const seedRaw = typeof input.seed === "number" ? String(input.seed) : originValue(input.seed, 120);
  if (isGenericOrigin(seedRaw)) return { ok: false, error: "seed_invalida" };

  const rawStatement = typeof input.statement === "string" ? input.statement : typeof input.content === "string" ? input.content : "";
  if (!normalizeWs(rawStatement)) return { ok: false, error: "conteudo_vazio" };
  const sensitive = sensitiveContentReason(rawStatement);
  if (sensitive) {
    return { ok: false, error: "conteudo_sensivel", details: { pattern: sensitive } };
  }
  const statement = sanitizeSyntheticStatement(rawStatement);
  if (!statement) return { ok: false, error: "conteudo_vazio" };
  const estimatedTokens = estimateTokens(statement);

  const configuredCap = typeof input.maxTokens === "number" && Number.isFinite(input.maxTokens)
    ? Math.max(0, Math.floor(input.maxTokens))
    : SYNTHETIC_SPEC_MAX_TOKENS;
  const ceiling = Math.min(configuredCap, scenario.maxTokens);
  if (ceiling <= 0) {
    return { ok: false, error: "teto_configurado_invalido", details: { estimatedTokens, limit: ceiling } };
  }
  let tokenBudget = ceiling;
  if (input.tokenBudget !== undefined) {
    if (!Number.isFinite(input.tokenBudget) || input.tokenBudget <= 0 || !Number.isInteger(input.tokenBudget)) {
      return { ok: false, error: "orcamento_invalido", details: { estimatedTokens, limit: ceiling } };
    }
    if (input.tokenBudget > ceiling) {
      return {
        ok: false,
        error: "orcamento_declarado_excede_teto",
        details: { tokenBudget: input.tokenBudget, limit: ceiling },
      };
    }
    tokenBudget = input.tokenBudget;
  }
  if (estimatedTokens > tokenBudget) {
    return {
      ok: false,
      error: "orcamento_excedido",
      details: { estimatedTokens, limit: tokenBudget },
    };
  }

  const fingerprint = computeSyntheticFingerprint({
    role,
    scope,
    projectID,
    generator,
    protocolVersion,
    scenarioId,
    seed: seedRaw,
    sourceLabel,
    statement,
    tokenBudget,
  });
  const existing = store.get<SyntheticSpecializationRow>(
    "SELECT * FROM synthetic_specializations WHERE fingerprint = ? AND role = ? AND scope = ? AND project_id = ?",
    [fingerprint, role, scope, projectID],
  );
  if (existing) {
    return { ok: true, record: toRecord(existing), created: false };
  }
  const ts = input.nowMs ?? nowMs();
  const id = `${SYNTHETIC_ID_PREFIX}${fingerprint.slice(0, 16)}`;
  const contentHash = computeSyntheticContentHash(statement);
  store.run(
    `INSERT INTO synthetic_specializations(
       id, synthetic, kind, role, scope, project_id, generator, protocol_version, scenario_id, seed,
       source_label, statement, token_budget, estimated_tokens, status, is_proof, evidence_kind,
       fingerprint, content_hash, validation_attempts, created_at, updated_at)
     VALUES(?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', 0, ?, ?, ?, 0, ?, ?)`,
    [
      id,
      SYNTHETIC_SPEC_KIND,
      role,
      scope,
      projectID,
      generator,
      protocolVersion,
      scenarioId,
      seedRaw,
      sourceLabel,
      statement,
      tokenBudget,
      estimatedTokens,
      SYNTHETIC_EVIDENCE_KIND,
      fingerprint,
      contentHash,
      ts,
      ts,
    ],
  );
  recordLedgerEvent(store, {
    projectID: projectID || "synthetic",
    kind: "synthetic.specialization.proposed",
    entityType: "synthetic_specialization",
    entityID: id,
    payload: {
      id,
      role,
      scope,
      scenarioId,
      sourceLabel,
      generator,
      protocolVersion,
      tokenBudget,
      estimatedTokens,
      fingerprint,
      isProof: false,
    },
  });
  const row = store.get<SyntheticSpecializationRow>("SELECT * FROM synthetic_specializations WHERE id = ?", [id])!;
  return { ok: true, record: toRecord(row), created: true };
}

export interface ValidateSyntheticInput {
  id: string;
  confirmed?: boolean;
  validator?: string;
  maxTokens?: number;
  nowMs?: number;
}

export type ValidateSyntheticResult =
  | { ok: true; record: SyntheticSpecializationRecord; validationAttempts: number }
  | { ok: false; error: string; details?: Record<string, unknown> };

/**
 * Validação explícita: exige `confirmed === true`, rechecando protocolo/cenário
 * pré-registrados, integridade da origem (fingerprint/hash), papel permitido,
 * ausência de conteúdo sensível e orçamento dentro do teto. Nunca valida sozinha.
 */
export function validateSyntheticSpecialization(store: Store, input: ValidateSyntheticInput): ValidateSyntheticResult {
  const ts = input.nowMs ?? nowMs();
  const row = store.get<SyntheticSpecializationRow>("SELECT * FROM synthetic_specializations WHERE id = ?", [input.id]);
  if (!row) return { ok: false, error: "specialization_sintetica_inexistente" };
  const record = toRecord(row);
  const audit = (kind: string, payload: Record<string, unknown>): void => {
    recordLedgerEvent(store, {
      projectID: row.project_id || "synthetic",
      kind,
      entityType: "synthetic_specialization",
      entityID: row.id,
      payload: { id: row.id, role: row.role, scenarioId: row.scenario_id, ...payload },
    });
  };
  const bumpAttempts = (): number => {
    store.run(
      "UPDATE synthetic_specializations SET validation_attempts = validation_attempts + 1, updated_at = ? WHERE id = ?",
      [ts, row.id],
    );
    return row.validation_attempts + 1;
  };

  if (row.status !== "proposed") {
    const attempts = bumpAttempts();
    audit("synthetic.specialization.validation_denied", { reason: "status_invalido", status: row.status });
    return { ok: false, error: "status_invalido", details: { status: row.status, validationAttempts: attempts } };
  }
  if (input.confirmed !== true) {
    const attempts = bumpAttempts();
    audit("synthetic.specialization.validation_denied", { reason: "validacao_explicita_obrigatoria" });
    return { ok: false, error: "validacao_explicita_obrigatoria", details: { validationAttempts: attempts } };
  }

  const reject = (error: string, details: Record<string, unknown> = {}): ValidateSyntheticResult => {
    const attempts = bumpAttempts();
    store.run(
      `UPDATE synthetic_specializations
          SET status = 'rejected', reject_reason = ?, rejected_at = ?, updated_at = ?
        WHERE id = ? AND status = 'proposed'`,
      [error, ts, ts, row.id],
    );
    audit("synthetic.specialization.rejected", { reason: error, ...details });
    return { ok: false, error, details: { ...details, rejected: true, validationAttempts: attempts } };
  };

  // Origem, protocolo, cenário e papel.
  const role = parseStrictRole(row.role);
  if (
    !role ||
    row.synthetic !== 1 ||
    row.is_proof !== 0 ||
    row.evidence_kind !== SYNTHETIC_EVIDENCE_KIND ||
    row.kind !== SYNTHETIC_SPEC_KIND
  ) {
    return reject("origem_integridade_invalida");
  }
  if (isGenericOrigin(row.generator) || isGenericOrigin(row.source_label) || isGenericOrigin(row.seed)) {
    return reject("origem_invalida");
  }
  if (!SUPPORTED_PROTOCOL_VERSIONS.has(row.protocol_version)) {
    return reject("protocolo_nao_suportado");
  }
  const scenario = syntheticScenario(row.scenario_id);
  if (!scenario) return reject("cenario_nao_preregistrado");
  if (scenario.role !== role) return reject("cenario_papel_incompativel");
  if (row.scope !== "role" && row.scope !== "project") return reject("scope_invalido");
  if (row.scope === "project" && !row.project_id) return reject("projectID_obrigatorio_para_scope_project");

  // Conteúdo e privacidade.
  if (!normalizeWs(row.statement)) return reject("conteudo_vazio");
  const sensitive = sensitiveContentReason(row.statement);
  if (sensitive) return reject("conteudo_sensivel", { pattern: sensitive });

  // Integridade da origem (fingerprint/hash).
  const expectedFingerprint = computeSyntheticFingerprint({
    role,
    scope: row.scope,
    projectID: row.project_id,
    generator: row.generator,
    protocolVersion: row.protocol_version,
    scenarioId: row.scenario_id,
    seed: row.seed,
    sourceLabel: row.source_label,
    statement: row.statement,
    tokenBudget: row.token_budget,
  });
  const expectedContentHash = computeSyntheticContentHash(row.statement);
  if (expectedFingerprint !== row.fingerprint || expectedContentHash !== row.content_hash) {
    return reject("origem_integridade_invalida");
  }

  // Orçamento de tokens: recomputa estimativa e compara com teto declarado/configurado/cenário.
  const estimatedTokens = estimateTokens(row.statement);
  const configuredCap = typeof input.maxTokens === "number" && Number.isFinite(input.maxTokens)
    ? Math.max(0, Math.floor(input.maxTokens))
    : SYNTHETIC_SPEC_MAX_TOKENS;
  const ceiling = Math.min(configuredCap, scenario.maxTokens);
  if (row.token_budget <= 0 || row.token_budget > ceiling) {
    return reject("orcamento_declarado_excede_teto", { tokenBudget: row.token_budget, limit: ceiling });
  }
  if (estimatedTokens !== row.estimated_tokens) {
    return reject("origem_integridade_invalida", { reported: row.estimated_tokens, recomputed: estimatedTokens });
  }
  if (estimatedTokens > row.token_budget) {
    return reject("orcamento_excedido", { estimatedTokens, limit: row.token_budget });
  }

  const attempts = row.validation_attempts + 1;
  store.run(
    `UPDATE synthetic_specializations
        SET status = 'validated', validated_at = ?, updated_at = ?, validation_attempts = ?,
            reject_reason = NULL, rejected_at = NULL
      WHERE id = ? AND status = 'proposed'`,
    [ts, ts, attempts, row.id],
  );
  audit("synthetic.specialization.validated", {
    validator: originValue(input.validator ?? "explicit", 80),
    tokenBudget: row.token_budget,
    estimatedTokens,
    scenarioId: row.scenario_id,
    isProof: false,
  });
  const updated = store.get<SyntheticSpecializationRow>("SELECT * FROM synthetic_specializations WHERE id = ?", [row.id])!;
  return { ok: true, record: toRecord(updated), validationAttempts: attempts };
}

export interface RetireSyntheticInput {
  id: string;
  reason?: string;
  nowMs?: number;
}

export type RetireSyntheticResult =
  | { ok: true; record: SyntheticSpecializationRecord }
  | { ok: false; error: string; details?: Record<string, unknown> };

/**
 * Retira/rebaixa uma especialização sintética preservando auditoria (nunca apaga
 * a linha nem dados reais de `notes`/`agent_specializations`).
 */
export function retireSyntheticSpecialization(store: Store, input: RetireSyntheticInput): RetireSyntheticResult {
  const ts = input.nowMs ?? nowMs();
  const row = store.get<SyntheticSpecializationRow>("SELECT * FROM synthetic_specializations WHERE id = ?", [input.id]);
  if (!row) return { ok: false, error: "specialization_sintetica_inexistente" };
  if (row.status === "retired") {
    return { ok: false, error: "ja_retirada", details: { status: row.status } };
  }
  const reason = originValue(input.reason ?? "retirada", 200);
  store.run(
    `UPDATE synthetic_specializations
        SET status = 'retired', retired_at = ?, retire_reason = ?, updated_at = ?
      WHERE id = ?`,
    [ts, reason, ts, row.id],
  );
  recordLedgerEvent(store, {
    projectID: row.project_id || "synthetic",
    kind: "synthetic.specialization.retired",
    entityType: "synthetic_specialization",
    entityID: row.id,
    payload: {
      id: row.id,
      role: row.role,
      scenarioId: row.scenario_id,
      previousStatus: row.status,
      reason,
      isProof: false,
    },
  });
  const updated = store.get<SyntheticSpecializationRow>("SELECT * FROM synthetic_specializations WHERE id = ?", [row.id])!;
  return { ok: true, record: toRecord(updated) };
}

export const demoteSyntheticSpecialization = retireSyntheticSpecialization;

export interface ListSyntheticOptions {
  role?: SyntheticRole;
  projectID?: string;
  status?: SyntheticStatus;
  limit?: number;
}

export function listSyntheticSpecializations(
  store: Store,
  options: ListSyntheticOptions = {},
): SyntheticSpecializationRecord[] {
  const where: string[] = ["1 = 1"];
  const params: Array<string | number> = [];
  if (options.role) {
    where.push("role = ?");
    params.push(options.role);
  }
  if (options.projectID !== undefined) {
    where.push("(scope = 'role' OR project_id = ?)");
    params.push(options.projectID);
  }
  if (options.status) {
    where.push("status = ?");
    params.push(options.status);
  }
  const limit = Math.max(1, Math.min(500, options.limit ?? 100));
  params.push(limit);
  const rows = store.all<SyntheticSpecializationRow>(
    `SELECT * FROM synthetic_specializations WHERE ${where.join(" AND ")}
      ORDER BY updated_at DESC, id ASC LIMIT ?`,
    params,
  );
  return rows.map(toRecord);
}

/**
 * Seleciona apenas especializações sintéticas VALIDADAS para o papel e o escopo
 * pertinente (escopo `role` sempre pertinente ao papel; `project` só no projeto).
 */
export function validatedSyntheticSpecializationsFor(
  store: Store,
  input: { role: SyntheticRole; projectID?: string; limit?: number },
): SyntheticSpecializationRecord[] {
  const rows = store.all<SyntheticSpecializationRow>(
    `SELECT * FROM synthetic_specializations
      WHERE status = 'validated' AND role = ?
        AND (scope = 'role' OR (scope = 'project' AND project_id = ?))
      ORDER BY updated_at DESC, id ASC LIMIT ?`,
    [input.role, input.projectID ?? "", Math.max(1, Math.min(50, input.limit ?? 20))],
  );
  return rows.map(toRecord);
}

export interface SyntheticContextLine {
  id: string;
  text: string;
  estimatedTokens: number;
  record: SyntheticSpecializationRecord;
}

export interface SyntheticContextResult {
  text: string;
  lines: SyntheticContextLine[];
  includedIDs: string[];
  omittedIDs: string[];
  allocatedTokens: number;
  usedTokens: number;
  omitted: number;
  reason?: string;
}

export function syntheticSpecializationLine(
  record: SyntheticSpecializationRecord,
  locale: "pt" | "en" = "pt",
): string {
  const label = locale === "en" ? SYNTHETIC_LABEL_EN : SYNTHETIC_LABEL_PT;
  const statement = sanitizeSyntheticStatement(record.statement);
  // Linha compacta (cabe no teto de 120 tokens com mais de um item): id resolve o
  // registro completo (gerador/cenário/seed/hash) e a origem acompanha explicitamente.
  return `- [${label}] [${record.role}] ${statement} (id=${record.id}; origem=${record.sourceLabel}; isProof=false)`;
}

/**
 * Monta as linhas sintéticas validadas dentro de um teto de tokens PRÓPRIO.
 * Nunca trunca o conteúdo de um item: se não couber no teto, o item é omitido e
 * contabilizado em `omitted`/`omittedIDs`.
 */
export function buildSyntheticSpecializationContext(
  store: Store,
  input: { role: SyntheticRole; projectID?: string; tokensBudget?: number; locale?: "pt" | "en" },
): SyntheticContextResult {
  const allocatedTokens = Math.max(0, Math.floor(input.tokensBudget ?? SYNTHETIC_SPEC_INJECT_TOKENS));
  if (allocatedTokens <= 0) {
    return { text: "", lines: [], includedIDs: [], omittedIDs: [], allocatedTokens, usedTokens: 0, omitted: 0 };
  }
  const records = validatedSyntheticSpecializationsFor(store, {
    role: input.role,
    projectID: input.projectID,
    limit: 20,
  });
  if (records.length === 0) {
    return { text: "", lines: [], includedIDs: [], omittedIDs: [], allocatedTokens, usedTokens: 0, omitted: 0 };
  }
  const maxChars = allocatedTokens * 4;
  const lines: SyntheticContextLine[] = [];
  const omittedIDs: string[] = [];
  let chars = 0;
  for (const record of records) {
    const text = syntheticSpecializationLine(record, input.locale ?? "pt");
    const cost = text.length + 1;
    // Orçamento próprio: soma de chars (≈ tokens*4). Nunca corta a linha; omite inteira.
    if (chars + cost > maxChars) {
      omittedIDs.push(record.id);
      continue;
    }
    lines.push({ id: record.id, text, estimatedTokens: estimateTokens(text), record });
    chars += cost;
  }
  const body = lines.map((line) => line.text).join("\n");
  const usedTokens = body ? estimateTokens(body) : 0;
  const omitted = omittedIDs.length;
  return {
    text: body,
    lines,
    includedIDs: lines.map((line) => line.id),
    omittedIDs,
    allocatedTokens,
    usedTokens,
    omitted,
    ...(omitted > 0 ? { reason: "teto_sintetico" } : {}),
  };
}
