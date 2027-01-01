import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "../config.ts";
import type { NoteRow, SlotRow, Store } from "../db.ts";
import { invalidateStable } from "./projects.ts";
import { recordLedgerEvent } from "../ledger-events.ts";
import { ensureDir, norm, normalizeWs, now, randomId, sha1 } from "../util.ts";

export const SUPPRESSION_MARKER_FILE = "suppression-markers.jsonl";
export const REDACTED_MARKER = "[removido]";
export const SUPPRESSION_JOURNAL_VERSION = 1;
export const SUPPRESSION_JOURNAL_EXPECTED_KEY = "suppression_journal_expected";
export const SUPPRESSION_JOURNAL_SEQ_KEY = "suppression_journal_seq";
export const SUPPRESSION_JOURNAL_UNCERTAIN_KEY = "suppression_journal_uncertain";
export const SUPPRESSION_JOURNAL_ERROR_KEY = "suppression_journal_last_error";

export type SuppressionOp = "suppress" | "unsuppress";

export interface SuppressionEvent {
  v: number;
  event_id: string;
  journal_seq: number;
  op: SuppressionOp;
  action: SuppressionOp;
  project_id: string;
  statement_hash: string;
  note_id: string | null;
  scope: string;
  fingerprint: string[];
  ts: number;
}

export interface SuppressionEventInput {
  projectID: string;
  statementHash: string;
  op: SuppressionOp;
  noteID?: string | null;
  scope?: string;
  fingerprint?: string[];
}

export interface SuppressionOutboxRow {
  event_id: string;
  journal_seq: number;
  project_id: string;
  statement_hash: string;
  op: SuppressionOp;
  note_id: string | null;
  scope: string;
  fingerprint_json: string;
  created_at: number;
  ack_at: number | null;
}

export interface SuppressionJournalRead {
  exists: boolean;
  events: SuppressionEvent[];
  corruptLines: number;
  truncatedTail: boolean;
  missingTrailingNewline: boolean;
  duplicateIds: number;
  outOfOrder: boolean;
  readable: boolean;
  maxSeq: number;
}

export interface SuppressionSyncResult {
  changed: number;
  imported: number;
  events: number;
  uncertain: boolean;
  corruptLines: number;
  truncatedTail: boolean;
  maxSeq: number;
}

export interface SuppressionFlushResult {
  flushed: number;
  pending: number;
  repaired: boolean;
  error?: string;
  journalEvents: number;
}

export function statementHash(statement: string): string {
  return sha1(normalizeWs(statement).toLowerCase());
}

function fingerprintTokens(text: string): string[] {
  return norm(normalizeWs(text))
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2);
}

function shingleHashes(tokens: string[]): string[] {
  const out = new Set<string>();
  for (let n = 2; n <= 3; n++) {
    for (let i = 0; i + n <= tokens.length; i++) {
      out.add(sha1(tokens.slice(i, i + n).join(" ")));
    }
  }
  return [...out];
}

/**
 * Impressão digital não reversível: hash do statement normalizado + hashes de
 * shingles (2–3 palavras) normalizados. Nunca contém texto original.
 */
export function statementFingerprint(statement: string): string[] {
  const trimmed = normalizeWs(statement);
  if (!trimmed) return [];
  const tokens = fingerprintTokens(trimmed);
  const hashes = new Set<string>([statementHash(trimmed), ...shingleHashes(tokens)]);
  return [...hashes];
}

function parseFingerprint(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === "string" && item.length > 0);
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    // fingerprint inválido é tratado como vazio
  }
  return [];
}

export function suppressionMarkerPath(config: Config): string {
  const base = config.db && config.db !== ":memory:" ? dirname(config.db) : dirname(config.tokenFile);
  return join(base, SUPPRESSION_MARKER_FILE);
}

export function inTransaction(store: Store): boolean {
  return Boolean((store.db as unknown as { inTransaction?: boolean }).inTransaction);
}

function compareEvents(a: SuppressionEvent, b: SuppressionEvent): number {
  if (a.journal_seq !== b.journal_seq) return a.journal_seq - b.journal_seq;
  if (a.ts !== b.ts) return a.ts - b.ts;
  return a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0;
}

function buildEventID(seq: number, input: SuppressionEventInput): string {
  const digest = sha1(`${seq}|${input.op}|${input.projectID}|${input.statementHash}`).slice(0, 16);
  return `evt_${seq}_${digest}`;
}

function rowToEvent(row: SuppressionOutboxRow): SuppressionEvent {
  return {
    v: SUPPRESSION_JOURNAL_VERSION,
    event_id: row.event_id,
    journal_seq: row.journal_seq,
    op: row.op,
    action: row.op,
    project_id: row.project_id,
    statement_hash: row.statement_hash,
    note_id: row.note_id ?? null,
    scope: row.scope || "projeto",
    fingerprint: parseFingerprint(row.fingerprint_json),
    ts: row.created_at,
  };
}

function outboxRows(store: Store): SuppressionOutboxRow[] {
  return store.all<SuppressionOutboxRow>(
    "SELECT * FROM suppression_outbox ORDER BY journal_seq ASC, created_at ASC, event_id ASC",
  );
}

/**
 * Leitura tolerante do journal hash-only (JSONL versionado).
 * - linha final truncada/JSON incompleto é ignorada (prefixo válido preservado);
 * - linhas inválidas no meio são contabilizadas em corruptLines;
 * - duplicatas por event_id são deduplicadas;
 * - eventos são ordenados deterministicamente por (journal_seq, ts, event_id).
 */
export function readSuppressionJournal(config: Config, journalPath?: string): SuppressionJournalRead {
  const file = journalPath ?? suppressionMarkerPath(config);
  const empty: SuppressionJournalRead = {
    exists: false,
    events: [],
    corruptLines: 0,
    truncatedTail: false,
    missingTrailingNewline: false,
    duplicateIds: 0,
    outOfOrder: false,
    readable: true,
    maxSeq: 0,
  };
  if (!existsSync(file)) return empty;
  let raw = "";
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return { ...empty, exists: true, corruptLines: 1, readable: false };
  }
  const endsWithNewline = raw.endsWith("\n");
  const parts = raw.split("\n");
  const nonEmpty: Array<{ text: string; index: number }> = [];
  for (let i = 0; i < parts.length; i++) {
    const text = parts[i] ?? "";
    if (!text.trim()) continue;
    nonEmpty.push({ text, index: i });
  }
  let corruptLines = 0;
  let truncatedTail = false;
  let missingTrailingNewline = false;
  const rawEvents: Array<{ seq?: number; event: SuppressionEvent }> = [];
  for (let i = 0; i < nonEmpty.length; i++) {
    const candidate = nonEmpty[i]!;
    const isLast = i === nonEmpty.length - 1;
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(candidate.text) as unknown;
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("nao_objeto");
      parsed = value as Record<string, unknown>;
    } catch {
      if (isLast) truncatedTail = true;
      else corruptLines++;
      continue;
    }
    const projectID = typeof parsed.project_id === "string" ? parsed.project_id : "";
    const hash = typeof parsed.statement_hash === "string" ? parsed.statement_hash : "";
    const rawOp = typeof parsed.op === "string" ? parsed.op : typeof parsed.action === "string" ? parsed.action : "";
    const op = rawOp === "suppress" || rawOp === "unsuppress" ? (rawOp as SuppressionOp) : null;
    if (!projectID || !hash || !op) {
      if (isLast) truncatedTail = true;
      else corruptLines++;
      continue;
    }
    const ts =
      typeof parsed.ts === "number" && Number.isFinite(parsed.ts)
        ? parsed.ts
        : typeof parsed.created_at === "number" && Number.isFinite(parsed.created_at)
          ? parsed.created_at
          : 0;
    const hasSeq = typeof parsed.journal_seq === "number" && Number.isFinite(parsed.journal_seq);
    const seq = hasSeq ? Number(parsed.journal_seq) : undefined;
    const providedID = typeof parsed.event_id === "string" && parsed.event_id ? parsed.event_id : "";
    const eventID =
      providedID || `evt_legacy_${sha1(`${op}|${projectID}|${hash}|${ts}|${candidate.index}`).slice(0, 16)}`;
    const noteID = typeof parsed.note_id === "string" && parsed.note_id ? parsed.note_id : null;
    const scope = typeof parsed.scope === "string" && parsed.scope ? parsed.scope : "projeto";
    const v = typeof parsed.v === "number" ? parsed.v : 0;
    const fingerprint = parseFingerprint(parsed.fingerprint);
    rawEvents.push({
      seq,
      event: {
        v,
        event_id: eventID,
        journal_seq: seq ?? 0,
        op,
        action: op,
        project_id: projectID,
        statement_hash: hash,
        note_id: noteID,
        scope,
        fingerprint,
        ts,
      },
    });
  }
  // Sequência para entradas legadas sem journal_seq: após o maior seq explícito, em ordem de arquivo.
  let maxProvided = 0;
  for (const item of rawEvents) {
    if (item.seq !== undefined && item.seq > maxProvided) maxProvided = item.seq;
  }
  let legacySeq = maxProvided;
  for (const item of rawEvents) {
    if (item.seq === undefined) {
      legacySeq++;
      item.event.journal_seq = legacySeq;
    }
  }
  let duplicateIds = 0;
  const seen = new Set<string>();
  const events: SuppressionEvent[] = [];
  for (const item of rawEvents) {
    if (seen.has(item.event.event_id)) {
      duplicateIds++;
      continue;
    }
    seen.add(item.event.event_id);
    events.push(item.event);
  }
  let outOfOrder = false;
  let prevSeq = -Infinity;
  for (const event of events) {
    if (event.journal_seq < prevSeq) {
      outOfOrder = true;
      break;
    }
    prevSeq = event.journal_seq;
  }
  events.sort(compareEvents);
  let maxSeq = 0;
  for (const event of events) if (event.journal_seq > maxSeq) maxSeq = event.journal_seq;
  if (!endsWithNewline && nonEmpty.length > 0 && !truncatedTail) missingTrailingNewline = true;
  return {
    exists: true,
    events,
    corruptLines,
    truncatedTail,
    missingTrailingNewline,
    duplicateIds,
    outOfOrder,
    readable: corruptLines === 0,
    maxSeq,
  };
}

