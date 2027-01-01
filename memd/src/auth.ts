import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_WRITER_AGENTS, normalizeWriterAgents, type Config } from "./config.ts";
import type { Store } from "./db.ts";
import { now } from "./util.ts";

const CAPABILITY_TTL_MS = 12 * 60 * 60 * 1000;
export const ADMIN_CAPABILITY_DEFAULT_TTL_MS = 5 * 60 * 1000;
export const ADMIN_CAPABILITY_MIN_TTL_MS = 1_000;
export const ADMIN_CAPABILITY_MAX_TTL_MS = 15 * 60 * 1000;

export type Permission =
  | "memory:write"
  | "evidence:append"
  | "backup:create"
  | "ledger:admin"
  | "notes:purge";

/** Permissões operacionais (escrita cotidiana) — únicas emitidas por /v1/capability/issue. */
export const OPERATIONAL_PERMISSIONS: readonly Permission[] = ["memory:write", "evidence:append"];

/** Permissões administrativas — exigem emissão própria (/v1/capability/admin) com purpose + confirm. */
export const ADMIN_PERMISSIONS: readonly Permission[] = ["backup:create", "ledger:admin", "notes:purge"];

export const ALL_WRITE_PERMISSIONS: readonly Permission[] = [...OPERATIONAL_PERMISSIONS, ...ADMIN_PERMISSIONS];

export type AdminPurpose = "notes_purge" | "ledger_admin" | "backup_create";

/** Propósitos administrativos permitidos e permissões derivadas exclusivamente deles. */
export const ADMIN_PURPOSES: Readonly<Record<AdminPurpose, readonly Permission[]>> = {
  notes_purge: ["notes:purge", "ledger:admin"],
  ledger_admin: ["ledger:admin"],
  backup_create: ["backup:create"],
};

export type CapabilityKind = "operational" | "admin";

export interface WriteCapability {
  token: string;
  capabilityID: string;
  sessionID: string;
  projectID: string;
  agent: string;
  kind: CapabilityKind;
  purpose: string | null;
  operation?: string | null;
  resources?: string[];
  confirmationID?: string | null;
  singleUse?: boolean;
  permissions: Permission[];
  createdAt: number;
  expiresAt: number;
  revokedAt?: number | null;
}

export type AdminOperation =
  | "notes:purge"
  | "ledger:commit"
  | "ledger:pull"
  | "ledger:restore"
  | "backup:create"
  | "backup:verify";

export const PURPOSE_OPERATIONS: Readonly<Record<AdminPurpose, readonly AdminOperation[]>> = {
  notes_purge: ["notes:purge"],
  ledger_admin: ["ledger:commit", "ledger:pull", "ledger:restore"],
  backup_create: ["backup:create", "backup:verify"],
};

export interface AdminConfirmation {
  id: string;
  projectID: string;
  sessionID: string;
  purpose: AdminPurpose;
  operation: AdminOperation;
  resources: string[];
  resourcesHash: string;
  singleUse: boolean;
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
  usedByCapabilityID: string | null;
  createdVia: string;
  cancelledAt: number | null;
}

interface AdminConfirmationRow {
  id: string;
  project_id: string;
  session_id: string;
  purpose: string;
  operation: string;
  resources_json: string;
  resources_hash: string;
  single_use: number;
  created_at: number;
  expires_at: number;
  used_at: number | null;
  used_by_capability_id: string | null;
  created_via: string;
  cancelled_at: number | null;
}

export interface VerifyWriteCapabilityOptions {
  projectID?: string;
  sessionID?: string;
  permission?: Permission;
  permissions?: readonly Permission[];
  operation?: string;
  resources?: readonly string[];
  /** Quando presente, capabilities persistidas no SQLite são consultadas (fallback em memória). */
  store?: Store;
}

export type CapabilityDeniedReason =
  | "capability_ausente"
  | "capability_invalida"
  | "capability_expirada"
  | "capability_revogada"
  | "capability_permissao_negada"
  | "capability_escopo_invalido";

