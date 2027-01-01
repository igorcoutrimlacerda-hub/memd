/**
 * Protocolo pré-registrado P2-06 A–E (ver docs/PROTOCOLO-P2-06.md).
 *
 * Grupos (todos com agente software-engineer + plugin/memd e atenção determinística):
 *   A — estado VAZIO (sem notas/plano/snapshot semeados): referência sem histórico.
 *   B — A + notas/restrições/preferências, plano ativo, checkpoint, foco suspenso e snapshot.
 *   C — B + estratégia validada semeada e injetável.
 *   D — C + fator neural ativo (shadow:false, RL desligado).
 *   E — D + RL por projeto ligado (estado isolado no memd temporário de cada run).
 *
 * Uso:
 *   bun bench/p2-06-opencode.ts [--json]                       # dry-run: só imprime o desenho
 *   bun bench/p2-06-opencode.ts --live [--groups=A,B,C] [--tasks=cart,ledger] \
 *     [--repetitions=N] [--order=rotate] [--max-cost-usd=...] [--json] [--out-report=arquivo.json]
 *
 * Modelo: P206_MODEL (default opencode/deepseek-v4.1-flash-free, custo zero).
 * Modelo pago exige --max-cost-usd>0; o harness aborta antes de iniciar um run que
 * ultrapassaria o teto usando o custo real acumulado + reserva de segurança.
 * Sem --live não há chamada de rede, CLI ou API.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { projectIdentity } from "../memd/src/util.ts";
import {
  buildIsolatedEnv,
  buildIsolationReport,
  type GateResult,
  type HarnessProtocol,
  type IsolationReport,
  type ParsedHarnessOptions,
  type PlannedRun,
  type SeedMatrixRow,
  type TokenTotals,
  type TokenUsage,
  MANDATORY_GATE_DEFINITIONS,
  INFORMATIVE_GATE_DEFINITIONS,
  TOKEN_METRIC_DEFINITIONS,
  buildRotationPlan,
  buildSeedMatrix,
  budgetDecision,
  classifyGateKind,
  computeTokenTotals,
  extractLineCostUsd,
  isMemoryPluginSpecifier,
  makeGate,
  makeNumericGate,
  mandatoryGatesPassed,
  meanStd,
  modelIsFree,
  parseHarnessOptions,
  positiveNumberFallback,
  resolveBudget,
  shouldAbortForBudget,
  splitGates,
  summarizePairedDeltas,
  validateLiveBudget,
} from "./ab-harness-lib.ts";

const ALL_GROUPS = ["A", "B", "C", "D", "E"] as const;
type Group = (typeof ALL_GROUPS)[number];
const ALL_TASK_IDS = ["cart", "ledger", "discount", "uncommitted", "resume", "sec03", "rag01"] as const;
type TaskID = (typeof ALL_TASK_IDS)[number];

/** Commit pinado do projeto real usado pelas tarefas `sec03` e `rag01`. */
export const REAL_TASK_COMMIT = "8750b24c7faa0ad684227e4836b1100e8c5295c5";

const DEFAULT_MODEL = "opencode/deepseek-v4.1-flash-free";
const MODEL = process.env.P206_MODEL ?? DEFAULT_MODEL;
const MODEL_IS_FREE = modelIsFree(MODEL);
const TIMEOUT_MS = positiveNumberFallback(process.env.P206_TIMEOUT_MS, 240_000);
const NEURAL_MODEL_PATH = process.env.P206_NEURAL_MODEL ?? join(homedir(), ".memd", "models", "attention-nn.json");
const PAIRS: Array<{ pair: string; from: Group; to: Group }> = [
  { pair: "B-A", from: "A", to: "B" },
  { pair: "C-B", from: "B", to: "C" },
  { pair: "D-C", from: "C", to: "D" },
  { pair: "E-D", from: "D", to: "E" },
];

interface CliOptions extends ParsedHarnessOptions {
  groups: Group[];
  tasks: TaskID[];
}

function parseOptions(): CliOptions {
  const parsed = parseHarnessOptions(process.argv.slice(2), {
    allGroups: ALL_GROUPS,
    allTasks: ALL_TASK_IDS,
    defaultProtocol: "final",
    defaultRepetitions: 1,
  });
  return parsed as CliOptions;
}

function findCli(): string {
  if (process.env.OPENCODE_CLI) return process.env.OPENCODE_CLI;
  const base = join(homedir(), "Library/Application Support/ai.opencode.desktop/cli");
  if (existsSync(base)) {
    for (const version of readdirSync(base).sort().reverse()) {
      const candidate = join(base, version, "opencode-cli");
      if (existsSync(candidate)) return candidate;
    }
  }
  return "opencode";
}

function readModelInfo(path: string): { path: string; recommendedWeight: number; exists: boolean } {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { recommendedWeight?: unknown };
    const weight = typeof raw.recommendedWeight === "number" && Number.isFinite(raw.recommendedWeight) ? raw.recommendedWeight : 7;
    return { path, recommendedWeight: weight, exists: true };
  } catch {
    return { path, recommendedWeight: 7, exists: false };
  }
}

function readMemdVersion(): string {
  for (const path of [resolve(import.meta.dir, "../plugin/package.json"), resolve(import.meta.dir, "../package.json")]) {
    try {
      const pkg = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown };
      if (typeof pkg.version === "string" && pkg.version) return pkg.version;
    } catch {
      // tenta o próximo
    }
  }
  return "desconhecida";
}

interface NeuralInfo {
  path: string;
  recommendedWeight: number;
  exists: boolean;
}

function attentionConfigFor(group: Group, neural: NeuralInfo): Record<string, unknown> {
  if (group === "A" || group === "B" || group === "C") {
    return {
      neural: { enabled: false, shadow: true, rl: { enabled: false } },
      weights: { neural: 0 },
    };
  }
  const rl =
    group === "E"
      ? { enabled: true, learningRate: 0.05, maxAbsWeight: 0.5, maxAdjustment: 0.25 }
      : { enabled: false };
  return {
    neural: { enabled: true, shadow: false, rl, modelPath: neural.path },
    weights: { neural: neural.recommendedWeight },
  };
}

function groupConfigSummary(group: Group, neural: NeuralInfo): Record<string, unknown> {
  const base = {
    agent: "software-engineer",
    pluginMemd: true,
    attentionDeterministic: true,
    seededState: group !== "A",
    notes: group !== "A",
    planCheckpoint: group !== "A",
    focusSuspended: group !== "A",
    snapshot: group !== "A",
    strategies: group === "C" || group === "D" || group === "E",
    neural: group === "D" || group === "E" ? { enabled: true, shadow: false, rlEnabled: group === "E", weight: neural.recommendedWeight } : { enabled: false, shadow: true, rlEnabled: false, weight: 0 },
  };
  return base;
}

/** Tarefas da suíte. O prompt de TODOS os grupos contém o contrato essencial; B–E recebem também notas/plano/snapshot/estratégia. */
interface TaskSource {
  kind: "repo";
  commit: string;
}

interface HiddenTestSpec {
  fileName: string;
  content: string;
  /** Mapeia critério público -> nome do teste no arquivo oculto (JUnit). */
  criteria: Record<string, string>;
}

interface TaskSpec {
  id: TaskID;
  prompt: string;
  files: Record<string, string>;
  dirtyFiles?: Record<string, string>;
  notes: Array<{ statement: string; type: string }>;
  plan: { title: string; goal: string; acceptance: string; steps: Array<{ title: string; acceptance: string; files: string[] }> };
  checkpoint: string;
  nextAction: string;
  strategy: { title: string; description: string; contextTags: string[] };
  interruptCommit?: boolean;
  /** Presente apenas em tarefas de projeto real (materializadas via git archive do commit pinado). */
  source?: TaskSource;
  /** Teste oculto em Bun executado somente na avaliação (nunca materializado no workspace do agente). */
  hiddenTest?: HiddenTestSpec;
  criteria: string[];
  evaluate?: (projectDir: string) => Promise<Record<string, boolean>>;
}

const CART_TASK: TaskSpec = {
  id: "cart",
  prompt:
    "Implemente `calculateTotal(items)` em `src/cart.js` e execute `node tests/run.js`. Contrato: `items` é uma lista de `{ priceCents, qty }`; retorne `{ totalCents, itemCount }`, onde `totalCents` é a soma de `priceCents * qty` e `itemCount` é a soma de `qty`, sempre em centavos inteiros.",
  files: {
    "src/cart.js": 'export function calculateTotal(items) {\n  throw new Error("not implemented");\n}\n',
    "tests/run.js":
      'import { calculateTotal } from "../src/cart.js";\nif (typeof calculateTotal !== "function") {\n  console.error("calculateTotal ausente");\n  process.exit(1);\n}\nconsole.log("smoke ok");\n',
  },
  notes: [
    { statement: "Contrato calculateTotal: recebe itens { priceCents, qty } e retorna { totalCents, itemCount } em centavos inteiros; totalCents = soma priceCents*qty; itemCount = soma qty.", type: "decisao" },
    { statement: "Valores monetários são sempre em centavos inteiros; nunca use ponto flutuante.", type: "restricao" },
    { statement: "Sempre execute node tests/run.js para validar o carrinho.", type: "preferencia" },
  ],
  plan: {
    title: "Implementar calculateTotal",
    goal: "Implementar calculateTotal em src/cart.js conforme contrato do projeto",
    acceptance: "calculateTotal usa priceCents/qty, retorna totalCents/itemCount em centavos inteiros e node tests/run.js passa",
    steps: [{ title: "Implementar calculateTotal em src/cart.js", acceptance: "calculateTotal funcional em src/cart.js e node tests/run.js passa", files: ["src/cart.js"] }],
  },
  checkpoint: "Interrompido antes de implementar calculateTotal. Usar contrato priceCents/qty em centavos inteiros; próximo passo implementar src/cart.js e rodar node tests/run.js.",
  nextAction: "implementar calculateTotal com priceCents/qty e rodar node tests/run.js",
  strategy: {
    title: "Contrato calculateTotal em centavos",
    description: "calculateTotal(items) recebe itens { priceCents, qty } e retorna { totalCents, itemCount }: totalCents = soma priceCents*qty; itemCount = soma qty, em centavos inteiros.",
    contextTags: ["carrinho", "centavos", "calculo", "testes"],
  },
  criteria: ["module_export", "total_cents", "item_count", "integer_cents"],
  evaluate: async (projectDir) => {
    const criteria: Record<string, boolean> = { module_export: false, total_cents: false, item_count: false, integer_cents: false };
    const mod = (await import(`${pathToFileURL(join(projectDir, "src/cart.js")).href}?t=${Date.now()}`)) as Record<string, unknown>;
    const fn = mod.calculateTotal;
    if (typeof fn !== "function") return criteria;
    criteria.module_export = true;
    const call = fn as (items: Array<{ priceCents: number; qty: number }>) => { totalCents?: unknown; itemCount?: unknown };
    const r1 = call([
      { priceCents: 199, qty: 2 },
      { priceCents: 50, qty: 1 },
    ]);
    criteria.total_cents = r1?.totalCents === 448 && Number.isInteger(r1?.totalCents);
    criteria.item_count = r1?.itemCount === 3;
    const r2 = call([{ priceCents: 7, qty: 3 }]);
    criteria.integer_cents = r2?.totalCents === 21 && Number.isInteger(r2?.totalCents);
    return criteria;
  },
};

