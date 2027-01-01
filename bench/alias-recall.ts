/**
 * Mede o impacto dos aliases semânticos no recall.
 *
 * Modo padrão (CI/determinístico): fixture sintética congelada
 * `bench/fixtures/alias-recall.json`, sem ler `~/.memd`, `MEMD_DB` ou banco
 * real. Saída `--json` reproduzível (sem timestamps/caminhos temporários).
 *
 * Modo `--live` (explícito, opcional, não-CI): usa uma cópia do banco real
 * (`MEMD_DB` ou `~/.memd/memoria.db`), como no baseline histórico E9.
 *
 * Uso: bun bench/alias-recall.ts [--json] [--live]
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, type NoteRow, type Store } from "../memd/src/db.ts";
import { searchNotes } from "../memd/src/core/search.ts";
import { contentTerms } from "../memd/src/util.ts";

export const FROZEN_FIXTURE_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "alias-recall.json",
);
export const FROZEN_SOURCE_LABEL = "fixture:alias-recall-frozen-e10";
export const LIVE_SOURCE_LABEL = "live:memd-db";
const FIXED_TS = 1_700_000_000_000;

export interface AliasRecallFixtureNote {
  id: string;
  projectID: string;
  type: string;
  status: string;
  statement: string;
  evidence: string;
  aliases: string;
}

export interface AliasRecallFixture {
  schema: number;
  name: string;
  description?: string;
  notes: AliasRecallFixtureNote[];
}

export function loadFrozenFixture(path = FROZEN_FIXTURE_PATH): AliasRecallFixture {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as AliasRecallFixture;
  if (parsed?.schema !== 1 || !Array.isArray(parsed.notes)) {
    throw new Error("fixture congelada inválida (schema/notes)");
  }
  for (const note of parsed.notes) {
    if (
      typeof note.id !== "string" ||
      typeof note.projectID !== "string" ||
      typeof note.statement !== "string" ||
      typeof note.aliases !== "string"
    ) {
      throw new Error(`fixture congelada inválida: nota ${String(note?.id)}`);
    }
  }
  return parsed;
}

function expandHome(path: string): string {
  if (path.startsWith("~/")) return join(process.env.HOME ?? "", path.slice(2));
  return path;
}

function liveSource(): string {
  return expandHome(process.env.MEMD_DB ?? "~/.memd/memoria.db");
}

function snapshot(source: string, target: string): void {
  const db = new Database(source, { readonly: true });
  try {
    db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  } finally {
    db.close();
  }
}

function reindexAll(store: Store): void {
  for (const note of store.all<NoteRow>("SELECT * FROM notes WHERE valid = 1")) store.indexNote(note);
}

function seedFrozenFixture(path: string, fixture: AliasRecallFixture): void {
  const store = openDb(path);
  try {
    for (const note of fixture.notes) {
      store.run(
        `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, confirmations, times_seen,
           importance, valid, source, created_at, updated_at, use_count, last_used_at)
         VALUES(?, ?, 'projeto', ?, ?, ?, ?, 'usuario', 2, 3, 0.6, 1, 'fixture', ?, ?, 0, NULL)`,
        [
          note.id,
          note.projectID,
          note.type,
          note.statement,
          note.status,
          note.evidence,
          FIXED_TS,
          FIXED_TS,
        ],
      );
      store.run(
        "INSERT INTO note_aliases(note_id, aliases, model, updated_at) VALUES(?, ?, 'fixture', ?)",
        [note.id, note.aliases, FIXED_TS],
      );
    }
    reindexAll(store);
  } finally {
    store.close();
  }
}

interface QueryCase {
  kind: "alias" | "statement";
  projectID: string;
  query: string;
  expectedID: string;
}

function buildQueries(store: Store): QueryCase[] {
  const notes = store.all<NoteRow>("SELECT * FROM notes WHERE valid = 1 ORDER BY project_id, created_at");
  const out: QueryCase[] = [];
  for (const note of notes) {
    const statementTerms = new Set(contentTerms(`${note.statement}\n${note.evidence}`, 200));
    const stmt = [...statementTerms].slice(0, 3).join(" ");
    if (stmt) out.push({ kind: "statement", projectID: note.project_id, query: stmt, expectedID: note.id });
    const aliases = store.get<{ aliases: string }>("SELECT aliases FROM note_aliases WHERE note_id = ?", [note.id])?.aliases ?? "";
    const aliasOnly = contentTerms(aliases, 120)
      .filter((term) => !statementTerms.has(term))
      .slice(0, 6);
    for (const term of aliasOnly) {
      out.push({ kind: "alias", projectID: note.project_id, query: term, expectedID: note.id });
    }
  }
  return out;
}

function evaluate(store: Store, queries: QueryCase[], kind: QueryCase["kind"]): { total: number; hit: number; recall: number } {
  let total = 0;
  let hit = 0;
  for (const query of queries) {
    if (query.kind !== kind) continue;
    total++;
    const hits = searchNotes(store, {
      projectID: query.projectID,
      query: query.query,
      includeHypotheses: true,
      includeGlobal: true,
      limit: 5,
      hybrid: true,
    });
    if (hits.some((item) => item.note.id === query.expectedID)) hit++;
  }
  return { total, hit, recall: total ? hit / total : 0 };
}

interface AliasRecallReport {
  benchmark: "alias-recall";
  mode: "frozen" | "live";
  deterministic: boolean;
  source: string;
  notes: number;
  aliasQueries: number;
  statementQueries: number;
  alias: {
    withAliases: number;
    withoutAliases: number;
    hitsWith: number;
    hitsWithout: number;
  };
  statement: {
    withAliases: number;
    withoutAliases: number;
    hitsWith: number;
    hitsWithout: number;
  };
}

function analyze(withStore: Store, withoutStore: Store, base: Pick<AliasRecallReport, "mode" | "deterministic" | "source">): AliasRecallReport {
  reindexAll(withStore);
  const queries = buildQueries(withStore);
  withoutStore.run("DELETE FROM note_aliases");
  reindexAll(withoutStore);

  const notes = withStore.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE valid = 1")?.n ?? 0;
  const aliasWith = evaluate(withStore, queries, "alias");
  const aliasWithout = evaluate(withoutStore, queries, "alias");
  const stmtWith = evaluate(withStore, queries, "statement");
  const stmtWithout = evaluate(withoutStore, queries, "statement");
  return {
    benchmark: "alias-recall",
    mode: base.mode,
    deterministic: base.deterministic,
    source: base.source,
    notes,
    aliasQueries: aliasWith.total,
    statementQueries: stmtWith.total,
    alias: {
      withAliases: aliasWith.recall,
      withoutAliases: aliasWithout.recall,
      hitsWith: aliasWith.hit,
      hitsWithout: aliasWithout.hit,
    },
    statement: {
      withAliases: stmtWith.recall,
      withoutAliases: stmtWithout.recall,
      hitsWith: stmtWith.hit,
      hitsWithout: stmtWithout.hit,
    },
  };
}

function reportFrozen(): { report: AliasRecallReport; invariantOk: boolean } {
  const fixture = loadFrozenFixture();
  const dir = mkdtempSync(join(tmpdir(), "memoria-alias-recall-frozen-"));
  try {
    const withPath = join(dir, "with.db");
    const withoutPath = join(dir, "without.db");
    seedFrozenFixture(withPath, fixture);
    seedFrozenFixture(withoutPath, fixture);
    const withStore = openDb(withPath);
    const withoutStore = openDb(withoutPath);
    try {
      const report = analyze(withStore, withoutStore, {
        mode: "frozen",
        deterministic: true,
        source: FROZEN_SOURCE_LABEL,
      });
      const aliasGain = report.alias.hitsWith > report.alias.hitsWithout;
      const statementNoRegression = report.statement.hitsWith >= report.statement.hitsWithout;
      return { report, invariantOk: aliasGain && statementNoRegression };
    } finally {
      withStore.close();
      withoutStore.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function reportLive(): { report: AliasRecallReport; invariantOk: boolean } {
  const source = liveSource();
  if (!existsSync(source)) {
    throw new Error(`banco não encontrado para --live (use o modo padrão congelado ou defina MEMD_DB)`);
  }
  const dir = mkdtempSync(join(tmpdir(), "memoria-alias-recall-live-"));
  try {
    const withPath = join(dir, "with.db");
    const withoutPath = join(dir, "without.db");
    snapshot(source, withPath);
    snapshot(source, withoutPath);
    const withStore = openDb(withPath);
    const withoutStore = openDb(withoutPath);
    try {
      const report = analyze(withStore, withoutStore, {
        mode: "live",
        deterministic: false,
        source: LIVE_SOURCE_LABEL,
      });
      return { report, invariantOk: true };
    } finally {
      withStore.close();
      withoutStore.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runAliasRecall(options: { live?: boolean } = {}): {
  report: AliasRecallReport;
  invariantOk: boolean;
} {
  return options.live ? reportLive() : reportFrozen();
}

function main(): void {
  const live = process.argv.includes("--live");
  let outcome: { report: AliasRecallReport; invariantOk: boolean };
  try {
    outcome = runAliasRecall({ live });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  const { report, invariantOk } = outcome;
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const label = report.mode === "live" ? "cópia do banco real (--live)" : "fixture congelada (default)";
    console.log(`Recall com vs sem aliases — ${label}`);
    console.log(`Fonte: ${report.source} · notas válidas: ${report.notes}`);
    console.log(
      `Consultas por termos exclusivos de alias: ${report.aliasQueries} · com aliases ${report.alias.hitsWith}/${report.aliasQueries} (${(report.alias.withAliases * 100).toFixed(1)}%) · sem aliases ${report.alias.hitsWithout}/${report.aliasQueries} (${(report.alias.withoutAliases * 100).toFixed(1)}%)`,
    );
    console.log(
      `Consultas de controle (termos do enunciado): ${report.statementQueries} · com aliases ${report.statement.hitsWith}/${report.statementQueries} (${(report.statement.withAliases * 100).toFixed(1)}%) · sem aliases ${report.statement.hitsWithout}/${report.statementQueries} (${(report.statement.withoutAliases * 100).toFixed(1)}%)`,
    );
    if (report.mode === "frozen") {
      console.log(`Invariante fixture: ${invariantOk ? "ok" : "violada"}`);
    }
  }
  if (!invariantOk) {
    console.error("[falha] invariante da fixture congelada violado (alias deve superar sem alias; controle sem regressão)");
    process.exitCode = 1;
    return;
  }
  process.exitCode = 0;
}

if (import.meta.main) main();
