import { isWriterAgent } from "../auth.ts";
import type { Config } from "../config.ts";
import type { Store } from "../db.ts";
import { now } from "../util.ts";
import { redactSuppressedText } from "./retention.ts";

export interface BoardRow {
  content: string;
  version: number;
  updated_at: number;
}

/** Quadro branco nomeado (N2.1/N2.2): selecionado pelo nome do quadro, não pela sessão. */
export interface NamedBoardRow extends BoardRow {
  board: string;
}

export interface BoardSummary {
  board: string;
  version: number;
  updated_at: number;
  chars: number;
}

/** Quadro do ciclo usado quando o projeto não selecionou outro. */
export const DEFAULT_CYCLE_BOARD = "ciclo";
/** Nomes de quadro aceitos: slug [a-z0-9._-] de 1 a 64 caracteres. */
export const BOARD_SLUG_PATTERN = /^[a-z0-9._-]{1,64}$/;
/** Limite de conteúdo por quadro (mesmo teto do quadro legado). */
export const MAX_BOARD_CHARS = 12_000;

export function isValidBoardSlug(board: string): boolean {
  return typeof board === "string" && BOARD_SLUG_PATTERN.test(board);
}

function assertBoardSlug(board: string): string {
  if (!isValidBoardSlug(board)) throw new Error("nome_quadro_invalido");
  return board;
}

// ---------------------------------------------------------------------------
// Quadro legado (por session_id) — comportamento preservado (inalterado).
// ---------------------------------------------------------------------------

export function getBoard(store: Store, projectID: string, sessionID: string): BoardRow | undefined {
  return store.get<BoardRow>(
    "SELECT content, version, updated_at FROM whiteboard WHERE project_id = ? AND session_id = ?",
    [projectID, sessionID],
  );
}

export function putBoard(store: Store, projectID: string, sessionID: string, content: string): BoardRow {
  const ts = now();
  const current = getBoard(store, projectID, sessionID);
  const version = (current?.version ?? 0) + 1;
  store.run(
    `INSERT INTO whiteboard(project_id, session_id, version, content, updated_at) VALUES(?, ?, ?, ?, ?)
     ON CONFLICT(project_id, session_id) DO UPDATE SET version = excluded.version, content = excluded.content, updated_at = excluded.updated_at`,
    [projectID, sessionID, version, content.slice(0, 12_000), ts],
  );
  return { content, version, updated_at: ts };
}

export function clearBoard(store: Store, projectID: string, sessionID: string): void {
  store.run("DELETE FROM whiteboard WHERE project_id = ? AND session_id = ?", [projectID, sessionID]);
}

// ---------------------------------------------------------------------------
// Quadros nomeados (N2.2) — leitura/escrita com redação de privacidade aplicada.
// ---------------------------------------------------------------------------

/** Lista os quadros nomeados do projeto (metadados apenas; sem conteúdo). */
export function listBoards(store: Store, projectID: string): BoardSummary[] {
  return store
    .all<BoardSummary>(
      "SELECT board, version, updated_at, length(content) AS chars FROM whiteboards WHERE project_id = ? ORDER BY updated_at DESC, board ASC",
      [projectID],
    )
    .map((row) => ({
      board: row.board,
      version: row.version,
      updated_at: row.updated_at,
      chars: row.chars ?? 0,
    }));
}

/** Lê um quadro nomeado; o conteúdo lido passa por redação de supressão (privacidade). */
export function getNamedBoard(store: Store, projectID: string, board: string): NamedBoardRow | undefined {
  const name = assertBoardSlug(board);
  const row = store.get<BoardRow>(
    "SELECT content, version, updated_at FROM whiteboards WHERE project_id = ? AND board = ?",
    [projectID, name],
  );
  if (!row) return undefined;
  return {
    board: name,
    content: redactSuppressedText(store, projectID, row.content),
    version: row.version,
    updated_at: row.updated_at,
  };
}

