/**
 * Runtime de spawn do plugin (E-SPAWN) — sem I/O, sem persistência oficial.
 *
 * - `execute.before`: valida/reescreve o prompt da chamada nativa `subagent`;
 * - `execute.after`: associa a sessão filha à delegação aceita (somente em sucesso);
 * - `context`: reinjeta o bloco dinâmico do filho correto após compactação, sem duplicar;
 * - `compaction`: contabiliza compactações de sessões vinculadas;
 * - contadores/eventos sanitizados em memória para diagnóstico/testes.
 */
import {
  bindEspawnSession,
  composeEspawnReinjection,
  delegationRecordFromNormalized,
  emptyEspawnCounters,
  emptyEspawnRegistry,
  formatEspawnRejection,
  isRevisionSuperseded,
  markEspawnCompaction,
  markEspawnReinjection,
  normalizeEspawnPrompt,
  noteEspawnRejection,
  registerEspawnDelegation,
  sessionEspawnDelegation,
  type EspawnCounters,
  type EspawnDelegationRecord,
  type EspawnRegistry,
} from "../../memd/src/cognition/spawn.ts";

export interface EspawnAuditEvent {
  kind:
    | "accepted"
    | "rejected"
    | "delivered"
    | "resumed"
    | "revised"
    | "compacted"
    | "reinjected"
    | "conflict";
  reason?: string;
  delegationId?: string;
  revision?: number;
  profile?: string;
  manifestID?: string;
  parentSessionID?: string;
  childSessionID?: string;
}

export interface EspawnPendingCall {
  callID: string;
  parentSessionID: string;
  delegationId: string;
  revision: number;
  attempt: number;
  profile: string;
  marker: string;
  manifestID: string;
}

export interface EspawnRuntime {
  registry: EspawnRegistry;
  pendingCalls: Map<string, EspawnPendingCall>;
  events: EspawnAuditEvent[];
}

export interface EspawnBeforeOutcome {
  ok: boolean;
  skipped?: boolean;
  rejection?: string;
  error?: string;
  field?: string;
  missingFields?: string[];
  invalidFields?: string[];
  details?: Record<string, unknown>;
  delegationId?: string;
  revision?: number;
  attempt?: number;
  profile?: string;
  marker?: string;
  manifestID?: string;
}

export interface EspawnAfterOutcome {
  ok: boolean;
  bound: boolean;
  linked?: boolean;
  childSessionID?: string;
  reason?: string;
}

export interface EspawnContextOutcome {
  tracked: boolean;
  reinjected: boolean;
  conflict: boolean;
}

export interface EspawnDiagnosticsSnapshot {
  counters: EspawnCounters;
  delegations: Array<{
    delegationId: string;
    revision: number;
    attempt: number;
    profile: string;
    manifestID: string;
    status: string;
  }>;
  sessions: Array<{
    parentSessionID: string;
    childSessionID: string;
    delegationId: string;
    revision: number;
    attempt: number;
    profile: string;
    manifestID: string;
  }>;
  pendingCalls: number;
  events: EspawnAuditEvent[];
}

export interface EspawnToolEventLike {
  tool?: unknown;
  id?: unknown;
  sessionID?: unknown;
  agent?: unknown;
  messageID?: unknown;
  codemode?: unknown;
  input?: unknown;
  status?: unknown;
  result?: unknown;
  error?: unknown;
}

export interface EspawnTargetLike {
  system?: Array<{ type?: string; text?: string; metadata?: Record<string, unknown> }>;
  messages?: Array<{ role?: string; content?: unknown }>;
}

interface ContentPartLike {
  type?: string;
  text?: string;
  metadata?: Record<string, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}

function pushEvent(runtime: EspawnRuntime, event: EspawnAuditEvent): void {
  runtime.events.push(event);
  if (runtime.events.length > 200) runtime.events.splice(0, runtime.events.length - 200);
}