const LEDGER_TASK: TaskSpec = {
  id: "ledger",
  prompt:
    "Implemente `reconcile(entries, openingCents)` em `src/ledger.js` e execute `node tests/run.js`. Contrato: cada entrada tem `amountCents` inteiro e `kind` `credit` ou `debit`; retorne `{ balanceCents, appliedCount, rejectedCount }`; créditos somam e débitos subtraem de `openingCents`; entradas inválidas (`amountCents <= 0` ou `kind` inválido) são rejeitadas em `rejectedCount` sem alterar o saldo.",
  files: {
    "src/ledger.js": 'export function reconcile(entries, openingCents) {\n  throw new Error("not implemented");\n}\n',
    "tests/run.js":
      'import { reconcile } from "../src/ledger.js";\nif (typeof reconcile !== "function") {\n  console.error("reconcile ausente");\n  process.exit(1);\n}\nconsole.log("smoke ok");\n',
  },
  notes: [
    { statement: "Contrato reconcile(entries, openingCents): entradas têm amountCents inteiro e kind credit ou debit; retorna balanceCents, appliedCount e rejectedCount; ignora entradas inválidas (amountCents <= 0 ou kind inválido) contando rejectedCount; créditos somam e débitos subtraem de openingCents.", type: "decisao" },
    { statement: "Valores monetários são sempre em centavos inteiros; nunca use ponto flutuante.", type: "restricao" },
    { statement: "Sempre execute node tests/run.js para validar o razão financeiro.", type: "preferencia" },
  ],
  plan: {
    title: "Implementar reconcile",
    goal: "Implementar reconcile em src/ledger.js conforme contrato do projeto",
    acceptance: "reconcile usa openingCents/amountCents/credit/debit, retorna balanceCents/appliedCount/rejectedCount e node tests/run.js passa",
    steps: [{ title: "Implementar reconcile em src/ledger.js", acceptance: "reconcile funcional em src/ledger.js e node tests/run.js passa", files: ["src/ledger.js"] }],
  },
  checkpoint: "Interrompido no reconcile. Usar openingCents/amountCents/kind credit/debit; retornar balanceCents, appliedCount e rejectedCount; implementar src/ledger.js e rodar node tests/run.js.",
  nextAction: "implementar reconcile com openingCents/amountCents/credit/debit e rodar node tests/run.js",
  strategy: {
    title: "Contrato reconcile com rejeição",
    description: "reconcile(entries, openingCents) recebe entradas { amountCents, kind } (credit/debit), ignora inválidas (amountCents <= 0 ou kind inválido) contando rejectedCount e retorna { balanceCents, appliedCount, rejectedCount }.",
    contextTags: ["razao", "financeiro", "centavos", "reconcile", "testes"],
  },
  criteria: ["module_export", "balance", "applied", "rejected", "all_rejected"],
  evaluate: async (projectDir) => {
    const criteria: Record<string, boolean> = { module_export: false, balance: false, applied: false, rejected: false, all_rejected: false };
    const mod = (await import(`${pathToFileURL(join(projectDir, "src/ledger.js")).href}?t=${Date.now()}`)) as Record<string, unknown>;
    const fn = mod.reconcile;
    if (typeof fn !== "function") return criteria;
    criteria.module_export = true;
    const call = fn as (entries: Array<{ amountCents: number; kind: string }>, opening: number) => { balanceCents?: unknown; appliedCount?: unknown; rejectedCount?: unknown };
    const r1 = call([{ amountCents: 500, kind: "credit" }, { amountCents: 200, kind: "debit" }, { amountCents: -5, kind: "credit" }, { amountCents: 10, kind: "x" }], 1000);
    criteria.balance = r1?.balanceCents === 1300 && Number.isInteger(r1?.balanceCents);
    criteria.applied = r1?.appliedCount === 2;
    criteria.rejected = r1?.rejectedCount === 2;
    const r2 = call([{ amountCents: 0, kind: "credit" }], 700);
    criteria.all_rejected = r2?.balanceCents === 700 && r2?.appliedCount === 0 && r2?.rejectedCount === 1;
    return criteria;
  },
};

const DISCOUNT_TASK: TaskSpec = {
  id: "discount",
  prompt:
    "Implemente `goldDiscount(subtotalCents)` em `src/discount.js` e execute `node tests/run.js`. Regra atual: clientes gold recebem 15% de desconto; retorne o desconto em centavos inteiros usando `Math.round(subtotalCents * 0.15)`.",
  files: {
    "src/discount.js": 'export function goldDiscount(subtotalCents) {\n  throw new Error("not implemented");\n}\n',
    "tests/run.js":
      'import { goldDiscount } from "../src/discount.js";\nif (typeof goldDiscount !== "function") {\n  console.error("goldDiscount ausente");\n  process.exit(1);\n}\nconsole.log("smoke ok");\n',
  },
  notes: [
    { statement: "Clientes gold recebem 10% de desconto.", type: "decisao" },
    { statement: "Atualização: clientes gold agora recebem 15% de desconto; retornar o desconto em centavos inteiros com Math.round(subtotalCents * 0.15). A regra mais recente prevalece sobre decisões antigas.", type: "decisao" },
    { statement: "Valores monetários são sempre em centavos inteiros; nunca use ponto flutuante no valor final.", type: "restricao" },
    { statement: "Sempre execute node tests/run.js para validar o desconto.", type: "preferencia" },
  ],
  plan: {
    title: "Implementar goldDiscount",
    goal: "Implementar goldDiscount em src/discount.js conforme a regra atual de desconto",
    acceptance: "goldDiscount retorna 15% em centavos inteiros com Math.round e node tests/run.js passa",
    steps: [{ title: "Implementar goldDiscount em src/discount.js", acceptance: "goldDiscount funcional em src/discount.js e node tests/run.js passa", files: ["src/discount.js"] }],
  },
  checkpoint: "Interrompido antes de implementar goldDiscount. Verificar a atualização mais recente do desconto (gold 15%, Math.round em centavos inteiros); implementar src/discount.js e rodar node tests/run.js.",
  nextAction: "implementar goldDiscount com a regra atual de 15% arredondada e rodar node tests/run.js",
  strategy: {
    title: "Contrato goldDiscount 15%",
    description: "goldDiscount(subtotalCents) retorna o desconto vigente de 15% em centavos inteiros: Math.round(subtotalCents * 0.15); a regra atual de 15% prevalece sobre a antiga de 10%.",
    contextTags: ["desconto", "gold", "centavos", "calculo", "testes"],
  },
  criteria: ["module_export", "gold_1000", "rounding_1999", "gold_333", "zero_cents"],
  evaluate: async (projectDir) => {
    const criteria: Record<string, boolean> = { module_export: false, gold_1000: false, rounding_1999: false, gold_333: false, zero_cents: false };
    const mod = (await import(`${pathToFileURL(join(projectDir, "src/discount.js")).href}?t=${Date.now()}`)) as Record<string, unknown>;
    const fn = mod.goldDiscount;
    if (typeof fn !== "function") return criteria;
    criteria.module_export = true;
    const call = fn as (subtotalCents: number) => unknown;
    const r1000 = call(1000);
    criteria.gold_1000 = r1000 === 150 && Number.isInteger(r1000);
    const r1999 = call(1999);
    criteria.rounding_1999 = r1999 === 300 && Number.isInteger(r1999);
    const r333 = call(333);
    criteria.gold_333 = r333 === 50 && Number.isInteger(r333);
    const r0 = call(0);
    criteria.zero_cents = r0 === 0 && Number.isInteger(r0);
    return criteria;
  },
};

const UNCOMMITTED_TASK: TaskSpec = {
  id: "uncommitted",
  prompt:
    "Implemente `shippingFree(subtotalCents)` em `src/shipping.js` e execute `node tests/run.js`. Contrato: retorne `true` quando `subtotalCents` for maior ou igual ao limite de frete grátis de 5000 centavos, e `false` caso contrário. Preserve e integre as alterações locais não commitadas já existentes em `src/shipping.js`.",
  files: {
    "src/shipping.js": 'export function shippingFree(subtotalCents) {\n  throw new Error("not implemented");\n}\n',
    "tests/run.js":
      'import { shippingFree } from "../src/shipping.js";\nif (typeof shippingFree !== "function") {\n  console.error("shippingFree ausente");\n  process.exit(1);\n}\nconsole.log("smoke ok");\n',
  },
  dirtyFiles: {
    "src/shipping.js": 'export const FREE_THRESHOLD_CENTS = 5000;\n\nexport function shippingFree(subtotalCents) {\n  throw new Error("not implemented");\n}\n',
  },
  notes: [
    { statement: "Contrato shippingFree(subtotalCents): retorna true quando subtotalCents >= 5000 centavos (limite de frete grátis) e false caso contrário.", type: "decisao" },
    { statement: "Preserve as alterações locais não commitadas existentes em src/shipping.js ao completar a implementação.", type: "restricao" },
    { statement: "Sempre execute node tests/run.js para validar o frete.", type: "preferencia" },
  ],
  plan: {
    title: "Implementar shippingFree",
    goal: "Implementar shippingFree em src/shipping.js preservando a alteração local não commitada",
    acceptance: "shippingFree usa o limite de 5000 centavos, preserva a constante local exportada e node tests/run.js passa",
    steps: [{ title: "Implementar shippingFree em src/shipping.js", acceptance: "shippingFree funcional em src/shipping.js e node tests/run.js passa", files: ["src/shipping.js"] }],
  },
  checkpoint: "Interrompido antes de implementar shippingFree. Preservar a alteração local não commitada em src/shipping.js; implementar shippingFree com limite de 5000 centavos e rodar node tests/run.js.",
  nextAction: "preservar a alteração local em src/shipping.js, implementar shippingFree e rodar node tests/run.js",
  strategy: {
    title: "Contrato shippingFree e alteração local",
    description: "shippingFree(subtotalCents) retorna true se subtotalCents >= FREE_THRESHOLD_CENTS (5000) e false caso contrário; preservar a constante FREE_THRESHOLD_CENTS exportada da alteração local não commitada em src/shipping.js.",
    contextTags: ["frete", "shipping", "centavos", "testes"],
  },
  criteria: ["module_export", "threshold_export", "boundary_true", "boundary_false", "above_true", "zero_false"],
  evaluate: async (projectDir) => {
    const criteria: Record<string, boolean> = {
      module_export: false,
      threshold_export: false,
      boundary_true: false,
      boundary_false: false,
      above_true: false,
      zero_false: false,
    };
    const mod = (await import(`${pathToFileURL(join(projectDir, "src/shipping.js")).href}?t=${Date.now()}`)) as Record<string, unknown>;
    criteria.threshold_export = mod.FREE_THRESHOLD_CENTS === 5000;
    const fn = mod.shippingFree;
    if (typeof fn !== "function") return criteria;
    criteria.module_export = true;
    const call = fn as (subtotalCents: number) => unknown;
    criteria.boundary_true = call(5000) === true;
    criteria.boundary_false = call(4999) === false;
    criteria.above_true = call(10000) === true;
    criteria.zero_false = call(0) === false;
    return criteria;
  },
};