export type VerifyWriteCapabilityDetailedResult =
  | { ok: true; capability: WriteCapability }
  | { ok: false; reason: CapabilityDeniedReason };

interface CapabilityRow {
  token_hash: string;
  capability_id?: string | null;
  session_id: string;
  project_id: string;
  agent: string;
  kind?: string | null;
  purpose?: string | null;
  operation?: string | null;
  resources_json?: string | null;
  confirmation_id?: string | null;
  single_use?: number | null;
  permissions_json: string;
  created_at: number;
  expires_at: number;
  revoked_at?: number | null;
}

const capabilities = new Map<string, WriteCapability>();

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function parsePermissions(raw: string): Permission[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is Permission =>
      typeof item === "string" && (ALL_WRITE_PERMISSIONS as readonly string[]).includes(item),
    );
  } catch {
    return [];
  }
}

function newToken(): string {
  return `cap_${randomBytes(24).toString("hex")}`;
}

function newCapabilityID(): string {
  return `cap_${randomBytes(12).toString("hex")}`;
}

/**
 * Agente canônico autorizado a escrita operacional. `allowedAgents` é a allow-list configurável
 * (default: somente 'software-engineer'); nomes desconhecidos/alias nunca ganham autoridade.
 */
export function isWriterAgent(agent?: string | null, allowedAgents?: readonly string[]): boolean {
  const allowed =
    allowedAgents === undefined ? DEFAULT_WRITER_AGENTS : normalizeWriterAgents(allowedAgents);
  return typeof agent === "string" && agent.length > 0 && allowed.includes(agent);
}

/**
 * Capabilities ADMIN permanecem restritas ao Software Engineer canônico, independentemente
 * da allow-list operacional de escrita.
 */
export function isAdminAgent(agent?: string | null): boolean {
  return (agent ?? "") === "software-engineer";
}

interface IssuedCapability {
  ok: true;
  capability: string;
  capabilityID: string;
  expiresAt: number;
  permissions: Permission[];
  kind: CapabilityKind;
  purpose?: string | null;
  operation?: string | null;
  resources?: string[];
  confirmationID?: string | null;
}

type IssueCapabilityResult = IssuedCapability | { ok: false; error: string };

