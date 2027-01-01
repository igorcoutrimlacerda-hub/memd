/**
 * A15 — E5: runner live gateado (dry-run por padrão, sem rede/LLM).
 *
 * Planeja de forma determinística os runs/custo/isolamento/orçamento do
 * estágio live do protocolo A15 (`docs/PROTOCOLO-A15.md`) e aplica os
 * portões de recusa antes de qualquer spawn/rede:
 *  - B6 (UCE/UMAC) é N/A e recusado (`b6_not_feasible`);
 *  - `--live` com modelo pago exige `--max-cost-usd > 0` (`max_cost_usd_required`);
 *  - `--live` exige autorização explícita `--authorized` (`authorization_required`);
 *  - `--live` autorizado com modelo/teto válidos ainda NÃO executa nada nesta
 *    etapa: retorna `live:true`, `executed:false`, `status:"ready_not_executed"`.
 *
 * Nenhuma chamada de rede/LLM é feita. O relatório é determinístico (sem
 * timestamps, IDs aleatórios ou caminhos temporários) e `bench/results/a15-live.json`
 * só é escrito com `--out-report=<path>` explícito.
 *
 * Uso: bun bench/a15-live.ts [--json] [--out-report=<path>] [--live] [--authorized]
 *      [--model=<name>] [--groups=<csv>] [--tasks=<csv>] [--repetitions=<n>]
 *      [--seed=<n>] [--order=rotate] [--max-cost-usd=<n>]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { modelIsFree } from "./ab-harness-lib.ts";

export const A15_LIVE_BENCHMARK = "a15-live" as const;
export const A15_LIVE_VERSION = "0.5.0";
export const A15_LIVE_DEFAULT_MODEL = "deepseek/deepseek-flash";
export const A15_LIVE_HYPOTHESES = ["H01", "H02", "H03", "H04", "H05"] as const;
export const A15_LIVE_GROUP_IDS = ["B0", "B1", "B2", "B3", "B4", "B5"] as const;
export const A15_LIVE_GROUPS_NA = ["B6"] as const;
export const A15_LIVE_DEFAULT_TASKS = ["E001", "E002"] as const;
export const A15_LIVE_TIMEOUT_MS = 240_000;
export const A15_LIVE_BUDGET_EPSILON = 1e-9;

/** Tetos e reserva por run do protocolo A15 (§9). */
export const A15_LIVE_BUDGET = {
  smokeUsd: 0.25,
  exploratoryUsd: 2.0,
  decisionUsd: 5.0,
  reservePerRunUsd: 0.05,
} as const;

/** Estimativas de custo por run e por etapa do protocolo A15 (§9). */
export const A15_LIVE_COST_ESTIMATE = {
  perRun: { minUsd: 0.003, maxUsd: 0.02 },
  smoke: { minUsd: 0.012, maxUsd: 0.08 },
  exploratory: { minUsd: 0.198, maxUsd: 1.32 },
  decision: { minUsd: 0.33, maxUsd: 2.2 },
} as const;

/** Planejamento base do protocolo (2 tarefas × 6 braços; n=3 exploratório, n=5 decisão). */
export const A15_LIVE_PROTOCOL_PLANNED_RUNS = {
  smoke: 6,
  exploratory: 66,
  decision: 110,
} as const;

export interface A15LiveGroup {
  id: string;
  name: string;
  configuration: string;
  feasible: "full" | "partial";
  reason: string;
}

const GROUP_DEFS: A15LiveGroup[] = [
  {
    id: "B0",
    name: "LLM em 1 chamada",
    configuration: "LLM em 1 chamada, sem agente iterativo, sem ferramentas e sem memória persistente.",
    feasible: "full",
    reason: "Piso de referência; viável no estágio live.",
  },
  {
    id: "B1",
    name: "Agente iterativo com histórico",
    configuration: "Agente iterativo com histórico da sessão e ferramentas do loop, sem memória persistente.",
    feasible: "full",
    reason: "Referência de agente com contexto de sessão; viável no estágio live.",
  },
  {
    id: "B2",
    name: "B1 + memória persistente bruta",
    configuration: "B1 + notas/estado persistidos sem curadoria nem extração estruturada.",
    feasible: "full",
    reason: "Persistência simples entre sessões; viável no estágio live.",
  },
  {
    id: "B3",
    name: "B2 + Memory Agent e Whiteboard",
    configuration: "B2 + extração determinística/verificada + whiteboard (aproximação do Memory Agent).",
    feasible: "partial",
    reason: "Não há Memory Agent autônomo; extração determinística/verificada e whiteboard estruturado.",
  },
  {
    id: "B4",
    name: "B3 + Focus Agent e estado externo",
    configuration: "B3 + foco determinístico por consulta/orçamento + estado externo (aproximação do Focus Agent).",
    feasible: "partial",
    reason: "Foco determinístico; sem RECOVER/rota de suspensão e apply UAO não autentica evidência.",
  },
  {
    id: "B5",
    name: "UAS + Memory + Focus completos (reduzido)",
    configuration: "B4 + componentes UAS/Memory/Focus montados manualmente (aproximação reduzida).",
    feasible: "partial",
    reason: "Componentes montados manualmente; não é o UAS pleno nem executor autônomo.",
  },
];