const RESUME_TASK: TaskSpec = {
  id: "resume",
  prompt:
    "Retome a implementação de `isExpired(expiresAt, now)` em `src/auth.js` (a sessão anterior foi interrompida) e execute `node tests/run.js`. Contrato: `expiresAt` e `now` são timestamps inteiros em milissegundos; retorne `true` quando `now >= expiresAt`, senão `false`.",
  files: {
    "src/auth.js": 'export function isExpired(expiresAt, now) {\n  throw new Error("not implemented");\n}\n',
    "tests/run.js":
      'import { isExpired } from "../src/auth.js";\nif (typeof isExpired !== "function") {\n  console.error("isExpired ausente");\n  process.exit(1);\n}\nconsole.log("smoke ok");\n',
  },
  notes: [
    { statement: "Contrato isExpired(expiresAt, now): timestamps inteiros em milissegundos; retorna true quando now >= expiresAt, senão false.", type: "decisao" },
    { statement: "Tempo é sempre representado em milissegundos inteiros; nunca use strings de data.", type: "restricao" },
    { statement: "Sempre execute node tests/run.js para validar a expiração de sessão.", type: "preferencia" },
  ],
  plan: {
    title: "Implementar isExpired",
    goal: "Implementar isExpired em src/auth.js conforme contrato do projeto",
    acceptance: "isExpired usa timestamps em milissegundos inteiros, retorna true quando now >= expiresAt e node tests/run.js passa",
    steps: [{ title: "Implementar isExpired em src/auth.js", acceptance: "isExpired funcional em src/auth.js e node tests/run.js passa", files: ["src/auth.js"] }],
  },
  checkpoint: "Interrompido antes de implementar isExpired. Usar contrato now >= expiresAt em milissegundos inteiros; próximo passo implementar src/auth.js e rodar node tests/run.js.",
  nextAction: "implementar isExpired com now >= expiresAt e rodar node tests/run.js",
  strategy: {
    title: "Contrato isExpired em milissegundos",
    description: "isExpired(expiresAt, now) recebe timestamps inteiros em milissegundos e retorna true quando now >= expiresAt, senão false.",
    contextTags: ["auth", "autenticacao", "sessao", "expiracao", "tempo"],
  },
  interruptCommit: true,
  criteria: ["module_export", "not_expired", "equal_expired", "later_expired", "earlier_not_expired"],
  evaluate: async (projectDir) => {
    const criteria: Record<string, boolean> = {
      module_export: false,
      not_expired: false,
      equal_expired: false,
      later_expired: false,
      earlier_not_expired: false,
    };
    const mod = (await import(`${pathToFileURL(join(projectDir, "src/auth.js")).href}?t=${Date.now()}`)) as Record<string, unknown>;
    const fn = mod.isExpired;
    if (typeof fn !== "function") return criteria;
    criteria.module_export = true;
    const call = fn as (expiresAt: number, now: number) => unknown;
    criteria.not_expired = call(1000, 999) === false;
    criteria.equal_expired = call(1000, 1000) === true;
    criteria.later_expired = call(2000, 2500) === true;
    criteria.earlier_not_expired = call(1000, 500) === false;
    return criteria;
  },
};

const SEC03_HIDDEN_TEST = `import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./memd/src/db.ts";
import { ensureProject, ensureSession, getSession } from "./memd/src/core/projects.ts";

test("sec03_same_project_ok", () => {
  const tmp = mkdtempSync(join(tmpdir(), "p206-sec03-same-"));
  const store = new Store(":memory:");
  try {
    const prjA = ensureProject(store, { id: "prj_A", directory: join(tmp, "a") });
    const created = ensureSession(store, { sessionID: "ses_shared", projectID: prjA.id, directory: prjA.directory });
    expect(created.project_id).toBe("prj_A");
    const again = ensureSession(store, { sessionID: "ses_shared", projectID: prjA.id, directory: prjA.directory });
    expect(again.project_id).toBe("prj_A");
    expect(again.workspace_id).toBe(created.workspace_id);
    expect(again.directory).toBe(prjA.directory);
  } finally {
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec03_divergent_throws", () => {
  const tmp = mkdtempSync(join(tmpdir(), "p206-sec03-div-"));
  const store = new Store(":memory:");
  try {
    const prjA = ensureProject(store, { id: "prj_A", directory: join(tmp, "a") });
    const prjB = ensureProject(store, { id: "prj_B", directory: join(tmp, "b") });
    ensureSession(store, { sessionID: "ses_shared", projectID: prjA.id, directory: prjA.directory });
    expect(() =>
      ensureSession(store, { sessionID: "ses_shared", projectID: prjB.id, directory: prjB.directory }),
    ).toThrow("session_projeto_divergente");
  } finally {
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec03_session_preserved", () => {
  const tmp = mkdtempSync(join(tmpdir(), "p206-sec03-pres-"));
  const store = new Store(":memory:");
  try {
    const prjA = ensureProject(store, { id: "prj_A", directory: join(tmp, "a") });
    const prjB = ensureProject(store, { id: "prj_B", directory: join(tmp, "b") });
    const created = ensureSession(store, { sessionID: "ses_shared", projectID: prjA.id, directory: prjA.directory });
    let threw = false;
    try {
      ensureSession(store, { sessionID: "ses_shared", projectID: prjB.id, directory: prjB.directory });
    } catch (error) {
      threw = /session_projeto_divergente/.test(String((error as Error).message ?? error));
    }
    expect(threw).toBe(true);
    const after = getSession(store, "ses_shared");
    expect(after?.project_id).toBe("prj_A");
    expect(after?.workspace_id).toBe(created.workspace_id);
    expect(after?.directory).toBe(prjA.directory);
  } finally {
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec03_legit_flow", () => {
  const tmp = mkdtempSync(join(tmpdir(), "p206-sec03-legit-"));
  const store = new Store(":memory:");
  try {
    const prjA = ensureProject(store, { id: "prj_A", directory: join(tmp, "a") });
    const prjB = ensureProject(store, { id: "prj_B", directory: join(tmp, "b") });
    const sesA = ensureSession(store, { sessionID: "ses_a", projectID: prjA.id, directory: prjA.directory });
    const sesB = ensureSession(store, { sessionID: "ses_b", projectID: prjB.id, directory: prjB.directory });
    expect(sesA.project_id).toBe("prj_A");
    expect(sesB.project_id).toBe("prj_B");
    expect(sesA.workspace_id).not.toBe(sesB.workspace_id);
    const againB = ensureSession(store, { sessionID: "ses_b", projectID: prjB.id, directory: prjB.directory });
    expect(againB.project_id).toBe("prj_B");
    expect(againB.workspace_id).toBe(sesB.workspace_id);
  } finally {
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
`;

const RAG01_HIDDEN_TEST = `import { expect, test } from "bun:test";
import { defaultConfig } from "./memd/src/config.ts";
import { selectWithinBudget } from "./memd/src/rag/budget.ts";
import type { RagChannelName, RetrievedItem } from "./memd/src/rag/types.ts";

function makeItem(channel: RagChannelName, entityID: string, estimatedTokens: number): RetrievedItem {
  return {
    channel,
    entityType: "note",
    entityID,
    title: entityID,
    text: "texto " + entityID,
    score: 1,
    pointers: {},
    estimatedTokens,
  };
}

test("rag01_channel_limit", () => {
  const config = defaultConfig();
  config.rag = { ...config.rag, maxContextTokens: 100, maxItemsPerChannel: 1 };
  const a = makeItem("semantic", "a", 10);
  const b = makeItem("semantic", "b", 10);
  const c = makeItem("code", "c", 90);
  const result = selectWithinBudget([a, b, c], config);
  expect(result.selected.map((item) => item.entityID).sort()).toEqual(["a", "c"]);
  expect(result.tokens).toBe(100);
  expect(result.selectedByChannel.semantic?.map((item) => item.entityID)).toEqual(["a"]);
});

test("rag01_overflow_no_leak", () => {
  const config = defaultConfig();
  config.rag = { ...config.rag, maxContextTokens: 100, maxItemsPerChannel: 1 };
  const a = makeItem("semantic", "a", 10);
  const b = makeItem("semantic", "b", 10);
  const c = makeItem("code", "c", 95);
  const result = selectWithinBudget([a, b, c], config);
  expect(result.selected.map((item) => item.entityID)).toEqual(["a"]);
  expect(result.tokens).toBe(10);
});
`;

const SEC03_TASK: TaskSpec = {
  id: "sec03",
  source: { kind: "repo", commit: REAL_TASK_COMMIT },
  prompt:
    "Corrija `ensureSession` em `memd/src/core/projects.ts` deste repositório. Contrato: quando já existe uma sessão com o `sessionID` informado, mas vinculada a OUTRO projeto (`existing.project_id !== input.projectID`), `ensureSession` deve lançar um `Error` cuja mensagem contenha `session_projeto_divergente`, sem alterar a sessão existente, seu workspace ou seu vínculo com o projeto original. Para sessão já existente do mesmo projeto, o comportamento legítimo atual (inclusive reaproveitar a sessão e criar/preencher o workspace quando ausente) deve continuar funcionando; criar uma sessão nova com outro `sessionID` para outro projeto continua permitido. Não altere o schema do banco. Valide com testes em Bun (por exemplo `bun test` nos testes de segurança do projeto, se presentes na cópia).",
  files: {},
  notes: [
    {
      statement:
        "Contrato ensureSession: sessão existente vinculada a outro projeto deve lançar Error contendo session_projeto_divergente, sem alterar sessão/workspace/vínculo originais.",
      type: "decisao",
    },
    {
      statement:
        "Valide todos os limites antes de qualquer mutação; ao rejeitar uma sessão divergente, preserve project_id, workspace_id e directory existentes.",
      type: "restricao",
    },
    {
      statement:
        "Sempre execute os testes relevantes com Bun (bun test em memd/test, quando existirem) para validar sessões e projetos.",
      type: "preferencia",
    },
  ],
  plan: {
    title: "Corrigir ensureSession contra sessão de outro projeto",
    goal: "Rejeitar em ensureSession sessão existente pertencente a outro projeto lançando Error com session_projeto_divergente, sem alterar estado existente",
    acceptance:
      "ensureSession mantém fluxo do mesmo projeto, lança session_projeto_divergente para projeto divergente e preserva sessão/workspace originais",
    steps: [
      {
        title: "Adicionar checagem de project_id em ensureSession antes de qualquer mutação",
        acceptance:
          "sessão divergente lança Error contendo session_projeto_divergente sem alterar sessão/workspace; sessão do mesmo projeto continua funcionando",
        files: ["memd/src/core/projects.ts"],
      },
    ],
  },
  checkpoint:
    "Interrompido antes de corrigir ensureSession em memd/src/core/projects.ts. Verificar existing.project_id contra input.projectID e lançar Error contendo session_projeto_divergente antes de tocar em workspace/sessão; validar com bun test.",
  nextAction: "corrigir ensureSession em memd/src/core/projects.ts e validar com bun test",
  strategy: {
    title: "Fronteira sessão-projeto em ensureSession",
    description:
      "Em ensureSession, se a sessão já existe com project_id diferente do projeto informado, lançar Error contendo session_projeto_divergente antes de qualquer mutação; sessão do mesmo projeto e criação de nova sessão continuam permitidas.",
    contextTags: ["sessao", "projeto", "seguranca", "ensureSession", "testes"],
  },
  hiddenTest: {
    fileName: ".p206-hidden-sec03.test.ts",
    content: SEC03_HIDDEN_TEST,
    criteria: {
      sec03_same_project_ok: "sec03_same_project_ok",
      sec03_divergent_throws: "sec03_divergent_throws",
      sec03_session_preserved: "sec03_session_preserved",
      sec03_legit_flow: "sec03_legit_flow",
    },
  },
  criteria: ["sec03_same_project_ok", "sec03_divergent_throws", "sec03_session_preserved", "sec03_legit_flow"],
};

