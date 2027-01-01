import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { defaultConfig, type Config } from "../src/config.ts";
import { Store, type NoteRow, type SlotRow } from "../src/db.ts";
import { createApi } from "../src/http.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import { startTurn, endTurn, slotContext } from "../src/core/turn.ts";
import {
  archiveNotes,
  buildImpactReport,
  exportMarkdown,
  forgetNotes,
  purgeNotes,
  restoreNotes,
  saveExplicit,
  saveVerifiedNote,
  findForgetCandidates,
} from "../src/core/notes.ts";
import {
  reconcileSuppression,
  redactWhiteboardResidues,
  scanSuppressionResidues,
  statementHash,
  syncSuppressionMarkers,
} from "../src/core/retention.ts";
import { searchNotes, searchSlots } from "../src/core/search.ts";
import { ensureEmbedding, vectorSearch } from "../src/core/embeddings.ts";
import { putBoard, getBoard } from "../src/core/whiteboard.ts";
import { buildStableBlock, workingState } from "../src/core/inject.ts";
import { buildProjectSnapshot, getLatestSnapshot, renderSnapshotCompact, renderSnapshotMarkdown } from "../src/snapshot.ts";
import { backupDatabase, verifyBackup } from "../src/core/backup.ts";
import { syncFromGit, flushProjectLedger } from "../src/ledger.ts";
import { Worker } from "../src/jobs.ts";
import { extractTurn } from "../src/extraction.ts";
import { createPlan } from "../src/core/plans.ts";
import { createMission } from "../src/cognition/cos.ts";
import { appendCognitiveEvent, verifyCognitiveEventChain } from "../src/cognition/events.ts";
import { cancelAdminConfirmation, createAdminConfirmation, issueAdminCapability } from "../src/auth.ts";
import { normalizeWs, now, sha1 } from "../src/util.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (!fn) continue;
    try {
      await fn();
    } catch {
      // ignore
    }
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseConfig(dir: string): Config {
  const config = defaultConfig();
  config.db = join(dir, "memoria.db");
  config.tokenFile = join(dir, "token");
  config.backupDir = join(dir, "backups");
  config.git = { ...config.git, enabled: false, repoDir: join(dir, "repos"), syncFromGit: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
  config.llm = { ...config.llm, enabled: false, apiKeyFile: join(dir, "deepseek.key") };
  config.embeddings = { ...config.embeddings, mode: "hash" };
  config.guide = { mode: "off" };
  config.sleep = { ...config.sleep, idleMinutes: 1_000_000, checkEveryMinutes: 1_000_000 };
  config.attention = { ...config.attention, neural: { ...config.attention.neural, enabled: false } };
  config.exclude = [];
  return config;
}

function setup(projectID = "prj_t7", sessionID = "ses_t7", prefix = "memd-t7-") {
  const dir = tempDir(prefix);
  const config = baseConfig(dir);
  const store = new Store(config.db);
  let closed = false;
  cleanups.push(() => {
    if (closed) return;
    closed = true;
    try {
      store.close();
    } catch {
      // ignore
    }
  });
  const directory = join(dir, projectID);
  ensureProject(store, { id: projectID, directory });
  ensureSession(store, { sessionID, projectID, directory });
  return { dir, config, store, projectID, sessionID, project: { id: projectID, directory } };
}

function insertNote(
  store: Store,
  input: { id?: string; projectID: string; statement: string; scope?: string; type?: string; status?: string; embed?: boolean },
): NoteRow {
  const id = input.id ?? `note_e7_${Math.random().toString(16).slice(2, 10)}`;
  const ts = now();
  store.run(
    `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, confirmations, times_seen,
       importance, valid, source, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, 'usuario', 0, 1, 0.7, 1, 'usuario', ?, ?)`,
    [
      id,
      input.projectID,
      input.scope ?? "projeto",
      input.type ?? "decisao",
      input.statement,
      input.status ?? "confirmada",
      input.statement,
      ts,
      ts,
    ],
  );
  const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [id])!;
  store.indexNote(note);
  if (input.embed !== false) {
    store.run(
      "INSERT INTO embeddings(note_id, dim, vec, model, updated_at) VALUES(?, 4, ?, 'hash-v2', ?) ON CONFLICT(note_id) DO UPDATE SET vec = excluded.vec, updated_at = excluded.updated_at",
      [id, Buffer.from(new Float32Array([0.5, 0.5, 0.5, 0.5]).buffer), ts],
    );
  }
  return note;
}

function slotFor(store: Store, config: Config, project: { id: string; directory: string }, sessionID: string, slotID: string, text: string): SlotRow {
  const started = startTurn(store, config, { project, sessionID, slotID, text, ts: now() });
  expect(started.enabled).toBe(true);
  return store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID])!;
}

async function setupHttp(prefix = "memd-t7-http-") {
  const dir = tempDir(prefix);
  const config = baseConfig(dir);
  const store = new Store(config.db);
  cleanups.push(() => store.close());
  const server = createApi({ store, config });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanups.push(() => new Promise<void>((done) => server.close(() => done())));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;
  const token = readFileSync(config.tokenFile, "utf8").trim();
  const post = (path: string, body: unknown, capability?: string) => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    };
    if (capability) {
      headers["x-memd-capability"] = capability;
      headers["x-memd-agent"] = "software-engineer";
    }
    return fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  };
  const get = (path: string) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
  const addProject = (id: string, sessionID: string) => {
    const directory = join(dir, id);
    ensureProject(store, { id, directory });
    ensureSession(store, { sessionID, projectID: id, directory });
    return { id, directory };
  };
  const issueOperational = async (projectID: string, sessionID: string) => {
    const response = await post("/v1/capability/issue", { projectID, sessionID, agent: "software-engineer" });
    expect(response.status).toBe(200);
    return ((await response.json()) as { capability: string }).capability;
  };
  const issueAdminHttp = async (projectID: string, sessionID: string, purpose: string, operation: string, resources: string[]) => {
    const conf = createAdminConfirmation({ store, projectID, sessionID, purpose, operation, resources });
    if (!conf.ok) throw new Error(conf.error);
    const response = await post("/v1/capability/admin", {
      projectID,
      sessionID,
      agent: "software-engineer",
      purpose,
      confirmationID: conf.confirmation.id,
      operation,
      resources,
    });
    expect(response.status).toBe(200);
    return {
      capability: ((await response.json()) as { capability: string }).capability,
      confirmationID: conf.confirmation.id,
    };
  };
  return { dir, config, store, base, token, post, get, addProject, issueOperational, issueAdminHttp };
}

function bucketCounts(store: Store, tables: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const table of tables) {
    try {
      out[table] = store.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0;
    } catch {
      out[table] = 0;
    }
  }
  return out;
}

