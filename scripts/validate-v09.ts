/**
 * E16 (v0.9) — protocolo de validação pré-registrado: check/aplicação offline e
 * somente leitura.
 *
 * Uso:
 *   bun scripts/validate-v09.ts --check [--json] [--root <dir>]
 *   bun scripts/validate-v09.ts --protocol [--json] [--root <dir>]  (alias)
 *   bun scripts/validate-v09.ts --full [--json] [--root <dir>]
 *
 * `--check`/`--protocol` valida, sem escrever arquivos e sem rede/LLM/daemon/
 * banco real: o documento do protocolo `docs/PROTOCOLO-VALIDACAO-v0.9.md`, o
 * manifesto legível por máquina `docs/protocols/v09-validation.json`, as
 * seções/critérios C1–C5/tokens congelados, os hashes/bytes/manifesto dos
 * baselines v0.9 (`bench/baselines/v09`, via `checkReproducibleBaselines`), o
 * legado E10 (`scripts/versioned-results.ts --check`, 37 artefatos / 494033
 * bytes / 9 datasets), arquivos/comandos obrigatórios, scripts do
 * `package.json` e ausência de segredos/dados privados. Saída determinística e
 * sanitizada; exit 1 em inconsistência/tamper, exit 2 em uso inválido.
 *
 * `--full` executa a matriz de validação final em sequência, com saída
 * resumida sanitizada e exit code real (primeiro comando que falhar; nunca
 * mascara falhas). Não é executado automaticamente pelos testes unitários.
 *
 * Dados sintéticos; sem alegação de ganho cognitivo. Não há commit/push/tag.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BASELINES_DIR_REL,
  BASELINES_FAMILY,
  BASELINES_MANIFEST_REL,
  checkReproducibleBaselines,
  scanPrivateData,
} from "./reproducible-baselines.ts";
import { checkVersionedResults, scanSecrets } from "./versioned-results.ts";
import { DEFAULT_BENCHMARKS } from "./bench-ci.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const PROTOCOL_SCHEMA = 1 as const;
export const PROTOCOL_VERSION = "e16/v0.9" as const;
export const PROTOCOL_DOC_REL = "docs/PROTOCOLO-VALIDACAO-v0.9.md";
export const PROTOCOL_MANIFEST_REL = "docs/protocols/v09-validation.json";

export const FROZEN_MANIFEST_SHA256 =
  "3a35b1cdb3e2a0eca6d5b53f2c8bc159e8cea8277d88827b781b3c2ea107d204";
export const FROZEN_MANIFEST_BYTES = 10102;
export const FROZEN_BASELINE_TOTAL_BYTES = 25126;

export interface FrozenBaseline {
  path: string;
  benchmark: string;
  protocolVersion: string;
  bytes: number;
  sha256: string;
  projectionHash: string;
  gatesPassed: number;
  gatesTotal: number;
}

export const FROZEN_BASELINES: readonly FrozenBaseline[] = [
  {
    path: "projeto-h-eval.json",
    benchmark: "projeto-h-eval",
    protocolVersion: "e12",
    bytes: 7645,
    sha256: "b57385b472bacf27aa90f155a87f2f0f7631cd59a839bd266f1fb3f8e07230d5",
    projectionHash: "16b7053aaf53128940f925bda3dd519b08c5f6a5f0c3cd3bab46cc53765be1f4",
    gatesPassed: 11,
    gatesTotal: 11,
  },
  {
    path: "synthetic-specializations.json",
    benchmark: "synthetic-specializations",
    protocolVersion: "1.0",
    bytes: 6832,
    sha256: "4032b6004f039225c326e93717cf68c33a8deb083846aaf91af3f789a3b0adfc",
    projectionHash: "a458cb053a494bf34c690001b8f794072262a07f7b0833d27740eff19b4866e3",
    gatesPassed: 46,
    gatesTotal: 46,
  },
  {
    path: "synthetic-strategies-attention.json",
    benchmark: "synthetic-strategies-attention",
    protocolVersion: "1.0",
    bytes: 10649,
    sha256: "915945bde042c727921030ef170b5495e26a881053948ddb412b3b9461a81533",
    projectionHash: "9958aeb7b09ca5d932e01aec35678d506e88fb9321b3df099fbbb548066ddae3",
    gatesPassed: 99,
    gatesTotal: 99,
  },
];

export const FROZEN_LEGACY = {
  artifacts: 37,
  bytes: 494033,
  datasets: 9,
  message: "OK: 37 artefatos verificados (494033 bytes), 9 datasets referenciados",
} as const;

export const PROTOCOL_SECTIONS: readonly string[] = [
  "## 1. Escopo e honestidade temporal",
  "## 2. Critérios de aceite C1–C5",
  "## 3. Matriz de validação final",
  "## 4. Métricas e gates pré-registrados",
  "## 5. Resultados nulos, negativos e incertezas",
  "## 6. Rollback documentado",
  "## 7. Privacidade, segurança e limites",
  "## 8. Aplicação verificável e execução final",
];

export const PROTOCOL_TOKENS: readonly string[] = [
  "C1",
  "C2",
  "C3",
  "C4",
  "C5",
  "25126",
  "16b7053aaf53128940f925bda3dd519b08c5f6a5f0c3cd3bab46cc53765be1f4",
  "a458cb053a494bf34c690001b8f794072262a07f7b0833d27740eff19b4866e3",
  "9958aeb7b09ca5d932e01aec35678d506e88fb9321b3df099fbbb548066ddae3",
  "37 artefatos",
  "494033",
  "9 datasets",
  "99/99",
  "46/46",
  "11/11",
  "120",
  "80",
  "T5a",
  "T5b",
  "sem alegação de ganho cognitivo",
  "resultado nulo",
  "rollback",
  "detalhado.md",
  "v0.8-checkpoint-E10",
  "não controladas",
];

export const REQUIRED_CRITERIA_IDS: readonly string[] = ["C1", "C2", "C3", "C4", "C5"];

export const REQUIRED_COMMAND_IDS: readonly string[] = [
  "validate-v09-check",
  "typecheck",
  "test-e16",
  "test-v09-suites",
  "test-memd",
  "test-plugin",
  "bench-ci",
  "legacy-check",
  "baselines-check",
  "baselines-compare",
  "validate-v09-final",
];

export const REQUIRED_ROLLBACK_IDS: readonly string[] = [
  "espawn",
  "e11",
  "e12",
  "e13",
  "e14",
  "e15",
  "e16",
];

export const FROZEN_REQUIRED_FILES: readonly string[] = [
  "docs/PROTOCOLO-VALIDACAO-v0.9.md",
  "docs/protocols/v09-validation.json",
  "scripts/validate-v09.ts",
  "scripts/reproducible-baselines.ts",
  "scripts/versioned-results.ts",
  "scripts/bench-ci.ts",
  "memd/test/v09-validation-protocol.test.ts",
  "memd/test/v09-espawn.test.ts",
  "plugin/test/espawn.test.ts",
  "memd/test/v09-projeto-h-observer.test.ts",
  "memd/test/v09-projeto-h-eval.test.ts",
  "memd/test/v09-synthetic-specializations.test.ts",
  "memd/test/v09-synthetic-strategies-attention.test.ts",
  "memd/test/v09-reproducible-baselines.test.ts",
  "memd/src/cognition/spawn.ts",
  "plugin/src/espawn.ts",
  "plugin/index.ts",
  "memd/src/cognition/projeto-h-observer.ts",
  "memd/src/cognition/projeto-h-eval.ts",
  "memd/src/core/synthetic-specializations.ts",
  "memd/src/cognition/synthetic-strategies-attention.ts",
  "bench/projeto-h-eval.ts",
  "bench/synthetic-specializations.ts",
  "bench/synthetic-strategies-attention.ts",
  "bench/baselines/v09/manifest.json",
  "bench/baselines/v09/projeto-h-eval.json",
  "bench/baselines/v09/synthetic-specializations.json",
  "bench/baselines/v09/synthetic-strategies-attention.json",
  "docs/ESPAWN.md",
  "docs/PROJETO-H-OBSERVADOR.md",
  "docs/PROJETO-H-AVALIACAO.md",
  "docs/ESPECIALIZACAO-SINTETICA.md",
  "docs/ESTRATEGIAS-ATENCAO-SINTETICAS.md",
  "docs/ARTEFATOS-REPRODUZIVEIS.md",
  "docs/OPERATIONS.md",
  "package.json",
];

export const EXPECTED_PACKAGE_SCRIPTS: Record<string, string> = {
  test: "bun test",
  typecheck: "tsc --noEmit -p tsconfig.json",
  "bench:ci": "bun scripts/bench-ci.ts",
  "bench:artifacts:check": "bun scripts/versioned-results.ts --check",
  "bench:baselines:check": "bun scripts/reproducible-baselines.ts --check",
  "bench:baselines:compare": "bun scripts/reproducible-baselines.ts --compare",
  "bench:projeto-h": "bun bench/projeto-h-eval.ts",
  "bench:synthetic-specializations": "bun bench/synthetic-specializations.ts",
  "bench:synthetic-strategies-attention": "bun bench/synthetic-strategies-attention.ts",
  "validate:v09": "bun scripts/validate-v09.ts --check",
};

export interface ProtocolCommand {
  id: string;
  command: string;
  args: string[];
  full: boolean;
}

export interface V09ProtocolCheckResult {
  ok: boolean;
  exitCode: number;
  protocolVersion: string;
  docPath: string;
  manifestPath: string;
  criteria: string[];
  sections: number;
  requiredFiles: number;
  commands: number;
  rollbackGroups: string[];
  baselines: { ok: boolean; artifacts: number; totalBytes: number; message: string };
  legacy: { ok: boolean; artifacts: number; bytes: number; datasets: number; message: string };
  errors: string[];
  divergences: string[];
  message: string;
}

export interface V09FullCommandResult {
  id: string;
  command: string;
  exitCode: number;
  passed: boolean;
  signal: string | null;
  timedOut: boolean;
  output: string;
}

export interface V09FullResult {
  ok: boolean;
  exitCode: number;
  check: V09ProtocolCheckResult;
  results: V09FullCommandResult[];
  failed: string[];
  message: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

function isFile(abs: string): boolean {
  return existsSync(abs) && statSync(abs).isFile();
}

function sanitizeDiagnostic(value: string, root: string): string {
  let out = value;
  const rootPosix = root.split("\\").join("/");
  if (rootPosix.length > 0) out = out.split(root).join("<root>").split(rootPosix).join("<root>");
  out = out.replace(/[\u0000-\u001f\u007f]/g, "?");
  return out.length > 240 ? `${out.slice(0, 240)}…` : out;
}

/** Remove hashes públicos (40–64 hex) antes de `scanSecrets` (mesma disciplina da E15). */
function scanProtocolSecrets(text: string): string | null {
  return scanSecrets(text.replace(/\b[0-9a-f]{40,64}\b/g, ""));
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ");
}