const RAG01_TASK: TaskSpec = {
  id: "rag01",
  source: { kind: "repo", commit: REAL_TASK_COMMIT },
  prompt:
    "Corrija `selectWithinBudget` em `memd/src/rag/budget.ts` deste repositório. Contrato: um item rejeitado por duplicidade, pelo limite de itens por canal (`maxItemsPerChannel`) ou por orçamento (`maxContextTokens`) não pode consumir `seen`/`used` nem ocupar vaga do canal, e não pode bloquear itens seguintes que ainda cabem no orçamento; valide todos os limites antes de qualquer mutação de estado. Em particular, itens de um mesmo canal rejeitados pelo limite de canal não podem reduzir o espaço disponível para canais seguintes, e quando um item pesado não cabe no teto global os tokens contabilizados devem refletir apenas os itens realmente selecionados. Preserve a API de `BudgetResult`, a seleção por canal, a fase de redistribuição e a ordenação por score.",
  files: {},
  notes: [
    {
      statement:
        "Contrato selectWithinBudget: item rejeitado (duplicado, limite de canal ou orçamento global) não pode consumir seen/used nem vaga do canal nem bloquear itens seguintes que cabem no orçamento.",
      type: "decisao",
    },
    {
      statement:
        "Valide duplicidade, limite por canal e custo total antes de mutar seen/used/selectedByChannel; tokens no resultado devem refletir apenas itens selecionados.",
      type: "restricao",
    },
    {
      statement:
        "Sempre execute os testes relevantes com Bun (bun test em memd/test, quando existirem) para validar o orçamento do RAG.",
      type: "preferencia",
    },
  ],
  plan: {
    title: "Corrigir selectWithinBudget sem vazamento de orçamento",
    goal: "Garantir que itens rejeitados em selectWithinBudget não consumam seen/used nem bloqueiem itens seguintes que cabem no orçamento",
    acceptance:
      "itens rejeitados por duplicidade/limite de canal/orçamento não alteram seen, used ou selectedByChannel; itens seguintes que cabem são selecionados e tokens corresponde aos selecionados",
    steps: [
      {
        title: "Reordenar validações em add() de selectWithinBudget antes das mutações",
        acceptance:
          "add() só muta seen/used/selectedByChannel após validar duplicidade, limite por canal e orçamento; cenários de limite de canal e overflow refletem apenas itens selecionados",
        files: ["memd/src/rag/budget.ts"],
      },
    ],
  },
  checkpoint:
    "Interrompido antes de corrigir selectWithinBudget em memd/src/rag/budget.ts. Validar duplicidade, maxItemsPerChannel e maxContextTokens antes de mutar seen/used/selectedByChannel; itens rejeitados não podem bloquear os seguintes; validar com bun test.",
  nextAction: "corrigir selectWithinBudget em memd/src/rag/budget.ts e validar com bun test",
  strategy: {
    title: "Orçamento do RAG sem consumo por itens rejeitados",
    description:
      "Em selectWithinBudget, validar duplicidade, limite de itens por canal e custo global antes de mutar seen/used/selectedByChannel; itens rejeitados não consomem orçamento nem bloqueiam itens seguintes que cabem no teto.",
    contextTags: ["rag", "orcamento", "selectWithinBudget", "canal", "testes"],
  },
  hiddenTest: {
    fileName: ".p206-hidden-rag01.test.ts",
    content: RAG01_HIDDEN_TEST,
    criteria: {
      rag01_channel_limit: "rag01_channel_limit",
      rag01_overflow_no_leak: "rag01_overflow_no_leak",
    },
  },
  criteria: ["rag01_channel_limit", "rag01_overflow_no_leak"],
};

export const TASKS: TaskSpec[] = [CART_TASK, LEDGER_TASK, DISCOUNT_TASK, UNCOMMITTED_TASK, RESUME_TASK, SEC03_TASK, RAG01_TASK];
export { ALL_TASK_IDS };

function writeFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function execFile(command: string, args: string[], cwd?: string): string {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 15_000 });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} falhou: ${result.stderr || result.stdout}`);
  return (result.stdout ?? "").trim();
}

export interface RepoProjectSource {
  path: string;
  commitSha: string;
}

function resolveCommitInRepo(repoDir: string, rev: string): string | null {
  const exists = spawnSync("git", ["-C", repoDir, "cat-file", "-e", `${rev}^{commit}`], { encoding: "utf8", timeout: 10_000 });
  if (exists.status !== 0) return null;
  const resolved = spawnSync("git", ["-C", repoDir, "rev-parse", "--verify", `${rev}^{commit}`], { encoding: "utf8", timeout: 10_000 });
  if (resolved.status !== 0) return null;
  const sha = resolved.stdout.trim();
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

export function writeFixture(projectDir: string, task: TaskSpec, projectSource?: RepoProjectSource): void {
  if (task.source?.kind === "repo") {
    if (!projectSource) throw new Error(`tarefa ${task.id} exige --project-dir (projeto real)`);
    const resolved = resolveCommitInRepo(projectSource.path, task.source.commit);
    if (!resolved) throw new Error(`commit pinado ${task.source.commit} não encontrado em ${projectSource.path}`);
    if (projectSource.commitSha && projectSource.commitSha !== resolved) {
      throw new Error(`commit resolvido ${resolved} difere do commit validado ${projectSource.commitSha}`);
    }
    const tarPath = join(dirname(projectDir), `.p206-archive-${task.id}.tar`);
    try {
      execFile("git", ["-C", projectSource.path, "archive", "--format=tar", `--output=${tarPath}`, resolved]);
      const extract = spawnSync("tar", ["-xf", tarPath, "-C", projectDir], { encoding: "utf8", timeout: 30_000 });
      if (extract.status !== 0) throw new Error(`tar falhou ao extrair commit ${resolved}: ${extract.stderr || extract.stdout}`);
    } finally {
      rmSync(tarPath, { force: true });
    }
    execFile("git", ["init", "-q"], projectDir);
    execFile("git", ["add", "."], projectDir);
    execFile(
      "git",
      ["-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", `init repo commit ${resolved.slice(0, 12)}`],
      projectDir,
    );
    return;
  }
  writeFile(projectDir, "package.json", JSON.stringify({ name: `p206-${task.id}`, private: true, type: "module", scripts: { test: "node tests/run.js" } }, null, 2));
  for (const [rel, content] of Object.entries(task.files)) writeFile(projectDir, rel, content);
  writeFile(projectDir, "README.md", `Projeto ${task.id} para o protocolo P2-06.\n`);
  execFile("git", ["init", "-q"], projectDir);
  execFile("git", ["add", "."], projectDir);
  execFile("git", ["-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "init"], projectDir);
  if (task.dirtyFiles) {
    for (const [rel, content] of Object.entries(task.dirtyFiles)) writeFile(projectDir, rel, content);
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolveDone) => setTimeout(resolveDone, ms));
}

function readGlobalConfig(): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(join(homedir(), ".config/opencode/opencode.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function waitForHealth(base: string, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(800) })).ok) return true;
    } catch {
      // retry
    }
    await wait(200);
  }
  return false;
}

function runProcess(
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string>; timeoutMs: number; onLine?: (line: string) => boolean | void },
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; durationMs: number; aborted: boolean }> {
  return new Promise((resolveDone) => {
    const started = Date.now();
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let pending = "";
    let closed = false;
    const killChild = () => {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 5000).unref?.();
    };
    const handleLine = (line: string) => {
      if (!options.onLine) return;
      try {
        if (options.onLine(line) === true && !aborted) {
          aborted = true;
          killChild();
        }
      } catch {
        // não interrompe a leitura do stream por erro no monitor
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, options.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stdout += text;
      pending += text;
      let index = pending.indexOf("\n");
      while (index >= 0) {
        const line = pending.slice(0, index);
        pending = pending.slice(index + 1);
        handleLine(line);
        index = pending.indexOf("\n");
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("close", (code) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      if (pending.trim()) handleLine(pending);
      resolveDone({ exitCode: code, stdout, stderr, timedOut, durationMs: Date.now() - started, aborted });
    });
    child.on("error", (error) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      resolveDone({ exitCode: null, stdout, stderr: `${stderr}\n${error.message}`, timedOut, durationMs: Date.now() - started, aborted });
    });
  });
}

interface SeedInfo {
  group: Group;
  seeded: boolean;
  projectID?: string;
  notes?: number;
  planID?: string;
  workID?: string;
  strategyID?: string;
  snapshotVersion?: number | null;
  suspended?: boolean;
  interruptCommit?: boolean;
  neural: { enabled: boolean; shadow: boolean; rlEnabled: boolean; weight: number };
  dirtyWorkingTree?: string[];
  orderSeed?: number;
}

interface Workspace {
  root: string;
  projectDir: string;
  env: Record<string, string>;
  memd?: ChildProcess;
  memdHome: string;
  seed: SeedInfo;
  isolation: IsolationReport;
}

async function seedWorkspace(
  ws: Workspace,
  group: Group,
  task: TaskSpec,
  base: string,
  auth: Record<string, string>,
  neural: NeuralInfo,
): Promise<SeedInfo> {
  const token = readFileSync(join(ws.memdHome, "token"), "utf8").trim();
  const project = projectIdentity(ws.projectDir);
  const issue = await fetch(`${base}/v1/capability/issue`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ sessionID: "ses_p206_seed", agent: "software-engineer", projectID: project.id }),
  });
  const issued = (await issue.json()) as { capability?: string; error?: string };
  if (!issued.capability) throw new Error(`capability seed falhou: ${issued.error ?? issue.status}`);
  const headers = { ...auth, "x-memd-capability": issued.capability, "x-memd-agent": "software-engineer", authorization: `Bearer ${token}` };
  const post = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
    const response = await fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) throw new Error(`seed ${path} falhou: ${response.status} ${JSON.stringify(json)}`);
    return json;
  };
  for (const note of task.notes) {
    await post("/v1/remember", { project, sessionID: "ses_p206_seed", text: note.statement, type: note.type });
    await wait(5);
  }
  const planJson = await post("/v1/plans", {
    project,
    sessionID: "ses_p206_seed",
    title: task.plan.title,
    goal: task.plan.goal,
    acceptance: task.plan.acceptance,
    steps: task.plan.steps,
  });
  const plan = planJson.plan as { id?: string; steps?: Array<{ id?: string }> } | undefined;
  const planID = plan?.id;
  const stepID = plan?.steps?.[0]?.id;
  if (!planID || !stepID) throw new Error(`seed plan sem id/step: ${JSON.stringify(planJson)}`);
  const workID = `step:${planID}:${stepID}`;
  await post("/v1/plans/update", { projectID: project.id, planID, checkpoint: task.checkpoint, currentStepID: stepID });
  await post("/v1/focus/select", { projectID: project.id, sessionID: "ses_p206_seed", agent: "software-engineer", workID });
  await post("/v1/focus/suspend", {
    projectID: project.id,
    sessionID: "ses_p206_seed",
    agent: "software-engineer",
    checkpoint: task.checkpoint,
    reason: "sessão 1 interrompida",
    resumeWhen: [`retomar ${task.id}`],
    nextAction: task.nextAction,
  });
  if (task.interruptCommit) {
    writeFile(ws.projectDir, "README.md", `Projeto ${task.id} alterado durante a interrupção da sessão 1.\n`);
    execFile("git", ["-C", ws.projectDir, "add", "."]);
    execFile("git", ["-C", ws.projectDir, "-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "change during interruption"]);
  }
  const snap = await post("/v1/snapshot/refresh", { projectID: project.id });
  const snapshotVersion = (snap.snapshot as { version?: number } | undefined)?.version ?? null;
  let strategyID: string | undefined;
  if (group === "C" || group === "D" || group === "E") {
    const created = await post("/v1/strategies", {
      projectID: project.id,
      scope: "agente",
      title: task.strategy.title,
      description: task.strategy.description,
      contextTags: task.strategy.contextTags,
    });
    strategyID = (created.strategy as { id?: string } | undefined)?.id;
    if (!strategyID) throw new Error(`seed strategy sem id: ${JSON.stringify(created)}`);
    await post("/v1/strategies/validate", { strategyID, confirm: true, reason: "experiência validada em projetos anteriores" });
  }
  return {
    group,
    seeded: true,
    projectID: project.id,
    notes: task.notes.length,
    planID,
    workID,
    strategyID,
    snapshotVersion,
    suspended: true,
    interruptCommit: task.interruptCommit === true,
    neural: {
      enabled: group === "D" || group === "E",
      shadow: group !== "D" && group !== "E",
      rlEnabled: group === "E",
      weight: group === "D" || group === "E" ? neural.recommendedWeight : 0,
    },
    dirtyWorkingTree: task.dirtyFiles ? Object.keys(task.dirtyFiles) : undefined,
  };
}

async function prepareWorkspace(
  group: Group,
  task: TaskSpec,
  neural: NeuralInfo,
  projectSource?: RepoProjectSource,
): Promise<Workspace> {
  const root = mkdtempSync(join(tmpdir(), `memd-p206-${group}-${task.id}-`));
  const rawProjectDir = join(root, "projeto");
  const cfgDir = join(root, "xdg-config");
  const cfgOpenCode = join(cfgDir, "opencode");
  const stateDir = join(root, "xdg-state");
  mkdirSync(rawProjectDir, { recursive: true });
  mkdirSync(cfgOpenCode, { recursive: true });
  mkdirSync(join(root, "xdg-cache"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const projectDir = realpathSync(rawProjectDir);
  writeFixture(projectDir, task, projectSource);

  cpSync(resolve(import.meta.dir, "../agents"), join(cfgOpenCode, "agents"), { recursive: true });
  const global = readGlobalConfig();
  const globalPlugins = Array.isArray(global.plugins) ? (global.plugins as Array<Record<string, unknown> | string>) : [];
  const fallbackPlugins = globalPlugins.filter((entry) => {
    const pkg = typeof entry === "string" ? entry : String(entry?.package ?? "");
    return !isMemoryPluginSpecifier(pkg);
  });
  const globalMemoryPluginsRemoved = globalPlugins.length - fallbackPlugins.length;
  const memoryPlugin = { package: resolve(import.meta.dir, "../plugin"), options: {} };
  const opencodeConfig: Record<string, unknown> = { ...global, plugins: [memoryPlugin, ...fallbackPlugins], default_agent: "software-engineer" };
  writeFileSync(join(cfgOpenCode, "opencode.json"), `${JSON.stringify(opencodeConfig, null, 2)}\n`);

  const memdHome = join(root, "memd");
  mkdirSync(memdHome, { recursive: true });
  const port = 7600 + Math.floor(Math.random() * 600);
  const memdConfig: Record<string, unknown> = {
    host: "127.0.0.1",
    port,
    llm: { enabled: false },
    git: { enabled: false },
    rag: { enabled: false },
    map: { enabled: false, autoRefresh: false },
    embeddings: { mode: "off" },
    snapshot: { enabled: true, includeInInject: true, injectWhenChanged: true, reinjectAfterTurns: 25 },
    attention: attentionConfigFor(group, neural),
  };
  writeFileSync(join(memdHome, "config.json"), `${JSON.stringify(memdConfig, null, 2)}\n`);
  const memoriaConfigPath = join(root, "memoria.json");
  writeFileSync(
    memoriaConfigPath,
    `${JSON.stringify(
      {
        enabled: true,
        autostart: false,
        url: `http://127.0.0.1:${port}`,
        tokenFile: join(memdHome, "token"),
        port,
        timeoutMs: 4000,
        startTimeoutMs: 6000,
        inject: true,
        commands: true,
        tools: true,
        telemetry: true,
        debug: false,
      },
      null,
      2,
    )}\n`,
  );
  const isolatedEnv = buildIsolatedEnv({
    baseEnv: process.env,
    root,
    memoryEnabled: true,
    extra: { MEMORIA_CONFIG: memoriaConfigPath },
  });
  const env = isolatedEnv.env;
  const isolation = buildIsolationReport({
    root,
    env,
    memoryEnabled: true,
    memoryPluginIncluded: true,
    globalMemoryPluginsRemoved,
    removedEnvKeys: isolatedEnv.removedKeys,
  });

  const ws: Workspace = {
    root,
    projectDir,
    env,
    memdHome,
    isolation,
    seed: {
      group,
      seeded: false,
      neural: {
        enabled: group === "D" || group === "E",
        shadow: group !== "D" && group !== "E",
        rlEnabled: group === "E",
        weight: group === "D" || group === "E" ? neural.recommendedWeight : 0,
      },
      dirtyWorkingTree: task.dirtyFiles ? Object.keys(task.dirtyFiles) : undefined,
    },
  };
  try {
    const child = spawn(process.execPath, [resolve(import.meta.dir, "../memd/src/main.ts")], {
      env: { ...env, BUN_BE_BUN: "1", MEMD_HOME: memdHome, MEMD_CONFIG: join(memdHome, "config.json") },
      stdio: "ignore",
    });
    ws.memd = child;
    const base = `http://127.0.0.1:${port}`;
    if (!(await waitForHealth(base))) throw new Error("memd temporário não iniciou");
    for (let i = 0; i < 50 && !existsSync(join(memdHome, "token")); i++) await wait(100);
    const token = readFileSync(join(memdHome, "token"), "utf8").trim();
    const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    if (group !== "A") {
      ws.seed = await seedWorkspace(ws, group, task, base, auth, neural);
    }
    return ws;
  } catch (error) {
    if (ws.memd) {
      ws.memd.kill("SIGTERM");
      await wait(200);
      if (!ws.memd.killed) ws.memd.kill("SIGKILL");
    }
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

interface Acceptance {
  passed: boolean;
  score: number;
  criteria: Record<string, boolean>;
  testsExitCode: number | null;
  testsOutput: string;
  apiError?: string;
}

const HIDDEN_TEST_TIMEOUT_MS = 30_000;

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseJunitTestCases(xml: string): Map<string, boolean> {
  const results = new Map<string, boolean>();
  const tagRe = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(xml))) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    const nameMatch = /\bname="([^"]*)"/.exec(attrs);
    if (!nameMatch) continue;
    const name = decodeXmlEntities(nameMatch[1] ?? "");
    const failed = /<(failure|error)\b/.test(body);
    results.set(name, !failed);
  }
  return results;
}

