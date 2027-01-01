/**
 * E15 (v0.9) — baselines congelados, check e compare offline de artefatos reproduzíveis.
 *
 * Uso:
 *   bun scripts/reproducible-baselines.ts --check [--root <dir>]
 *   bun scripts/reproducible-baselines.ts --compare [--root <dir>]
 *   bun scripts/reproducible-baselines.ts --collect [--root <dir>]   (manual; nunca em CI)
 *
 * --check valida offline e somente leitura o manifesto `bench/baselines/v09/manifest.json`
 * e os artefatos compactos congelados dos benchmarks determinísticos v0.9
 * (`projeto-h-eval` E12, `synthetic-specializations` E13,
 * `synthetic-strategies-attention` E14): schema, caminhos/path traversal, nomes e
 * extensões proibidos, ausência, bytes/sha256, hash interno da projeção, arquivo
 * extra não listado, limites (256 KB por arquivo / 2 MB total), segredos
 * (`scanSecrets`) e privacidade (sem homedir/tmpdir/URLs/dados reais).
 *
 * --compare executa os benchmarks determinísticos v0.9 em memória (offline, sem
 * LLM/rede/daemon/banco real), projeta métricas/gates/hashes e compara com os
 * baselines congelados. Qualquer drift/tamper resulta em exit != 0.
 *
 * --collect é explícito/manual (não roda em CI) e grava os artefatos/manifesto
 * no diretório indicado, recusando baselines não verdes, segredos ou excesso de
 * tamanho.
 *
 * Família de comparabilidade: `v0.9-synthetic-deterministic`. Não é comparável
 * ao baseline congelado E10 do `alias-recall` (fixture 28/28) nem a medições
 * históricas/live. Sem alegação de ganho cognitivo.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { scanSecrets } from "./versioned-results.ts";
import { runProjetoHEval } from "../memd/src/cognition/projeto-h-eval.ts";
import { runSyntheticSpecializationBench } from "../bench/synthetic-specializations.ts";
import { runSyntheticStrategiesAttentionBench } from "../memd/src/cognition/synthetic-strategies-attention.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const BASELINES_SCHEMA = 1 as const;
export const BASELINES_FAMILY = "v0.9-synthetic-deterministic" as const;
export const BASELINES_DIR_REL = "bench/baselines/v09";
export const BASELINES_MANIFEST_REL = `${BASELINES_DIR_REL}/manifest.json`;
export const BASE_REVISION_COMMIT = "e328e89a5c37f2a8be78ec1a3cceeb04a2b8f2be";
export const BASE_REVISION_SHORT = "e328e89";
export const WORKTREE_STATE = "uncommitted-v0.9";
export const MAX_BASELINE_FILE_BYTES = 256 * 1024;
export const MAX_BASELINE_TOTAL_BYTES = 2 * 1024 * 1024;
export const BASELINE_FILE_LIMIT_MB = 2;

const FORBIDDEN_BASENAMES = new Set(["projects.jsonl", "calls.jsonl", "state.json", "memoria.db"]);
const FORBIDDEN_EXTENSIONS = new Set([".err", ".exit", ".log", ".db", ".sqlite"]);
const NON_ARTIFACT_FILES = new Set(["manifest.json"]);

export type BenchmarkName = "projeto-h-eval" | "synthetic-specializations" | "synthetic-strategies-attention";

export const BENCHMARK_NAMES: readonly BenchmarkName[] = [
  "projeto-h-eval",
  "synthetic-specializations",
  "synthetic-strategies-attention",
];

export const BENCHMARK_COMMANDS: Record<BenchmarkName, string> = {
  "projeto-h-eval": "bun bench/projeto-h-eval.ts --json",
  "synthetic-specializations": "bun bench/synthetic-specializations.ts --json",
  "synthetic-strategies-attention": "bun bench/synthetic-strategies-attention.ts --json",
};

export interface SourceRevision {
  baseCommit: string;
  baseDescription: string;
  worktreeState: string;
  artifactCommit: null;
  note: string;
}

export interface BaselineComparability {
  family: string;
  scope: string;
  comparableWith: string[];
  notComparableWith: string[];
  requires: string[];
  noCognitiveGainClaim: true;
  syntheticData: true;
  offline: true;
  live: false;
  historical: false;
}

export interface BaselineGates {
  total: number;
  passed: number;
  failed: number;
  failedNames: string[];
  allPassed: boolean;
}

export interface BaselineProjection {
  benchmark: BenchmarkName;
  protocolVersion: string;
  nowMs: number;
  seed: string | number | null;
  seedPolicy: string;
  reportHash: string;
  reportManifest: string | null;
  metrics: Record<string, unknown>;
  gates: BaselineGates;
  passed: boolean;
  reproducible: boolean;
}

export interface BaselineArtifact {
  schema: number;
  identity: string;
  family: string;
  benchmark: BenchmarkName;
  protocolVersion: string;
  nowMs: number;
  seed: string | number | null;
  command: string;
  sourceRevision: SourceRevision;
  comparability: BaselineComparability;
  limits: string[];
  projection: BaselineProjection;
  hash: string;
}

export interface ManifestArtifactEntry {
  path: string;
  sha256: string;
  bytes: number;
  benchmark: BenchmarkName;
  protocolVersion: string;
  nowMs: number;
  seed: string | number | null;
  command: string;
  projectionHash: string;
  sourceRevision: SourceRevision;
  comparability: BaselineComparability;
  limits: string[];
}

export interface BaselinesManifest {
  schema: number;
  generatedBy: string;
  family: string;
  policy: {
    maxFileBytes: number;
    maxTotalBytes: number;
    excludedNames: string[];
    excludedExtensions: string[];
  };
  artifacts: ManifestArtifactEntry[];
}

export interface BaselinesCheckResult {
  ok: boolean;
  exitCode: number;
  errors: string[];
  divergences: string[];
  message: string;
  artifacts: number;
  totalBytes: number;
  benchmarks: string[];
}

export interface BaselineCompareEntry {
  benchmark: string;
  ok: boolean;
  hash: string;
  baselineHash: string;
  gatesPassed: number;
  gatesTotal: number;
  passed: boolean;
  reproducible: boolean;
  divergences: number;
}

export interface BaselinesCompareResult {
  ok: boolean;
  exitCode: number;
  errors: string[];
  divergences: string[];
  message: string;
  check: BaselinesCheckResult;
  baselines: BaselineCompareEntry[];
}

export interface BaselinesCollectResult extends BaselinesCheckResult {
  collected: Array<{ path: string; benchmark: string; bytes: number; sha256: string; projectionHash: string }>;
}

const SOURCE_REVISION: SourceRevision = {
  baseCommit: BASE_REVISION_COMMIT,
  baseDescription: `v0.8 E10 checkpoint (${BASE_REVISION_SHORT})`,
  worktreeState: WORKTREE_STATE,
  artifactCommit: null,
  note:
    "Artefatos gerados no worktree v0.9 (E-SPAWN/E11–E14) sobre a base e328e89, sem commit próprio; nenhum commit é reivindicado para estes baselines.",
};

const COMPARABILITY: BaselineComparability = {
  family: BASELINES_FAMILY,
  scope:
    "baseline congelado determinístico/offline da suíte v0.9 (E12/E13/E14) em cenários sintéticos controlados",
  comparableWith: [
    "mesmo benchmark, mesma protocolVersion, mesmos cenários sintéticos (nowMs/seed fixos) e mesma métrica/gate deste baseline",
  ],
  notComparableWith: [
    "baseline congelado E10 do alias-recall (fixture 28/28) — família E10 separada, benchmark e fixture distintos",
    "baselines históricos/live (ex.: alias-recall E9 em cópia do banco real) — dados não sintéticos, fora desta família",
    "outros benchmarks v0.9 (projeto-h-eval, synthetic-specializations, synthetic-strategies-attention) entre si — cenários, protocolos e métricas distintos",
  ],
  requires: [
    "mesmo benchmark",
    "mesma protocolVersion",
    "mesmos cenários sintéticos (nowMs/seed fixos)",
    "mesma métrica/gate",
  ],
  noCognitiveGainClaim: true,
  syntheticData: true,
  offline: true,
  live: false,
  historical: false,
};

const COMMON_LIMIT =
  "Baseline congelado v0.9 (família v0.9-synthetic-deterministic): não comparável ao baseline E10 do alias-recall nem a medições históricas/live; dados sintéticos, sem alegação de ganho cognitivo.";

function isKnownBenchmark(value: unknown): value is BenchmarkName {
  return typeof value === "string" && (BENCHMARK_NAMES as readonly string[]).includes(value);
}

function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

/** JSON canônico com chaves ordenadas recursivamente (determinismo de hash/arquivo). */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const item = record[key];
    if (item === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${stableStringify(item)}`);
  }
  return `{${parts.join(",")}}`;
}

export function projectionHash(projection: unknown): string {
  return sha256Hex(stableStringify(projection));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function sanitizeText(value: unknown, max = 160): string {
  const raw = typeof value === "string" ? value : String(value);
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "?");
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

function toPosix(value: string): string {
  return value.split(sep).join("/");
}

export function baselinesDirFor(rootDir: string = ROOT): string {
  return join(rootDir, "bench", "baselines", "v09");
}

// ---------------------------------------------------------------------------
// Projeções compactas determinísticas (derivadas dos benchmarks v0.9)
// ---------------------------------------------------------------------------

interface BuiltProjection {
  projection: BaselineProjection;
  limits: string[];
}

function summarizeGates(entries: Array<{ name: string; passed: boolean }>, allPassed: boolean): BaselineGates {
  const failedNames = entries.filter((entry) => !entry.passed).map((entry) => entry.name);
  return {
    total: entries.length,
    passed: entries.length - failedNames.length,
    failed: failedNames.length,
    failedNames,
    allPassed: allPassed && failedNames.length === 0,
  };
}

function pickClassification(c: {
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  precision: number | null;
  recall: number | null;
  falsePositiveRate: number;
  falseNegativeRate: number;
  positiveScenarios: number;
  negativeScenarios: number;
  detectedPositiveScenarios: number;
  falsePositiveScenarios: number;
  trueNegativeScenarios: number;
}): Record<string, unknown> {
  return {
    tp: c.tp,
    fp: c.fp,
    fn: c.fn,
    tn: c.tn,
    precision: c.precision,
    recall: c.recall,
    falsePositiveRate: c.falsePositiveRate,
    falseNegativeRate: c.falseNegativeRate,
    positiveScenarios: c.positiveScenarios,
    negativeScenarios: c.negativeScenarios,
    detectedPositiveScenarios: c.detectedPositiveScenarios,
    falsePositiveScenarios: c.falsePositiveScenarios,
    trueNegativeScenarios: c.trueNegativeScenarios,
  };
}

function pickCost(c: {
  observationCalls: number;
  renderTokens: number;
  renderBytes: number;
  observationTokensEstimate: number;
  observationBytes: number;
  alerts: number;
  recommendations: number;
  llmCalls: number;
  auxTokens: number;
  costUsd: number;
  latencyMs: null;
}): Record<string, unknown> {
  return {
    observationCalls: c.observationCalls,
    renderTokens: c.renderTokens,
    renderBytes: c.renderBytes,
    observationTokensEstimate: c.observationTokensEstimate,
    observationBytes: c.observationBytes,
    alerts: c.alerts,
    recommendations: c.recommendations,
    llmCalls: c.llmCalls,
    auxTokens: c.auxTokens,
    costUsd: c.costUsd,
    latencyMs: null,
  };
}

function pickImpact(w: {
  attemptsAvoided: number;
  tokensSaved: number;
  minutesSaved: number;
  reworkReduced: number;
}): Record<string, unknown> {
  return {
    attemptsAvoided: w.attemptsAvoided,
    tokensSaved: w.tokensSaved,
    minutesSaved: w.minutesSaved,
    reworkReduced: w.reworkReduced,
  };
}

function runProjetoHProjection(): BuiltProjection {
  const first = runProjetoHEval();
  const second = runProjetoHEval();
  const reproducible =
    first.hash === second.hash &&
    first.manifestID === second.manifestID &&
    JSON.stringify(first) === JSON.stringify(second);

  const gateEntries = [
    { name: "authorityNone", passed: first.invariants.authorityNone },
    { name: "readOnly", passed: first.invariants.readOnly },
    { name: "appliedFalse", passed: first.invariants.appliedFalse },
    { name: "noAutomaticFocusPlanTaskChange", passed: first.invariants.noAutomaticFocusPlanTaskChange },
    { name: "noOfficialWrites", passed: first.invariants.noOfficialWrites },
    { name: "evidenceRefsTraceable", passed: first.invariants.evidenceRefsTraceable },
    { name: "deterministic", passed: first.invariants.deterministic },
    { name: "noLlmCalls", passed: first.invariants.noLlmCalls },
    { name: "noAuxTokens", passed: first.invariants.noAuxTokens },
    { name: "noCostUsd", passed: first.invariants.noCostUsd },
    {
      name: "scenarioInvariants",
      passed: first.invariants.scenarios.every((scenario) => scenario.ok),
    },
  ];
  const passed = first.invariants.allPassed && gateEntries.every((entry) => entry.passed);
  const projection: BaselineProjection = {
    benchmark: "projeto-h-eval",
    protocolVersion: first.evaluation.version,
    nowMs: first.evaluation.generatedAt,
    seed: null,
    seedPolicy: "sem PRNG; cenários sintéticos pré-registrados e relógio fixo (EVAL_NOW_MS)",
    reportHash: first.hash,
    reportManifest: first.manifestID,
    metrics: {
      scenarios: first.scenarios.length,
      scenarioIds: first.scenarios.map((scenario) => scenario.id),
      baseline: pickClassification(first.baseline.classification),
      supervised: pickClassification(first.supervised.classification),
      comparison: {
        tpDelta: first.comparison.tpDelta,
        fpDelta: first.comparison.fpDelta,
        fnDelta: first.comparison.fnDelta,
        tnDelta: first.comparison.tnDelta,
        precisionBaseline: first.comparison.precisionBaseline,
        precisionSupervised: first.comparison.precisionSupervised,
        precisionDelta: first.comparison.precisionDelta,
        recallBaseline: first.comparison.recallBaseline,
        recallSupervised: first.comparison.recallSupervised,
        recallDelta: first.comparison.recallDelta,
        falsePositiveRateBaseline: first.comparison.falsePositiveRateBaseline,
        falsePositiveRateSupervised: first.comparison.falsePositiveRateSupervised,
        falsePositiveRateDelta: first.comparison.falsePositiveRateDelta,
        falseNegativeRateBaseline: first.comparison.falseNegativeRateBaseline,
        falseNegativeRateSupervised: first.comparison.falseNegativeRateSupervised,
        falseNegativeRateDelta: first.comparison.falseNegativeRateDelta,
        observedFalseNegatives: first.comparison.observedFalseNegatives,
        observedFalsePositives: first.comparison.observedFalsePositives,
      },
      cost: {
        baseline: pickCost(first.cost.baseline),
        supervised: pickCost(first.cost.supervised),
        delta: pickCost(first.cost.delta),
        overheadTokensPerCorrectAlert: first.cost.overheadTokensPerCorrectAlert,
        simulatedTokensSavedOverRenderTokens: first.cost.simulatedTokensSavedOverRenderTokens,
      },
      work: {
        baseline: pickImpact(first.work.baseline),
        supervised: pickImpact(first.work.supervised),
        delta: pickImpact(first.work.delta),
        unrealizedFromFalseNegatives: pickImpact(first.work.unrealizedFromFalseNegatives),
        netTokensAfterSupervisionCost: first.work.netTokensAfterSupervisionCost,
        simulated: true,
        counterfactual: true,
      },
      scenarioInvariants: {
        total: first.invariants.scenarios.length,
        passed: first.invariants.scenarios.filter((scenario) => scenario.ok).length,
      },
    },
    gates: summarizeGates(gateEntries, passed),
    passed,
    reproducible,
  };
  return { projection, limits: [...first.limitations, COMMON_LIMIT] };
}

function runSyntheticSpecializationsProjection(): BuiltProjection {
  const report = runSyntheticSpecializationBench();
  const gateEntries = report.gates.map((item) => ({ name: item.name, passed: item.passed }));
  const passed = report.passed && gateEntries.every((entry) => entry.passed);
  const projection: BaselineProjection = {
    benchmark: "synthetic-specializations",
    protocolVersion: report.protocolVersion,
    nowMs: report.nowMs,
    seed: "seed-42",
    seedPolicy: "seed base 'seed-42'; cenários usam seed-<id> e relógio fixo (FIXED_NOW)",
    reportHash: report.hash,
    reportManifest: null,
    metrics: {
      scenarios: report.scenarios,
      proposals: report.proposals,
      tokens: report.tokens,
      isolation: report.isolation,
      proofSeparation: report.proofSeparation,
      determinism: report.determinism,
      flags: {
        syntheticData: report.syntheticData,
        evidence: report.evidence,
        isProof: report.isProof,
        offline: report.offline,
        llmCalls: report.llmCalls,
        networkCalls: report.networkCalls,
      },
    },
    gates: summarizeGates(gateEntries, passed),
    passed,
    reproducible: report.reproducible,
  };
  const limits = [
    "Cenário sintético controlado em Store(':memory:') com relógio fixo; não representa sessões reais, produção ou OpenCode.",
    "Sem LLM, rede ou escrita no estado oficial (~/.memd); llmCalls=0, networkCalls=0.",
    "Dado sintético não é prova/evidência real (evidence=false, isProof=false); não há alegação de ganho cognitivo.",
    "Métricas de tokens, isolamento e separação de prova valem apenas para os cenários pré-registrados deste benchmark.",
    COMMON_LIMIT,
  ];
  return { projection, limits };
}

function runSyntheticStrategiesAttentionProjection(): BuiltProjection {
  const report = runSyntheticStrategiesAttentionBench();
  const gateEntries = report.gates.map((item) => ({
    name: `${item.scenario}:${item.name}`,
    passed: item.passed,
  }));
  const passed = report.passed && gateEntries.every((entry) => entry.passed);
  const projection: BaselineProjection = {
    benchmark: "synthetic-strategies-attention",
    protocolVersion: report.protocolVersion,
    nowMs: report.nowMs,
    seed: report.seed,
    seedPolicy: "seed fixo 42; relógio fixo (SYNTHETIC_SA_NOW_MS)",
    reportHash: report.hash,
    reportManifest: report.manifest,
    metrics: {
      metrics: {
        scenarioCount: report.metrics.scenarioCount,
        attentionScenarios: report.metrics.attentionScenarios,
        strategiesScenarios: report.metrics.strategiesScenarios,
        scenariosPassed: report.metrics.scenariosPassed,
        scenariosFailed: report.metrics.scenariosFailed,
        scenarioGatesTotal: report.metrics.scenarioGatesTotal,
        scenarioGatesPassed: report.metrics.scenarioGatesPassed,
        scenarioGatesFailed: report.metrics.scenarioGatesFailed,
        scenarioGatePassRate: report.metrics.scenarioGatePassRate,
        attentionScenarioGatesPassed: report.metrics.attentionScenarioGatesPassed,
        strategiesScenarioGatesPassed: report.metrics.strategiesScenarioGatesPassed,
        gatesTotal: report.metrics.gatesTotal,
        gatesPassed: report.metrics.gatesPassed,
        gatesFailed: report.metrics.gatesFailed,
        gatePassRate: report.metrics.gatePassRate,
        attentionWeightsUnchanged: report.metrics.attentionWeightsUnchanged,
        neuralDisabled: report.metrics.neuralDisabled,
        rlDisabled: report.metrics.rlDisabled,
        llmCalls: report.metrics.llmCalls,
        networkCalls: report.metrics.networkCalls,
      },
      scenarioResults: report.scenarios.map((scenario) => ({
        id: scenario.id,
        domain: scenario.domain,
        passed: scenario.passed,
        gatesTotal: scenario.gates.length,
        gatesPassed: scenario.gates.filter((gate) => gate.passed).length,
        observed: scenario.observed,
      })),
      flags: {
        syntheticData: report.syntheticData,
        simulated: report.simulated,
        noCognitiveGainClaim: report.noCognitiveGainClaim,
        evidence: report.evidence,
        offline: report.offline,
        llmCalls: report.llmCalls,
        networkCalls: report.networkCalls,
      },
    },
    gates: summarizeGates(gateEntries, passed),
    passed,
    reproducible: report.reproducible,
  };
  return { projection, limits: [...report.limits, COMMON_LIMIT] };
}

function builtProjectionFor(benchmark: BenchmarkName): BuiltProjection {
  switch (benchmark) {
    case "projeto-h-eval":
      return runProjetoHProjection();
    case "synthetic-specializations":
      return runSyntheticSpecializationsProjection();
    case "synthetic-strategies-attention":
      return runSyntheticStrategiesAttentionProjection();
  }
}

// ---------------------------------------------------------------------------
// Segredos e privacidade
// ---------------------------------------------------------------------------

const DIGEST_KEYS = new Set([
  "hash",
  "sha256",
  "reportHash",
  "reportManifest",
  "projectionHash",
  "manifest",
  "baseCommit",
  "commit",
]);

function isDigestField(key: string | undefined, value: unknown): boolean {
  if (!key || !DIGEST_KEYS.has(key) || typeof value !== "string") return false;
  if (/^[0-9a-f]{40,64}$/.test(value)) return true;
  if ((key === "reportManifest" || key === "manifest") && /(?:^|:)[0-9a-f]{40,64}$/.test(value)) {
    return true;
  }
  return false;
}

function collectScanStrings(value: unknown, key: string | undefined, out: string[]): void {
  if (isDigestField(key, value)) return;
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectScanStrings(item, undefined, out);
    return;
  }
  if (isRecord(value)) {
    for (const [childKey, child] of Object.entries(value)) {
      collectScanStrings(child, childKey, out);
    }
  }
}

/**
 * `scanSecrets` sobre os valores textuais do artefato/manifesto, ignorando apenas
 * valores em campos de digest conhecidos (SHA-1/SHA-256 hex são identificadores
 * públicos). Qualquer outro token/segredo sintético ou real continua detectado.
 */
export function scanBaselineSecrets(value: unknown): string | null {
  if (typeof value === "string") {
    const parsed = tryParseJson(value);
    if (parsed !== undefined) return scanBaselineSecrets(parsed);
    return scanSecrets(value);
  }
  const strings: string[] = [];
  collectScanStrings(value, undefined, strings);
  return scanSecrets(strings.join("\n"));
}

const PRIVATE_DATA_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: "home-path", regex: /\/(?:Users|home)\/[A-Za-z0-9._-]+/ },
  { name: "temp-path", regex: /\/(?:tmp|var\/folders)\// },
  { name: "windows-user-path", regex: /[A-Za-z]:\\Users\\/ },
  { name: "private-url", regex: /\b(?:https?|file):\/\//i },
  { name: "private-key", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

export function scanPrivateData(text: string): string | null {
  const home = homedir();
  if (home && home !== "/" && text.includes(home)) return "homedir";
  const temp = tmpdir();
  if (temp && temp !== "/" && text.includes(temp)) return "tmpdir";
  for (const pattern of PRIVATE_DATA_PATTERNS) {
    if (pattern.regex.test(text)) return pattern.name;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Validação do artefato/manifesto
// ---------------------------------------------------------------------------

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function validateComparability(value: unknown, rel: string): string[] {
  const issues: string[] = [];
  if (!isRecord(value)) return [`comparabilidade ausente/inválida: ${rel}`];
  if (value.family !== BASELINES_FAMILY) issues.push(`família de comparabilidade inválida: ${rel}`);
  if (typeof value.scope !== "string" || value.scope.trim().length === 0) {
    issues.push(`escopo de comparabilidade ausente: ${rel}`);
  }
  if (!isStringArray(value.comparableWith) || value.comparableWith.length === 0) {
    issues.push(`comparável-com ausente: ${rel}`);
  }
  if (!isStringArray(value.requires) || value.requires.length === 0) {
    issues.push(`requisitos de comparabilidade ausentes: ${rel}`);
  }
  if (!isStringArray(value.notComparableWith) || value.notComparableWith.length === 0) {
    issues.push(`não-comparável-com ausente: ${rel}`);
  } else {
    const joined = value.notComparableWith.join(" ");
    if (!/alias-recall/i.test(joined)) {
      issues.push(`comparabilidade não declara separação do alias-recall E10: ${rel}`);
    }
    if (!/E10/i.test(joined)) {
      issues.push(`comparabilidade não declara separação da família E10: ${rel}`);
    }
    if (!/hist[oó]ric|live/i.test(joined)) {
      issues.push(`comparabilidade não declara exclusão de histórico/live: ${rel}`);
    }
  }
  if (value.noCognitiveGainClaim !== true) issues.push(`comparabilidade deve declarar noCognitiveGainClaim=true: ${rel}`);
  if (value.syntheticData !== true) issues.push(`comparabilidade deve declarar syntheticData=true: ${rel}`);
  if (value.offline !== true) issues.push(`comparabilidade deve declarar offline=true: ${rel}`);
  if (value.live !== false) issues.push(`comparabilidade deve declarar live=false: ${rel}`);
  if (value.historical !== false) issues.push(`comparabilidade deve declarar historical=false: ${rel}`);
  return issues;
}

function validateSourceRevision(value: unknown, rel: string): string[] {
  const issues: string[] = [];
  if (!isRecord(value)) return [`sourceRevision ausente/inválido: ${rel}`];
  if (value.baseCommit !== BASE_REVISION_COMMIT) {
    issues.push(`sourceRevision.baseCommit deve ser a base honesta ${BASE_REVISION_SHORT}: ${rel}`);
  }
  if (typeof value.baseDescription !== "string" || value.baseDescription.trim().length === 0) {
    issues.push(`sourceRevision.baseDescription ausente: ${rel}`);
  }
  if (value.worktreeState !== WORKTREE_STATE) {
    issues.push(`sourceRevision.worktreeState deve indicar worktree v0.9 não commitado: ${rel}`);
  }
  if (value.artifactCommit !== null) {
    issues.push(`sourceRevision.artifactCommit deve ser null (sem commit inventado): ${rel}`);
  }
  if (typeof value.note !== "string" || value.note.trim().length === 0) {
    issues.push(`sourceRevision.note ausente: ${rel}`);
  }
  return issues;
}

function validateGates(value: unknown, rel: string): string[] {
  const issues: string[] = [];
  if (!isRecord(value)) return [`gates ausentes/inválidos: ${rel}`];
  const { total, passed, failed, failedNames, allPassed } = value;
  if (typeof total !== "number" || !Number.isInteger(total) || total <= 0) {
    issues.push(`gates.total inválido: ${rel}`);
  }
  if (typeof passed !== "number" || !Number.isInteger(passed) || passed < 0) {
    issues.push(`gates.passed inválido: ${rel}`);
  }
  if (typeof failed !== "number" || !Number.isInteger(failed) || failed < 0) {
    issues.push(`gates.failed inválido: ${rel}`);
  }
  if (!isStringArray(failedNames)) {
    issues.push(`gates.failedNames inválido: ${rel}`);
  } else if (typeof failed === "number" && failedNames.length !== failed) {
    issues.push(`gates.failed diverge de failedNames: ${rel}`);
  }
  if (typeof total === "number" && typeof passed === "number" && typeof failed === "number" && total !== passed + failed) {
    issues.push(`gates.total diverge de passed+failed: ${rel}`);
  }
  if (typeof allPassed !== "boolean") {
    issues.push(`gates.allPassed inválido: ${rel}`);
  } else if (typeof failed === "number" && allPassed !== (failed === 0)) {
    issues.push(`gates.allPassed inconsistente com gates.failed: ${rel}`);
  }
  return issues;
}

function validateArtifactContent(artifact: unknown, rel: string): string[] {
  const issues: string[] = [];
  if (!isRecord(artifact)) return [`artefato inválido (objeto JSON esperado): ${rel}`];
  if (artifact.schema !== BASELINES_SCHEMA) issues.push(`esquema de artefato não reconhecido: ${rel}`);
  if (artifact.family !== BASELINES_FAMILY) issues.push(`família de artefato inválida: ${rel}`);
  const benchmark = artifact.benchmark;
  if (!isKnownBenchmark(benchmark)) {
    issues.push(`benchmark desconhecido/inválido no artefato: ${rel}`);
  } else {
    if (artifact.identity !== `v09:${benchmark}`) issues.push(`identidade inválida no artefato: ${rel}`);
    if (artifact.command !== BENCHMARK_COMMANDS[benchmark]) {
      issues.push(`comando de reprodução divergente do esperado: ${rel}`);
    }
  }
  if (typeof artifact.protocolVersion !== "string" || artifact.protocolVersion.length === 0) {
    issues.push(`protocolVersion ausente/inválida: ${rel}`);
  }
  if (typeof artifact.nowMs !== "number" || !Number.isFinite(artifact.nowMs)) {
    issues.push(`nowMs ausente/inválido: ${rel}`);
  }
  if (
    !(
      artifact.seed === null ||
      typeof artifact.seed === "string" ||
      (typeof artifact.seed === "number" && Number.isFinite(artifact.seed))
    )
  ) {
    issues.push(`seed inválido: ${rel}`);
  }
  issues.push(...validateSourceRevision(artifact.sourceRevision, rel));
  issues.push(...validateComparability(artifact.comparability, rel));
  if (!isStringArray(artifact.limits) || artifact.limits.length === 0) {
    issues.push(`limites ausentes/inválidos: ${rel}`);
  }
  const projection = artifact.projection;
  if (!isRecord(projection)) {
    issues.push(`projeção ausente/inválida: ${rel}`);
    return issues;
  }
  if (projection.benchmark !== benchmark) issues.push(`projeção com benchmark divergente: ${rel}`);
  if (projection.protocolVersion !== artifact.protocolVersion) {
    issues.push(`projeção com protocolVersion divergente: ${rel}`);
  }
  if (projection.nowMs !== artifact.nowMs) issues.push(`projeção com nowMs divergente: ${rel}`);
  if (projection.seed !== artifact.seed) issues.push(`projeção com seed divergente: ${rel}`);
  if (typeof projection.seedPolicy !== "string" || projection.seedPolicy.length === 0) {
    issues.push(`projeção sem seedPolicy: ${rel}`);
  }
  if (typeof projection.reportHash !== "string" || projection.reportHash.length === 0) {
    issues.push(`projeção sem reportHash: ${rel}`);
  }
  if (!(projection.reportManifest === null || typeof projection.reportManifest === "string")) {
    issues.push(`projeção com reportManifest inválido: ${rel}`);
  }
  if (!isRecord(projection.metrics) || Object.keys(projection.metrics).length === 0) {
    issues.push(`projeção sem métricas: ${rel}`);
  }
  issues.push(...validateGates(projection.gates, rel));
  if (typeof projection.passed !== "boolean") issues.push(`projeção com passed inválido: ${rel}`);
  if (typeof projection.reproducible !== "boolean") issues.push(`projeção com reproducible inválido: ${rel}`);
  if (isRecord(projection.gates) && projection.gates.allPassed !== projection.passed) {
    issues.push(`projeção.passed diverge de gates.allPassed: ${rel}`);
  }
  if (projection.passed !== true) issues.push(`baseline congelado não está verde (passed=false): ${rel}`);
  if (projection.reproducible !== true) {
    issues.push(`baseline congelado não é reproduzível (reproducible=false): ${rel}`);
  }
  const expectedHash = projectionHash(projection);
  if (artifact.hash !== expectedHash) {
    issues.push(`hash interno da projeção divergente: ${rel}`);
  }
  return issues;
}

function validateManifestMetadata(
  entry: Record<string, unknown>,
  artifact: Record<string, unknown>,
  rel: string,
): string[] {
  const issues: string[] = [];
  if (entry.benchmark !== artifact.benchmark) issues.push(`metadados do manifesto: benchmark divergente: ${rel}`);
  if (entry.protocolVersion !== artifact.protocolVersion) {
    issues.push(`metadados do manifesto: protocolVersion divergente: ${rel}`);
  }
  if (entry.nowMs !== artifact.nowMs) issues.push(`metadados do manifesto: nowMs divergente: ${rel}`);
  if (entry.seed !== artifact.seed) issues.push(`metadados do manifesto: seed divergente: ${rel}`);
  if (entry.command !== artifact.command) issues.push(`metadados do manifesto: command divergente: ${rel}`);
  if (entry.projectionHash !== artifact.hash) {
    issues.push(`metadados do manifesto: projectionHash divergente: ${rel}`);
  }
  if (stableStringify(entry.sourceRevision) !== stableStringify(artifact.sourceRevision)) {
    issues.push(`metadados do manifesto: sourceRevision divergente: ${rel}`);
  }
  if (stableStringify(entry.comparability) !== stableStringify(artifact.comparability)) {
    issues.push(`metadados do manifesto: comparability divergente: ${rel}`);
  }
  if (stableStringify(entry.limits) !== stableStringify(artifact.limits)) {
    issues.push(`metadados do manifesto: limits divergente: ${rel}`);
  }
  return issues;
}

function forbiddenNameForArtifact(
  rel: string,
  extraNames?: Set<string>,
  extraExtensions?: Set<string>,
): string | null {
  const name = basename(rel);
  if (FORBIDDEN_BASENAMES.has(name) || extraNames?.has(name)) return `nome proibido (${name})`;
  const ext = extname(name);
  if (FORBIDDEN_EXTENSIONS.has(ext) || extraExtensions?.has(ext)) return `extensão proibida (${ext})`;
  return null;
}

function baselineCheckBase(): BaselinesCheckResult {
  return {
    ok: false,
    exitCode: 1,
    errors: [],
    divergences: [],
    message: "",
    artifacts: 0,
    totalBytes: 0,
    benchmarks: [],
  };
}

/**
 * Verificação offline e somente leitura do manifesto/artefatos de baseline v0.9.
 * Aceita `rootDir` alternativo (tmpdir em testes) sem tocar o repositório real.
 */
export function checkReproducibleBaselines(rootDir: string = ROOT): BaselinesCheckResult {
  const dir = baselinesDirFor(rootDir);
  const manifestPath = join(dir, "manifest.json");
  const base = baselineCheckBase();

  if (!existsSync(manifestPath)) {
    return { ...base, errors: [`manifesto ausente: ${BASELINES_MANIFEST_REL}`] };
  }
  const manifestText = readFileSync(manifestPath, "utf8");
  const parsedManifest = tryParseJson(manifestText);
  if (parsedManifest === undefined) {
    return { ...base, errors: ["manifesto inválido: JSON malformado"] };
  }
  if (
    !isRecord(parsedManifest) ||
    parsedManifest.schema !== BASELINES_SCHEMA ||
    parsedManifest.family !== BASELINES_FAMILY ||
    typeof parsedManifest.generatedBy !== "string" ||
    !Array.isArray(parsedManifest.artifacts) ||
    !isRecord(parsedManifest.policy)
  ) {
    return { ...base, errors: ["esquema de manifesto não reconhecido"] };
  }
  const policy = parsedManifest.policy;
  if (
    typeof policy.maxFileBytes !== "number" ||
    !Number.isFinite(policy.maxFileBytes) ||
    typeof policy.maxTotalBytes !== "number" ||
    !Number.isFinite(policy.maxTotalBytes) ||
    !isStringArray(policy.excludedNames) ||
    !isStringArray(policy.excludedExtensions)
  ) {
    return { ...base, errors: ["esquema de manifesto não reconhecido (policy inválida)"] };
  }

  const extraNames = new Set(policy.excludedNames.filter((item) => item.length > 0));
  const extraExtensions = new Set(policy.excludedExtensions.filter((item) => item.length > 0));
  const manifestSecret = scanBaselineSecrets(parsedManifest);
  if (manifestSecret) {
    base.divergences.push(`possível segredo no manifesto (${manifestSecret})`);
  }
  const manifestPrivacy = scanPrivateData(manifestText);
  if (manifestPrivacy) {
    base.divergences.push(`possível dado privado no manifesto (${manifestPrivacy})`);
  }

  const divergences: string[] = [];
  const listed = new Set<string>();
  const benchmarks: string[] = [];
  let totalBytes = 0;

  for (const rawEntry of parsedManifest.artifacts as unknown[]) {
    if (!isRecord(rawEntry)) {
      divergences.push(`entrada inválida no manifesto: ${sanitizeText(rawEntry)}`);
      continue;
    }
    const rel = rawEntry.path;
    if (
      typeof rel !== "string" ||
      rel.length === 0 ||
      rel.startsWith("/") ||
      rel.includes("\\") ||
      rel.split("/").includes("..") ||
      rel === "."
    ) {
      divergences.push(`caminho inválido no manifesto: ${sanitizeText(rel)}`);
      continue;
    }
    const abs = join(dir, rel);
    const inside = relative(dir, abs);
    if (inside.startsWith("..") || inside.length === 0) {
      divergences.push(
        `caminho inválido no manifesto (fora do diretório de baselines): ${sanitizeText(rel)}`,
      );
      continue;
    }
    if (listed.has(rel)) {
      divergences.push(`entrada duplicada no manifesto: ${sanitizeText(rel)}`);
      continue;
    }
    listed.add(rel);
    const forbidden = forbiddenNameForArtifact(rel, extraNames, extraExtensions);
    if (forbidden) {
      divergences.push(`nome/extensão proibida no manifesto: ${sanitizeText(rel)} (${forbidden})`);
      continue;
    }
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      divergences.push(`ausente: ${rel}`);
      continue;
    }
    const buf = readFileSync(abs);
    totalBytes += buf.length;
    if (buf.length !== rawEntry.bytes) {
      divergences.push(`bytes divergentes: ${rel} (manifesto=${String(rawEntry.bytes)}, arquivo=${buf.length})`);
    }
    const digest = sha256Hex(buf);
    if (digest !== rawEntry.sha256) {
      divergences.push(`sha256 divergente: ${rel} (manifesto=${String(rawEntry.sha256)}, arquivo=${digest})`);
    }
    if (buf.length > MAX_BASELINE_FILE_BYTES) {
      divergences.push(`arquivo acima do limite de 256 KB: ${rel} (${buf.length} bytes)`);
    }
    const text = buf.toString("utf8");
    const parsedArtifact = tryParseJson(text);
    const secret = scanBaselineSecrets(parsedArtifact === undefined ? text : parsedArtifact);
    if (secret) {
      divergences.push(`possível segredo (${secret}) em ${rel}`);
    }
    const privacy = scanPrivateData(text);
    if (privacy) {
      divergences.push(`possível dado privado (${privacy}) em ${rel}`);
    }
    if (parsedArtifact === undefined) {
      divergences.push(`artefato inválido: JSON malformado em ${rel}`);
      continue;
    }
    const contentIssues = validateArtifactContent(parsedArtifact, rel);
    for (const issue of contentIssues) divergences.push(issue);
    if (isRecord(parsedArtifact)) {
      const metadataIssues = validateManifestMetadata(rawEntry, parsedArtifact, rel);
      for (const issue of metadataIssues) divergences.push(issue);
      if (typeof parsedArtifact.benchmark === "string") benchmarks.push(parsedArtifact.benchmark);
      if (typeof parsedArtifact.hash === "string" && rawEntry.projectionHash !== parsedArtifact.hash) {
        // já coberto em validateManifestMetadata; mantém sem duplicar
      }
    }
  }

  if (totalBytes > MAX_BASELINE_TOTAL_BYTES) {
    divergences.push(`total acima do teto de 2 MB: ${totalBytes} bytes`);
  }

  if (existsSync(dir)) {
    const walk = (current: string) => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const abs = join(current, entry.name);
        if (entry.isDirectory()) {
          walk(abs);
          continue;
        }
        if (!entry.isFile()) continue;
        const rel = toPosix(relative(dir, abs));
        if (NON_ARTIFACT_FILES.has(rel)) continue;
        if (!listed.has(rel)) {
          const forbidden = forbiddenNameForArtifact(rel, extraNames, extraExtensions);
          divergences.push(
            forbidden
              ? `arquivo não listado no manifesto (${forbidden}): ${rel}`
              : `arquivo não listado no manifesto: ${rel}`,
          );
        }
      }
    };
    walk(dir);
  }

  const allDivergences = [...base.divergences, ...divergences];
  if (allDivergences.length > 0) {
    return {
      ...base,
      divergences: allDivergences,
      artifacts: (parsedManifest.artifacts as unknown[]).length,
      totalBytes,
      benchmarks: [...new Set(benchmarks)].sort(),
    };
  }

  const uniqueBenchmarks = [...new Set(benchmarks)].sort();
  const message = `OK: ${(parsedManifest.artifacts as unknown[]).length} baselines v0.9 verificados (${totalBytes} bytes), família ${BASELINES_FAMILY}`;
  return {
    ok: true,
    exitCode: 0,
    errors: [],
    divergences: [],
    message,
    artifacts: (parsedManifest.artifacts as unknown[]).length,
    totalBytes,
    benchmarks: uniqueBenchmarks,
  };
}

// ---------------------------------------------------------------------------
// Comparação com os benchmarks determinísticos v0.9
// ---------------------------------------------------------------------------

function diffProjections(
  path: string,
  baseline: unknown,
  current: unknown,
  out: string[],
  limit = 40,
): void {
  if (out.length >= limit) return;
  if (stableStringify(baseline) === stableStringify(current)) return;
  if (isRecord(baseline) && isRecord(current)) {
    const keys = [...new Set([...Object.keys(baseline), ...Object.keys(current)])].sort();
    for (const key of keys) {
      if (out.length >= limit) return;
      diffProjections(`${path}.${key}`, baseline[key], current[key], out, limit);
    }
    return;
  }
  if (Array.isArray(baseline) && Array.isArray(current)) {
    if (baseline.length !== current.length) {
      out.push(`${path}.length: baseline=${baseline.length} atual=${current.length}`);
    }
    const max = Math.max(baseline.length, current.length);
    for (let index = 0; index < max; index++) {
      if (out.length >= limit) return;
      diffProjections(`${path}[${index}]`, baseline[index], current[index], out, limit);
    }
    return;
  }
  out.push(
    `${path}: baseline=${sanitizeText(JSON.stringify(baseline), 100)} atual=${sanitizeText(JSON.stringify(current), 100)}`,
  );
}

interface LoadedBaseline {
  rel: string;
  artifact: BaselineArtifact;
}

function loadBaselinesForCompare(rootDir: string): { loaded: LoadedBaseline[]; issues: string[] } {
  const dir = baselinesDirFor(rootDir);
  const manifestPath = join(dir, "manifest.json");
  const issues: string[] = [];
  const loaded: LoadedBaseline[] = [];
  if (!existsSync(manifestPath)) return { loaded, issues: ["manifesto ausente para comparação"] };
  const manifest = tryParseJson(readFileSync(manifestPath, "utf8"));
  if (!isRecord(manifest) || !Array.isArray(manifest.artifacts)) {
    return { loaded, issues: ["manifesto inválido para comparação"] };
  }
  for (const rawEntry of manifest.artifacts as unknown[]) {
    if (!isRecord(rawEntry) || typeof rawEntry.path !== "string") continue;
    const abs = join(dir, rawEntry.path);
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    const artifact = tryParseJson(readFileSync(abs, "utf8"));
    if (isRecord(artifact) && isKnownBenchmark(artifact.benchmark)) {
      loaded.push({ rel: rawEntry.path, artifact: artifact as unknown as BaselineArtifact });
    }
  }
  return { loaded, issues };
}

/**
 * Compara os benchmarks determinísticos v0.9 atuais com os baselines congelados.
 * Offline/somente leitura sobre o repositório: não usa rede/LLM/banco real nem
 * modifica arquivos. Drift de métricas/gates/hashes ou baseline adulterado falha.
 */
export function compareReproducibleBaselines(rootDir: string = ROOT): BaselinesCompareResult {
  const check = checkReproducibleBaselines(rootDir);
  if (!check.ok) {
    const message = `Falha: baseline inválido antes da comparação (${check.errors.length + check.divergences.length} problema(s))`;
    return {
      ok: false,
      exitCode: 1,
      errors: check.errors,
      divergences: check.divergences,
      message,
      check,
      baselines: [],
    };
  }

  const { loaded, issues } = loadBaselinesForCompare(rootDir);
  const errors = [...issues];
  const divergences: string[] = [];
  const entries: BaselineCompareEntry[] = [];

  for (const { rel, artifact } of loaded) {
    const benchmark = artifact.benchmark;
    const baselineProjection = artifact.projection;
    const before = divergences.length;
    let currentProjection: BaselineProjection;
    try {
      currentProjection = builtProjectionFor(benchmark).projection;
    } catch (error) {
      errors.push(
        `falha ao executar benchmark ${benchmark}: ${sanitizeText(error instanceof Error ? error.message : String(error), 160)}`,
      );
      entries.push({
        benchmark,
        ok: false,
        hash: "",
        baselineHash: artifact.hash,
        gatesPassed: 0,
        gatesTotal: 0,
        passed: false,
        reproducible: false,
        divergences: 1,
      });
      continue;
    }
    const currentHash = projectionHash(currentProjection);
    if (artifact.hash !== currentHash) {
      divergences.push(
        `hash divergente: ${benchmark} (${rel}; baseline=${artifact.hash}, atual=${currentHash})`,
      );
    }
    diffProjections(`projeção.${benchmark}`, baselineProjection, currentProjection, divergences, 40);
    if (!currentProjection.passed || !currentProjection.gates.allPassed) {
      divergences.push(
        `benchmark atual não está verde: ${benchmark} (passed=${String(currentProjection.passed)}, gates=${currentProjection.gates.passed}/${currentProjection.gates.total}, falhas=${currentProjection.gates.failedNames.join(",") || "nenhuma"})`,
      );
    }
    if (!currentProjection.reproducible) {
      divergences.push(`benchmark atual não é reproduzível entre execuções: ${benchmark}`);
    }
    entries.push({
      benchmark,
      ok: divergences.length === before && currentHash === artifact.hash,
      hash: currentHash,
      baselineHash: artifact.hash,
      gatesPassed: currentProjection.gates.passed,
      gatesTotal: currentProjection.gates.total,
      passed: currentProjection.passed,
      reproducible: currentProjection.reproducible,
      divergences: divergences.length - before,
    });
  }

  if (loaded.length !== BENCHMARK_NAMES.length) {
    errors.push(
      `quantidade de baselines carregados (${loaded.length}) difere do esperado (${BENCHMARK_NAMES.length})`,
    );
  }
  const loadedNames = new Set(loaded.map((item) => item.artifact.benchmark));
  for (const benchmark of BENCHMARK_NAMES) {
    if (!loadedNames.has(benchmark)) errors.push(`baseline ausente para compare: ${benchmark}`);
  }

  if (errors.length > 0 || divergences.length > 0) {
    return {
      ok: false,
      exitCode: 1,
      errors,
      divergences,
      message: `Falha: ${errors.length} erro(s) e ${divergences.length} divergência(s) na comparação com baselines congelados`,
      check,
      baselines: entries,
    };
  }

  const names = entries.map((entry) => entry.benchmark).join(", ");
  const message = `OK: ${entries.length} baselines v0.9 comparados (${names}); hashes, métricas e gates idênticos ao congelado`;
  return {
    ok: true,
    exitCode: 0,
    errors: [],
    divergences: [],
    message,
    check,
    baselines: entries,
  };
}

// ---------------------------------------------------------------------------
// Coleta manual (explícita; nunca em CI)
// ---------------------------------------------------------------------------

function buildArtifact(built: BuiltProjection, benchmark: BenchmarkName): BaselineArtifact {
  const { projection, limits } = built;
  return {
    schema: BASELINES_SCHEMA,
    identity: `v09:${benchmark}`,
    family: BASELINES_FAMILY,
    benchmark,
    protocolVersion: projection.protocolVersion,
    nowMs: projection.nowMs,
    seed: projection.seed,
    command: BENCHMARK_COMMANDS[benchmark],
    sourceRevision: SOURCE_REVISION,
    comparability: COMPARABILITY,
    limits,
    projection,
    hash: projectionHash(projection),
  };
}

/**
 * Gera/atualiza manualmente os baselines congelados no `rootDir` indicado.
 * Recusa congelar baseline não verde, com segredo, dado privado ou acima dos limites.
 */
export function collectReproducibleBaselines(rootDir: string = ROOT): BaselinesCollectResult {
  const dir = baselinesDirFor(rootDir);
  const artifactsToWrite: Array<{ path: string; text: string; buf: Buffer; artifact: BaselineArtifact }> = [];
  let totalBytes = 0;

  for (const benchmark of BENCHMARK_NAMES) {
    const built = builtProjectionFor(benchmark);
    if (!built.projection.passed || !built.projection.gates.allPassed || !built.projection.reproducible) {
      throw new Error(
        `coleta recusada: benchmark ${benchmark} não está verde/reproduzível (passed=${String(built.projection.passed)}, gates=${built.projection.gates.passed}/${built.projection.gates.total}, reproducible=${String(built.projection.reproducible)})`,
      );
    }
    const artifact = buildArtifact(built, benchmark);
    const text = `${JSON.stringify(artifact, null, 2)}\n`;
    const buf = Buffer.from(text, "utf8");
    const rel = `${benchmark}.json`;
    const forbidden = forbiddenNameForArtifact(rel);
    if (forbidden) throw new Error(`coleta recusada: ${rel} (${forbidden})`);
    if (buf.length > MAX_BASELINE_FILE_BYTES) {
      throw new Error(`coleta recusada: ${rel} excede ${MAX_BASELINE_FILE_BYTES} bytes (${buf.length})`);
    }
    totalBytes += buf.length;
    if (totalBytes > MAX_BASELINE_TOTAL_BYTES) {
      throw new Error(`coleta recusada: total excede ${MAX_BASELINE_TOTAL_BYTES} bytes (2 MB)`);
    }
    const secret = scanBaselineSecrets(artifact);
    if (secret) {
      throw new Error(`coleta recusada: possível segredo (${secret}) em ${rel}`);
    }
    const privacy = scanPrivateData(text);
    if (privacy) {
      throw new Error(`coleta recusada: possível dado privado (${privacy}) em ${rel}`);
    }
    artifactsToWrite.push({ path: rel, text, buf, artifact });
  }

  mkdirSync(dir, { recursive: true });
  const entries: ManifestArtifactEntry[] = [];
  const collected: BaselinesCollectResult["collected"] = [];
  for (const item of artifactsToWrite) {
    writeFileSync(join(dir, item.path), item.buf);
    const artifact = item.artifact;
    const fileSha = sha256Hex(item.buf);
    entries.push({
      path: item.path,
      sha256: fileSha,
      bytes: item.buf.length,
      benchmark: artifact.benchmark,
      protocolVersion: artifact.protocolVersion,
      nowMs: artifact.nowMs,
      seed: artifact.seed,
      command: artifact.command,
      projectionHash: artifact.hash,
      sourceRevision: artifact.sourceRevision,
      comparability: artifact.comparability,
      limits: artifact.limits,
    });
    collected.push({
      path: item.path,
      benchmark: artifact.benchmark,
      bytes: item.buf.length,
      sha256: fileSha,
      projectionHash: artifact.hash,
    });
  }
  entries.sort((a, b) => a.path.localeCompare(b.path));

  const manifest: BaselinesManifest = {
    schema: BASELINES_SCHEMA,
    generatedBy: "scripts/reproducible-baselines.ts --collect",
    family: BASELINES_FAMILY,
    policy: {
      maxFileBytes: MAX_BASELINE_FILE_BYTES,
      maxTotalBytes: MAX_BASELINE_TOTAL_BYTES,
      excludedNames: [...FORBIDDEN_BASENAMES].sort(),
      excludedExtensions: [...FORBIDDEN_EXTENSIONS].sort(),
    },
    artifacts: entries,
  };
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  const check = checkReproducibleBaselines(rootDir);
  return { ...check, collected };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function printCheckResult(result: BaselinesCheckResult): number {
  for (const error of result.errors) console.error(`[erro] ${sanitizeText(error)}`);
  for (const divergence of result.divergences) console.error(`[divergência] ${sanitizeText(divergence)}`);
  if (result.errors.length > 0) return 1;
  if (result.divergences.length > 0) {
    console.error(`Falha: ${result.divergences.length} divergência(s)`);
    return 1;
  }
  console.log(result.message);
  return 0;
}

function printCompareResult(result: BaselinesCompareResult): number {
  for (const error of result.errors) console.error(`[erro] ${sanitizeText(error)}`);
  for (const divergence of result.divergences) console.error(`[divergência] ${sanitizeText(divergence)}`);
  if (!result.ok) {
    if (result.errors.length === 0 && result.divergences.length > 0) {
      console.error(`Falha: ${result.divergences.length} divergência(s)`);
    } else {
      console.error(result.message);
    }
    return 1;
  }
  for (const entry of result.baselines) {
    console.log(
      `[ok] ${entry.benchmark} hash=${entry.hash} gates=${entry.gatesPassed}/${entry.gatesTotal} passed=${String(entry.passed)} reproducible=${String(entry.reproducible)}`,
    );
  }
  console.log(result.message);
  return 0;
}

function resolveCliRoot(argv: string[]): string {
  const rootArg =
    argv.find((arg) => arg.startsWith("--root="))?.slice("--root=".length) ??
    (() => {
      const index = argv.indexOf("--root");
      return index >= 0 ? argv[index + 1] : undefined;
    })();
  const raw = rootArg ?? process.env.REPRODUCIBLE_BASELINES_ROOT;
  if (!raw || raw.trim().length === 0) return ROOT;
  return resolve(raw);
}

function main(): void {
  const argv = process.argv.slice(2);
  const flags = ["--check", "--compare", "--collect"].filter((flag) => argv.includes(flag));
  if (flags.length !== 1) {
    console.error(
      "Uso: bun scripts/reproducible-baselines.ts --check | --compare | --collect [--root <dir>]",
    );
    process.exit(2);
  }
  const root = resolveCliRoot(argv);
  const flag = flags[0];
  if (flag === "--collect") {
    try {
      const result = collectReproducibleBaselines(root);
      for (const item of result.collected) {
        console.log(`[baseline] ${item.path} (${item.bytes} bytes, sha256=${item.sha256}, hash=${item.projectionHash})`);
      }
      const code = printCheckResult(result);
      process.exit(code);
    } catch (error) {
      console.error(`[erro] ${sanitizeText(error instanceof Error ? error.message : String(error))}`);
      process.exit(1);
    }
  }
  if (flag === "--compare") {
    process.exit(printCompareResult(compareReproducibleBaselines(root)));
  }
  process.exit(printCheckResult(checkReproducibleBaselines(root)));
}

if (import.meta.main) {
  main();
}
