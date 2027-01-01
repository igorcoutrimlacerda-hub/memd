import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, type Config } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import { forgetNotes, purgeNotes, buildImpactReport } from "../src/core/notes.ts";
import {
  reconcileSuppression,
  scanSuppressionResidues,
  scrubLegacyOrphans,
  statementFingerprint,
  statementHash,
  suppressionMarkerPath,
} from "../src/core/retention.ts";
import { backupDatabase, verifyBackup } from "../src/core/backup.ts";
import { checkDatabaseIntegrity } from "../src/core/schema-integrity.ts";
import { now } from "../src/util.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (!fn) continue;
    try {
      fn();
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
  config.embeddings = { ...config.embeddings, mode: "off" };
  config.guide = { mode: "off" };
  config.sleep = { ...config.sleep, idleMinutes: 1_000_000, checkEveryMinutes: 1_000_000 };
  config.attention = { ...config.attention, neural: { ...config.attention.neural, enabled: false } };
  config.exclude = [];
  return config;
}

function setup(prefix = "memoria-e89-") {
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
  const project = ensureProject(store, { id: "prj_e89", directory: join(dir, "project") });
  ensureSession(store, { sessionID: "ses_e89", projectID: project.id, directory: join(dir, "project") });
  return { dir, config, store, project, projectID: project.id, sessionID: "ses_e89" };
}

function insertNote(store: Store, projectID: string, id: string, statement: string): void {
  const ts = now();
  store.run(
    `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, confirmations, times_seen,
       importance, valid, source, created_at, updated_at)
     VALUES(?, ?, 'projeto', 'decisao', ?, 'confirmada', ?, 'usuario', 0, 1, 0.7, 1, 'usuario', ?, ?)`,
    [id, projectID, statement, statement, ts, ts],
  );
  store.indexNote(store.get<{ id: string; statement: string; evidence: string }>("SELECT id, statement, evidence FROM notes WHERE id = ?", [id])!);
}

function insertOrphan(
  store: Store,
  input: { table?: string; rowId: string; payload: unknown; reason?: string; payloadText?: string },
): void {
  store.run(
    "INSERT INTO legacy_orphans(table_name, row_id, payload_json, reason, created_at) VALUES(?, ?, ?, ?, ?)",
    [
      input.table ?? "task_snapshots",
      input.rowId,
      input.payloadText ?? JSON.stringify(input.payload),
      input.reason ?? "project_id_inexistente",
      now(),
    ],
  );
}

function orphanPayload(store: Store, rowId: string): string {
  return store.get<{ payload_json: string }>("SELECT payload_json FROM legacy_orphans WHERE row_id = ?", [rowId])?.payload_json ?? "";
}