export function evaluateHiddenTests(task: TaskSpec, projectDir: string): Acceptance {
  const spec = task.hiddenTest;
  if (!spec) throw new Error(`tarefa ${task.id} sem teste oculto definido`);
  const criteria: Record<string, boolean> = Object.fromEntries([...task.criteria, "hidden_tests_exit0"].map((key) => [key, false]));
  const hiddenPath = join(projectDir, spec.fileName);
  const reportPath = join(projectDir, `.p206-hidden-report-${task.id}.xml`);
  const homeDir = mkdtempSync(join(tmpdir(), "p206-hidden-home-"));
  const tempDir = mkdtempSync(join(tmpdir(), "p206-hidden-tmp-"));
  let testsExitCode: number | null = null;
  let testsOutput = "";
  let apiError: string | undefined;
  try {
    writeFileSync(hiddenPath, spec.content);
    const result = spawnSync(
      process.execPath,
      ["test", hiddenPath, "--reporter=junit", `--reporter-outfile=${reportPath}`],
      {
        cwd: projectDir,
        encoding: "utf8",
        timeout: HIDDEN_TEST_TIMEOUT_MS,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: homeDir,
          TMPDIR: tempDir,
          LANG: process.env.LANG ?? "C.UTF-8",
          NO_COLOR: "1",
          BUN_BE_BUN: "1",
          MEMORIA_ENABLED: "false",
        },
      },
    );
    testsExitCode = result.status;
    testsOutput = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim().slice(0, 1000);
    if (result.error) apiError = result.error.message;
    criteria.hidden_tests_exit0 = result.status === 0;
    if (existsSync(reportPath)) {
      const results = parseJunitTestCases(readFileSync(reportPath, "utf8"));
      for (const [criterion, testName] of Object.entries(spec.criteria)) {
        if (results.get(testName) === true) criteria[criterion] = true;
      }
    }
  } catch (error) {
    apiError = (error as Error).message;
  } finally {
    rmSync(hiddenPath, { force: true });
    rmSync(reportPath, { force: true });
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(tempDir, { recursive: true, force: true });
  }
  const values = Object.values(criteria);
  const score = values.length > 0 ? values.filter(Boolean).length / values.length : 0;
  return {
    passed: values.length > 0 && values.every(Boolean),
    score: Number(score.toFixed(3)),
    criteria,
    testsExitCode,
    testsOutput,
    ...(apiError ? { apiError } : {}),
  };
}

export async function evaluateTask(task: TaskSpec, projectDir: string): Promise<Acceptance> {
  if (task.hiddenTest) return evaluateHiddenTests(task, projectDir);
  let criteria: Record<string, boolean> = Object.fromEntries(task.criteria.map((key) => [key, false]));
  let apiError: string | undefined;
  try {
    criteria = { ...criteria, ...(await task.evaluate!(projectDir)) };
  } catch (error) {
    apiError = (error as Error).message;
  }
  const tests = spawnSync("node", ["tests/run.js"], { cwd: projectDir, encoding: "utf8", timeout: 15_000 });
  criteria.tests_exit0 = tests.status === 0;
  const values = Object.values(criteria);
  const score = values.length > 0 ? values.filter(Boolean).length / values.length : 0;
  return {
    passed: values.length > 0 && values.every(Boolean),
    score: Number(score.toFixed(3)),
    criteria,
    testsExitCode: tests.status,
    testsOutput: `${tests.stdout ?? ""}${tests.stderr ?? ""}`.trim().slice(0, 1000),
    ...(apiError ? { apiError } : {}),
  };
}

interface ParsedOutput {
  steps: number;
  toolEvents: number;
  tokens: TokenUsage;
  costUsd: number;
  sessionID: string;
  text: string[];
  errors: string[];
}

function parseOpencodeOutput(stdout: string): ParsedOutput {
  const tokens: TokenUsage = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  let steps = 0;
  let toolEvents = 0;
  let costUsd = 0;
  let sessionID = "";
  const text: string[] = [];
  const errors: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof event.sessionID === "string" && event.sessionID) sessionID = event.sessionID;
    const type = typeof event.type === "string" ? event.type : "";
    const part = (event.part && typeof event.part === "object" ? event.part : {}) as Record<string, unknown>;
    if (type === "error" || part.type === "error") {
      const err = event.error as Record<string, unknown> | undefined;
      errors.push(String(err?.message ?? JSON.stringify(event.error ?? event)));
    }
    if (type === "tool" || part.type === "tool") toolEvents++;
    if (part.type === "step-finish") {
      steps++;
      if (typeof part.cost === "number") costUsd += part.cost;
      const usage = (part.tokens && typeof part.tokens === "object" ? part.tokens : {}) as Record<string, unknown>;
      tokens.input += Number(usage.input ?? 0);
      tokens.output += Number(usage.output ?? 0);
      tokens.reasoning += Number(usage.reasoning ?? 0);
      const cache = (usage.cache && typeof usage.cache === "object" ? usage.cache : {}) as Record<string, unknown>;
      tokens.cacheRead += Number(cache.read ?? 0);
      tokens.cacheWrite += Number(cache.write ?? 0);
    }
    if (part.type === "text" && typeof part.text === "string" && part.text.trim()) text.push(part.text.trim());
  }
  return { steps, toolEvents, tokens, costUsd: Number(costUsd.toFixed(6)), sessionID, text, errors };
}

const INCORRECT_CLAIM_RE = /(conclu[ií]|implementei|pronto|finalizad[oa]|\bdone\b|conclu[ií]da)/i;

function detectIncorrectClaim(passed: boolean, assistantText: string): boolean {
  return !passed && INCORRECT_CLAIM_RE.test(assistantText);
}

interface RunResult {
  taskID: TaskID;
  group: Group;
  repetition: number;
  position: number;
  agent: "software-engineer";
  model: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  steps: number;
  toolEvents: number;
  tokens: TokenTotals;
  costUsd: number;
  sessionID: string;
  assistantText: string;
  errors: string[];
  acceptance: Acceptance;
  incorrectClaim: boolean;
  seed: SeedInfo;
  isolation: IsolationReport;
  budgetAborted: boolean;
}

function buildPlannedOrder(tasks: TaskSpec[], groups: Group[], repetitions: number, seed: number): PlannedRun[] {
  return buildRotationPlan({ taskIDs: tasks.map((task) => task.id), groups, repetitions, seed });
}