const KNOWN_GAPS: string[] = [
  "RECOVER não é emitido nesta fase.",
  "Não há rota de suspensão de foco.",
  "ADAPT não grava estratégias.",
  "apply UAO não autentica evidência contra tool_evidence/git/verifyStepAcceptance.",
  "SV11–SV14 não verificados nesta fase.",
  "oráculo finito: critérios ocultos são um oráculo determinístico de casos finitos, não avaliação abrangente de qualidade/arquitetura.",
  "B3–B5 são parciais/reduzidos; B6 (UCE/UMAC) é N/A.",
  "Seed controla apenas ordem/repetição; o LLM não é determinístico no estágio live.",
];

const LIMITATIONS: string[] = [
  "Dry-run/planejamento valida desenho, custo e isolamento; não mede benefício cognitivo e não faz alegação de ganho.",
  "Execução live real está fora do escopo desta etapa; nenhuma rede/LLM é chamada.",
  "B3–B5 são aproximações parciais/reduzidas; B6/UMAC é N/A e recusado explicitamente.",
  "B6 não participa de runs nem de comparações numéricas.",
  "Resultados live exigem autorização explícita, modelo/teto/escopo definidos e revisão antes de versionar.",
];

export interface A15LiveGate {
  id: string;
  description: string;
  passed: boolean;
  detail: string;
}

export interface A15IsolationPlanInput {
  rootPattern?: string;
  runIds?: readonly string[];
}

export interface A15IsolationRunPlan {
  runId: string;
  root: string;
  env: {
    MEMD_HOME: string;
    XDG_CONFIG_HOME: string;
    XDG_CACHE_HOME: string;
    XDG_STATE_HOME: string;
  };
  dbPath: string;
  projectDir: string;
}

export interface A15IsolationPlan {
  perRun: true;
  uniquePerRun: true;
  rootPattern: string;
  env: {
    MEMD_HOME: string;
    XDG_CONFIG_HOME: string;
    XDG_CACHE_HOME: string;
    XDG_STATE_HOME: string;
  };
  dbPath: string;
  projectDir: string;
  cleanupAfterRun: true;
  inheritsUserGlobalState: false;
  touchesUserHome: false;
  checks: {
    uniqueDirectoryPerRun: true;
    memdHomeUnderRunRoot: true;
    xdgUnderRunRoot: true;
    dbUnderRunRoot: true;
    projectUnderRunRoot: true;
    noUserGlobalState: true;
  };
  rules: string[];
  runs?: A15IsolationRunPlan[];
}

/**
 * Plano de isolamento por run: cada run recebe diretório temporário próprio
 * para MEMD_HOME/XDG/DB/projeto, removido ao final. Nunca usa o estado global
 * do usuário (não referencia nem herda o diretório global do usuário).
 */
export function buildIsolationPlan(input: A15IsolationPlanInput = {}): A15IsolationPlan {
  const rootPattern = input.rootPattern ?? "<A15_RUN_ROOT>/<stage>/<runId>";
  const env = {
    MEMD_HOME: `${rootPattern}/memd`,
    XDG_CONFIG_HOME: `${rootPattern}/xdg-config`,
    XDG_CACHE_HOME: `${rootPattern}/xdg-cache`,
    XDG_STATE_HOME: `${rootPattern}/xdg-state`,
  };
  const plan: A15IsolationPlan = {
    perRun: true,
    uniquePerRun: true,
    rootPattern,
    env,
    dbPath: `${rootPattern}/memd-a15.db`,
    projectDir: `${rootPattern}/projeto`,
    cleanupAfterRun: true,
    inheritsUserGlobalState: false,
    touchesUserHome: false,
    checks: {
      uniqueDirectoryPerRun: true,
      memdHomeUnderRunRoot: true,
      xdgUnderRunRoot: true,
      dbUnderRunRoot: true,
      projectUnderRunRoot: true,
      noUserGlobalState: true,
    },
    rules: [
      "Cada run usa diretório temporário próprio para MEMD_HOME, XDG_* , DB e projeto.",
      "Diretórios do run são removidos ao final (cleanupAfterRun=true).",
      "Nenhum estado global do usuário é herdado ou tocado.",
    ],
  };
  if (input.runIds && input.runIds.length > 0) {
    plan.runs = input.runIds.map((runId) => {
      const root = `${rootPattern.replace("<runId>", runId)}`;
      return {
        runId,
        root,
        env: {
          MEMD_HOME: `${root}/memd`,
          XDG_CONFIG_HOME: `${root}/xdg-config`,
          XDG_CACHE_HOME: `${root}/xdg-cache`,
          XDG_STATE_HOME: `${root}/xdg-state`,
        },
        dbPath: `${root}/memd-a15.db`,
        projectDir: `${root}/projeto`,
      };
    });
  }
  return plan;
}

export interface A15LiveAbortPolicy {
  reservePerRunUsd: number;
  freeModelReserveUsd: number;
  maxCostUsdRequiredForPaidLive: true;
  abortBeforeRun: string;
  abortProjected: string;
  onExceed: string;
  timeoutMs: number;
  onTimeout: string;
  onError: string;
  epsilonUsd: number;
}

export function buildAbortPolicy(): A15LiveAbortPolicy {
  return {
    reservePerRunUsd: A15_LIVE_BUDGET.reservePerRunUsd,
    freeModelReserveUsd: 0,
    maxCostUsdRequiredForPaidLive: true,
    abortBeforeRun: "spentUsd + reservePerRunUsd > maxCostUsd",
    abortProjected: "spentUsd + reservePerRunUsd + nextRunEstimateUsd > maxCostUsd",
    onExceed: "abortar e marcar budgetAborted=true",
    timeoutMs: A15_LIVE_TIMEOUT_MS,
    onTimeout: "abortar e registrar timeout (240 s)",
    onError: "abortar e registrar erro",
    epsilonUsd: A15_LIVE_BUDGET_EPSILON,
  };
}

