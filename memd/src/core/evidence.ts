/**
 * Avaliação determinística de evidências e critérios de aceite (v0.8).
 *
 * Núcleo compartilhado entre o Kernel de planos (`verifyStepAcceptance`) e a
 * coordenação multi-agente (`evaluateAcceptanceEvidence`). Sem rede, sem LLM,
 * sem mutação de estado canônico: apenas leitura de `tool_evidence`, do
 * sistema de arquivos do workspace e de `git cat-file` para critérios de commit.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { SqlParam, Store } from "../db.ts";
import { resolveWorkspace } from "./projects.ts";
import { isSyntheticSpecializationID } from "./synthetic-specializations.ts";

export interface StoredCriterion {
  id: string;
  kind: string;
  description: string;
  command?: string;
  path?: string;
  pattern?: string;
  sha?: string;
  required: boolean;
}

export function parseStoredCriteria(raw: string | null | undefined): StoredCriterion[] {
  try {
    const parsed = JSON.parse(raw ?? "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map((item, index) => ({
        id: typeof item.id === "string" && item.id ? item.id : `crit_${index + 1}`,
        kind: typeof item.kind === "string" ? item.kind : "",
        description: typeof item.description === "string" ? item.description : "",
        ...(typeof item.command === "string" ? { command: item.command } : {}),
        ...(typeof item.path === "string" ? { path: item.path } : {}),
        ...(typeof item.pattern === "string" ? { pattern: item.pattern } : {}),
        ...(typeof item.sha === "string" ? { sha: item.sha } : {}),
        required: item.required !== false,
      }))
      .filter((item) => Boolean(item.kind));
  } catch {
    return [];
  }
}

/**
 * Versão estrita usada no aceite da coordenação (fail-closed). Diferencia
 * "sem critérios" (`null`, `""`, `"null"`, `"[]"`) de conteúdo malformado.
 */
export function inspectStoredCriteria(raw: string | null | undefined): {
  criteria: StoredCriterion[];
  invalid: boolean;
} {
  if (raw === null || raw === undefined) return { criteria: [], invalid: false };
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "null" || trimmed === "[]") {
    return { criteria: [], invalid: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return { criteria: [], invalid: true };
  }
  if (!Array.isArray(parsed)) return { criteria: [], invalid: true };
  const criteria: StoredCriterion[] = [];
  let invalid = false;
  parsed.forEach((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      invalid = true;
      return;
    }
    const record = item as Record<string, unknown>;
    if (typeof record.kind !== "string" || record.kind.trim() === "") {
      invalid = true;
      return;
    }
    criteria.push({
      id: typeof record.id === "string" && record.id ? record.id : `crit_${index + 1}`,
      kind: record.kind,
      description: typeof record.description === "string" ? record.description : "",
      ...(typeof record.command === "string" ? { command: record.command } : {}),
      ...(typeof record.path === "string" ? { path: record.path } : {}),
      ...(typeof record.pattern === "string" ? { pattern: record.pattern } : {}),
      ...(typeof record.sha === "string" ? { sha: record.sha } : {}),
      required: record.required !== false,
    });
  });
  return { criteria, invalid };
}

export interface EvidenceRow {
  id: string;
  project_id: string;
  session_id: string;
  workspace_id: string;
  tool: string;
  status: string;
  input_json: string;
  output_json: string;
  branch: string;
  commit_sha: string;
  worktree_fingerprint: string;
  created_at: number;
}

export interface EvidenceScope {
  workspaceID: string;
  workspaceDir: string;
  minTs: number;
}

export interface StepScope {
  found: boolean;
  criteria: StoredCriterion[];
  criteriaInvalid: boolean;
  scope: EvidenceScope;
  attempt?: { id: string; startedAt: number; workspaceID: string };
}

const EVIDENCE_COLUMNS =
  "id, project_id, session_id, workspace_id, tool, status, input_json, output_json, branch, commit_sha, worktree_fingerprint, created_at";

export function workspaceDirForAttempt(
  store: Store,
  projectID: string,
  workspaceID: string | undefined,
  fallback: string,
): string {
  if (workspaceID) {
    const row = store.get<{ directory: string }>(
      "SELECT directory FROM project_workspaces WHERE id = ? AND project_id = ?",
      [workspaceID, projectID],
    );
    if (row?.directory) return row.directory;
  }
  return fallback;
}

interface AttemptInfo {
  id: string;
  startedAt: number;
  workspaceID: string;
}

