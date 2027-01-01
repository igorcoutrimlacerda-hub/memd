import type { Config } from "../config.ts";
import type { NoteRow, ProjectRow, SlotRow, Store } from "../db.ts";
import { jaccard, normalizeWs, now, redact, randomId, sha1 } from "../util.ts";
import { ensureEmbedding, removeEmbedding } from "./embeddings.ts";
import { invalidateStable } from "./projects.ts";
import { recordLedgerEvent } from "../ledger-events.ts";
import { maybeScheduleSnapshotRefresh } from "../snapshot-scheduler.ts";
import { searchNotes } from "./search.ts";
import { noteImportance } from "./ranking.ts";
export { noteImportance };
import type { EvidenceType, NoteProposal, NoteStatus, NoteType, Scope } from "./types.ts";
import { NOTE_TYPES } from "./types.ts";
import { authorityOf, classifyStatus, existingFiles, inferTypeFromText, locateEvidence, stripMemoryPrefix, supportCheck } from "./verify.ts";
import { sensitiveContentReason } from "./confidentiality.ts";
import {
  cleanupDerivedArtifacts,
  enqueueSuppressionEvent,
  flushSuppressionOutbox,
  latestSuppressionOp,
  redactWhiteboardResidues,
  releaseSuppressionMarker,
  scrubLegacyOrphans,
  statementFingerprint,
  statementHash,
  type RetentionCleanupReport,
} from "./retention.ts";

export interface EmbeddingOptions {
  mode: "off" | "hash" | "semantic-local";
  dim: number;
}

const NUMBER_UNIT_RE = /\b\d+(?:[.,]\d+)?\s*(?:%|por\s*cento|dias?|horas?|minutos?|segundos?|semanas?|meses?|anos?|vezes?)?/gi;
const NEGATION_RE = /\b(n[aã]o|nunca|jamais|evite|sem|proibido)\b/i;

function valueTokens(text: string): string[] {
  const matches = text.match(NUMBER_UNIT_RE) ?? [];
  return [...new Set(matches.map((item) => normalizeWs(item.toLowerCase()).replace(/,/g, ".").replace(/\s+/g, "")))].sort();
}

/** Valores/unidades, polaridade e negação precisam coincidir para tratar duas notas como duplicatas. */
export function semanticSignatureCompatible(a: string, b: string): boolean {
  if (valueTokens(a).join("|") !== valueTokens(b).join("|")) return false;
  if (NEGATION_RE.test(a) !== NEGATION_RE.test(b)) return false;
  return true;
}

export interface SaveOptions {
  source?: string;
  forceStatus?: NoteStatus;
  allowScopeGlobal?: boolean;
  maxStatement?: number;
  /** Autorização explícita de relembrar informação suprimida (nunca usada por extração/modelo). */
  allowForgotten?: boolean;
  config?: Config;
}

export interface SaveResult {
  note?: NoteRow;
  duplicate?: boolean;
  rejected?: string;
}


function episodeOfSlot(store: Store, slotID: string): string | null {
  return (
    store.get<{ episode_id: string }>("SELECT episode_id FROM episode_slots WHERE slot_id = ? LIMIT 1", [slotID])
      ?.episode_id ?? null
  );
}

function sourcesOf(store: Store, noteID: string): Array<{ slot_id: string; kind: string; evidence_type: string }> {
  return store.all<{ slot_id: string; kind: string; evidence_type: string }>(
    "SELECT slot_id, kind, evidence_type FROM note_sources WHERE note_id = ?",
    [noteID],
  );
}

function addSource(store: Store, noteID: string, slotID: string, kind: string, evidenceType: EvidenceType): void {
  store.run(
    "INSERT OR IGNORE INTO note_sources(note_id, slot_id, kind, evidence_type) VALUES(?, ?, ?, ?)",
    [noteID, slotID, kind, evidenceType],
  );
}

function independentConfirmations(store: Store, note: NoteRow, slotID: string, evidenceType: EvidenceType): boolean {
  const sources = sourcesOf(store, note.id);
  if (sources.length === 0) return false;
  if (sources.some((source) => source.slot_id === slotID)) return false;
  const nextEpisode = episodeOfSlot(store, slotID);
  return sources.some((source) => {
    if (source.evidence_type !== evidenceType) return true;
    const previousEpisode = episodeOfSlot(store, source.slot_id);
    return Boolean(previousEpisode && nextEpisode && previousEpisode !== nextEpisode);
  });
}

export function recalcImportance(store: Store, note: NoteRow, ts = now()): number {
  const importance = noteImportance(note, ts);
  store.run("UPDATE notes SET importance = ? WHERE id = ?", [importance, note.id]);
  return importance;
}

