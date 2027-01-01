import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import type { Config } from "../config.ts";
import type { Store } from "../db.ts";
import { assertInsideDir, projectRepoDir } from "../ledger.ts";
import { effectiveSuppressionState, readSuppressionJournal } from "./retention.ts";
import { ensureDir, expandHome, memdHome, normalizeWs, now, sha1 } from "../util.ts";

export interface BackupOptions {
  destinationDir?: string;
  label?: string;
}

export interface BackupResult {
  ok: true;
  method: string;
  sourceDb: string;
  backupPath: string;
  bytes: number;
  sha256: string;
  createdAt: number;
  walMode: boolean;
}

export interface BackupChecks {
  latestPlanStep?: { planId: string; stepId: string; status: string; title: string } | null;
  pendingTasks: number;
  forgottenNotes: number;
  residualSuppressedNotes: number;
  suppressionOk: boolean;
  suppressionUncertain: boolean;
  schemaVersion: string;
  foreignKeyCheck: { ok: boolean; violations: number };
  pendingMigrations: number[];
  migrationFailures: { total: number; unresolved: number };
  suppressionJournal: {
    present: boolean;
    readable: boolean;
    events: number;
    corruptLines: number;
    truncatedTail: boolean;
    effectiveSuppressions: number;
    missingMarkers: number;
    legacyExpected: boolean;
  };
  ledgerCompatibility: {
    checked: boolean;
    ok: boolean;
    missingCommitShas: string[];
    details: string[];
  };
}

export interface VerifyBackupResult {
  ok: boolean;
  isolatedPath: string;
  integrity: string;
  checks: BackupChecks;
  error?: string;
}

function dayStamp(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function safeLabel(label: string | undefined): string {
  if (!label) return "";
  const clean = label.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 40);
  return clean;
}

function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function walModeOf(store: Store): boolean {
  try {
    const row = store.get<{ journal_mode: string }>("PRAGMA journal_mode");
    return String(row?.journal_mode ?? "").toLowerCase() === "wal";
  } catch {
    return false;
  }
}

function sha256OfFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * Cria um backup consistente do SQLite (inclui dados confirmados em WAL)
 * sem nunca escrever no banco ativo. Usa VACUUM INTO e, em fallback,
 * serialização do banco via bun:sqlite.
 */
export function backupBaseDir(config: Config): string {
  return resolve(expandHome(config.backupDir || join(memdHome(), "backups")));
}

export function backupDatabase(store: Store, config: Config, opts: BackupOptions = {}): BackupResult {
  const activeDb = resolve(expandHome(config.db));
  const baseDir = backupBaseDir(config);
  const requestedDir = opts.destinationDir ?? join(baseDir, dayStamp(new Date()));
  const destinationDir = assertInsideDir(baseDir, resolve(expandHome(requestedDir)), {
    allowRoot: true,
    code: "backup_destino_invalido",
  });
  ensureDir(destinationDir);

  const ts = now();
  const rand = randomBytes(4).toString("hex");
  const prefix = safeLabel(opts.label) || "memoria";
  const backupPath = resolve(join(destinationDir, `${prefix}-${ts}-${rand}.db`));

  if (backupPath === activeDb || backupPath === resolve(expandHome(config.db))) {
    throw new Error("destino_nao_pode_ser_db_ativo");
  }

  let method = "vacuum_into";
  try {
    store.db.exec(`VACUUM INTO ${sqlStringLiteral(backupPath)}`);
  } catch {
    // Fallback: cópia lógica via serialização do bun:sqlite.
    rmSync(backupPath, { force: true });
    method = "bun_serialize";
    const bytes = store.db.serialize();
    writeFileSync(backupPath, bytes, { mode: 0o600 });
  }
  chmodSync(backupPath, 0o600);

  const bytes = statSync(backupPath).size;
  return {
    ok: true,
    method,
    sourceDb: activeDb,
    backupPath,
    bytes,
    sha256: sha256OfFile(backupPath),
    createdAt: ts,
    walMode: walModeOf(store),
  };
}