function latestAttemptForStep(store: Store, projectID: string, stepID: string): AttemptInfo | undefined {
  const row = store.get<{ id: string; started_at: number; workspace_id: string }>(
    "SELECT id, started_at, workspace_id FROM plan_step_attempts WHERE project_id = ? AND step_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
    [projectID, stepID],
  );
  if (!row) return undefined;
  return { id: row.id, startedAt: row.started_at, workspaceID: row.workspace_id ?? "" };
}

function scopeForAttempt(
  store: Store,
  projectID: string,
  attempt: AttemptInfo,
  fallbackDir: string,
): EvidenceScope {
  const attemptWorkspaceID = attempt.workspaceID ?? "";
  const workspaceDir = workspaceDirForAttempt(store, projectID, attemptWorkspaceID, fallbackDir);
  const workspaceID = attemptWorkspaceID || resolveWorkspace(store, projectID, { directory: workspaceDir }).id;
  return { workspaceID, workspaceDir, minTs: Math.max(0, attempt.startedAt) };
}

export function resolveStepScope(store: Store, projectID: string, stepID: string): StepScope {
  const row = store.get<{ done_when: string; created_at: number; directory: string }>(
    `SELECT s.done_when, s.created_at, p.directory AS directory
       FROM plan_steps s JOIN projects p ON p.id = s.project_id
      WHERE s.id = ? AND s.project_id = ?`,
    [stepID, projectID],
  );
  if (!row) {
    return {
      found: false,
      criteria: [],
      criteriaInvalid: false,
      scope: { workspaceID: "", workspaceDir: ".", minTs: 0 },
    };
  }
  const criteria = parseStoredCriteria(row.done_when);
  const criteriaInvalid = inspectStoredCriteria(row.done_when).invalid;
  const attemptRow = latestAttemptForStep(store, projectID, stepID);
  const attemptWorkspaceID = attemptRow?.workspaceID ?? "";
  const workspaceDir = workspaceDirForAttempt(store, projectID, attemptWorkspaceID, row.directory);
  const workspaceID = attemptWorkspaceID || resolveWorkspace(store, projectID, { directory: workspaceDir }).id;
  const minTs = Math.max(0, attemptRow?.startedAt ?? row.created_at);
  return {
    found: true,
    criteria,
    criteriaInvalid,
    scope: { workspaceID, workspaceDir, minTs },
    ...(attemptRow ? { attempt: attemptRow } : {}),
  };
}

export function loadEvidenceRows(
  store: Store,
  projectID: string,
  scope: { workspaceID: string; minTs: number },
  maxTs?: number,
): EvidenceRow[] {
  const clauses = ["project_id = ?", "created_at >= ?"];
  const params: SqlParam[] = [projectID, scope.minTs];
  if (maxTs !== undefined) {
    clauses.push("created_at <= ?");
    params.push(maxTs);
  }
  if (scope.workspaceID) {
    clauses.push("workspace_id = ?");
    params.push(scope.workspaceID);
  }
  return store.all<EvidenceRow>(
    `SELECT ${EVIDENCE_COLUMNS} FROM tool_evidence
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at DESC LIMIT 300`,
    params,
  );
}

function safeProjectPath(projectDir: string, relativePath: string): string | undefined {
  const base = resolve(projectDir);
  const full = resolve(base, relativePath);
  if (full !== base && !full.startsWith(`${base}${sep}`)) return undefined;
  return full;
}

export function evidenceInputText(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      const command = typeof record.command === "string" ? record.command : typeof record.cmd === "string" ? record.cmd : "";
      if (command) return command;
    }
    return raw;
  } catch {
    return raw;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseExitCodeValue(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  }
  return undefined;
}

function outputFailureFlag(output: Record<string, unknown>): boolean {
  if (output.success === false || output.ok === false || output.passed === false) return true;
  if (typeof output.status === "string" && /^(error|failed|failure)$/i.test(output.status.trim())) return true;
  return false;
}

/**
 * Envelope de dado não confiável do plugin para saída de ferramenta:
 * `{ trust, instruction, truncated, data: "<json>" }`, onde o JSON interno tem
 * `output` (objeto com `exitCode` e `output` textual/stdout) e/ou `metadata`
 * (`exit`, `status`). Retorna o objeto interno somente quando o envelope é
 * reconhecido; o texto `output` (stdout) nunca é interpretado como resultado.
 */
