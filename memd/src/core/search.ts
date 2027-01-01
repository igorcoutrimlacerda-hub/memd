import type { NoteRow, SlotRow, Store } from "../db.ts";
import { buildFtsQuery, now } from "../util.ts";
import { vectorSearch } from "./embeddings.ts";
import {
  isSuppressionUncertain,
  redactSuppressedSlot,
  statementHash,
  suppressionHashesForProject,
} from "./retention.ts";
import type { NoteType, SearchHit, SearchOptions } from "./types.ts";
import { compareRankedNotes, explainNoteRanking, noteImportance, rankBoost } from "./ranking.ts";
import { retrievalPolicyNoteBoost, type RetrievalPolicy } from "./retrieval-policy.ts";


function ftsNotes(
  store: Store,
  options: Required<Pick<SearchOptions, "projectID" | "query" | "includeHypotheses" | "includeGlobal" | "limit">> &
    Pick<SearchOptions, "type">,
): Array<{ note: NoteRow; rank: number }> {
  const match = buildFtsQuery(options.query);
  if (!match) return [];
  const where: string[] = ["n.valid = 1"];
  const params: Array<string | number> = [match];
  if (options.includeGlobal) where.push("(n.project_id = ? OR n.scope = 'global')");
  else where.push("n.project_id = ?");
  params.push(options.projectID);
  if (!options.includeHypotheses) where.push("n.status = 'confirmada'");
  if (options.type) {
    where.push("n.type = ?");
    params.push(options.type);
  }
  params.push(options.limit * 4);
  const sql = `
    SELECT n.*, bm25(notes_fts, 0.0, 4.0, 1.0) AS fts_rank
      FROM notes_fts
      JOIN notes n ON n.id = notes_fts.note_id
     WHERE notes_fts MATCH ? AND ${where.join(" AND ")}
     ORDER BY fts_rank
     LIMIT ?`;
  try {
    return store.all<NoteRow & { fts_rank: number }>(sql, params).map((row) => ({ note: row, rank: row.fts_rank }));
  } catch {
    return likeNotes(store, options);
  }
}

function likeNotes(
  store: Store,
  options: Required<Pick<SearchOptions, "projectID" | "query" | "includeHypotheses" | "includeGlobal" | "limit">> &
    Pick<SearchOptions, "type">,
): Array<{ note: NoteRow; rank: number }> {
  const terms = buildFtsQuery(options.query)
    .replaceAll('"', "")
    .replaceAll("*", "")
    .split(" OR ")
    .filter(Boolean);
  if (terms.length === 0) return [];
  const where: string[] = ["n.valid = 1"];
  const params: Array<string | number> = [];
  if (options.includeGlobal) where.push("(n.project_id = ? OR n.scope = 'global')");
  else where.push("n.project_id = ?");
  params.push(options.projectID);
  if (!options.includeHypotheses) where.push("n.status = 'confirmada'");
  if (options.type) {
    where.push("n.type = ?");
    params.push(options.type);
  }
  for (const term of terms) {
    where.push("(n.statement LIKE ? OR n.evidence LIKE ? OR COALESCE(a.aliases, '') LIKE ?)");
    params.push(`%${term}%`, `%${term}%`, `%${term}%`);
  }
  params.push(options.limit * 2);
  return store
    .all<NoteRow>(
      `SELECT n.* FROM notes n LEFT JOIN note_aliases a ON a.note_id = n.id WHERE ${where.join(" AND ")} LIMIT ?`,
      params,
    )
    .map((note, index) => ({ note, rank: index }));
}

