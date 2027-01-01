import type { Store } from "../db.ts";

export interface SchemaIntegrityReport {
  schemaVersion: string;
  migrations: Array<{ version: number; name: string; appliedAt: number }>;
  foreignKeyCheck: { ok: boolean; violations: number; byTable: Record<string, number> };
  uniqueIndexes: { ok: boolean; expected: string[]; missing: string[] };
  orphans: { quarantineTable: string; total: number; byTable: Record<string, number> };
  jsonReferences: { ok: boolean; broken: Record<string, number>; total: number };
  migrationFailures: {
    total: number;
    unresolved: number;
    latest: { version: number; name: string; error: string; attemptedAt: number; resolvedAt: number | null } | null;
  };
  pendingMigrations: number[];
  ok: boolean;
  issues: string[];
}

function parseIds(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
  } catch {
    return [];
  }
}

/** Diagnóstico referencial sanitizado (contagens/IDs de schema; nunca conteúdo de notas/turnos). */
export function checkDatabaseIntegrity(store: Store): SchemaIntegrityReport {
  const schemaVersion = store.metaGet("schema_version") ?? "1";
  const migrations = store
    .all<{ version: number; name: string; applied_at: number }>(
      "SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC",
    )
    .map((row) => ({ version: row.version, name: row.name, appliedAt: row.applied_at }));

  const fkRows = store.all<Record<string, unknown>>("PRAGMA foreign_key_check");
  const fkByTable: Record<string, number> = {};
  for (const row of fkRows) {
    const table = typeof row.table === "string" && row.table ? row.table : "desconhecida";
    fkByTable[table] = (fkByTable[table] ?? 0) + 1;
  }
  const foreignKeyOk = fkRows.length === 0;

  const expectedIndexes = [
    "plan_result_applications_unique",
    "strategy_applications_unique",
    "capabilities_id",
    "jobs_kind_dedupe",
    "task_snapshots_scope",
  ];
  const existingIndexes = new Set(
    store
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name IS NOT NULL")
      .map((row) => row.name),
  );
  const missingIndexes = expectedIndexes.filter((name) => !existingIndexes.has(name));
  const uniqueOk = missingIndexes.length === 0;

  const orphanGroups = store.all<{ table_name: string; n: number }>(
    "SELECT table_name, COUNT(*) AS n FROM legacy_orphans GROUP BY table_name ORDER BY table_name",
  );
  const orphanByTable: Record<string, number> = {};
  let orphanTotal = 0;
  for (const row of orphanGroups) {
    orphanByTable[row.table_name] = row.n;
    orphanTotal += row.n;
  }

  const broken: Record<string, number> = {};
  const bump = (key: string, count = 1): void => {
    if (count > 0) broken[key] = (broken[key] ?? 0) + count;
  };
  const notes = new Set(store.all<{ id: string }>("SELECT id FROM notes").map((row) => row.id));
  const planSteps = store.all<{ id: string; plan_id: string; depends_on: string; note_ids: string }>(
    "SELECT id, plan_id, depends_on, note_ids FROM plan_steps",
  );
  const stepsByPlan = new Map<string, Set<string>>();
  for (const step of planSteps) {
    if (!stepsByPlan.has(step.plan_id)) stepsByPlan.set(step.plan_id, new Set());
    stepsByPlan.get(step.plan_id)!.add(step.id);
  }
  for (const step of planSteps) {
    const planSet = stepsByPlan.get(step.plan_id) ?? new Set<string>();
    for (const dep of parseIds(step.depends_on)) {
      if (!planSet.has(dep)) bump("plan_steps.depends_on");
    }
    for (const noteID of parseIds(step.note_ids)) {
      if (!notes.has(noteID)) bump("plan_steps.note_ids");
    }
  }
  for (const row of store.all<{ source_note_ids: string }>("SELECT source_note_ids FROM agent_strategies")) {
    for (const noteID of parseIds(row.source_note_ids)) {
      if (!notes.has(noteID)) bump("agent_strategies.source_note_ids");
    }
  }
  const planIDs = new Set(store.all<{ id: string }>("SELECT id FROM plans").map((row) => row.id));
  const stepIDs = new Set(planSteps.map((row) => row.id));
  const taskIDs = new Set(store.all<{ id: string }>("SELECT id FROM tasks").map((row) => row.id));
  for (const row of store.all<{ plan_id: string; step_id: string; task_id: string }>(
    "SELECT plan_id, step_id, task_id FROM task_snapshots",
  )) {
    if (row.plan_id && !planIDs.has(row.plan_id)) bump("task_snapshots.plan_id");
    if (row.step_id && !stepIDs.has(row.step_id)) bump("task_snapshots.step_id");
    if (row.task_id && !taskIDs.has(row.task_id)) bump("task_snapshots.task_id");
  }
  for (const row of store.all<{ note_id: string | null }>(
    "SELECT note_id FROM agent_specializations WHERE note_id IS NOT NULL AND note_id <> ''",
  )) {
    if (row.note_id && !notes.has(row.note_id)) bump("agent_specializations.note_id");
  }
  const brokenTotal = Object.values(broken).reduce((sum, value) => sum + value, 0);
  const jsonOk = brokenTotal === 0;

  const issues: string[] = [];
  if (!foreignKeyOk) issues.push("foreign_key_violations");
  if (!uniqueOk) issues.push("missing_unique_indexes");
  if (!jsonOk) issues.push("broken_json_references");
  if (orphanTotal > 0) issues.push("legacy_orphans_quarantined");

  const appliedVersions = new Set(migrations.map((item) => item.version));
  const expectedVersions = [1, 2];
  const pendingMigrations = expectedVersions.filter((version) => !appliedVersions.has(version));
  let failureRows: Array<{ version: number; name: string; error: string; attempted_at: number; resolved_at: number | null }> = [];
  try {
    failureRows = store.all<{ version: number; name: string; error: string; attempted_at: number; resolved_at: number | null }>(
      "SELECT version, name, error, attempted_at, resolved_at FROM schema_migration_failures ORDER BY attempted_at DESC, id DESC",
    );
  } catch {
    failureRows = [];
  }
  const unresolved = failureRows.filter((row) => row.resolved_at === null).length;
  const latestFailure = failureRows[0] ?? null;
  if (unresolved > 0) issues.push("migration_failed");
  if (pendingMigrations.length > 0) issues.push("pending_migrations");

  return {
    schemaVersion,
    migrations,
    foreignKeyCheck: { ok: foreignKeyOk, violations: fkRows.length, byTable: fkByTable },
    uniqueIndexes: { ok: uniqueOk, expected: expectedIndexes, missing: missingIndexes },
    orphans: { quarantineTable: "legacy_orphans", total: orphanTotal, byTable: orphanByTable },
    jsonReferences: { ok: jsonOk, broken, total: brokenTotal },
    migrationFailures: {
      total: failureRows.length,
      unresolved,
      latest: latestFailure
        ? {
            version: latestFailure.version,
            name: latestFailure.name,
            error: latestFailure.error,
            attemptedAt: latestFailure.attempted_at,
            resolvedAt: latestFailure.resolved_at,
          }
        : null,
    },
    pendingMigrations,
    ok: foreignKeyOk && uniqueOk && jsonOk && unresolved === 0 && pendingMigrations.length === 0,
    issues,
  };
}
