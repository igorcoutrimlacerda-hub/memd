/** Log append-only de eventos cognitivos com hash chain determinística (sha256). */
import type { SqlParam, Store } from "../db.ts";
import { now, randomId, sha256 } from "../util.ts";
import type { CognitiveEventRow } from "./types.ts";

/** JSON canônico: chaves de objetos ordenadas recursivamente; sem espaços. */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "boolean") return value ? "true" : "false";
  if (type === "number") {
    if (!Number.isFinite(value as number)) return "null";
    return JSON.stringify(value);
  }
  if (type === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    const parts = value.map((item) => {
      if (item === undefined || typeof item === "function" || typeof item === "symbol") return "null";
      return canonicalJson(item);
    });
    return `[${parts.join(",")}]`;
  }
  if (type === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined && typeof record[key] !== "function" && typeof record[key] !== "symbol")
      .sort();
    const parts = keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${parts.join(",")}}`;
  }
  return "null";
}

export function sha256Canonical(value: unknown): string {
  return sha256(canonicalJson(value));
}

export interface CognitiveEventInput {
  projectID: string;
  missionID?: string | null;
  cycleID?: string | null;
  type: string;
  actor?: string | null;
  payload?: unknown;
}

export interface CognitiveEventFilters {
  projectID?: string;
  missionID?: string;
  cycleID?: string;
  type?: string;
  afterSeq?: number;
  limit?: number;
}

interface HashableEventFields {
  id: string;
  project_id: string;
  mission_id: string | null;
  cycle_id: string | null;
  type: string;
  actor: string | null;
  payload_json: string | null;
  prev_hash: string;
  created_at: number;
}

export function hashCognitiveEvent(fields: HashableEventFields): string {
  return sha256Canonical({
    id: fields.id,
    project_id: fields.project_id,
    mission_id: fields.mission_id,
    cycle_id: fields.cycle_id,
    type: fields.type,
    actor: fields.actor,
    payload_json: fields.payload_json,
    prev_hash: fields.prev_hash,
    created_at: fields.created_at,
  });
}

/**
 * Anexa um evento imutável. `prev_hash` é o hash do último evento por seq global
 * (ou "genesis" no primeiro). A inserção e leitura do último hash ocorrem na mesma transação.
 */
export function appendCognitiveEvent(store: Store, input: CognitiveEventInput): CognitiveEventRow {
  return store.tx(() => {
    const prev = store.get<{ hash: string }>("SELECT hash FROM cognitive_events ORDER BY seq DESC LIMIT 1");
    const prevHash = prev?.hash ?? "genesis";
    const id = randomId("cev");
    const ts = now();
    const missionID = input.missionID ?? null;
    const cycleID = input.cycleID ?? null;
    const actor = input.actor ?? null;
    const payloadJSON = canonicalJson(input.payload === undefined ? null : input.payload);
    const hash = hashCognitiveEvent({
      id,
      project_id: input.projectID,
      mission_id: missionID,
      cycle_id: cycleID,
      type: input.type,
      actor,
      payload_json: payloadJSON,
      prev_hash: prevHash,
      created_at: ts,
    });
    const result = store.run(
      `INSERT INTO cognitive_events(id, project_id, mission_id, cycle_id, type, actor, payload_json, prev_hash, hash, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, input.projectID, missionID, cycleID, input.type, actor, payloadJSON, prevHash, hash, ts],
    );
    return {
      seq: Number(result.lastInsertRowid),
      id,
      project_id: input.projectID,
      mission_id: missionID,
      cycle_id: cycleID,
      type: input.type,
      actor,
      payload_json: payloadJSON,
      prev_hash: prevHash,
      hash,
      created_at: ts,
    };
  });
}

/** Lista eventos em ordem crescente de seq (append-only). */
export function listCognitiveEvents(store: Store, filters: CognitiveEventFilters = {}): CognitiveEventRow[] {
  const where: string[] = [];
  const params: SqlParam[] = [];
  if (filters.projectID !== undefined) {
    where.push("project_id = ?");
    params.push(filters.projectID);
  }
  if (filters.missionID !== undefined) {
    where.push("mission_id = ?");
    params.push(filters.missionID);
  }
  if (filters.cycleID !== undefined) {
    where.push("cycle_id = ?");
    params.push(filters.cycleID);
  }
  if (filters.type !== undefined) {
    where.push("type = ?");
    params.push(filters.type);
  }
  if (filters.afterSeq !== undefined) {
    where.push("seq > ?");
    params.push(filters.afterSeq);
  }
  let sql = "SELECT * FROM cognitive_events";
  if (where.length > 0) sql += ` WHERE ${where.join(" AND ")}`;
  sql += " ORDER BY seq ASC";
  if (filters.limit !== undefined) {
    sql += " LIMIT ?";
    params.push(filters.limit);
  }
  return store.all<CognitiveEventRow>(sql, params);
}

export interface CognitiveEventChainResult {
  ok: boolean;
  checked: number;
  brokenAtSeq?: number;
  reason?: string;
}

/** Recalcula a hash chain de todos os eventos e reporta a primeira quebra. */
export function verifyCognitiveEventChain(store: Store): CognitiveEventChainResult {
  const rows = store.all<CognitiveEventRow>("SELECT * FROM cognitive_events ORDER BY seq ASC");
  let prevHash = "genesis";
  let checked = 0;
  for (const row of rows) {
    checked += 1;
    if ((row.prev_hash ?? "") !== prevHash) {
      return {
        ok: false,
        checked,
        brokenAtSeq: row.seq,
        reason: `prev_hash divergente em seq ${row.seq}`,
      };
    }
    const expected = hashCognitiveEvent({
      id: row.id,
      project_id: row.project_id,
      mission_id: row.mission_id,
      cycle_id: row.cycle_id,
      type: row.type,
      actor: row.actor,
      payload_json: row.payload_json,
      prev_hash: prevHash,
      created_at: row.created_at,
    });
    if (row.hash !== expected) {
      return {
        ok: false,
        checked,
        brokenAtSeq: row.seq,
        reason: `hash divergente em seq ${row.seq}`,
      };
    }
    prevHash = row.hash;
  }
  return { ok: true, checked };
}