export function searchNotes(store: Store, options: SearchOptions): SearchHit[] {
  if (isSuppressionUncertain(store, options.projectID)) return [];
  const limit = options.limit ?? 12;
  const includeGlobal = options.includeGlobal ?? true;
  const includeHypotheses = options.includeHypotheses ?? true;
  const base = ftsNotes(store, {
    projectID: options.projectID,
    query: options.query,
    includeHypotheses,
    includeGlobal,
    limit,
    type: options.type,
  });
  base.sort(
    (a, b) =>
      a.rank - b.rank ||
      compareRankedNotes({ note: a.note, score: 0 }, { note: b.note, score: 0 }),
  );
  const ts = now();
  const policy: RetrievalPolicy | undefined = options.policy;
  const boostOptions = (note: NoteRow) =>
    policy
      ? {
          policyBoost: retrievalPolicyNoteBoost(note, policy, ts),
          policyIntent: policy.intent,
        }
      : {};
  const scores = new Map<string, number>();
  base.forEach((hit, index) => {
    // Reciprocal-rank fusion with a smooth decay: a confirmed note ranked a few
    // positions below a competing hypothesis should still beat it.
    scores.set(
      hit.note.id,
      (1 / (60 + index)) * rankBoost(hit.note, options.projectID, ts, boostOptions(hit.note)),
    );
  });

  if (options.hybrid) {
    const vec = vectorSearch(store, options.projectID, options.query, 512, includeGlobal, limit * 3);
    vec.forEach((hit, index) => {
      const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ? AND valid = 1", [hit.noteID]);
      if (!note) return;
      if (!includeHypotheses && note.status !== "confirmada") return;
      if (options.type && note.type !== options.type) return;
      const rrf = 1 / (60 + index + 1);
      const current = scores.get(hit.noteID) ?? 0;
      scores.set(
        hit.noteID,
        current + rrf * rankBoost(note, options.projectID, ts, boostOptions(note)),
      );
    });
  }

  const suppressedHashes = new Set(
    suppressionHashesForProject(store, options.projectID).map((marker) => marker.hash),
  );
  const notes: SearchHit[] = [];
  for (const [id, score] of scores) {
    const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [id]);
    if (!note) continue;
    if (suppressedHashes.has(statementHash(note.statement))) continue;
    const explanation = explainNoteRanking(note, options.projectID, ts, boostOptions(note));
    notes.push({ note, score, explanation });
  }
  notes.sort(compareRankedNotes);
  return notes.slice(0, limit);
}

export function searchSlots(store: Store, projectID: string, query: string, limit = 5): SlotRow[] {
  if (isSuppressionUncertain(store, projectID)) return [];
  const match = buildFtsQuery(query);
  if (!match) return [];
  const markers = store
    .all<{ statement: string }>("SELECT statement FROM forgotten_notes WHERE project_id = ?", [projectID])
    .map((row) => row.statement)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  try {
    const rows = store.all<SlotRow>(
      `SELECT s.* FROM slots_fts JOIN slots s ON s.id = slots_fts.slot_id
        WHERE slots_fts MATCH ? AND s.project_id = ?
        ORDER BY bm25(slots_fts, 0.0, 3.0, 1.0, 1.0)
        LIMIT ?`,
      [match, projectID, limit],
    );
    const filtered =
      markers.length === 0
        ? rows
        : rows
            .filter((slot) => {
              const text = `${slot.user_text}\n${slot.assistant_text}\n${slot.actions_text}`;
              return !markers.some((statement) => text.includes(statement));
            })
            .slice(0, limit);
    return filtered.map((slot) => redactSuppressedSlot(store, projectID, slot));
  } catch {
    return [];
  }
}

export interface ReflexResult {
  notes: SearchHit[];
  slots: SlotRow[];
}

/** Fast local search at prompt admission. Deterministic, no model, target < 100 ms. */
export function reflex(store: Store, projectID: string, text: string, hybrid = false): ReflexResult {
  const notes = searchNotes(store, {
    projectID,
    query: text,
    limit: 10,
    includeHypotheses: true,
    includeGlobal: true,
    hybrid,
  });
  const slots = searchSlots(store, projectID, text, 4);
  return { notes, slots };
}

export function markNotesUsed(store: Store, ids: string[], ts = now()): string[] {
  const unique = [...new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0))];
  if (unique.length === 0) return [];
  const placeholders = unique.map(() => "?").join(",");
  const notes = store.all<NoteRow>(
    `SELECT * FROM notes WHERE valid = 1 AND id IN (${placeholders}) ORDER BY id ASC`,
    unique,
  );
  const applied: string[] = [];
  const suppressedCache = new Map<string, Set<string>>();
  for (const note of notes) {
    let suppressed = suppressedCache.get(note.project_id);
    if (!suppressed) {
      suppressed = new Set(
        suppressionHashesForProject(store, note.project_id).map((marker) => marker.hash),
      );
      suppressedCache.set(note.project_id, suppressed);
    }
    if (suppressed.has(statementHash(note.statement))) continue;
    const nextUse = note.use_count + 1;
    const updated: NoteRow = { ...note, use_count: nextUse, last_used_at: ts };
    const importance = noteImportance(updated, ts);
    store.run("UPDATE notes SET use_count = ?, last_used_at = ?, importance = ? WHERE id = ? AND valid = 1", [
      nextUse,
      ts,
      importance,
      note.id,
    ]);
    applied.push(note.id);
  }
  return applied;
}