export function saveVerifiedNote(
  store: Store,
  project: ProjectRow,
  slot: SlotRow,
  proposal: NoteProposal,
  options: SaveOptions = {},
  embedding: EmbeddingOptions = { mode: "hash", dim: 512 },
): SaveResult {
  const statement = normalizeWs(redact(proposal.statement)).slice(0, options.maxStatement ?? 300);
  if (statement.length < 6) return { rejected: "afirmacao_curta" };
  const hash = statementHash(statement);
  const forgotten = store.get<{ statement_hash: string }>(
    "SELECT statement_hash FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?",
    [project.id, hash],
  );
  if (forgotten && options.allowForgotten !== true) return { rejected: "nota_esquecida" };
  const relearned = Boolean(forgotten && options.allowForgotten === true);
  if (relearned) {
    releaseSuppressionMarker(
      store,
      { projectID: project.id, statementHash: hash, noteID: proposal.replaces ?? null },
      options.config,
    );
  }
  const evidence = normalizeWs(redact(proposal.evidence)).slice(0, 600);
  const location = locateEvidence(slot, proposal.evidence);
  if (!location.ok) return { rejected: location.reason ?? "evidencia_invalida" };

  const type: NoteType =
    proposal.type && NOTE_TYPES.includes(proposal.type) ? proposal.type : inferTypeFromText(statement);
  // SEC-06: global requires explicit user/config authority; tool/file evidence can never be global.
  const globalAllowed = options.allowScopeGlobal === true && location.evidenceType !== "ferramenta";
  const scope: Scope = proposal.scope === "global" && globalAllowed ? "global" : "projeto";
  if (scope === "global" && sensitiveContentReason(`${statement}\n${proposal.evidence ?? ""}\n${proposal.conditions ?? ""}`)) {
    return { rejected: "conteudo_sensivel_global" };
  }
  const support = supportCheck(statement, slot);
  const authority = authorityOf(location.evidenceType);
  const VALID_ROLES = new Set(["software-engineer", "planner", "builder"]);
  const proposedRoles = Array.isArray(proposal.roles) ? proposal.roles.filter((role) => VALID_ROLES.has(role)) : [];
  const defaultRoles: string[] =
    proposedRoles.length > 0
      ? [...new Set(proposedRoles)]
      : type === "comando"
        ? ["builder"]
        : type === "decisao" || type === "licao"
          ? ["software-engineer", "planner"]
          : [];
  const agentRoles = JSON.stringify(defaultRoles);
  let replacedNote: NoteRow | undefined;
  if (proposal.replaces) {
    const old = store.get<NoteRow>("SELECT * FROM notes WHERE id = ? AND project_id = ?", [proposal.replaces, project.id]);
    if (!old || old.valid !== 1) return { rejected: "nota_substituida_invalida" };
    replacedNote = old;
  }
  let status: NoteStatus = options.forceStatus ?? classifyStatus(type, location.evidenceType);
  // SEC-06: tool/file-derived notes stay hypotheses until the user (or a test) confirms them.
  if (location.evidenceType === "ferramenta" && (options.source ?? "extrator") !== "usuario") status = "hipotese";
  const relationalIssue = support.missing.some((item) => item.startsWith("relacao:"));
  // supportCheck não pode, sozinho, promover afirmação com relação invertida ou não verificada.
  if (!support.ok || relationalIssue) status = "hipotese";
  const validation = support.support;
  const files = existingFiles(project.directory, proposal.files ?? []);

  const candidates = store.all<NoteRow>(
    "SELECT * FROM notes WHERE project_id = ? AND valid = 1 AND type = ? AND scope = ? ORDER BY updated_at DESC LIMIT 200",
    [project.id, type, scope],
  );
  const normalizedStatement = normalizeWs(statement).toLowerCase();
  const similar = replacedNote
    ? []
    : candidates.filter(
        (candidate) =>
          normalizeWs(candidate.statement).toLowerCase() === normalizedStatement ||
          jaccard(candidate.statement, statement) >= 0.82,
      );
  const duplicate = similar.find((candidate) => semanticSignatureCompatible(candidate.statement, statement));
  const conflicts = similar.filter((candidate) => !semanticSignatureCompatible(candidate.statement, statement));
  if (conflicts.length > 0) status = "contestada";

  const ts = now();
  if (duplicate && conflicts.length === 0) {
    const independent = independentConfirmations(store, duplicate, slot.id, location.evidenceType);
    // SEC-06: a tool/assistant observation cannot confirm a hypothesis by itself; user/test evidence can.
    const canConfirm =
      location.evidenceType === "usuario" ||
      location.evidenceType === "teste" ||
      (options.source ?? "extrator") === "usuario";
    const confirmed = !relationalIssue && (duplicate.status === "confirmada" || (duplicate.status === "hipotese" && independent && canConfirm));
    const nextStatus: NoteStatus = confirmed ? "confirmada" : "hipotese";
    const confirmingEvidence = canConfirm && independent ? location.evidenceType : null;
    const mergedRoles = (() => {
      try {
        const parsed = JSON.parse(duplicate.agent_roles || "[]") as unknown;
        return new Set([
          ...(Array.isArray(parsed) ? parsed.filter((role): role is string => typeof role === "string") : []),
          ...defaultRoles,
        ]);
      } catch {
        return new Set(defaultRoles);
      }
    })();
    store.run(
      `UPDATE notes SET times_seen = times_seen + 1, confirmations = confirmations + ?,
                        status = ?, updated_at = ?, importance = ?, agent_roles = ?,
                        evidence_type = COALESCE(?, evidence_type) WHERE id = ?`,
      [independent ? 1 : 0, nextStatus, ts, 0, JSON.stringify([...mergedRoles]), confirmingEvidence, duplicate.id],
    );
    addSource(store, duplicate.id, slot.id, "confirmacao", location.evidenceType);
    for (const file of files) {
      store.run("INSERT OR IGNORE INTO note_files(note_id, path, commit_sha) VALUES(?, ?, ?)", [
        duplicate.id,
        file,
        slot.commit_sha,
      ]);
    }
    const updated = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [duplicate.id])!;
    recalcImportance(store, updated);
    ensureEmbedding(store, store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [duplicate.id])!, embedding.mode, embedding.dim);
    if ((options.source ?? "extrator") === "usuario") invalidateStable(store, project.id);
    const reinforced = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [duplicate.id])!;
    recordLedgerEvent(store, {
      projectID: project.id,
      sessionID: slot.session_id,
      kind: "note.updated",
      entityType: "note",
      entityID: reinforced.id,
      payload: { noteID: reinforced.id, duplicate: true, statement: reinforced.statement, type: reinforced.type, status: reinforced.status },
    });
    if (relearned) {
      recordLedgerEvent(store, {
        projectID: project.id,
        sessionID: slot.session_id,
        kind: "note.relearned",
        entityType: "note",
        entityID: reinforced.id,
        payload: { noteID: reinforced.id, statementHash: hash, source: options.source ?? "extrator" },
      });
    }
    maybeScheduleSnapshotRefresh(store, project.id);
    return { note: reinforced, duplicate: true };
  }

  const id = randomId("note");
  store.run(
    `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, evidence_slot,
                       confirmations, times_seen, importance, valid, source, conditions, authority, validation, agent_roles, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      project.id,
      scope,
      type,
      statement,
      status,
      evidence,
      location.evidenceType,
      slot.id,
      noteImportance({
        id,
        project_id: project.id,
        scope,
        type,
        statement,
        status,
        evidence,
        evidence_type: location.evidenceType,
        evidence_slot: slot.id,
        episode_id: null,
        confirmations: 0,
        times_seen: 1,
        importance: 0.5,
        valid: 1,
        replaced_by: null,
        source: options.source ?? "extrator",
        conditions: proposal.conditions ?? null,
        authority,
        validation,
        valid_until: null,
        archived: 0,
        agent_roles: agentRoles,
        created_at: ts,
        updated_at: ts,
        last_used_at: null,
        use_count: 0,
      }),
      options.source ?? "extrator",
      proposal.conditions ? normalizeWs(proposal.conditions).slice(0, 300) : null,
      authority,
      validation,
      agentRoles,
      ts,
      ts,
    ],
  );
  addSource(store, id, slot.id, "origem", location.evidenceType);
  for (const file of files) {
    store.run("INSERT OR IGNORE INTO note_files(note_id, path, commit_sha) VALUES(?, ?, ?)", [id, file, slot.commit_sha]);
  }
  const created = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [id])!;
  if (conflicts.length > 0) {
    for (const conflict of conflicts) {
      store.run("UPDATE notes SET status = 'contestada', updated_at = ? WHERE id = ?", [ts, conflict.id]);
      recordLedgerEvent(store, {
        projectID: project.id,
        sessionID: slot.session_id,
        kind: "note.contested",
        entityType: "note",
        entityID: conflict.id,
        payload: { noteID: conflict.id, conflictingNoteID: created.id, reason: "valores_ou_polaridade_incompativeis" },
      });
    }
    invalidateStable(store, project.id);
  }
  store.indexNote(created);
  ensureEmbedding(store, created, embedding.mode, embedding.dim);
  recordLedgerEvent(store, {
    projectID: project.id,
    sessionID: slot.session_id,
    kind: "note.created",
    entityType: "note",
    entityID: created.id,
    payload: { noteID: created.id, statement: created.statement, type: created.type, status: created.status, scope: created.scope, source: created.source },
  });
  if (proposal.replaces) replaceNote(store, proposal.replaces, id);
  if (relearned) {
    recordLedgerEvent(store, {
      projectID: project.id,
      sessionID: slot.session_id,
      kind: "note.relearned",
      entityType: "note",
      entityID: id,
      payload: { noteID: id, statementHash: hash, source: options.source ?? "extrator" },
    });
  }
  if ((options.source ?? "extrator") === "usuario") invalidateStable(store, project.id);
  if (relearned && options.config) flushSuppressionOutbox(store, options.config);
  maybeScheduleSnapshotRefresh(store, project.id);
  return { note: created };
}

export function replaceNote(store: Store, oldID: string, newID: string): boolean {
  const old = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [oldID]);
  if (!old) return false;
  store.run("UPDATE notes SET valid = 0, replaced_by = ?, updated_at = ? WHERE id = ?", [newID, now(), oldID]);
  const project = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [old.project_id]);
  if (project) invalidateStable(store, project.id);
  recordLedgerEvent(store, {
    projectID: old.project_id,
    kind: "note.replaced",
    entityType: "note",
    entityID: oldID,
    payload: { noteID: oldID, replacedBy: newID },
  });
  return true;
}

export function saveExplicit(
  store: Store,
  project: ProjectRow,
  slot: SlotRow,
  statement: string,
  hint?: { type?: NoteType; scope?: Scope; roles?: string[]; allowForgotten?: boolean; config?: Config },
  embedding: EmbeddingOptions = { mode: "hash", dim: 512 },
): SaveResult {
  const clean = stripMemoryPrefix(normalizeWs(statement));
  if (!clean) return { rejected: "vazio" };
  const type = hint?.type ?? inferTypeFromText(clean);
  const explicitGlobal = /\b(todos os projetos|em qualquer projeto|em todos os projetos|globalmente)\b/i.test(clean);
  const explicitProject = /\b(neste projeto|deste projeto|neste reposit[oó]rio|para este projeto|aqui)\b/i.test(clean);
  if (!hint?.scope && explicitGlobal && explicitProject) return { rejected: "escopo_ambiguo" };
  const scope: Scope = hint?.scope ?? (explicitGlobal ? "global" : "projeto");
  const evidence = normalizeWs(slot.user_text).includes(clean) ? clean : normalizeWs(slot.user_text).slice(0, 400);
  return saveVerifiedNote(
    store,
    project,
    slot,
    { statement: clean, type, scope, evidence, files: [], roles: hint?.roles },
    {
      source: "usuario",
      forceStatus: type === "licao" ? "hipotese" : "confirmada",
      allowScopeGlobal: true,
      allowForgotten: hint?.allowForgotten === true,
      config: hint?.config,
    },
    embedding,
  );
}

export type SanitizedNote = Pick<NoteRow, "id" | "type" | "status" | "scope">;

export interface ImpactReport {
  action: "forget" | "purge";
  dryRun: boolean;
  noteIDs: string[];
  counts: Record<string, number>;
  whiteboardPotential: number;
  legacyOrphanResidues?: number;
  limitations: string[];
}

export interface ForgetResult {
  preview: boolean;
  notes: SanitizedNote[];
  deleted: number;
  slotsDeleted: number;
  dryRun?: boolean;
  report?: ImpactReport;
  rejected?: string[];
}

export interface ForgetOptions {
  removeTurns?: boolean;
  config?: Config;
  dryRun?: boolean;
  redactSlots?: boolean;
  removeSuppressionMarkers?: boolean;
  skipTransaction?: boolean;
}

export interface PurgeResult {
  purged: number;
  notes: SanitizedNote[];
  forgottenRemoved: number;
  ledgerEventsRedacted: number;
  referencesRemoved: number;
  slotsDeleted: number;
  dryRun?: boolean;
  report?: ImpactReport;
}

export function findForgetCandidates(store: Store, projectID: string, query: string, limit = 10): NoteRow[] {
  const byID = store.get<NoteRow>("SELECT * FROM notes WHERE id LIKE ? AND valid = 1", [`${query}%`]);
  const hits = searchNotes(store, {
    projectID,
    query,
    includeHypotheses: true,
    includeGlobal: true,
    limit,
  }).map((hit) => hit.note);
  const all = byID ? [byID, ...hits] : hits;
  const seen = new Set<string>();
  return all.filter((note) => (seen.has(note.id) ? false : (seen.add(note.id), true)));
}

function sanitizeNote(note: NoteRow): SanitizedNote {
  return { id: note.id, type: note.type, status: note.status, scope: note.scope };
}

function collectNotesFor(store: Store, projectID: string, noteIDs: string[]): NoteRow[] {
  const byID = new Map<string, NoteRow>();
  for (const id of noteIDs) {
    if (byID.has(id)) continue;
    const note = store.get<NoteRow>(
      "SELECT * FROM notes WHERE id = ? AND (project_id = ? OR scope = 'global')",
      [id, projectID],
    );
    if (note) byID.set(id, note);
  }
  return [...byID.values()];
}

function affectedProjectsFor(store: Store, projectID: string, notes: NoteRow[]): Set<string> {
  const projects = new Set<string>([projectID]);
  for (const note of notes) {
    projects.add(note.project_id);
    if (note.scope === "global") {
      for (const row of store.all<{ id: string }>("SELECT id FROM projects")) projects.add(row.id);
    }
  }
  return projects;
}

function countIn(store: Store, table: string, column: string, values: string[]): number {
  if (values.length === 0) return 0;
  const placeholders = values.map(() => "?").join(",");
  try {
    return store.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IN (${placeholders})`, values)?.n ?? 0;
  } catch {
    return 0;
  }
}