/** Estado efetivo do journal: último evento vence por (project_id, statement_hash). */
export function effectiveSuppressionState(events: SuppressionEvent[]): Map<string, SuppressionEvent> {
  const state = new Map<string, SuppressionEvent>();
  const sorted = [...events].sort(compareEvents);
  for (const event of sorted) state.set(`${event.project_id}|${event.statement_hash}`, event);
  return state;
}

export function readSuppressionSidecar(
  config: Config,
): Map<string, { active: boolean; scope: string; noteID: string | null; ts: number }> {
  const journal = readSuppressionJournal(config);
  const effective = effectiveSuppressionState(journal.events);
  const state = new Map<string, { active: boolean; scope: string; noteID: string | null; ts: number }>();
  for (const [key, event] of effective) {
    state.set(key, {
      active: event.op === "suppress",
      scope: event.scope,
      noteID: event.note_id,
      ts: event.ts,
    });
  }
  return state;
}

function insertOutboxEvent(store: Store, input: SuppressionEventInput, seq: number): SuppressionEvent {
  const ts = now();
  const fingerprint = input.fingerprint ?? [];
  const fingerprintJson = JSON.stringify(fingerprint);
  let nextSeq = seq;
  let eventID = buildEventID(nextSeq, input);
  for (let attempt = 0; attempt < 12; attempt++) {
    const res = store.run(
      `INSERT OR IGNORE INTO suppression_outbox(event_id, journal_seq, project_id, statement_hash, op, note_id, scope, fingerprint_json, created_at, ack_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      [
        eventID,
        nextSeq,
        input.projectID,
        input.statementHash,
        input.op,
        input.noteID ?? null,
        input.scope ?? "projeto",
        fingerprintJson,
        ts,
      ],
    );
    if (res.changes > 0) {
      store.metaSet(SUPPRESSION_JOURNAL_SEQ_KEY, String(nextSeq));
      store.metaSet(SUPPRESSION_JOURNAL_EXPECTED_KEY, "1");
      return {
        v: SUPPRESSION_JOURNAL_VERSION,
        event_id: eventID,
        journal_seq: nextSeq,
        op: input.op,
        action: input.op,
        project_id: input.projectID,
        statement_hash: input.statementHash,
        note_id: input.noteID ?? null,
        scope: input.scope ?? "projeto",
        fingerprint,
        ts,
      };
    }
    nextSeq++;
    eventID = buildEventID(nextSeq, input);
  }
  const fallbackID = `evt_${nextSeq}_${sha1(`${nextSeq}|${input.op}|${input.projectID}|${input.statementHash}|${ts}`).slice(0, 16)}`;
  store.run(
    `INSERT OR IGNORE INTO suppression_outbox(event_id, journal_seq, project_id, statement_hash, op, note_id, scope, fingerprint_json, created_at, ack_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    [
      fallbackID,
      nextSeq,
      input.projectID,
      input.statementHash,
      input.op,
      input.noteID ?? null,
      input.scope ?? "projeto",
      fingerprintJson,
      ts,
    ],
  );
  store.metaSet(SUPPRESSION_JOURNAL_SEQ_KEY, String(nextSeq));
  store.metaSet(SUPPRESSION_JOURNAL_EXPECTED_KEY, "1");
  return {
    v: SUPPRESSION_JOURNAL_VERSION,
    event_id: fallbackID,
    journal_seq: nextSeq,
    op: input.op,
    action: input.op,
    project_id: input.projectID,
    statement_hash: input.statementHash,
    note_id: input.noteID ?? null,
    scope: input.scope ?? "projeto",
    fingerprint,
    ts,
  };
}

function observedMaxSeq(store: Store, config?: Config): number {
  let max = Number(store.metaGet(SUPPRESSION_JOURNAL_SEQ_KEY) ?? 0) || 0;
  const row = store.get<{ m: number | null }>("SELECT MAX(journal_seq) AS m FROM suppression_outbox");
  if (row?.m && row.m > max) max = row.m;
  if (config) {
    const journal = readSuppressionJournal(config);
    if (journal.maxSeq > max) max = journal.maxSeq;
  }
  return max;
}

/**
 * Registra evento de supressão no outbox transacional (SQLite), na mesma transação
 * que altera forgotten_notes/nota. Nunca escreve no sidecar aqui.
 */
export function enqueueSuppressionEvent(
  store: Store,
  input: SuppressionEventInput,
  config?: Config,
): SuppressionEvent {
  const seq = observedMaxSeq(store, config) + 1;
  return insertOutboxEvent(store, input, seq);
}

/** Último op conhecido no outbox para (projeto, hash), se houver. */
export function latestSuppressionOp(store: Store, projectID: string, hash: string): SuppressionOp | null {
  const row = store.get<{ op: SuppressionOp }>(
    `SELECT op FROM suppression_outbox
      WHERE project_id = ? AND statement_hash = ?
      ORDER BY journal_seq DESC, created_at DESC, event_id DESC LIMIT 1`,
    [projectID, hash],
  );
  return row?.op ?? null;
}

/** Remove marcador do projeto e registra `unsuppress` no outbox (relearn explícito). */
export function releaseSuppressionMarker(
  store: Store,
  input: { projectID: string; statementHash: string; noteID?: string | null; scope?: string },
  config?: Config,
): number {
  const changes = store.run(
    "DELETE FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?",
    [input.projectID, input.statementHash],
  ).changes;
  if (changes > 0) {
    enqueueSuppressionEvent(
      store,
      {
        projectID: input.projectID,
        statementHash: input.statementHash,
        op: "unsuppress",
        noteID: input.noteID ?? null,
        scope: input.scope ?? "projeto",
      },
      config,
    );
  }
  return changes;
}

function setUncertainty(store: Store, uncertain: boolean): void {
  if (uncertain) {
    store.metaSet(SUPPRESSION_JOURNAL_UNCERTAIN_KEY, "1");
    for (const project of store.all<{ id: string }>("SELECT id FROM projects")) {
      store.metaSet(`suppression_uncertain:${project.id}`, "1");
    }
  } else {
    store.metaSet(SUPPRESSION_JOURNAL_UNCERTAIN_KEY, "0");
    for (const row of store.all<{ key: string }>("SELECT key FROM meta WHERE key LIKE 'suppression_uncertain:%'")) {
      store.run("DELETE FROM meta WHERE key = ?", [row.key]);
    }
  }
}

export function isSuppressionUncertain(store: Store, projectID?: string): boolean {
  if (store.metaGet(SUPPRESSION_JOURNAL_UNCERTAIN_KEY) === "1") return true;
  if (projectID && store.metaGet(`suppression_uncertain:${projectID}`) === "1") return true;
  return false;
}

/**
 * Funde DB + outbox + journal de forma idempotente e convergente:
 * - importa eventos válidos do journal para o outbox (ack);
 * - garante que todo marcador legado no DB tenha evento de outbox;
 * - aplica o estado efetivo (último evento vence) em forgotten_notes;
 * - sinaliza incerteza quando o journal era esperado e não há como reconstruí-lo.
 */
export function syncSuppressionJournal(store: Store, config: Config): SuppressionSyncResult {
  const journal = readSuppressionJournal(config);
  const beforeOutbox = outboxRows(store);
  const markerRowsBefore = store.all<{ project_id: string; statement_hash: string }>(
    "SELECT project_id, statement_hash FROM forgotten_notes",
  );
  const expected = store.metaGet(SUPPRESSION_JOURNAL_EXPECTED_KEY) === "1";
  let uncertain = false;
  if (!journal.exists && expected && beforeOutbox.length === 0 && markerRowsBefore.length === 0) uncertain = true;
  if (journal.exists && journal.corruptLines > 0 && beforeOutbox.length === 0) uncertain = true;
  const maxObserved = Math.max(
    Number(store.metaGet(SUPPRESSION_JOURNAL_SEQ_KEY) ?? 0) || 0,
    journal.maxSeq,
    ...beforeOutbox.map((row) => row.journal_seq),
  );
  let changed = 0;
  let imported = 0;
  const run = () => {
    const existingIDs = new Set(outboxRows(store).map((row) => row.event_id));
    for (const event of journal.events) {
      if (existingIDs.has(event.event_id)) continue;
      store.run(
        `INSERT OR IGNORE INTO suppression_outbox(event_id, journal_seq, project_id, statement_hash, op, note_id, scope, fingerprint_json, created_at, ack_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          event.event_id,
          event.journal_seq,
          event.project_id,
          event.statement_hash,
          event.op,
          event.note_id,
          event.scope,
          JSON.stringify(event.fingerprint ?? []),
          event.ts,
          now(),
        ],
      );
      existingIDs.add(event.event_id);
      imported++;
    }
    const rows = outboxRows(store);
    const effective = effectiveSuppressionState(rows.map(rowToEvent));
    const ts = now();
    for (const [key, event] of effective) {
      const sep = key.indexOf("|");
      const projectID = key.slice(0, sep);
      const hash = key.slice(sep + 1);
      if (event.op === "suppress") {
        const existing = store.get<{ project_id: string; fingerprint_json: string | null }>(
          "SELECT project_id, fingerprint_json FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?",
          [projectID, hash],
        );
        if (!existing) {
          store.run(
            `INSERT INTO forgotten_notes(project_id, statement_hash, statement, content_retained, fingerprint_json, scope, source_note_id, created_at, updated_at)
             VALUES(?, ?, '', 0, ?, ?, ?, ?, ?)`,
            [projectID, hash, JSON.stringify(event.fingerprint ?? []), event.scope, event.note_id, ts, ts],
          );
          changed++;
        } else if ((event.fingerprint?.length ?? 0) > 0 && parseFingerprint(existing.fingerprint_json).length === 0) {
          store.run(
            "UPDATE forgotten_notes SET fingerprint_json = ?, statement = '', content_retained = 0, updated_at = ? WHERE project_id = ? AND statement_hash = ?",
            [JSON.stringify(event.fingerprint), ts, projectID, hash],
          );
          changed++;
        }
      } else {
        const res = store.run(
          "DELETE FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?",
          [projectID, hash],
        );
        changed += res.changes;
      }
    }
    const keysWithEvent = new Set(effective.keys());
    const remainingMarkers = store.all<{
      project_id: string;
      statement_hash: string;
      statement: string;
      fingerprint_json: string | null;
      scope: string;
      source_note_id: string | null;
    }>("SELECT project_id, statement_hash, statement, fingerprint_json, scope, source_note_id FROM forgotten_notes");
    let seq = Math.max(maxObserved, Number(store.metaGet(SUPPRESSION_JOURNAL_SEQ_KEY) ?? 0) || 0);
    for (const row of remainingMarkers) {
      const key = `${row.project_id}|${row.statement_hash}`;
      if (keysWithEvent.has(key)) continue;
      let fingerprint = parseFingerprint(row.fingerprint_json);
      if (fingerprint.length === 0 && row.statement) {
        fingerprint = statementFingerprint(row.statement);
        store.run(
          "UPDATE forgotten_notes SET fingerprint_json = ? WHERE project_id = ? AND statement_hash = ?",
          [JSON.stringify(fingerprint), row.project_id, row.statement_hash],
        );
      }
      const inserted = insertOutboxEvent(
        store,
        {
          projectID: row.project_id,
          statementHash: row.statement_hash,
          op: "suppress",
          noteID: row.source_note_id,
          scope: row.scope || "projeto",
          fingerprint,
        },
        seq + 1,
      );
      seq = Math.max(seq, inserted.journal_seq);
      keysWithEvent.add(key);
      imported++;
    }
    if (remainingMarkers.length > 0 || outboxRows(store).length > 0) {
      store.metaSet(SUPPRESSION_JOURNAL_EXPECTED_KEY, "1");
    }
    store.metaSet(SUPPRESSION_JOURNAL_SEQ_KEY, String(Math.max(seq, maxObserved, journal.maxSeq)));
  };
  if (inTransaction(store)) run();
  else store.tx(run);
  setUncertainty(store, uncertain);
  return {
    changed,
    imported,
    events: outboxRows(store).length,
    uncertain,
    corruptLines: journal.corruptLines,
    truncatedTail: journal.truncatedTail,
    maxSeq: Math.max(maxObserved, journal.maxSeq),
  };
}

/** Importa sidecar journal para forgotten_notes (compatibilidade). */
export function syncSuppressionMarkers(store: Store, config: Config): number {
  return syncSuppressionJournal(store, config).changed;
}

function writeSidecarAtomic(file: string, bytes: string): void {
  const dir = dirname(file);
  ensureDir(dir);
  const tmp = `${file}.${process.pid}.${randomId("tmp")}`;
  try {
    const fd = openSync(tmp, "w", 0o600);
    try {
      if (bytes.length > 0) writeSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
    try {
      const dirFd = openSync(dir, "r");
      try {
        fsyncSync(dirFd);
      } finally {
        closeSync(dirFd);
      }
    } catch {
      // fsync do diretório é best-effort
    }
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
    throw error;
  }
}

function ensureMarkerOutboxEvents(store: Store, sidecarEvents: SuppressionEvent[]): void {
  const rows = outboxRows(store);
  const keys = new Set<string>();
  for (const row of rows) keys.add(`${row.project_id}|${row.statement_hash}`);
  for (const event of sidecarEvents) keys.add(`${event.project_id}|${event.statement_hash}`);
  let seq = Math.max(
    Number(store.metaGet(SUPPRESSION_JOURNAL_SEQ_KEY) ?? 0) || 0,
    ...rows.map((row) => row.journal_seq),
    ...sidecarEvents.map((event) => event.journal_seq),
  );
  const markers = store.all<{
    project_id: string;
    statement_hash: string;
    statement: string;
    fingerprint_json: string | null;
    scope: string;
    source_note_id: string | null;
  }>("SELECT project_id, statement_hash, statement, fingerprint_json, scope, source_note_id FROM forgotten_notes");
  for (const marker of markers) {
    const key = `${marker.project_id}|${marker.statement_hash}`;
    if (keys.has(key)) continue;
    let fingerprint = parseFingerprint(marker.fingerprint_json);
    if (fingerprint.length === 0 && marker.statement) {
      fingerprint = statementFingerprint(marker.statement);
      store.run(
        "UPDATE forgotten_notes SET fingerprint_json = ? WHERE project_id = ? AND statement_hash = ?",
        [JSON.stringify(fingerprint), marker.project_id, marker.statement_hash],
      );
    }
    const inserted = insertOutboxEvent(
      store,
      {
        projectID: marker.project_id,
        statementHash: marker.statement_hash,
        op: "suppress",
        noteID: marker.source_note_id,
        scope: marker.scope || "projeto",
        fingerprint,
      },
      seq + 1,
    );
    seq = Math.max(seq, inserted.journal_seq);
    keys.add(key);
  }
}

/**
 * Grava eventos pendentes do outbox no sidecar hash-only em ordem determinística,
 * com escrita atômica (tmp + fsync + rename) e reparo de linha parcial/duplicada/fora de ordem.
 * Marca ack_at somente após gravação válida; falha de I/O mantém pendente para retry/boot.
 */
export function flushSuppressionOutbox(store: Store, config: Config): SuppressionFlushResult {
  if (inTransaction(store)) {
    const pending = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM suppression_outbox WHERE ack_at IS NULL")?.n ?? 0;
    return { flushed: 0, pending, repaired: false, journalEvents: 0 };
  }
  try {
    const initialJournal = readSuppressionJournal(config);
    ensureMarkerOutboxEvents(store, initialJournal.events);
    const journal = readSuppressionJournal(config);
    const rows = outboxRows(store);
    const pendingRows = rows.filter((row) => row.ack_at === null);
    const merged = new Map<string, SuppressionEvent>();
    for (const row of rows) merged.set(row.event_id, rowToEvent(row));
    for (const event of journal.events) if (!merged.has(event.event_id)) merged.set(event.event_id, event);
    const events = [...merged.values()].sort(compareEvents);
    if (events.length === 0 && !journal.exists) {
      return { flushed: 0, pending: 0, repaired: false, journalEvents: 0 };
    }
    const canonical = events
      .map((event) =>
        JSON.stringify({
          v: SUPPRESSION_JOURNAL_VERSION,
          event_id: event.event_id,
          journal_seq: event.journal_seq,
          op: event.op,
          action: event.op,
          project_id: event.project_id,
          statement_hash: event.statement_hash,
          note_id: event.note_id,
          scope: event.scope,
          fingerprint: event.fingerprint ?? [],
          ts: event.ts,
        }),
      )
      .join("\n");
    const bytes = events.length > 0 ? `${canonical}\n` : "";
    const needsRepair =
      (!journal.exists && events.length > 0) ||
      (journal.exists &&
        (journal.corruptLines > 0 ||
          journal.truncatedTail ||
          journal.missingTrailingNewline ||
          journal.duplicateIds > 0 ||
          journal.outOfOrder));
    if (pendingRows.length === 0 && !needsRepair) {
      return { flushed: 0, pending: 0, repaired: false, journalEvents: journal.events.length };
    }
    writeSidecarAtomic(suppressionMarkerPath(config), bytes);
    if (pendingRows.length > 0) {
      const ackTs = now();
      store.tx(() => {
        for (const row of pendingRows) {
          store.run("UPDATE suppression_outbox SET ack_at = ? WHERE event_id = ? AND ack_at IS NULL", [
            ackTs,
            row.event_id,
          ]);
        }
      });
    }
    store.metaSet(SUPPRESSION_JOURNAL_ERROR_KEY, "");
    return {
      flushed: pendingRows.length,
      pending: 0,
      repaired: needsRepair,
      journalEvents: events.length,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const sanitized = message.slice(0, 160).replace(/\s+/g, " ") || "io_error";
    try {
      store.metaSet(SUPPRESSION_JOURNAL_ERROR_KEY, sanitized);
    } catch {
      // ignore
    }
    const pending = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM suppression_outbox WHERE ack_at IS NULL")?.n ?? 0;
    return { flushed: 0, pending, repaired: false, error: sanitized, journalEvents: 0 };
  }
}

export function isStatementSuppressed(store: Store, projectID: string, statement: string): boolean {
  const hash = statementHash(statement);
  return Boolean(
    store.get<{ n: number }>(
      "SELECT 1 AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?",
      [projectID, hash],
    ),
  );
}

export function suppressionHashesForProject(
  store: Store,
  projectID: string,
): Array<{ hash: string; statement: string; fingerprint: string[] }> {
  return store
    .all<{ statement_hash: string; statement: string; fingerprint_json?: string | null }>(
      "SELECT statement_hash, statement, fingerprint_json FROM forgotten_notes WHERE project_id = ?",
      [projectID],
    )
    .map((row) => {
      const statement = row.statement ?? "";
      const stored = parseFingerprint(row.fingerprint_json);
      const fingerprint = stored.length > 0 ? stored : statement ? statementFingerprint(statement) : [];
      return { hash: row.statement_hash, statement, fingerprint };
    });
}

function replaceLiteral(text: string, statement: string): { text: string; changed: boolean } {
  const trimmed = statement.trim();
  if (!trimmed) return { text, changed: false };
  let next = text;
  let changed = false;
  if (next.includes(trimmed)) {
    next = next.split(trimmed).join(REDACTED_MARKER);
    changed = true;
  }
  const normalized = normalizeWs(trimmed);
  if (normalized && normalized !== trimmed && next.includes(normalized)) {
    next = next.split(normalized).join(REDACTED_MARKER);
    changed = true;
  }
  return { text: next, changed };
}

export function redactTextWithStatements(text: string, statements: string[]): { text: string; changed: boolean } {
  let next = text;
  let changed = false;
  const sorted = [...statements].filter(Boolean).sort((a, b) => b.length - a.length);
  for (const statement of sorted) {
    const result = replaceLiteral(next, statement);
    next = result.text;
    changed = changed || result.changed;
  }
  return { text: next, changed };
}

function redactJsonDeep(value: unknown, statements: string[]): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    const result = redactTextWithStatements(value, statements);
    return { value: result.text, changed: result.changed };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      const res = redactJsonDeep(item, statements);
      changed = changed || res.changed;
      return res.value;
    });
    return { value: changed ? mapped : value, changed };
  }
  if (value && typeof value === "object") {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const res = redactJsonDeep(item, statements);
      changed = changed || res.changed;
      out[key] = res.value;
    }
    return { value: changed ? out : value, changed };
  }
  return { value, changed: false };
}

export function redactPayloadStatements(raw: string | null | undefined, statements: string[]): { value: string; changed: boolean } {
  if (!raw) return { value: raw ?? "", changed: false };
  try {
    const parsed = JSON.parse(raw) as unknown;
    const res = redactJsonDeep(parsed, statements);
    return { value: res.changed ? JSON.stringify(res.value) : raw, changed: res.changed };
  } catch {
    const res = redactTextWithStatements(raw, statements);
    return { value: res.text, changed: res.changed };
  }
}

export interface WhiteboardRedactionResult {
  redactedLines: number;
  changedRows: number;
  potentialResidues: number;
}

function fingerprintOverlap(text: string, fingerprints: Set<string>): { matched: number; coverage: number } {
  const shingles = shingleHashes(fingerprintTokens(text));
  if (shingles.length === 0 || fingerprints.size === 0) return { matched: 0, coverage: 0 };
  let matched = 0;
  for (const shingle of shingles) if (fingerprints.has(shingle)) matched++;
  return { matched, coverage: matched / shingles.length };
}

/**
 * Redação de texto de slot/derivado por supressão: usa statement textual (legado) e,
 * para marcadores hash-only, compara o hash normalizado do texto/linha com os hashes suprimidos.
 */
export function redactSuppressedText(store: Store, projectID: string, text: string): string {
  if (!text) return text;
  const markers = suppressionHashesForProject(store, projectID);
  if (markers.length === 0) return text;
  const statements = markers.map((marker) => marker.statement).filter(Boolean);
  let next = statements.length > 0 ? redactTextWithStatements(text, statements).text : text;
  const hashes = new Set(markers.map((marker) => marker.hash));
  if (hashes.has(statementHash(next))) return REDACTED_MARKER;
  const lines = next.split("\n");
  let changed = false;
  const mapped = lines.map((line) => {
    if (!line.trim()) return line;
    if (hashes.has(statementHash(line))) {
      changed = true;
      return REDACTED_MARKER;
    }
    return line;
  });
  if (changed) next = mapped.join("\n");
  return next;
}

function redactJsonValueByHash(value: unknown, hashes: Set<string>): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    if (hashes.has(statementHash(value))) return { value: REDACTED_MARKER, changed: true };
    return { value, changed: false };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      const res = redactJsonValueByHash(item, hashes);
      changed = changed || res.changed;
      return res.value;
    });
    return { value: changed ? mapped : value, changed };
  }
  if (value && typeof value === "object") {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const res = redactJsonValueByHash(item, hashes);
      changed = changed || res.changed;
      out[key] = res.value;
    }
    return { value: changed ? out : value, changed };
  }
  return { value, changed: false };
}

function redactJsonByHash(raw: string, hashes: Set<string>): { value: string; changed: boolean } {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const res = redactJsonValueByHash(parsed, hashes);
    return { value: res.changed ? JSON.stringify(res.value) : raw, changed: res.changed };
  } catch {
    return { value: raw, changed: false };
  }
}

/** Redige campos textuais/JSON de um slot para leitura sem depender de statement textual. */
export function redactSuppressedSlot(store: Store, projectID: string, slot: SlotRow): SlotRow {
  const markers = suppressionHashesForProject(store, projectID);
  if (markers.length === 0) return slot;
  const hashes = new Set(markers.map((marker) => marker.hash));
  const next = { ...slot } as unknown as Record<string, unknown>;
  let changed = false;
  const textFields = ["user_text", "assistant_text", "actions_text"] as const;
  for (const field of textFields) {
    const raw = next[field];
    if (typeof raw !== "string" || raw.length === 0) continue;
    const redacted = redactSuppressedText(store, projectID, raw);
    if (redacted !== raw) {
      next[field] = redacted;
      changed = true;
    }
  }
  const jsonFields = ["tools_json", "files_json", "usage_json", "commands_json", "errors_json", "extract_result"] as const;
  for (const field of jsonFields) {
    const raw = next[field];
    if (typeof raw !== "string" || raw.length === 0) continue;
    let value = raw;
    const jsonRes = redactJsonByHash(raw, hashes);
    if (jsonRes.changed) value = jsonRes.value;
    const textRedacted = redactSuppressedText(store, projectID, value);
    if (textRedacted !== value) value = textRedacted;
    if (value !== raw) {
      next[field] = value;
      changed = true;
    }
  }
  return changed ? (next as unknown as SlotRow) : slot;
}

function valueContainsSuppressedHash(value: unknown, hashes: Set<string>, statements: string[]): boolean {
  if (typeof value === "string") {
    if (hashes.has(statementHash(value))) return true;
    return statements.some((statement) => value.includes(statement));
  }
  if (Array.isArray(value)) return value.some((item) => valueContainsSuppressedHash(item, hashes, statements));
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((item) =>
      valueContainsSuppressedHash(item, hashes, statements),
    );
  }
  return false;
}

function payloadContainsSuppressed(
  raw: string | null | undefined,
  hashes: Set<string>,
  statements: string[],
): boolean {
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return valueContainsSuppressedHash(parsed, hashes, statements);
  } catch {
    return hashes.has(statementHash(raw)) || statements.some((statement) => raw.includes(statement));
  }
}

function textContainsSuppressedResidue(
  text: string,
  hashes: Set<string>,
  fingerprints: Set<string>,
  statements: string[],
): boolean {
  if (!text) return false;
  if (statements.some((statement) => text.includes(statement))) return true;
  if (hashes.has(statementHash(text))) return true;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    if (hashes.has(statementHash(line))) return true;
    const overlap = fingerprintOverlap(line, fingerprints);
    if (overlap.matched >= 2 && overlap.coverage >= 0.45) return true;
  }
  return false;
}

/**
 * Redige apenas trechos/linhas derivados da(s) statement(s) no whiteboard,
 * preservando linhas independentes. Com fingerprints (marcadores hash-only),
 * redige apenas correspondência exata por hash e reporta sobreposição parcial como potencial.
 */
export function redactWhiteboardResidues(
  store: Store,
  projectID: string,
  statements: string[],
  opts: { dryRun?: boolean; fingerprints?: string[]; statementHashes?: string[] } = {},
): WhiteboardRedactionResult {
  const active = statements.map((item) => item.trim()).filter((item) => item.length >= 6);
  const fullHashes = new Set(opts.statementHashes ?? []);
  for (const statement of active) fullHashes.add(statementHash(statement));
  const fingerprintSet = new Set(opts.fingerprints ?? []);
  for (const statement of active) {
    for (const hash of statementFingerprint(statement)) fingerprintSet.add(hash);
  }
  if (active.length === 0 && fullHashes.size === 0 && fingerprintSet.size === 0) {
    return { redactedLines: 0, changedRows: 0, potentialResidues: 0 };
  }
  const normalizedStatements = active.map((item) => ({
    raw: item,
    normalized: normalizeWs(item).toLowerCase(),
    tokens: new Set(
      normalizeWs(item)
        .toLowerCase()
        .split(/[^a-z0-9áàâãéêíóôõúç_-]+/i)
        .filter((token) => token.length >= 4),
    ),
  }));
  const rows = store.all<{ project_id: string; session_id: string; content: string; version: number }>(
    "SELECT project_id, session_id, content, version FROM whiteboard WHERE project_id = ?",
    [projectID],
  );
  let redactedLines = 0;
  let changedRows = 0;
  let potentialResidues = 0;
  for (const row of rows) {
    const lines = row.content.split("\n");
    let changed = false;
    let potential = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      let replaced = line;
      let lineChanged = false;
      for (const info of normalizedStatements) {
        const literal = replaceLiteral(replaced, info.raw);
        if (literal.changed) {
          replaced = literal.text;
          lineChanged = true;
        }
      }
      if (!lineChanged) {
        const lineTokens = normalizeWs(line)
          .toLowerCase()
          .split(/[^a-z0-9áàâãéêíóôõúç_-]+/i)
          .filter((token) => token.length >= 4);
        for (const info of normalizedStatements) {
          if (info.tokens.size < 2 || lineTokens.length === 0) continue;
          const matched = lineTokens.filter((token) => info.tokens.has(token)).length;
          const coverage = matched / info.tokens.size;
          if (matched >= 2 && coverage >= 0.65) {
            replaced = `${REDACTED_MARKER} (trecho derivado)`;
            lineChanged = true;
            break;
          }
          if (matched >= 2 && coverage >= 0.45) {
            potential = true;
          }
        }
      }
      if (!lineChanged && line.trim()) {
        if (fullHashes.has(statementHash(line))) {
          replaced = REDACTED_MARKER;
          lineChanged = true;
        } else {
          const overlap = fingerprintOverlap(line, fingerprintSet);
          if (overlap.matched >= 2 && overlap.coverage >= 0.45) potential = true;
        }
      }
      if (lineChanged) {
        lines[i] = replaced;
        redactedLines++;
        changed = true;
      }
    }
    if (potential) potentialResidues++;
    if (changed && !opts.dryRun) {
      store.run(
        "UPDATE whiteboard SET content = ?, version = version + 1, updated_at = ? WHERE project_id = ? AND session_id = ?",
        [lines.join("\n"), now(), row.project_id, row.session_id],
      );
      changedRows++;
    } else if (changed) {
      changedRows++;
    }
  }
  return { redactedLines, changedRows, potentialResidues };
}


export interface LegacyOrphanScrubOptions {
  statements?: string[];
  noteIDs?: string[];
  fingerprints?: string[];
  statementHashes?: string[];
  projectIDs?: string[];
  matchAnyProject?: boolean;
  dryRun?: boolean;
}

export interface LegacyOrphanScrubResult {
  entriesScanned: number;
  entriesRedacted: number;
  residues: number;
}

function orphanPayloadScope(payload: unknown): string | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const rec = payload as Record<string, unknown>;
  const value = rec.project_id ?? rec.projectID ?? rec.projectId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function redactNoteIDsInString(text: string, noteIDs: string[]): string {
  let out = text;
  for (const id of [...noteIDs].filter(Boolean).sort((a, b) => b.length - a.length)) {
    if (out.includes(id)) out = out.split(id).join(REDACTED_MARKER);
  }
  return out;
}

function redactOrphanValueByStatements(value: unknown, statements: string[], noteIDs: string[]): unknown {
  if (typeof value === "string") {
    let next = statements.length > 0 ? redactTextWithStatements(value, statements).text : value;
    if (noteIDs.length > 0) next = redactNoteIDsInString(next, noteIDs);
    return next;
  }
  if (Array.isArray(value)) {
    const out = value
      .filter((item) => !(typeof item === "string" && noteIDs.includes(item)))
      .map((item) => redactOrphanValueByStatements(item, statements, noteIDs));
    return out;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const normalized = key.toLowerCase();
      if (noteIDs.length > 0 && (normalized === "note_ids" || normalized === "source_note_ids")) {
        if (Array.isArray(item)) {
          out[key] = item.filter((entry) => !(typeof entry === "string" && noteIDs.includes(entry)));
        } else if (typeof item === "string") {
          out[key] = noteIDs.includes(item) ? REDACTED_MARKER : redactNoteIDsInString(item, noteIDs);
        } else {
          out[key] = redactOrphanValueByStatements(item, statements, noteIDs);
        }
        continue;
      }
      if (noteIDs.length > 0 && ["note_id", "noteid", "source_note_id"].includes(normalized)) {
        if (typeof item === "string" && noteIDs.includes(item)) {
          out[key] = REDACTED_MARKER;
        } else {
          out[key] = redactOrphanValueByStatements(item, statements, noteIDs);
        }
        continue;
      }
      out[key] = redactOrphanValueByStatements(item, statements, noteIDs);
    }
    return out;
  }
  return value;
}

function orphanValueHasFingerprintResidue(
  value: unknown,
  hashes: Set<string>,
  fingerprints: Set<string>,
): boolean {
  if (typeof value === "string") {
    if (hashes.has(statementHash(value))) return true;
    if (fingerprints.size > 0) {
      for (const line of value.split("\n")) {
        if (!line.trim()) continue;
        const overlap = fingerprintOverlap(line, fingerprints);
        if (overlap.matched >= 2 && overlap.coverage >= 0.45) return true;
      }
    }
    return false;
  }
  if (Array.isArray(value)) return value.some((item) => orphanValueHasFingerprintResidue(item, hashes, fingerprints));
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((item) =>
      orphanValueHasFingerprintResidue(item, hashes, fingerprints),
    );
  }
  return false;
}

/**
 * E8.9: redige payloads de legacy_orphans (órfãos legados quarentenados) sem apagar linhas.
 * - Com statements/noteIDs em memória: redação campo a campo, preservando campos independentes/metadados.
 * - Só com hashes/fingerprints: detecta resíduo (hash/fingerprint de shingles) e substitui o payload
 *   por marcador sanitizado {"redacted":true,"reason":"politica_privacidade"}.
 * - Respeita project_id do payload quando projectIDs é informado (matchAnyProject para notas globais).
 */
export function scrubLegacyOrphans(
  store: Store,
  options: LegacyOrphanScrubOptions = {},
): LegacyOrphanScrubResult {
  const result: LegacyOrphanScrubResult = { entriesScanned: 0, entriesRedacted: 0, residues: 0 };
  let rows: Array<{ id: number; table_name: string; row_id: string; payload_json: string }> = [];
  try {
    rows = store.all<{ id: number; table_name: string; row_id: string; payload_json: string }>(
      "SELECT id, table_name, row_id, payload_json FROM legacy_orphans ORDER BY id",
    );
  } catch {
    return result;
  }
  const statements = (options.statements ?? []).map((item) => item.trim()).filter((item) => item.length >= 6);
  const noteIDs = (options.noteIDs ?? []).filter(Boolean);
  const hashes = new Set((options.statementHashes ?? []).filter(Boolean));
  const fingerprints = new Set((options.fingerprints ?? []).filter(Boolean));
  const projectIDs = options.projectIDs?.filter(Boolean) ?? [];
  const fieldWise = statements.length > 0 || noteIDs.length > 0;
  const existingProjectScopes = new Map<string, boolean>();
  const projectExists = (scope: string): boolean => {
    if (!existingProjectScopes.has(scope)) {
      existingProjectScopes.set(
        scope,
        Boolean(store.get<{ n: number }>("SELECT 1 AS n FROM projects WHERE id = ?", [scope])),
      );
    }
    return existingProjectScopes.get(scope) === true;
  };
  for (const row of rows) {
    result.entriesScanned++;
    let parsed: unknown;
    let parsedOk = true;
    try {
      parsed = JSON.parse(row.payload_json) as unknown;
    } catch {
      parsedOk = false;
      parsed = undefined;
    }
    const scope = parsedOk ? orphanPayloadScope(parsed) : null;
    if (!options.matchAnyProject && projectIDs.length > 0 && scope && !projectIDs.includes(scope)) {
      // Órfão de projeto existente não afetado permanece intacto; órfão sem projeto existente
      // (project_id inexistente) ainda é redigido quando casa por statement/noteID/fingerprint.
      if (projectExists(scope)) continue;
    }
    let nextPayload: string | null = null;
    if (fieldWise) {
      let changed = false;
      if (parsedOk) {
        const redacted = redactOrphanValueByStatements(parsed, statements, noteIDs);
        const redactedJson = JSON.stringify(redacted);
        if (redactedJson !== JSON.stringify(parsed)) {
          nextPayload = redactedJson;
          changed = true;
        }
      } else {
        let text = statements.length > 0 ? redactTextWithStatements(row.payload_json, statements).text : row.payload_json;
        if (noteIDs.length > 0) text = redactNoteIDsInString(text, noteIDs);
        if (text !== row.payload_json) {
          nextPayload = text;
          changed = true;
        }
      }
      if (!changed && (hashes.size > 0 || fingerprints.size > 0)) {
        const sensitive = parsedOk
          ? orphanValueHasFingerprintResidue(parsed, hashes, fingerprints)
          : hashes.has(statementHash(row.payload_json)) || orphanValueHasFingerprintResidue(row.payload_json, hashes, fingerprints);
        if (sensitive) {
          nextPayload = JSON.stringify({ redacted: true, reason: "politica_privacidade" });
          changed = true;
        }
      }
      if (changed && nextPayload !== null) {
        result.entriesRedacted++;
        result.residues++;
        if (!options.dryRun) {
          store.run("UPDATE legacy_orphans SET payload_json = ? WHERE id = ?", [nextPayload, row.id]);
        }
      }
    } else if (hashes.size > 0 || fingerprints.size > 0) {
      const sensitive = parsedOk
        ? orphanValueHasFingerprintResidue(parsed, hashes, fingerprints)
        : hashes.has(statementHash(row.payload_json)) || orphanValueHasFingerprintResidue(row.payload_json, hashes, fingerprints);
      if (sensitive) {
        result.entriesRedacted++;
        result.residues++;
        if (!options.dryRun) {
          store.run("UPDATE legacy_orphans SET payload_json = ? WHERE id = ?", [
            JSON.stringify({ redacted: true, reason: "politica_privacidade" }),
            row.id,
          ]);
        }
      }
    }
  }
  return result;
}

export interface RetentionCleanupOptions {
  projectIDs: string[];
  noteIDs: string[];
  statements: string[];
  removeTurns: boolean;
  redactSlots: boolean;
  dryRun?: boolean;
  matchAnyProject?: boolean;
}

export interface RetentionCleanupReport {
  referencesRemoved: number;
  graphRemoved: number;
  specializationsRemoved: number;
  snapshotsCleared: number;
  whiteboardRedacted: number;
  whiteboardPotential: number;
  knowledgeEntriesRedacted: number;
  checkpointsRedacted: number;
  operationsRedacted: number;
  messagesRedacted: number;
  slotsDeleted: number;
  slotsRedacted: number;
  queryEmbeddingsCleared: number;
  ledgerEventsRedacted: number;
  discardRedacted: number;
  legacyOrphansRedacted: number;
}

function stripIDs(raw: string, ids: Set<string>): string | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const filtered = parsed.filter((item) => !(typeof item === "string" && ids.has(item)));
    return filtered.length === parsed.length ? null : JSON.stringify(filtered);
  } catch {
    return null;
  }
}

/**
 * Remove/redige artefatos derivados de notas esquecidas/expurgadas em todos os projetos afetados.
 * Não apaga os dados da nota em si (feito pelo chamador); nunca toca cognitive_events (hash chain).
 */
export function cleanupDerivedArtifacts(
  store: Store,
  options: RetentionCleanupOptions,
): RetentionCleanupReport {
  const report: RetentionCleanupReport = {
    referencesRemoved: 0,
    graphRemoved: 0,
    specializationsRemoved: 0,
    snapshotsCleared: 0,
    whiteboardRedacted: 0,
    whiteboardPotential: 0,
    knowledgeEntriesRedacted: 0,
    checkpointsRedacted: 0,
    operationsRedacted: 0,
    messagesRedacted: 0,
    slotsDeleted: 0,
    slotsRedacted: 0,
    queryEmbeddingsCleared: 0,
    ledgerEventsRedacted: 0,
    discardRedacted: 0,
    legacyOrphansRedacted: 0,
  };
  const ids = new Set(options.noteIDs);
  const statements = options.statements.filter(Boolean);
  const ts = now();
  const run = (sql: string, params: Array<string | number | null> = []): number => {
    if (options.dryRun) {
      try {
        const countRow = store.get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM (${sql.replace(/^(DELETE|UPDATE)[^]*?/i, "SELECT 1 ")})`,
          params,
        );
        return countRow?.n ?? 0;
      } catch {
        return 0;
      }
    }
    return store.run(sql, params).changes;
  };
  for (const projectID of new Set(options.projectIDs)) {
    if (options.dryRun) {
      // Apenas estimativas sanitizadas; nenhuma mutação em dryRun.
      report.referencesRemoved +=
        store.get<{ n: number }>("SELECT COUNT(*) AS n FROM note_sources WHERE note_id IN (" + [...ids].map(() => "?").join(",") + ")", [...ids])?.n ?? 0;
      report.graphRemoved +=
        store.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM graph_nodes WHERE project_id = ? AND node_type = 'note' AND entity_id IN (" + [...ids].map(() => "?").join(",") + ")",
          [projectID, ...ids],
        )?.n ?? 0;
      report.whiteboardPotential += redactWhiteboardResidues(store, projectID, statements, {
        dryRun: true,
        fingerprints: statements.flatMap((statement) => statementFingerprint(statement)),
        statementHashes: statements.map((statement) => statementHash(statement)),
      }).potentialResidues;
      continue;
    }
    // slots/fontes: remove ou redige
    for (const noteID of ids) {
      const sourceSlots = store.all<{ slot_id: string }>(
        "SELECT DISTINCT slot_id FROM note_sources WHERE note_id = ?",
        [noteID],
      );
      for (const source of sourceSlots) {
        if (options.removeTurns) {
          const idList = [...ids];
          const placeholders = idList.map(() => "?").join(",");
          const remaining =
            idList.length > 0
              ? store.get<{ n: number }>(
                  `SELECT COUNT(*) AS n FROM note_sources WHERE slot_id = ? AND note_id NOT IN (${placeholders})`,
                  [source.slot_id, ...idList],
                )
              : store.get<{ n: number }>("SELECT COUNT(*) AS n FROM note_sources WHERE slot_id = ?", [source.slot_id]);
          if ((remaining?.n ?? 0) > 0) continue;
          store.run("DELETE FROM slots WHERE id = ?", [source.slot_id]);
          store.run("DELETE FROM slots_fts WHERE slot_id = ?", [source.slot_id]);
          store.run("DELETE FROM episode_slots WHERE slot_id = ?", [source.slot_id]);
          store.run("DELETE FROM task_slots WHERE slot_id = ?", [source.slot_id]);
          report.slotsDeleted++;
        } else if (options.redactSlots) {
          const slot = store.get<{
            id: string;
            project_id: string;
            session_id: string;
            user_text: string;
            assistant_text: string;
            actions_text: string;
            tools_json: string;
            files_json: string;
            usage_json: string;
            commands_json: string;
            errors_json: string;
            extract_result: string | null;
            reflex_json: string;
            ts: number;
            branch: string;
            commit_sha: string;
            message_id: string | null;
            turn_index: number;
            created_at: number;
          }>("SELECT * FROM slots WHERE id = ?", [source.slot_id]);
          if (!slot) continue;
          let changed = false;
          const textFields = ["user_text", "assistant_text", "actions_text"] as const;
          const jsonFields = ["tools_json", "files_json", "usage_json", "commands_json", "errors_json", "extract_result"] as const;
          const updates: Record<string, string> = {};
          for (const field of textFields) {
            const res = redactTextWithStatements(String(slot[field] ?? ""), statements);
            if (res.changed) {
              updates[field] = res.text;
              changed = true;
            }
          }
          for (const field of jsonFields) {
            const raw = slot[field];
            if (raw === null || raw === undefined || raw === "") continue;
            const res = redactPayloadStatements(String(raw), statements);
            if (res.changed) {
              updates[field] = res.value;
              changed = true;
            }
          }
          if (!changed) continue;
          const sets = Object.keys(updates).map((key) => `${key} = ?`).join(", ");
          store.run(`UPDATE slots SET ${sets}, updated_at = ? WHERE id = ?`, [...Object.values(updates), ts, slot.id]);
          const updated = store.get<typeof slot>("SELECT * FROM slots WHERE id = ?", [slot.id]);
          if (updated) store.indexSlot(updated as never);
          report.slotsRedacted++;
        }
      }
    }
    // JSON note refs
    const jsonColumns: Array<{ table: string; column: string; hasUpdatedAt: boolean }> = [
      { table: "plan_steps", column: "note_ids", hasUpdatedAt: true },
      { table: "retrieval_usage", column: "note_ids", hasUpdatedAt: true },
      { table: "memory_outcomes", column: "note_ids", hasUpdatedAt: false },
      { table: "trigger_events", column: "note_ids", hasUpdatedAt: false },
      { table: "agent_strategies", column: "source_note_ids", hasUpdatedAt: true },
      { table: "slots", column: "reflex_json", hasUpdatedAt: true },
    ];
    for (const target of jsonColumns) {
      const rows = store.all<{ id: string; value: string }>(
        `SELECT id, ${target.column} AS value FROM ${target.table} WHERE project_id = ?`,
        [projectID],
      );
      for (const row of rows) {
        const next = stripIDs(row.value ?? "[]", ids);
        if (next === null) continue;
        if (target.hasUpdatedAt) {
          store.run(`UPDATE ${target.table} SET ${target.column} = ?, updated_at = ? WHERE id = ?`, [
            next,
            ts,
            row.id,
          ]);
        } else {
          store.run(`UPDATE ${target.table} SET ${target.column} = ? WHERE id = ?`, [next, row.id]);
        }
        report.referencesRemoved++;
      }
    }
    // Referências opcionais do whiteboard (note_ids_json) — nunca deixa IDs de notas removidas.
    for (const row of store.all<{ project_id: string; session_id: string; note_ids_json: string }>(
      "SELECT project_id, session_id, note_ids_json FROM whiteboard WHERE project_id = ?",
      [projectID],
    )) {
      const next = stripIDs(row.note_ids_json ?? "[]", ids);
      if (next === null) continue;
      store.run(
        "UPDATE whiteboard SET note_ids_json = ?, updated_at = ? WHERE project_id = ? AND session_id = ?",
        [next, ts, row.project_id, row.session_id],
      );
      report.referencesRemoved++;
    }
    // graph / specializations / caches / utility
    for (const noteID of ids) {
      const nodes = store.all<{ id: string }>(
        "SELECT id FROM graph_nodes WHERE project_id = ? AND node_type = 'note' AND entity_id = ?",
        [projectID, noteID],
      );
      for (const node of nodes) {
        store.run("DELETE FROM graph_edges WHERE project_id = ? AND (from_node_id = ? OR to_node_id = ?)", [
          projectID,
          node.id,
          node.id,
        ]);
        store.run("DELETE FROM graph_nodes WHERE id = ?", [node.id]);
        report.graphRemoved++;
      }
      report.specializationsRemoved += store.run("DELETE FROM agent_specializations WHERE note_id = ?", [noteID]).changes;
      store.run("DELETE FROM revalidate_cache WHERE note_id = ?", [noteID]);
      store.run("DELETE FROM memory_utility WHERE project_id = ? AND entity_type = 'note' AND entity_id = ?", [
        projectID,
        noteID,
      ]);
      store.run("DELETE FROM rag_feedback WHERE project_id = ? AND entity_type = 'note' AND entity_id = ?", [
        projectID,
        noteID,
      ]);
    }
    // Textos derivados em episódios/checklist/estratégias/tarefas/etapas (preserva linhas independentes).
    const textTargets: Array<{ table: string; idColumn: string; columns: string[] }> = [
      { table: "episodes", idColumn: "id", columns: ["goal", "outcome", "symptom", "lesson", "conditions", "evidence"] },
      { table: "checklist", idColumn: "id", columns: ["trigger", "instruction", "evidence", "conditions"] },
      { table: "agent_strategies", idColumn: "id", columns: ["title", "description", "context_tags"] },
      { table: "tasks", idColumn: "id", columns: ["title", "next_steps", "detail"] },
      { table: "plan_steps", idColumn: "id", columns: ["title", "description", "acceptance"] },
    ];
    for (const target of textTargets) {
      const rows = store.all<Record<string, string | null>>(
        `SELECT ${target.idColumn} AS __id, ${target.columns.join(", ")} FROM ${target.table} WHERE project_id = ?`,
        [projectID],
      );
      for (const row of rows) {
        const sets: string[] = [];
        const params: Array<string | null> = [];
        for (const col of target.columns) {
          const value = row[col];
          if (typeof value !== "string" || value.length === 0) continue;
          const res = redactTextWithStatements(value, statements);
          if (!res.changed) continue;
          sets.push(`${col} = ?`);
          params.push(res.text);
        }
        if (sets.length === 0) continue;
        store.run(`UPDATE ${target.table} SET ${sets.join(", ")} WHERE ${target.idColumn} = ?`, [
          ...params,
          String(row.__id ?? ""),
        ]);
        report.referencesRemoved++;
      }
    }
    // snapshots derivados / estado de sessão
    report.snapshotsCleared += store.run("DELETE FROM project_snapshots WHERE project_id = ?", [projectID]).changes;
    store.run("DELETE FROM module_snapshots WHERE project_id = ?", [projectID]);
    store.run("DELETE FROM session_snapshot_state WHERE project_id = ?", [projectID]);
    // ledger_events / discard_log redigidos (preserva ordem/encadeamento)
    for (const row of store.all<{ id: string; payload: string }>(
      "SELECT id, payload FROM ledger_events WHERE project_id = ?",
      [projectID],
    )) {
      const res = redactPayloadStatements(row.payload, statements);
      if (!res.changed) continue;
      store.run("UPDATE ledger_events SET payload = ? WHERE id = ?", [res.value, row.id]);
      report.ledgerEventsRedacted++;
      report.referencesRemoved++;
    }
    for (const row of store.all<{ id: string; payload: string | null }>(
      "SELECT id, payload FROM discard_log WHERE project_id = ? AND payload IS NOT NULL",
      [projectID],
    )) {
      if (!row.payload) continue;
      const res = redactPayloadStatements(row.payload, statements);
      if (!res.changed) continue;
      store.run("UPDATE discard_log SET payload = ? WHERE id = ?", [res.value, row.id]);
      report.discardRedacted++;
    }
    // cognitive derivados (não altera cognitive_events)
    for (const row of store.all<{ id: string; knowledge_json: string | null; last_result: string | null; focus_json: string | null }>(
      "SELECT id, knowledge_json, last_result, focus_json FROM cognitive_missions WHERE project_id = ?",
      [projectID],
    )) {
      const sets: string[] = [];
      const params: Array<string | null> = [];
      for (const field of ["knowledge_json", "last_result", "focus_json"] as const) {
        const raw = row[field];
        if (!raw) continue;
        const res = redactPayloadStatements(raw, statements);
        if (!res.changed) continue;
        sets.push(`${field} = ?`);
        params.push(res.value);
        report.knowledgeEntriesRedacted++;
      }
      if (sets.length > 0) store.run(`UPDATE cognitive_missions SET ${sets.join(", ")} WHERE id = ?`, [...params, row.id]);
    }
    for (const row of store.all<{ id: string; payload_json: string | null }>(
      `SELECT c.id, c.payload_json FROM cognitive_checkpoints c JOIN cognitive_missions m ON m.id = c.mission_id WHERE m.project_id = ?`,
      [projectID],
    )) {
      if (!row.payload_json) continue;
      const res = redactPayloadStatements(row.payload_json, statements);
      if (!res.changed) continue;
      store.run("UPDATE cognitive_checkpoints SET payload_json = ? WHERE id = ?", [res.value, row.id]);
      report.checkpointsRedacted++;
    }
    for (const row of store.all<{ mission_id: string; operation_id: string; response_json: string }>(
      `SELECT o.mission_id, o.operation_id, o.response_json FROM cognitive_operations o JOIN cognitive_missions m ON m.id = o.mission_id WHERE m.project_id = ?`,
      [projectID],
    )) {
      const res = redactPayloadStatements(row.response_json, statements);
      if (!res.changed) continue;
      store.run("UPDATE cognitive_operations SET response_json = ? WHERE mission_id = ? AND operation_id = ?", [
        res.value,
        row.mission_id,
        row.operation_id,
      ]);
      report.operationsRedacted++;
    }
    for (const row of store.all<{ id: string; payload_json: string | null }>(
      "SELECT id, payload_json FROM cognitive_messages WHERE project_id = ?",
      [projectID],
    )) {
      if (!row.payload_json) continue;
      const res = redactPayloadStatements(row.payload_json, statements);
      if (!res.changed) continue;
      store.run("UPDATE cognitive_messages SET payload_json = ? WHERE id = ?", [res.value, row.id]);
      report.messagesRedacted++;
    }
    for (const row of store.all<{ id: string; payload_json: string | null; title: string; description: string | null; acceptance: string | null }>(
      "SELECT id, payload_json, title, description, acceptance FROM cognitive_tasks WHERE project_id = ?",
      [projectID],
    )) {
      const payloadRes = row.payload_json ? redactPayloadStatements(row.payload_json, statements) : { value: row.payload_json, changed: false };
      const titleRes = redactTextWithStatements(row.title ?? "", statements);
      const descRes = redactTextWithStatements(row.description ?? "", statements);
      const accRes = redactTextWithStatements(row.acceptance ?? "", statements);
      if (!payloadRes.changed && !titleRes.changed && !descRes.changed && !accRes.changed) continue;
      store.run(
        "UPDATE cognitive_tasks SET payload_json = ?, title = ?, description = ?, acceptance = ?, updated_at = ? WHERE id = ?",
        [
          payloadRes.changed ? payloadRes.value : row.payload_json,
          titleRes.changed ? titleRes.text : row.title,
          descRes.changed ? descRes.text : row.description,
          accRes.changed ? accRes.text : row.acceptance,
          ts,
          row.id,
        ],
      );
    }
    const wb = redactWhiteboardResidues(store, projectID, statements, {
      fingerprints: statements.flatMap((statement) => statementFingerprint(statement)),
      statementHashes: statements.map((statement) => statementHash(statement)),
    });
    report.whiteboardRedacted += wb.redactedLines;
    report.whiteboardPotential += wb.potentialResidues;
    invalidateStable(store, projectID);
  }
  const orphanScrub = scrubLegacyOrphans(store, {
    statements,
    noteIDs: options.noteIDs,
    projectIDs: options.projectIDs,
    matchAnyProject: options.matchAnyProject,
    dryRun: options.dryRun,
  });
  report.legacyOrphansRedacted += orphanScrub.entriesRedacted;
  if (!options.dryRun) {
    report.queryEmbeddingsCleared = store.run("DELETE FROM query_embeddings").changes;
  }
  return report;
}