function unwrapToolEnvelope(output: Record<string, unknown>): Record<string, unknown> | null {
  if (typeof output.data !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.data);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) return null;
  const innerOutput = isPlainRecord(parsed.output) ? parsed.output : null;
  const metadata = isPlainRecord(parsed.metadata) ? parsed.metadata : null;
  if (!innerOutput && !metadata) return null;
  return parsed;
}

interface ExtractedEvidenceState {
  exitCode: number | undefined;
  failure: boolean;
  successSignal: boolean;
}

/**
 * Extrai o estado estruturado real da evidência: output cru legado no topo e,
 * quando presente, o objeto interno do envelope do plugin (`output.exitCode`
 * e `metadata.exit`/`metadata.status`). Se houver exit codes conflitantes, um
 * valor não-zero prevalece (falha conservadora). O stdout textual é ignorado.
 */
function extractEvidenceState(output: Record<string, unknown>): ExtractedEvidenceState {
  const layers: Array<{ record: Record<string, unknown>; exitKeys: readonly string[] }> = [
    { record: output, exitKeys: ["exitCode", "exit_code"] },
  ];
  const inner = unwrapToolEnvelope(output);
  if (inner) {
    layers.push({ record: inner, exitKeys: [] });
    const innerOutput = isPlainRecord(inner.output) ? inner.output : null;
    const metadata = isPlainRecord(inner.metadata) ? inner.metadata : null;
    if (innerOutput) layers.push({ record: innerOutput, exitKeys: ["exitCode", "exit_code"] });
    if (metadata) layers.push({ record: metadata, exitKeys: ["exit", "exitCode", "exit_code"] });
  }
  const exitCodes: number[] = [];
  let failure = false;
  let successSignal = false;
  for (const layer of layers) {
    const code = parseExitCodeValue(layer.record, layer.exitKeys);
    if (code !== undefined) exitCodes.push(code);
    if (outputFailureFlag(layer.record)) failure = true;
    if (layer.record.success === true || layer.record.ok === true || layer.record.passed === true) {
      successSignal = true;
    }
  }
  let exitCode: number | undefined;
  if (exitCodes.length > 0) {
    const nonZero = exitCodes.find((code) => code !== 0);
    exitCode = nonZero !== undefined ? nonZero : 0;
  }
  return { exitCode, failure, successSignal };
}

/** Exit code real explícito (numérico) do output_json (cru ou envelope do plugin). */
export function evidenceExitCode(row: Pick<EvidenceRow, "output_json">): number | undefined {
  const output = parseJsonObject(row.output_json);
  if (!output) return undefined;
  return extractEvidenceState(output).exitCode;
}

/** Falha explícita registrada no `output_json` da evidência (B1/E10). */
export function evidenceResultFailure(row: Pick<EvidenceRow, "output_json">): string | null {
  const output = parseJsonObject(row.output_json);
  if (!output) return null;
  // Exit code real tem precedência absoluta, mesmo com success/ok/passed/status completed.
  const state = extractEvidenceState(output);
  if (state.exitCode !== undefined && state.exitCode !== 0) return "resultado_com_falha";
  if (state.failure) return "resultado_com_falha";
  return null;
}

export interface AcceptanceCriterionResult {
  id: string;
  kind: string;
  description: string;
  required: boolean;
  ok: boolean;
  verifiedBy?: string[];
  error?: string;
  source?: "task" | "step";
}

export interface CriteriaEvaluationInput {
  projectID: string;
  workspaceDir: string;
  evidenceRows: EvidenceRow[];
  criteria: StoredCriterion[];
  tests?: { command?: string; passed?: boolean; output?: string };
  commitSha?: string;
  manualConfirmations?: string[];
}

export interface CriteriaEvaluationResult {
  ok: boolean;
  results: AcceptanceCriterionResult[];
  verifiedBy: string[];
  missing: string[];
  missingRequired: string[];
  missingOptional: string[];
  verifiedCriteria: string[];
}

