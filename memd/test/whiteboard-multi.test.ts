import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db.ts";
import { statementHash } from "../src/core/retention.ts";
import {
  BOARD_SLUG_PATTERN,
  DEFAULT_CYCLE_BOARD,
  clearBoard,
  clearNamedBoard,
  getBoard,
  getCycleBoard,
  getEffectiveBoard,
  getNamedBoard,
  isValidBoardSlug,
  listBoards,
  putBoard,
  putNamedBoard,
  selectCycleBoard,
} from "../src/core/whiteboard.ts";
import { now } from "../src/util.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try {
      fn?.();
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

describe("N2.1 schema whiteboards/whiteboard_state + migração aditiva", () => {
  test("cria as tabelas de forma idempotente e copia o quadro legado mais recente para 'ciclo'", () => {
    const dir = tempDir("memd-wb-multi-");
    const dbFile = join(dir, "memoria.db");

    // 1) banco legado: apenas a tabela whiteboard (por sessão) com duas sessões.
    const first = new Store(dbFile);
    const ts = now();
    first.run(
      "INSERT INTO whiteboard(project_id, session_id, version, content, note_ids_json, updated_at) VALUES(?, ?, ?, ?, '[]', ?)",
      ["prj_mig", "ses_old", 1, "quadro antigo", ts - 5_000],
    );
    first.run(
      "INSERT INTO whiteboard(project_id, session_id, version, content, note_ids_json, updated_at) VALUES(?, ?, ?, ?, '[]', ?)",
      ["prj_mig", "ses_new", 3, "quadro legado mais recente", ts],
    );
    // Simula banco legado sem as tabelas novas (Store aplica SCHEMA ao abrir).
    first.db.exec("DROP TABLE whiteboards");
    first.db.exec("DROP TABLE whiteboard_state");
    first.close();

    // 2) reabertura: SCHEMA recria as tabelas e a migração aditiva copia a linha mais recente.
    const second = new Store(dbFile);
    try {
      const tables = second
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('whiteboard','whiteboards','whiteboard_state')")
        .map((row) => row.name)
        .sort();
      expect(tables).toEqual(["whiteboard", "whiteboard_state", "whiteboards"]);

      const cols = second.all<{ name: string }>("PRAGMA table_info(whiteboards)").map((row) => row.name);
      expect(cols).toEqual(expect.arrayContaining(["project_id", "board", "content", "version", "updated_at"]));
      const pk = second
        .all<{ name: string; pk: number }>("PRAGMA table_info(whiteboards)")
        .filter((row) => row.pk > 0)
        .map((row) => row.name)
        .sort();
      expect(pk).toEqual(["board", "project_id"]);
      const stateCols = second.all<{ name: string; pk: number }>("PRAGMA table_info(whiteboard_state)");
      expect(stateCols.map((row) => row.name)).toEqual(expect.arrayContaining(["project_id", "cycle_board", "updated_at"]));
      expect(stateCols.filter((row) => row.pk > 0).map((row) => row.name)).toEqual(["project_id"]);

      const migrated = second.get<{ board: string; content: string; version: number }>(
        "SELECT board, content, version FROM whiteboards WHERE project_id = ? AND board = 'ciclo'",
        ["prj_mig"],
      );
      expect(migrated?.content).toBe("quadro legado mais recente");
      expect(migrated?.version).toBe(3);

      // Nenhum DELETE: as linhas legadas permanecem intactas.
      const legacyRows = second.all<{ session_id: string; content: string }>(
        "SELECT session_id, content FROM whiteboard WHERE project_id = ? ORDER BY session_id",
        ["prj_mig"],
      );
      expect(legacyRows.map((row) => row.session_id)).toEqual(["ses_new", "ses_old"]);
      expect(legacyRows.map((row) => row.content)).toEqual(["quadro legado mais recente", "quadro antigo"]);
    } finally {
      second.close();
    }

    // 3) reabertura novamente: migração idempotente (não sobrescreve o quadro nomeado).
    const third = new Store(dbFile);
    try {
      putNamedBoard(third, "prj_mig", "ciclo", "conteúdo novo do ciclo");
      third.close();
      const fourth = new Store(dbFile);
      try {
        const row = fourth.get<{ content: string; version: number }>(
          "SELECT content, version FROM whiteboards WHERE project_id = ? AND board = 'ciclo'",
          ["prj_mig"],
        );
        expect(row?.content).toBe("conteúdo novo do ciclo");
        const count = fourth.get<{ n: number }>("SELECT COUNT(*) AS n FROM whiteboards WHERE project_id = ?", ["prj_mig"]);
        expect(count?.n).toBe(1);
      } finally {
        fourth.close();
      }
    } finally {
      // third já fechado
    }
  });
});

