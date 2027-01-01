import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, type Config } from "../src/config.ts";
import { Store, type NoteRow, type SlotRow } from "../src/db.ts";
import { createApi } from "../src/http.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import { startTurn, slotContext } from "../src/core/turn.ts";
import {
  archiveNotes,
  forgetNotes,
  purgeNotes,
  restoreNotes,
  saveExplicit,
  saveVerifiedNote,
} from "../src/core/notes.ts";
import {
  effectiveSuppressionState,
  enqueueSuppressionEvent,
  flushSuppressionOutbox,
  isSuppressionUncertain,
  readSuppressionJournal,
  reconcileSuppression,
  scanSuppressionResidues,
  statementFingerprint,
  statementHash,
  suppressionMarkerPath,
  syncSuppressionJournal,
} from "../src/core/retention.ts";
import { searchNotes, searchSlots } from "../src/core/search.ts";
import { buildStableBlock, inject, workingState } from "../src/core/inject.ts";
import { backupDatabase, verifyBackup } from "../src/core/backup.ts";
import { putBoard, getBoard } from "../src/core/whiteboard.ts";
import { extractTurn } from "../src/extraction.ts";
import { now, sha1 } from "../src/util.ts";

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

function setup(projectID = "prj_e71", sessionID = "ses_e71", prefix = "memd-e71-") {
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
  input: { id?: string; projectID: string; statement: string; scope?: string },
): NoteRow {
  const id = input.id ?? `note_e71_${Math.random().toString(16).slice(2, 10)}`;
  const ts = now();
  store.run(
    `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, confirmations, times_seen,
       importance, valid, source, created_at, updated_at)
     VALUES(?, ?, ?, 'decisao', ?, 'confirmada', ?, 'usuario', 0, 1, 0.7, 1, 'usuario', ?, ?)`,
    [id, input.projectID, input.scope ?? "projeto", input.statement, input.statement, ts, ts],
  );
  const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [id])!;
  store.indexNote(note);
  return note;
}

function slotFor(
  store: Store,
  config: Config,
  project: { id: string; directory: string },
  sessionID: string,
  slotID: string,
  text: string,
): SlotRow {
  const started = startTurn(store, config, { project, sessionID, slotID, text, ts: now() });
  expect(started.enabled).toBe(true);
  return store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID])!;
}

function eventLine(input: {
  event_id: string;
  journal_seq: number;
  op: "suppress" | "unsuppress";
  project_id: string;
  statement_hash: string;
  note_id?: string | null;
  scope?: string;
  fingerprint?: string[];
  ts?: number;
}): string {
  return JSON.stringify({
    v: 1,
    event_id: input.event_id,
    journal_seq: input.journal_seq,
    op: input.op,
    action: input.op,
    project_id: input.project_id,
    statement_hash: input.statement_hash,
    note_id: input.note_id ?? null,
    scope: input.scope ?? "projeto",
    fingerprint: input.fingerprint ?? [],
    ts: input.ts ?? now(),
  });
}