describe("E8.9 — consolidação das ressalvas da E8", () => {
  test("E89.1 forget/purge redigem legacy_orphans (statement/noteIDs) preservando campos independentes e escopo de projeto", () => {
    const ctx = setup();
    const other = ensureProject(ctx.store, { id: "prj_e89_outro", directory: join(ctx.dir, "other") });
    const statement = "SEGREDO_E89_ORPHAN_FORGET";
    insertNote(ctx.store, ctx.projectID, "note_e89_f", statement);
    insertOrphan(ctx.store, {
      rowId: "orphan_f1",
      payload: {
        project_id: ctx.projectID,
        session_id: ctx.sessionID,
        title: "Titulo independente",
        note_ids: ["note_e89_f", "note_keep_e89"],
        context: { statement, note_id: "note_e89_f", independent: "preservar_contexto" },
      },
    });
    insertOrphan(ctx.store, {
      table: "attention_states",
      rowId: "orphan_other_project",
      payload: { project_id: other.id, statement, note_ids: ["note_e89_f"], independent: "outro_projeto" },
    });
    const otherBefore = orphanPayload(ctx.store, "orphan_other_project");
    const res = forgetNotes(ctx.store, ctx.projectID, ["note_e89_f"], { config: ctx.config });
    expect(res.deleted).toBe(1);
    const payload = orphanPayload(ctx.store, "orphan_f1");
    expect(payload).toBeTruthy();
    expect(payload).not.toContain(statement);
    expect(payload).not.toContain("note_e89_f");
    expect(payload).toContain("Titulo independente");
    expect(payload).toContain("preservar_contexto");
    expect(payload).toContain("note_keep_e89");
    expect(ctx.store.get("SELECT 1 AS n FROM legacy_orphans WHERE row_id = 'orphan_f1'")).toBeDefined();
    // Órfão de outro projeto não foi redigido por um FORGET local.
    expect(orphanPayload(ctx.store, "orphan_other_project")).toBe(otherBefore);

    const statement2 = "SEGREDO_E89_ORPHAN_PURGE";
    insertNote(ctx.store, ctx.projectID, "note_e89_p", statement2);
    insertOrphan(ctx.store, {
      rowId: "orphan_p1",
      payload: {
        project_id: ctx.projectID,
        title: "Outro titulo",
        note_id: "note_e89_p",
        details: { text: `texto ${statement2} fim`, keep: "campo_independente" },
      },
    });
    const purge = purgeNotes(ctx.store, ctx.projectID, ["note_e89_p"], { config: ctx.config });
    expect(purge.purged).toBe(1);
    const payload2 = orphanPayload(ctx.store, "orphan_p1");
    expect(payload2).not.toContain(statement2);
    expect(payload2).not.toContain("note_e89_p");
    expect(payload2).toContain("campo_independente");
    expect(payload2).toContain("Outro titulo");
    const marker = ctx.store.get<{ statement: string; content_retained: number }>(
      "SELECT statement, content_retained FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?",
      [ctx.projectID, statementHash(statement2)],
    );
    expect(marker).toEqual({ statement: "", content_retained: 0 });
  });

  test("E89.2 dryRun/scan reportam resíduo em legacy_orphans sem mutar nem vazar; reconcile redige por fingerprint/hash; backup antigo reconciliado", () => {
    const ctx = setup();
    const statement = "SEGREDO_E89_SCAN_RECONCILE";
    insertNote(ctx.store, ctx.projectID, "note_e89_s", statement);
    forgetNotes(ctx.store, ctx.projectID, ["note_e89_s"], { config: ctx.config });
    expect(ctx.store.get("SELECT 1 AS n FROM forgotten_notes WHERE project_id = ? AND statement_hash = ?", [ctx.projectID, statementHash(statement)])).toBeDefined();
    insertOrphan(ctx.store, {
      rowId: "orphan_sensitive",
      payload: { project_id: ctx.projectID, title: "Titulo", statement, note_ids: ["note_e89_s"], context: { text: statement } },
    });
    insertOrphan(ctx.store, {
      rowId: "orphan_independent",
      payload: { project_id: ctx.projectID, title: "Independente", value: "conteudo sem relacao" },
    });
    const sensitiveBefore = orphanPayload(ctx.store, "orphan_sensitive");
    const independentBefore = orphanPayload(ctx.store, "orphan_independent");

    const dryReport = scanSuppressionResidues(ctx.store, ctx.config, ctx.projectID);
    expect(dryReport.legacyOrphanResidues).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(dryReport)).not.toContain(statement);
    expect(orphanPayload(ctx.store, "orphan_sensitive")).toBe(sensitiveBefore);

    // buildImpactReport dryRun (nota ainda existente) não muta e não vaza statement.
    insertNote(ctx.store, ctx.projectID, "note_e89_dry", statement);
    const impact = buildImpactReport(ctx.store, ctx.projectID, [ctx.store.get<any>("SELECT * FROM notes WHERE id = 'note_e89_dry'")!], "forget");
    expect(impact.counts.legacyOrphanResidues).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(impact)).not.toContain(statement);
    expect(orphanPayload(ctx.store, "orphan_sensitive")).toBe(sensitiveBefore);
    ctx.store.run("DELETE FROM notes WHERE id = 'note_e89_dry'");

    // Backup antigo (antes do reconcile) contém o órfão sensível; reconcile no restaurado redige por hash/fingerprint.
    const backupOld = backupDatabase(ctx.store, ctx.config, { destinationDir: join(ctx.config.backupDir, "old") });
    expect(backupOld.ok).toBe(true);
    const restoredDir = tempDir("memoria-e89-restored-");
    const restoredPath = join(restoredDir, "restored.db");
    copyFileSync(backupOld.backupPath, restoredPath);
    copyFileSync(suppressionMarkerPath(ctx.config), join(restoredDir, "suppression-markers.jsonl"));
    const restoredConfig: Config = {
      ...ctx.config,
      db: restoredPath,
      tokenFile: join(restoredDir, "token"),
      backupDir: join(restoredDir, "backups"),
    };
    const restored = new Store(restoredPath);
    cleanups.push(() => {
      try {
        restored.close();
      } catch {
        // ignore
      }
    });
    const recRestored = reconcileSuppression(restored, restoredConfig, ctx.projectID);
    expect(recRestored.legacyOrphansRedacted).toBeGreaterThanOrEqual(1);
    const restoredPayload = orphanPayload(restored, "orphan_sensitive");
    expect(restoredPayload).not.toContain(statement);
    expect(restoredPayload).not.toContain("note_e89_s");
    expect(orphanPayload(restored, "orphan_independent")).toBe(independentBefore);

    const rec = reconcileSuppression(ctx.store, ctx.config, ctx.projectID);
    expect(rec.legacyOrphansRedacted).toBeGreaterThanOrEqual(1);
    const payload = orphanPayload(ctx.store, "orphan_sensitive");
    expect(payload).not.toContain(statement);
    expect(payload).not.toContain("note_e89_s");
    expect(payload).toBe(JSON.stringify({ redacted: true, reason: "politica_privacidade" }));
    expect(orphanPayload(ctx.store, "orphan_independent")).toBe(independentBefore);
    expect(ctx.store.get("SELECT 1 AS n FROM legacy_orphans WHERE row_id = 'orphan_sensitive'")).toBeDefined();

    // Backup após reconcile não contém statement no legacy_orphans.
    const backupClean = backupDatabase(ctx.store, ctx.config, { destinationDir: join(ctx.config.backupDir, "clean") });
    const verifyCopyDir = tempDir("memoria-e89-verify-");
    const copyPath = join(verifyCopyDir, "copy.db");
    copyFileSync(backupClean.backupPath, copyPath);
    const raw = new Database(copyPath);
    const rows = raw.query("SELECT payload_json FROM legacy_orphans").all() as Array<{ payload_json: string }>;
    raw.close();
    expect(rows.some((row) => row.payload_json.includes(statement))).toBe(false);
    expect(backupClean.ok).toBe(true);
  });

  test("E89.3 banco legado com órfão sensível: migração quarentena, checkDatabaseIntegrity sanitizado, forget limpa e backup preserva", () => {
    const dir = tempDir("memoria-e89-legacy-");
    const dbPath = join(dir, "legacy.db");
    const statement = "SEGREDO_E89_LEGACY_ORPHAN";
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY, directory TEXT NOT NULL DEFAULT '', remote TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL DEFAULT '', guide_text TEXT, guide_hash TEXT, guide_updated_at INTEGER,
        excluded INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE attention_states (
        project_id TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '', agent TEXT NOT NULL DEFAULT 'software-engineer',
        state TEXT NOT NULL DEFAULT 'OBSERVE', active_work_id TEXT, active_progress REAL NOT NULL DEFAULT 0,
        exploration_count INTEGER NOT NULL DEFAULT 0, reassess_without_progress INTEGER NOT NULL DEFAULT 0,
        quick_tasks_streak INTEGER NOT NULL DEFAULT 0, last_progress_at INTEGER, last_decision_at INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (project_id, session_id, agent)
      );
    `);
    const ts = now();
    raw.query("INSERT INTO projects(id, directory, created_at) VALUES('prj_e89_legado', ?, ?)").run(dir, ts);
    raw.query("INSERT INTO attention_states(project_id, session_id, agent, state, active_work_id, created_at, updated_at) VALUES('prj_e89_legado','s','software-engineer','OBSERVE','work_ok',?,?)").run(ts, ts);
    raw.query(
      "INSERT INTO attention_states(project_id, session_id, agent, state, active_work_id, created_at, updated_at) VALUES('prj_e89_orfao','s','software-engineer','SUSPEND',?,?,?)",
    ).run(statement, ts, ts);
    raw.close();

    const config = baseConfig(dir);
    const store = new Store(dbPath);
    cleanups.push(() => {
      try {
        store.close();
      } catch {
        // ignore
      }
    });
    const integrity = checkDatabaseIntegrity(store);
    expect(integrity.orphans.total).toBe(1);
    expect(JSON.stringify(integrity)).not.toContain(statement);
    const quarantine = store.get<{ payload_json: string }>("SELECT payload_json FROM legacy_orphans");
    expect(quarantine?.payload_json ?? "").toContain(statement);

    insertNote(store, "prj_e89_legado", "note_e89_l", statement);
    forgetNotes(store, "prj_e89_legado", ["note_e89_l"], { config });
    const cleaned = store.get<{ payload_json: string }>("SELECT payload_json FROM legacy_orphans");
    expect(cleaned).toBeDefined();
    expect(cleaned!.payload_json).not.toContain(statement);
    expect(store.get("SELECT 1 AS n FROM legacy_orphans")).toBeDefined();
    expect(JSON.stringify(checkDatabaseIntegrity(store))).not.toContain(statement);

    const backup = backupDatabase(store, config, { destinationDir: join(config.backupDir, "manual") });
    const copyDir = tempDir("memoria-e89-backup-copy-");
    const copyPath = join(copyDir, "copy.db");
    copyFileSync(backup.backupPath, copyPath);
    const rawBackup = new Database(copyPath);
    const payload = rawBackup.query("SELECT payload_json FROM legacy_orphans").all() as Array<{ payload_json: string }>;
    rawBackup.close();
    expect(payload.every((row) => !row.payload_json.includes(statement))).toBe(true);
  });

  test("E89.4 falha de migração v2: rollback/diagnóstico persistente/retry seguro/backup compatível", () => {
    const dir = tempDir("memoria-e89-migfail-");
    const dbPath = join(dir, "legacy.db");
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY, directory TEXT NOT NULL DEFAULT '', remote TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL DEFAULT '', guide_text TEXT, guide_hash TEXT, guide_updated_at INTEGER,
        excluded INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE attention_states (
        project_id TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '', agent TEXT NOT NULL DEFAULT 'software-engineer',
        state TEXT NOT NULL DEFAULT 'OBSERVE', active_work_id TEXT, active_progress REAL NOT NULL DEFAULT 0,
        exploration_count INTEGER NOT NULL DEFAULT 0, reassess_without_progress INTEGER NOT NULL DEFAULT 0,
        quick_tasks_streak INTEGER NOT NULL DEFAULT 0, last_progress_at INTEGER, last_decision_at INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (project_id, session_id, agent)
      );
      CREATE TABLE legacy_orphans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        table_name TEXT NOT NULL, row_id TEXT NOT NULL, payload_json TEXT NOT NULL,
        reason TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(table_name, row_id)
      );
      CREATE TRIGGER bloqueio_v2 BEFORE INSERT ON legacy_orphans BEGIN SELECT RAISE(ABORT, 'bloqueio_migracao_v2'); END;
    `);
    const ts = now();
    raw.query("INSERT INTO projects(id, directory, created_at) VALUES('prj_e89_mig', ?, ?)").run(dir, ts);
    raw.query("INSERT INTO attention_states(project_id, session_id, agent, state, active_work_id, created_at, updated_at) VALUES('prj_e89_mig','s','software-engineer','FOCUS','work_valido',?,?)").run(ts, ts);
    raw.query("INSERT INTO attention_states(project_id, session_id, agent, state, active_work_id, created_at, updated_at) VALUES('prj_e89_orfao','s','software-engineer','SUSPEND','work_orfao',?,?)").run(ts, ts);
    raw.close();

    const config = baseConfig(dir);
    const failedStore = new Store(dbPath);
    // Banco continua abrível, com dados legados intactos e v2 NÃO aplicada.
    const failedIntegrity = checkDatabaseIntegrity(failedStore);
    expect(failedIntegrity.schemaVersion).toBe("1");
    expect(failedIntegrity.migrations.map((item) => item.version)).toEqual([1]);
    expect(failedIntegrity.pendingMigrations).toEqual([2]);
    expect(failedIntegrity.migrationFailures.unresolved).toBeGreaterThanOrEqual(1);
    expect(failedIntegrity.migrationFailures.latest?.error ?? "").toContain("bloqueio_migracao_v2");
    expect(failedIntegrity.issues).toContain("migration_failed");
    expect(failedIntegrity.issues).toContain("pending_migrations");
    expect(failedIntegrity.ok).toBe(false);
    expect(failedStore.get<{ n: number }>("SELECT COUNT(*) AS n FROM attention_states")?.n).toBe(2);
    expect(
      failedStore.get<{ state: string; active_work_id: string }>(
        "SELECT state, active_work_id FROM attention_states WHERE project_id = 'prj_e89_orfao'",
      ),
    ).toEqual({ state: "SUSPEND", active_work_id: "work_orfao" });
    expect(failedStore.get<{ n: number }>("SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 2")?.n).toBe(0);

    const failedBackup = backupDatabase(failedStore, config, { destinationDir: join(config.backupDir, "failed") });
    expect(failedBackup.ok).toBe(true);
    const failedVerify = verifyBackup({ backupPath: failedBackup.backupPath, sourceDb: dbPath, config });
    expect(failedVerify.integrity).toBe("ok");
    expect(failedVerify.checks.schemaVersion).toBe("1");
    expect(failedVerify.checks.pendingMigrations).toEqual([2]);
    expect(failedVerify.checks.migrationFailures.unresolved).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(failedVerify)).not.toContain("work_orfao");

    failedStore.run("DROP TRIGGER bloqueio_v2");
    failedStore.close();
    const retryStore = new Store(dbPath);
    cleanups.push(() => {
      try {
        retryStore.close();
      } catch {
        // ignore
      }
    });
    const retryIntegrity = checkDatabaseIntegrity(retryStore);
    expect(retryIntegrity.schemaVersion).toBe("2");
    expect(retryIntegrity.migrations.map((item) => item.version)).toEqual([1, 2]);
    expect(retryIntegrity.pendingMigrations).toEqual([]);
    expect(retryIntegrity.migrationFailures.unresolved).toBe(0);
    expect(retryIntegrity.migrationFailures.total).toBeGreaterThanOrEqual(1);
    expect(retryIntegrity.migrationFailures.latest?.resolvedAt).not.toBeNull();
    expect(retryIntegrity.foreignKeyCheck.ok).toBe(true);
    expect(retryIntegrity.ok).toBe(true);
    expect(retryStore.get<{ state: string; active_work_id: string }>(
      "SELECT state, active_work_id FROM attention_states WHERE project_id = 'prj_e89_mig'",
    )).toEqual({ state: "FOCUS", active_work_id: "work_valido" });
    expect(retryStore.get("SELECT 1 AS n FROM attention_states WHERE project_id = 'prj_e89_orfao'")).toBeUndefined();
    expect(retryStore.get("SELECT 1 AS n FROM legacy_orphans WHERE table_name = 'attention_states'")).toBeDefined();

    const afterBackup = backupDatabase(retryStore, config, { destinationDir: join(config.backupDir, "after") });
    const afterVerify = verifyBackup({ backupPath: afterBackup.backupPath, sourceDb: dbPath, config });
    expect(afterVerify.ok).toBe(true);
    expect(afterVerify.checks.schemaVersion).toBe("2");
    expect(afterVerify.checks.pendingMigrations).toEqual([]);
    expect(afterVerify.checks.migrationFailures.unresolved).toBe(0);
  });

  test("E89.5 scrubLegacyOrphans direto: hash-only por fingerprint, órfão independente intacto e linha preservada", () => {
    const ctx = setup();
    const statement = "Sempre usar quatro espacos no arquivo alpha beta gamma e89";
    const fingerprint = statementFingerprint(statement);
    insertOrphan(ctx.store, {
      rowId: "orphan_fp",
      payload: { project_id: ctx.projectID, context: { text: statement }, keep: "campo_independente" },
    });
    insertOrphan(ctx.store, {
      rowId: "orphan_indep",
      payload: { project_id: ctx.projectID, context: { text: "texto completamente independente" } },
    });
    const indepBefore = orphanPayload(ctx.store, "orphan_indep");
    const dry = scrubLegacyOrphans(ctx.store, {
      statementHashes: [statementHash(statement)],
      fingerprints: fingerprint,
      projectIDs: [ctx.projectID],
      dryRun: true,
    });
    expect(dry.entriesRedacted).toBeGreaterThanOrEqual(1);
    expect(orphanPayload(ctx.store, "orphan_fp")).toContain(statement);
    const wet = scrubLegacyOrphans(ctx.store, {
      statementHashes: [statementHash(statement)],
      fingerprints: fingerprint,
      projectIDs: [ctx.projectID],
    });
    expect(wet.entriesRedacted).toBeGreaterThanOrEqual(1);
    expect(orphanPayload(ctx.store, "orphan_fp")).not.toContain(statement);
    expect(orphanPayload(ctx.store, "orphan_fp")).toBe(JSON.stringify({ redacted: true, reason: "politica_privacidade" }));
    expect(orphanPayload(ctx.store, "orphan_indep")).toBe(indepBefore);
    expect(ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM legacy_orphans")?.n).toBe(2);
  });
});
