/**
 * Fixtures determinísticas da fase de medição A15 (reutilizáveis por E001/E002 offline).
 *
 * Helpers sem rede, sem LLM, sem relógio/aleatoriedade nos dados do relatório:
 *  - configuração temporária isolada (DB/token/backup em diretório temp, integrações desligadas);
 *  - criação de projeto/sessão em diretório temporário;
 *  - construção de envelope UAO v1.0 válido/estruturado;
 *  - utilidades comuns: captura de CognitionError, contagem/snapshot de notes,
 *    contagem de ciclos, parsing de CLI (`--json`, `--out-report`) e escrita de relatório JSON.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultConfig, type Config } from "../memd/src/config.ts";
import type { Store } from "../memd/src/db.ts";
import { ensureProject, ensureSession } from "../memd/src/core/projects.ts";
import { CognitionError } from "../memd/src/cognition/types.ts";
import type {
  OperationOutcome,
  UaoCheck,
  UaoControl,
  UaoEnvelope,
  UaoEvidence,
  UaoFocusProposal,
  UaoMemoryCandidate,
  UaoRequest,
  UaoStateProposal,
} from "../shared/uao.ts";

/** Configuração isolada em `tmp` com git/map/rag/snapshot/embeddings/llm/guide/neural desligados. */
export function makeA15Config(tmp: string): Config {
  const config = defaultConfig();
  config.db = join(tmp, "memd-a15.db");
  config.tokenFile = join(tmp, "token");
  config.backupDir = join(tmp, "backups");
  config.git = { ...config.git, enabled: false, repoDir: join(tmp, "repos"), syncFromGit: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.rag = { ...config.rag, enabled: false };
  config.snapshot = { ...config.snapshot, enabled: false };
  config.embeddings = { ...config.embeddings, mode: "off" };
  config.llm = { ...config.llm, enabled: false };
  config.guide = { mode: "off" };
  config.attention = { ...config.attention, neural: { ...config.attention.neural, enabled: false } };
  return config;
}

export interface A15TempContext {
  /** Diretório temporário exclusivo do cenário. */
  tmp: string;
  /** Caminho do DB principal (arquivo SQLite em `tmp`). */
  dbPath: string;
  /** Configuração isolada pronta para uso. */
  config: Config;
  /** Diretório de projeto dentro de `tmp`. */
  projectDir: string;
  /** Remove `tmp` recursivamente (idempotente, best-effort). */
  cleanup: () => void;
}

/** Cria diretório temporário + config isolada. Nunca usa `~/.memd`. */
export function createA15TempContext(prefix = "memd-a15-"): A15TempContext {
  const tmp = mkdtempSync(join(tmpdir(), prefix));
  const config = makeA15Config(tmp);
  const projectDir = join(tmp, "projeto");
  return {
    tmp,
    dbPath: join(tmp, "memd-a15.db"),
    config,
    projectDir,
    cleanup: () => {
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}

/** Cria projeto + sessão em `directory` (diretório temporário do cenário). */
export function setupA15ProjectSession(
  store: Store,
  projectID: string,
  sessionID: string,
  directory: string,
): void {
  ensureProject(store, { id: projectID, directory });
  ensureSession(store, { sessionID, projectID, directory });
}

export interface A15EnvelopeInput {
  agentID: string;
  missionID: string;
  operationID: string;
  expectedStateVersion: number;
  taskID?: string;
  cycleID?: number;
  attemptID?: number;
  promptManifestID?: string;
  operationOutcome?: OperationOutcome;
  result?: UaoEnvelope["result"];
  evidence?: UaoEvidence[];
  checks?: UaoCheck[];
  verificationLimitations?: string[];
  stateProposal?: UaoStateProposal | null;
  memoryCandidates?: UaoMemoryCandidate[];
  focusProposal?: UaoFocusProposal | null;
  requests?: UaoRequest[];
  control?: UaoControl;
}

/**
 * Constrói um envelope UAO v1.0 com todos os campos obrigatórios e defaults
 * determinísticos (`PARTIAL`, `result: null`, `requests: []`, `control CONTINUE`).
 */
export function buildA15UaoEnvelope(input: A15EnvelopeInput): UaoEnvelope {
  return {
    header: {
      contract_version: "1.0",
      agent_id: input.agentID,
      mission_id: input.missionID,
      task_id: input.taskID ?? "T1",
      operation_id: input.operationID,
      cycle_id: input.cycleID ?? 0,
      attempt_id: input.attemptID ?? 1,
      prompt_manifest_id: input.promptManifestID ?? "pm_a15_1",
      expected_state_version: input.expectedStateVersion,
    },
    operation_outcome: input.operationOutcome ?? "PARTIAL",
    result: input.result ?? null,
    evidence: input.evidence ?? [],
    verification: {
      checks: input.checks ?? [],
      limitations: input.verificationLimitations ?? [],
    },
    state_proposal: input.stateProposal ?? null,
    memory_candidates: input.memoryCandidates ?? [],
    focus_proposal: input.focusProposal ?? null,
    requests: input.requests ?? [],
    control: input.control ?? { recommendation: "CONTINUE", reason: "segue", halt: null },
  };
}

export interface CapturedCognitionError {
  code: string | null;
  status: number | null;
}

/** Executa `fn` e captura `CognitionError` de forma determinística (sem vazar mensagens). */
export function captureCognitionError(fn: () => unknown): CapturedCognitionError {
  try {
    fn();
  } catch (error) {
    if (error instanceof CognitionError) return { code: error.code, status: error.status };
    return { code: "erro_inesperado", status: null };
  }
  return { code: null, status: null };
}

export function countNotes(store: Store): number {
  return store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes")?.n ?? 0;
}

export function snapshotNotes(store: Store): string {
  return JSON.stringify(store.all("SELECT * FROM notes ORDER BY rowid"));
}

export function countMissionCycles(store: Store, missionID: string): number {
  return (
    store.get<{ n: number }>("SELECT COUNT(*) AS n FROM cognitive_cycles WHERE mission_id = ?", [missionID])?.n ?? 0
  );
}

export interface A15CliOptions {
  json: boolean;
  outReport?: string;
}

/** Parse de `--json` e `--out-report=path` / `--out-report path`. */
export function parseA15CliOptions(argv: readonly string[]): A15CliOptions {
  const json = argv.includes("--json");
  let outReport: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg.startsWith("--out-report=")) {
      outReport = arg.slice("--out-report=".length);
    } else if (arg === "--out-report") {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error("--out-report exige caminho");
      outReport = next;
      index++;
    }
  }
  if (outReport !== undefined && outReport.trim() === "") throw new Error("--out-report vazio");
  return outReport === undefined ? { json } : { json, outReport };
}

/** Cria o diretório pai recursivamente e escreve JSON formatado + newline. */
export function writeA15Report(path: string, report: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}