function gitShaType(repoDir: string, sha: string): { ok: boolean; type?: string; error?: string } {
  try {
    const type = execFileSync("git", ["-C", repoDir, "cat-file", "-t", sha], {
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return { ok: type === "commit", type };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message.split("\n")[0] };
  }
}

/**
 * Verifica um backup SOMENTE em uma cópia temporária isolada.
 * Nunca abre nem modifica o DB ativo de origem.
 */
export function verifyBackup(opts: {
  backupPath: string;
  sourceDb: string;
  projectID?: string;
  config: Config;
}): VerifyBackupResult {
  const projectID = opts.projectID;
  const activeDb = resolve(expandHome(opts.config.db));
  const sourceDb = resolve(expandHome(opts.sourceDb));
  const backupPath = resolve(expandHome(opts.backupPath));
  const emptyChecks: BackupChecks = {
    latestPlanStep: null,
    pendingTasks: 0,
    forgottenNotes: 0,
    residualSuppressedNotes: 0,
    suppressionOk: true,
    suppressionUncertain: false,
    schemaVersion: "1",
    foreignKeyCheck: { ok: true, violations: 0 },
    pendingMigrations: [],
    migrationFailures: { total: 0, unresolved: 0 },
    suppressionJournal: {
      present: false,
      readable: true,
      events: 0,
      corruptLines: 0,
      truncatedTail: false,
      effectiveSuppressions: 0,
      missingMarkers: 0,
      legacyExpected: false,
    },
    ledgerCompatibility: { checked: false, ok: true, missingCommitShas: [], details: [] },
  };

  try {
    assertInsideDir(backupBaseDir(opts.config), backupPath, { code: "backup_caminho_invalido" });
  } catch (err) {
    return {
      ok: false,
      isolatedPath: "",
      integrity: "not_checked",
      checks: emptyChecks,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (backupPath === activeDb || backupPath === sourceDb) {
    return {
      ok: false,
      isolatedPath: "",
      integrity: "not_checked",
      checks: emptyChecks,
      error: "backup_nao_pode_ser_db_ativo",
    };
  }

  let tmpDir = "";
  let db: Database | undefined;
  try {
    tmpDir = mkdtempSync(join(tmpdir(), "memoria-backup-verify-"));
    const isolatedPath = join(tmpDir, "verify.db");
    copyFileSync(backupPath, isolatedPath);

    db = new Database(isolatedPath);
    const integrityRows = db.query("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
    const integrity = String(Object.values(integrityRows[0] ?? {})[0] ?? "unknown");

    // Latest plan step (do projeto informado ou o mais recente global).
    const planRow = projectID
      ? (db
          .query(
            "SELECT id, project_id, current_step_id FROM plans WHERE project_id = ? ORDER BY updated_at DESC, created_at DESC LIMIT 1",
          )
          .get(projectID) as { id: string; current_step_id: string | null } | null)
      : (db
          .query(
            "SELECT id, project_id, current_step_id FROM plans ORDER BY updated_at DESC, created_at DESC LIMIT 1",
          )
          .get() as { id: string; current_step_id: string | null } | null);

    let latestPlanStep: BackupChecks["latestPlanStep"] = null;
    if (planRow) {
      const step = planRow.current_step_id
        ? (db
            .query("SELECT id, plan_id, status, title FROM plan_steps WHERE id = ? AND plan_id = ?")
            .get(planRow.current_step_id, planRow.id) as
            | { id: string; plan_id: string; status: string; title: string }
            | null)
        : null;
      const chosen =
        step ??
        (db
          .query("SELECT id, plan_id, status, title FROM plan_steps WHERE plan_id = ? ORDER BY updated_at DESC, position ASC LIMIT 1")
          .get(planRow.id) as { id: string; plan_id: string; status: string; title: string } | null);
      if (chosen) {
        latestPlanStep = {
          planId: chosen.plan_id,
          stepId: chosen.id,
          status: chosen.status,
          title: chosen.title,
        };
      }
    }

    const pendingTasks = Number(
      (
        (projectID
          ? db.query("SELECT COUNT(*) AS n FROM tasks WHERE state = 'aberta' AND project_id = ?").get(projectID)
          : db.query("SELECT COUNT(*) AS n FROM tasks WHERE state = 'aberta'").get()) as { n: number } | null
      )?.n ?? 0,
    );

    const forgottenNotes = Number(
      (
        (projectID
          ? db.query("SELECT COUNT(*) AS n FROM forgotten_notes WHERE project_id = ?").get(projectID)
          : db.query("SELECT COUNT(*) AS n FROM forgotten_notes").get()) as { n: number } | null
      )?.n ?? 0,
    );

    let residualSuppressedNotes = 0;
    const markerRows = (projectID
      ? db.query("SELECT project_id, statement_hash FROM forgotten_notes WHERE project_id = ?").all(projectID)
      : db.query("SELECT project_id, statement_hash FROM forgotten_notes").all()) as Array<{
      project_id: string;
      statement_hash: string;
    }>;
    const markers = new Set(markerRows.map((row) => `${row.project_id}|${row.statement_hash}`));
    const activeNoteRows = (projectID
      ? db.query("SELECT project_id, statement FROM notes WHERE valid = 1 AND project_id = ?").all(projectID)
      : db.query("SELECT project_id, statement FROM notes WHERE valid = 1").all()) as Array<{
      project_id: string;
      statement: string;
    }>;
    // Journal externo (sidecar hash-only no contexto do config): compara marcadores do backup × journal.
    let expectedValue = "";
    let outboxCount = 0;
    try {
      expectedValue =
        (db.query("SELECT value FROM meta WHERE key = 'suppression_journal_expected'").get() as { value: string } | null)
          ?.value ?? "";
    } catch {
      expectedValue = "";
    }
    try {
      outboxCount = Number(
        (db.query("SELECT COUNT(*) AS n FROM suppression_outbox").get() as { n: number } | null)?.n ?? 0,
      );
    } catch {
      outboxCount = 0;
    }
    const journalExpected = expectedValue === "1" || outboxCount > 0;
    const journalRead = readSuppressionJournal(opts.config);
    const effective = effectiveSuppressionState(journalRead.events);
    const effectiveSuppressKeys = new Set<string>();
    for (const [key, event] of effective) {
      if (event.op === "suppress") effectiveSuppressKeys.add(key);
    }
    const journalUncertain =
      (!journalRead.exists && journalExpected) ||
      (journalRead.exists && (journalRead.corruptLines > 0 || !journalRead.readable));
    let missingMarkers = 0;
    for (const key of effectiveSuppressKeys) {
      if (!markers.has(key)) missingMarkers++;
    }
    for (const row of activeNoteRows) {
      const hash = sha1(normalizeWs(row.statement).toLowerCase());
      const key = `${row.project_id}|${hash}`;
      if (markers.has(key) || effectiveSuppressKeys.has(key)) residualSuppressedNotes++;
    }
    const suppressionOk = !journalUncertain && residualSuppressedNotes === 0 && missingMarkers === 0;
    const suppressionJournal: BackupChecks["suppressionJournal"] = {
      present: journalRead.exists,
      readable: journalRead.readable,
      events: journalRead.events.length,
      corruptLines: journalRead.corruptLines,
      truncatedTail: journalRead.truncatedTail,
      effectiveSuppressions: effectiveSuppressKeys.size,
      missingMarkers,
      legacyExpected: journalExpected,
    };

    // Compatibilidade de ledger: SHAs registrados precisam existir no repo git do projeto.
    const commitRows = (projectID
      ? db.query("SELECT sha AS sha, project_id FROM ledger_commits WHERE project_id = ?").all(projectID)
      : db.query("SELECT sha AS sha, project_id FROM ledger_commits").all()) as Array<{ sha: string; project_id: string }>;
    const linkRows = (projectID
      ? db.query("SELECT commit_sha AS sha, project_id FROM ledger_links WHERE project_id = ?").all(projectID)
      : db.query("SELECT commit_sha AS sha, project_id FROM ledger_links").all()) as Array<{ sha: string; project_id: string }>;

    const byProject = new Map<string, Set<string>>();
    for (const row of [...commitRows, ...linkRows]) {
      if (!row.sha || !row.project_id) continue;
      if (!byProject.has(row.project_id)) byProject.set(row.project_id, new Set());
      byProject.get(row.project_id)!.add(row.sha);
    }

    const missingCommitShas: string[] = [];
    const details: string[] = [];
    let checked = false;
    for (const [pid, shas] of byProject) {
      const repoDir = projectRepoDir(opts.config, pid);
      for (const sha of shas) {
        checked = true;
        const res = gitShaType(repoDir, sha);
        if (res.ok) {
          details.push(`${pid} ${sha}: ok (${res.type})`);
        } else {
          missingCommitShas.push(sha);
          details.push(`${pid} ${sha}: ausente (${res.error ?? res.type ?? "desconhecido"})`);
        }
      }
    }
    if (!checked) details.push("sem_shas_de_ledger");
    const ledgerCompatibility = {
      checked,
      ok: missingCommitShas.length === 0,
      missingCommitShas,
      details,
    };

    let schemaVersion = "1";
    try {
      const versionRow = db.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | null;
      if (versionRow?.value) schemaVersion = versionRow.value;
    } catch {
      schemaVersion = "1";
    }
    let foreignKeyViolations = 0;
    try {
      foreignKeyViolations = (db.query("PRAGMA foreign_key_check").all() as unknown[]).length;
    } catch {
      foreignKeyViolations = 0;
    }
    const foreignKeyOk = foreignKeyViolations === 0;
    let pendingMigrations: number[] = [];
    try {
      const applied = new Set(
        (db.query("SELECT version FROM schema_migrations").all() as Array<{ version: number }>).map((row) => row.version),
      );
      pendingMigrations = [1, 2].filter((version) => !applied.has(version));
    } catch {
      pendingMigrations = [1, 2];
    }
    let migrationFailuresTotal = 0;
    let migrationFailuresUnresolved = 0;
    try {
      const failureRows = db.query("SELECT resolved_at FROM schema_migration_failures").all() as Array<{
        resolved_at: number | null;
      }>;
      migrationFailuresTotal = failureRows.length;
      migrationFailuresUnresolved = failureRows.filter((row) => row.resolved_at === null).length;
    } catch {
      migrationFailuresTotal = 0;
      migrationFailuresUnresolved = 0;
    }
    db.close();
    db = undefined;

    const ok = integrity === "ok" && ledgerCompatibility.ok && suppressionOk && foreignKeyOk;
    return {
      ok,
      isolatedPath,
      integrity,
      checks: {
        latestPlanStep,
        pendingTasks,
        forgottenNotes,
        residualSuppressedNotes,
        suppressionOk,
        suppressionUncertain: journalUncertain,
        schemaVersion,
        foreignKeyCheck: { ok: foreignKeyOk, violations: foreignKeyViolations },
        pendingMigrations,
        migrationFailures: { total: migrationFailuresTotal, unresolved: migrationFailuresUnresolved },
        suppressionJournal,
        ledgerCompatibility,
      },
      ...(ok
        ? {}
        : {
            error:
              integrity !== "ok"
                ? "integrity_check_falhou"
                : !ledgerCompatibility.ok
                  ? "ledger_incompativel"
                  : !foreignKeyOk
                    ? "foreign_key_check_falhou"
                    : journalUncertain
                    ? "suppression_incerta"
                    : residualSuppressedNotes > 0
                      ? "residuos_suprimidos"
                      : missingMarkers > 0
                        ? "suppression_journal_diverge"
                        : "residuos_suprimidos",
          }),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      isolatedPath: tmpDir ? join(tmpDir, "verify.db") : "",
      integrity: "error",
      checks: emptyChecks,
      error: message,
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
    if (tmpDir) {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // best-effort
      }
    }
  }
}