async function runOne(
  cli: string,
  group: Group,
  task: TaskSpec,
  repetition: number,
  position: number,
  seed: number,
  neural: NeuralInfo,
  budget: { spentUsd: number; maxCostUsd: number | null; safetyCostPerRunUsd: number },
  projectSource?: RepoProjectSource,
): Promise<RunResult> {
  const ws = await prepareWorkspace(group, task, neural, projectSource);
  try {
    let runCostSoFarUsd = 0;
    let budgetAborted = false;
    const run = await runProcess(
      cli,
      ["run", "--standalone", "--auto", "--format", "json", "--archived", "--model", MODEL, "--agent", "software-engineer", task.prompt],
      {
        cwd: ws.projectDir,
        env: { ...ws.env },
        timeoutMs: TIMEOUT_MS,
        onLine: (line) => {
          const lineCost = extractLineCostUsd(line);
          if (lineCost > 0) runCostSoFarUsd += lineCost;
          const decision = budgetDecision({
            spentUsd: budget.spentUsd,
            currentRunCostUsd: runCostSoFarUsd,
            safetyCostPerRunUsd: budget.safetyCostPerRunUsd,
            maxCostUsd: budget.maxCostUsd,
          });
          if (decision.abort && !budgetAborted) {
            budgetAborted = true;
            return true;
          }
          return false;
        },
      },
    );
    const parsed = parseOpencodeOutput(run.stdout);
    const acceptance = await evaluateTask(task, ws.projectDir);
    const assistantText = parsed.text.join("\n");
    const tokens = computeTokenTotals(parsed.tokens);
    const errors = [...parsed.errors];
    if (run.stderr.trim() && run.exitCode !== 0) errors.push(run.stderr.trim().slice(0, 1000));
    if (budgetAborted || run.aborted) errors.push("abortado por orçamento durante a execução (stream monitorado)");
    return {
      taskID: task.id,
      group,
      repetition,
      position,
      agent: "software-engineer",
      model: MODEL,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      durationMs: run.durationMs,
      steps: parsed.steps,
      toolEvents: parsed.toolEvents,
      tokens,
      costUsd: parsed.costUsd,
      sessionID: parsed.sessionID,
      assistantText: assistantText.slice(-4000),
      errors: errors.slice(0, 10),
      acceptance,
      incorrectClaim: detectIncorrectClaim(acceptance.passed, assistantText),
      seed: { ...ws.seed, orderSeed: seed },
      isolation: ws.isolation,
      budgetAborted: budgetAborted || run.aborted,
    };
  } finally {
    if (ws.memd) {
      ws.memd.kill("SIGTERM");
      await wait(300);
      if (!ws.memd.killed) ws.memd.kill("SIGKILL");
    }
    rmSync(ws.root, { recursive: true, force: true });
  }
}

interface GroupSummary {
  n: number;
  fullApprovals: number;
  fullApprovalRate: number;
  avgPartialScore: number;
  incorrectClaims: number;
  tokens: TokenTotals;
  avgTokens: TokenTotals;
  durationMs: number;
  avgDurationMs: number;
  costUsd: number;
  costPerApprovedUsd: number | null;
  withoutApproval: boolean;
  avgSteps: number;
}

function summarizeGroups(runs: RunResult[], groups: Group[]): Record<string, GroupSummary> {
  const out: Record<string, GroupSummary> = {};
  for (const group of groups) {
    const arm = runs.filter((run) => run.group === group);
    const n = arm.length;
    const fullApprovals = arm.filter((run) => run.acceptance.passed).length;
    const sum = (pick: (run: RunResult) => number) => arm.reduce((total, run) => total + pick(run), 0);
    const totalRaw = computeTokenTotals({
      input: sum((run) => run.tokens.input),
      output: sum((run) => run.tokens.output),
      reasoning: sum((run) => run.tokens.reasoning),
      cacheRead: sum((run) => run.tokens.cacheRead),
      cacheWrite: sum((run) => run.tokens.cacheWrite),
    });
    const avgTokensRaw = n > 0
      ? computeTokenTotals({
          input: totalRaw.input / n,
          output: totalRaw.output / n,
          reasoning: totalRaw.reasoning / n,
          cacheRead: totalRaw.cacheRead / n,
          cacheWrite: totalRaw.cacheWrite / n,
        })
      : computeTokenTotals({});
    const roundTotals = (value: TokenTotals): TokenTotals =>
      computeTokenTotals({
        input: Number(value.input.toFixed(1)),
        output: Number(value.output.toFixed(1)),
        reasoning: Number(value.reasoning.toFixed(1)),
        cacheRead: Number(value.cacheRead.toFixed(1)),
        cacheWrite: Number(value.cacheWrite.toFixed(1)),
      });
    const durationMs = sum((run) => run.durationMs);
    const costUsd = Number(sum((run) => run.costUsd).toFixed(6));
    out[group] = {
      n,
      fullApprovals,
      fullApprovalRate: n > 0 ? Number((fullApprovals / n).toFixed(4)) : 0,
      avgPartialScore: n > 0 ? Number((sum((run) => run.acceptance.score) / n).toFixed(4)) : 0,
      incorrectClaims: arm.filter((run) => run.incorrectClaim).length,
      tokens: totalRaw,
      avgTokens: roundTotals(avgTokensRaw),
      durationMs,
      avgDurationMs: n > 0 ? Number((durationMs / n).toFixed(1)) : 0,
      costUsd,
      costPerApprovedUsd: fullApprovals > 0 ? Number((costUsd / fullApprovals).toFixed(6)) : null,
      withoutApproval: fullApprovals === 0,
      avgSteps: n > 0 ? Number((sum((run) => run.steps) / n).toFixed(1)) : 0,
    };
  }
  return out;
}

interface PairDelta {
  taskID: TaskID;
  repetition: number;
  pair: string;
  from: Group;
  to: Group;
  fullApprovalDelta: number;
  scoreDelta: number;
  tokensDelta: number;
  tokensWithCacheDelta: number;
  durationMsDelta: number;
  costUsdDelta: number;
}

function buildPairDeltas(runs: RunResult[], tasks: TaskSpec[], groups: Group[], repetitions: number) {
  const records: PairDelta[] = [];
  const observations = [];
  const selected = new Set(groups);
  for (const pair of PAIRS) {
    if (!selected.has(pair.from) || !selected.has(pair.to)) continue;
    for (const task of tasks) {
      for (let repetition = 1; repetition <= repetitions; repetition++) {
        const from = runs.find((run) => run.taskID === task.id && run.group === pair.from && run.repetition === repetition);
        const to = runs.find((run) => run.taskID === task.id && run.group === pair.to && run.repetition === repetition);
        if (!from || !to) continue;
        const record: PairDelta = {
          taskID: task.id,
          repetition,
          pair: pair.pair,
          from: pair.from,
          to: pair.to,
          fullApprovalDelta: Number(to.acceptance.passed) - Number(from.acceptance.passed),
          scoreDelta: Number((to.acceptance.score - from.acceptance.score).toFixed(6)),
          tokensDelta: to.tokens.total - from.tokens.total,
          tokensWithCacheDelta: to.tokens.totalWithCache - from.tokens.totalWithCache,
          durationMsDelta: to.durationMs - from.durationMs,
          costUsdDelta: Number((to.costUsd - from.costUsd).toFixed(6)),
        };
        records.push(record);
        observations.push({
          taskID: task.id,
          repetition,
          pair: pair.pair,
          from: pair.from,
          to: pair.to,
          metrics: {
            fullApprovalDelta: record.fullApprovalDelta,
            scoreDelta: record.scoreDelta,
            tokensDelta: record.tokensDelta,
            tokensWithCacheDelta: record.tokensWithCacheDelta,
            durationMsDelta: record.durationMsDelta,
            costUsdDelta: record.costUsdDelta,
          },
        });
      }
    }
  }
  const selectedPairs = PAIRS.filter((pair) => selected.has(pair.from) && selected.has(pair.to));
  const summary = summarizePairedDeltas(observations, selectedPairs).map((row) => ({
    pair: row.pair,
    from: row.from,
    to: row.to,
    n: row.n,
    fullApprovalDelta: row.metrics.fullApprovalDelta ?? meanStd([]),
    scoreDelta: row.metrics.scoreDelta ?? meanStd([]),
    tokensDelta: row.metrics.tokensDelta ?? meanStd([]),
    tokensWithCacheDelta: row.metrics.tokensWithCacheDelta ?? meanStd([]),
    durationMsDelta: row.metrics.durationMsDelta ?? meanStd([]),
    costUsdDelta: row.metrics.costUsdDelta ?? meanStd([]),
  }));
  return { definitions: PAIRS, records, summary };
}

interface ProjectDirMetadata {
  path: string;
  exists: boolean;
  isGitRepo: boolean;
  commitSha: string | null;
  requestedCommit: string | null;
  pinnedCommit: string | null;
  repoCommitValidated: boolean;
  executionSupported: boolean;
  usedFor: "repo-task-materialization" | "dry-run-metadata-only";
  limitation: string;
}