describe("E7 v0.8 — privacidade, esquecimento e retenção (T7.1–T7.36)", () => {
  test("T7.1 arquivar e restaurar nota (fora de busca/FTS/embedding/injeção; volta ao restaurar; audit)", () => {
    const { store, config, projectID, project, sessionID } = setup("prj_t71", "ses_t71");
    const note = insertNote(store, { projectID, statement: "Sempre usar quatro espacos no projeto t71" });
    expect(searchNotes(store, { projectID, query: "quatro espacos", limit: 5 }).some((h) => h.note.id === note.id)).toBe(true);
    expect(buildStableBlock(store, store.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!, config)).toContain("quatro espacos");
    const archived = archiveNotes(store, projectID, [note.id]);
    expect(archived.archived).toBe(1);
    expect(searchNotes(store, { projectID, query: "quatro espacos", limit: 5 }).some((h) => h.note.id === note.id)).toBe(false);
    expect(store.get("SELECT 1 AS n FROM notes_fts WHERE note_id = ?", [note.id])).toBeUndefined();
    expect(store.get("SELECT 1 AS n FROM embeddings WHERE note_id = ?", [note.id])).toBeUndefined();
    expect(store.get("SELECT 1 AS n FROM ledger_events WHERE project_id = ? AND kind = 'note.archived'", [projectID])).toBeDefined();
    const restored = restoreNotes(store, projectID, [note.id], { mode: "hash", dim: 512 });
    expect(restored.restored).toBe(1);
    expect(searchNotes(store, { projectID, query: "quatro espacos", limit: 5 }).some((h) => h.note.id === note.id)).toBe(true);
    expect(buildStableBlock(store, store.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!, config)).toContain("quatro espacos");
    expect(store.get("SELECT 1 AS n FROM ledger_events WHERE project_id = ? AND kind = 'note.restored'", [projectID])).toBeDefined();
    void project;
    void sessionID;
  });

  test("T7.2 substituir decisão antiga (replaces/replaced_by; busca só nova)", () => {
    const { store, config, projectID, project, sessionID } = setup("prj_t72", "ses_t72");
    const slot = slotFor(store, config, project, sessionID, "slot_t72", "Sempre usar tabs no projeto t72");
    const oldSaved = saveExplicit(store, store.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!, slot, "Sempre usar espacos no projeto t72");
    expect(oldSaved.note).toBeDefined();
    const oldID = oldSaved.note!.id;
    const newStatement = "Sempre usar tabs no projeto t72";
    const savedNew = saveVerifiedNote(
      store,
      store.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!,
      slot,
      { statement: newStatement, type: "decisao", scope: "projeto", evidence: newStatement, replaces: oldID },
      { source: "usuario", forceStatus: "confirmada" },
      { mode: "hash", dim: 512 },
    );
    expect(savedNew.note).toBeDefined();
    const old = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [oldID])!;
    expect(old.valid).toBe(0);
    expect(old.replaced_by).toBe(savedNew.note!.id);
    const hits = searchNotes(store, { projectID, query: "tabs espacos t72", limit: 10 });
    expect(hits.some((h) => h.note.id === oldID)).toBe(false);
    expect(buildStableBlock(store, store.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!, config)).not.toContain("usar espacos");
    expect(buildStableBlock(store, store.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!, config)).toContain("usar tabs");
  });

  test("T7.3 esquecer nota local remove todos os derivados rastreáveis e audita sem statement", () => {
    const { store, config, projectID } = setup("prj_t73", "ses_t73");
    const statement = "Sempre manter regra local t73 alpha beta";
    const note = insertNote(store, { projectID, statement });
    const slot = slotFor(store, config, { id: projectID, directory: join(store.metaGet("noop") ?? "", "") }, "ses_t73", "slot_t73", statement).id;
    store.run("INSERT OR IGNORE INTO note_sources(note_id, slot_id, kind, evidence_type) VALUES(?, ?, 'origem', 'usuario')", [note.id, slot]);
    store.run("INSERT INTO note_files(note_id, path, commit_sha) VALUES(?, 'src/a.ts', '')", [note.id]);
    store.run("INSERT INTO note_aliases(note_id, aliases, model, updated_at) VALUES(?, 'regra local', 'teste', ?)", [note.id, now()]);
    store.run("INSERT INTO graph_nodes(id, project_id, node_type, entity_id, label, module_path, metadata_json, updated_at) VALUES('gn_e7', ?, 'note', ?, ?, '', '{}', ?)", [projectID, note.id, statement, now()]);
    store.run("INSERT INTO graph_edges(id, project_id, from_node_id, to_node_id, relation, weight, metadata_json, updated_at) VALUES('ge_e7', ?, 'gn_e7', 'gn_other', 'about', 1, '{}', ?)", [projectID, now()]);
    store.run("INSERT INTO agent_specializations(id, project_id, note_id, role, scope, reason, origin_project_ids, promoted_at, updated_at) VALUES('sp_e7', ?, ?, 'builder', 'agente', 't', '[]', ?, ?)", [projectID, note.id, now(), now()]);
    store.run("INSERT INTO plan_steps(id, plan_id, project_id, title, note_ids, created_at, updated_at) VALUES('st_e7', 'pl_e7', ?, 'Etapa', ?, ?, ?)", [projectID, JSON.stringify([note.id, "note_keep"]), now(), now()]);
    store.run("INSERT INTO agent_strategies(id, project_id, title, source_note_ids, created_at, updated_at) VALUES('str_e7', ?, 'Estrategia', ?, ?, ?)", [projectID, JSON.stringify([note.id, "note_keep"]), now(), now()]);
    store.run("INSERT INTO retrieval_usage(id, project_id, session_id, slot_id, note_ids, created_at, updated_at) VALUES('ru_e7', ?, 's', 'sl', ?, ?, ?)", [projectID, JSON.stringify([note.id]), now(), now()]);
    store.run(
      "INSERT INTO memory_outcomes(id, project_id, plan_id, step_id, session_id, outcome, note_ids, created_at) VALUES('mo_e7', ?, 'pl_t73', 'st_t73', 's', 'ok', ?, ?)",
      [projectID, JSON.stringify([note.id]), now()],
    );
    store.run("INSERT INTO memory_utility(project_id, entity_type, entity_id, score, updated_at) VALUES(?, 'note', ?, 0.5, ?)", [projectID, note.id, now()]);
    store.run("INSERT INTO trigger_events(id, project_id, session_id, ts, signal, query, action, outcome, note_ids, created_at) VALUES('tr_e7', ?, 's', ?, 'manual', 'q', 'injete', 'pendente', ?, ?)", [projectID, now(), JSON.stringify([note.id]), now()]);
    store.run("INSERT INTO ledger_events(id, project_id, ts, kind, entity_type, entity_id, payload, created_at, updated_at) VALUES('le_e7', ?, ?, 'note.created', 'note', ?, ?, ?, ?)", [projectID, now(), note.id, JSON.stringify({ noteID: note.id, statement }), now(), now()]);
    store.run("UPDATE slots SET reflex_json = ? WHERE id = ?", [JSON.stringify([note.id]), slot]);
    const result = forgetNotes(store, projectID, [note.id], { config });
    expect(result.deleted).toBe(1);
    expect(JSON.stringify(result)).not.toContain(statement);
    for (const table of ["notes", "note_sources", "note_files", "note_aliases", "embeddings", "note_aliases", "agent_specializations", "memory_utility"]) {
      expect(store.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${table === "notes" ? "id" : table === "memory_utility" ? "entity_id" : "note_id"} = ?`, [table === "notes" ? note.id : table === "memory_utility" ? note.id : note.id])?.n ?? 0).toBe(0);
    }
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes_fts WHERE note_id = ?", [note.id])?.n ?? 0).toBe(0);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM graph_nodes WHERE entity_id = ?", [note.id])?.n ?? 0).toBe(0);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM graph_edges WHERE from_node_id = 'gn_e7'")?.n ?? 0).toBe(0);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM plan_steps WHERE note_ids LIKE ?", [`%${note.id}%`])?.n ?? 0).toBe(0);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM agent_strategies WHERE source_note_ids LIKE ?", [`%${note.id}%`])?.n ?? 0).toBe(0);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM retrieval_usage WHERE note_ids LIKE ?", [`%${note.id}%`])?.n ?? 0).toBe(0);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM memory_outcomes WHERE note_ids LIKE ?", [`%${note.id}%`])?.n ?? 0).toBe(0);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM trigger_events WHERE note_ids LIKE ?", [`%${note.id}%`])?.n ?? 0).toBe(0);
    expect(store.get<{ reflex_json: string }>("SELECT reflex_json FROM slots WHERE id = ?", [slot])?.reflex_json ?? "").not.toContain(note.id);
    const marker = store.get<{ statement: string; statement_hash: string }>("SELECT statement, statement_hash FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [projectID, statementHash(statement)]);
    expect(marker?.statement_hash).toBe(statementHash(statement));
    const audit = store.get<{ payload: string }>("SELECT payload FROM ledger_events WHERE project_id = ? AND kind = 'note.forgotten'", [projectID]);
    expect(audit?.payload ?? "").not.toContain(statement);
    const oldEvent = store.get<{ payload: string }>("SELECT payload FROM ledger_events WHERE id = 'le_e7'");
    expect(oldEvent?.payload ?? "").not.toContain(statement);
    expect(oldEvent?.payload ?? "").toContain("[removido]");
  });

  test("T7.4 esquecer nota global remove de todos os projetos e cria marcadores em todos", () => {
    const { store, config, projectID } = setup("prj_t74_a", "ses_t74_a");
    const dir = tempDir("memd-t74-b-");
    ensureProject(store, { id: "prj_t74_b", directory: join(dir, "b") });
    ensureSession(store, { sessionID: "ses_t74_b", projectID: "prj_t74_b", directory: join(dir, "b") });
    const statement = "Sempre aplicar regra global t74 em todos os projetos";
    const note = insertNote(store, { projectID, statement, scope: "global" });
    expect(searchNotes(store, { projectID: "prj_t74_b", query: "regra global t74", limit: 5 }).some((h) => h.note.id === note.id)).toBe(true);
    const result = forgetNotes(store, "prj_t74_b", [note.id], { config });
    expect(result.deleted).toBe(1);
    expect(searchNotes(store, { projectID, query: "regra global t74", limit: 5 }).some((h) => h.note.id === note.id)).toBe(false);
    expect(searchNotes(store, { projectID: "prj_t74_b", query: "regra global t74", limit: 5 }).some((h) => h.note.id === note.id)).toBe(false);
    for (const project of [projectID, "prj_t74_b"]) {
      expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [project, statementHash(statement)])?.n ?? 0).toBe(1);
    }
  });

  test("T7.5 preservar nota independente de outro projeto", () => {
    const { store, config, projectID } = setup("prj_t75_a", "ses_t75_a");
    const dir = tempDir("memd-t75-b-");
    ensureProject(store, { id: "prj_t75_b", directory: join(dir, "b") });
    ensureSession(store, { sessionID: "ses_t75_b", projectID: "prj_t75_b", directory: join(dir, "b") });
    const noteA = insertNote(store, { projectID, statement: "Sempre usar regra exclusiva t75 A" });
    const noteB = insertNote(store, { projectID: "prj_t75_b", statement: "Sempre usar regra exclusiva t75 B" });
    forgetNotes(store, projectID, [noteA.id], { config });
    expect(searchNotes(store, { projectID: "prj_t75_b", query: "regra exclusiva t75", limit: 5 }).some((h) => h.note.id === noteB.id)).toBe(true);
    expect(searchNotes(store, { projectID, query: "regra exclusiva t75", limit: 5 }).some((h) => h.note.id === noteB.id)).toBe(false);
  });

  test("T7.6 invalidar bloco estável da sessão", () => {
    const { store, config, projectID } = setup("prj_t76", "ses_t76");
    const statement = "Sempre manter preferencia estavel t76";
    const note = insertNote(store, { projectID, statement });
    const session = store.get<{ id: string }>("SELECT id FROM sessions WHERE project_id = ?", [projectID])!;
    store.run("UPDATE sessions SET stable_text = ?, stable_hash = ?, stable_tokens = 99 WHERE id = ?", [`bloco ${statement}`, sha1(statement), session.id]);
    const projectRow = store.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!;
    expect(buildStableBlock(store, projectRow, config)).toContain(statement);
    forgetNotes(store, projectID, [note.id], { config });
    const after = store.get<{ stable_text: string | null; stable_hash: string | null; stable_tokens: number | null }>("SELECT stable_text, stable_hash, stable_tokens FROM sessions WHERE id = ?", [session.id]);
    expect(after?.stable_text ?? null).toBeNull();
    expect(after?.stable_hash ?? null).toBeNull();
    expect(after?.stable_tokens ?? null).toBeNull();
    expect(buildStableBlock(store, projectRow, config)).not.toContain(statement);
  });

  test("T7.7 cache de injeção/snapshot invalidado (hash muda; sem conteúdo em sessions/snapshots)", () => {
    const { store, config, projectID, project, sessionID } = setup("prj_t77", "ses_t77");
    const note = insertNote(store, { projectID, statement: "Sempre usar regra cache t77" });
    const built1 = buildProjectSnapshot(store, projectID);
    const stableBefore = buildStableBlock(store, store.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!, config);
    const hashBefore = sha1(stableBefore);
    forgetNotes(store, projectID, [note.id], { config });
    const stableAfter = buildStableBlock(store, store.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!, config);
    expect(stableAfter).not.toContain("regra cache t77");
    expect(sha1(stableAfter)).not.toBe(hashBefore);
    expect(JSON.stringify(store.all("SELECT * FROM project_snapshots WHERE project_id = ?", [projectID]))).not.toContain("regra cache t77");
    const rebuilt = buildProjectSnapshot(store, projectID);
    expect(JSON.stringify(rebuilt?.snapshot ?? {})).not.toContain("regra cache t77");
    void built1;
    void project;
    void sessionID;
  });

  test("T7.8 remover resultados FTS e não ressuscitar em reindexação", () => {
    const { store, config, projectID } = setup("prj_t78", "ses_t78");
    const note = insertNote(store, { projectID, statement: "Sempre usar termo fts unico t78" });
    expect(searchNotes(store, { projectID, query: "termo fts unico", limit: 5 }).some((h) => h.note.id === note.id)).toBe(true);
    forgetNotes(store, projectID, [note.id], { config });
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes_fts WHERE note_id = ?", [note.id])?.n ?? 0).toBe(0);
    expect(searchNotes(store, { projectID, query: "termo fts unico", limit: 5 }).some((h) => h.note.id === note.id)).toBe(false);
    store.indexNote(note);
    expect(searchNotes(store, { projectID, query: "termo fts unico", limit: 5 }).some((h) => h.note.id === note.id)).toBe(false);
  });

  test("T7.9 remover embeddings e query_embeddings pertinentes", () => {
    const { store, config, projectID } = setup("prj_t79", "ses_t79");
    const note = insertNote(store, { projectID, statement: "Sempre usar embedding vetorial t79" });
    ensureEmbedding(store, note, "hash", 512);
    store.run("INSERT OR REPLACE INTO query_embeddings(query_hash, model, dim, vec, created_at) VALUES('qh_e7', 'm', 4, ?, ?)", [Buffer.from(new Float32Array([1, 0, 0, 0]).buffer), now()]);
    expect(vectorSearch(store, projectID, "Sempre usar embedding vetorial t79", 512, true, 5).some((h) => h.noteID === note.id)).toBe(true);
    forgetNotes(store, projectID, [note.id], { config });
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM embeddings WHERE note_id = ?", [note.id])?.n ?? 0).toBe(0);
    expect(vectorSearch(store, projectID, "Sempre usar embedding vetorial t79", 512, true, 5).some((h) => h.noteID === note.id)).toBe(false);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM query_embeddings")?.n ?? 0).toBe(0);
  });

  test("T7.10 remover aliases derivados e impedir regravação posterior", () => {
    const { store, config, projectID } = setup("prj_t710", "ses_t710");
    const note = insertNote(store, { projectID, statement: "Sempre usar alias unico t710" });
    store.run("INSERT INTO note_aliases(note_id, aliases, model, updated_at) VALUES(?, 'sinonimo t710', 'teste', ?)", [note.id, now()]);
    forgetNotes(store, projectID, [note.id], { config });
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM note_aliases WHERE note_id = ?", [note.id])?.n ?? 0).toBe(0);
    expect(searchNotes(store, { projectID, query: "sinonimo t710", limit: 5 }).some((h) => h.note.id === note.id)).toBe(false);
    store.run("INSERT OR REPLACE INTO note_aliases(note_id, aliases, model, updated_at) VALUES(?, 'x', 'm', ?)", [note.id, now()]);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM note_aliases a JOIN notes n ON n.id = a.note_id WHERE a.note_id = ?", [note.id])?.n ?? 0).toBe(0);
  });

  test("T7.11 remover referências do grafo", () => {
    const { store, config, projectID } = setup("prj_t711", "ses_t711");
    const note = insertNote(store, { projectID, statement: "Sempre usar regra grafo t711" });
    store.run("INSERT INTO graph_nodes(id, project_id, node_type, entity_id, label, module_path, metadata_json, updated_at) VALUES('gn_t711', ?, 'note', ?, ?, '', '{}', ?)", [projectID, note.id, note.statement, now()]);
    store.run("INSERT INTO graph_edges(id, project_id, from_node_id, to_node_id, relation, weight, metadata_json, updated_at) VALUES('ge_t711', ?, 'gn_t711', 'gn_x', 'about', 1, '{}', ?)", [projectID, now()]);
    forgetNotes(store, projectID, [note.id], { config });
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM graph_nodes WHERE entity_id = ?", [note.id])?.n ?? 0).toBe(0);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM graph_edges WHERE from_node_id = 'gn_t711'")?.n ?? 0).toBe(0);
    const rebuilt = buildProjectSnapshot(store, projectID);
    expect(JSON.stringify(rebuilt?.snapshot ?? {})).not.toContain("regra grafo t711");
  });

  test("T7.12 invalidar snapshot derivado e sessão snapshot state", () => {
    const { store, config, projectID, sessionID } = setup("prj_t712", "ses_t712");
    const note = insertNote(store, { projectID, statement: "Sempre usar regra snapshot t712" });
    buildProjectSnapshot(store, projectID);
    expect(getLatestSnapshot(store, projectID)).toBeDefined();
    store.run("INSERT OR REPLACE INTO session_snapshot_state(session_id, project_id, version_injected, turn_count, updated_at) VALUES(?, ?, 1, 1, ?)", [sessionID, projectID, now()]);
    forgetNotes(store, projectID, [note.id], { config });
    expect(getLatestSnapshot(store, projectID)).toBeUndefined();
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM session_snapshot_state WHERE project_id = ?", [projectID])?.n ?? 0).toBe(0);
    const rebuilt = buildProjectSnapshot(store, projectID)!;
    expect(renderSnapshotMarkdown(rebuilt.snapshot)).not.toContain("regra snapshot t712");
    expect(renderSnapshotCompact(rebuilt.snapshot, "software-engineer", 220)).not.toContain("regra snapshot t712");
  });

  test("T7.13 preservar whiteboard independente", () => {
    const { store, config, projectID } = setup("prj_t713", "ses_t713");
    const note = insertNote(store, { projectID, statement: "Sempre usar regra wb t713" });
    putBoard(store, projectID, "ses_t713", "primeira linha independente\nsegunda linha independente");
    forgetNotes(store, projectID, [note.id], { config });
    const board = getBoard(store, projectID, "ses_t713");
    expect(board?.content).toContain("primeira linha independente");
    expect(board?.content).toContain("segunda linha independente");
  });

  test("T7.14 detectar e redigir trecho derivado no whiteboard preservando trecho independente", () => {
    const { store, config, projectID } = setup("prj_t714", "ses_t714");
    const note = insertNote(store, { projectID, statement: "Sempre usar regra derivada wb t714" });
    putBoard(store, projectID, "ses_t714", "contexto independente\nSempre usar regra derivada wb t714 no quadro\nlinha final independente");
    const preview = buildImpactReport(store, projectID, [note], "forget");
    expect(preview.counts.whiteboardLines ?? 0).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(preview)).not.toContain(note.statement);
    forgetNotes(store, projectID, [note.id], { config });
    const board = getBoard(store, projectID, "ses_t714")!;
    expect(board.content).not.toContain("regra derivada wb t714");
    expect(board.content).toContain("contexto independente");
    expect(board.content).toContain("linha final independente");
    putBoard(store, projectID, "ses_t714b", "prefixo independente; Sempre usar regra derivada wb t714; sufixo independente");
    const res = redactWhiteboardResidues(store, projectID, ["Sempre usar regra derivada wb t714"]);
    expect(res.redactedLines).toBeGreaterThanOrEqual(1);
    const mixed = getBoard(store, projectID, "ses_t714b")!;
    expect(mixed.content).toContain("prefixo independente");
    expect(mixed.content).toContain("sufixo independente");
    expect(mixed.content).not.toContain("regra derivada wb t714");
  });

  test("T7.15 impedir reaprendizagem por extração/modelo (hash normalizado suprimido)", async () => {
    const { store, config, projectID, project, sessionID } = setup("prj_t715", "ses_t715");
    const statement = "Sempre rodar bun test t715";
    const slot1 = slotFor(store, config, project, sessionID, "slot_t715", statement);
    const saved = saveExplicit(store, store.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!, slot1, statement);
    expect(saved.note).toBeDefined();
    forgetNotes(store, projectID, [saved.note!.id], { config });
    const direct = saveVerifiedNote(
      store,
      store.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!,
      slot1,
      { statement: statement.toUpperCase(), type: "preferencia", scope: "projeto", evidence: statement },
      { source: "extrator" },
      { mode: "hash", dim: 512 },
    );
    expect(direct.rejected).toBe("nota_esquecida");
    const slot2 = slotFor(store, config, project, sessionID, "slot_t715b", statement);
    const result = await extractTurn(store, config, slot2.id, undefined, { projectID, sessionID });
    expect(result.notes).toBe(0);
    expect(result.skipped).toBe(true);
    expect(result.skipReason).toBe("nota_esquecida");
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE project_id = ? AND lower(statement) = lower(?)", [projectID, statement])?.n ?? 0).toBe(0);
  });

  test("T7.16 impedir reimportação automática via Git após esquecimento/purga", () => {
    const { store, config, projectID } = setup("prj_t716", "ses_t716");
    const statement = "Sempre usar nota importada git t716";
    const note = insertNote(store, { projectID, statement });
    forgetNotes(store, projectID, [note.id], { config });
    const repoDir = join(config.git.repoDir, projectID);
    mkdirSync(join(repoDir, ".git"), { recursive: true });
    mkdirSync(join(repoDir, "notes"), { recursive: true });
    const snapshot = {
      id: "note_import_t716",
      project_id: projectID,
      scope: "projeto",
      type: "decisao",
      statement,
      status: "confirmada",
      evidence: statement,
      evidence_type: "usuario",
      valid: 1,
      confirmations: 0,
      times_seen: 1,
      importance: 0.7,
      source: "sync",
      created_at: now(),
      updated_at: now(),
    };
    writeFileSync(join(repoDir, "notes", "note_import_t716.json"), JSON.stringify(snapshot));
    config.git = { ...config.git, enabled: true, syncFromGit: true };
    const sync = syncFromGit(store, config, projectID);
    expect(sync.notes).toBe(0);
    expect(sync.errors.some((error) => error.includes("nota_esquecida"))).toBe(true);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE id = 'note_import_t716'")?.n ?? 0).toBe(0);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [projectID, statementHash(statement)])?.n ?? 0).toBe(1);
    expect(scanSuppressionResidues(store, config, projectID).markers).toBeGreaterThanOrEqual(1);
  });

  test("T7.17 restauração de backup antigo passa por reconcileSuppression antes de expor", () => {
    const { store, config, projectID, dir } = setup("prj_t717", "ses_t717");
    const statement = "Sempre usar nota backup antigo t717";
    const note = insertNote(store, { projectID, statement });
    const backup = backupDatabase(store, config, { destinationDir: join(config.backupDir, "manual") });
    expect(backup.ok).toBe(true);
    forgetNotes(store, projectID, [note.id], { config });
    const restoredPath = join(dir, "backup-restored.db");
    copyFileSync(backup.backupPath, restoredPath);
    const restoredStore = new Store(restoredPath);
    let closed = false;
    cleanups.push(() => {
      if (closed) return;
      closed = true;
      try {
        restoredStore.close();
      } catch {
        // ignore
      }
    });
    // O backup pré-forget ainda contém a nota (cópia física); reconcile aplica a supressão antes de expor.
    expect(restoredStore.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE project_id = ? AND statement = ?", [projectID, statement])?.n ?? 0).toBe(1);
    const reconciled = reconcileSuppression(restoredStore, config, projectID);
    expect(reconciled.suppressedNotes).toBeGreaterThanOrEqual(1);
    expect(restoredStore.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE project_id = ? AND statement = ?", [projectID, statement])?.n ?? 0).toBe(0);
    expect(searchNotes(restoredStore, { projectID, query: "backup antigo t717", limit: 5 }).some((h) => h.note.id === note.id)).toBe(false);
    expect(existsSync(backup.backupPath)).toBe(true);
  });

  test("T7.18 job pendente durante esquecimento não recria nota", async () => {
    const { store, config, projectID, project, sessionID } = setup("prj_t718", "ses_t718");
    const statement = "Sempre rodar bun test t718";
    const slot = slotFor(store, config, project, sessionID, "slot_t718", statement);
    const saved = saveExplicit(store, store.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!, slot, statement);
    expect(saved.note).toBeDefined();
    const ended = endTurn(store, config, { project, sessionID, slotID: slot.id, assistantText: "ok", tools: [], ts: now() });
    expect(ended.jobID).toBeTruthy();
    forgetNotes(store, projectID, [saved.note!.id], { config });
    const worker = new Worker(store, config);
    await worker.tick();
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE project_id = ? AND statement LIKE ?", [projectID, "%t718%"])?.n ?? 0).toBe(0);
    const job = store.get<{ state: string; outcome: string | null }>("SELECT state, outcome FROM jobs WHERE id = ?", [ended.jobID ?? ""]);
    expect(job).toBeDefined();
    expect(["concluido", "descartado", "falhou"]).toContain(job?.state ?? "");
    expect(job?.state).not.toBe("pendente");
  });

  test("T7.19 resposta auxiliar em voo durante esquecimento é descartada sem creditar", async () => {
    const { store, config, projectID, project, sessionID } = setup("prj_t719", "ses_t719");
    const statement = "Sempre usar regra em voo t719";
    const slot = slotFor(store, config, project, sessionID, "slot_t719", statement);
    const existing = saveExplicit(store, store.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!, slot, statement);
    expect(existing.note).toBeDefined();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        markStarted();
        await gate;
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ notes: [{ statement, type: "fato", scope: "projeto", evidence: statement }], tasks: [] }) } }],
          usage: { prompt_tokens: 6, completion_tokens: 4 },
        });
      },
    });
    cleanups.push(() => server.stop(true));
    process.env.MEMD_T7_KEY = "fake";
    cleanups.push(() => {
      delete process.env.MEMD_T7_KEY;
    });
    config.llm = {
      ...config.llm,
      enabled: true,
      provider: "deepseek",
      apiBase: `http://127.0.0.1:${server.port}`,
      apiKeyEnv: "MEMD_T7_KEY",
      modelID: "fake",
      skipTrivialTurns: false,
      maxAuxCallsPerDay: 100,
      maxAuxTokensPerDay: 1_000_000,
      timeoutMs: 5000,
    };
    const slot2 = slotFor(store, config, project, sessionID, "slot_t719b", statement);
    const processing = extractTurn(store, config, slot2.id, undefined, { projectID, sessionID });
    await started;
    forgetNotes(store, projectID, [existing.note!.id], { config });
    release();
    const result = await processing;
    expect(result.skipped).toBe(true);
    expect([ "conteudo_alterado", "nota_esquecida", "revisao_divergente" ]).toContain(result.skipReason ?? "");
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE project_id = ? AND statement LIKE ?", [projectID, "%t719%"])?.n ?? 0).toBe(0);
    const call = store.get<{ applied: number; discard_reason: string | null }>(
      "SELECT applied, discard_reason FROM model_calls WHERE source = 'extract_turn' ORDER BY rowid DESC LIMIT 1",
    );
    expect(call?.applied).toBe(0);
    expect(call?.discard_reason ?? "").not.toBe("");
  });

  test("T7.20 esquecimento durante sessão ativa limpa stable/board/snapshot antigos", () => {
    const { store, config, projectID, sessionID, project } = setup("prj_t720", "ses_t720");
    const statement = "Sempre usar regra sessao ativa t720";
    const note = insertNote(store, { projectID, statement });
    putBoard(store, projectID, sessionID, `board ${statement}`);
    buildProjectSnapshot(store, projectID);
    store.run("UPDATE sessions SET stable_text = ?, stable_hash = ?, stable_tokens = 10 WHERE id = ?", [`stable ${statement}`, sha1(statement), sessionID]);
    forgetNotes(store, projectID, [note.id], { config });
    const row = store.get<{ stable_text: string | null; stable_hash: string | null; stable_tokens: number | null }>("SELECT stable_text, stable_hash, stable_tokens FROM sessions WHERE id = ?", [sessionID]);
    expect(row?.stable_text ?? null).toBeNull();
    expect(row?.stable_hash ?? null).toBeNull();
    expect(row?.stable_tokens ?? null).toBeNull();
    expect(getBoard(store, projectID, sessionID)?.content ?? "").not.toContain(statement);
    expect(getLatestSnapshot(store, projectID)).toBeUndefined();
    const projectRow = store.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!;
    expect(buildStableBlock(store, projectRow, config)).not.toContain(statement);
    expect(workingState(store, projectID, sessionID)).not.toContain(statement);
    const slot = slotFor(store, config, project, sessionID, "slot_t720", statement);
    expect(slotContext(store, slot.id, { projectID, sessionID })).not.toContain(statement);
  });

  test("T7.21 reinicialização após esquecimento mantém supressão e não ressuscita nota", () => {
    const { dir, config, projectID, sessionID } = setup("prj_t721", "ses_t721");
    const store1 = new Store(config.db);
    ensureProject(store1, { id: projectID, directory: join(dir, projectID) });
    ensureSession(store1, { sessionID, projectID, directory: join(dir, projectID) });
    const statement = "Sempre usar regra reinicio t721";
    const note = insertNote(store1, { projectID, statement });
    forgetNotes(store1, projectID, [note.id], { config });
    store1.close();
    const store2 = new Store(config.db);
    cleanups.push(() => store2.close());
    reconcileSuppression(store2, config, projectID);
    expect(store2.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE project_id = ? AND statement = ?", [projectID, statement])?.n ?? 0).toBe(0);
    expect(store2.get<{ n: number }>("SELECT COUNT(*) AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [projectID, statementHash(statement)])?.n ?? 0).toBe(1);
    expect(searchNotes(store2, { projectID, query: "reinicio t721", limit: 5 }).some((h) => h.note.statement === statement)).toBe(false);
  });

  test("T7.22 purge sem autorização administrativa é negado sem mutação", async () => {
    const ctx = await setupHttp("memd-t722-");
    const project = ctx.addProject("prj_t722", "ses_t722");
    const oper = await ctx.issueOperational(project.id, "ses_t722");
    const remember = await ctx.post("/v1/remember", { project, sessionID: "ses_t722", text: "Sempre manter nota purge t722" }, oper);
    expect(remember.status).toBe(200);
    const noteID = ((await remember.json()) as any).note.id as string;
    const noCap = await ctx.post("/v1/notes/purge", { projectID: project.id, noteIDs: [noteID], confirm: true });
    expect(noCap.status).toBe(403);
    const operCap = await ctx.post("/v1/notes/purge", { projectID: project.id, noteIDs: [noteID], confirm: true }, oper);
    expect(operCap.status).toBe(403);
    expect(((await operCap.json()) as any).error).toBe("capability_permissao_negada");
    const admin = await ctx.issueAdminHttp(project.id, "ses_t722", "notes_purge", "notes:purge", [noteID]);
    const noConfirm = await ctx.post("/v1/notes/purge", { projectID: project.id, noteIDs: [noteID] }, admin.capability);
    expect(noConfirm.status).toBe(400);
    expect(ctx.store.get("SELECT 1 AS n FROM notes WHERE id = ?", [noteID])).toBeDefined();
  });

  test("T7.23 purge com autorização válida limpa derivados, mantém hash mínimo e recibo sanitizado", async () => {
    const ctx = await setupHttp("memd-t723-");
    const project = ctx.addProject("prj_t723", "ses_t723");
    const oper = await ctx.issueOperational(project.id, "ses_t723");
    const statement = "SEGREDO_T7_23_NOTa_PURGE";
    const remember = await ctx.post("/v1/remember", { project, sessionID: "ses_t723", text: statement }, oper);
    const noteID = ((await remember.json()) as any).note.id as string;
    ctx.store.run("INSERT INTO note_aliases(note_id, aliases, model, updated_at) VALUES(?, 'segredo t723', 'm', ?)", [noteID, now()]);
    putBoard(ctx.store, project.id, "ses_t723", `${statement}\nlinha independente`);
    const admin = await ctx.issueAdminHttp(project.id, "ses_t723", "notes_purge", "notes:purge", [noteID]);
    const purge = await ctx.post("/v1/notes/purge", { projectID: project.id, noteIDs: [noteID], confirm: true }, admin.capability);
    expect(purge.status).toBe(200);
    const body = await purge.json();
    expect(JSON.stringify(body)).not.toContain(statement);
    expect(ctx.store.get("SELECT 1 AS n FROM notes WHERE id = ?", [noteID])).toBeUndefined();
    expect(ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM note_aliases WHERE note_id = ?", [noteID])?.n ?? 0).toBe(0);
    expect(getBoard(ctx.store, project.id, "ses_t723")?.content ?? "").not.toContain(statement);
    expect(getBoard(ctx.store, project.id, "ses_t723")?.content ?? "").toContain("linha independente");
    const marker = ctx.store.get<{ statement: string; content_retained: number }>(
      "SELECT statement, content_retained FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?",
      [project.id, statementHash(statement)],
    );
    expect(marker).toEqual({ statement: "", content_retained: 0 });
  });

  test("T7.24 repetição idempotente de forget/purge sem inconsistência", () => {
    const { store, config, projectID } = setup("prj_t724", "ses_t724");
    const note = insertNote(store, { projectID, statement: "Sempre usar regra repeticao t724" });
    const first = forgetNotes(store, projectID, [note.id], { config });
    const second = forgetNotes(store, projectID, [note.id], { config });
    expect(first.deleted).toBe(1);
    expect(second.deleted).toBe(0);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [projectID, statementHash(note.statement)])?.n ?? 0).toBe(1);
    const note2 = insertNote(store, { projectID, statement: "Sempre usar regra repeticao purge t724" });
    const p1 = purgeNotes(store, projectID, [note2.id], { config });
    const p2 = purgeNotes(store, projectID, [note2.id], { config });
    expect(p1.purged).toBe(1);
    expect(p2.purged).toBe(0);
    expect(p2.notes).toEqual([]);
    const marker = store.get<{ statement: string; content_retained: number }>("SELECT statement, content_retained FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [projectID, statementHash(note2.statement)]);
    expect(marker).toEqual({ statement: "", content_retained: 0 });
  });

  test("T7.25 falha intermediária faz rollback local (nota/derivados/marcadores intactos) e retry funciona", () => {
    const { store, config, projectID } = setup("prj_t725", "ses_t725");
    const statement = "Sempre usar regra rollback t725";
    const note = insertNote(store, { projectID, statement });
    store.run("INSERT INTO note_aliases(note_id, aliases, model, updated_at) VALUES(?, 'alias t725', 'm', ?)", [note.id, now()]);
    store.run("CREATE TRIGGER falha_t725 BEFORE DELETE ON notes BEGIN SELECT RAISE(ABORT, 'falha_t725'); END");
    expect(() => purgeNotes(store, projectID, [note.id], { config })).toThrow();
    expect(store.get("SELECT 1 AS n FROM notes WHERE id = ?", [note.id])).toBeDefined();
    expect(store.get("SELECT 1 AS n FROM note_aliases WHERE note_id = ?", [note.id])).toBeDefined();
    expect(store.get("SELECT 1 AS n FROM embeddings WHERE note_id = ?", [note.id])).toBeDefined();
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [projectID, statementHash(statement)])?.n ?? 0).toBe(0);
    store.run("DROP TRIGGER falha_t725");
    const retry = purgeNotes(store, projectID, [note.id], { config });
    expect(retry.purged).toBe(1);
    expect(store.get("SELECT 1 AS n FROM notes WHERE id = ?", [note.id])).toBeUndefined();
  });

  test("T7.26 dryRun não muta o banco e retorna relatório sanitizado", () => {
    const { store, config, projectID, sessionID } = setup("prj_t726", "ses_t726");
    const statement = "SEGREDO_T7_26_DRYRUN";
    const note = insertNote(store, { projectID, statement });
    putBoard(store, projectID, sessionID, `linha independente\n${statement}`);
    buildProjectSnapshot(store, projectID);
    const tables = ["notes", "notes_fts", "embeddings", "note_aliases", "graph_nodes", "graph_edges", "project_snapshots", "session_snapshot_state", "forgotten_notes", "jobs", "ledger_events", "whiteboard"];
    const before = bucketCounts(store, tables);
    const boardBefore = getBoard(store, projectID, sessionID)?.content ?? "";
    const dryForget = forgetNotes(store, projectID, [note.id], { config, dryRun: true });
    const dryPurge = purgeNotes(store, projectID, [note.id], { config, dryRun: true });
    const after = bucketCounts(store, tables);
    expect(after).toEqual(before);
    expect(getBoard(store, projectID, sessionID)?.content ?? "").toBe(boardBefore);
    expect(JSON.stringify(dryForget)).not.toContain(statement);
    expect(JSON.stringify(dryPurge)).not.toContain(statement);
    expect(dryForget.dryRun).toBe(true);
    expect(dryForget.report?.counts.notes).toBe(1);
  });

  test("T7.27 recibo de forget/purge/dryRun não expõe statement/evidence/capability", () => {
    const { store, config, projectID } = setup("prj_t727", "ses_t727");
    const secret = "SEGREDO_T7_27_RECIBO_UNICO";
    const note = insertNote(store, { projectID, statement: secret });
    const forget = forgetNotes(store, projectID, [note.id], { config });
    expect(JSON.stringify(forget)).not.toContain(secret);
    expect(forget.notes[0]).toEqual({ id: note.id, type: note.type, status: note.status, scope: note.scope });
    const note2 = insertNote(store, { projectID, statement: `${secret}_PURGE` });
    const purge = purgeNotes(store, projectID, [note2.id], { config });
    expect(JSON.stringify(purge)).not.toContain(secret);
    expect(JSON.stringify(purge.notes[0])).not.toContain(secret);
    const report = buildImpactReport(store, projectID, [insertNote(store, { projectID, statement: `${secret}_DRY` })], "forget");
    expect(JSON.stringify(report)).not.toContain(secret);
    expect(JSON.stringify(report)).not.toMatch(/"statement"\s*:|"evidence"\s*:/i);
  });

  test("T7.28 integridade da cadeia cognitiva e ledger preservados/redigidos após forget", () => {
    const { store, config, projectID, sessionID } = setup("prj_t728", "ses_t728");
    const mission = createMission(store, { projectID, sessionID, role: "software-engineer", problem: "missao t728" });
    appendCognitiveEvent(store, { projectID, missionID: mission.id as string, type: "T7.TEST", payload: { ok: true } });
    const chainBefore = verifyCognitiveEventChain(store);
    expect(chainBefore.ok).toBe(true);
    const statement = "SEGREDO_T7_28_AUDIT";
    const note = insertNote(store, { projectID, statement });
    store.run("INSERT INTO ledger_events(id, project_id, ts, kind, entity_type, entity_id, payload, created_at, updated_at) VALUES('le_t728', ?, ?, 'note.created', 'note', ?, ?, ?, ?)", [projectID, now(), note.id, JSON.stringify({ noteID: note.id, statement }), now(), now()]);
    const ledgerBefore = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM ledger_events WHERE project_id = ?", [projectID])?.n ?? 0;
    const commitsBefore = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM ledger_commits")?.n ?? 0;
    forgetNotes(store, projectID, [note.id], { config });
    expect(verifyCognitiveEventChain(store).ok).toBe(true);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM cognitive_events")?.n ?? 0).toBeGreaterThanOrEqual(1);
    const ledgerAfter = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM ledger_events WHERE project_id = ?", [projectID])?.n ?? 0;
    expect(ledgerAfter).toBeGreaterThanOrEqual(ledgerBefore);
    const rows = store.all<{ payload: string }>("SELECT payload FROM ledger_events WHERE project_id = ?", [projectID]);
    expect(rows.every((row) => !row.payload.includes(statement))).toBe(true);
    expect(rows.some((row) => row.payload.includes("[removido]"))).toBe(true);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM ledger_commits")?.n ?? 0).toBe(commitsBefore);
  });

  test("T7.29 compartilhamento global não afetado permanece preservado", () => {
    const { store, config, projectID } = setup("prj_t729_a", "ses_t729_a");
    const dir = tempDir("memd-t729-b-");
    ensureProject(store, { id: "prj_t729_b", directory: join(dir, "b") });
    ensureSession(store, { sessionID: "ses_t729_b", projectID: "prj_t729_b", directory: join(dir, "b") });
    const noteA = insertNote(store, { projectID, statement: "Sempre usar regra global A t729", scope: "global" });
    const noteB = insertNote(store, { projectID: "prj_t729_b", statement: "Sempre usar regra global B t729", scope: "global" });
    const local = insertNote(store, { projectID, statement: "Sempre usar regra local t729" });
    forgetNotes(store, projectID, [noteA.id], { config });
    forgetNotes(store, projectID, [local.id], { config });
    expect(searchNotes(store, { projectID, query: "regra global B t729", limit: 5 }).some((h) => h.note.id === noteB.id)).toBe(true);
    expect(searchNotes(store, { projectID: "prj_t729_b", query: "regra global B t729", limit: 5 }).some((h) => h.note.id === noteB.id)).toBe(true);
  });

  test("T7.30 resíduos em derivados sem proveniência são reportados sem apagar indiscriminadamente", () => {
    const { store, config, projectID, sessionID } = setup("prj_t730", "ses_t730");
    const statement = "Sempre usar quatro espacos no arquivo alpha beta gamma t730";
    const note = insertNote(store, { projectID, statement });
    forgetNotes(store, projectID, [note.id], { config });
    // Resíduo ambíguo sem proveniência: whiteboard com tokens parciais e knowledge_json manual.
    putBoard(store, projectID, sessionID, "usar quatro espacos no arquivo alpha");
    const ts = now();
    store.run(
      `INSERT INTO cognitive_missions(id, project_id, session_id, role, problem, state, state_version, knowledge_json, last_result, created_at, updated_at)
       VALUES('cms_t730', ?, ?, 'software-engineer', 'p', 'ACTIVE', 0, ?, ?, ?, ?)`,
      [projectID, sessionID, JSON.stringify({ notes: [statement] }), statement, ts, ts],
    );
    const report = scanSuppressionResidues(store, config, projectID);
    expect(report.markers).toBeGreaterThanOrEqual(1);
    expect(report.whiteboardPotential).toBeGreaterThanOrEqual(1);
    expect(report.knowledgeResidues).toBeGreaterThanOrEqual(1);
    expect(store.get("SELECT 1 AS n FROM cognitive_missions WHERE id = 'cms_t730'")).toBeDefined();
    expect(getBoard(store, projectID, sessionID)?.content ?? "").toContain("usar quatro espacos");
    expect(JSON.stringify(report)).not.toContain(statement);
  });

  test("T7.31 relearn explícito: sem autorização nega; com allowForgotten cria, audita e atualiza marcador; extração não autorizada", async () => {
    const { store, config, projectID, project, sessionID } = setup("prj_t731", "ses_t731");
    const statement = "Sempre usar regra relearn t731";
    const note = insertNote(store, { projectID, statement });
    forgetNotes(store, projectID, [note.id], { config });
    const slot = slotFor(store, config, project, sessionID, "slot_t731", statement);
    const denied = saveExplicit(store, store.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!, slot, statement);
    expect(denied.rejected).toBe("nota_esquecida");
    const allowed = saveExplicit(
      store,
      store.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!,
      slot,
      statement,
      { allowForgotten: true, config },
    );
    expect(allowed.note).toBeDefined();
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [projectID, statementHash(statement)])?.n ?? 0).toBe(0);
    expect(store.get("SELECT 1 AS n FROM ledger_events WHERE project_id = ? AND kind = 'note.relearned'", [projectID])).toBeDefined();
    // Extração/modelo nunca recebem allowForgotten.
    const extracted = saveVerifiedNote(
      store,
      store.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!,
      slot,
      { statement: `${statement} modelo`, type: "fato", scope: "projeto", evidence: statement },
      { source: "extrator" },
      { mode: "hash", dim: 512 },
    );
    expect(extracted.note).toBeDefined();
    // Se esquecermos novamente, extractTurn não recria (já coberto em T7.15) e restoreNotes exige autorização explícita.
    const archivedNote = insertNote(store, { projectID, statement: "Sempre usar regra restore t731" });
    archiveNotes(store, projectID, [archivedNote.id]);
    store.run("INSERT INTO forgotten_notes(project_id, statement_hash, statement, content_retained, scope, created_at) VALUES(?, ?, ?, 1, 'projeto', ?)", [projectID, statementHash(archivedNote.statement), archivedNote.statement, now()]);
    const restoreDenied = restoreNotes(store, projectID, [archivedNote.id], { mode: "hash", dim: 512 });
    expect(restoreDenied.restored).toBe(0);
    expect(restoreDenied.rejected).toContain("nota_esquecida");
    const restoreAllowed = restoreNotes(store, projectID, [archivedNote.id], { mode: "hash", dim: 512 }, { allowForgotten: true, config });
    expect(restoreAllowed.restored).toBe(1);
    void sessionID;
  });

  test("T7.32 banco legado com forgotten_notes antigo migra aditivo e bloqueia reaprendizagem", () => {
    const dir = tempDir("memd-t732-");
    const dbPath = join(dir, "legacy.db");
    const statement = "Sempre usar regra legado t732";
    const raw = new Database(dbPath);
    raw.exec(`CREATE TABLE forgotten_notes (
      project_id TEXT NOT NULL,
      statement_hash TEXT NOT NULL,
      statement TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, statement_hash)
    );`);
    raw.query("INSERT INTO forgotten_notes(project_id, statement_hash, statement, created_at) VALUES(?, ?, ?, ?)").run(
      "prj_t732",
      statementHash(statement),
      statement,
      now(),
    );
    raw.close();
    const config = baseConfig(dir);
    config.db = dbPath;
    const store = new Store(dbPath);
    cleanups.push(() => store.close());
    const columns = store.all<{ name: string }>("PRAGMA table_info(forgotten_notes)").map((c) => c.name);
    expect(columns).toContain("content_retained");
    expect(columns).toContain("scope");
    expect(columns).toContain("updated_at");
    const project = { id: "prj_t732", directory: join(dir, "proj") };
    ensureProject(store, { id: project.id, directory: project.directory });
    ensureSession(store, { sessionID: "ses_t732", projectID: project.id, directory: project.directory });
    const slot = slotFor(store, config, project, "ses_t732", "slot_t732", statement);
    const denied = saveExplicit(store, store.get<any>("SELECT * FROM projects WHERE id = ?", [project.id])!, slot, statement);
    expect(denied.rejected).toBe("nota_esquecida");
    const reconciled = reconcileSuppression(store, config, project.id);
    expect(reconciled.markersImported).toBeGreaterThanOrEqual(0);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [project.id, statementHash(statement)])?.n ?? 0).toBe(1);
  });

  test("T7.33 cancelamento antes da confirmação não emite capability nem muta estado", async () => {
    const { store, config, projectID, sessionID } = setup("prj_t733", "ses_t733");
    const note = insertNote(store, { projectID, statement: "Sempre usar regra cancel t733" });
    const conf = createAdminConfirmation({ store, projectID, sessionID, purpose: "notes_purge", operation: "notes:purge", resources: [note.id] });
    expect(conf.ok).toBe(true);
    if (!conf.ok) return;
    expect(cancelAdminConfirmation(store, { confirmationID: conf.confirmation.id })).toEqual({ ok: true, cancelled: 1 });
    const issued = issueAdminCapability({
      projectID,
      sessionID,
      agent: "software-engineer",
      purpose: "notes_purge",
      confirmationID: conf.confirmation.id,
      operation: "notes:purge",
      resources: [note.id],
      store,
    });
    expect(issued.ok).toBe(false);
    if (!issued.ok) expect(issued.error).toBe("confirmacao_cancelada");
    const dry = purgeNotes(store, projectID, [note.id], { config, dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(store.get("SELECT 1 AS n FROM notes WHERE id = ?", [note.id])).toBeDefined();

    const ctx = await setupHttp("memd-t733-http-");
    const project = ctx.addProject("prj_t733_http", "ses_t733_http");
    const conf2 = createAdminConfirmation({ store: ctx.store, projectID: project.id, sessionID: "ses_t733_http", purpose: "notes_purge", operation: "notes:purge", resources: ["note_x"] });
    expect(conf2.ok).toBe(true);
    if (!conf2.ok) return;
    const revoke = await ctx.post("/v1/capability/confirmation/revoke", { confirmationID: conf2.confirmation.id });
    expect(revoke.status).toBe(200);
  });

  test("T7.34 planos/tarefas/checklist/whiteboard independentes preservados; apenas refs removidas", () => {
    const { store, config, projectID, sessionID } = setup("prj_t734", "ses_t734");
    const note = insertNote(store, { projectID, statement: "Sempre usar regra independente t734" });
    const plan = createPlan(store, { projectID, sessionID, title: "Plano independente t734", goal: "manter", steps: [{ title: "Etapa independente" }] });
    const stepID = plan.steps[0]!.id;
    store.run("UPDATE plan_steps SET note_ids = ? WHERE id = ?", [JSON.stringify([note.id, "note_keep_t734"]), stepID]);
    store.run("INSERT INTO tasks(id, project_id, title, state, created_at, updated_at) VALUES('task_t734', ?, 'Tarefa independente', 'aberta', ?, ?)", [projectID, now(), now()]);
    store.run("INSERT INTO checklist(id, project_id, trigger, instruction, status, created_at, updated_at) VALUES('chk_t734', ?, 'gatilho', 'instrucao independente', 'ativa', ?, ?)", [projectID, now(), now()]);
    putBoard(store, projectID, sessionID, "quadro independente t734");
    forgetNotes(store, projectID, [note.id], { config });
    expect(store.get("SELECT 1 AS n FROM plans WHERE id = ?", [plan.id])).toBeDefined();
    expect(store.get("SELECT 1 AS n FROM plan_steps WHERE id = ?", [stepID])).toBeDefined();
    const stepNotes = store.get<{ note_ids: string }>("SELECT note_ids FROM plan_steps WHERE id = ?", [stepID])!.note_ids;
    expect(stepNotes).toContain("note_keep_t734");
    expect(stepNotes).not.toContain(note.id);
    expect(store.get("SELECT 1 AS n FROM tasks WHERE id = 'task_t734'")).toBeDefined();
    expect(store.get("SELECT 1 AS n FROM checklist WHERE id = 'chk_t734'")).toBeDefined();
    expect(getBoard(store, projectID, sessionID)?.content ?? "").toContain("quadro independente t734");
  });

  test("T7.35 não reinjeção por todos os canais aplicáveis após esquecimento", async () => {
    const ctx = await setupHttp("memd-t735-");
    const project = ctx.addProject("prj_t735", "ses_t735");
    const statement = "SEGREDO_T7_35_UNICO_CANAL";
    const oper = await ctx.issueOperational(project.id, "ses_t735");
    // Cria nota via remember (slot + reflex etc.) e depois popula derivados.
    const remember = await ctx.post("/v1/remember", { project, sessionID: "ses_t735", text: statement }, oper);
    expect(remember.status).toBe(200);
    const noteID = ((await remember.json()) as any).note.id as string;
    const note = ctx.store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [noteID])!;
    ctx.store.run("INSERT INTO note_aliases(note_id, aliases, model, updated_at) VALUES(?, 'segredo canal t735', 'm', ?)", [noteID, now()]);
    ctx.store.run("INSERT INTO graph_nodes(id, project_id, node_type, entity_id, label, module_path, metadata_json, updated_at) VALUES('gn_t735', ?, 'note', ?, ?, '', '{}', ?)", [project.id, noteID, statement, now()]);
    ctx.store.run("INSERT INTO graph_edges(id, project_id, from_node_id, to_node_id, relation, weight, metadata_json, updated_at) VALUES('ge_t735', ?, 'gn_t735', 'gn_x', 'about', 1, '{}', ?)", [project.id, now()]);
    ctx.store.run("INSERT INTO plan_steps(id, plan_id, project_id, title, note_ids, created_at, updated_at) VALUES('st_t735', 'pl_t735', ?, 'Etapa', ?, ?, ?)", [project.id, JSON.stringify([noteID]), now(), now()]);
    ctx.store.run("INSERT INTO agent_strategies(id, project_id, title, description, source_note_ids, created_at, updated_at) VALUES('str_t735', ?, ?, ?, ?, ?, ?)", [project.id, statement, statement, JSON.stringify([noteID]), now(), now()]);
    ctx.store.run("INSERT INTO episodes(id, project_id, session_id, goal, outcome, lesson, started_at, ended_at, created_at) VALUES('ep_t735', ?, 'ses_t735', ?, ?, ?, ?, ?, ?)", [project.id, statement, statement, statement, now(), now(), now()]);
    ctx.store.run("INSERT INTO tasks(id, project_id, title, state, created_at, updated_at) VALUES('task_t735', ?, ?, 'aberta', ?, ?)", [project.id, statement, now(), now()]);
    ctx.store.run("INSERT INTO checklist(id, project_id, trigger, instruction, status, created_at, updated_at) VALUES('chk_t735', ?, 'gatilho t735', ?, 'ativa', ?, ?)", [project.id, statement, now(), now()]);
    putBoard(ctx.store, project.id, "ses_t735", `independente t735\n${statement}\nfinal independente`);
    const ts = now();
    ctx.store.run(
      `INSERT INTO cognitive_missions(id, project_id, session_id, role, problem, state, state_version, knowledge_json, last_result, created_at, updated_at)
       VALUES('cms_t735', ?, 'ses_t735', 'software-engineer', 'p', 'ACTIVE', 0, ?, ?, ?, ?)`,
      [project.id, JSON.stringify({ notes: [statement] }), statement, ts, ts],
    );
    buildProjectSnapshot(ctx.store, project.id);
    ctx.store.run("UPDATE sessions SET stable_text = ?, stable_hash = ?, stable_tokens = 50 WHERE id = 'ses_t735'", [`stable ${statement}`, sha1(statement)]);
    const beforeInject = await ctx.post("/v1/turn/start", { project, sessionID: "ses_t735", slotID: "slot_t735_extra", text: statement }, oper);
    expect(beforeInject.status).toBeLessThan(500);
    const slotID = ((await beforeInject.json()) as any).slotID as string;
    const forgetRes = await ctx.post("/v1/forget", { projectID: project.id, noteIDs: [noteID], confirm: true }, oper);
    expect(forgetRes.status).toBe(200);
    const forgetBody = JSON.stringify(await forgetRes.json());
    expect(forgetBody).not.toContain(statement);

    // Todos os canais de leitura/derivados não podem conter o statement.
    expect(searchNotes(ctx.store, { projectID: project.id, query: "SEGREDO_T7_35", limit: 10 }).some((h) => h.note.statement.includes(statement))).toBe(false);
    expect(ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes_fts WHERE statement LIKE ?", [`%${statement}%`])?.n ?? 0).toBe(0);
    expect(vectorSearch(ctx.store, project.id, statement, 4, true, 10).some((h) => h.noteID === noteID)).toBe(false);
    expect(ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM note_aliases WHERE note_id = ?", [noteID])?.n ?? 0).toBe(0);
    expect(ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM graph_nodes WHERE label LIKE ?", [`%${statement}%`])?.n ?? 0).toBe(0);
    expect(slotContext(ctx.store, slotID, { projectID: project.id, sessionID: "ses_t735" })).not.toContain(statement);
    expect(searchSlots(ctx.store, project.id, "SEGREDO_T7_35", 10).some((s) => s.user_text.includes(statement))).toBe(false);
    const projectRow = ctx.store.get<any>("SELECT * FROM projects WHERE id = ?", [project.id])!;
    expect(buildStableBlock(ctx.store, projectRow, ctx.config)).not.toContain(statement);
    const inject = await ctx.post("/v1/inject", { project, sessionID: "ses_t735", query: statement });
    expect(JSON.stringify(await inject.json())).not.toContain(statement);
    const rag = await ctx.post("/v1/rag/retrieve", { projectID: project.id, query: statement, sessionID: "ses_t735" }, oper);
    const ragBody = (await rag.json()) as { items?: unknown; channels?: unknown };
    // A rota ecoa a própria consulta em `query`; itens/canais recuperados não podem conter o statement.
    expect(JSON.stringify(ragBody.items)).not.toContain(statement);
    expect(JSON.stringify(ragBody.channels)).not.toContain(statement);
    expect(JSON.stringify(ctx.store.all("SELECT * FROM project_snapshots WHERE project_id = ?", [project.id]))).not.toContain(statement);
    expect(JSON.stringify(ctx.store.all("SELECT * FROM module_snapshots WHERE project_id = ?", [project.id]))).not.toContain(statement);
    expect(renderSnapshotCompact(buildProjectSnapshot(ctx.store, project.id)!.snapshot, "software-engineer", 220)).not.toContain(statement);
    expect(getBoard(ctx.store, project.id, "ses_t735")?.content ?? "").not.toContain(statement);
    expect(exportMarkdown(ctx.store, project.id)).not.toContain(statement);
    for (const table of ["episodes", "agent_strategies", "tasks", "checklist", "plan_steps"]) {
      expect(JSON.stringify(ctx.store.all(`SELECT * FROM ${table} WHERE project_id = ?`, [project.id]))).not.toContain(statement);
    }
    expect(JSON.stringify(ctx.store.all("SELECT * FROM cognitive_missions WHERE project_id = ?", [project.id]))).not.toContain(statement);
    expect(JSON.stringify(ctx.store.all("SELECT * FROM note_aliases WHERE note_id = ?", [noteID]))).not.toContain(statement);
    // Esquecimento (forget) mantém marcador mínimo hash-only: sem statement/conteúdo.
    const marker = ctx.store.get<{ statement: string; statement_hash: string; content_retained: number }>(
      "SELECT statement, statement_hash, content_retained FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?",
      [project.id, statementHash(statement)],
    );
    expect(marker).toEqual({ statement: "", statement_hash: statementHash(statement), content_retained: 0 });
    void note;
    void oper;
  }, 20_000);

  test("T7.36 purge default (removeTurns=false) redige slots/FTS preservando a linha e conteúdo independente; removeTurns=true remove o slot", async () => {
    const ctx = await setupHttp("memd-t736-");
    const project = ctx.addProject("prj_t736", "ses_t736");
    const oper = await ctx.issueOperational(project.id, "ses_t736");
    const statement = "SEGREDO_T7_36_PURGE_SLOT";
    const slotID = "slot_t736_default";
    const slotText = `prefixo independente ${statement} sufixo independente`;
    const started = startTurn(ctx.store, ctx.config, { project, sessionID: "ses_t736", slotID, text: slotText, ts: now() });
    expect(started.enabled).toBe(true);
    const projectRow = ctx.store.get<any>("SELECT * FROM projects WHERE id = ?", [project.id])!;
    const slotRow = ctx.store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID])!;
    const saved = saveExplicit(ctx.store, projectRow, slotRow, statement);
    expect(saved.note).toBeDefined();
    const noteID = saved.note!.id;
    const admin = await ctx.issueAdminHttp(project.id, "ses_t736", "notes_purge", "notes:purge", [noteID]);
    const purge = await ctx.post(
      "/v1/notes/purge",
      { projectID: project.id, noteIDs: [noteID], confirm: true },
      admin.capability,
    );
    expect(purge.status).toBe(200);
    const row = ctx.store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID]);
    expect(row).toBeDefined();
    expect(row?.user_text ?? "").not.toContain(statement);
    expect(row?.user_text ?? "").toContain("[removido]");
    expect(row?.user_text ?? "").toContain("prefixo independente");
    expect(row?.user_text ?? "").toContain("sufixo independente");
    const fts = ctx.store.get<{ user_text: string }>("SELECT user_text FROM slots_fts WHERE slot_id = ?", [slotID]);
    expect(fts).toBeDefined();
    expect(fts?.user_text ?? "").not.toContain(statement);
    const slotsRes = await ctx.get(`/v1/slots?projectID=${encodeURIComponent(project.id)}`);
    const slotsBody = JSON.stringify(await slotsRes.json());
    expect(slotsBody).not.toContain(statement);
    expect(slotsBody).toContain("prefixo independente");
    expect(slotContext(ctx.store, slotID, { projectID: project.id, sessionID: "ses_t736" })).not.toContain(statement);
    expect(slotContext(ctx.store, slotID, { projectID: project.id, sessionID: "ses_t736" })).toContain("prefixo independente");
    expect(searchSlots(ctx.store, project.id, statement, 10).some((s) => s.user_text.includes(statement))).toBe(false);
    const inject = await ctx.post("/v1/inject", { project, sessionID: "ses_t736", query: statement });
    expect(JSON.stringify(await inject.json())).not.toContain(statement);
    const marker = ctx.store.get<{ statement: string; content_retained: number }>(
      "SELECT statement, content_retained FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?",
      [project.id, statementHash(statement)],
    );
    expect(marker).toEqual({ statement: "", content_retained: 0 });

    // removeTurns=true: remove linha do slot e slots_fts.
    const statement2 = "SEGREDO_T7_36_REMOVE_TURNS";
    const slotID2 = "slot_t736_remove";
    const started2 = startTurn(ctx.store, ctx.config, { project, sessionID: "ses_t736", slotID: slotID2, text: statement2, ts: now() });
    expect(started2.enabled).toBe(true);
    const slotRow2 = ctx.store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID2])!;
    const saved2 = saveExplicit(ctx.store, projectRow, slotRow2, statement2);
    expect(saved2.note).toBeDefined();
    const noteID2 = saved2.note!.id;
    const admin2 = await ctx.issueAdminHttp(project.id, "ses_t736", "notes_purge", "notes:purge", [noteID2]);
    const purge2 = await ctx.post(
      "/v1/notes/purge",
      { projectID: project.id, noteIDs: [noteID2], confirm: true, removeTurns: true },
      admin2.capability,
    );
    expect(purge2.status).toBe(200);
    expect(ctx.store.get("SELECT 1 AS n FROM slots WHERE id = ?", [slotID2])).toBeUndefined();
    expect(ctx.store.get("SELECT 1 AS n FROM slots_fts WHERE slot_id = ?", [slotID2])).toBeUndefined();
    const marker2 = ctx.store.get<{ statement: string; content_retained: number }>(
      "SELECT statement, content_retained FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?",
      [project.id, statementHash(statement2)],
    );
    expect(marker2).toEqual({ statement: "", content_retained: 0 });
    void oper;
  }, 20_000);
});