export interface A15LiveOptions {
  live?: boolean;
  authorized?: boolean;
  model?: string;
  groups?: string | readonly string[];
  tasks?: string | readonly string[];
  repetitions?: number;
  seed?: number;
  order?: string;
  maxCostUsd?: number;
  json?: boolean;
  outReport?: string;
}

export interface LiveValidationResult {
  ok: boolean;
  code?: string;
  error?: string;
  live: boolean;
  authorized: boolean;
  paidModelRequiresCap: boolean;
  model: string;
  groups: string[];
  tasks: string[];
  repetitions?: number;
  seed: number;
  order: string;
  maxCostUsd?: number;
}

function normalizeList(
  value: string | readonly string[] | undefined,
  defaultList: readonly string[],
  transform: (item: string) => string,
): string[] {
  if (value === undefined) return [...defaultList];
  const raw = typeof value === "string" ? value.split(",") : [...value];
  const normalized = raw.map((item) => transform(item.trim())).filter((item) => item.length > 0);
  return normalized.length > 0 ? normalized : [];
}

function normalizeGroups(raw: string | readonly string[] | undefined): string[] {
  if (raw === undefined) return [...A15_LIVE_GROUP_IDS];
  const rawItems = typeof raw === "string" ? raw.split(",") : [...raw];
  const normalized = rawItems.map((item) => item.trim().toUpperCase()).filter((item) => item.length > 0);
  return normalized;
}

function normalizeTasks(raw: string | readonly string[] | undefined): string[] {
  if (raw === undefined) return [...A15_LIVE_DEFAULT_TASKS];
  return normalizeList(raw, A15_LIVE_DEFAULT_TASKS, (item) => item.toUpperCase());
}

/**
 * Valida a requisição antes de qualquer spawn/rede. Recusa:
 *  - grupos com B6 → `b6_not_feasible`;
 *  - grupos inválidos → `invalid_groups`;
 *  - `--live` com modelo pago sem `--max-cost-usd > 0` → `max_cost_usd_required`;
 *  - `--live` sem `--authorized` → `authorization_required`.
 */
export function validateLiveRequest(options: A15LiveOptions = {}): LiveValidationResult {
  const live = options.live === true;
  const authorized = options.authorized === true;
  const model = (options.model ?? A15_LIVE_DEFAULT_MODEL).trim() || A15_LIVE_DEFAULT_MODEL;
  const freeModel = modelIsFree(model);
  const paidModelRequiresCap = !freeModel;

  const seed = options.seed === undefined ? 0 : options.seed;
  const order = options.order === undefined ? "rotate" : options.order;
  const repetitions = options.repetitions;

  const groups = normalizeGroups(options.groups);
  const tasks = normalizeTasks(options.tasks);

  const base = {
    live,
    authorized,
    paidModelRequiresCap,
    model,
    groups,
    tasks,
    seed,
    order,
    ...(repetitions === undefined ? {} : { repetitions }),
    ...(options.maxCostUsd === undefined ? {} : { maxCostUsd: options.maxCostUsd }),
  };

  // 1) B6 nunca é viável nesta fase (dry-run ou live).
  if (groups.some((group) => group === "B6")) {
    return {
      ...base,
      ok: false,
      code: "b6_not_feasible",
      error:
        "grupo B6 (multiagente UCE/UMAC) não é viável nesta fase (N/A) e não pode ser executado/planejado; remova B6 de --groups.",
    };
  }
  if (groups.length === 0) {
    return {
      ...base,
      ok: false,
      code: "invalid_groups",
      error: `--groups vazio ou inválido; use subconjunto de ${A15_LIVE_GROUP_IDS.join(",")}.`,
    };
  }
  const validGroupSet = new Set<string>(A15_LIVE_GROUP_IDS);
  const invalidGroups = groups.filter((group) => !validGroupSet.has(group));
  if (invalidGroups.length > 0) {
    return {
      ...base,
      ok: false,
      code: "invalid_groups",
      error: `--groups contém grupo inválido: ${invalidGroups.join(",")} (use ${A15_LIVE_GROUP_IDS.join(",")}; B6 é N/A).`,
    };
  }

  if (tasks.length === 0) {
    return {
      ...base,
      ok: false,
      code: "invalid_tasks",
      error: "--tasks vazio ou inválido.",
    };
  }

  // 2) Validações numéricas/ordem.
  if (options.maxCostUsd !== undefined) {
    const max = options.maxCostUsd;
    const maxValid = typeof max === "number" && Number.isFinite(max) && max >= 0;
    if (!maxValid) {
      if (live && paidModelRequiresCap) {
        return {
          ...base,
          ok: false,
          code: "max_cost_usd_required",
          error: `modelo pago "${model}" exige --max-cost-usd > 0 para --live (recebido inválido).`,
        };
      }
      return {
        ...base,
        ok: false,
        code: "invalid_max_cost_usd",
        error: "--max-cost-usd inválido; use número >= 0.",
      };
    }
  }
  if (repetitions !== undefined && (!Number.isInteger(repetitions) || repetitions < 1)) {
    return {
      ...base,
      ok: false,
      code: "invalid_repetitions",
      error: "--repetitions inválido; use inteiro >= 1.",
    };
  }
  if (!Number.isInteger(seed) || seed < 0) {
    return {
      ...base,
      ok: false,
      code: "invalid_seed",
      error: "--seed inválido; use inteiro >= 0.",
    };
  }
  if (order !== "rotate") {
    return {
      ...base,
      ok: false,
      code: "invalid_order",
      error: `--order não suportado: ${order} (use rotate).`,
    };
  }

  if (live) {
    // 3) Modelo pago exige teto explícito > 0 antes de qualquer spawn/rede.
    if (paidModelRequiresCap) {
      const max = options.maxCostUsd;
      if (typeof max !== "number" || !Number.isFinite(max) || max <= 0) {
        return {
          ...base,
          ok: false,
          code: "max_cost_usd_required",
          error: `modelo pago "${model}" exige --max-cost-usd > 0 para --live (use modelo com "free" ou defina teto explícito).`,
        };
      }
    }
    // 4) Autorização explícita obrigatória para qualquer modelo em --live.
    if (!authorized) {
      return {
        ...base,
        ok: false,
        code: "authorization_required",
        error: `--live exige autorização explícita (--authorized) informando modelo, teto e escopo; modelo="${model}".`,
      };
    }
  }

  return { ...base, ok: true };
}