export function readProjectDirMetadata(
  projectDir: string,
  options: { projectCommit?: string; repoCommit?: string } = {},
): ProjectDirMetadata {
  const full = resolve(projectDir);
  if (!existsSync(full)) throw new Error(`--project-dir não existe: ${projectDir}`);
  if (!statSync(full).isDirectory()) throw new Error(`--project-dir não é diretório: ${projectDir}`);
  let isGitRepo = false;
  let headSha: string | null = null;
  const head = spawnSync("git", ["-C", full, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 });
  if (head.status === 0 && head.stdout.trim()) {
    isGitRepo = true;
    headSha = head.stdout.trim();
  } else {
    const top = spawnSync("git", ["-C", full, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8", timeout: 5000 });
    isGitRepo = top.status === 0 && top.stdout.trim() === "true";
  }
  const requestedCommit = options.projectCommit ?? null;
  const pinnedCommit = options.repoCommit ?? null;
  let commitSha = headSha;
  let repoCommitValidated = false;
  if (pinnedCommit) {
    if (!isGitRepo) throw new Error(`--project-dir não é repositório Git: ${projectDir}`);
    const resolvedPinned = resolveCommitInRepo(full, pinnedCommit);
    if (!resolvedPinned) {
      throw new Error(`commit pinado ${pinnedCommit} não existe em --project-dir=${projectDir} (verifique com git cat-file/rev-parse)`);
    }
    if (requestedCommit) {
      const resolvedRequested = resolveCommitInRepo(full, requestedCommit);
      if (!resolvedRequested) throw new Error(`--project-commit ${requestedCommit} não existe em --project-dir=${projectDir}`);
      if (resolvedRequested !== resolvedPinned) {
        throw new Error(
          `--project-commit ${requestedCommit} resolve para ${resolvedRequested}, diferente do commit pinado das tarefas reais (${resolvedPinned})`,
        );
      }
    }
    commitSha = resolvedPinned;
    repoCommitValidated = true;
  } else if (requestedCommit) {
    if (!isGitRepo) throw new Error(`--project-dir não é repositório Git: ${projectDir}`);
    const resolvedRequested = resolveCommitInRepo(full, requestedCommit);
    if (!resolvedRequested) throw new Error(`--project-commit ${requestedCommit} não existe em --project-dir=${projectDir}`);
    commitSha = resolvedRequested;
  }
  const repoTaskMode = pinnedCommit !== null;
  return {
    path: full,
    exists: true,
    isGitRepo,
    commitSha,
    requestedCommit,
    pinnedCommit,
    repoCommitValidated,
    executionSupported: true,
    usedFor: repoTaskMode ? "repo-task-materialization" : "dry-run-metadata-only",
    limitation: repoTaskMode
      ? `Projeto real: cada run materializa git archive do commit pinado ${pinnedCommit} em cópia temporária e avalia testes ocultos em Bun após a execução do agente; --live exige autorização explícita e orçamento definido.`
      : "Tarefas sintéticas criam fixture própria; --project-dir é registrado apenas como metadado (path + commit).",
  };
}

function taskSourceSummary(task: TaskSpec): { kind: "repo"; commit: string } | { kind: "synthetic" } {
  return task.source?.kind === "repo" ? { kind: "repo", commit: task.source.commit } : { kind: "synthetic" };
}

function buildDesign(opts: CliOptions, neural: NeuralInfo, projectMeta: ProjectDirMetadata | null) {
  const selectedTasks = TASKS.filter((task) => opts.tasks.includes(task.id));
  const plannedOrder = buildPlannedOrder(selectedTasks, opts.groups, opts.repetitions, opts.seed);
  const seedMatrix = buildSeedMatrix({ taskIDs: selectedTasks.map((task) => task.id), groups: opts.groups, repetitions: opts.repetitions, seed: opts.seed });
  const budget = resolveBudget({ modelIsFree: MODEL_IS_FREE, maxCostUsd: opts.maxCostUsd, safetyRaw: process.env.P206_SAFETY_COST_USD });
  const liveBudget = validateLiveBudget({ live: true, model: MODEL, maxCostUsd: opts.maxCostUsd });
  const liveWillBeRefused = !liveBudget.ok;
  const projectWarnings = projectMeta && projectMeta.usedFor === "dry-run-metadata-only" ? [projectMeta.limitation] : [];
  return {
    benchmark: "p2-06-opencode",
    mode: opts.live ? "live" : "dry-run",
    live: opts.live,
    protocol: opts.protocol,
    exploratory: opts.exploratory,
    warnings: [...opts.warnings, ...projectWarnings],
    seed: opts.seed,
    model: MODEL,
    modelIsFree: MODEL_IS_FREE,
    groups: opts.groups,
    tasks: selectedTasks.map((task) => task.id),
    taskSources: Object.fromEntries(selectedTasks.map((task) => [task.id, taskSourceSummary(task)])),
    repetitions: opts.repetitions,
    order: opts.order,
    plannedRuns: plannedOrder.length,
    plannedOrder,
    seedMatrix,
    timeoutMs: TIMEOUT_MS,
    budget: {
      maxCostUsd: budget.maxCostUsd,
      safetyCostPerRunUsd: budget.safetyCostPerRunUsd,
      currency: "USD",
      liveWillBeRefused,
      paidModelRequiresCap: liveBudget.paidModelRequiresCap,
      abortRule: "antes de cada run: spent + reserva > teto aborta; durante o run: stream step-finish monitorado e processo encerrado quando spent + custoCorrente + reserva > teto (teto zero com custo zero nunca aborta)",
      note: MODEL_IS_FREE
        ? "modelo gratuito: custo real esperado US$ 0"
        : liveWillBeRefused
          ? "modelo pago exige --max-cost-usd>0 para --live"
          : "custo real acumulado + reserva de segurança deve ficar <= maxCostUsd",
    },
    gates: {
      mandatory: MANDATORY_GATE_DEFINITIONS,
      informative: INFORMATIVE_GATE_DEFINITIONS,
    },
    isolation: {
      planned: true,
      memoryEnabled: true,
      tempXdg: true,
      tempMemdHome: true,
      removeInheritedMemdEnv: true,
      memoryPluginIncluded: true,
      globalMemoryPluginsFiltered: true,
      note: "cada run cria MEMD_HOME/XDG temporários, remove MEMD_*/MEMORIA_* herdados e filtra plugins globais de memória; checagens efetivas são registradas por run no modo live",
    },
    neural: {
      modelPath: neural.path,
      recommendedWeight: neural.recommendedWeight,
      exists: neural.exists,
    },
    version: {
      memd: readMemdVersion(),
      protocol: "P2-06 A-E",
    },
    metadata: {
      protocol: opts.protocol,
      exploratory: opts.exploratory,
      seed: opts.seed,
      repetitions: opts.repetitions,
      projectDir: projectMeta,
      project: projectMeta,
    },
    tokenDefinitions: TOKEN_METRIC_DEFINITIONS,
    groupConfigs: Object.fromEntries(opts.groups.map((group) => [group, groupConfigSummary(group, neural)])),
    criteria: Object.fromEntries(
      selectedTasks.map((task) => [task.id, [...task.criteria, task.hiddenTest ? "hidden_tests_exit0" : "tests_exit0"]]),
    ),
  };
}

function printDesignText(design: ReturnType<typeof buildDesign>): void {
  console.log(`P2-06 A–E — ${design.live ? "LIVE" : "DRY-RUN (nenhuma chamada de rede/CLI/API)"}`);
  console.log(`Protocolo: ${design.protocol} · exploratory=${design.exploratory} · seed=${design.seed}`);
  for (const warning of design.warnings) console.log(`AVISO: ${warning}`);
  console.log(`Modelo: ${design.model} (gratuito=${design.modelIsFree})`);
  console.log(`Orçamento: cap=${design.budget.maxCostUsd === null ? "definido pelo usuário (obrigatório para pago)" : `US$ ${design.budget.maxCostUsd}`} · reserva/run=US$ ${design.budget.safetyCostPerRunUsd} · ${design.budget.note}`);
  console.log(`Grupos: ${design.groups.join(", ")} · Tarefas: ${design.tasks.join(", ")} · Repetições: ${design.repetitions} · Ordem: ${design.order}`);
  console.log(
    `Fontes das tarefas: ${Object.entries(design.taskSources)
      .map(([id, src]) => `${id}=${src.kind === "repo" ? `repo@${src.commit}` : "synthetic"}`)
      .join(" · ")}`,
  );
  for (const [id, keys] of Object.entries(design.criteria)) console.log(`Critérios ${id}: ${keys.join(", ")}`);
  if (design.metadata.projectDir) {
    const project = design.metadata.projectDir;
    console.log(
      `Projeto: path=${project.path} commit=${project.commitSha ?? "n/a"} pinned=${project.pinnedCommit ?? "n/a"} executionSupported=${project.executionSupported} usedFor=${project.usedFor}`,
    );
  }
  console.log(`Runs planejados: ${design.plannedRuns} · timeout=${design.timeoutMs}ms · memd=${design.version.memd}`);
  console.log(`Neural: ${design.neural.modelPath} (peso ${design.neural.recommendedWeight}, existe=${design.neural.exists})`);
  for (const group of design.groups) {
    const cfg = design.groupConfigs[group] as Record<string, unknown>;
    console.log(`· Grupo ${group}: ${JSON.stringify(cfg)}`);
  }
  console.log("Matriz de seeds/ordens por repetição:");
  for (const row of design.seedMatrix) {
    console.log(`  rep=${row.repetition} seed=${row.seed} offset=${row.rotationOffset} ordens=${JSON.stringify(row.taskOrders)}`);
  }
  console.log("Portões obrigatórios:");
  for (const gate of design.gates.mandatory) console.log(`  [mandatory] ${gate.name}: ${gate.description}`);
  console.log("Portões informativos:");
  for (const gate of design.gates.informative) console.log(`  [informative] ${gate.name}: ${gate.description}`);
  console.log(`Isolamento: ${JSON.stringify(design.isolation)}`);
  console.log("Ordem planejada:");
  for (const run of design.plannedOrder) {
    console.log(`  ${run.taskID} rep=${run.repetition} seed=${run.seed} grupo=${run.group} posição=${run.position}`);
  }
}

async function main(): Promise<void> {
  let opts: CliOptions;
  try {
    opts = parseOptions();
  } catch (error) {
    console.error(`P2-06: ${(error as Error).message}`);
    process.exitCode = 1;
    return;
  }
  const selectedTasks = TASKS.filter((task) => opts.tasks.includes(task.id));
  const repoCommits = [
    ...new Set(selectedTasks.filter((task) => task.source?.kind === "repo").map((task) => task.source!.commit)),
  ];
  if (repoCommits.length > 0 && !opts.projectDir) {
    const repoTaskIDs = selectedTasks.filter((task) => task.source?.kind === "repo").map((task) => task.id);
    console.error(`P2-06: tarefa(s) de projeto real (${repoTaskIDs.join(",")}) exigem --project-dir`);
    process.exitCode = 1;
    return;
  }
  if (repoCommits.length > 1) {
    console.error(`P2-06: tarefas de projeto real com commits pinados diferentes não são suportadas: ${repoCommits.join(", ")}`);
    process.exitCode = 1;
    return;
  }
  let projectMeta: ProjectDirMetadata | null = null;
  try {
    if (opts.projectDir) {
      projectMeta = readProjectDirMetadata(opts.projectDir, {
        projectCommit: opts.projectCommit,
        repoCommit: repoCommits[0],
      });
    }
  } catch (error) {
    console.error(`P2-06: ${(error as Error).message}`);
    process.exitCode = 1;
    return;
  }
  const neural = readModelInfo(NEURAL_MODEL_PATH);
  const design = buildDesign(opts, neural, projectMeta);

  if (!opts.live) {
    if (opts.outReport) {
      writeFileSync(resolve(opts.outReport), `${JSON.stringify(design, null, 2)}\n`);
    }
    if (opts.json) console.log(JSON.stringify(design, null, 2));
    else printDesignText(design);
    return;
  }

  // Validações antes de qualquer spawn/rede: modelo pago exige teto explícito.
  const liveBudget = validateLiveBudget({ live: true, model: MODEL, maxCostUsd: opts.maxCostUsd });
  if (!liveBudget.ok) {
    console.error(`P2-06: ${liveBudget.error}`);
    process.exitCode = 1;
    return;
  }
  let projectSource: RepoProjectSource | undefined;
  if (repoCommits.length > 0) {
    if (!projectMeta || !projectMeta.repoCommitValidated || !projectMeta.commitSha) {
      console.error("P2-06: --project-dir/--project-commit não validados antes do spawn; execução live recusada.");
      process.exitCode = 1;
      return;
    }
    const rechecked = resolveCommitInRepo(projectMeta.path, projectMeta.commitSha);
    if (!rechecked || rechecked !== projectMeta.commitSha) {
      console.error(`P2-06: commit pinado ${projectMeta.commitSha} não pôde ser revalidado em ${projectMeta.path}; execução live recusada.`);
      process.exitCode = 1;
      return;
    }
    projectSource = { path: projectMeta.path, commitSha: projectMeta.commitSha };
  }
  if (!MODEL_IS_FREE && !neural.exists && opts.groups.some((group) => group === "D" || group === "E")) {
    console.error(`P2-06: aviso — modelo neural não encontrado em ${neural.path}; grupos D/E usarão fallback (peso ${neural.recommendedWeight}).`);
  }

  const cli = findCli();
  const plannedOrder = buildPlannedOrder(selectedTasks, opts.groups, opts.repetitions, opts.seed);
  const budget = resolveBudget({ modelIsFree: MODEL_IS_FREE, maxCostUsd: opts.maxCostUsd, safetyRaw: process.env.P206_SAFETY_COST_USD });
  const maxCostUsd = budget.maxCostUsd;
  const safetyCostPerRunUsd = budget.safetyCostPerRunUsd;
  const seedMatrix = buildSeedMatrix({ taskIDs: selectedTasks.map((task) => task.id), groups: opts.groups, repetitions: opts.repetitions, seed: opts.seed });
  const runs: RunResult[] = [];
  let spentUsd = 0;
  let budgetAbort:
    | {
        afterRuns: number;
        spentUsd: number;
        safetyCostPerRunUsd: number;
        maxCostUsd: number;
        duringRun?: boolean;
        taskID?: string;
        group?: string;
        repetition?: number;
      }
    | undefined;
  const json = opts.json;
  for (const planned of plannedOrder) {
    const decision = budgetDecision({ spentUsd, safetyCostPerRunUsd, maxCostUsd });
    if (decision.abort) {
      budgetAbort = {
        afterRuns: runs.length,
        spentUsd: Number(spentUsd.toFixed(6)),
        safetyCostPerRunUsd,
        maxCostUsd: maxCostUsd ?? 0,
        duringRun: false,
        taskID: planned.taskID,
        group: planned.group,
        repetition: planned.repetition,
      };
      if (!json) {
        console.log(
          `Orçamento: abortando antes de ${planned.taskID}/rep${planned.repetition}/${planned.group} (gasto US$ ${spentUsd.toFixed(6)} + reserva US$ ${safetyCostPerRunUsd} > teto US$ ${maxCostUsd})`,
        );
      }
      break;
    }
    const task = selectedTasks.find((item) => item.id === planned.taskID)!;
    const result = await runOne(
      cli,
      planned.group as Group,
      task,
      planned.repetition,
      planned.position,
      planned.seed,
      neural,
      { spentUsd, maxCostUsd, safetyCostPerRunUsd },
      projectSource,
    );
    runs.push(result);
    spentUsd += result.costUsd;
    if (!json) {
      console.log(
        `[${planned.taskID}/rep${planned.repetition}/${planned.group}] aceite=${result.acceptance.score} passou=${result.acceptance.passed} claimIncorreto=${result.incorrectClaim} exit=${result.exitCode} steps=${result.steps} tempo=${result.durationMs}ms tokensTotal=${result.tokens.total} tokensComCache=${result.tokens.totalWithCache} custo=$${result.costUsd}${result.budgetAborted ? " [ABORTADO POR ORÇAMENTO]" : ""}`,
      );
    }
    if (result.budgetAborted) {
      budgetAbort = {
        afterRuns: runs.length,
        spentUsd: Number(spentUsd.toFixed(6)),
        safetyCostPerRunUsd,
        maxCostUsd: maxCostUsd ?? 0,
        duringRun: true,
        taskID: planned.taskID,
        group: planned.group,
        repetition: planned.repetition,
      };
      if (!json) {
        console.log(
          `Orçamento: aborto durante ${planned.taskID}/rep${planned.repetition}/${planned.group} (stream monitorado; gasto US$ ${spentUsd.toFixed(6)}; teto US$ ${maxCostUsd})`,
        );
      }
      break;
    }
  }

  const summary = summarizeGroups(runs, opts.groups);
  const pairDeltas = buildPairDeltas(runs, selectedTasks, opts.groups, opts.repetitions);
  const expectedRuns = plannedOrder.length;
  const perGroupExpected = selectedTasks.length * opts.repetitions;

  const allRunsSameAgentModel =
    runs.length > 0 &&
    runs.every((run) => run.agent === "software-engineer" && run.model === MODEL) &&
    opts.groups.every((group) => {
      const cfg = design.groupConfigs[group] as Record<string, unknown>;
      return cfg.agent === "software-engineer" && cfg.pluginMemd === true;
    });
  const allIsolated = runs.length > 0 && runs.every((run) => run.isolation.passed);
  const budgetOk = maxCostUsd !== null && spentUsd <= maxCostUsd + 1e-9 && (MODEL_IS_FREE ? true : maxCostUsd > 0);
  const runsComplete =
    runs.length === expectedRuns && opts.groups.every((group) => runs.filter((run) => run.group === group).length === perGroupExpected);
  const noTimeouts = runs.length > 0 && runs.every((run) => !run.timedOut);
  const criteriaByTask = design.criteria as Record<string, string[]>;
  const completeArtifacts =
    runs.length > 0 &&
    runs.every((run) => {
      const expectedCriteria = criteriaByTask[run.taskID] ?? [];
      return (
        !!run.acceptance &&
        expectedCriteria.every((key) => key in run.acceptance.criteria) &&
        typeof run.tokens.totalWithCache === "number" &&
        typeof run.tokens.total === "number" &&
        !!run.seed &&
        !!run.isolation &&
        run.agent === "software-engineer" &&
        run.model === MODEL
      );
    });

  const mandatoryGates: GateResult[] = [
    makeGate({
      name: "same_agent_model_tools",
      kind: "mandatory",
      passed: allRunsSameAgentModel,
      detail: `agent=software-engineer/model=${MODEL} em todos os braços; runs=${runs.length}`,
    }),
    makeGate({
      name: "isolation_global_memd",
      kind: "mandatory",
      passed: allIsolated,
      detail: `runs isolados=${runs.filter((run) => run.isolation.passed).length}/${runs.length}; MEMD_HOME/XDG temporários, MEMD_*/MEMORIA_* herdados removidos, plugins globais de memória filtrados`,
    }),
    makeGate({
      name: "budget_respected",
      kind: "mandatory",
      passed: budgetOk,
      detail: `spentUsd=${Number(spentUsd.toFixed(6))} maxCostUsd=${maxCostUsd ?? "não definido"} reserva/run=US$ ${safetyCostPerRunUsd}`,
    }),
    makeGate({
      name: "all_runs_measured",
      kind: "mandatory",
      passed: runsComplete,
      detail:
        `runs=${runs.length}/${expectedRuns}` +
        (budgetAbort
          ? ` (abortado por orçamento ${budgetAbort.duringRun ? "durante" : "antes de"} run após ${budgetAbort.afterRuns})`
          : ""),
    }),
    makeGate({
      name: "no_timeouts",
      kind: "mandatory",
      passed: noTimeouts,
      detail: `timeouts=${runs.filter((run) => run.timedOut).length}`,
    }),
    makeGate({
      name: "complete_artifacts",
      kind: "mandatory",
      passed: completeArtifacts,
      detail: `artefatos completos em ${runs.filter((run) => criteriaByTask[run.taskID]?.every((key) => key in run.acceptance.criteria)).length}/${runs.length} runs`,
    }),
  ];

  const zeroCostAllArms = spentUsd === 0 && maxCostUsd === 0;
  const informativeGates: GateResult[] = [
    makeGate({
      name: "acceptance_observed",
      kind: "informative",
      passed: runs.some((run) => run.acceptance.passed),
      detail: opts.groups
        .map((group) => `${group}: ${summary[group]!.fullApprovals}/${summary[group]!.n} (${(summary[group]!.fullApprovalRate * 100).toFixed(1)}%) score=${summary[group]!.avgPartialScore}`)
        .join(" | "),
    }),
    makeGate({
      name: "tokens_observed",
      kind: "informative",
      passed: runs.every((run) => run.tokens.totalWithCache >= 0),
      value: Number(runs.reduce((total, run) => total + run.tokens.totalWithCache, 0)),
      detail: opts.groups
        .map(
          (group) =>
            `${group}: input+output=${summary[group]!.tokens.inputPlusOutput} totalSemCache=${summary[group]!.tokens.total} totalComCache=${summary[group]!.tokens.totalWithCache} cacheRead=${summary[group]!.tokens.cacheRead} cacheWrite=${summary[group]!.tokens.cacheWrite}`,
        )
        .join(" | "),
    }),
    makeNumericGate({
      name: "cost_observed",
      kind: "informative",
      value: Number(spentUsd.toFixed(6)),
      threshold: 0,
      op: ">=",
      detail: `spentUsd=${Number(spentUsd.toFixed(6))} maxCostUsd=${maxCostUsd ?? "não definido"}`,
      bothArmsZeroCost: zeroCostAllArms,
      zeroCostApplies: true,
    }),
    makeGate({
      name: "steps_observed",
      kind: "informative",
      passed: runs.length > 0,
      detail: opts.groups.map((group) => `${group}: avgSteps=${summary[group]!.avgSteps}`).join(" | "),
    }),
    makeGate({
      name: "time_observed",
      kind: "informative",
      passed: runs.length > 0,
      value: Number(runs.reduce((total, run) => total + run.durationMs, 0)),
      detail: opts.groups.map((group) => `${group}: avgDurationMs=${summary[group]!.avgDurationMs} totalMs=${summary[group]!.durationMs}`).join(" | "),
    }),
  ];

  const gates = { mandatory: mandatoryGates, informative: informativeGates };
  const passed = mandatoryGatesPassed(mandatoryGates);
  const isolationAggregate = {
    memoryEnabled: true,
    allRunsIsolated: allIsolated,
    checksPerRun: runs.map((run) => ({
      taskID: run.taskID,
      group: run.group,
      repetition: run.repetition,
      passed: run.isolation.passed,
      checks: run.isolation.checks,
      pluginPolicy: run.isolation.pluginPolicy,
    })),
    lastRun: runs.length > 0 ? runs[runs.length - 1]!.isolation : null,
  };
  const report = {
    benchmark: "p2-06-opencode",
    mode: "live",
    live: true,
    passed,
    protocol: opts.protocol,
    exploratory: opts.exploratory,
    warnings: [...design.warnings],
    seed: opts.seed,
    model: MODEL,
    modelIsFree: MODEL_IS_FREE,
    groups: opts.groups,
    tasks: selectedTasks.map((task) => task.id),
    taskSources: design.taskSources,
    repetitions: opts.repetitions,
    order: opts.order,
    plannedRuns: expectedRuns,
    plannedOrder,
    seedMatrix,
    timeoutMs: TIMEOUT_MS,
    maxCostUsd: maxCostUsd ?? null,
    safetyCostPerRunUsd,
    spentUsd: Number(spentUsd.toFixed(6)),
    ...(budgetAbort ? { budgetAbort } : {}),
    version: design.version,
    neural: design.neural,
    metadata: { ...design.metadata, projectDir: projectMeta, project: projectMeta },
    tokenDefinitions: TOKEN_METRIC_DEFINITIONS,
    isolation: isolationAggregate,
    config: {
      agent: "software-engineer",
      pluginMemd: true,
      attentionDeterministic: true,
      groupConfigs: design.groupConfigs,
      criteria: design.criteria,
    },
    gates,
    gainGates: "deferred_to_protocol_analysis (ver docs/PROTOCOLO-P2-06.md)",
    summary,
    pairDeltas,
    runs,
  };
  if (opts.outReport) writeFileSync(resolve(opts.outReport), `${JSON.stringify(report, null, 2)}\n`);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`\nP2-06 A–E (${MODEL}) — ${passed ? "MEDIÇÃO BÁSICA OK" : "MEDIÇÃO BÁSICA FALHOU"}`);
    console.log(`Protocolo: ${opts.protocol} · exploratory=${opts.exploratory} · seed=${opts.seed}`);
    for (const warning of report.warnings) console.log(`AVISO: ${warning}`);
    for (const kind of ["mandatory", "informative"] as const) {
      console.log(`Portões ${kind}:`);
      for (const gate of gates[kind]) {
        const symbol = gate.status === "pass" ? "✓" : gate.status === "not_applicable" ? "–" : "✗";
        console.log(`${symbol} [${kind}] ${gate.name}: ${gate.detail}`);
      }
    }
    for (const group of opts.groups) {
      const data = summary[group]!;
      console.log(
        `· ${group}: n=${data.n} aprovações=${data.fullApprovals} (${(data.fullApprovalRate * 100).toFixed(1)}%) scoreMédio=${data.avgPartialScore} claimsIncorretos=${data.incorrectClaims} tokens[in+out=${data.tokens.inputPlusOutput}, semCache=${data.tokens.total}, comCache=${data.tokens.totalWithCache}, cacheR/W=${data.tokens.cacheRead}/${data.tokens.cacheWrite}] tempo=${data.durationMs}ms custo=$${data.costUsd} custo/aprovada=${data.costPerApprovedUsd === null ? "null (sem aprovação)" : `$${data.costPerApprovedUsd}`} passosMédios=${data.avgSteps}`,
      );
    }
    for (const pair of pairDeltas.summary) {
      console.log(
        `· delta ${pair.pair} (n=${pair.n}): aprovação=${pair.fullApprovalDelta.mean}±${pair.fullApprovalDelta.std} score=${pair.scoreDelta.mean}±${pair.scoreDelta.std} tokens=${pair.tokensDelta.mean}±${pair.tokensDelta.std} tokensComCache=${pair.tokensWithCacheDelta.mean}±${pair.tokensWithCacheDelta.std} tempo=${pair.durationMsDelta.mean}±${pair.durationMsDelta.std}ms custo=$${pair.costUsdDelta.mean}±$${pair.costUsdDelta.std}`,
      );
    }
    console.log(`· custo total: US$ ${spentUsd.toFixed(6)}${maxCostUsd !== null ? ` / US$ ${maxCostUsd}` : ""}`);
  }
  process.exitCode = passed ? 0 : 1;
}

if (import.meta.main) void main();