function uniqueStrings(values: string[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

export function normalizeCommandText(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

export function evaluateCriteria(input: CriteriaEvaluationInput): CriteriaEvaluationResult {
  const manualSet = new Set(
    (input.manualConfirmations ?? []).map((item) => item.trim().toLowerCase()).filter(Boolean),
  );
  const results: AcceptanceCriterionResult[] = [];
  const verifiedBy: string[] = [];
  const verifiedCriteria: string[] = [];
  const missingRequired: string[] = [];
  const missingOptional: string[] = [];

  for (const criterion of input.criteria) {
    const result: AcceptanceCriterionResult = {
      id: criterion.id,
      kind: criterion.kind,
      description: criterion.description,
      required: criterion.required,
      ok: false,
    };
    const markOk = (refs: string[]) => {
      result.ok = true;
      result.verifiedBy = refs;
      verifiedBy.push(...refs);
      verifiedCriteria.push(criterion.id);
    };
    const fail = (error: string) => {
      result.error = error;
    };

    if (criterion.kind === "test" || criterion.kind === "command") {
      const wanted = normalizeCommandText(criterion.command ?? "");
      if (criterion.kind === "test" && input.tests?.passed === false) {
        fail("teste_reportado_falho");
      } else if (!wanted) {
        fail("comando_obrigatorio");
      } else {
        const candidates = input.evidenceRows.filter((evidence) => {
          if (evidence.status !== "completed") return false;
          if (evidenceResultFailure(evidence) !== null) return false;
          if (!/(bash|shell|run|test|exec|terminal|command)/i.test(evidence.tool)) return false;
          const command = structuredCommandText(evidence.input_json);
          if (command === null) return false;
          if (!isVerificationCommandText(command)) return false;
          return normalizeCommandText(command) === wanted;
        });
        const matched = candidates.find((evidence) => hasPositiveSuccessSignal(evidence));
        if (matched) markOk([`tool_evidence:${matched.id}`]);
        else if (candidates.length > 0) fail("resultado_nao_comprovado");
        else fail("ferramenta_nao_encontrada");
      }
    } else if (criterion.kind === "file_exists" || criterion.kind === "file_content") {
      const relative = (criterion.path ?? "").trim();
      const full = relative ? safeProjectPath(input.workspaceDir, relative) : undefined;
      if (!relative) fail("caminho_obrigatorio");
      else if (!full) fail("caminho_invalido");
      else if (!existsSync(full)) fail("arquivo_nao_encontrado");
      else if (criterion.kind === "file_exists") markOk([`file:${relative}`]);
      else {
        try {
          const content = readFileSync(full, "utf8").slice(0, 500_000);
          const re = new RegExp(criterion.pattern ?? "");
          if (re.test(content)) markOk([`file_content:${relative}`]);
          else fail("conteudo_nao_encontrado");
        } catch {
          fail("padrao_invalido_ou_leitura_falhou");
        }
      }
    } else if (criterion.kind === "commit") {
      const sha = (criterion.sha || input.commitSha || "").trim();
      if (!/^[0-9a-fA-F]{7,40}$/.test(sha)) {
        fail("commit_nao_informado");
      } else {
        try {
          execFileSync("git", ["-C", input.workspaceDir, "cat-file", "-e", `${sha}^{commit}`], {
            timeout: 5000,
            stdio: "ignore",
          });
          markOk([`git_commit:${sha.slice(0, 12)}`]);
        } catch {
          fail("commit_nao_verificado");
        }
      }
    } else if (criterion.kind === "manual") {
      const idKey = criterion.id.trim().toLowerCase();
      const descKey = criterion.description.trim().toLowerCase();
      if (manualSet.has(idKey) || manualSet.has(descKey) || manualSet.has("*")) {
        markOk([`manual:${criterion.id}`]);
      } else {
        fail("confirmacao_manual_ausente");
      }
    } else {
      fail("tipo_de_criterio_desconhecido");
    }

    results.push(result);
    if (!result.ok) {
      if (criterion.required) missingRequired.push(criterion.id);
      else missingOptional.push(criterion.id);
    }
  }

  return {
    ok: missingRequired.length === 0,
    results,
    verifiedBy: uniqueStrings(verifiedBy),
    missing: missingRequired,
    missingRequired,
    missingOptional,
    verifiedCriteria: uniqueStrings(verifiedCriteria),
  };
}

// ---------------------------------------------------------------------------
// Aceite de tarefas de coordenação — autenticidade e pertinência (v0.8)
// ---------------------------------------------------------------------------

export interface TaskEvidenceInput {
  projectID: string;
  task: {
    id: string;
    planID?: string | null;
    planStepID?: string | null;
    doneWhenJSON?: string | null;
    createdAt: number;
  };
  evidenceRefs?: string[];
  manualConfirmations?: string[];
  tests?: { command?: string; passed?: boolean; output?: string };
  commitSha?: string;
}

export interface AcceptanceEvaluation {
  verified: boolean;
  mode: "criteria" | "independent";
  verifiedBy: string[];
  verifiedCriteria: string[];
  missingRequired: string[];
  missingOptional: string[];
  invalidEvidence: Array<{ ref: string; reason: string }>;
  limitations: string[];
  results: AcceptanceCriterionResult[];
}

const TASK_MARKER_KEYS = ["taskID", "taskId", "task_id"] as const;
const ATTEMPT_MARKER_KEYS = ["attemptID", "attemptId", "attempt_id"] as const;

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

interface MarkerInspection {
  invalidReason: string | null;
  linkedTask: boolean;
}

function inspectEvidenceMarkers(
  row: Pick<EvidenceRow, "input_json">,
  taskID: string,
  attemptID: string | undefined,
): MarkerInspection {
  const record = parseJsonObject(row.input_json);
  let linkedTask = false;
  let invalidReason: string | null = null;
  if (record) {
    for (const key of TASK_MARKER_KEYS) {
      const value = record[key];
      if (typeof value !== "string") continue;
      const trimmed = value.trim();
      if (!trimmed) continue;
      if (trimmed === taskID) linkedTask = true;
      else invalidReason ??= "pertence_a_outra_tarefa";
    }
    for (const key of ATTEMPT_MARKER_KEYS) {
      const value = record[key];
      if (typeof value !== "string") continue;
      const trimmed = value.trim();
      if (!trimmed) continue;
      if (!attemptID) invalidReason ??= "tentativa_nao_corresponde";
      else if (trimmed !== attemptID) invalidReason ??= "pertence_a_outra_tentativa";
    }
  }
  return { invalidReason, linkedTask };
}

function rowForRef(store: Store, projectID: string, ref: string): EvidenceRow | undefined {
  const candidate = ref.startsWith("tool_evidence:") ? ref.slice("tool_evidence:".length) : ref;
  return store.get<EvidenceRow>(
    `SELECT ${EVIDENCE_COLUMNS} FROM tool_evidence WHERE id = ? AND project_id = ?`,
    [candidate, projectID],
  );
}

const VERIFICATION_TOOL_RE = /(bash|shell|run|test|exec|terminal|command)/i;
const VERIFICATION_RUNNERS = new Set([
  "bun",
  "bunx",
  "opencode-cli",
  "npm",
  "pnpm",
  "yarn",
  "npx",
  "deno",
  "pytest",
  "jest",
  "vitest",
  "cargo",
  "go",
  "make",
  "tsc",
  "node",
  "python",
  "python3",
  "uv",
  "poetry",
]);
const VERIFICATION_ACTIONS = new Set([
  "test",
  "tests",
  "typecheck",
  "type-check",
  "lint",
  "build",
  "check",
  "verify",
  "compile",
  "validate",
]);
const VERIFICATION_FORBIDDEN_FLAGS = new Set(["-e", "--eval", "-p", "--print"]);
const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "cmd", "powershell", "pwsh", "env", "eval", "exec", "exit", "true", "false", "echo"]);

function tokenizeSafeCommand(command: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let tokenStarted = false;
  const flush = () => {
    if (tokenStarted) {
      tokens.push(current);
      current = "";
      tokenStarted = false;
    }
  };
  for (let index = 0; index < command.length; index++) {
    const ch = command[index]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
        tokenStarted = true;
      } else if (quote === '"' && (ch === "`" || ch === "$")) {
        // Em shell real, `$()`/`${}`/variáveis e backticks expandem/substituem
        // dentro de aspas duplas. Só aspas simples são literais seguras.
        return null;
      } else if (ch === "\\" && quote === '"' && index + 1 < command.length) {
        const escaped = command[index + 1]!;
        if (escaped === "`" || escaped === "$") return null;
        current += escaped;
        index++;
      } else {
        current += ch;
        tokenStarted = true;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      tokenStarted = true;
      continue;
    }
    if (ch === "\n" || ch === "\r") return null;
    if (";|&`><()".includes(ch)) return null;
    // Fora de aspas simples, `$` (expansão/substituição, ex.: `$(...)`, `${...}`)
    // e backtick são recusados de forma conservadora.
    if (ch === "$") return null;
    if (ch === "\\") return null;
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    current += ch;
    tokenStarted = true;
  }
  if (quote) return null;
  flush();
  return tokens;
}

