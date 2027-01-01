import { afterEach, describe, expect, test } from "bun:test";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { MAX_BOARD_CHARS, putNamedBoard } from "../src/core/whiteboard.ts";
import {
  DEFAULT_SUMMARY_CHARS,
  boardFromIndex,
  buildBoardIndex,
  type BoardIndexEntry,
} from "../src/core/dbma-index.ts";

/** Store em memória (sem tocar disco); fechado no afterEach. */
const stores: Store[] = [];
afterEach(() => {
  while (stores.length > 0) {
    try {
      stores.pop()?.close();
    } catch {
      // ignore
    }
  }
});

function openStore(): Store {
  const store = new Store(":memory:");
  stores.push(store);
  return store;
}

const PROJECT_ID = "prj_dbma_index";

/** Primeira linha longa sem pontuação: força corte por espaço (fronteira de palavra). */
const LONG_FIRST_LINE = Array.from({ length: 40 }, (_, i) => `termo${i}`).join(" ");

/** Conteúdo ~20k chars: primeira linha longa + linhas de enchimento. */
function largeContent(): string {
  const filler = "linha de enchimento do quadro grande com texto repetido. ".repeat(400);
  return `${LONG_FIRST_LINE}\n${filler}`;
}

/** Fixture: 3 quadros válidos (vazio, grande, resumo) + 1 linha com slug inválido via SQL. */
function seedFixture(store: Store): { firstLine: string } {
  ensureProject(store, { id: PROJECT_ID, directory: "/tmp/prj_dbma_index" });

  putNamedBoard(store, PROJECT_ID, "resumo", "\n\n  Primeira linha   com   espaços  \nsegunda linha do quadro");
  putNamedBoard(store, PROJECT_ID, "vazio", "");
  const big = largeContent();
  expect(big.length).toBeGreaterThan(20_000);
  putNamedBoard(store, PROJECT_ID, "grande", big);
  // Versão avança a cada escrita: grava de novo para o quadro 'resumo' ficar na v2.
  putNamedBoard(store, PROJECT_ID, "resumo", "\n\n  Primeira linha   com   espaços  \nsegunda linha do quadro");

  // Linha com nome fora de BOARD_SLUG_PATTERN, inserida direto no store (bypass da API).
  const base = 1_700_000_000_000;
  store.run(
    "INSERT INTO whiteboards(project_id, board, content, version, updated_at) VALUES(?, ?, ?, ?, ?)",
    [PROJECT_ID, "Board Inválido!", "conteúdo de quadro com slug inválido", 1, base],
  );
  // Timestamps distintos e determinísticos: grande > vazio > resumo (slug inválido é o mais novo).
  store.run("UPDATE whiteboards SET updated_at = ? WHERE project_id = ? AND board = ?", [base - 1_000, PROJECT_ID, "grande"]);
  store.run("UPDATE whiteboards SET updated_at = ? WHERE project_id = ? AND board = ?", [base - 2_000, PROJECT_ID, "vazio"]);
  store.run("UPDATE whiteboards SET updated_at = ? WHERE project_id = ? AND board = ?", [base - 3_000, PROJECT_ID, "resumo"]);
  return { firstLine: LONG_FIRST_LINE };
}