export function buildImpactReport(
  store: Store,
  projectID: string,
  noteRows: NoteRow[],
  action: "forget" | "purge",
): ImpactReport {
  const ids = noteRows.map((note) => note.id);
  const statements = noteRows.map((note) => note.statement).filter(Boolean);
  const projects = [...affectedProjectsFor(store, projectID, noteRows)];
  const placeholders = ids.length ? ids.map(() => "?").join(",") : "'__none__'";
  const counts: Record<string, number> = {
    notes: noteRows.length,
    noteSources: ids.length ? store.get<{ n: number }>(`SELECT COUNT(*) AS n FROM note_sources WHERE note_id IN (${placeholders})`, ids)?.n ?? 0 : 0,
    noteFiles: countIn(store, "note_files", "note_id", ids),
    aliases: countIn(store, "note_aliases", "note_id", ids),
    fts: countIn(store, "notes_fts", "note_id", ids),
    embeddings: countIn(store, "embeddings", "note_id", ids),
    specializations: countIn(store, "agent_specializations", "note_id", ids),
    graphNodes: ids.length
      ? store.get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM graph_nodes WHERE node_type = 'note' AND entity_id IN (${placeholders})`,
          ids,
        )?.n ?? 0
      : 0,
    slots: 0,
    planStepRefs: 0,
    strategyRefs: 0,
    retrievalRefs: 0,
    snapshots: 0,
    knowledgeEntries: 0,
    checkpoints: 0,
    jobs: 0,
    markers: 0,
    ledgerEvents: 0,
    queryEmbeddings: store.get<{ n: number }>("SELECT COUNT(*) AS n FROM query_embeddings")?.n ?? 0,
  };
  for (const project of projects) {
    for (const noteID of ids) {
      counts.strategyRefs = (counts.strategyRefs ?? 0) + store.all<{ n: number }>(
        "SELECT 1 AS n FROM agent_strategies WHERE project_id = ? AND source_note_ids LIKE ?",
        [project, `%${noteID}%`],
      ).length;
      counts.planStepRefs = (counts.planStepRefs ?? 0) + store.all<{ n: number }>(
        "SELECT 1 AS n FROM plan_steps WHERE project_id = ? AND note_ids LIKE ?",
        [project, `%${noteID}%`],
      ).length;
      counts.retrievalRefs = (counts.retrievalRefs ?? 0) + store.all<{ n: number }>(
        "SELECT 1 AS n FROM retrieval_usage WHERE project_id = ? AND note_ids LIKE ?",
        [project, `%${noteID}%`],
      ).length;
    }
    counts.snapshots = (counts.snapshots ?? 0) + (store.get<{ n: number }>("SELECT COUNT(*) AS n FROM project_snapshots WHERE project_id = ?", [project])?.n ?? 0);
    for (const row of store.all<{ knowledge_json: string | null; last_result: string | null }>(
      "SELECT knowledge_json, last_result FROM cognitive_missions WHERE project_id = ?",
      [project],
    )) {
      const raw = `${row.knowledge_json ?? ""}\n${row.last_result ?? ""}`;
      if (statements.some((statement) => raw.includes(statement))) counts.knowledgeEntries = (counts.knowledgeEntries ?? 0) + 1;
    }
    counts.checkpoints = (counts.checkpoints ?? 0) + (store.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM cognitive_checkpoints c JOIN cognitive_missions m ON m.id = c.mission_id WHERE m.project_id = ?",
      [project],
    )?.n ?? 0);
    counts.jobs = (counts.jobs ?? 0) + (store.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE project_id = ? AND state IN ('pendente','rodando')", [project])?.n ?? 0);
    counts.markers = (counts.markers ?? 0) + (store.get<{ n: number }>("SELECT COUNT(*) AS n FROM forgotten_notes WHERE project_id = ?", [project])?.n ?? 0);
    counts.ledgerEvents = (counts.ledgerEvents ?? 0) + (store.get<{ n: number }>("SELECT COUNT(*) AS n FROM ledger_events WHERE project_id = ?", [project])?.n ?? 0);
  }
  const noteFingerprints = statements.flatMap((statement) => statementFingerprint(statement));
  const noteStatementHashes = statements.map((statement) => statementHash(statement));
  const wb = projects.reduce(
    (sum, project) => {
      const res = redactWhiteboardResidues(store, project, statements, {
        dryRun: true,
        fingerprints: noteFingerprints,
        statementHashes: noteStatementHashes,
      });
      return { lines: sum.lines + res.redactedLines, potential: sum.potential + res.potentialResidues };
    },
    { lines: 0, potential: 0 },
  );
  counts.whiteboardLines = wb.lines;
  const orphanScrub = scrubLegacyOrphans(store, {
    statements,
    noteIDs: ids,
    fingerprints: noteFingerprints,
    statementHashes: noteStatementHashes,
    projectIDs: projects,
    matchAnyProject: noteRows.some((note) => note.scope === "global"),
    dryRun: true,
  });
  counts.legacyOrphanEntries = orphanScrub.entriesScanned;
  counts.legacyOrphanResidues = orphanScrub.entriesRedacted;
  return {
    action,
    dryRun: true,
    noteIDs: ids,
    counts,
    whiteboardPotential: wb.potential,
    legacyOrphanResidues: orphanScrub.entriesRedacted,
    limitations: [
      "Backups antigos e histórico Git não são reescritos; passam por reconciliação de supressão antes do uso.",
      "cognitive_events são imutáveis (cadeia de hash) e podem reter referências históricas sem statement novo.",
      "Prompt/cache do modelo principal no OpenCode está fora de controle do memd.",
      "Purge com removeTurns=false redige texto/FTS do slot preservando a linha e conteúdo independente; removeTurns=true remove o slot.",
    ],
  };
}

function upsertSuppressionMarker(
  store: Store,
  config: Config | undefined,
  projectID: string,
  note: NoteRow,
  mode: "forget" | "purge",
): void {
  const hash = statementHash(note.statement);
  const fingerprint = statementFingerprint(note.statement);
  const fingerprintJson = JSON.stringify(fingerprint);
  const ts = now();
  const existing = store.get<{ content_retained: number }>(
    "SELECT content_retained FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?",
    [projectID, hash],
  );
  if (!existing) {
    // Retenção mínima: forget e purge gravam apenas o hash normalizado + fingerprint (sem statement/conteúdo).
    store.run(
      `INSERT INTO forgotten_notes(project_id, statement_hash, statement, content_retained, fingerprint_json, scope, source_note_id, created_at, updated_at)
       VALUES(?, ?, '', 0, ?, ?, ?, ?, ?)`,
      [projectID, hash, fingerprintJson, note.scope, note.id, ts, ts],
    );
    enqueueSuppressionEvent(
      store,
      { projectID, statementHash: hash, op: "suppress", noteID: note.id, scope: note.scope, fingerprint },
      config,
    );
  } else {
    store.run(
      `UPDATE forgotten_notes SET statement = '', content_retained = 0, fingerprint_json = ?, scope = ?, source_note_id = ?, updated_at = ?
        WHERE project_id = ? AND statement_hash = ?`,
      [fingerprintJson, note.scope, note.id, ts, projectID, hash],
    );
    if (latestSuppressionOp(store, projectID, hash) !== "suppress") {
      enqueueSuppressionEvent(
        store,
        { projectID, statementHash: hash, op: "suppress", noteID: note.id, scope: note.scope, fingerprint },
        config,
      );
    }
  }
  void mode;
}

function mergeCleanup(target: RetentionCleanupReport, source: RetentionCleanupReport): void {
  for (const key of Object.keys(target) as Array<keyof RetentionCleanupReport>) {
    target[key] += source[key];
  }
}

function emptyCleanupReport(): RetentionCleanupReport {
  return {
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
}

interface InternalForgetOutcome {
  noteRows: NoteRow[];
  sanitized: SanitizedNote[];
  slotsDeleted: number;
  affectedProjects: Set<string>;
  cleanup: RetentionCleanupReport;
  markersTouched: number;
}

function forgetNotesInternal(
  store: Store,
  projectID: string,
  noteRows: NoteRow[],
  options: ForgetOptions,
  mode: "forget" | "purge",
): InternalForgetOutcome {
  const cleanup = emptyCleanupReport();
  let slotsDeleted = 0;
  let markersTouched = 0;
  const affectedProjects = new Set<string>([projectID]);
  const redactSlots = options.redactSlots ?? true;
  for (const note of noteRows) {
    const noteProjects = new Set<string>([note.project_id]);
    if (note.scope === "global") {
      for (const row of store.all<{ id: string }>("SELECT id FROM projects")) noteProjects.add(row.id);
    }
    noteProjects.add(projectID);
    for (const project of noteProjects) affectedProjects.add(project);
    const report = cleanupDerivedArtifacts(store, {
      projectIDs: [...noteProjects],
      noteIDs: [note.id],
      statements: [note.statement],
      removeTurns: Boolean(options.removeTurns),
      redactSlots,
      matchAnyProject: note.scope === "global",
    });
    mergeCleanup(cleanup, report);
    slotsDeleted += report.slotsDeleted;
    for (const project of noteProjects) {
      upsertSuppressionMarker(store, options.config, project, note, mode);
      markersTouched++;
    }
    if (options.removeSuppressionMarkers) {
      const hash = statementHash(note.statement);
      for (const project of noteProjects) {
        releaseSuppressionMarker(
          store,
          { projectID: project, statementHash: hash, noteID: note.id },
          options.config,
        );
      }
    }
    store.run("DELETE FROM note_sources WHERE note_id = ?", [note.id]);
    store.run("DELETE FROM note_files WHERE note_id = ?", [note.id]);
    store.run("DELETE FROM note_aliases WHERE note_id = ?", [note.id]);
    store.run("DELETE FROM notes WHERE id = ?", [note.id]);
    store.unindexNote(note.id);
    removeEmbedding(store, note.id);
    store.run("UPDATE notes SET replaced_by = NULL WHERE replaced_by = ?", [note.id]);
    const hashForAudit = statementHash(note.statement);
    recordLedgerEvent(store, {
      projectID: note.project_id,
      kind: "note.forgotten",
      entityType: "note",
      entityID: note.id,
      payload: {
        noteID: note.id,
        statementHash: hashForAudit,
        type: note.type,
        status: note.status,
        scope: note.scope,
        mode,
      },
    });
    if (mode === "purge") {
      recordLedgerEvent(store, {
        projectID: note.project_id,
        kind: "note.purged",
        entityType: "note",
        entityID: note.id,
        payload: { noteID: note.id, statementHash: hashForAudit, scope: note.scope },
      });
    }
  }
  for (const project of affectedProjects) invalidateStable(store, project);
  return {
    noteRows,
    sanitized: noteRows.map(sanitizeNote),
    slotsDeleted,
    affectedProjects,
    cleanup,
    markersTouched,
  };
}

export function forgetNotes(
  store: Store,
  projectID: string,
  noteIDs: string[],
  options: ForgetOptions = {},
): ForgetResult {
  const noteRows = collectNotesFor(store, projectID, noteIDs);
  if (options.dryRun) {
    return {
      preview: true,
      notes: noteRows.map(sanitizeNote),
      deleted: 0,
      slotsDeleted: 0,
      dryRun: true,
      report: buildImpactReport(store, projectID, noteRows, "forget"),
    };
  }
  const outcome = options.skipTransaction
    ? forgetNotesInternal(store, projectID, noteRows, options, "forget")
    : store.tx(() => forgetNotesInternal(store, projectID, noteRows, options, "forget"));
  if (options.config) flushSuppressionOutbox(store, options.config);
  maybeScheduleSnapshotRefresh(store, projectID);
  return {
    preview: false,
    notes: outcome.sanitized,
    deleted: outcome.noteRows.length,
    slotsDeleted: outcome.slotsDeleted,
  };
}

export function purgeNotes(
  store: Store,
  projectID: string,
  noteIDs: string[],
  options: ForgetOptions = {},
): PurgeResult {
  const noteRows = collectNotesFor(store, projectID, noteIDs);
  if (options.dryRun) {
    return {
      purged: 0,
      notes: noteRows.map(sanitizeNote),
      forgottenRemoved: 0,
      ledgerEventsRedacted: 0,
      referencesRemoved: 0,
      slotsDeleted: 0,
      dryRun: true,
      report: buildImpactReport(store, projectID, noteRows, "purge"),
    };
  }
  if (noteRows.length === 0) {
    return { purged: 0, notes: [], forgottenRemoved: 0, ledgerEventsRedacted: 0, referencesRemoved: 0, slotsDeleted: 0 };
  }
  const runPurge = () => forgetNotesInternal(store, projectID, noteRows, options, "purge");
  const outcome = options.skipTransaction ? runPurge() : store.tx(runPurge);
  if (options.config) flushSuppressionOutbox(store, options.config);
  maybeScheduleSnapshotRefresh(store, projectID);
  return {
    purged: outcome.noteRows.length,
    notes: outcome.sanitized,
    forgottenRemoved: outcome.markersTouched,
    ledgerEventsRedacted: outcome.cleanup.ledgerEventsRedacted,
    referencesRemoved:
      outcome.cleanup.referencesRemoved +
      outcome.cleanup.graphRemoved +
      outcome.cleanup.specializationsRemoved,
    slotsDeleted: outcome.slotsDeleted,
  };
}

export function archiveNotes(store: Store, projectID: string, noteIDs: string[]): { archived: number; notes: NoteRow[] } {
  const notes: NoteRow[] = [];
  const ts = now();
  for (const id of noteIDs) {
    const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ? AND project_id = ? AND valid = 1", [id, projectID]);
    if (!note) continue;
    store.run("UPDATE notes SET valid = 0, archived = 1, updated_at = ? WHERE id = ?", [ts, id]);
    store.unindexNote(id);
    removeEmbedding(store, id);
    notes.push({ ...note, valid: 0, archived: 1, updated_at: ts });
    recordLedgerEvent(store, {
      projectID,
      kind: "note.archived",
      entityType: "note",
      entityID: id,
      payload: { noteID: id, type: note.type, status: note.status },
    });
  }
  if (notes.length) {
    store.run("DELETE FROM project_snapshots WHERE project_id = ?", [projectID]);
    store.run("DELETE FROM module_snapshots WHERE project_id = ?", [projectID]);
    store.run("DELETE FROM session_snapshot_state WHERE project_id = ?", [projectID]);
    invalidateStable(store, projectID);
    maybeScheduleSnapshotRefresh(store, projectID);
  }
  return { archived: notes.length, notes };
}

export function restoreNotes(
  store: Store,
  projectID: string,
  noteIDs: string[],
  embedding: EmbeddingOptions = { mode: "hash", dim: 512 },
  options: { allowForgotten?: boolean; config?: Config } = {},
): { restored: number; notes: NoteRow[]; rejected?: string[] } {
  const notes: NoteRow[] = [];
  const rejected: string[] = [];
  const ts = now();
  for (const id of noteIDs) {
    const note = store.get<NoteRow>(
      "SELECT * FROM notes WHERE id = ? AND project_id = ? AND valid = 0 AND archived = 1 AND replaced_by IS NULL",
      [id, projectID],
    );
    if (!note) continue;
    const hash = statementHash(note.statement);
    const marker = store.get<{ statement_hash: string }>(
      "SELECT statement_hash FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?",
      [projectID, hash],
    );
    if (marker && options.allowForgotten !== true) {
      rejected.push("nota_esquecida");
      continue;
    }
    if (marker && options.allowForgotten === true) {
      releaseSuppressionMarker(store, { projectID, statementHash: hash, noteID: id }, options.config);
    }
    store.run("UPDATE notes SET valid = 1, archived = 0, updated_at = ? WHERE id = ?", [ts, id]);
    const restored = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [id])!;
    store.indexNote(restored);
    ensureEmbedding(store, restored, embedding.mode, embedding.dim);
    notes.push(restored);
    recordLedgerEvent(store, {
      projectID,
      kind: marker && options.allowForgotten === true ? "note.relearned" : "note.restored",
      entityType: "note",
      entityID: id,
      payload: { noteID: id, statementHash: hash, intentional: true },
    });
  }
  if (notes.length) {
    invalidateStable(store, projectID);
    maybeScheduleSnapshotRefresh(store, projectID);
  }
  if (options.config) flushSuppressionOutbox(store, options.config);
  return { restored: notes.length, notes, ...(rejected.length ? { rejected } : {}) };
}

export function mergeDuplicateNotes(store: Store, projectID: string): number {
  const notes = store.all<NoteRow>(
    "SELECT * FROM notes WHERE project_id = ? AND valid = 1 ORDER BY importance DESC LIMIT 1000",
    [projectID],
  );
  let merged = 0;
  const dead = new Set<string>();
  for (let i = 0; i < notes.length; i++) {
    const a = notes[i]!;
    if (dead.has(a.id)) continue;
    for (let j = i + 1; j < notes.length; j++) {
      const b = notes[j]!;
      if (dead.has(b.id) || a.type !== b.type || a.scope !== b.scope) continue;
      if (jaccard(a.statement, b.statement) < 0.85) continue;
      if (!semanticSignatureCompatible(a.statement, b.statement)) continue;
      const winner = a.status === "confirmada" && b.status !== "confirmada" ? a : b.status === "confirmada" ? b : a;
      const loser = winner.id === a.id ? b : a;
      store.run(
        `UPDATE notes SET times_seen = times_seen + ?, confirmations = confirmations + ?,
                          status = ?, updated_at = ? WHERE id = ?`,
        [loser.times_seen, loser.confirmations, winner.status === "confirmada" || loser.status === "confirmada" ? "confirmada" : "hipotese", now(), winner.id],
      );
      for (const source of sourcesOf(store, loser.id)) {
        addSource(store, winner.id, source.slot_id, source.kind === "origem" ? "confirmacao" : source.kind, source.evidence_type as EvidenceType);
      }
      for (const file of store.all<{ path: string; commit_sha: string }>("SELECT path, commit_sha FROM note_files WHERE note_id = ?", [loser.id])) {
        store.run("INSERT OR IGNORE INTO note_files(note_id, path, commit_sha) VALUES(?, ?, ?)", [winner.id, file.path, file.commit_sha]);
      }
      store.run("UPDATE notes SET valid = 0, replaced_by = ?, updated_at = ? WHERE id = ?", [winner.id, now(), loser.id]);
      recordLedgerEvent(store, {
        projectID,
        kind: "note.merged",
        entityType: "note",
        entityID: winner.id,
        payload: { winnerID: winner.id, loserID: loser.id },
      });
      dead.add(loser.id);
      merged++;
    }
  }
  return merged;
}

export function exportMarkdown(store: Store, projectID: string): string {
  const project = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [projectID]);
  const notes = store.all<NoteRow>(
    "SELECT * FROM notes WHERE project_id = ? AND valid = 1 ORDER BY status DESC, importance DESC, updated_at DESC",
    [projectID],
  );
  const tasks = store.all<{ title: string; state: string; next_steps: string | null }>(
    "SELECT title, state, next_steps FROM tasks WHERE project_id = ? ORDER BY state, updated_at DESC",
    [projectID],
  );
  const lines: string[] = [`# Memória — ${project?.name ?? projectID}`, ""];
  const groups: Record<string, NoteRow[]> = {};
  for (const note of notes) (groups[note.type] ??= []).push(note);
  for (const [type, items] of Object.entries(groups)) {
    lines.push(`## ${type}`, "");
    for (const note of items) {
      const label = note.status === "confirmada" ? "confirmada" : "hipótese";
      const files = store
        .all<{ path: string }>("SELECT path FROM note_files WHERE note_id = ?", [note.id])
        .map((row) => row.path);
      lines.push(`- [${label}] ${note.statement}${files.length ? ` _(arquivos: ${files.join(", ")})_` : ""}`);
    }
    lines.push("");
  }
  if (tasks.length) {
    lines.push("## tarefas", "");
    for (const task of tasks) lines.push(`- [${task.state}] ${task.title}${task.next_steps ? ` — ${task.next_steps}` : ""}`);
    lines.push("");
  }
  return lines.join("\n");
}