export interface SuppressionReconcileResult {
  markersImported: number;
  suppressedNotes: number;
  whiteboardRedacted: number;
  snapshotsCleared: number;
  uncertain: boolean;
  journalEvents: number;
  flushed: number;
  flushError?: string;
  legacyOrphansRedacted: number;
}

/** Aplica marcadores de supressão a notas ativas/reimportadas (boot/restauração de backup). */
export function reconcileSuppression(
  store: Store,
  config: Config,
  projectID?: string,
): SuppressionReconcileResult {
  const sync = syncSuppressionJournal(store, config);
  const result: SuppressionReconcileResult = {
    markersImported: sync.changed,
    suppressedNotes: 0,
    whiteboardRedacted: 0,
    snapshotsCleared: 0,
    uncertain: sync.uncertain,
    journalEvents: sync.events,
    flushed: 0,
    legacyOrphansRedacted: 0,
  };
  const projects = projectID
    ? [projectID]
    : store.all<{ id: string }>("SELECT id FROM projects").map((row) => row.id);
  for (const project of projects) {
    const markers = suppressionHashesForProject(store, project);
    if (markers.length === 0) continue;
    const hashToStatement = new Map(markers.map((m) => [m.hash, m.statement]));
    const notes = store.all<NoteRow>("SELECT * FROM notes WHERE project_id = ? AND valid = 1", [project]);
    const affected: NoteRow[] = [];
    for (const note of notes) {
      const hash = statementHash(note.statement);
      if (hashToStatement.has(hash)) affected.push(note);
    }
    if (affected.length > 0) {
      store.tx(() => {
        for (const note of affected) {
          const report = cleanupDerivedArtifacts(store, {
            projectIDs: [project],
            noteIDs: [note.id],
            statements: [note.statement],
            removeTurns: false,
            redactSlots: true,
          });
          result.whiteboardRedacted += report.whiteboardRedacted;
          result.snapshotsCleared += report.snapshotsCleared;
          store.run("DELETE FROM note_sources WHERE note_id = ?", [note.id]);
          store.run("DELETE FROM note_files WHERE note_id = ?", [note.id]);
          store.run("DELETE FROM note_aliases WHERE note_id = ?", [note.id]);
          store.run("DELETE FROM embeddings WHERE note_id = ?", [note.id]);
          store.unindexNote(note.id);
          store.run("DELETE FROM notes WHERE id = ?", [note.id]);
          recordLedgerEvent(store, {
            projectID: project,
            kind: "note.suppressed_reconciled",
            entityType: "note",
            entityID: note.id,
            payload: { noteID: note.id, statementHash: statementHash(note.statement) },
          });
          result.suppressedNotes++;
        }
        // redige resíduos de whiteboard para statements conhecidos e correspondência exata por hash/fingerprint
        const statementsAll = [
          ...new Set([...markers.map((m) => m.statement).filter(Boolean), ...affected.map((n) => n.statement)]),
        ];
        const fingerprints = [
          ...new Set([
            ...markers.flatMap((m) => m.fingerprint),
            ...affected.flatMap((n) => statementFingerprint(n.statement)),
          ]),
        ];
        const statementHashes = [
          ...new Set([...markers.map((m) => m.hash), ...affected.map((n) => statementHash(n.statement))]),
        ];
        if (statementsAll.length > 0 || fingerprints.length > 0 || statementHashes.length > 0) {
          const wb = redactWhiteboardResidues(store, project, statementsAll, { fingerprints, statementHashes });
          result.whiteboardRedacted += wb.redactedLines;
        }
        invalidateStable(store, project);
      });
    } else {
      const statementsAll = markers.map((m) => m.statement).filter(Boolean);
      const fingerprints = [...new Set(markers.flatMap((m) => m.fingerprint))];
      const statementHashes = markers.map((m) => m.hash);
      if (statementsAll.length > 0 || fingerprints.length > 0 || statementHashes.length > 0) {
        const wb = redactWhiteboardResidues(store, project, statementsAll, { fingerprints, statementHashes });
        result.whiteboardRedacted += wb.redactedLines;
      }
    }
    const orphanScrub = scrubLegacyOrphans(store, {
      statements: markers.map((m) => m.statement).filter(Boolean),
      statementHashes: markers.map((m) => m.hash),
      fingerprints: markers.flatMap((m) => m.fingerprint),
      projectIDs: [project],
    });
    result.legacyOrphansRedacted += orphanScrub.entriesRedacted;
  }
  const flush = flushSuppressionOutbox(store, config);
  result.journalEvents = flush.journalEvents || sync.events;
  result.flushed = flush.flushed;
  if (flush.error) result.flushError = flush.error;
  return result;
}