function isVerificationActionToken(token: string): boolean {
  const value = token.toLowerCase();
  if (VERIFICATION_ACTIONS.has(value)) return true;
  if (value === "--test") return true;
  if (value.includes(":")) {
    return value.split(":").some((part) => VERIFICATION_ACTIONS.has(part));
  }
  return false;
}

/** Comando apenas do campo estruturado `command`/`cmd` (nunca do JSON bruto). */
export function structuredCommandText(raw: string): string | null {
  const record = parseJsonObject(raw);
  if (!record) return null;
  if (typeof record.command === "string") return record.command;
  if (typeof record.cmd === "string") return record.cmd;
  return null;
}

/**
 * Parser seguro (sem shell) de comandos de verificação: rejeita operadores/controles de shell,
 * wrappers (`sh -c`, `env`, `echo`), flags de execução inline e comandos encadeados/mascarados.
 * Aceita atribuições de ambiente iniciais e runner allowlistado com ação de verificação.
 */
export function isVerificationCommandText(command: string | null): boolean {
  if (command === null) return false;
  const tokenized = tokenizeSafeCommand(command.trim());
  if (!tokenized || tokenized.length < 2) return false;
  let index = 0;
  while (index < tokenized.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokenized[index]!)) index++;
  if (index >= tokenized.length) return false;
  const first = tokenized[index]!;
  const runner = (first.split("/").pop() ?? "").toLowerCase().replace(/\.exe$/, "");
  if (SHELL_WRAPPERS.has(runner) || !VERIFICATION_RUNNERS.has(runner)) return false;
  const rest = tokenized.slice(index + 1);
  if (rest.length === 0) return false;
  if (rest.some((token) => VERIFICATION_FORBIDDEN_FLAGS.has(token.toLowerCase()))) return false;
  if (rest.some((token) => token.toLowerCase() === "-c" || token.toLowerCase() === "/c")) return false;
  if (runner === "opencode-cli") {
    const sub = rest[0]?.toLowerCase() ?? "";
    if (sub !== "test" && sub !== "run") return false;
    if (sub === "run") return rest.slice(1).some(isVerificationActionToken);
    return true;
  }
  if ((runner === "node" || runner === "bun" || runner === "deno") && rest.some((token) => /(^|[./_-])tests?([./_-]|$)/i.test(token))) {
    return true;
  }
  return rest.some(isVerificationActionToken);
}
function isIndependentVerification(row: EvidenceRow): boolean {
  if (!VERIFICATION_TOOL_RE.test(row.tool)) return false;
  return isVerificationCommandText(structuredCommandText(row.input_json));
}