function persistCapability(
  store: Store | undefined,
  capability: WriteCapability,
  ts: number,
): void {
  if (store) {
    store.run("DELETE FROM capabilities WHERE expires_at <= ?", [ts]);
    store.run(
      `INSERT INTO capabilities(token_hash, capability_id, session_id, project_id, agent, kind, purpose,
                                operation, resources_json, confirmation_id, single_use,
                                permissions_json, created_at, expires_at, revoked_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        hashToken(capability.token),
        capability.capabilityID,
        capability.sessionID,
        capability.projectID,
        capability.agent,
        capability.kind,
        capability.purpose,
        capability.operation ?? null,
        capability.resources ? JSON.stringify(capability.resources) : null,
        capability.confirmationID ?? null,
        capability.singleUse ? 1 : 0,
        JSON.stringify(capability.permissions),
        capability.createdAt,
        capability.expiresAt,
        capability.revokedAt ?? null,
      ],
    );
    return;
  }
  for (const [storedToken, item] of capabilities) {
    if (item.expiresAt <= ts) capabilities.delete(storedToken);
  }
  capabilities.set(capability.token, capability);
}

/**
 * Emite capability OPERACIONAL (memory:write, evidence:append).
 * Pedidos de permissões administrativas são ignorados aqui — admin só via issueAdminCapability.
 */
export function issueWriteCapability(input: {
  sessionID?: string;
  agent?: string;
  projectID?: string;
  parentID?: string | null;
  store?: Store;
  /** Allow-list de agentes escritores operacionais (default: ['software-engineer']). */
  writerAgents?: readonly string[];
}): IssueCapabilityResult {
  if (input.parentID) return { ok: false, error: "subagente_sem_escrita" };
  const allowedAgents = normalizeWriterAgents(input.writerAgents);
  if (!isWriterAgent(input.agent, allowedAgents)) return { ok: false, error: "agente_sem_permissao_escrita" };
  const writerAgent = String(input.agent);
  const sessionID = typeof input.sessionID === "string" ? input.sessionID.trim() : "";
  if (!sessionID) return { ok: false, error: "sessionID_obrigatorio" };
  const projectID = typeof input.projectID === "string" ? input.projectID.trim() : "";
  if (!projectID) return { ok: false, error: "projectID_obrigatorio" };
  if (input.store) {
    const existing = input.store.get<{ project_id: string }>("SELECT project_id FROM sessions WHERE id = ?", [sessionID]);
    if (existing && existing.project_id !== projectID) {
      return { ok: false, error: "session_projeto_divergente" };
    }
  }
  const ts = now();
  const expiresAt = ts + CAPABILITY_TTL_MS;
  const token = newToken();
  const capabilityID = newCapabilityID();
  const capability: WriteCapability = {
    token,
    capabilityID,
    sessionID,
    projectID,
    agent: writerAgent,
    kind: "operational",
    purpose: null,
    permissions: [...OPERATIONAL_PERMISSIONS],
    createdAt: ts,
    expiresAt,
    revokedAt: null,
  };
  persistCapability(input.store, capability, ts);
  return {
    ok: true,
    capability: token,
    capabilityID,
    expiresAt,
    permissions: [...OPERATIONAL_PERMISSIONS],
    kind: "operational",
  };
}

export interface IssueAdminCapabilityInput {
  projectID?: string;
  sessionID?: string;
  agent?: string;
  parentID?: string | null;
  purpose?: string;
  confirm?: unknown;
  confirmationID?: string;
  operation?: string;
  resources?: readonly string[];
  ttlMs?: number;
  store: Store;
}

function canonicalResources(operation: string, resources: unknown): string[] | { error: string } {
  if (!Array.isArray(resources)) return { error: "recursos_invalidos" };
  const items = resources.map((item) => (typeof item === "string" ? item.trim() : ""));
  if (items.some((item) => item.length === 0)) return { error: "recursos_invalidos" };
  if (operation === "notes:purge") {
    if (items.length === 0) return { error: "recursos_invalidos" };
    return [...new Set(items)].sort();
  }
  if (operation === "ledger:restore") {
    if (items.length !== 3) return { error: "recursos_invalidos" };
    return items;
  }
  if (items.length !== 0) return { error: "recursos_invalidos" };
  return [];
}

function resourcesHashOf(resources: string[]): string {
  return createHash("sha256").update(JSON.stringify(resources), "utf8").digest("hex");
}

function confirmationFromRow(row: AdminConfirmationRow): AdminConfirmation {
  let resources: string[] = [];
  try {
    const parsed = JSON.parse(row.resources_json) as unknown;
    if (Array.isArray(parsed)) resources = parsed.filter((item): item is string => typeof item === "string");
  } catch {
    resources = [];
  }
  return {
    id: row.id,
    projectID: row.project_id,
    sessionID: row.session_id,
    purpose: row.purpose as AdminPurpose,
    operation: row.operation as AdminOperation,
    resources,
    resourcesHash: row.resources_hash,
    singleUse: row.single_use === 1,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    usedByCapabilityID: row.used_by_capability_id,
    createdVia: row.created_via,
    cancelledAt: row.cancelled_at,
  };
}

export function getAdminConfirmation(store: Store, confirmationID: string): AdminConfirmation | undefined {
  const id = confirmationID.trim();
  if (!id) return undefined;
  const row = store.get<AdminConfirmationRow>("SELECT * FROM admin_confirmations WHERE id = ?", [id]);
  return row ? confirmationFromRow(row) : undefined;
}

export type CreateAdminConfirmationInput = {
  projectID?: string;
  sessionID?: string;
  purpose?: string;
  operation?: string;
  resources?: unknown;
  ttlMs?: number;
  singleUse?: boolean;
  store: Store;
};

export function createAdminConfirmation(
  input: CreateAdminConfirmationInput,
): { ok: true; confirmation: AdminConfirmation } | { ok: false; error: string } {
  const projectID = typeof input.projectID === "string" ? input.projectID.trim() : "";
  const sessionID = typeof input.sessionID === "string" ? input.sessionID.trim() : "";
  if (!projectID) return { ok: false, error: "projectID_obrigatorio" };
  if (!sessionID) return { ok: false, error: "sessionID_obrigatorio" };
  const session = input.store.get<{ project_id: string }>("SELECT project_id FROM sessions WHERE id = ?", [sessionID]);
  if (!session) return { ok: false, error: "sessao_inexistente_no_projeto" };
  if (session.project_id !== projectID) return { ok: false, error: "session_projeto_divergente" };
  const purpose = typeof input.purpose === "string" ? input.purpose.trim() : "";
  if (!purpose || !(purpose in ADMIN_PURPOSES)) return { ok: false, error: "purpose_invalido" };
  const operation = typeof input.operation === "string" ? input.operation.trim() : "";
  const allowedOps = PURPOSE_OPERATIONS[purpose as AdminPurpose] ?? [];
  if (!operation || !(allowedOps as readonly string[]).includes(operation)) {
    return { ok: false, error: "operacao_invalida" };
  }
  const canonical = canonicalResources(operation, input.resources);
  if (!Array.isArray(canonical)) return { ok: false, error: canonical.error };
  let ttlMs = ADMIN_CAPABILITY_DEFAULT_TTL_MS;
  if (input.ttlMs !== undefined && input.ttlMs !== null) {
    if (typeof input.ttlMs !== "number" || !Number.isFinite(input.ttlMs)) return { ok: false, error: "ttl_invalido" };
    ttlMs = Math.trunc(input.ttlMs);
    if (ttlMs < ADMIN_CAPABILITY_MIN_TTL_MS || ttlMs > ADMIN_CAPABILITY_MAX_TTL_MS) {
      return { ok: false, error: "ttl_invalido" };
    }
  }
  const singleUseDefault = operation === "notes:purge" || operation === "ledger:restore";
  const singleUse = input.singleUse ?? singleUseDefault;
  const ts = now();
  const id = `conf_${randomBytes(12).toString("hex")}`;
  const resourcesHash = resourcesHashOf(canonical);
  input.store.run(
    `INSERT INTO admin_confirmations(id, project_id, session_id, purpose, operation, resources_json, resources_hash,
       single_use, created_at, expires_at, used_at, used_by_capability_id, created_via, cancelled_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'cli', NULL)`,
    [id, projectID, sessionID, purpose, operation, JSON.stringify(canonical), resourcesHash, singleUse ? 1 : 0, ts, ts + ttlMs],
  );
  return { ok: true, confirmation: getAdminConfirmation(input.store, id)! };
}

export function cancelAdminConfirmation(
  store: Store,
  input: { confirmationID?: string; id?: string; projectID?: string; sessionID?: string },
): { ok: true; cancelled: number } | { ok: false; error: string } {
  const confirmationID = (input.confirmationID ?? input.id ?? "").trim();
  if (!confirmationID) return { ok: false, error: "confirmationID_obrigatorio" };
  const confirmation = getAdminConfirmation(store, confirmationID);
  if (!confirmation) return { ok: false, error: "confirmacao_invalida" };
  if (input.projectID && confirmation.projectID !== input.projectID) return { ok: false, error: "confirmacao_invalida" };
  if (input.sessionID && confirmation.sessionID !== input.sessionID) return { ok: false, error: "confirmacao_invalida" };
  if (confirmation.cancelledAt !== null) return { ok: true, cancelled: 0 };
  if (confirmation.usedAt !== null && confirmation.singleUse) return { ok: false, error: "confirmacao_utilizada" };
  const changes = store.run("UPDATE admin_confirmations SET cancelled_at = ? WHERE id = ? AND cancelled_at IS NULL", [
    now(),
    confirmationID,
  ]).changes;
  return { ok: true, cancelled: changes };
}

function validateAdminConfirmationBinding(
  store: Store,
  input: {
    confirmationID: string;
    projectID: string;
    sessionID: string;
    purpose: string;
    operation: string;
    resources: string[];
    allowUsed?: boolean;
  },
): { ok: true; confirmation: AdminConfirmation } | { ok: false; error: string } {
  const confirmation = getAdminConfirmation(store, input.confirmationID);
  if (!confirmation) return { ok: false, error: "confirmacao_invalida" };
  if (confirmation.projectID !== input.projectID || confirmation.sessionID !== input.sessionID) {
    return { ok: false, error: "confirmacao_invalida" };
  }
  if (confirmation.purpose !== input.purpose || confirmation.operation !== input.operation) {
    return { ok: false, error: "confirmacao_invalida" };
  }
  const expectedHash = resourcesHashOf(input.resources);
  if (expectedHash !== confirmation.resourcesHash) return { ok: false, error: "confirmacao_invalida" };
  if (confirmation.cancelledAt !== null) return { ok: false, error: "confirmacao_cancelada" };
  if (confirmation.expiresAt <= now()) return { ok: false, error: "confirmacao_expirada" };
  if (confirmation.singleUse && confirmation.usedAt !== null && input.allowUsed !== true) {
    return { ok: false, error: "confirmacao_utilizada" };
  }
  return { ok: true, confirmation };
}

/** Valida vínculo de confirmação a uma capability admin (sem consumir). */
export function validateCapabilityConfirmation(
  store: Store,
  capability: WriteCapability,
  opts: { allowUsed?: boolean } = {},
): { ok: true; confirmation: AdminConfirmation } | { ok: false; error: string } {
  if (!capability.confirmationID || !capability.operation || !capability.purpose) {
    return { ok: false, error: "confirmacao_administrativa_obrigatoria" };
  }
  return validateAdminConfirmationBinding(store, {
    confirmationID: capability.confirmationID,
    projectID: capability.projectID,
    sessionID: capability.sessionID,
    purpose: capability.purpose,
    operation: capability.operation,
    resources: capability.resources ?? [],
    allowUsed: opts.allowUsed,
  });
}

/** Consome (single-use) ou valida a confirmação dentro da transação da operação. */
export function consumeAdminConfirmation(
  store: Store,
  input: {
    confirmationID: string;
    projectID: string;
    sessionID: string;
    purpose: string;
    operation: string;
    resources: readonly string[];
    capabilityID?: string | null;
  },
): { ok: true; singleUse: boolean; confirmation: AdminConfirmation } | { ok: false; error: string } {
  const canonical = canonicalResources(input.operation, input.resources);
  if (!Array.isArray(canonical)) return { ok: false, error: canonical.error };
  const check = validateAdminConfirmationBinding(store, {
    confirmationID: input.confirmationID,
    projectID: input.projectID,
    sessionID: input.sessionID,
    purpose: input.purpose,
    operation: input.operation,
    resources: canonical,
    allowUsed: false,
  });
  if (!check.ok) return check;
  if (check.confirmation.singleUse) {
    const changes = store.run(
      "UPDATE admin_confirmations SET used_at = ?, used_by_capability_id = ? WHERE id = ? AND used_at IS NULL AND cancelled_at IS NULL",
      [now(), input.capabilityID ?? null, input.confirmationID],
    ).changes;
    if (changes !== 1) return { ok: false, error: "confirmacao_utilizada" };
  } else {
    store.run("UPDATE admin_confirmations SET used_at = ?, used_by_capability_id = ? WHERE id = ?", [
      now(),
      input.capabilityID ?? null,
      input.confirmationID,
    ]);
  }
  return { ok: true, singleUse: check.confirmation.singleUse, confirmation: check.confirmation };
}

/**
 * Emite capability ADMIN curta vinculada a confirmação administrativa persistida (CLI/TTY).
 * `confirm:true` isolado NÃO é aceito como prova.
 */
export function issueAdminCapability(input: IssueAdminCapabilityInput): IssueCapabilityResult {
  if (input.parentID) return { ok: false, error: "subagente_sem_escrita" };
  if (!isAdminAgent(input.agent)) return { ok: false, error: "agente_sem_permissao_escrita" };
  const purpose = typeof input.purpose === "string" ? input.purpose.trim() : "";
  if (!purpose || !(purpose in ADMIN_PURPOSES)) return { ok: false, error: "purpose_invalido" };
  const sessionID = typeof input.sessionID === "string" ? input.sessionID.trim() : "";
  if (!sessionID) return { ok: false, error: "sessionID_obrigatorio" };
  const projectID = typeof input.projectID === "string" ? input.projectID.trim() : "";
  if (!projectID) return { ok: false, error: "projectID_obrigatorio" };
  const session = input.store.get<{ project_id: string }>("SELECT project_id FROM sessions WHERE id = ?", [sessionID]);
  if (!session) return { ok: false, error: "sessao_inexistente_no_projeto" };
  if (session.project_id !== projectID) return { ok: false, error: "session_projeto_divergente" };
  const confirmationID = typeof input.confirmationID === "string" ? input.confirmationID.trim() : "";
  const operation = typeof input.operation === "string" ? input.operation.trim() : "";
  if (!confirmationID || !operation || input.resources === undefined) {
    return { ok: false, error: "confirmacao_administrativa_obrigatoria" };
  }
  const canonical = canonicalResources(operation, input.resources);
  if (!Array.isArray(canonical)) return { ok: false, error: canonical.error };
  const allowedOps = PURPOSE_OPERATIONS[purpose as AdminPurpose] ?? [];
  if (!(allowedOps as readonly string[]).includes(operation)) return { ok: false, error: "operacao_invalida" };
  const bound = validateAdminConfirmationBinding(input.store, {
    confirmationID,
    projectID,
    sessionID,
    purpose,
    operation,
    resources: canonical,
    allowUsed: false,
  });
  if (!bound.ok) return { ok: false, error: bound.error };
  const confirmation = bound.confirmation;
  const ts = now();
  let requestedTtl = ADMIN_CAPABILITY_DEFAULT_TTL_MS;
  if (input.ttlMs !== undefined && input.ttlMs !== null) {
    if (typeof input.ttlMs !== "number" || !Number.isFinite(input.ttlMs)) {
      return { ok: false, error: "ttl_invalido" };
    }
    requestedTtl = Math.trunc(input.ttlMs);
    if (requestedTtl < ADMIN_CAPABILITY_MIN_TTL_MS || requestedTtl > ADMIN_CAPABILITY_MAX_TTL_MS) {
      return { ok: false, error: "ttl_invalido" };
    }
  }
  const expiresAt = Math.min(ts + requestedTtl, confirmation.expiresAt);
  if (expiresAt <= ts) return { ok: false, error: "confirmacao_expirada" };
  const permissions = [...ADMIN_PURPOSES[purpose as AdminPurpose]];
  const token = newToken();
  const capabilityID = newCapabilityID();
  const capability: WriteCapability = {
    token,
    capabilityID,
    sessionID,
    projectID,
    agent: "software-engineer",
    kind: "admin",
    purpose,
    operation,
    resources: canonical,
    confirmationID,
    singleUse: confirmation.singleUse,
    permissions,
    createdAt: ts,
    expiresAt,
    revokedAt: null,
  };
  persistCapability(input.store, capability, ts);
  return {
    ok: true,
    capability: token,
    capabilityID,
    expiresAt,
    permissions,
    kind: "admin",
    purpose,
    operation,
    resources: canonical,
    confirmationID,
  };
}

export interface RevokeCapabilityInput {
  capabilityID?: string;
  projectID?: string;
  sessionID?: string;
  purpose?: string;
  store: Store;
}

/** Revoga capabilities (marca revoked_at, não apaga) e retorna a quantidade revogada. */
export function revokeCapability(input: RevokeCapabilityInput): { ok: true; revoked: number } {
  const filters: string[] = ["revoked_at IS NULL"];
  const params: Array<string | number> = [];
  const capabilityID = typeof input.capabilityID === "string" ? input.capabilityID.trim() : "";
  const projectID = typeof input.projectID === "string" ? input.projectID.trim() : "";
  const sessionID = typeof input.sessionID === "string" ? input.sessionID.trim() : "";
  const purpose = typeof input.purpose === "string" ? input.purpose.trim() : "";
  if (capabilityID) {
    filters.push("capability_id = ?");
    params.push(capabilityID);
  }
  if (projectID) {
    filters.push("project_id = ?");
    params.push(projectID);
  }
  if (sessionID) {
    filters.push("session_id = ?");
    params.push(sessionID);
  }
  if (purpose) {
    filters.push("purpose = ?");
    params.push(purpose);
  }
  if (filters.length === 1) return { ok: true, revoked: 0 };
  const ts = now();
  const changes = input.store.run(
    `UPDATE capabilities SET revoked_at = ? WHERE ${filters.join(" AND ")}`,
    [ts, ...params],
  ).changes;
  for (const [storedToken, item] of capabilities) {
    if (item.revokedAt) continue;
    if (capabilityID && item.capabilityID !== capabilityID) continue;
    if (projectID && item.projectID !== projectID) continue;
    if (sessionID && item.sessionID !== sessionID) continue;
    if (purpose && item.purpose !== purpose) continue;
    capabilities.delete(storedToken);
  }
  return { ok: true, revoked: changes };
}

function capabilityFromRow(row: CapabilityRow, token: string): WriteCapability {
  let resources: string[] | undefined;
  if (row.resources_json) {
    try {
      const parsed = JSON.parse(row.resources_json) as unknown;
      if (Array.isArray(parsed)) resources = parsed.filter((item): item is string => typeof item === "string");
    } catch {
      resources = [];
    }
  }
  return {
    token,
    capabilityID: row.capability_id ?? "",
    sessionID: row.session_id,
    projectID: row.project_id,
    agent: row.agent,
    kind: row.kind === "admin" ? "admin" : "operational",
    purpose: row.purpose ?? null,
    operation: row.operation ?? null,
    resources,
    confirmationID: row.confirmation_id ?? null,
    singleUse: row.single_use === 1,
    permissions: parsePermissions(row.permissions_json),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at ?? null,
  };
}

function checkCapability(
  capability: WriteCapability,
  opts?: VerifyWriteCapabilityOptions,
): VerifyWriteCapabilityDetailedResult {
  if (capability.kind === "admin" && (!capability.confirmationID || !capability.operation)) {
    // Capabilities admin legadas (sem confirmação administrativa vinculada) não são aceitas.
    return { ok: false, reason: "capability_invalida" };
  }
  if (opts?.projectID !== undefined && capability.projectID !== opts.projectID) {
    return { ok: false, reason: "capability_escopo_invalido" };
  }
  if (opts?.sessionID !== undefined && capability.sessionID !== opts.sessionID) {
    return { ok: false, reason: "capability_escopo_invalido" };
  }
  if (opts?.operation !== undefined && capability.operation !== opts.operation) {
    return { ok: false, reason: "capability_permissao_negada" };
  }
  if (opts?.resources !== undefined) {
    const canonical = Array.isArray(opts.resources) ? [...opts.resources] : [];
    const expected = opts.operation ? canonicalResources(opts.operation, canonical) : canonical;
    if (!Array.isArray(expected)) return { ok: false, reason: "capability_escopo_invalido" };
    const current = capability.resources ?? [];
    if (JSON.stringify(current) !== JSON.stringify(expected)) {
      return { ok: false, reason: "capability_escopo_invalido" };
    }
  }
  const required: readonly Permission[] = opts?.permissions ?? (opts?.permission ? [opts.permission] : []);
  for (const permission of required) {
    if (!capability.permissions.includes(permission)) {
      return { ok: false, reason: "capability_permissao_negada" };
    }
  }
  return { ok: true, capability };
}

/** Verificação detalhada: distingue ausente/inválida/expirada/revogada de permissão/escopo. */
export function verifyWriteCapabilityDetailed(
  token?: string | null,
  opts?: VerifyWriteCapabilityOptions,
): VerifyWriteCapabilityDetailedResult {
  if (!token) return { ok: false, reason: "capability_ausente" };
  const store = opts?.store;
  let capability: WriteCapability | undefined;
  if (store) {
    const hash = hashToken(token);
    const row = store.get<CapabilityRow>("SELECT * FROM capabilities WHERE token_hash = ?", [hash]);
    if (row) {
      capability = capabilityFromRow(row, token);
    }
  }
  if (!capability) {
    capability = capabilities.get(token);
  }
  if (!capability) return { ok: false, reason: "capability_invalida" };
  if (capability.expiresAt <= now()) return { ok: false, reason: "capability_expirada" };
  if (capability.revokedAt !== null && capability.revokedAt !== undefined) {
    return { ok: false, reason: "capability_revogada" };
  }
  return checkCapability(capability, opts);
}

/** Wrapper compatível: retorna a capability válida ou undefined. */
export function verifyWriteCapability(
  token?: string | null,
  opts?: VerifyWriteCapabilityOptions,
): WriteCapability | undefined {
  const result = verifyWriteCapabilityDetailed(token, opts);
  return result.ok ? result.capability : undefined;
}

export function invalidateWriteCapability(token?: string | null, store?: Store): void {
  if (!token) return;
  capabilities.delete(token);
  if (store) {
    try {
      store.run("DELETE FROM capabilities WHERE token_hash = ?", [hashToken(token)]);
    } catch {
      // store fechado/indisponível não deve derrubar o encerramento
    }
  }
}

const SAFE_AUDIT_KEYS = new Set([
  "kind",
  "error",
  "method",
  "path",
  "agent",
  "sessionID",
  "projectID",
  "capabilityID",
  "capabilityKind",
  "purpose",
  "permission",
  "permissions",
  "capabilityProjectID",
  "capabilitySessionID",
  "requestProjectID",
  "requestSessionID",
  "ip",
  "ttlMs",
  "revoked",
  "reason",
]);

function sanitizeAuditValue(value: unknown): unknown {
  if (typeof value === "string") return value.slice(0, 300);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) {
    return value.filter((item) => typeof item === "string").map((item) => (item as string).slice(0, 80)).slice(0, 16);
  }
  return undefined;
}

/** Auditoria sempre sanitizada: somente metadados permitidos; nunca token/capability/conteúdo. */
export function auditSecurity(config: Config, event: Record<string, unknown>): void {
  try {
    const sanitized: Record<string, unknown> = { ts: now() };
    for (const [key, value] of Object.entries(event)) {
      if (!SAFE_AUDIT_KEYS.has(key)) continue;
      const clean = sanitizeAuditValue(value);
      if (clean !== undefined) sanitized[key] = clean;
    }
    const file = join(dirname(config.tokenFile), "security.log");
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(sanitized)}\n`, { mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {
      // chmod best-effort
    }
  } catch {
    // auditoria nunca deve derrubar a requisição
  }
}