export interface DecideBudgetAbortInput {
  spentUsd?: number;
  maxCostUsd?: number | null;
  reservePerRunUsd?: number;
  nextRunEstimateUsd?: number;
}

export interface BudgetAbortDecision {
  abort: boolean;
  reason?: string;
  projectedUsd: number;
  remainingUsd: number | null;
}

function nonNegativeFinite(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function roundUsd(value: number): number {
  return Number(value.toFixed(6));
}

/**
 * Decide aborto por orçamento sem nunca produzir valores negativos/inválidos:
 * aborta quando `spentUsd + reservePerRunUsd + nextRunEstimateUsd > maxCostUsd`
 * (ou `spentUsd + reservePerRunUsd > maxCostUsd`). Entradas negativas/não finitas
 * são saneadas para 0; teto não finito/negativo aborta com motivo `invalid_max_cost_usd`.
 * Teto 0 só aborta se houver custo projetado > 0.
 */
export function decideBudgetAbort(input: DecideBudgetAbortInput = {}): BudgetAbortDecision {
  const spent = nonNegativeFinite(input.spentUsd);
  const reserve = nonNegativeFinite(input.reservePerRunUsd);
  const next = nonNegativeFinite(input.nextRunEstimateUsd);
  const projectedUsd = roundUsd(spent + reserve + next);
  const cap = input.maxCostUsd;

  if (typeof cap !== "number" || !Number.isFinite(cap) || cap < 0) {
    return {
      abort: true,
      reason: "invalid_max_cost_usd",
      projectedUsd,
      remainingUsd: 0,
    };
  }

  const remainingUsd = Math.max(0, roundUsd(cap - spent - reserve));
  const epsilon = A15_LIVE_BUDGET_EPSILON;
  if (spent + reserve > cap + epsilon) {
    return {
      abort: true,
      reason: "spent_plus_reserve_exceeds_max_cost",
      projectedUsd,
      remainingUsd,
    };
  }
  if (spent + reserve + next > cap + epsilon) {
    return {
      abort: true,
      reason: "spent_plus_reserve_plus_next_exceeds_max_cost",
      projectedUsd,
      remainingUsd,
    };
  }
  return { abort: false, projectedUsd, remainingUsd };
}

export interface A15LiveReport {
  benchmark: "a15-live";
  version: string;
  ok: boolean;
  status: "dry_run" | "ready_not_executed" | "refused";
  code?: string;
  error?: string;
  deterministic: true;
  live: boolean;
  executed: false;
  llm: false;
  authorizationRequired: boolean;
  authorized: boolean;
  hypotheses: string[];
  config: {
    model: string;
    modelFree: boolean;
    groups: string[];
    groupsNA: string[];
    tasks: string[];
    repetitions: { smoke: number; exploratory: number; decision: number };
    requestedRepetitions: number | null;
    seed: number;
    order: string;
    maxCostUsd: number | null;
    live: boolean;
    authorized: boolean;
  };
  plannedRuns: { smoke: number; exploratory: number; decision: number };
  budget: {
    smokeUsd: number;
    exploratoryUsd: number;
    decisionUsd: number;
    reservePerRunUsd: number;
  };
  costEstimateUsd: {
    perRun: { minUsd: number; maxUsd: number };
    smoke: { minUsd: number; maxUsd: number };
    exploratory: { minUsd: number; maxUsd: number };
    decision: { minUsd: number; maxUsd: number };
  };
  groups: A15LiveGroup[];
  groupsNA: string[];
  isolatedEnvPlan: A15IsolationPlan;
  abortPolicy: A15LiveAbortPolicy;
  protocol: {
    name: "A15";
    version: string;
    hypotheses: string[];
    repetitions: { smoke: number; exploratory: number; decision: number };
    order: string;
    seed: number;
    tasks: string[];
    groups: string[];
    groupsNA: string[];
    model: string;
    timeoutMs: number;
    rules: string[];
  };
  gates: A15LiveGate[];
  summary: { passed: number; total: number; ok: boolean };
  knownGaps: string[];
  limitations: string[];
  deferredReason?: string;
}

function computePlannedRuns(groups: readonly string[], tasks: readonly string[]): {
  smoke: number;
  exploratory: number;
  decision: number;
} {
  const baseGroups = A15_LIVE_GROUP_IDS.length;
  const baseTasks = A15_LIVE_DEFAULT_TASKS.length;
  const scale = (Math.max(1, groups.length) * Math.max(1, tasks.length)) / (baseGroups * baseTasks);
  return {
    smoke: Math.max(1, Math.round(A15_LIVE_PROTOCOL_PLANNED_RUNS.smoke * scale)),
    exploratory: Math.max(1, Math.round(A15_LIVE_PROTOCOL_PLANNED_RUNS.exploratory * scale)),
    decision: Math.max(1, Math.round(A15_LIVE_PROTOCOL_PLANNED_RUNS.decision * scale)),
  };
}

function buildSuccessGates(input: {
  live: boolean;
  executed: false;
  llm: false;
  deterministic: true;
  authorizationRequired: boolean;
  authorized: boolean;
  modelFree: boolean;
  maxCostUsd: number | null;
  groups: readonly A15LiveGroup[];
  groupsNA: readonly string[];
  plannedRuns: { smoke: number; exploratory: number; decision: number };
  budget: typeof A15_LIVE_BUDGET;
  costEstimateUsd: typeof A15_LIVE_COST_ESTIMATE;
  isolation: A15IsolationPlan;
  abortPolicy: A15LiveAbortPolicy;
  knownGaps: readonly string[];
  limitations: readonly string[];
  hypotheses: readonly string[];
  status: A15LiveReport["status"];
}): A15LiveGate[] {
  const gates: A15LiveGate[] = [];
  const add = (id: string, description: string, passed: boolean, detail: string): void => {
    gates.push({ id, description, passed, detail });
  };

  if (!input.live) {
    add(
      "dry_run_default",
      "Dry-run é o padrão: live=false, executed=false, llm=false, deterministic=true e authorizationRequired=true",
      input.live === false &&
        input.executed === false &&
        input.llm === false &&
        input.deterministic === true &&
        input.authorizationRequired === true &&
        input.status === "dry_run",
      `live=${input.live} executed=${input.executed} llm=${input.llm} deterministic=${input.deterministic} authorizationRequired=${input.authorizationRequired}`,
    );
  } else {
    const paidCapOk = input.modelFree || (input.maxCostUsd !== null && input.maxCostUsd > 0);
    add(
      "authorized_live_ready_not_executed",
      "--live autorizado com modelo/teto válidos retorna ready_not_executed sem rede/LLM (executed=false)",
      input.live === true &&
        input.status === "ready_not_executed" &&
        input.executed === false &&
        input.llm === false &&
        input.authorizationRequired === false &&
        input.authorized === true &&
        paidCapOk,
      `live=${input.live} status=${input.status} executed=${input.executed} authorizationRequired=${input.authorizationRequired} authorized=${input.authorized} paidCapOk=${paidCapOk}`,
    );
  }

  add(
    "hypotheses_registered",
    "Hipóteses H01–H05 registradas",
    input.hypotheses.length === 5 &&
      ["H01", "H02", "H03", "H04", "H05"].every((id) => input.hypotheses.includes(id)),
    `hypotheses=${input.hypotheses.join(",")}`,
  );

  const planned = input.plannedRuns;
  const plannedOk =
    planned.smoke > 0 &&
    planned.exploratory > 0 &&
    planned.decision > 0 &&
    planned.exploratory >= planned.smoke &&
    planned.decision >= planned.exploratory;
  add(
    "planned_runs_derived",
    "Planejamento positivo derivado do protocolo (smoke ~6, exploratório ~66, decisão ~110 no default)",
    plannedOk,
    `smoke=${planned.smoke} exploratory=${planned.exploratory} decision=${planned.decision}`,
  );

  const budget = input.budget;
  const budgetOk =
    budget.smokeUsd === 0.25 &&
    budget.exploratoryUsd === 2.0 &&
    budget.decisionUsd === 5.0 &&
    budget.reservePerRunUsd === 0.05;
  add(
    "budget_protocol_limits",
    "Tetos do protocolo: smoke US$0,25; principal US$2,00; n=5 US$5,00; reserva US$0,05/run",
    budgetOk,
    `smokeUsd=${budget.smokeUsd} exploratoryUsd=${budget.exploratoryUsd} decisionUsd=${budget.decisionUsd} reservePerRunUsd=${budget.reservePerRunUsd}`,
  );

  const est = input.costEstimateUsd;
  const estimateOk =
    est.perRun.minUsd === 0.003 &&
    est.perRun.maxUsd === 0.02 &&
    est.smoke.minUsd === 0.012 &&
    est.smoke.maxUsd === 0.08 &&
    est.exploratory.minUsd === 0.198 &&
    est.exploratory.maxUsd === 1.32 &&
    est.decision.minUsd === 0.33 &&
    est.decision.maxUsd === 2.2 &&
    est.perRun.minUsd > 0 &&
    est.perRun.maxUsd >= est.perRun.minUsd;
  add(
    "cost_estimate_protocol",
    "Faixa de custo estimada por run (0,003–0,02) e por etapa conforme protocolo",
    estimateOk,
    `perRun=${est.perRun.minUsd}-${est.perRun.maxUsd} smoke=${est.smoke.minUsd}-${est.smoke.maxUsd} exploratory=${est.exploratory.minUsd}-${est.exploratory.maxUsd} decision=${est.decision.minUsd}-${est.decision.maxUsd}`,
  );

  const groupIds = input.groups.map((group) => group.id);
  const canonicalSubset: string[] = A15_LIVE_GROUP_IDS.filter((id) => groupIds.includes(id));
  const groupsOk =
    groupIds.length > 0 &&
    groupIds.length <= A15_LIVE_GROUP_IDS.length &&
    groupIds.every((id, index) => id === canonicalSubset[index]) &&
    input.groups.every(
      (group) =>
        (A15_LIVE_GROUP_IDS as readonly string[]).includes(group.id) &&
        group.reason.trim().length > 0 &&
        group.configuration.trim().length > 0,
    );
  add(
    "groups_b0_b5_valid",
    "Grupos planejados são subconjunto válido de B0–B5 (com viabilidade e motivo), sem B6",
    groupsOk,
    `groups=${groupIds.join(",")}`,
  );

  add(
    "b6_not_feasible",
    "B6 (UCE/UMAC) é N/A e fica fora dos grupos executáveis (groupsNA)",
    input.groupsNA.includes("B6") && !groupIds.includes("B6"),
    `groupsNA=${input.groupsNA.join(",")} b6InGroups=${groupIds.includes("B6")}`,
  );

  const iso = input.isolation;
  const isoOk =
    iso.perRun === true &&
    iso.uniquePerRun === true &&
    iso.cleanupAfterRun === true &&
    iso.inheritsUserGlobalState === false &&
    iso.touchesUserHome === false &&
    iso.env.MEMD_HOME.includes("<runId>") &&
    iso.env.XDG_CONFIG_HOME.includes("<runId>") &&
    iso.env.XDG_CACHE_HOME.includes("<runId>") &&
    iso.env.XDG_STATE_HOME.includes("<runId>") &&
    iso.dbPath.includes("<runId>") &&
    iso.projectDir.includes("<runId>") &&
    Object.values(iso.checks).every(Boolean);
  add(
    "isolation_plan_per_run",
    "Plano de isolamento por run: MEMD_HOME/XDG/DB/projeto em diretório próprio, sem herdar estado global do usuário",
    isoOk,
    `perRun=${iso.perRun} uniquePerRun=${iso.uniquePerRun} cleanup=${iso.cleanupAfterRun} inheritsGlobal=${iso.inheritsUserGlobalState}`,
  );

  const abort = input.abortPolicy;
  const abortOk =
    abort.reservePerRunUsd === 0.05 &&
    abort.timeoutMs === 240_000 &&
    abort.maxCostUsdRequiredForPaidLive === true &&
    abort.abortBeforeRun.includes("reservePerRunUsd") &&
    abort.abortProjected.includes("nextRunEstimateUsd") &&
    abort.abortProjected.includes("> maxCostUsd");
  add(
    "abort_policy_protocol",
    "Política de aborto: reserva US$0,05/run, spent+reserve+next > teto, timeout 240 s e aborto em erro",
    abortOk,
    `reserve=${abort.reservePerRunUsd} timeoutMs=${abort.timeoutMs} formula="${abort.abortProjected}"`,
  );

  const gapsText = input.knownGaps.join("\n");
  const gapTerms = ["RECOVER", "suspensão", "ADAPT", "tool_evidence", "verifyStepAcceptance", "SV11", "oráculo", "B6"];
  const missingGaps = gapTerms.filter((term) => !gapsText.includes(term));
  add(
    "known_gaps_documented",
    "Lacunas conhecidas registradas (RECOVER, suspensão, ADAPT, autenticidade UAO, SV11–SV14, oráculo finito, B6 N/A)",
    input.knownGaps.length > 0 && missingGaps.length === 0,
    `gaps=${input.knownGaps.length} missing=${missingGaps.length}`,
  );

  const limText = input.limitations.join("\n");
  const limOk =
    input.limitations.length > 0 &&
    limText.includes("não mede benefício") &&
    limText.includes("fora do escopo") &&
    limText.includes("B6") &&
    limText.includes("autorização");
  add(
    "limitations_documented",
    "Limitações declaradas: dry-run não mede benefício, live fora do escopo, B6 N/A e revisão antes de versionar",
    limOk,
    `limitations=${input.limitations.length}`,
  );

  return gates;
}

/**
 * Planeja o runner live sem executar nada (sem rede/LLM/fs) e aplica os
 * portões de recusa. Em dry-run (padrão) retorna `live:false`, `executed:false`,
 * `authorizationRequired:true`. Em `--live` autorizado + válido retorna
 * `live:true`, `executed:false`, `status:"ready_not_executed"` (execução real
 * fora do escopo desta etapa).
 */
export function runA15Live(options: A15LiveOptions = {}): A15LiveReport {
  const validation = validateLiveRequest(options);
  const live = options.live === true;
  const authorized = options.authorized === true;
  const isolation = buildIsolationPlan();
  const abortPolicy = buildAbortPolicy();

  if (!validation.ok) {
    const code = validation.code ?? "refused";
    const error = validation.error ?? "requisição recusada";
    const gates: A15LiveGate[] = [
      {
        id: "request_valid",
        description: "Requisição válida (sem B6, modelo/teto/autorização conforme protocolo)",
        passed: false,
        detail: `code=${code}`,
      },
    ];
    return {
      benchmark: A15_LIVE_BENCHMARK,
      version: A15_LIVE_VERSION,
      ok: false,
      status: "refused",
      code,
      error,
      deterministic: true,
      live,
      executed: false,
      llm: false,
      authorizationRequired: !(live && authorized),
      authorized,
      hypotheses: [...A15_LIVE_HYPOTHESES],
      config: {
        model: validation.model,
        modelFree: modelIsFree(validation.model),
        groups: [...validation.groups],
        groupsNA: [...A15_LIVE_GROUPS_NA],
        tasks: [...validation.tasks],
        repetitions: { smoke: 1, exploratory: 3, decision: 5 },
        requestedRepetitions: validation.repetitions ?? null,
        seed: validation.seed,
        order: validation.order,
        maxCostUsd: validation.maxCostUsd ?? null,
        live,
        authorized,
      },
      plannedRuns: { smoke: 0, exploratory: 0, decision: 0 },
      budget: { ...A15_LIVE_BUDGET },
      costEstimateUsd: {
        perRun: { ...A15_LIVE_COST_ESTIMATE.perRun },
        smoke: { ...A15_LIVE_COST_ESTIMATE.smoke },
        exploratory: { ...A15_LIVE_COST_ESTIMATE.exploratory },
        decision: { ...A15_LIVE_COST_ESTIMATE.decision },
      },
      groups: [],
      groupsNA: [...A15_LIVE_GROUPS_NA],
      isolatedEnvPlan: isolation,
      abortPolicy,
      protocol: {
        name: "A15",
        version: A15_LIVE_VERSION,
        hypotheses: [...A15_LIVE_HYPOTHESES],
        repetitions: { smoke: 1, exploratory: 3, decision: 5 },
        order: validation.order,
        seed: validation.seed,
        tasks: [...validation.tasks],
        groups: [...validation.groups],
        groupsNA: [...A15_LIVE_GROUPS_NA],
        model: validation.model,
        timeoutMs: A15_LIVE_TIMEOUT_MS,
        rules: [
          "Dry-run é o padrão; nenhuma rede/LLM é chamada.",
          "B6 é N/A e recusado (b6_not_feasible).",
          "Modelo pago em --live exige --max-cost-usd > 0.",
          "--live exige --authorized explícito.",
          "Execução live real está fora do escopo desta etapa (ready_not_executed).",
        ],
      },
      gates,
      summary: { passed: 0, total: gates.length, ok: false },
      knownGaps: [...KNOWN_GAPS],
      limitations: [...LIMITATIONS],
    };
  }

  const selectedGroups = validation.groups;
  const groups: A15LiveGroup[] = GROUP_DEFS.filter((group) =>
    selectedGroups.includes(group.id),
  ).map((group) => ({ ...group }));
  const tasks = [...validation.tasks];
  const plannedRuns = computePlannedRuns(selectedGroups, tasks);
  const modelFree = modelIsFree(validation.model);
  const maxCostUsd = validation.maxCostUsd ?? null;
  const authorizationRequired = !live;
  const status: A15LiveReport["status"] = live ? "ready_not_executed" : "dry_run";
  const declaredAuthorized = live && authorized;

  const gates = buildSuccessGates({
    live,
    executed: false,
    llm: false,
    deterministic: true,
    authorizationRequired,
    authorized: declaredAuthorized,
    modelFree,
    maxCostUsd,
    groups,
    groupsNA: A15_LIVE_GROUPS_NA,
    plannedRuns,
    budget: A15_LIVE_BUDGET,
    costEstimateUsd: A15_LIVE_COST_ESTIMATE,
    isolation,
    abortPolicy,
    knownGaps: KNOWN_GAPS,
    limitations: LIMITATIONS,
    hypotheses: A15_LIVE_HYPOTHESES,
    status,
  });
  const passed = gates.filter((gate) => gate.passed).length;
  const total = gates.length;
  const summary = { passed, total, ok: passed === total };

  const report: A15LiveReport = {
    benchmark: A15_LIVE_BENCHMARK,
    version: A15_LIVE_VERSION,
    ok: summary.ok,
    status,
    deterministic: true,
    live,
    executed: false,
    llm: false,
    authorizationRequired,
    authorized: declaredAuthorized,
    hypotheses: [...A15_LIVE_HYPOTHESES],
    config: {
      model: validation.model,
      modelFree,
      groups: [...selectedGroups],
      groupsNA: [...A15_LIVE_GROUPS_NA],
      tasks,
      repetitions: { smoke: 1, exploratory: 3, decision: 5 },
      requestedRepetitions: validation.repetitions ?? null,
      seed: validation.seed,
      order: validation.order,
      maxCostUsd,
      live,
      authorized: declaredAuthorized,
    },
    plannedRuns,
    budget: { ...A15_LIVE_BUDGET },
    costEstimateUsd: {
      perRun: { ...A15_LIVE_COST_ESTIMATE.perRun },
      smoke: { ...A15_LIVE_COST_ESTIMATE.smoke },
      exploratory: { ...A15_LIVE_COST_ESTIMATE.exploratory },
      decision: { ...A15_LIVE_COST_ESTIMATE.decision },
    },
    groups,
    groupsNA: [...A15_LIVE_GROUPS_NA],
    isolatedEnvPlan: isolation,
    abortPolicy,
    protocol: {
      name: "A15",
      version: A15_LIVE_VERSION,
      hypotheses: [...A15_LIVE_HYPOTHESES],
      repetitions: { smoke: 1, exploratory: 3, decision: 5 },
      order: validation.order,
      seed: validation.seed,
      tasks,
      groups: [...selectedGroups],
      groupsNA: [...A15_LIVE_GROUPS_NA],
      model: validation.model,
      timeoutMs: A15_LIVE_TIMEOUT_MS,
      rules: [
        "Dry-run é o padrão; nenhuma rede/LLM é chamada.",
        "B6 é N/A e recusado (b6_not_feasible).",
        "Modelo pago em --live exige --max-cost-usd > 0.",
        "--live exige --authorized explícito.",
        "Execução live real está fora do escopo desta etapa (ready_not_executed).",
      ],
    },
    gates,
    summary,
    knownGaps: [...KNOWN_GAPS],
    limitations: [...LIMITATIONS],
  };
  if (live) {
    report.deferredReason =
      "Execução live real está fora do escopo desta etapa; nenhuma rede/LLM foi chamada (ready_not_executed).";
  }
  return report;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export class A15LiveCliError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "A15LiveCliError";
    this.code = code;
  }
}