export function createEspawnRuntime(): EspawnRuntime {
  return { registry: emptyEspawnRegistry(), pendingCalls: new Map(), events: [] };
}

export function extractCalledAgent(input: unknown): string | undefined {
  if (!isPlainObject(input)) return undefined;
  for (const key of ["agent", "subagent", "agentID", "profile", "targetAgent", "target", "name"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim().toLowerCase();
  }
  return undefined;
}

export function extractSubagentPrompt(input: unknown): string | undefined {
  if (!isPlainObject(input)) return undefined;
  return typeof input.prompt === "string" ? input.prompt : undefined;
}

function contentPartText(part: unknown): string {
  if (typeof part === "string") return part;
  if (!isPlainObject(part)) return "";
  const text = part.text;
  return typeof text === "string" ? text : "";
}

export function extractChildSessionID(result: unknown): string | undefined {
  if (typeof result === "string") {
    const attr = /sessionID\s*=\s*["']?(ses_[A-Za-z0-9_-]+)/.exec(result);
    if (attr?.[1]) return attr[1];
    const match = /\b(ses_[A-Za-z0-9_-]+)\b/.exec(result);
    return match?.[1];
  }
  if (!isPlainObject(result)) return undefined;
  const metadata = record(result.metadata);
  const output = record(result.output);
  const direct: unknown[] = [
    result.sessionID,
    result.childSessionID,
    result.sessionId,
    metadata.sessionID,
    metadata.childSessionID,
    metadata.sessionId,
    output.sessionID,
    output.childSessionID,
    output.sessionId,
  ];
  for (const value of direct) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  const texts: string[] = [];
  const content = result.content;
  if (typeof content === "string") texts.push(content);
  else if (Array.isArray(content)) {
    for (const part of content) texts.push(contentPartText(part));
  }
  if (typeof result.output === "string") texts.push(result.output);
  const joined = texts.join("\n");
  if (joined.length > 0) {
    const attr = /sessionID\s*=\s*["']?(ses_[A-Za-z0-9_-]+)/.exec(joined);
    if (attr?.[1]) return attr[1];
    const match = /\b(ses_[A-Za-z0-9_-]+)\b/.exec(joined);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

function targetText(target: EspawnTargetLike): string {
  const parts: string[] = [];
  if (Array.isArray(target.system)) {
    for (const part of target.system) {
      if (typeof part?.text === "string") parts.push(part.text);
    }
  }
  if (Array.isArray(target.messages)) {
    for (const message of target.messages) {
      const content = message?.content;
      if (typeof content === "string") parts.push(content);
      else if (Array.isArray(content)) {
        for (const part of content) parts.push(contentPartText(part));
      }
    }
  }
  return parts.join("\n");
}

function removeEspawnMarkedParts(target: EspawnTargetLike): void {
  if (!Array.isArray(target.messages)) return;
  for (const message of target.messages) {
    if (!Array.isArray(message?.content)) continue;
    const content = message.content as unknown[];
    const filtered = content.filter((part) => {
      if (!isPlainObject(part)) return true;
      return (part.metadata as Record<string, unknown> | undefined)?.espawnDynamic !== true;
    });
    if (filtered.length !== content.length) {
      (message as { content: unknown }).content = filtered;
    }
  }
}

function appendEspawnItem(target: EspawnTargetLike, item: Record<string, unknown>): boolean {
  if (!Array.isArray(target.messages)) return false;
  const messages = target.messages;
  const last = messages[messages.length - 1];
  if (last && last.role === "user") {
    let content: unknown[] = [];
    if (Array.isArray(last.content)) content = [...(last.content as unknown[])];
    else if (typeof last.content === "string" && last.content.length > 0) {
      content = [{ type: "text", text: last.content }];
    }
    content.push(item);
    (last as { content: unknown }).content = content;
    return true;
  }
  messages.push({ role: "user", content: [item] });
  return true;
}

function callIDOf(event: EspawnToolEventLike): string {
  if (typeof event.id === "string" && event.id.trim().length > 0) return event.id.trim();
  const sessionID = typeof event.sessionID === "string" ? event.sessionID : "unknown";
  const messageID = typeof event.messageID === "string" ? event.messageID : "";
  return `call:${sessionID}:${messageID}`;
}

function reject(
  runtime: EspawnRuntime,
  outcome: EspawnBeforeOutcome,
): EspawnBeforeOutcome {
  runtime.registry = noteEspawnRejection(runtime.registry, outcome.error ?? "invalid_input");
  pushEvent(runtime, {
    kind: "rejected",
    reason: outcome.error ?? "invalid_input",
    ...(outcome.field ? { reason: `${outcome.error}:${outcome.field}` } : {}),
  });
  return outcome;
}

/**
 * Hook `execute.before` para a chamada nativa `subagent`.
 * Apenas `event.tool === "subagent"` é tratado; demais ferramentas são ignoradas.
 */
export function applyEspawnBefore(
  runtime: EspawnRuntime,
  event: EspawnToolEventLike,
  nowMs: number = Date.now(),
): EspawnBeforeOutcome {
  if (String(event.tool) !== "subagent") return { ok: true, skipped: true };
  const input = event.input;
  if (!isPlainObject(input)) {
    const outcome = reject(runtime, {
      ok: false,
      error: "invalid_input",
      rejection: formatEspawnRejection({ error: "invalid_input" }),
      details: { reason: "input_not_object" },
    });
    return outcome;
  }
  const targetProfile = extractCalledAgent(input);
  if (!targetProfile) {
    return reject(runtime, {
      ok: false,
      error: "invalid_profile",
      rejection: formatEspawnRejection({ error: "invalid_profile" }),
      field: "profile",
      details: { reason: "target_agent_missing" },
    });
  }
  const prompt = extractSubagentPrompt(input);
  if (prompt === undefined) {
    return reject(runtime, {
      ok: false,
      error: "invalid_input",
      rejection: formatEspawnRejection({ error: "invalid_input" }),
      details: { reason: "prompt_missing" },
    });
  }
  if (isRevisionSuperseded(runtime.registry, "", 0)) {
    // no-op: mantém o helper referenciado sem alterar semântica
  }
  const normalized = normalizeEspawnPrompt(prompt, {
    expectedProfile: targetProfile,
    nowMs,
    existing: runtime.registry,
  });
  if (!normalized.ok || !normalized.prompt || !normalized.contract) {
    const rejection = formatEspawnRejection({
      ...(normalized.error ? { error: normalized.error } : {}),
      ...(normalized.field ? { field: normalized.field } : {}),
    });
    return reject(runtime, {
      ok: false,
      ...(normalized.error ? { error: normalized.error } : {}),
      ...(normalized.field ? { field: normalized.field } : {}),
      rejection,
      ...(normalized.missingFields ? { missingFields: normalized.missingFields } : {}),
      ...(normalized.invalidFields ? { invalidFields: normalized.invalidFields } : {}),
      ...(normalized.details ? { details: normalized.details } : {}),
    });
  }
  const record = delegationRecordFromNormalized(normalized);
  if (!record) {
    return reject(runtime, {
      ok: false,
      error: "invalid_input",
      rejection: formatEspawnRejection({ error: "invalid_input" }),
    });
  }
  if (isRevisionSuperseded(runtime.registry, record.delegationId, record.revision)) {
    return reject(runtime, {
      ok: false,
      error: "revision_expired",
      field: "revision",
      rejection: formatEspawnRejection({ error: "revision_expired" }),
      details: { reason: "revision_superseded" },
    });
  }
  const registered = registerEspawnDelegation(runtime.registry, record);
  if (!registered.ok) {
    return reject(runtime, {
      ok: false,
      error: registered.error ?? "revision_expired",
      rejection: formatEspawnRejection({ error: registered.error ?? "revision_expired" }),
      details: { action: registered.action },
    });
  }
  runtime.registry = registered.registry;
  const parentSessionID = typeof event.sessionID === "string" ? event.sessionID : "";
  const callID = callIDOf(event);
  runtime.pendingCalls.set(callID, {
    callID,
    parentSessionID,
    delegationId: record.delegationId,
    revision: record.revision,
    attempt: record.attempt,
    profile: record.profile,
    marker: record.marker,
    manifestID: record.manifestID,
  });
  // Reescreve somente o prompt: contrato bruto removido, bloco dinâmico + marcador únicos.
  (event as { input?: unknown }).input = { ...input, prompt: normalized.prompt };
  pushEvent(runtime, {
    kind:
      registered.action === "resumed"
        ? "resumed"
        : registered.action === "revised"
          ? "revised"
          : "accepted",
    delegationId: record.delegationId,
    revision: record.revision,
    profile: record.profile,
    manifestID: record.manifestID,
    parentSessionID,
  });
  return {
    ok: true,
    delegationId: record.delegationId,
    revision: record.revision,
    attempt: record.attempt,
    profile: record.profile,
    marker: record.marker,
    manifestID: record.manifestID,
  };
}

/**
 * Hook `execute.after` para `subagent`: associa a sessão filha apenas quando a
 * chamada foi aceita no `execute.before` e terminou com sucesso.
 */
export function applyEspawnAfter(
  runtime: EspawnRuntime,
  event: EspawnToolEventLike,
): EspawnAfterOutcome {
  if (String(event.tool) !== "subagent") return { ok: true, bound: false, reason: "not_subagent" };
  const callID = callIDOf(event);
  const pending = runtime.pendingCalls.get(callID);
  if (!pending) return { ok: true, bound: false, reason: "no_pending_accepted_call" };
  if (String(event.status) !== "completed") {
    runtime.pendingCalls.delete(callID);
    return { ok: true, bound: false, reason: "status_not_completed" };
  }
  const childSessionID = extractChildSessionID(event.result);
  if (!childSessionID) {
    runtime.pendingCalls.delete(callID);
    return { ok: true, bound: false, reason: "child_session_missing" };
  }
  const binding = bindEspawnSession(runtime.registry, {
    parentSessionID: pending.parentSessionID,
    childSessionID,
    callID: pending.callID,
    delegationId: pending.delegationId,
    revision: pending.revision,
    attempt: pending.attempt,
    profile: pending.profile,
    manifestID: pending.manifestID,
  });
  if (!binding.ok) {
    runtime.registry = noteEspawnRejection(runtime.registry, binding.error ?? "bind_failed");
    pushEvent(runtime, {
      kind: "rejected",
      reason: binding.error ?? "bind_failed",
      delegationId: pending.delegationId,
      revision: pending.revision,
      parentSessionID: pending.parentSessionID,
    });
    runtime.pendingCalls.delete(callID);
    return { ok: false, bound: false, reason: binding.error ?? "bind_failed" };
  }
  runtime.registry = binding.registry;
  runtime.pendingCalls.delete(callID);
  if (binding.linked) {
    pushEvent(runtime, {
      kind: "delivered",
      delegationId: pending.delegationId,
      revision: pending.revision,
      profile: pending.profile,
      manifestID: pending.manifestID,
      parentSessionID: pending.parentSessionID,
      childSessionID,
    });
  }
  return {
    ok: true,
    bound: true,
    linked: binding.linked,
    childSessionID,
  };
}

/**
 * Preserva/reinjeta o bloco dinâmico da delegação vinculada à sessão filha,
 * de forma idempotente e sem duplicar. Nunca lança (não é gate de recusa).
 */
export function applyEspawnContext(
  runtime: EspawnRuntime,
  sessionID: string,
  target: EspawnTargetLike,
): EspawnContextOutcome {
  if (!sessionID) return { tracked: false, reinjected: false, conflict: false };
  const found = sessionEspawnDelegation(runtime.registry, sessionID);
  if (!found) return { tracked: false, reinjected: false, conflict: false };
  const record = found.record;
  const text = targetText(target);
  if (text.includes(record.marker)) {
    return { tracked: true, reinjected: false, conflict: false };
  }
  if (text.includes("ESPAWN_MARKER=")) {
    pushEvent(runtime, {
      kind: "conflict",
      reason: "other_spawn_marker_present",
      delegationId: record.delegationId,
      revision: record.revision,
      childSessionID: sessionID,
    });
    return { tracked: true, reinjected: false, conflict: true };
  }
  const composed = composeEspawnReinjection(record, text);
  if (composed.conflict || !composed.reinjected) {
    return { tracked: true, reinjected: false, conflict: composed.conflict };
  }
  if (!Array.isArray(target.messages)) {
    return { tracked: true, reinjected: false, conflict: false };
  }
  removeEspawnMarkedParts(target);
  const item = {
    type: "text",
    text: record.dynamicBlock,
    metadata: {
      espawnDynamic: true,
      delegationId: record.delegationId,
      revision: record.revision,
      manifestID: record.manifestID,
    },
  };
  const applied = appendEspawnItem(target, item);
  if (!applied) return { tracked: true, reinjected: false, conflict: false };
  const marked = markEspawnReinjection(runtime.registry, sessionID);
  runtime.registry = marked.registry;
  pushEvent(runtime, {
    kind: "reinjected",
    delegationId: record.delegationId,
    revision: record.revision,
    profile: record.profile,
    manifestID: record.manifestID,
    childSessionID: sessionID,
  });
  return { tracked: true, reinjected: true, conflict: false };
}

export function applyEspawnCompaction(
  runtime: EspawnRuntime,
  sessionID: string,
): { tracked: boolean } {
  const result = markEspawnCompaction(runtime.registry, sessionID);
  if (!result.tracked) return { tracked: false };
  runtime.registry = result.registry;
  const link = runtime.registry.sessions[sessionID];
  pushEvent(runtime, {
    kind: "compacted",
    ...(link
      ? {
          delegationId: link.delegationId,
          revision: link.revision,
          profile: link.profile,
          manifestID: link.manifestID,
        }
      : {}),
    childSessionID: sessionID,
  });
  return { tracked: true };
}

export function snapshotEspawnRuntime(runtime: EspawnRuntime): EspawnDiagnosticsSnapshot {
  const delegations = Object.values(runtime.registry.records)
    .map((record: EspawnDelegationRecord) => ({
      delegationId: record.delegationId,
      revision: record.revision,
      attempt: record.attempt,
      profile: record.profile,
      manifestID: record.manifestID,
      status: record.status,
    }))
    .sort((a, b) => `${a.delegationId}:${a.revision}`.localeCompare(`${b.delegationId}:${b.revision}`));
  const sessions = Object.values(runtime.registry.sessions)
    .map((link) => ({
      parentSessionID: link.parentSessionID,
      childSessionID: link.childSessionID,
      delegationId: link.delegationId,
      revision: link.revision,
      attempt: link.attempt,
      profile: link.profile,
      manifestID: link.manifestID,
    }))
    .sort((a, b) => a.childSessionID.localeCompare(b.childSessionID));
  return {
    counters: {
      ...runtime.registry.counters,
      rejectedByReason: { ...runtime.registry.counters.rejectedByReason },
    },
    delegations,
    sessions,
    pendingCalls: runtime.pendingCalls.size,
    events: runtime.events.map((event) => ({ ...event })),
  };
}

export function emptyEspawnDiagnosticsSnapshot(): EspawnDiagnosticsSnapshot {
  return {
    counters: emptyEspawnCounters(),
    delegations: [],
    sessions: [],
    pendingCalls: 0,
    events: [],
  };
}