describe("E7.1 v0.8 — consolidação de privacidade (outbox/journal/incerteza/fingerprint)", () => {
  test("E71.1 rollback antes do commit não deixa outbox/sidecar; retry funciona", () => {
    const { store, config, projectID } = setup("prj_e71_1", "ses_e71_1");
    const statement = "Regra rollback E71 unica";
    const note = insertNote(store, { projectID, statement });
    store.run("CREATE TRIGGER falha_e71 BEFORE DELETE ON notes BEGIN SELECT RAISE(ABORT, 'falha_e71'); END");
    expect(() => forgetNotes(store, projectID, [note.id], { config })).toThrow();
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM suppression_outbox")?.n ?? 0).toBe(0);
    expect(
      store.get<{ n: number }>("SELECT COUNT(*) AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [
        projectID,
        statementHash(statement),
      ])?.n ?? 0,
    ).toBe(0);
    expect(existsSync(suppressionMarkerPath(config))).toBe(false);
    store.run("DROP TRIGGER falha_e71");
    const ok = forgetNotes(store, projectID, [note.id], { config });
    expect(ok.deleted).toBe(1);
    const outbox = store.all<{ op: string; ack_at: number | null }>(
      "SELECT op, ack_at FROM suppression_outbox WHERE project_id = ?",
      [projectID],
    );
    expect(outbox.length).toBe(1);
    expect(outbox[0]?.op).toBe("suppress");
    expect(outbox[0]?.ack_at).not.toBeNull();
    const journal = readSuppressionJournal(config);
    expect(journal.events.length).toBe(1);
    expect(journal.events[0]?.op).toBe("suppress");
  });

  test("E71.2 commit sem flush: outbox pendente → flush grava sidecar uma vez; repetição idempotente", () => {
    const { store, config, projectID } = setup("prj_e71_2", "ses_e71_2");
    const statement = "Regra commit sem flush E71";
    const note = insertNote(store, { projectID, statement });
    forgetNotes(store, projectID, [note.id]);
    const pendingRows = store.all<{ ack_at: number | null }>(
      "SELECT ack_at FROM suppression_outbox WHERE project_id = ?",
      [projectID],
    );
    expect(pendingRows.length).toBe(1);
    expect(pendingRows[0]?.ack_at).toBeNull();
    expect(existsSync(suppressionMarkerPath(config))).toBe(false);

    const first = flushSuppressionOutbox(store, config);
    expect(first.flushed).toBe(1);
    expect(first.pending).toBe(0);
    expect(first.journalEvents).toBe(1);
    const acked = store.all<{ ack_at: number | null }>(
      "SELECT ack_at FROM suppression_outbox WHERE project_id = ?",
      [projectID],
    );
    expect(acked[0]?.ack_at).not.toBeNull();
    const raw1 = readFileSync(suppressionMarkerPath(config), "utf8");
    expect(raw1.trim().split("\n").length).toBe(1);
    expect(raw1).not.toContain(statement);

    const second = flushSuppressionOutbox(store, config);
    expect(second.flushed).toBe(0);
    expect(second.repaired).toBe(false);
    expect(readFileSync(suppressionMarkerPath(config), "utf8")).toBe(raw1);

    const rec = reconcileSuppression(store, config, projectID);
    expect(rec.uncertain).toBe(false);
    expect(readSuppressionJournal(config).events.length).toBe(1);
  });

  test("E71.3 linha final truncada/linha inválida/sem newline: leitura tolerante e reparo atômico sem perder/duplicar", () => {
    const { store, config, projectID } = setup("prj_e71_3", "ses_e71_3");
    const statement1 = "Regra parcial E71 um";
    const note1 = insertNote(store, { projectID, statement: statement1 });
    forgetNotes(store, projectID, [note1.id], { config });
    const note2 = insertNote(store, { projectID, statement: "Regra parcial E71 dois" });
    forgetNotes(store, projectID, [note2.id]); // sem config: pendente no outbox
    const path = suppressionMarkerPath(config);
    const baseRaw = readFileSync(path, "utf8");
    expect(baseRaw.trim().split("\n").length).toBe(1);

    writeFileSync(path, `${baseRaw}{"v":1,"event_id":"parcial`);
    const partialRead = readSuppressionJournal(config);
    expect(partialRead.exists).toBe(true);
    expect(partialRead.events.length).toBe(1);
    expect(partialRead.truncatedTail).toBe(true);
    expect(partialRead.corruptLines).toBe(0);
    expect(partialRead.readable).toBe(true);
    const repair = flushSuppressionOutbox(store, config);
    expect(repair.repaired).toBe(true);
    expect(repair.journalEvents).toBe(2);
    const repairedRead = readSuppressionJournal(config);
    expect(repairedRead.events.length).toBe(2);
    expect(repairedRead.truncatedTail).toBe(false);
    expect(repairedRead.corruptLines).toBe(0);
    expect(new Set(repairedRead.events.map((event) => event.event_id)).size).toBe(2);

    // Linha inválida no meio (com outbox existente → reparável a partir do outbox).
    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    writeFileSync(path, `${lines[0]}\n{linha-invalida}\n${lines.slice(1).join("\n")}`);
    const corruptRead = readSuppressionJournal(config);
    expect(corruptRead.corruptLines).toBe(1);
    expect(corruptRead.readable).toBe(false);
    expect(corruptRead.events.length).toBe(2);
    const repair2 = flushSuppressionOutbox(store, config);
    expect(repair2.repaired).toBe(true);
    const cleanRead = readSuppressionJournal(config);
    expect(cleanRead.corruptLines).toBe(0);
    expect(cleanRead.events.length).toBe(2);

    // Sem newline final.
    writeFileSync(path, readFileSync(path, "utf8").trimEnd());
    expect(readSuppressionJournal(config).missingTrailingNewline).toBe(true);
    flushSuppressionOutbox(store, config);
    const finalRead = readSuppressionJournal(config);
    expect(finalRead.missingTrailingNewline).toBe(false);
    expect(finalRead.events.length).toBe(2);
  });

  test("E71.4 sidecar ausente reconstrói do outbox; expectativa sem evidência marca incerteza e bloqueia leitura/RAG/inject/slots até reconciliar", async () => {
    // (a) sidecar ausente com outbox pendente → reconstrói hash-only sem perder supressão.
    const a = setup("prj_e71_4a", "ses_e71_4a");
    const statementA = "Regra sidecar ausente E71";
    const noteA = insertNote(a.store, { projectID: a.projectID, statement: statementA });
    forgetNotes(a.store, a.projectID, [noteA.id]);
    expect(existsSync(suppressionMarkerPath(a.config))).toBe(false);
    const recA = reconcileSuppression(a.store, a.config, a.projectID);
    expect(recA.uncertain).toBe(false);
    expect(recA.flushed).toBe(1);
    const journalA = readSuppressionJournal(a.config);
    expect(journalA.events.length).toBe(1);
    expect(journalA.events[0]?.project_id).toBe(a.projectID);
    expect(
      a.store.get("SELECT 1 AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [
        a.projectID,
        statementHash(statementA),
      ]),
    ).toBeDefined();

    // (b) journal esperado ausente e sem como reconstruir → incerteza + bloqueio.
    const b = setup("prj_e71_4b", "ses_e71_4b");
    const statementB = "SEGREDO_E71_INCERTEZA_UNICA";
    const noteB = insertNote(b.store, { projectID: b.projectID, statement: statementB });
    const slotB = slotFor(b.store, b.config, b.project, b.sessionID, "slot_e71_4b", statementB);
    b.store.metaSet("suppression_journal_expected", "1");
    const recB = reconcileSuppression(b.store, b.config, b.projectID);
    expect(recB.uncertain).toBe(true);
    expect(isSuppressionUncertain(b.store, b.projectID)).toBe(true);
    expect(b.store.metaGet("suppression_journal_uncertain")).toBe("1");
    expect(searchNotes(b.store, { projectID: b.projectID, query: "SEGREDO_E71", limit: 5 })).toEqual([]);
    expect(searchSlots(b.store, b.projectID, statementB, 5)).toEqual([]);
    expect(slotContext(b.store, slotB.id, { projectID: b.projectID, sessionID: b.sessionID })).toBe("");
    const projectRowB = b.store.get<any>("SELECT * FROM projects WHERE id = ?", [b.projectID])!;
    expect(buildStableBlock(b.store, projectRowB, b.config)).not.toContain(statementB);
    const sessionRowB = b.store.get<any>("SELECT * FROM sessions WHERE id = ?", [b.sessionID])!;
    const injB = inject(b.store, { project: projectRowB, session: sessionRowB, query: statementB }, b.config);
    expect(injB.stable.text).not.toContain(statementB);
    expect(injB.dynamic.text).toBe("");
    expect(workingState(b.store, b.projectID, b.sessionID)).not.toContain(statementB);

    const server = createApi({ store: b.store, config: b.config });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    cleanups.push(() => new Promise<void>((done) => server.close(() => done())));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const token = readFileSync(b.config.tokenFile, "utf8").trim();
    const authHeaders = { authorization: `Bearer ${token}` };
    const notesRes = await fetch(`http://127.0.0.1:${port}/v1/notes?projectID=${encodeURIComponent(b.projectID)}`, {
      headers: authHeaders,
    });
    const notesBody = (await notesRes.json()) as { notes?: unknown[]; suppressionUncertain?: boolean };
    expect(notesBody.notes).toEqual([]);
    expect(notesBody.suppressionUncertain).toBe(true);
    const slotsRes = await fetch(`http://127.0.0.1:${port}/v1/slots?projectID=${encodeURIComponent(b.projectID)}`, {
      headers: authHeaders,
    });
    const slotsBody = (await slotsRes.json()) as { slots?: unknown[]; suppressionUncertain?: boolean };
    expect(slotsBody.slots).toEqual([]);
    expect(slotsBody.suppressionUncertain).toBe(true);
    const injectRes = await fetch(`http://127.0.0.1:${port}/v1/inject`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({ project: { id: b.projectID, directory: b.project.directory }, sessionID: b.sessionID, query: statementB }),
    });
    const injectBody = (await injectRes.json()) as { stable?: { text?: string }; dynamic?: { text?: string } };
    expect(JSON.stringify(injectBody)).not.toContain(statementB);
    expect(injectBody.dynamic?.text ?? "").toBe("");

    // Reconciliação com journal válido suprime a nota e limpa a incerteza.
    const sidecarPath = suppressionMarkerPath(b.config);
    writeFileSync(
      sidecarPath,
      `${eventLine({
        event_id: "evt_manual_4b",
        journal_seq: 1,
        op: "suppress",
        project_id: b.projectID,
        statement_hash: statementHash(statementB),
        note_id: noteB.id,
        fingerprint: statementFingerprint(statementB),
        ts: now(),
      })}\n`,
    );
    const recB2 = reconcileSuppression(b.store, b.config, b.projectID);
    expect(recB2.uncertain).toBe(false);
    expect(isSuppressionUncertain(b.store, b.projectID)).toBe(false);
    expect(b.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE id = ?", [noteB.id])?.n ?? 0).toBe(0);
    expect(
      b.store.get("SELECT 1 AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [
        b.projectID,
        statementHash(statementB),
      ]),
    ).toBeDefined();
  }, 20_000);

  test("E71.5 eventos duplicados no journal: efeito único e replay idempotente", () => {
    const { store, config, projectID } = setup("prj_e71_5", "ses_e71_5");
    const statement = "Regra duplicada E71";
    const note = insertNote(store, { projectID, statement });
    forgetNotes(store, projectID, [note.id], { config });
    const path = suppressionMarkerPath(config);
    const line = readFileSync(path, "utf8").trim();
    writeFileSync(path, `${line}\n${line}\n${line}\n`);
    const read = readSuppressionJournal(config);
    expect(read.events.length).toBe(1);
    expect(read.duplicateIds).toBe(2);
    const flush = flushSuppressionOutbox(store, config);
    expect(flush.repaired).toBe(true);
    const repaired = readSuppressionJournal(config);
    expect(repaired.events.length).toBe(1);
    expect(repaired.duplicateIds).toBe(0);
    const outboxCount =
      store.get<{ n: number }>("SELECT COUNT(*) AS n FROM suppression_outbox WHERE project_id = ?", [projectID])?.n ?? 0;
    expect(outboxCount).toBe(1);
    const markerCount =
      store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?",
        [projectID, statementHash(statement)],
      )?.n ?? 0;
    expect(markerCount).toBe(1);
    expect(syncSuppressionJournal(store, config).changed).toBe(0);
    expect(syncSuppressionJournal(store, config).changed).toBe(0);
  });

  test("E71.6 eventos fora de ordem: replay determinístico por journal_seq e reparo ordenado", () => {
    const { store, config, projectID } = setup("prj_e71_6", "ses_e71_6");
    const hashA = sha1("hash-a-e71");
    const hashB = sha1("hash-b-e71");
    const ts = now();
    const lines = [
      eventLine({ event_id: "evt_a_2", journal_seq: 2, op: "unsuppress", project_id: projectID, statement_hash: hashA, ts: ts + 2 }),
      eventLine({ event_id: "evt_a_1", journal_seq: 1, op: "suppress", project_id: projectID, statement_hash: hashA, ts: ts + 1 }),
      eventLine({ event_id: "evt_b_2", journal_seq: 2, op: "suppress", project_id: projectID, statement_hash: hashB, ts: ts + 2 }),
      eventLine({ event_id: "evt_b_1", journal_seq: 1, op: "unsuppress", project_id: projectID, statement_hash: hashB, ts: ts + 1 }),
    ];
    writeFileSync(suppressionMarkerPath(config), `${lines.join("\n")}\n`);
    const read = readSuppressionJournal(config);
    expect(read.outOfOrder).toBe(true);
    expect(read.events.map((event) => event.event_id)).toEqual(["evt_a_1", "evt_b_1", "evt_a_2", "evt_b_2"]);
    const sync = syncSuppressionJournal(store, config);
    expect(sync.uncertain).toBe(false);
    expect(
      store.get("SELECT 1 AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [projectID, hashA]),
    ).toBeUndefined();
    expect(
      store.get("SELECT 1 AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [projectID, hashB]),
    ).toBeDefined();
    const flush = flushSuppressionOutbox(store, config);
    expect(flush.repaired).toBe(true);
    const after = readSuppressionJournal(config);
    expect(after.outOfOrder).toBe(false);
    for (let i = 1; i < after.events.length; i++) {
      expect(after.events[i]!.journal_seq).toBeGreaterThanOrEqual(after.events[i - 1]!.journal_seq);
    }
  });

  test("E71.7 relearn explícito: suppress → unsuppress → suppress converge pelo último evento; extração bloqueada", async () => {
    const { store, config, projectID, project, sessionID } = setup("prj_e71_7", "ses_e71_7");
    const statement = "Sempre usar regra relearn E71 ciclo";
    const projectRow = store.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!;
    const slot1 = slotFor(store, config, project, sessionID, "slot_e71_7_1", statement);
    const saved = saveExplicit(store, projectRow, slot1, statement, { config });
    expect(saved.note).toBeDefined();
    forgetNotes(store, projectID, [saved.note!.id], { config });
    const key = `${projectID}|${statementHash(statement)}`;
    expect(
      store.get("SELECT 1 AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [
        projectID,
        statementHash(statement),
      ]),
    ).toBeDefined();
    expect(effectiveSuppressionState(readSuppressionJournal(config).events).get(key)?.op).toBe("suppress");

    const slot2 = slotFor(store, config, project, sessionID, "slot_e71_7_2", statement);
    const relearned = saveExplicit(store, projectRow, slot2, statement, { allowForgotten: true, config });
    expect(relearned.note).toBeDefined();
    expect(
      store.get("SELECT 1 AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [
        projectID,
        statementHash(statement),
      ]),
    ).toBeUndefined();
    expect(
      store.get("SELECT 1 AS n FROM ledger_events WHERE project_id = ? AND kind = 'note.relearned'", [projectID]),
    ).toBeDefined();
    expect(effectiveSuppressionState(readSuppressionJournal(config).events).get(key)?.op).toBe("unsuppress");
    expect(readFileSync(suppressionMarkerPath(config), "utf8")).not.toContain(statement);

    forgetNotes(store, projectID, [relearned.note!.id], { config });
    expect(effectiveSuppressionState(readSuppressionJournal(config).events).get(key)?.op).toBe("suppress");
    const slot3 = slotFor(store, config, project, sessionID, "slot_e71_7_3", statement);
    const blocked = saveVerifiedNote(
      store,
      projectRow,
      slot3,
      { statement, type: "decisao", scope: "projeto", evidence: statement },
      { source: "extrator" },
      { mode: "hash", dim: 512 },
    );
    expect(blocked.rejected).toBe("nota_esquecida");
    const extracted = await extractTurn(store, config, slot3.id, undefined, { projectID, sessionID });
    expect(extracted.notes).toBe(0);
    expect(extracted.skipped).toBe(true);
  }, 20_000);

  test("E71.8 restauração de banco anterior ao esquecimento: reconcile suprime antes de expor sem tocar backup", () => {
    const { store, config, projectID, project, sessionID, dir } = setup("prj_e71_8", "ses_e71_8");
    const statement = "Regra backup anterior E71 unica";
    const slot = slotFor(store, config, project, sessionID, "slot_e71_8", statement);
    const projectRow = store.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!;
    const saved = saveExplicit(store, projectRow, slot, statement);
    expect(saved.note).toBeDefined();
    const backup = backupDatabase(store, config, { destinationDir: join(config.backupDir, "manual") });
    expect(backup.ok).toBe(true);
    forgetNotes(store, projectID, [saved.note!.id], { config });
    const sidecarSource = suppressionMarkerPath(config);
    expect(existsSync(sidecarSource)).toBe(true);

    const restoredDir = tempDir("memd-e71-restored-");
    const restoredPath = join(restoredDir, "restored.db");
    copyFileSync(backup.backupPath, restoredPath);
    copyFileSync(sidecarSource, join(restoredDir, "suppression-markers.jsonl"));
    const restoredConfig: Config = {
      ...config,
      db: restoredPath,
      tokenFile: join(restoredDir, "token"),
      backupDir: join(restoredDir, "backups"),
    };
    const restoredStore = new Store(restoredPath);
    cleanups.push(() => restoredStore.close());
    expect(
      restoredStore.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM notes WHERE project_id = ? AND statement = ?",
        [projectID, statement],
      )?.n ?? 0,
    ).toBe(1);
    const rec = reconcileSuppression(restoredStore, restoredConfig, projectID);
    expect(rec.uncertain).toBe(false);
    expect(rec.suppressedNotes).toBeGreaterThanOrEqual(1);
    expect(
      restoredStore.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM notes WHERE project_id = ? AND statement = ?",
        [projectID, statement],
      )?.n ?? 0,
    ).toBe(0);
    expect(searchNotes(restoredStore, { projectID, query: "backup anterior E71", limit: 5 })).toEqual([]);
    const restoredProject = restoredStore.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!;
    expect(buildStableBlock(restoredStore, restoredProject, restoredConfig)).not.toContain(statement);
    expect(slotContext(restoredStore, slot.id, { projectID, sessionID })).not.toContain(statement);
    expect(existsSync(backup.backupPath)).toBe(true);
    expect(backup.backupPath.startsWith(dir)).toBe(true);
  });

  test("E71.9 FORGET hash-only e diferenças FORGET×PURGE×RESTORE×RELEARN com auditoria sem conteúdo", () => {
    const { store, config, projectID } = setup("prj_e71_9", "ses_e71_9");
    const sForget = "Regra forget E71 dif";
    const nForget = insertNote(store, { projectID, statement: sForget });
    forgetNotes(store, projectID, [nForget.id], { config });
    const mForget = store.get<{ statement: string; content_retained: number; fingerprint_json: string }>(
      "SELECT statement, content_retained, fingerprint_json FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?",
      [projectID, statementHash(sForget)],
    );
    expect(mForget?.statement).toBe("");
    expect(mForget?.content_retained).toBe(0);
    const fpForget = JSON.parse(mForget?.fingerprint_json ?? "[]") as string[];
    expect(fpForget).toContain(statementHash(sForget));
    expect(fpForget.join(" ")).not.toContain(sForget);
    const ledgerForget = store.get<{ payload: string }>(
      "SELECT payload FROM ledger_events WHERE project_id = ? AND kind = 'note.forgotten' AND entity_id = ? ORDER BY rowid DESC LIMIT 1",
      [projectID, nForget.id],
    );
    expect(ledgerForget?.payload ?? "").not.toContain(sForget);
    expect(JSON.parse(ledgerForget?.payload ?? "{}").mode).toBe("forget");
    expect(
      store.get("SELECT 1 AS n FROM ledger_events WHERE project_id = ? AND kind = 'note.purged' AND entity_id = ?", [
        projectID,
        nForget.id,
      ]),
    ).toBeUndefined();

    const sPurge = "Regra purge E71 dif";
    const nPurge = insertNote(store, { projectID, statement: sPurge });
    purgeNotes(store, projectID, [nPurge.id], { config });
    const mPurge = store.get<{ statement: string; content_retained: number; fingerprint_json: string }>(
      "SELECT statement, content_retained, fingerprint_json FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?",
      [projectID, statementHash(sPurge)],
    );
    expect(mPurge?.statement).toBe("");
    expect(mPurge?.content_retained).toBe(0);
    expect(JSON.parse(mPurge?.fingerprint_json ?? "[]")).toContain(statementHash(sPurge));
    const ledgerPurge = store.get<{ payload: string }>(
      "SELECT payload FROM ledger_events WHERE project_id = ? AND kind = 'note.forgotten' AND entity_id = ? ORDER BY rowid DESC LIMIT 1",
      [projectID, nPurge.id],
    );
    expect(JSON.parse(ledgerPurge?.payload ?? "{}").mode).toBe("purge");
    expect(
      store.get("SELECT 1 AS n FROM ledger_events WHERE project_id = ? AND kind = 'note.purged' AND entity_id = ?", [
        projectID,
        nPurge.id,
      ]),
    ).toBeDefined();
    const sidecarRaw = readFileSync(suppressionMarkerPath(config), "utf8");
    expect(sidecarRaw).not.toContain(sForget);
    expect(sidecarRaw).not.toContain(sPurge);
    expect(sidecarRaw).toContain('"op":"suppress"');

    const sArch = "Regra arquivavel E71";
    const nArch = insertNote(store, { projectID, statement: sArch });
    archiveNotes(store, projectID, [nArch.id]);
    expect(
      store.get<{ n: number }>("SELECT COUNT(*) AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [
        projectID,
        statementHash(sArch),
      ])?.n ?? 0,
    ).toBe(0);
    const restoredArch = restoreNotes(store, projectID, [nArch.id], { mode: "hash", dim: 512 }, { config });
    expect(restoredArch.restored).toBe(1);

    const sRestore = "Regra restaurar esquecida E71";
    const nRestore = insertNote(store, { projectID, statement: sRestore });
    archiveNotes(store, projectID, [nRestore.id]);
    store.run(
      `INSERT INTO forgotten_notes(project_id, statement_hash, statement, content_retained, fingerprint_json, scope, source_note_id, created_at, updated_at)
       VALUES(?, ?, '', 0, ?, 'projeto', ?, ?, ?)`,
      [projectID, statementHash(sRestore), JSON.stringify(statementFingerprint(sRestore)), nRestore.id, now(), now()],
    );
    enqueueSuppressionEvent(
      store,
      {
        projectID,
        statementHash: statementHash(sRestore),
        op: "suppress",
        noteID: nRestore.id,
        scope: "projeto",
        fingerprint: statementFingerprint(sRestore),
      },
      config,
    );
    flushSuppressionOutbox(store, config);
    const denied = restoreNotes(store, projectID, [nRestore.id], { mode: "hash", dim: 512 }, { config });
    expect(denied.restored).toBe(0);
    expect(denied.rejected).toContain("nota_esquecida");
    const allowed = restoreNotes(store, projectID, [nRestore.id], { mode: "hash", dim: 512 }, { allowForgotten: true, config });
    expect(allowed.restored).toBe(1);
    expect(
      store.get("SELECT 1 AS n FROM ledger_events WHERE project_id = ? AND kind = 'note.relearned' AND entity_id = ?", [
        projectID,
        nRestore.id,
      ]),
    ).toBeDefined();
    expect(
      effectiveSuppressionState(readSuppressionJournal(config).events).get(`${projectID}|${statementHash(sRestore)}`)?.op,
    ).toBe("unsuppress");
  });

  test("E71.10 files_json e demais JSON do slot são redigidos preservando caminhos independentes e slots_fts", () => {
    const { store, config, projectID, project, sessionID } = setup("prj_e71_10", "ses_e71_10");
    const statement = "SEGREDO_FILES_E71_UNICO";
    const slot = slotFor(
      store,
      config,
      project,
      sessionID,
      "slot_e71_10",
      `prefixo independente ${statement} sufixo independente`,
    );
    const projectRow = store.get<any>("SELECT * FROM projects WHERE id = ?", [projectID])!;
    const saved = saveExplicit(store, projectRow, slot, statement);
    expect(saved.note).toBeDefined();
    store.run("UPDATE slots SET files_json = ?, commands_json = ?, errors_json = ?, tools_json = ? WHERE id = ?", [
      JSON.stringify(["src/independente.ts", statement, `arquivo-${statement}.ts`]),
      JSON.stringify(["echo ok", `rodar ${statement}`]),
      JSON.stringify([statement]),
      JSON.stringify([{ tool: "x", input: { text: statement } }]),
      slot.id,
    ]);
    store.indexSlot(store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slot.id])! as never);
    forgetNotes(store, projectID, [saved.note!.id], { config });
    const row = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slot.id]);
    expect(row).toBeDefined();
    expect(row?.user_text ?? "").not.toContain(statement);
    expect(row?.user_text ?? "").toContain("prefixo independente");
    expect(row?.user_text ?? "").toContain("sufixo independente");
    const files = JSON.parse(row?.files_json ?? "[]") as string[];
    expect(files).toContain("src/independente.ts");
    expect(JSON.stringify(files)).not.toContain(statement);
    expect(row?.files_json ?? "").not.toContain(statement);
    expect(row?.commands_json ?? "").not.toContain(statement);
    expect(row?.errors_json ?? "").not.toContain(statement);
    expect(row?.tools_json ?? "").not.toContain(statement);
    const ftsRow = store.get<{ user_text: string }>("SELECT user_text FROM slots_fts WHERE slot_id = ?", [slot.id]);
    expect(ftsRow?.user_text ?? "").not.toContain(statement);

    // Slot criado depois do esquecimento com o texto suprimido: leitura suprimida por hash.
    const lateSlot = slotFor(store, config, project, sessionID, "slot_e71_10_late", statement);
    expect(slotContext(store, lateSlot.id, { projectID, sessionID })).not.toContain(statement);
    const slots = searchSlots(store, projectID, "SEGREDO_FILES_E71", 10);
    expect(slots.some((item) => item.user_text.includes(statement))).toBe(false);
  });

  test("E71.11 verifyBackup integra journal externo: consistente ok; resíduo/divergência/incerteza falham; legado ok", () => {
    // Consistente: backup após forget com marcador+journal.
    const a = setup("prj_e71_11a", "ses_e71_11a");
    const stA = "Regra verify backup consistente E71";
    const nA = insertNote(a.store, { projectID: a.projectID, statement: stA });
    forgetNotes(a.store, a.projectID, [nA.id], { config: a.config });
    const backupA = backupDatabase(a.store, a.config, { destinationDir: join(a.config.backupDir, "manual") });
    const v1 = verifyBackup({
      backupPath: backupA.backupPath,
      sourceDb: a.config.db,
      projectID: a.projectID,
      config: a.config,
    });
    expect(v1.ok).toBe(true);
    expect(v1.checks.suppressionOk).toBe(true);
    expect(v1.checks.suppressionUncertain).toBe(false);
    expect(v1.checks.suppressionJournal.present).toBe(true);
    expect(v1.checks.suppressionJournal.readable).toBe(true);
    expect(v1.checks.suppressionJournal.events).toBeGreaterThanOrEqual(1);
    expect(v1.checks.suppressionJournal.effectiveSuppressions).toBeGreaterThanOrEqual(1);
    expect(v1.checks.suppressionJournal.missingMarkers).toBe(0);
    expect(v1.checks.residualSuppressedNotes).toBe(0);

    // Resíduo/divergência: backup anterior ao forget + journal exige supressão.
    const b = setup("prj_e71_11b", "ses_e71_11b");
    const stB = "Regra backup antigo residuo E71";
    const nB = insertNote(b.store, { projectID: b.projectID, statement: stB });
    const oldBackup = backupDatabase(b.store, b.config, { destinationDir: join(b.config.backupDir, "manual") });
    forgetNotes(b.store, b.projectID, [nB.id], { config: b.config });
    const v2 = verifyBackup({
      backupPath: oldBackup.backupPath,
      sourceDb: b.config.db,
      projectID: b.projectID,
      config: b.config,
    });
    expect(v2.ok).toBe(false);
    expect(v2.checks.suppressionOk).toBe(false);
    expect(v2.checks.residualSuppressedNotes).toBeGreaterThanOrEqual(1);
    expect(v2.checks.suppressionJournal.missingMarkers).toBeGreaterThanOrEqual(1);
    expect(v2.checks.suppressionJournal.events).toBeGreaterThanOrEqual(1);
    expect(v2.error).toBe("residuos_suprimidos");

    // Incerteza: journal ausente quando o backup espera journal.
    const c = setup("prj_e71_11c", "ses_e71_11c");
    const stC = "Regra backup incerto E71";
    const nC = insertNote(c.store, { projectID: c.projectID, statement: stC });
    forgetNotes(c.store, c.projectID, [nC.id], { config: c.config });
    const backupC = backupDatabase(c.store, c.config, { destinationDir: join(c.config.backupDir, "manual") });
    rmSync(suppressionMarkerPath(c.config), { force: true });
    const v3 = verifyBackup({
      backupPath: backupC.backupPath,
      sourceDb: c.config.db,
      projectID: c.projectID,
      config: c.config,
    });
    expect(v3.ok).toBe(false);
    expect(v3.checks.suppressionUncertain).toBe(true);
    expect(v3.checks.suppressionOk).toBe(false);
    expect(v3.error).toBe("suppression_incerta");

    // Incerteza: journal corrompido no meio.
    const d = setup("prj_e71_11d", "ses_e71_11d");
    const stD = "Regra backup journal corrompido E71";
    const nD = insertNote(d.store, { projectID: d.projectID, statement: stD });
    forgetNotes(d.store, d.projectID, [nD.id], { config: d.config });
    const backupD = backupDatabase(d.store, d.config, { destinationDir: join(d.config.backupDir, "manual") });
    const validLine = readFileSync(suppressionMarkerPath(d.config), "utf8").trim().split("\n")[0] ?? "";
    writeFileSync(suppressionMarkerPath(d.config), `${validLine}\n{"quebrado": tru}\n${validLine}\n`);
    const v4 = verifyBackup({
      backupPath: backupD.backupPath,
      sourceDb: d.config.db,
      projectID: d.projectID,
      config: d.config,
    });
    expect(v4.ok).toBe(false);
    expect(v4.checks.suppressionUncertain).toBe(true);
    expect(v4.error).toBe("suppression_incerta");

    // Legado sem sidecar/expectativa de journal continua ok.
    const e = setup("prj_e71_11e", "ses_e71_11e");
    insertNote(e.store, { projectID: e.projectID, statement: "Nota legada sem supressao E71" });
    const backupE = backupDatabase(e.store, e.config, { destinationDir: join(e.config.backupDir, "manual") });
    const v5 = verifyBackup({
      backupPath: backupE.backupPath,
      sourceDb: e.config.db,
      projectID: e.projectID,
      config: e.config,
    });
    expect(v5.ok).toBe(true);
    expect(v5.checks.suppressionJournal.present).toBe(false);
    expect(v5.checks.suppressionJournal.legacyExpected).toBe(false);
    expect(v5.checks.suppressionUncertain).toBe(false);
  });

  test("E71.12 fingerprint hash-only detecta resíduos sem proveniência sem reproduzir statement e sem apagar", () => {
    const { store, config, projectID, sessionID } = setup("prj_e71_12", "ses_e71_12");
    const statement = "Sempre usar quatro espacos no arquivo alpha beta gamma e71";
    const note = insertNote(store, { projectID, statement });
    forgetNotes(store, projectID, [note.id], { config });
    const marker = store.get<{ statement: string; content_retained: number; fingerprint_json: string }>(
      "SELECT statement, content_retained, fingerprint_json FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?",
      [projectID, statementHash(statement)],
    );
    expect(marker?.statement).toBe("");
    expect(marker?.content_retained).toBe(0);
    const fingerprint = JSON.parse(marker?.fingerprint_json ?? "[]") as string[];
    expect(fingerprint.length).toBeGreaterThan(1);
    expect(fingerprint).toContain(statementHash(statement));
    expect(fingerprint.join(" ")).not.toContain(statement);
    const rawSidecar = readFileSync(suppressionMarkerPath(config), "utf8");
    expect(rawSidecar).not.toContain(statement);
    expect(rawSidecar).toContain('"fingerprint"');

    // Derivados sem proveniência inseridos após o forget (board parcial + knowledge exato).
    putBoard(store, projectID, sessionID, "usar quatro espacos no arquivo alpha\nlinha independente");
    const ts = now();
    store.run(
      `INSERT INTO cognitive_missions(id, project_id, session_id, role, problem, state, state_version, knowledge_json, last_result, created_at, updated_at)
       VALUES('cms_e71_12', ?, ?, 'software-engineer', 'p', 'ACTIVE', 0, ?, ?, ?, ?)`,
      [projectID, sessionID, JSON.stringify({ notes: [statement] }), statement, ts, ts],
    );
    const report = scanSuppressionResidues(store, config, projectID);
    expect(report.markers).toBeGreaterThanOrEqual(1);
    expect(report.whiteboardPotential).toBeGreaterThanOrEqual(1);
    expect(report.knowledgeResidues).toBeGreaterThanOrEqual(1);
    expect(report.uncertain).toBe(false);
    expect(JSON.stringify(report)).not.toContain(statement);
    expect(getBoard(store, projectID, sessionID)?.content ?? "").toContain("usar quatro espacos no arquivo alpha");
    expect(store.get("SELECT 1 AS n FROM cognitive_missions WHERE id = 'cms_e71_12'")).toBeDefined();
  });
});