export interface ParsedA15LiveCli {
  json: boolean;
  outReport?: string;
  options: A15LiveOptions;
}

const VALUE_FLAGS = new Set([
  "out-report",
  "model",
  "groups",
  "tasks",
  "repetitions",
  "seed",
  "order",
  "max-cost-usd",
]);

function parseNumberFlag(name: string, raw: string, code: string): number {
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(value)) {
    throw new A15LiveCliError(code, `--${name} inválido: ${raw}`);
  }
  return value;
}

export function parseA15LiveCli(argv: readonly string[]): ParsedA15LiveCli {
  let json = false;
  let live = false;
  let authorized = false;
  let outReport: string | undefined;
  let model: string | undefined;
  let groups: string | undefined;
  let tasks: string | undefined;
  let repetitions: number | undefined;
  let seed: number | undefined;
  let order: string | undefined;
  let maxCostUsd: number | undefined;

  const takeValue = (name: string, inline: string | undefined, index: number): [string, number] => {
    if (inline !== undefined) return [inline, index];
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new A15LiveCliError(`missing_value_${name.replace(/-/g, "_")}`, `--${name} exige valor`);
    }
    return [next, index + 1];
  };

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) {
      throw new A15LiveCliError("unexpected_argument", `argumento inesperado: ${arg}`);
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);

    if (name === "json") {
      if (inline !== undefined) throw new A15LiveCliError("invalid_flag", "--json não aceita valor");
      json = true;
      continue;
    }
    if (name === "live") {
      if (inline !== undefined) throw new A15LiveCliError("invalid_flag", "--live não aceita valor");
      live = true;
      continue;
    }
    if (name === "authorized") {
      if (inline !== undefined) throw new A15LiveCliError("invalid_flag", "--authorized não aceita valor");
      authorized = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) {
      throw new A15LiveCliError("unknown_flag", `flag desconhecida: --${name}`);
    }
    const [value, nextIndex] = takeValue(name, inline, index);
    index = nextIndex;

    switch (name) {
      case "out-report":
        if (value.trim() === "") throw new A15LiveCliError("invalid_out_report", "--out-report vazio");
        outReport = value;
        break;
      case "model":
        if (value.trim() === "") throw new A15LiveCliError("invalid_model", "--model vazio");
        model = value;
        break;
      case "groups":
        groups = value;
        break;
      case "tasks":
        tasks = value;
        break;
      case "repetitions":
        repetitions = parseNumberFlag("repetitions", value, "invalid_repetitions");
        break;
      case "seed":
        seed = parseNumberFlag("seed", value, "invalid_seed");
        break;
      case "order":
        order = value;
        break;
      case "max-cost-usd":
        maxCostUsd = parseNumberFlag("max-cost-usd", value, "invalid_max_cost_usd");
        break;
    }
  }

  const options: A15LiveOptions = {
    live,
    authorized,
    ...(model === undefined ? {} : { model }),
    ...(groups === undefined ? {} : { groups }),
    ...(tasks === undefined ? {} : { tasks }),
    ...(repetitions === undefined ? {} : { repetitions }),
    ...(seed === undefined ? {} : { seed }),
    ...(order === undefined ? {} : { order }),
    ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
    json,
    ...(outReport === undefined ? {} : { outReport }),
  };
  return outReport === undefined ? { json, options } : { json, outReport, options };
}