function pushValueDivergence(
  divergences: string[],
  where: string,
  key: string,
  expected: unknown,
  actual: unknown,
): void {
  if (actual === expected) return;
  divergences.push(`${where}: ${key} divergente (esperado=${String(expected)}, atual=${String(actual)})`);
}

function validateFrozenGates(
  manifest: Record<string, unknown>,
  divergences: string[],
): void {
  const gates = manifest.frozenGates;
  if (!isRecord(gates)) {
    divergences.push("manifesto do protocolo: frozenGates ausente/inválido");
    return;
  }
  const e11 = isRecord(gates.E11) ? gates.E11 : {};
  pushValueDivergence(divergences, "frozenGates.E11", "mode", "observation", e11.mode);
  pushValueDivergence(divergences, "frozenGates.E11", "authority", "none", e11.authority);
  pushValueDivergence(divergences, "frozenGates.E11", "readOnly", true, e11.readOnly);
  pushValueDivergence(divergences, "frozenGates.E11", "applied", false, e11.applied);

  const e12 = isRecord(gates.E12) ? gates.E12 : {};
  const e12Expected: Record<string, unknown> = {
    scenarios: 7,
    positiveScenarios: 5,
    negativeScenarios: 2,
    baselineTp: 0,
    baselineFp: 0,
    baselineFn: 7,
    baselineTn: 2,
    supervisedTp: 7,
    supervisedFp: 0,
    supervisedFn: 0,
    supervisedTn: 2,
    gatesPassed: 11,
    gatesTotal: 11,
    renderTokens: 758,
    renderBytes: 3181,
    alerts: 7,
    llmCalls: 0,
    auxTokens: 0,
    costUsd: 0,
    latencyMs: null,
    attemptsAvoided: 7,
    tokensSaved: 8100,
    minutesSaved: 57,
    reworkReduced: 6,
    netTokensAfterSupervisionCost: 7342,
    simulated: true,
  };
  for (const [key, expected] of Object.entries(e12Expected)) {
    pushValueDivergence(divergences, "frozenGates.E12", key, expected, e12[key]);
  }

  const e13 = isRecord(gates.E13) ? gates.E13 : {};
  const e13Expected: Record<string, unknown> = {
    scenarios: 3,
    validProposals: 3,
    rejectedProposals: 17,
    maxTokens: 120,
    compactMaxTokens: 80,
    gatesPassed: 46,
    gatesTotal: 46,
    evidence: false,
    isProof: false,
  };
  for (const [key, expected] of Object.entries(e13Expected)) {
    pushValueDivergence(divergences, "frozenGates.E13", key, expected, e13[key]);
  }

  const e14 = isRecord(gates.E14) ? gates.E14 : {};
  const e14Expected: Record<string, unknown> = {
    scenarios: 10,
    attentionScenarios: 5,
    strategiesScenarios: 5,
    scenarioGatesPassed: 87,
    globalGates: 12,
    gatesPassed: 99,
    gatesTotal: 99,
    attentionWeightsUnchanged: true,
    neuralDisabled: true,
    rlDisabled: true,
    noCognitiveGainClaim: true,
  };
  for (const [key, expected] of Object.entries(e14Expected)) {
    pushValueDivergence(divergences, "frozenGates.E14", key, expected, e14[key]);
  }

  const e15 = isRecord(gates.E15) ? gates.E15 : {};
  const e15Expected: Record<string, unknown> = {
    artifacts: 3,
    totalBytes: FROZEN_BASELINE_TOTAL_BYTES,
    family: BASELINES_FAMILY,
    legacyArtifacts: FROZEN_LEGACY.artifacts,
    legacyBytes: FROZEN_LEGACY.bytes,
    legacyDatasets: FROZEN_LEGACY.datasets,
  };
  for (const [key, expected] of Object.entries(e15Expected)) {
    pushValueDivergence(divergences, "frozenGates.E15", key, expected, e15[key]);
  }

  const esp = isRecord(gates.ESPAWN) ? gates.ESPAWN : {};
  pushValueDivergence(divergences, "frozenGates.ESPAWN", "requiredFields", 15, esp.requiredFields);
  pushValueDivergence(divergences, "frozenGates.ESPAWN", "defaultMaxDynamicChars", 6000, esp.defaultMaxDynamicChars);
  pushValueDivergence(divergences, "frozenGates.ESPAWN", "defaultMaxDynamicTokens", 1500, esp.defaultMaxDynamicTokens);
  pushValueDivergence(divergences, "frozenGates.ESPAWN", "t5a", "FAIL/PARTIAL", esp.t5a);
  pushValueDivergence(divergences, "frozenGates.ESPAWN", "t5b", "PASS", esp.t5b);
  if (!isStringArray(esp.controlledRoutes) || !esp.controlledRoutes.includes("subagent")) {
    divergences.push("frozenGates.ESPAWN: controlledRoutes deve incluir subagent");
  }
  if (!isStringArray(esp.uncontrolledRoutes) || esp.uncontrolledRoutes.length === 0) {
    divergences.push("frozenGates.ESPAWN: uncontrolledRoutes deve ser lista não vazia");
  }

  const esp0 = isRecord(gates.ESPAWN0) ? gates.ESPAWN0 : {};
  for (const [key, expected] of Object.entries({
    t0: "PASS",
    t1: "PASS",
    t2: "PASS",
    t3: "PASS",
    t4: "PASS",
    t5a: "FAIL/PARTIAL",
    t5b: "PASS",
    canonicalUpsReal: "ND",
    step0Real: "ND",
    realBudgets: "ND",
  })) {
    pushValueDivergence(divergences, "frozenGates.ESPAWN0", key, expected, esp0[key]);
  }
}