export interface ResidueReport {
  markers: number;
  activeNoteResidues: number;
  whiteboardPotential: number;
  snapshotResidues: number;
  knowledgeResidues: number;
  slotResidues: number;
  legacyOrphanResidues: number;
  uncertain: boolean;
}

/** Relatório sanitizado de resíduos de supressão (sem reproduzir conteúdo). */
export function scanSuppressionResidues(store: Store, config: Config, projectID?: string): ResidueReport {
  const sync = syncSuppressionJournal(store, config);
  flushSuppressionOutbox(store, config);
  const projects = projectID
    ? [projectID]
    : store.all<{ id: string }>("SELECT id FROM projects").map((row) => row.id);
  const report: ResidueReport = {
    markers: 0,
    activeNoteResidues: 0,
    whiteboardPotential: 0,
    snapshotResidues: 0,
    knowledgeResidues: 0,
    slotResidues: 0,
    legacyOrphanResidues: 0,
    uncertain: sync.uncertain || isSuppressionUncertain(store, projectID),
  };
  for (const project of projects) {
    const markers = suppressionHashesForProject(store, project);
    report.markers += markers.length;
    if (markers.length === 0) continue;
    const hashes = new Set(markers.map((m) => m.hash));
    const statements = markers.map((m) => m.statement).filter(Boolean);
    const fingerprints = new Set(markers.flatMap((m) => m.fingerprint));
    for (const note of store.all<NoteRow>("SELECT * FROM notes WHERE project_id = ? AND valid = 1", [project])) {
      if (hashes.has(statementHash(note.statement))) report.activeNoteResidues++;
    }
    const wb = redactWhiteboardResidues(store, project, statements, {
      dryRun: true,
      fingerprints: [...fingerprints],
      statementHashes: [...hashes],
    });
    report.whiteboardPotential += wb.redactedLines + wb.potentialResidues;
    for (const row of store.all<{ snapshot_json: string }>(
      "SELECT snapshot_json FROM project_snapshots WHERE project_id = ?",
      [project],
    )) {
      if (payloadContainsSuppressed(row.snapshot_json, hashes, statements)) report.snapshotResidues++;
    }
    for (const row of store.all<{ knowledge_json: string | null; last_result: string | null }>(
      "SELECT knowledge_json, last_result FROM cognitive_missions WHERE project_id = ?",
      [project],
    )) {
      for (const raw of [row.knowledge_json, row.last_result]) {
        if (!raw) continue;
        if (payloadContainsSuppressed(raw, hashes, statements)) report.knowledgeResidues++;
      }
    }
    for (const row of store.all<{
      user_text: string;
      assistant_text: string;
      actions_text: string;
      tools_json: string;
      files_json: string;
      commands_json: string;
      errors_json: string;
      extract_result: string;
    }>(
      `SELECT user_text, assistant_text, actions_text, tools_json, files_json, commands_json, errors_json,
              COALESCE(extract_result, '') AS extract_result
         FROM slots WHERE project_id = ?`,
      [project],
    )) {
      const combined = [
        row.user_text,
        row.assistant_text,
        row.actions_text,
        row.tools_json,
        row.files_json,
        row.commands_json,
        row.errors_json,
        row.extract_result,
      ].join("\n");
      if (textContainsSuppressedResidue(combined, hashes, fingerprints, statements)) report.slotResidues++;
    }
    const orphanScrub = scrubLegacyOrphans(store, {
      statements,
      statementHashes: [...hashes],
      fingerprints: [...fingerprints],
      projectIDs: [project],
      dryRun: true,
    });
    report.legacyOrphanResidues += orphanScrub.residues;
  }
  return report;
}