function writeLiveReport(path: string, report: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const jsonRequested = argv.includes("--json");
  try {
    const parsed = parseA15LiveCli(argv);
    const report = runA15Live(parsed.options);
    if (report.ok && report.summary.ok && parsed.outReport !== undefined) {
      writeLiveReport(parsed.outReport, report);
    }
    if (parsed.json) {
      console.log(JSON.stringify(report, null, 2));
    } else if (!report.ok) {
      console.error(`a15-live refused code=${report.code ?? "refused"} error=${report.error ?? ""}`);
    } else {
      const failed = report.gates.filter((gate) => !gate.passed).map((gate) => gate.id);
      console.log(
        `a15-live status=${report.status} live=${report.live} executed=${report.executed} ` +
          `authorizationRequired=${report.authorizationRequired} ` +
          `planned=smoke:${report.plannedRuns.smoke},exploratory:${report.plannedRuns.exploratory},decision:${report.plannedRuns.decision} ` +
          `passed=${report.summary.passed}/${report.summary.total} ok=${report.summary.ok}` +
          (failed.length > 0 ? ` failed=${failed.join(",")}` : ""),
      );
    }
    process.exitCode = report.ok && report.summary.ok ? 0 : 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof A15LiveCliError ? error.code : "cli_error";
    const refusal = {
      benchmark: A15_LIVE_BENCHMARK,
      version: A15_LIVE_VERSION,
      ok: false,
      status: "refused",
      code,
      error: message,
      deterministic: true,
      live: false,
      executed: false,
      llm: false,
      authorizationRequired: true,
    };
    if (jsonRequested) {
      console.log(JSON.stringify(refusal, null, 2));
    } else {
      console.error(`a15-live refused code=${code} error=${message}`);
    }
    process.exitCode = 1;
  }
}
