import type { Store } from "../db.ts";
import { normalizeWs } from "../util.ts";
import { cutAtBoundary } from "./token-economy.ts";
import { getNamedBoard, isValidBoardSlug, listBoards } from "./whiteboard.ts";

/**
 * Índice resumido dos quadros nomeados (D2 do DBMA fase 1).
 * Reusa `listBoards`/`getNamedBoard` de whiteboard.ts: nenhum I/O além do store,
 * nenhuma mutação de dados (somente SELECT) e nenhuma escrita.
 */

/** Tamanho padrão do resumo de cada quadro (em caracteres). */
export const DEFAULT_SUMMARY_CHARS = 160;

/** Entrada do índice: metadados do quadro + resumo curto do início do conteúdo. */
export interface BoardIndexEntry {
  /** Nome do quadro (slug válido, `BOARD_SLUG_PATTERN`). */
  name: string;
  /** Tamanho do conteúdo gravado, em caracteres. */
  chars: number;
  /** Versão do quadro (avança a cada escrita). */
  version: number;
  /** Timestamp da última gravação (ms). */
  updatedAt: number;
  /** Primeira linha não vazia do conteúdo, com espaços colapsados e cortada em `summaryChars`. */
  summary: string;
}

/** Opções do índice (todas opcionais e determinísticas). */
export interface BoardIndexOptions {
  /** Limite de caracteres do resumo; default `DEFAULT_SUMMARY_CHARS` (160). */
  summaryChars?: number;
}

/** Valida `summaryChars`: número finito >= 1; ausente usa o padrão. */
function resolveSummaryChars(value: unknown): number {
  if (value === undefined) return DEFAULT_SUMMARY_CHARS;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    throw new Error(
      `dbma-index: 'summaryChars' inválido (deve ser número finito >= 1, recebido ${String(value)})`,
    );
  }
  return Math.floor(value);
}

/**
 * Resumo curto de um conteúdo: primeira linha não vazia, espaços colapsados,
 * cortada em fronteira natural (palavra/frase) com no máximo `summaryChars` caracteres.
 * Conteúdo vazio (ou só espaços/quebras) devolve `""`.
 */
function summarize(content: string, summaryChars: number): string {
  const raw = String(content ?? "");
  if (raw.trim() === "") return "";
  const firstLine = raw.split(/\r?\n/).find((line) => line.trim() !== "");
  if (firstLine === undefined) return "";
  const collapsed = normalizeWs(firstLine);
  if (collapsed === "") return "";
  return cutAtBoundary(collapsed, summaryChars);
}

/** Comparação por code point: ordem total, independente de locale/ICU. */
function compareName(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Índice resumido dos quadros nomeados do projeto.
 *
 * - Quadros cujo nome não é slug válido (`isValidBoardSlug`) são omitidos.
 * - `summary` = primeira linha não vazia do conteúdo (lido com redação de privacidade
 *   via `getNamedBoard`), colapsada e cortada em `opts.summaryChars` (default 160);
 *   quadro vazio → `summary: ""`.
 * - Ordem determinística: `updatedAt` decrescente, desempate por `name` crescente
 *   (mesma ordem de `listBoards`).
 * - Projeto sem quadros → `[]`. Apenas leitura no store; nada é mutado.
 */
export function buildBoardIndex(
  store: Store,
  projectID: string,
  opts: BoardIndexOptions = {},
): BoardIndexEntry[] {
  const summaryChars = resolveSummaryChars(opts?.summaryChars);
  const rows = listBoards(store, projectID);
  if (!Array.isArray(rows) || rows.length === 0) return [];

  const entries: BoardIndexEntry[] = [];
  for (const row of rows) {
    const name = row?.board;
    // Linha com nome fora do padrão de slug (ex.: inserida por migração/SQL direto): omite.
    if (typeof name !== "string" || !isValidBoardSlug(name)) continue;
    const board = getNamedBoard(store, projectID, name);
    if (!board) continue;
    entries.push({
      name,
      chars: row.chars ?? 0,
      version: row.version,
      updatedAt: row.updated_at,
      summary: summarize(board.content, summaryChars),
    });
  }

  entries.sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return compareName(a.name, b.name);
  });
  return entries;
}

/** Busca por nome no índice devolvido por `buildBoardIndex`; `undefined` se ausente. */
export function boardFromIndex(name: string, index: readonly BoardIndexEntry[]): BoardIndexEntry | undefined {
  if (typeof name !== "string" || !Array.isArray(index)) return undefined;
  return index.find((entry) => entry?.name === name);
}