/**
 * Verificação offline e somente leitura do protocolo E16. Aceita `rootDir`
 * alternativo (tmpdir em testes) sem tocar o repositório real.
 */
export function checkV09Protocol(rootDir: string = ROOT): V09ProtocolCheckResult {
  const root = resolve(rootDir);
  const errors: string[] = [];
  const divergences: string[] = [];
  const docAbs = join(root, PROTOCOL_DOC_REL);
  const manifestAbs = join(root, PROTOCOL_MANIFEST_REL);

  let criteria: string[] = [];
  let rollbackGroups: string[] = [];
  let sectionsFound = 0;
  let requiredFilesCount = 0;
  let commandsCount = 0;
  let docText = "";
  let docNormalized = "";
  let docRead = false;

  // 1. Documento do protocolo
  if (!isFile(docAbs)) {
    errors.push(`protocolo ausente: ${PROTOCOL_DOC_REL}`);
  } else {
    docText = readFileSync(docAbs, "utf8");
    docRead = true;
    if (docText.trim().length === 0) {
      errors.push(`protocolo vazio: ${PROTOCOL_DOC_REL}`);
    }
    for (const section of PROTOCOL_SECTIONS) {
      if (docText.includes(section)) sectionsFound++;
      else divergences.push(`seção obrigatória ausente no protocolo: ${section}`);
    }
    docNormalized = normalizeWhitespace(docText);
    for (const token of PROTOCOL_TOKENS) {
      const found = docNormalized.includes(normalizeWhitespace(token)) || docText.includes(token);
      if (!found) divergences.push(`conteúdo obrigatório ausente no protocolo: ${token}`);
    }
    const secret = scanProtocolSecrets(docText);
    if (secret) divergences.push(`possível segredo (${secret}) em ${PROTOCOL_DOC_REL}`);
    const privacy = scanPrivateData(docText);
    if (privacy) divergences.push(`possível dado privado (${privacy}) em ${PROTOCOL_DOC_REL}`);
  }

  // 2. Manifesto legível por máquina
  let manifest: Record<string, unknown> | null = null;
  if (!isFile(manifestAbs)) {
    errors.push(`manifesto do protocolo ausente: ${PROTOCOL_MANIFEST_REL}`);
  } else {
    const manifestText = readFileSync(manifestAbs, "utf8");
    const secret = scanProtocolSecrets(manifestText);
    if (secret) divergences.push(`possível segredo (${secret}) em ${PROTOCOL_MANIFEST_REL}`);
    const privacy = scanPrivateData(manifestText);
    if (privacy) divergences.push(`possível dado privado (${privacy}) em ${PROTOCOL_MANIFEST_REL}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(manifestText) as unknown;
    } catch {
      errors.push("manifesto do protocolo inválido: JSON malformado");
    }
    if (parsed !== undefined) {
      if (!isRecord(parsed)) {
        errors.push("manifesto do protocolo inválido: raiz não é objeto");
      } else {
        manifest = parsed;
      }
    }
  }

  if (manifest) {
    pushValueDivergence(divergences, PROTOCOL_MANIFEST_REL, "schema", PROTOCOL_SCHEMA, manifest.schema);
    pushValueDivergence(divergences, PROTOCOL_MANIFEST_REL, "protocolVersion", PROTOCOL_VERSION, manifest.protocolVersion);
    pushValueDivergence(divergences, PROTOCOL_MANIFEST_REL, "docPath", PROTOCOL_DOC_REL, manifest.docPath);
    if (!isNonEmptyString(manifest.generatedBy)) {
      divergences.push("manifesto do protocolo: generatedBy ausente");
    }
    if (!isNonEmptyString(manifest.temporalHonesty)) {
      divergences.push("manifesto do protocolo: temporalHonesty ausente");
    }

    // Critérios C1–C5
    if (!Array.isArray(manifest.criteria)) {
      errors.push("manifesto do protocolo: criteria ausente/inválido");
    } else {
      const seen: string[] = [];
      for (const raw of manifest.criteria as unknown[]) {
        if (!isRecord(raw) || !isNonEmptyString(raw.id)) {
          divergences.push("manifesto do protocolo: critério inválido");
          continue;
        }
        if (seen.includes(raw.id)) divergences.push(`manifesto do protocolo: critério duplicado ${raw.id}`);
        seen.push(raw.id);
        if (!isNonEmptyString(raw.condition)) {
          divergences.push(`manifesto do protocolo: critério ${raw.id} sem condition`);
        }
        if (!isStringArray(raw.evidence) || raw.evidence.length === 0) {
          divergences.push(`manifesto do protocolo: critério ${raw.id} sem evidence`);
        }
        if (!isStringArray(raw.commands) || raw.commands.length === 0) {
          divergences.push(`manifesto do protocolo: critério ${raw.id} sem commands`);
        }
      }
      criteria = seen;
      for (const id of REQUIRED_CRITERIA_IDS) {
        if (!seen.includes(id)) divergences.push(`manifesto do protocolo: critério obrigatório ausente ${id}`);
      }
      for (const id of seen) {
        if (!REQUIRED_CRITERIA_IDS.includes(id)) {
          divergences.push(`manifesto do protocolo: critério desconhecido ${id}`);
        }
      }
    }

    // Seções obrigatórias
    if (!isStringArray(manifest.requiredProtocolSections)) {
      divergences.push("manifesto do protocolo: requiredProtocolSections ausente/inválido");
    } else {
      const expected = [...PROTOCOL_SECTIONS].sort();
      const actual = [...manifest.requiredProtocolSections].sort();
      if (JSON.stringify(expected) !== JSON.stringify(actual)) {
        divergences.push("manifesto do protocolo: requiredProtocolSections divergente do congelado");
      }
    }

    // Tokens
    if (!isStringArray(manifest.protocolTokens) || manifest.protocolTokens.length === 0) {
      divergences.push("manifesto do protocolo: protocolTokens ausente/inválido");
    } else {
      for (const token of manifest.protocolTokens) {
        if (docRead && !docText.includes(token) && !docNormalized.includes(normalizeWhitespace(token))) {
          divergences.push(`manifesto do protocolo: token não encontrado no protocolo: ${token}`);
        }
      }
    }

    // Baselines congelados no manifesto
    const baselines = isRecord(manifest.baselines) ? manifest.baselines : null;
    if (!baselines) {
      errors.push("manifesto do protocolo: baselines ausente/inválido");
    } else {
      pushValueDivergence(divergences, "manifesto.baselines", "dir", BASELINES_DIR_REL, baselines.dir);
      pushValueDivergence(divergences, "manifesto.baselines", "manifest", BASELINES_MANIFEST_REL, baselines.manifest);
      pushValueDivergence(
        divergences,
        "manifesto.baselines",
        "manifestSha256",
        FROZEN_MANIFEST_SHA256,
        baselines.manifestSha256,
      );
      pushValueDivergence(
        divergences,
        "manifesto.baselines",
        "manifestBytes",
        FROZEN_MANIFEST_BYTES,
        baselines.manifestBytes,
      );
      pushValueDivergence(
        divergences,
        "manifesto.baselines",
        "totalBytes",
        FROZEN_BASELINE_TOTAL_BYTES,
        baselines.totalBytes,
      );
      pushValueDivergence(divergences, "manifesto.baselines", "family", BASELINES_FAMILY, baselines.family);
      if (!Array.isArray(baselines.artifacts)) {
        divergences.push("manifesto.baselines: artifacts ausente/inválido");
      } else {
        const entries = baselines.artifacts as unknown[];
        if (entries.length !== FROZEN_BASELINES.length) {
          divergences.push(
            `manifesto.baselines: quantidade de artefatos divergente (esperado=${FROZEN_BASELINES.length}, atual=${entries.length})`,
          );
        }
        for (const expected of FROZEN_BASELINES) {
          const entry = entries.find(
            (item): item is Record<string, unknown> => isRecord(item) && item.path === expected.path,
          );
          if (!entry) {
            divergences.push(`manifesto.baselines: artefato obrigatório ausente no manifesto: ${expected.path}`);
            continue;
          }
          pushValueDivergence(divergences, `manifesto.baselines[${expected.path}]`, "benchmark", expected.benchmark, entry.benchmark);
          pushValueDivergence(
            divergences,
            `manifesto.baselines[${expected.path}]`,
            "protocolVersion",
            expected.protocolVersion,
            entry.protocolVersion,
          );
          pushValueDivergence(divergences, `manifesto.baselines[${expected.path}]`, "bytes", expected.bytes, entry.bytes);
          pushValueDivergence(divergences, `manifesto.baselines[${expected.path}]`, "sha256", expected.sha256, entry.sha256);
          pushValueDivergence(
            divergences,
            `manifesto.baselines[${expected.path}]`,
            "projectionHash",
            expected.projectionHash,
            entry.projectionHash,
          );
          pushValueDivergence(
            divergences,
            `manifesto.baselines[${expected.path}]`,
            "gatesPassed",
            expected.gatesPassed,
            entry.gatesPassed,
          );
          pushValueDivergence(
            divergences,
            `manifesto.baselines[${expected.path}]`,
            "gatesTotal",
            expected.gatesTotal,
            entry.gatesTotal,
          );
        }
      }
    }

    // Legado E10
    const legacy = isRecord(manifest.legacyE10) ? manifest.legacyE10 : null;
    if (!legacy) {
      errors.push("manifesto do protocolo: legacyE10 ausente/inválido");
    } else {
      pushValueDivergence(divergences, "manifesto.legacyE10", "artifacts", FROZEN_LEGACY.artifacts, legacy.artifacts);
      pushValueDivergence(divergences, "manifesto.legacyE10", "bytes", FROZEN_LEGACY.bytes, legacy.bytes);
      pushValueDivergence(divergences, "manifesto.legacyE10", "datasets", FROZEN_LEGACY.datasets, legacy.datasets);
      pushValueDivergence(divergences, "manifesto.legacyE10", "message", FROZEN_LEGACY.message, legacy.message);
    }

    if (isRecord(manifest.frozenGates)) validateFrozenGates(manifest, divergences);
    else divergences.push("manifesto do protocolo: frozenGates ausente/inválido");

    // Arquivos obrigatórios (manifesto × congelado × existência real)
    if (!isStringArray(manifest.requiredFiles)) {
      errors.push("manifesto do protocolo: requiredFiles ausente/inválido");
    } else {
      const listed = manifest.requiredFiles;
      const listedSet = new Set(listed);
      if (listedSet.size !== listed.length) {
        divergences.push("manifesto do protocolo: requiredFiles contém duplicatas");
      }
      const frozenSet = new Set(FROZEN_REQUIRED_FILES);
      for (const rel of FROZEN_REQUIRED_FILES) {
        if (!listedSet.has(rel)) {
          divergences.push(`manifesto do protocolo: arquivo obrigatório omitido: ${rel}`);
        }
      }
      for (const rel of listed) {
        if (!frozenSet.has(rel)) {
          divergences.push(`manifesto do protocolo: arquivo obrigatório não reconhecido: ${rel}`);
        }
      }
      let present = 0;
      for (const rel of FROZEN_REQUIRED_FILES) {
        const abs = join(root, rel);
        if (!existsSync(abs)) {
          errors.push(`arquivo obrigatório ausente: ${rel}`);
          continue;
        }
        if (!statSync(abs).isFile() || statSync(abs).size === 0) {
          errors.push(`arquivo obrigatório inválido/vazio: ${rel}`);
          continue;
        }
        present++;
      }
      requiredFilesCount = present;
    }

    // Comandos obrigatórios (matriz)
    if (!Array.isArray(manifest.validationMatrix)) {
      errors.push("manifesto do protocolo: validationMatrix ausente/inválido");
    } else {
      const ids: string[] = [];
      const commands = manifest.validationMatrix as unknown[];
      commandsCount = commands.length;
      for (const raw of commands) {
        if (!isRecord(raw) || !isNonEmptyString(raw.id) || !isNonEmptyString(raw.command)) {
          divergences.push("manifesto do protocolo: comando inválido na validationMatrix");
          continue;
        }
        const id = raw.id;
        const command = raw.command;
        if (ids.includes(id)) divergences.push(`manifesto do protocolo: comando duplicado ${id}`);
        ids.push(id);
        if (!isStringArray(raw.args) || raw.args.length === 0) {
          divergences.push(`manifesto do protocolo: comando ${id} sem args`);
        }
        if (typeof raw.full !== "boolean") {
          divergences.push(`manifesto do protocolo: comando ${id} sem flag full`);
        }
        if (docRead && !docNormalized.includes(normalizeWhitespace(command))) {
          divergences.push(`comando obrigatório ausente no protocolo: ${command}`);
        }
      }
      for (const id of REQUIRED_COMMAND_IDS) {
        if (!ids.includes(id)) divergences.push(`comando obrigatório ausente no manifesto: ${id}`);
      }
      for (const id of ids) {
        if (!REQUIRED_COMMAND_IDS.includes(id)) {
          divergences.push(`comando desconhecido no manifesto: ${id}`);
        }
      }
    }

    // Grupos de rollback
    if (!Array.isArray(manifest.rollbackGroups)) {
      errors.push("manifesto do protocolo: rollbackGroups ausente/inválido");
    } else {
      const ids: string[] = [];
      for (const raw of manifest.rollbackGroups as unknown[]) {
        if (!isRecord(raw) || !isNonEmptyString(raw.id)) {
          divergences.push("manifesto do protocolo: grupo de rollback inválido");
          continue;
        }
        const id = raw.id;
        if (ids.includes(id)) divergences.push(`manifesto do protocolo: grupo de rollback duplicado ${id}`);
        ids.push(id);
        if (!isNonEmptyString(raw.label)) divergences.push(`manifesto do protocolo: rollback ${id} sem label`);
        if (!isStringArray(raw.paths) || raw.paths.length === 0) {
          divergences.push(`manifesto do protocolo: rollback ${id} sem paths`);
        }
        if (!isNonEmptyString(raw.note)) divergences.push(`manifesto do protocolo: rollback ${id} sem note`);
      }
      rollbackGroups = ids;
      for (const id of REQUIRED_ROLLBACK_IDS) {
        if (!ids.includes(id)) divergences.push(`manifesto do protocolo: grupo de rollback obrigatório ausente ${id}`);
      }
      for (const id of ids) {
        if (!REQUIRED_ROLLBACK_IDS.includes(id)) {
          divergences.push(`manifesto do protocolo: grupo de rollback desconhecido ${id}`);
        }
      }
    }

    // Privacidade/limites declarados
    const privacy = isRecord(manifest.privacy) ? manifest.privacy : null;
    if (!privacy) {
      errors.push("manifesto do protocolo: privacy ausente/inválido");
    } else {
      for (const key of [
        "syntheticDataOnly",
        "noSecrets",
        "noPrivatePaths",
        "noNetwork",
        "noLlm",
        "noDaemon",
        "noRealDatabase",
        "neuralShadowUnchanged",
        "rlDisabled",
        "weightsUnchanged",
      ]) {
        if (privacy[key] !== true) {
          divergences.push(`manifesto do protocolo: privacy.${key} deve ser true`);
        }
      }
    }
    if (!isStringArray(manifest.limits) || manifest.limits.length === 0) {
      divergences.push("manifesto do protocolo: limits ausente/inválido");
    }
  }

  // 3. Scripts do package.json preservados
  const pkgAbs = join(root, "package.json");
  if (!isFile(pkgAbs)) {
    errors.push("package.json ausente");
  } else {
    let pkg: unknown;
    try {
      pkg = JSON.parse(readFileSync(pkgAbs, "utf8")) as unknown;
    } catch {
      errors.push("package.json inválido: JSON malformado");
    }
    if (pkg !== undefined) {
      const scripts = isRecord(pkg) && isRecord(pkg.scripts) ? pkg.scripts : null;
      if (!scripts) {
        errors.push("package.json sem scripts");
      } else {
        for (const [key, expected] of Object.entries(EXPECTED_PACKAGE_SCRIPTS)) {
          if (scripts[key] !== expected) {
            divergences.push(`script do package.json divergente: ${key}`);
          }
        }
      }
    }
  }

  // 4. Bench:ci com 11 benchmarks preservados
  if (DEFAULT_BENCHMARKS.length !== 11) {
    divergences.push(`bench:ci com lista divergente (esperado=11, atual=${DEFAULT_BENCHMARKS.length})`);
  }
  if (!DEFAULT_BENCHMARKS.some((item) => item.benchmark === "alias-recall")) {
    divergences.push("bench:ci sem alias-recall na fixture congelada");
  }

  // 5. Baselines v0.9 reais (check existente + hashes congelados + arquivo/manifesto)
  const baselinesCheck = checkReproducibleBaselines(root);
  if (!baselinesCheck.ok) {
    for (const error of baselinesCheck.errors) errors.push(error);
    for (const divergence of baselinesCheck.divergences) divergences.push(divergence);
  }
  const baselineDir = join(root, BASELINES_DIR_REL);
  const baselineManifestAbs = join(root, BASELINES_MANIFEST_REL);
  if (isFile(baselineManifestAbs)) {
    const manifestBuf = readFileSync(baselineManifestAbs);
    const digest = sha256Hex(manifestBuf);
    if (manifestBuf.length !== FROZEN_MANIFEST_BYTES) {
      divergences.push(
        `manifesto de baselines v0.9 divergente (bytes): ${BASELINES_MANIFEST_REL} (esperado=${FROZEN_MANIFEST_BYTES}, atual=${manifestBuf.length})`,
      );
    }
    if (digest !== FROZEN_MANIFEST_SHA256) {
      divergences.push(`manifesto de baselines v0.9 divergente (sha256): ${BASELINES_MANIFEST_REL}`);
    }
  }
  let actualTotal = 0;
  for (const expected of FROZEN_BASELINES) {
    const abs = join(baselineDir, expected.path);
    if (!isFile(abs)) {
      errors.push(`baseline congelado ausente: ${BASELINES_DIR_REL}/${expected.path}`);
      continue;
    }
    const buf = readFileSync(abs);
    actualTotal += buf.length;
    const digest = sha256Hex(buf);
    if (buf.length !== expected.bytes) {
      divergences.push(
        `baseline congelado divergente (bytes): ${expected.path} (esperado=${expected.bytes}, atual=${buf.length})`,
      );
    }
    if (digest !== expected.sha256) {
      divergences.push(`baseline congelado divergente (sha256): ${expected.path}`);
    }
    try {
      const artifact = JSON.parse(buf.toString("utf8")) as unknown;
      if (isRecord(artifact) && artifact.hash !== expected.projectionHash) {
        divergences.push(`baseline congelado divergente (projectionHash): ${expected.path}`);
      }
    } catch {
      divergences.push(`baseline congelado inválido (JSON malformado): ${expected.path}`);
    }
  }
  if (actualTotal !== FROZEN_BASELINE_TOTAL_BYTES && existsSync(baselineDir)) {
    divergences.push(
      `total de baselines v0.9 divergente (esperado=${FROZEN_BASELINE_TOTAL_BYTES}, atual=${actualTotal})`,
    );
  }

  // 6. Legado E10 real
  const legacyCheck = checkVersionedResults(root);
  if (!legacyCheck.ok) {
    for (const error of legacyCheck.errors) errors.push(error);
    for (const divergence of legacyCheck.divergences) divergences.push(divergence);
  } else if (legacyCheck.message !== FROZEN_LEGACY.message) {
    divergences.push(
      `legado E10 divergente (mensagem): esperado="${FROZEN_LEGACY.message}" atual="${legacyCheck.message}"`,
    );
  }
  if (
    legacyCheck.ok &&
    (legacyCheck.artifacts !== FROZEN_LEGACY.artifacts ||
      legacyCheck.totalBytes !== FROZEN_LEGACY.bytes ||
      legacyCheck.datasets !== FROZEN_LEGACY.datasets)
  ) {
    divergences.push("legado E10 divergente (37/494033/9)");
  }

  const allErrors = errors.map((item) => sanitizeDiagnostic(item, root));
  const allDivergences = divergences.map((item) => sanitizeDiagnostic(item, root));
  const ok = allErrors.length === 0 && allDivergences.length === 0;
  const exitCode = ok ? 0 : 1;
  const baselinesSummary = {
    ok: baselinesCheck.ok,
    artifacts: baselinesCheck.artifacts,
    totalBytes: baselinesCheck.totalBytes,
    message: sanitizeDiagnostic(baselinesCheck.message, root),
  };
  const legacySummary = {
    ok: legacyCheck.ok,
    artifacts: legacyCheck.artifacts,
    bytes: legacyCheck.totalBytes,
    datasets: legacyCheck.datasets,
    message: sanitizeDiagnostic(legacyCheck.message, root),
  };
  const message = ok
    ? `OK: protocolo E16 verificado — C1–C5, ${FROZEN_BASELINES.length} baselines v0.9 (${FROZEN_BASELINE_TOTAL_BYTES} bytes), legado E10 ${FROZEN_LEGACY.artifacts}/${FROZEN_LEGACY.bytes}/${FROZEN_LEGACY.datasets}, ${requiredFilesCount} arquivos e ${commandsCount} comandos obrigatórios`
    : `Falha: ${allErrors.length} erro(s), ${allDivergences.length} divergência(s)`;

  return {
    ok,
    exitCode,
    protocolVersion: PROTOCOL_VERSION,
    docPath: PROTOCOL_DOC_REL,
    manifestPath: PROTOCOL_MANIFEST_REL,
    criteria,
    sections: sectionsFound,
    requiredFiles: requiredFilesCount,
    commands: commandsCount,
    rollbackGroups,
    baselines: baselinesSummary,
    legacy: legacySummary,
    errors: allErrors,
    divergences: allDivergences,
    message,
  };
}

/**
 * Carrega a matriz de comandos do manifesto (fallback: nenhum comando) para
 * `--full`. Apenas entradas com `full=true` são executadas, na ordem do
 * manifesto, sem shell e sem mascarar exit codes.
 */
export function loadFullCommands(rootDir: string = ROOT): ProtocolCommand[] {
  const root = resolve(rootDir);
  const manifestAbs = join(root, PROTOCOL_MANIFEST_REL);
  if (!isFile(manifestAbs)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestAbs, "utf8")) as unknown;
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.validationMatrix)) return [];
  const commands: ProtocolCommand[] = [];
  for (const raw of parsed.validationMatrix as unknown[]) {
    if (!isRecord(raw)) continue;
    if (raw.full !== true) continue;
    if (!isNonEmptyString(raw.id) || !isNonEmptyString(raw.command)) continue;
    if (!isStringArray(raw.args) || raw.args.length === 0) continue;
    commands.push({ id: raw.id, command: raw.command, args: raw.args, full: raw.full });
  }
  return commands;
}

/**
 * Execução completa opcional da matriz do protocolo. Roda o check primeiro;
 * se o protocolo/baselines/legado estiverem inconsistentes, não executa os
 * demais comandos e propaga exit 1. Cada comando roda em processo próprio
 * (`process.execPath`), sem shell, com saída sanitizada/resumida e exit code
 * real; o primeiro exit != 0 é propagado (nunca força 0). Não grava arquivos.
 */
export function runV09Full(
  rootDir: string = ROOT,
  options: { timeoutMs?: number } = {},
): V09FullResult {
  const root = resolve(rootDir);
  const check = checkV09Protocol(root);
  const results: V09FullCommandResult[] = [];
  if (!check.ok) {
    return {
      ok: false,
      exitCode: 1,
      check,
      results,
      failed: [],
      message: check.message,
    };
  }
  const commands = loadFullCommands(root);
  if (commands.length === 0) {
    return {
      ok: false,
      exitCode: 1,
      check,
      results,
      failed: [],
      message: "Falha: matriz de validação ausente/vazia no manifesto do protocolo",
    };
  }
  const timeoutMs = options.timeoutMs ?? 600_000;
  const failed: string[] = [];
  let firstFailure = 0;
  for (const command of commands) {
    const outcome = spawnSync(process.execPath, command.args, {
      cwd: root,
      env: { ...process.env, DEEPSEEK_API_KEY: "" },
      encoding: "utf8",
      timeout: timeoutMs,
      killSignal: "SIGTERM",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timedOut = (outcome.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
    const status = typeof outcome.status === "number" ? outcome.status : null;
    const signal = outcome.signal ?? null;
    const exitCode =
      status !== null
        ? status
        : signal
          ? 128 + 1
          : timedOut
            ? 124
            : 127;
    const passed = exitCode === 0 && !timedOut && !outcome.error;
    const rawOutput = `${String(outcome.stdout ?? "")}\n${String(outcome.stderr ?? "")}`.trim();
    const lines = rawOutput.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const tail = lines.slice(-6).join("\n");
    results.push({
      id: command.id,
      command: command.command,
      exitCode: passed ? 0 : exitCode === 0 ? 1 : exitCode,
      passed,
      signal,
      timedOut,
      output: sanitizeDiagnostic(tail, root),
    });
    if (!passed) {
      failed.push(command.id);
      if (firstFailure === 0) firstFailure = exitCode === 0 ? 1 : exitCode;
    }
  }
  const ok = failed.length === 0;
  const exitCode = ok ? 0 : firstFailure || 1;
  const message = ok
    ? `OK: matriz de validação final E16 concluída (${results.length} comandos, exit 0)`
    : `Falha: ${failed.length} comando(s) da matriz E16 falharam (${failed.join(", ")})`;
  return { ok, exitCode, check, results, failed, message };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function printCheckText(result: V09ProtocolCheckResult): number {
  for (const error of result.errors) console.error(`[erro] ${error}`);
  for (const divergence of result.divergences) console.error(`[divergência] ${divergence}`);
  if (!result.ok) {
    if (result.errors.length === 0 && result.divergences.length > 0) {
      console.error(`Falha: ${result.divergences.length} divergência(s)`);
    } else {
      console.error(result.message);
    }
    return 1;
  }
  console.log(result.message);
  return 0;
}

function printFullText(result: V09FullResult): number {
  for (const error of result.check.errors) console.error(`[erro] ${error}`);
  for (const divergence of result.check.divergences) console.error(`[divergência] ${divergence}`);
  if (!result.check.ok) {
    console.error(result.message);
    return 1;
  }
  for (const entry of result.results) {
    const status = entry.passed ? "ok" : "falha";
    console.log(`[${status}] ${entry.id} (exit ${entry.exitCode}) — ${entry.command}`);
    if (!entry.passed && entry.output.length > 0) {
      console.error(`  ${entry.output.split("\n").join("\n  ")}`);
    }
  }
  if (!result.ok) {
    console.error(result.message);
    return result.exitCode || 1;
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
  const raw = rootArg ?? process.env.VALIDATE_V09_ROOT;
  if (!raw || raw.trim().length === 0) return ROOT;
  return resolve(raw);
}

function main(): void {
  const argv = process.argv.slice(2);
  const json = argv.includes("--json");
  const modes = ["--check", "--protocol", "--full"].filter((flag) => argv.includes(flag));
  if (modes.length !== 1) {
    console.error(
      "Uso: bun scripts/validate-v09.ts --check | --protocol | --full [--json] [--root <dir>]",
    );
    process.exit(2);
  }
  const root = resolveCliRoot(argv);
  const mode = modes[0];
  if (mode === "--full") {
    const result = runV09Full(root);
    if (json) console.log(JSON.stringify(result, null, 2));
    process.exit(json ? (result.ok ? 0 : result.exitCode || 1) : printFullText(result));
  }
  const result = checkV09Protocol(root);
  if (json) console.log(JSON.stringify(result, null, 2));
  process.exit(json ? result.exitCode : printCheckText(result));
}

if (import.meta.main) {
  main();
}