describe("N2.2 quadros nomeados multi-board + seleção do ciclo", () => {
  test("put/get/list/clear nomeados, versões e slugs", () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const projectID = "prj_wb";

    expect(getNamedBoard(store, projectID, "ciclo")).toBeUndefined();
    const v1 = putNamedBoard(store, projectID, "ciclo", "primeira versão do ciclo");
    expect(v1.version).toBe(1);
    expect(v1.board).toBe("ciclo");
    const v2 = putNamedBoard(store, projectID, "ciclo", "segunda versão do ciclo");
    expect(v2.version).toBe(2);
    expect(getNamedBoard(store, projectID, "ciclo")?.content).toBe("segunda versão do ciclo");

    putNamedBoard(store, projectID, "auditoria", "linhas da auditoria");
    const boards = listBoards(store, projectID);
    expect(boards.map((item) => item.board).sort()).toEqual(["auditoria", "ciclo"]);
    const audited = boards.find((item) => item.board === "auditoria")!;
    expect(audited.version).toBe(1);
    expect(audited.chars).toBe("linhas da auditoria".length);

    clearNamedBoard(store, projectID, "auditoria");
    const cleared = getNamedBoard(store, projectID, "auditoria");
    expect(cleared?.content).toBe("");
    expect(cleared?.version).toBe(2);
    // Nenhum DELETE: o quadro continua listado.
    expect(listBoards(store, projectID).map((item) => item.board)).toContain("auditoria");

    // Slugs válidos e inválidos.
    expect(isValidBoardSlug("ciclo")).toBe(true);
    expect(isValidBoardSlug("ciclo-1.v2_a")).toBe(true);
    expect(isValidBoardSlug("Ciclo")).toBe(false);
    expect(isValidBoardSlug("")).toBe(false);
    expect(isValidBoardSlug("a".repeat(65))).toBe(false);
    expect(BOARD_SLUG_PATTERN.test("ciclo")).toBe(true);
    expect(() => putNamedBoard(store, projectID, "Ciclo!", "x")).toThrow("nome_quadro_invalido");
    expect(() => getNamedBoard(store, projectID, "com espaço")).toThrow("nome_quadro_invalido");
  });

  test("seleção do ciclo (default 'ciclo') e quadro efetivo com fallback legado", () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const projectID = "prj_cycle";
    const sessionID = "ses_cycle";

    expect(getCycleBoard(store, projectID)).toBe(DEFAULT_CYCLE_BOARD);
    expect(getCycleBoard(store, projectID)).toBe("ciclo");
    expect(getEffectiveBoard(store, projectID, sessionID)).toBeUndefined();

    // Sem quadro nomeado: cai no quadro legado da sessão.
    putBoard(store, projectID, sessionID, "conteúdo legado da sessão");
    const fallback = getEffectiveBoard(store, projectID, sessionID);
    expect(fallback?.content).toBe("conteúdo legado da sessão");
    expect(fallback?.board).toBe("ciclo");

    // Seleciona outro quadro do ciclo; o efetivo passa a ser o nomeado.
    expect(selectCycleBoard(store, projectID, "ciclo-2")).toBe("ciclo-2");
    expect(getCycleBoard(store, projectID)).toBe("ciclo-2");
    expect(() => selectCycleBoard(store, projectID, "Inválido")).toThrow("nome_quadro_invalido");
    expect(getCycleBoard(store, projectID)).toBe("ciclo-2");

    putNamedBoard(store, projectID, "ciclo-2", "quadro do ciclo dois");
    const effective = getEffectiveBoard(store, projectID, sessionID);
    expect(effective?.board).toBe("ciclo-2");
    expect(effective?.content).toBe("quadro do ciclo dois");

    // Funções legadas inalteradas (por sessionID).
    expect(getBoard(store, projectID, sessionID)?.content).toBe("conteúdo legado da sessão");
    const legacyV2 = putBoard(store, projectID, sessionID, "legado v2");
    expect(legacyV2.version).toBe(2);
    clearBoard(store, projectID, sessionID);
    expect(getBoard(store, projectID, sessionID)).toBeUndefined();
    expect(getNamedBoard(store, projectID, "ciclo-2")?.content).toBe("quadro do ciclo dois");
  });

  test("redação de privacidade é aplicada ao gravar e ao ler quadros nomeados", () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const projectID = "prj_wb_privacy";
    const statement = "Sempre usar regra derivada wb multi 77";
    const ts = now();
    store.run(
      "INSERT INTO forgotten_notes(project_id, statement_hash, statement, created_at) VALUES(?, ?, ?, ?)",
      [projectID, statementHash(statement), statement, ts],
    );

    const written = putNamedBoard(
      store,
      projectID,
      "ciclo",
      `contexto independente\n${statement} no quadro\nlinha final independente`,
    );
    expect(written.content).not.toContain(statement);
    expect(written.content).toContain("[removido]");
    expect(written.content).toContain("contexto independente");
    expect(written.content).toContain("linha final independente");

    // Leitura também redige (mesmo se a linha no banco tiver sido gravada sem passar pela API).
    store.run(
      `INSERT INTO whiteboards(project_id, board, content, version, updated_at) VALUES(?, ?, ?, 1, ?)
       ON CONFLICT(project_id, board) DO UPDATE SET content = excluded.content`,
      [projectID, "legado-bruto", `prefixo ok\n${statement} direto no banco`, ts],
    );
    const read = getNamedBoard(store, projectID, "legado-bruto");
    expect(read?.content).not.toContain(statement);
    expect(read?.content).toContain("[removido]");

    // Efetivo também redige no fallback legado (projeto sem quadro nomeado).
    const fallbackProject = "prj_wb_privacy_fallback";
    store.run(
      "INSERT INTO forgotten_notes(project_id, statement_hash, statement, created_at) VALUES(?, ?, ?, ?)",
      [fallbackProject, statementHash(statement), statement, ts],
    );
    putBoard(store, fallbackProject, "ses_privacy", `linha independente\n${statement} na sessão`);
    const effective = getEffectiveBoard(store, fallbackProject, "ses_privacy");
    expect(effective?.content).not.toContain(statement);
    expect(effective?.content).toContain("[removido]");
    expect(effective?.content).toContain("linha independente");
  });
});
