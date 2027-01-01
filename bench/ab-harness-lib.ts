/**
 * Biblioteca pura do harness A/B offline (P2-06).
 *
 * Reúne funções determinísticas e sem rede/CLI para:
 *  - parsing/validação de opções (protocolo, repetições, seed, teto de custo, projeto);
 *  - plano de rotação latina/balanceada por seed e matriz de seeds/ordens;
 *  - deltas pareados (média/desvio populacional);
 *  - orçamento, reserva de segurança e decisão de aborto (incluindo custo zero);
 *  - classificação de portões em mandatory/informative e n/a seguro para custo zero;
 *  - definições de tokens (com e sem cache) e extração incremental de custo do stream;
 *  - isolamento de ambiente (XDG/MEMD_HOME temporários, sem herdar ~/.memd) e relatório.
 */
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

export const PROTOCOL_MIN_REPETITIONS_FINAL = 3;
export type HarnessProtocol = "final" | "exploratory";
export type HarnessOrder = "rotate";

export function modelIsFree(model: string): boolean {
  return model.toLowerCase().includes("free");
}

export function positiveNumberFallback(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

// ---------------------------------------------------------------------------
// Parsing / validação de opções
// ---------------------------------------------------------------------------

export interface HarnessOptionSpec {
  allGroups: readonly string[];
  allTasks: readonly string[];
  defaultProtocol?: HarnessProtocol;
  defaultRepetitions?: number;
}

export interface ParsedHarnessOptions {
  live: boolean;
  json: boolean;
  groups: string[];
  tasks: string[];
  repetitions: number;
  seed: number;
  order: HarnessOrder;
  maxCostUsd: number | undefined;
  outReport: string | undefined;
  protocol: HarnessProtocol;
  exploratory: boolean;
  warnings: string[];
  projectDir: string | undefined;
  projectCommit: string | undefined;
}

function argvValue(argv: string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  return argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

export function parseHarnessOptions(argv: string[], spec: HarnessOptionSpec): ParsedHarnessOptions {
  const live = argv.includes("--live");
  const json = argv.includes("--json");

  const groupsRaw = argvValue(argv, "groups");
  const groups = groupsRaw
    ? spec.allGroups.filter((group) => groupsRaw.split(",").map((value) => value.trim().toUpperCase()).includes(group.toUpperCase()))
    : [...spec.allGroups];
  if (groupsRaw && groups.length === 0) throw new Error(`--groups inválido: ${groupsRaw} (use ${spec.allGroups.join(",")})`);

  const tasksRaw = argvValue(argv, "tasks");
  const tasks = tasksRaw
    ? spec.allTasks.filter((id) => tasksRaw.split(",").map((value) => value.trim().toLowerCase()).includes(id.toLowerCase()))
    : [...spec.allTasks];
  if (tasksRaw && tasks.length === 0) throw new Error(`--tasks inválido: ${tasksRaw} (use ${spec.allTasks.join(",")})`);

  const repetitionsRaw = argvValue(argv, "repetitions");
  const repetitions = repetitionsRaw === undefined ? (spec.defaultRepetitions ?? 1) : Number(repetitionsRaw);
  if (!Number.isInteger(repetitions) || repetitions < 1) throw new Error(`--repetitions inválido: ${repetitionsRaw}`);

  const protocolRaw = argvValue(argv, "protocol") ?? spec.defaultProtocol ?? "final";
  if (protocolRaw !== "final" && protocolRaw !== "exploratory") {
    throw new Error(`--protocol inválido: ${protocolRaw} (use final ou exploratory)`);
  }
  const protocol = protocolRaw as HarnessProtocol;

  const seedRaw = argvValue(argv, "seed");
  const seed = seedRaw === undefined ? 0 : Number(seedRaw);
  if (!Number.isInteger(seed) || seed < 0) throw new Error(`--seed inválido: ${seedRaw} (use inteiro >= 0)`);

  const orderRaw = argvValue(argv, "order") ?? "rotate";
  if (orderRaw !== "rotate") throw new Error(`--order não suportado: ${orderRaw} (use rotate)`);
  const order = orderRaw as HarnessOrder;

  const maxCostRaw = argvValue(argv, "max-cost-usd");
  let maxCostUsd: number | undefined;
  if (maxCostRaw !== undefined) {
    maxCostUsd = Number(maxCostRaw);
    if (!Number.isFinite(maxCostUsd) || maxCostUsd < 0) throw new Error(`--max-cost-usd inválido: ${maxCostRaw}`);
  }

  const outReport = argvValue(argv, "out-report");
  if (outReport !== undefined && outReport.trim() === "") throw new Error("--out-report vazio");

  const projectDirRaw = argvValue(argv, "project-dir");
  const projectDir = projectDirRaw === undefined ? undefined : projectDirRaw.trim();
  if (projectDirRaw !== undefined && (!projectDir || projectDir.length === 0)) throw new Error("--project-dir vazio");

  const projectCommitRaw = argvValue(argv, "project-commit");
  const projectCommit = projectCommitRaw === undefined ? undefined : projectCommitRaw.trim();
  if (projectCommitRaw !== undefined) {
    if (!projectCommit) throw new Error("--project-commit vazio");
    if (!/^[0-9a-fA-F]{7,40}$/.test(projectCommit)) {
      throw new Error(`--project-commit inválido: ${projectCommitRaw} (use SHA hexadecimal de 7 a 40 caracteres)`);
    }
    if (!projectDir) throw new Error("--project-commit exige --project-dir");
  }

  const warnings: string[] = [];
  const exploratory = protocol === "exploratory" || repetitions < PROTOCOL_MIN_REPETITIONS_FINAL;
  if (protocol === "final" && repetitions < PROTOCOL_MIN_REPETITIONS_FINAL) {
    warnings.push(
      `--protocol=final exige --repetitions>=${PROTOCOL_MIN_REPETITIONS_FINAL} (recebido ${repetitions}); relatório marcado como exploratory=true e não serve como evidência confirmatória.`,
    );
  }

  return {
    live,
    json,
    groups,
    tasks,
    repetitions,
    seed,
    order,
    maxCostUsd,
    outReport,
    protocol,
    exploratory,
    warnings,
    projectDir,
    projectCommit,
  };
}

// ---------------------------------------------------------------------------
// Plano de rotação/ordem balanceada + matriz de seeds
// ---------------------------------------------------------------------------

export interface RotationPlanInput {
  taskIDs: readonly string[];
  groups: readonly string[];
  repetitions: number;
  seed?: number;
  order?: HarnessOrder;
}

export interface PlannedRun {
  taskID: string;
  repetition: number;
  group: string;
  position: number;
  seed: number;
}

export interface SeedMatrixRow {
  repetition: number;
  seed: number;
  rotationOffset: number;
  taskOrders: Record<string, string[]>;
}

function normalizeMod(value: number, modulus: number): number {
  return ((value % modulus) + modulus) % modulus;
}

function rotatedGroups(groups: readonly string[], rotation: number): string[] {
  const idx = normalizeMod(rotation, groups.length);
  return [...groups.slice(idx), ...groups.slice(0, idx)];
}

export function buildRotationPlan(input: RotationPlanInput): PlannedRun[] {
  const { taskIDs, groups, repetitions } = input;
  const seed = input.seed ?? 0;
  const order = input.order ?? "rotate";
  if (order !== "rotate") throw new Error(`--order não suportado: ${order} (use rotate)`);
  if (groups.length === 0) throw new Error("grupos vazios no plano de rotação");
  if (!Number.isInteger(repetitions) || repetitions < 1) throw new Error(`repetições inválidas: ${repetitions}`);
  if (!Number.isInteger(seed) || seed < 0) throw new Error(`seed inválida: ${seed}`);

  const seedOffset = normalizeMod(seed, groups.length);
  const plan: PlannedRun[] = [];
  for (let taskIndex = 0; taskIndex < taskIDs.length; taskIndex++) {
    const taskID = taskIDs[taskIndex]!;
    for (let repetition = 1; repetition <= repetitions; repetition++) {
      const rotation = normalizeMod(taskIndex + (repetition - 1) + seedOffset, groups.length);
      const rotated = rotatedGroups(groups, rotation);
      rotated.forEach((group, index) => {
        plan.push({ taskID, repetition, group, position: index + 1, seed: seed + (repetition - 1) });
      });
    }
  }
  return plan;
}

export function buildSeedMatrix(input: RotationPlanInput): SeedMatrixRow[] {
  const { taskIDs, groups, repetitions } = input;
  const seed = input.seed ?? 0;
  const order = input.order ?? "rotate";
  if (order !== "rotate") throw new Error(`--order não suportado: ${order} (use rotate)`);
  if (groups.length === 0) throw new Error("grupos vazios na matriz de seeds");
  if (!Number.isInteger(repetitions) || repetitions < 1) throw new Error(`repetições inválidas: ${repetitions}`);
  if (!Number.isInteger(seed) || seed < 0) throw new Error(`seed inválida: ${seed}`);

  const seedOffset = normalizeMod(seed, groups.length);
  const rows: SeedMatrixRow[] = [];
  for (let repetition = 1; repetition <= repetitions; repetition++) {
    const taskOrders: Record<string, string[]> = {};
    for (let taskIndex = 0; taskIndex < taskIDs.length; taskIndex++) {
      const taskID = taskIDs[taskIndex]!;
      const rotation = normalizeMod(taskIndex + (repetition - 1) + seedOffset, groups.length);
      taskOrders[taskID] = rotatedGroups(groups, rotation);
    }
    rows.push({
      repetition,
      seed: seed + (repetition - 1),
      rotationOffset: normalizeMod(seedOffset + (repetition - 1), groups.length),
      taskOrders,
    });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Deltas pareados (média/desvio populacional)
// ---------------------------------------------------------------------------

export function meanStd(values: number[]): { mean: number; std: number } {
  if (values.length === 0) return { mean: 0, std: 0 };
  const mean = values.reduce((total, value) => total + value, 0) / values.length;
  const variance = values.reduce((total, value) => total + (value - mean) ** 2, 0) / values.length;
  return { mean: Number(mean.toFixed(6)), std: Number(Math.sqrt(variance).toFixed(6)) };
}

export interface PairDefinition {
  pair: string;
  from: string;
  to: string;
}

export interface PairedObservation {
  taskID: string;
  repetition: number;
  pair: string;
  from: string;
  to: string;
  metrics: Record<string, number>;
}

export interface PairSummary {
  pair: string;
  from: string;
  to: string;
  n: number;
  metrics: Record<string, { mean: number; std: number }>;
}

export function summarizePairedDeltas(observations: PairedObservation[], pairs: readonly PairDefinition[]): PairSummary[] {
  const pairNames = new Set(pairs.map((pair) => pair.pair));
  return pairs.map((pair) => {
    const arm = observations.filter((record) => record.pair === pair.pair && pairNames.has(record.pair));
    const metricNames = new Set<string>();
    for (const record of arm) for (const key of Object.keys(record.metrics)) metricNames.add(key);
    const metrics: Record<string, { mean: number; std: number }> = {};
    for (const key of metricNames) {
      metrics[key] = meanStd(arm.map((record) => record.metrics[key] ?? 0));
    }
    return { pair: pair.pair, from: pair.from, to: pair.to, n: arm.length, metrics };
  });
}

// ---------------------------------------------------------------------------
// Orçamento, reserva e aborto
// ---------------------------------------------------------------------------

export const BUDGET_EPSILON = 1e-9;
export const DEFAULT_SAFETY_COST_PER_RUN_USD = 0.05;

export interface BudgetContext {
  maxCostUsd: number | null;
  safetyCostPerRunUsd: number;
}

export function resolveBudget(input: {
  modelIsFree: boolean;
  maxCostUsd?: number;
  safetyRaw?: string | number;
}): BudgetContext {
  const maxCostUsd = input.maxCostUsd ?? (input.modelIsFree ? 0 : null);
  if (input.modelIsFree) return { maxCostUsd, safetyCostPerRunUsd: 0 };
  const raw = Number(input.safetyRaw);
  const safety = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_SAFETY_COST_PER_RUN_USD;
  return { maxCostUsd, safetyCostPerRunUsd: safety };
}

export function shouldAbortForBudget(input: {
  spentUsd: number;
  maxCostUsd: number | null | undefined;
  safetyCostPerRunUsd?: number;
  currentRunCostUsd?: number;
}): boolean {
  const cap = input.maxCostUsd;
  if (cap === null || cap === undefined) return false;
  const spent = Number.isFinite(input.spentUsd) ? input.spentUsd : 0;
  const current = Number.isFinite(input.currentRunCostUsd) ? (input.currentRunCostUsd ?? 0) : 0;
  const safety = Number.isFinite(input.safetyCostPerRunUsd) ? (input.safetyCostPerRunUsd ?? 0) : 0;
  const projected = spent + current + safety;
  // Teto zero com custo zero (modelo gratuito) nunca aborta.
  if (cap <= BUDGET_EPSILON && projected <= BUDGET_EPSILON) return false;
  return projected > cap + BUDGET_EPSILON;
}

export function budgetDecision(input: {
  spentUsd: number;
  maxCostUsd: number | null | undefined;
  safetyCostPerRunUsd?: number;
  currentRunCostUsd?: number;
}): {
  abort: boolean;
  projectedUsd: number;
  remainingUsd: number | null;
  capDefined: boolean;
} {
  const cap = input.maxCostUsd;
  const spent = Number.isFinite(input.spentUsd) ? input.spentUsd : 0;
  const current = Number.isFinite(input.currentRunCostUsd) ? (input.currentRunCostUsd ?? 0) : 0;
  const safety = Number.isFinite(input.safetyCostPerRunUsd) ? (input.safetyCostPerRunUsd ?? 0) : 0;
  const projectedUsd = Number((spent + current + safety).toFixed(6));
  const capDefined = cap !== null && cap !== undefined;
  return {
    abort: shouldAbortForBudget(input),
    projectedUsd,
    remainingUsd: capDefined ? Number((cap - (spent + current)).toFixed(6)) : null,
    capDefined,
  };
}

export function validateLiveBudget(input: {
  live: boolean;
  model: string;
  maxCostUsd?: number;
}): { ok: boolean; error?: string; paidModelRequiresCap: boolean } {
  const paidModelRequiresCap = !modelIsFree(input.model);
  if (!input.live) return { ok: true, paidModelRequiresCap };
  if (!paidModelRequiresCap) return { ok: true, paidModelRequiresCap };
  if (input.maxCostUsd !== undefined && input.maxCostUsd > 0) return { ok: true, paidModelRequiresCap };
  return {
    ok: false,
    paidModelRequiresCap,
    error: `modelo pago "${input.model}" exige --max-cost-usd>0 para --live (use modelo com "free" ou defina um teto explícito).`,
  };
}

// ---------------------------------------------------------------------------
// Tokens (com e sem cache) e custo incremental do stream
// ---------------------------------------------------------------------------

export interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface TokenTotals extends TokenUsage {
  inputPlusOutput: number;
  total: number;
  totalWithCache: number;
}

export const TOKEN_METRIC_DEFINITIONS = {
  inputPlusOutput: "tokens.input + tokens.output (sem reasoning e sem cache)",
  total: "tokens.input + tokens.output + tokens.reasoning (métrica legada; sem cache)",
  totalWithCache: "tokens.input + tokens.output + tokens.reasoning + tokens.cacheRead + tokens.cacheWrite (métrica explícita com cache)",
  cacheRead: "tokens.cache.read reportado separadamente",
  cacheWrite: "tokens.cache.write reportado separadamente",
} as const;

export function computeTokenTotals(raw: Partial<TokenUsage>): TokenTotals {
  const input = Number(raw.input ?? 0);
  const output = Number(raw.output ?? 0);
  const reasoning = Number(raw.reasoning ?? 0);
  const cacheRead = Number(raw.cacheRead ?? 0);
  const cacheWrite = Number(raw.cacheWrite ?? 0);
  const inputPlusOutput = input + output;
  const total = inputPlusOutput + reasoning;
  return {
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    inputPlusOutput,
    total,
    totalWithCache: total + cacheRead + cacheWrite,
  };
}

export function extractLineCostUsd(line: string): number {
  if (!line.trim()) return 0;
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return 0;
  }
  const part = (event.part && typeof event.part === "object" ? event.part : {}) as Record<string, unknown>;
  if (part.type !== "step-finish") return 0;
  const cost = Number(part.cost ?? 0);
  return Number.isFinite(cost) && cost > 0 ? cost : 0;
}

// ---------------------------------------------------------------------------
// Portões: mandatory vs informative (+ n/a seguro para custo zero)
// ---------------------------------------------------------------------------

export type GateKind = "mandatory" | "informative";
export type GateStatus = "pass" | "fail" | "not_applicable";

export interface GateResult {
  name: string;
  kind: GateKind;
  status: GateStatus;
  passed: boolean | null;
  detail: string;
  value?: number | string | null;
  threshold?: number | string | null;
  op?: string;
}

export const MANDATORY_GATE_NAMES = [
  "same_agent_model_tools",
  "isolation_global_memd",
  "budget_respected",
  "all_runs_measured",
  "no_timeouts",
  "complete_artifacts",
] as const;

export const INFORMATIVE_GATE_NAMES = [
  "acceptance_observed",
  "tokens_observed",
  "cost_observed",
  "steps_observed",
  "time_observed",
] as const;

export const MANDATORY_GATE_DEFINITIONS = MANDATORY_GATE_NAMES.map((name) => ({
  name,
  kind: "mandatory" as const,
  description: {
    same_agent_model_tools: "mesmo agente/modelo/ferramentas/configuração de execução nos braços",
    isolation_global_memd: "isolamento ativo de MEMD_HOME/XDG temporários, sem herdar ~/.memd nem plugin global de memória",
    budget_respected: "orçamento respeitado (custo acumulado <= teto; teto zero com custo zero é válido)",
    all_runs_measured: "todas as execuções planejadas foram medidas (ou aborto explícito registrado)",
    no_timeouts: "nenhum timeout não justificado",
    complete_artifacts: "artefatos completos por run (aceite, tokens com cache, seed, isolamento, modelo/agente)",
  }[name],
}));

export const INFORMATIVE_GATE_DEFINITIONS = INFORMATIVE_GATE_NAMES.map((name) => ({
  name,
  kind: "informative" as const,
  description: {
    acceptance_observed: "aceite total/parcial observado por grupo (informativo; não bloqueia por si só)",
    tokens_observed: "tokens observados (input+output, total sem cache e total com cache separados)",
    cost_observed: "custo observado (n/a quando todos os braços custam US$ 0)",
    steps_observed: "passos observados por grupo (informativo)",
    time_observed: "tempo observado por grupo (informativo)",
  }[name],
}));

export function classifyGateKind(name: string, fallback: GateKind = "informative"): GateKind {
  if ((MANDATORY_GATE_NAMES as readonly string[]).includes(name)) return "mandatory";
  if ((INFORMATIVE_GATE_NAMES as readonly string[]).includes(name)) return "informative";
  return fallback;
}

export function makeGate(input: {
  name: string;
  kind?: GateKind;
  passed: boolean;
  detail: string;
  applicable?: boolean;
  value?: number | string | null;
  threshold?: number | string | null;
  op?: string;
  notApplicableReason?: string;
}): GateResult {
  const kind = input.kind ?? classifyGateKind(input.name);
  const applicable = input.applicable !== false;
  if (!applicable) {
    return {
      name: input.name,
      kind,
      status: "not_applicable",
      passed: null,
      detail: input.notApplicableReason ? `${input.detail} (n/a: ${input.notApplicableReason})` : `${input.detail} (n/a)`,
      ...(input.value !== undefined ? { value: input.value } : {}),
      ...(input.threshold !== undefined ? { threshold: input.threshold } : {}),
      ...(input.op !== undefined ? { op: input.op } : {}),
    };
  }
  return {
    name: input.name,
    kind,
    status: input.passed ? "pass" : "fail",
    passed: input.passed,
    detail: input.detail,
    ...(input.value !== undefined ? { value: input.value } : {}),
    ...(input.threshold !== undefined ? { threshold: input.threshold } : {}),
    ...(input.op !== undefined ? { op: input.op } : {}),
  };
}

function compareValues(value: number, threshold: number, op: ">=" | "<=" | "==" | ">" | "<"): boolean {
  switch (op) {
    case ">=":
      return value >= threshold;
    case "<=":
      return value <= threshold;
    case "==":
      return value === threshold;
    case ">":
      return value > threshold;
    case "<":
      return value < threshold;
  }
}

/** Portão numérico com suporte a n/a quando o custo é zero nos dois braços (evita falha falsa M4). */
export function makeNumericGate(input: {
  name: string;
  kind?: GateKind;
  value: number;
  threshold: number;
  op: ">=" | "<=" | "==" | ">" | "<";
  detail?: string;
  bothArmsZeroCost?: boolean;
  zeroCostApplies?: boolean;
}): GateResult {
  const kind = input.kind ?? classifyGateKind(input.name);
  const zeroCostNA = input.zeroCostApplies === true && input.bothArmsZeroCost === true;
  const passed = compareValues(input.value, input.threshold, input.op);
  const detail = input.detail ?? `value=${input.value} ${input.op} ${input.threshold}`;
  return makeGate({
    name: input.name,
    kind,
    passed,
    detail,
    applicable: !zeroCostNA,
    notApplicableReason: zeroCostNA ? "ambos os braços custaram US$ 0" : undefined,
    value: input.value,
    threshold: input.threshold,
    op: input.op,
  });
}

export function splitGates(gates: GateResult[]): { mandatory: GateResult[]; informative: GateResult[] } {
  const mandatory: GateResult[] = [];
  const informative: GateResult[] = [];
  for (const gate of gates) {
    if (gate.kind === "mandatory") mandatory.push(gate);
    else informative.push(gate);
  }
  return { mandatory, informative };
}

export function mandatoryGatesPassed(gates: GateResult[]): boolean {
  return gates.filter((gate) => gate.kind === "mandatory").every((gate) => gate.status !== "fail");
}

export function overallGatesPassed(gates: GateResult[]): boolean {
  return mandatoryGatesPassed(gates);
}

// ---------------------------------------------------------------------------
// Isolamento de ambiente
// ---------------------------------------------------------------------------

export function isMemoryPluginSpecifier(spec: string): boolean {
  const lower = spec.toLowerCase();
  return lower.includes("memoria") || lower.includes("memd");
}

export function isMemdRelatedEnvKey(key: string): boolean {
  return /^(MEMD_|MEMORIA_)/i.test(key);
}

export function envReferencesGlobalMemd(value: string | undefined | null, homeDir: string = homedir()): boolean {
  if (!value) return false;
  const homeMemd = join(homeDir, ".memd");
  return value.includes(homeMemd) || value.includes("~/.memd") || value.includes("~/.memoria");
}

export interface IsolatedEnvResult {
  env: Record<string, string>;
  removedKeys: string[];
  memdHome: string;
  xdgConfigHome: string;
  xdgCacheHome: string;
  xdgStateHome: string;
}

export function buildIsolatedEnv(input: {
  baseEnv: Record<string, string | undefined>;
  root: string;
  memoryEnabled: boolean;
  homeDir?: string;
  extra?: Record<string, string>;
}): IsolatedEnvResult {
  const homeDir = input.homeDir ?? homedir();
  const env: Record<string, string> = {};
  const removedKeys: string[] = [];
  for (const [key, value] of Object.entries(input.baseEnv)) {
    if (value === undefined) continue;
    if (isMemdRelatedEnvKey(key) || envReferencesGlobalMemd(value, homeDir)) {
      removedKeys.push(key);
      continue;
    }
    if (key === "BUN_BE_BUN") {
      removedKeys.push(key);
      continue;
    }
    env[key] = value;
  }
  const xdgConfigHome = join(input.root, "xdg-config");
  const xdgCacheHome = join(input.root, "xdg-cache");
  const xdgStateHome = join(input.root, "xdg-state");
  const memdHome = join(input.root, "memd");
  env.XDG_CONFIG_HOME = xdgConfigHome;
  env.XDG_CACHE_HOME = xdgCacheHome;
  env.XDG_STATE_HOME = xdgStateHome;
  env.MEMD_HOME = memdHome;
  env.MEMORIA_ENABLED = input.memoryEnabled ? "true" : "false";
  if (input.extra) Object.assign(env, input.extra);
  return { env, removedKeys, memdHome, xdgConfigHome, xdgCacheHome, xdgStateHome };
}

export function isPathInside(child: string | undefined | null, parent: string): boolean {
  if (!child) return false;
  const childResolved = resolve(child);
  const parentResolved = resolve(parent);
  return childResolved === parentResolved || childResolved.startsWith(`${parentResolved}${sep}`);
}

export interface IsolationReport {
  memoryEnabled: boolean;
  memdHome: string;
  xdgConfigHome: string;
  xdgCacheHome: string;
  xdgStateHome: string;
  pluginPolicy: string;
  removedEnvKeys: string[];
  checks: Record<string, boolean>;
  passed: boolean;
}

export function buildIsolationReport(input: {
  root: string;
  env: Record<string, string>;
  memoryEnabled: boolean;
  memoryPluginIncluded: boolean;
  globalMemoryPluginsRemoved: number;
  removedEnvKeys?: string[];
  homeDir?: string;
}): IsolationReport {
  const homeDir = input.homeDir ?? homedir();
  const env = input.env;
  const memdHome = env.MEMD_HOME ?? "";
  const checks: Record<string, boolean> = {
    xdgConfigUnderRoot: isPathInside(env.XDG_CONFIG_HOME, input.root),
    xdgCacheUnderRoot: isPathInside(env.XDG_CACHE_HOME, input.root),
    xdgStateUnderRoot: isPathInside(env.XDG_STATE_HOME, input.root),
    memdHomeUnderRoot: isPathInside(memdHome, input.root),
    memoriaEnabledMatches: env.MEMORIA_ENABLED === (input.memoryEnabled ? "true" : "false"),
    noInheritedGlobalMemdPaths:
      !Object.entries(env).some(([key, value]) => isMemdRelatedEnvKey(key) && envReferencesGlobalMemd(value, homeDir)) &&
      !Object.values(env).some((value) => envReferencesGlobalMemd(value, homeDir)),
    memoryPluginPolicyMatches: input.memoryPluginIncluded === input.memoryEnabled,
  };
  const pluginPolicy = input.memoryEnabled
    ? `plugin/memd local incluído; ${input.globalMemoryPluginsRemoved} plugin(s) global(is) de memória filtrados`
    : `plugin de memória removido/ignorado; ${input.globalMemoryPluginsRemoved} plugin(s) global(is) de memória filtrados`;
  return {
    memoryEnabled: input.memoryEnabled,
    memdHome,
    xdgConfigHome: env.XDG_CONFIG_HOME ?? "",
    xdgCacheHome: env.XDG_CACHE_HOME ?? "",
    xdgStateHome: env.XDG_STATE_HOME ?? "",
    pluginPolicy,
    removedEnvKeys: input.removedEnvKeys ?? [],
    checks,
    passed: Object.values(checks).every(Boolean),
  };
}