export function hasPositiveSuccessSignal(row: Pick<EvidenceRow, "output_json">): boolean {
  const output = parseJsonObject(row.output_json);
  if (!output) return false;
  const state = extractEvidenceState(output);
  if (state.exitCode !== undefined) {
    if (state.exitCode !== 0) return false;
    if (state.failure) return false;
    return true;
  }
  // Compatibilidade legada sem exitCode explícito: apenas sinais positivos e nenhuma falha explícita.
  if (state.failure) return false;
  return state.successSignal;
}

function failClosedEvaluation(limitation: string): AcceptanceEvaluation {
  return {
    verified: false,
    mode: "criteria",
    verifiedBy: [],
    verifiedCriteria: [],
    missingRequired: [],
    missingOptional: [],
    invalidEvidence: [],
    limitations: [limitation],
    results: [],
  };
}

export function evaluateAcceptanceEvidence(store: Store, input: TaskEvidenceInput): AcceptanceEvaluation {
  const task = input.task;
  const refs = input.evidenceRefs ?? [];
  const projectRow = store.get<{ directory: string }>("SELECT directory FROM projects WHERE id = ?", [input.projectID]);
  const projectDir = projectRow?.directory ?? ".";

  const stepScope = task.planStepID ? resolveStepScope(store, input.projectID, task.planStepID) : undefined;
  const ownInspection = inspectStoredCriteria(task.doneWhenJSON);
  if (ownInspection.invalid || (stepScope?.found === true && stepScope.criteriaInvalid)) {
    return failClosedEvaluation("criterio_invalido");
  }
  if (task.planStepID && stepScope?.found === false) {
    return failClosedEvaluation("verificacao_passo_indisponivel");
  }
  const stepCriteria = stepScope?.found ? stepScope.criteria : [];
  const ownCriteria = ownInspection.criteria;
  let attempt: AttemptInfo | undefined = stepScope?.attempt;
  if (!attempt && task.planStepID) {
    attempt = latestAttemptForStep(store, input.projectID, task.planStepID);
  }

  const hasCriteria = stepCriteria.length > 0 || ownCriteria.length > 0;

  if (hasCriteria) {
    const scopes: EvidenceScope[] = [];
    const baseInput = {
      projectID: input.projectID,
      ...(input.tests !== undefined ? { tests: input.tests } : {}),
      ...(input.commitSha !== undefined ? { commitSha: input.commitSha } : {}),
      ...(input.manualConfirmations !== undefined ? { manualConfirmations: input.manualConfirmations } : {}),
    };
    let stepEvaluation: CriteriaEvaluationResult | undefined;
    let ownEvaluation: CriteriaEvaluationResult | undefined;

    if (stepScope?.found && stepCriteria.length > 0) {
      const scope = stepScope.scope;
      scopes.push(scope);
      const rows = loadEvidenceRows(store, input.projectID, {
        workspaceID: scope.workspaceID,
        minTs: scope.minTs,
      }).filter((row) => inspectEvidenceMarkers(row, task.id, attempt?.id).invalidReason === null);
      stepEvaluation = evaluateCriteria({
        ...baseInput,
        workspaceDir: scope.workspaceDir,
        evidenceRows: rows,
        criteria: stepCriteria,
      });
      for (const result of stepEvaluation.results) result.source = "step";
    }

    if (ownCriteria.length > 0) {
      const ownScope = attempt
        ? (() => {
            const attemptScope = scopeForAttempt(store, input.projectID, attempt, projectDir);
            return {
              workspaceID: attemptScope.workspaceID,
              workspaceDir: attemptScope.workspaceDir,
              minTs: Math.max(attemptScope.minTs, Math.max(0, task.createdAt)),
            };
          })()
        : (() => {
            const ws = resolveWorkspace(store, input.projectID, { directory: projectDir });
            return {
              workspaceID: ws.id,
              workspaceDir: projectDir,
              minTs: Math.max(0, task.createdAt),
            };
          })();
      scopes.push(ownScope);
      const rows = loadEvidenceRows(store, input.projectID, {
        workspaceID: ownScope.workspaceID,
        minTs: ownScope.minTs,
      }).filter((row) => inspectEvidenceMarkers(row, task.id, attempt?.id).invalidReason === null);
      ownEvaluation = evaluateCriteria({
        ...baseInput,
        workspaceDir: ownScope.workspaceDir,
        evidenceRows: rows,
        criteria: ownCriteria,
      });
      for (const result of ownEvaluation.results) result.source = "task";
    }

    const evaluations = [stepEvaluation, ownEvaluation].filter(
      (evaluation): evaluation is CriteriaEvaluationResult => evaluation !== undefined,
    );
    const collidingIDs = new Set<string>();
    if (stepEvaluation && ownEvaluation) {
      const stepIDs = new Set(stepEvaluation.results.map((result) => result.id));
      for (const result of ownEvaluation.results) {
        if (stepIDs.has(result.id)) collidingIDs.add(result.id);
      }
    }
    const qualify = (source: "step" | "task", id: string): string =>
      collidingIDs.has(id) ? `${source}:${id}` : id;
    const mergeIDs = (stepIDs: string[] | undefined, ownIDs: string[] | undefined): string[] => {
      const out: string[] = [];
      for (const id of stepIDs ?? []) out.push(qualify("step", id));
      for (const id of ownIDs ?? []) out.push(qualify("task", id));
      return uniqueStrings(out);
    };
    const results = evaluations.flatMap((evaluation) => evaluation.results);
    const verifiedBy = uniqueStrings(evaluations.flatMap((evaluation) => evaluation.verifiedBy));
    const verifiedCriteria = mergeIDs(stepEvaluation?.verifiedCriteria, ownEvaluation?.verifiedCriteria);
    const missingRequired = mergeIDs(stepEvaluation?.missingRequired, ownEvaluation?.missingRequired);
    const missingOptional = mergeIDs(stepEvaluation?.missingOptional, ownEvaluation?.missingOptional);
    const verified = missingRequired.length === 0;

    const limitations: string[] = [];
    for (const id of missingRequired) {
      const label = `criterio:${id}`;
      if (!limitations.includes(label)) limitations.push(label);
    }
    if (verifiedBy.length === 0 && !limitations.includes("evidencia_nao_autenticavel")) {
      limitations.push("evidencia_nao_autenticavel");
    }

    const invalidEvidence: Array<{ ref: string; reason: string }> = [];
    for (const ref of refs) {
      if (isSyntheticSpecializationID(ref) || ref.includes(`synspec_`)) {
        invalidEvidence.push({ ref, reason: "prova_sintetica_nao_aceita" });
        continue;
      }
      const row = rowForRef(store, input.projectID, ref);
      if (!row) {
        invalidEvidence.push({ ref, reason: "nao_encontrada_no_projeto" });
        continue;
      }
      const marker = inspectEvidenceMarkers(row, task.id, attempt?.id);
      if (marker.invalidReason) {
        invalidEvidence.push({ ref, reason: marker.invalidReason });
        continue;
      }
      const inScope = scopes.some((scope) => {
        if (scope.workspaceID && row.workspace_id !== scope.workspaceID) return false;
        return row.created_at >= scope.minTs;
      });
      if (!inScope) {
        invalidEvidence.push({ ref, reason: "fora_do_escopo_da_tentativa" });
        continue;
      }
      if (!verifiedBy.includes(`tool_evidence:${row.id}`)) {
        invalidEvidence.push({ ref, reason: "sem_pertinencia_ao_criterio" });
      }
    }

    return {
      verified,
      mode: "criteria",
      verifiedBy,
      verifiedCriteria,
      missingRequired,
      missingOptional,
      invalidEvidence,
      limitations,
      results,
    };
  }

  // Modo independente: tarefa sem critérios próprios nem de etapa vinculada.
  const verifiedBy: string[] = [];
  const verifiedCriteria: string[] = [];
  const invalidEvidence: Array<{ ref: string; reason: string }> = [];

  let scopeWorkspaceID: string;
  let scopeMinTs: number;
  let outOfWindowReason: string;
  if (attempt) {
    const attemptScope = scopeForAttempt(store, input.projectID, attempt, projectDir);
    scopeWorkspaceID = attemptScope.workspaceID;
    scopeMinTs = Math.max(attemptScope.minTs, Math.max(0, task.createdAt));
    outOfWindowReason = "fora_da_janela_da_tentativa";
  } else {
    const ws = resolveWorkspace(store, input.projectID, { directory: projectDir });
    scopeWorkspaceID = ws.id;
    scopeMinTs = Math.max(0, task.createdAt);
    outOfWindowReason = "anterior_a_criacao_da_tarefa";
  }

  for (const ref of refs) {
    if (isSyntheticSpecializationID(ref) || ref.includes(`synspec_`)) {
      invalidEvidence.push({ ref, reason: "prova_sintetica_nao_aceita" });
      continue;
    }
    const row = rowForRef(store, input.projectID, ref);
    if (!row) {
      invalidEvidence.push({ ref, reason: "nao_encontrada_no_projeto" });
      continue;
    }
    const marker = inspectEvidenceMarkers(row, task.id, attempt?.id);
    if (marker.invalidReason) {
      invalidEvidence.push({ ref, reason: marker.invalidReason });
      continue;
    }
    if (row.workspace_id !== scopeWorkspaceID) {
      invalidEvidence.push({ ref, reason: "workspace_incompativel" });
      continue;
    }
    if (row.created_at < scopeMinTs) {
      invalidEvidence.push({ ref, reason: outOfWindowReason });
      continue;
    }
    if (row.status !== "completed") {
      invalidEvidence.push({ ref, reason: "evidencia_sem_sucesso" });
      continue;
    }
    if (evidenceResultFailure(row) !== null) {
      invalidEvidence.push({ ref, reason: "resultado_com_falha" });
      continue;
    }
    if (!marker.linkedTask) {
      if (!isIndependentVerification(row)) {
        invalidEvidence.push({ ref, reason: "evidencia_generica_nao_aplicavel" });
        continue;
      }
      if (!hasPositiveSuccessSignal(row)) {
        invalidEvidence.push({ ref, reason: "resultado_nao_comprovado" });
        continue;
      }
    }
    const normalized = `tool_evidence:${row.id}`;
    if (!verifiedBy.includes(normalized)) verifiedBy.push(normalized);
    if (!verifiedCriteria.includes("independente")) verifiedCriteria.push("independente");
  }

  const verified = verifiedBy.length > 0;
  const limitations: string[] = [];
  if (!verified) limitations.push("evidencia_nao_autenticavel");

  return {
    verified,
    mode: "independent",
    verifiedBy,
    verifiedCriteria,
    missingRequired: [],
    missingOptional: [],
    invalidEvidence,
    limitations,
    results: [],
  };
}