describe("D2 dbma-index (índice resumido dos quadros nomeados)", () => {
  test("DEFAULT_SUMMARY_CHARS é 160", () => {
    expect(DEFAULT_SUMMARY_CHARS).toBe(160);
  });

  test("buildBoardIndex devolve o shape esperado e omite o slug inválido", () => {
    const store = openStore();
    seedFixture(store);

    const index = buildBoardIndex(store, PROJECT_ID);
    // 3 quadros válidos; a linha com nome fora do padrão de slug é omitida.
    expect(index.map((entry) => entry.name)).toEqual(["grande", "vazio", "resumo"]);
    expect(index.some((entry) => entry.name === "Board Inválido!")).toBe(false);

    for (const entry of index) {
      expect(Object.keys(entry).sort()).toEqual(["chars", "name", "summary", "updatedAt", "version"]);
      expect(typeof entry.name).toBe("string");
      expect(typeof entry.chars).toBe("number");
      expect(typeof entry.version).toBe("number");
      expect(typeof entry.updatedAt).toBe("number");
      expect(typeof entry.summary).toBe("string");
      expect(entry.summary).not.toContain("\n");
    }

    const [grande, vazio, resumo] = index as [BoardIndexEntry, BoardIndexEntry, BoardIndexEntry];
    // Ordem determinística: updatedAt desc (desempate por name asc).
    expect(grande.updatedAt).toBeGreaterThan(vazio.updatedAt);
    expect(vazio.updatedAt).toBeGreaterThan(resumo.updatedAt);

    // 'grande': conteúdo cortado no teto do quadro (MAX_BOARD_CHARS) na gravação.
    expect(grande.chars).toBe(MAX_BOARD_CHARS);
    expect(grande.version).toBe(1);

    // 'vazio': quadro sem conteúdo → chars 0 e summary ''.
    expect(vazio.chars).toBe(0);
    expect(vazio.summary).toBe("");
    expect(vazio.version).toBe(1);

    // 'resumo': v2, primeira linha não vazia com espaços colapsados.
    expect(resumo.version).toBe(2);
    expect(resumo.summary).toBe("Primeira linha com espaços");
    expect(resumo.chars).toBeGreaterThan(resumo.summary.length);
  });

  test("summary do quadro grande é curto e cortado em fronteira de palavra", () => {
    const store = openStore();
    const { firstLine } = seedFixture(store);

    const index = buildBoardIndex(store, PROJECT_ID);
    const grande = boardFromIndex("grande", index);
    expect(grande).toBeDefined();
    const summary = grande!.summary;

    // Curto: nunca passa do limite padrão.
    expect(summary.length).toBeGreaterThan(0);
    expect(summary.length).toBeLessThanOrEqual(DEFAULT_SUMMARY_CHARS);
    expect(summary).not.toContain("\n");

    // Corte em fronteira: é prefixo da primeira linha e o próximo caractere original é espaço.
    expect(firstLine.startsWith(summary)).toBe(true);
    expect(firstLine[summary.length]).toBe(" ");
    expect(summary.endsWith(" ")).toBe(false);

    // summaryChars customizado é respeitado e também corta em fronteira.
    const shortIndex = buildBoardIndex(store, PROJECT_ID, { summaryChars: 40 });
    const short = boardFromIndex("grande", shortIndex)!.summary;
    expect(short.length).toBeGreaterThan(0);
    expect(short.length).toBeLessThanOrEqual(40);
    expect(firstLine.startsWith(short)).toBe(true);
    expect(firstLine[short.length]).toBe(" ");
    expect(short.length).toBeLessThan(summary.length);
  });

  test("projeto sem quadros devolve []", () => {
    const store = openStore();
    ensureProject(store, { id: PROJECT_ID, directory: "/tmp/prj_dbma_index" });
    expect(buildBoardIndex(store, PROJECT_ID)).toEqual([]);
    expect(buildBoardIndex(store, "prj_sem_quadros")).toEqual([]);
  });

  test("boardFromIndex busca por nome e devolve undefined quando ausente", () => {
    const store = openStore();
    seedFixture(store);
    const index = buildBoardIndex(store, PROJECT_ID);

    expect(boardFromIndex("tambem-inexistente", index)).toBeUndefined();
    expect(boardFromIndex("resumo", index)?.summary).toBe("Primeira linha com espaços");
    expect(boardFromIndex("vazio", index)).toEqual({
      name: "vazio",
      chars: 0,
      version: 1,
      updatedAt: 1_700_000_000_000 - 2_000,
      summary: "",
    });
    // Nome fora do índice (slug inválido) também não é encontrado.
    expect(boardFromIndex("Board Inválido!", index)).toBeUndefined();
  });

  test("é determinístico, não muta o store e valida summaryChars", () => {
    const store = openStore();
    seedFixture(store);

    const before = store.all<{ board: string; version: number; updated_at: number; content: string }>(
      "SELECT board, version, updated_at, content FROM whiteboards WHERE project_id = ? ORDER BY board",
      [PROJECT_ID],
    );

    const first = buildBoardIndex(store, PROJECT_ID);
    const second = buildBoardIndex(store, PROJECT_ID);
    expect(second).toEqual(first);

    // Nenhuma escrita: as linhas do store permanecem idênticas.
    const after = store.all<{ board: string; version: number; updated_at: number; content: string }>(
      "SELECT board, version, updated_at, content FROM whiteboards WHERE project_id = ? ORDER BY board",
      [PROJECT_ID],
    );
    expect(after).toEqual(before);

    expect(() => buildBoardIndex(store, PROJECT_ID, { summaryChars: 0 })).toThrow();
    expect(() => buildBoardIndex(store, PROJECT_ID, { summaryChars: Number.NaN })).toThrow();
  });
});