/** Grava um quadro nomeado; o conteúdo gravado passa por redação de supressão (privacidade). */
export function putNamedBoard(store: Store, projectID: string, board: string, content: string): NamedBoardRow {
  const name = assertBoardSlug(board);
  const ts = now();
  const current = store.get<{ version: number }>(
    "SELECT version FROM whiteboards WHERE project_id = ? AND board = ?",
    [projectID, name],
  );
  const version = (current?.version ?? 0) + 1;
  const safe = redactSuppressedText(store, projectID, String(content ?? "")).slice(0, MAX_BOARD_CHARS);
  store.run(
    `INSERT INTO whiteboards(project_id, board, content, version, updated_at) VALUES(?, ?, ?, ?, ?)
     ON CONFLICT(project_id, board) DO UPDATE SET content = excluded.content, version = excluded.version, updated_at = excluded.updated_at`,
    [projectID, name, safe, version, ts],
  );
  return { board: name, content: safe, version, updated_at: ts };
}

/**
 * Limpa um quadro nomeado SEM remover a linha (nenhum DELETE de quadros): o conteúdo é
 * zerado e a versão avança, preservando o histórico e a idempotência da migração legada.
 */
export function clearNamedBoard(store: Store, projectID: string, board: string): void {
  putNamedBoard(store, projectID, board, "");
}

/** Seleciona o quadro do ciclo do projeto (usado pelo lead/usuário). */
export function selectCycleBoard(store: Store, projectID: string, board: string): string {
  const name = assertBoardSlug(board);
  const ts = now();
  store.run(
    `INSERT INTO whiteboard_state(project_id, cycle_board, updated_at) VALUES(?, ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET cycle_board = excluded.cycle_board, updated_at = excluded.updated_at`,
    [projectID, name, ts],
  );
  return name;
}

/** Nome do quadro do ciclo do projeto (default 'ciclo'). */
export function getCycleBoard(store: Store, projectID: string): string {
  const row = store.get<{ cycle_board: string }>(
    "SELECT cycle_board FROM whiteboard_state WHERE project_id = ?",
    [projectID],
  );
  const name = row?.cycle_board ?? "";
  return isValidBoardSlug(name) ? name : DEFAULT_CYCLE_BOARD;
}

/**
 * Quadro efetivo para exibição: o quadro do ciclo selecionado; se ainda não existir,
 * cai no quadro legado da sessão (retrocompatibilidade com quem nunca usou quadros nomeados).
 */
export function getEffectiveBoard(store: Store, projectID: string, sessionID: string): NamedBoardRow | undefined {
  const board = getCycleBoard(store, projectID);
  const named = getNamedBoard(store, projectID, board);
  if (named) return named;
  const legacy = getBoard(store, projectID, sessionID);
  if (!legacy) return undefined;
  return {
    board,
    content: redactSuppressedText(store, projectID, legacy.content),
    version: legacy.version,
    updated_at: legacy.updated_at,
  };
}

// ---------------------------------------------------------------------------
// Papéis (N2.7): memory-writer escreve; leitura é aberta a todos os agentes.
// ---------------------------------------------------------------------------

/**
 * `true` quando o agente pode escrever no quadro, reusando a allow-list configurável
 * `config.writerAgents` (nenhuma lista hardcoded). Leitores não passam por este gate.
 */
export function isMemoryWriter(config: Config, agent?: string | null): boolean {
  return isWriterAgent(agent, config.writerAgents);
}

export type PutBoardAsMemoryAgentResult =
  | { ok: true; board: NamedBoardRow }
  | { ok: false; error: "agente_sem_permissao_escrita" | "nome_quadro_invalido" };

/**
 * Escrita de quadro por agente: somente memory-writers (config.writerAgents) gravam;
 * qualquer outro agente recebe `agente_sem_permissao_escrita` (mesmo código do auth).
 * Sem `board`, usa o quadro do ciclo selecionado para o projeto.
 */
export function putBoardAsMemoryAgent(
  store: Store,
  config: Config,
  input: { projectID: string; agent?: string | null; board?: string; content: string },
): PutBoardAsMemoryAgentResult {
  if (!isMemoryWriter(config, input.agent)) {
    return { ok: false, error: "agente_sem_permissao_escrita" };
  }
  const board = input.board && input.board.length > 0 ? input.board : getCycleBoard(store, input.projectID);
  if (!isValidBoardSlug(board)) return { ok: false, error: "nome_quadro_invalido" };
  return { ok: true, board: putNamedBoard(store, input.projectID, board, input.content) };
}
