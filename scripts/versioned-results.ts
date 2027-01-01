/**
 * Versiona artefatos compactos de benchmark com manifesto e integridade.
 *
 * Uso:
 *   bun scripts/versioned-results.ts --collect
 *   bun scripts/versioned-results.ts --check
 *
 * --collect copia uma allowlist de relatórios/modelos compactos de
 * `bench/results/` (e modelos pequenos de `~/.memd/models/`) para
 * `bench/results/versioned/`, gera `manifest.json` determinístico e recusa
 * explicitamente datasets volumosos, logs de estado, erros e arquivos grandes
 * ou com segredos.
 * --check valida existência, bytes e sha256 dos artefatos do manifesto e
 * garante que não há arquivos não listados em `bench/results/versioned/`.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RESULTS_DIR = join(ROOT, "bench", "results");
const VERSIONED_DIR = join(RESULTS_DIR, "versioned");
const MANIFEST_PATH = join(VERSIONED_DIR, "manifest.json");
const MODELS_DIR = join(homedir(), ".memd", "models");

const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024;

const FORBIDDEN_BASENAMES = new Set(["projects.jsonl", "calls.jsonl", "state.json"]);
const FORBIDDEN_EXTENSIONS = new Set([".err", ".exit"]);
const NON_ARTIFACT_FILES = new Set(["manifest.json", "README.md"]);

type Kind = "report" | "model";
type SourceKind = "deterministic" | "synthetic-llm" | "live" | "unknown";

interface SecretPattern {
  name: string;
  regex: RegExp;
}

const SECRET_PATTERNS: SecretPattern[] = [
  { name: "sk-key", regex: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { name: "api-key", regex: /\bapi[_-]?key\s*[:=]\s*["']?[A-Za-z0-9_\-]{8,}/i },
  { name: "bearer", regex: /\bBearer\s+[A-Za-z0-9._\-]{10,}/i },
  { name: "password", regex: /\bpassword\s*[:=]/i },
  { name: "deepseek-env", regex: /\bDEEPSEEK_API_KEY\b/ },
  { name: "token-assignment", regex: /\btoken\s*[:=]\s*["']?[A-Za-z0-9._\-]{16,}/i },
  // Tokens longos arbitrários, exceto SHA-1 hex de 40 chars (ex.: hash de commit git),
  // que são identificadores públicos e não credenciais.
  {
    name: "long-token",
    regex: /\b(?![0-9a-f]{40}\b)(?=[A-Za-z0-9_-]{40,}\b)(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{40,}\b/,
  },
];

interface Candidate {
  abs: string;
  rel: string; // caminho relativo em relation a bench/results/versioned (posix)
  source: string; // caminho de origem exibido no manifesto
  kind: Kind;
}

interface ArtifactEntry {
  path: string;
  sha256: string;
  bytes: number;
  kind: Kind;
  sourceKind: SourceKind;
  model: string | null;
  commit: string;
  command: string | null;
  args: Record<string, unknown> | null;
  date: string | null;
  budgetUsd: number | null;
  spentUsd: number | null;
  source: string;
}

interface DatasetEntry {
  path: string;
  bytes: number;
  lines: number;
  sha256: string;
  regenerate: string;
}

interface Manifest {
  schema: 1;
  generatedBy: string;
  commit: string;
  policy: {
    maxFileBytes: number;
    maxTotalBytes: number;
    excludedNames: string[];
    excludedExtensions: string[];
  };
  artifacts: ArtifactEntry[];
  datasets: DatasetEntry[];
}

function toPosix(p: string): string {
  return p.split(sep).join("/");
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function gitHead(): string {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function normalizePath(p: string): string {
  if (!p) return p;
  const abs = resolve(p);
  const relRoot = relative(ROOT, abs);
  if (!relRoot.startsWith("..")) return toPosix(relRoot);
  const relModels = relative(resolve(MODELS_DIR), abs);
  if (!relModels.startsWith("..")) return `~/.memd/models/${toPosix(relModels)}`;
  return p;
}

function isForbiddenName(name: string): string | null {
  if (FORBIDDEN_BASENAMES.has(name)) return `nome proibido (${name})`;
  if (FORBIDDEN_EXTENSIONS.has(extname(name))) return `extensão proibida (${extname(name)})`;
  return null;
}

export function scanSecrets(text: string): string | null {
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.regex.test(text)) return pattern.name;
  }
  return null;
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

function sanitizeDiagnosticValue(value: unknown, max = 120): string {
  const raw = typeof value === "string" ? value : String(value);
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "?");
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

function listJsonFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsonFiles(abs));
    else if (entry.isFile() && entry.name.endsWith(".json")) out.push(abs);
  }
  return out.sort();
}

function discoverCandidates(): Candidate[] {
  const candidates: Candidate[] = [];
  const add = (abs: string, rel: string, source: string, kind: Kind) => {
    if (!existsSync(abs)) return;
    if (!statSync(abs).isFile()) return;
    candidates.push({ abs, rel, source, kind });
  };

  // JSONs compactos no topo de bench/results/
  if (existsSync(RESULTS_DIR)) {
    for (const entry of readdirSync(RESULTS_DIR, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      if (FORBIDDEN_BASENAMES.has(entry.name)) continue;
      add(
        join(RESULTS_DIR, entry.name),
        entry.name,
        `bench/results/${entry.name}`,
        "report",
      );
    }
  }

  // Relatórios, modelos neurais e auditorias das suítes sintéticas
  for (const entry of existsSync(RESULTS_DIR) ? readdirSync(RESULTS_DIR, { withFileTypes: true }) : []) {
    if (!entry.isDirectory() || !entry.name.startsWith("attention-synth-")) continue;
    for (const name of ["report.json", "model.json", "audit.json"]) {
      const rel = `${entry.name}/${name}`;
      add(
        join(RESULTS_DIR, entry.name, name),
        rel,
        `bench/results/${rel}`,
        name === "model.json" ? "model" : "report",
      );
    }
  }

  // Experimentos neurais (relatórios, modelos e avaliações externas)
  for (const abs of listJsonFiles(join(RESULTS_DIR, "attention-experiment"))) {
    const rel = toPosix(relative(RESULTS_DIR, abs));
    const name = basename(abs);
    if (FORBIDDEN_BASENAMES.has(name)) continue;
    add(abs, rel, `bench/results/${rel}`, name === "model.json" ? "model" : "report");
  }

  // Relatório compacto do harness determinístico de ablações (allowlist explícita).
  const ablationSource = join(RESULTS_DIR, "ablation", "report.json");
  const ablationVersioned = join(VERSIONED_DIR, "ablation", "report.json");
  if (existsSync(ablationSource)) {
    add(ablationSource, "ablation/report.json", "bench/results/ablation/report.json", "report");
  } else if (existsSync(ablationVersioned)) {
    add(ablationVersioned, "ablation/report.json", "bench/results/ablation/report.json", "report");
  }

  // Modelos pequenos implantados localmente
  if (existsSync(MODELS_DIR)) {
    for (const entry of readdirSync(MODELS_DIR, { withFileTypes: true })) {
      if (!entry.isFile() || !/^attention-nn.*\.json$/.test(entry.name)) continue;
      add(
        join(MODELS_DIR, entry.name),
        `models/${entry.name}`,
        `~/.memd/models/${entry.name}`,
        "model",
      );
    }
  }

  const byRel = new Map<string, Candidate>();
  for (const c of candidates) byRel.set(c.rel, c);
  return [...byRel.values()].sort((a, b) => a.rel.localeCompare(b.rel));
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function inferDate(parsed: Record<string, unknown> | null): string | null {
  if (!parsed) return null;
  const metadata = asRecord(parsed.metadata);
  const raw = [
    parsed.generatedAt,
    parsed.trainedAt,
    metadata?.trainedAt,
    parsed.createdAt,
    parsed.finishedAt,
    parsed.date,
  ].find((v) => typeof v === "number" || typeof v === "string");
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw > 1e9 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof raw === "string") {
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? raw : d.toISOString();
  }
  return null;
}

export function inferSourceKind(parsed: Record<string, unknown> | null, rel: string, kind: Kind): SourceKind {
  const benchmark = asString(parsed?.benchmark);
  if (benchmark?.startsWith("a15-")) {
    if (parsed?.live === true) return "live";
    if (parsed?.deterministic === true && parsed?.llm === false) return "deterministic";
  }
  if (benchmark === "ablation" && parsed?.deterministic === true && parsed?.llm === false) {
    return "deterministic";
  }
  if (parsed?.live === true || benchmark === "continuity-opencode" || benchmark === "p2-06-opencode") {
    return "live";
  }
  if (
    parsed?.synthetic === true ||
    benchmark === "attention-nn" ||
    benchmark === "attention-eval-only" ||
    rel.includes("attention-synth") ||
    rel.includes("attention-experiment") ||
    kind === "model"
  ) {
    return "synthetic-llm";
  }
  return "unknown";
}

const DIR_SUITES: Record<string, string> = {
  "attention-synth-complex": "complex",
  "attention-synth-adversarial": "adversarial",
  "attention-synth-trajectory": "trajectory",
  "attention-synth-validation": "validation",
};

function suiteForDir(dirName: string): string {
  if (DIR_SUITES[dirName]) return DIR_SUITES[dirName]!;
  try {
    const state = parseJsonObject(
      readFileSync(join(RESULTS_DIR, dirName, "state.json"), "utf8"),
    );
    const suite = asString(state?.suite);
    if (suite) return suite;
  } catch {
    // sem state.json
  }
  return "default";
}

export function inferCommandAndArgs(
  parsed: Record<string, unknown> | null,
  rel: string,
  kind: Kind,
): { command: string | null; args: Record<string, unknown> | null } {
  if (!parsed) return { command: null, args: null };
  const benchmark = asString(parsed.benchmark);
  const dirRel = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";

  if (benchmark === "a15-e001" || benchmark === "a15-e002" || benchmark === "a15-matrix") {
    const out = `bench/results/${basename(rel)}`;
    return {
      command: `bun bench/${benchmark}.ts --json --out-report=${out}`,
      args: { json: true, out },
    };
  }

  if (benchmark === "attention-eval-only") {
    const evalDir = normalizePath(asString(parsed.evalDir) ?? "");
    const seeds = asNumber(parsed.seeds);
    const modelsRaw = Array.isArray(parsed.models) ? parsed.models : [];
    const models = modelsRaw
      .map((m) => asRecord(m))
      .filter((m): m is Record<string, unknown> => m !== null)
      .map((m) => `${asString(m.label) ?? "model"}=${normalizePath(asString(m.path) ?? "")}`);
    const args: Record<string, unknown> = { evalDir, seeds, models: models.map((m) => m.split("=")[0]) };
    const parts = [
      "bun bench/attention-nn.ts --eval-only",
      evalDir ? `--eval-dir=${evalDir}` : null,
      models.length ? `--models=${models.join(",")}` : null,
      seeds !== null ? `--seeds=${seeds}` : null,
      `--out-report=bench/results/${rel.startsWith("attention-experiment/") ? rel : basename(rel)}`,
    ].filter((p): p is string => p !== null);
    return { command: parts.join(" "), args };
  }

  if (benchmark === "ablation") {
    const out = "bench/results/versioned/ablation/report.json";
    return {
      command: `bun bench/ablation.ts --json --out=${out}`,
      args: { json: true, out },
    };
  }

  if (benchmark === "continuity-opencode") {
    const maxCostUsd = asNumber(parsed.maxCostUsd);
    const args: Record<string, unknown> = { live: parsed.live === true, maxCostUsd };
    const command = [
      "bun bench/continuity-opencode.ts --live",
      maxCostUsd !== null ? `--max-cost-usd=${maxCostUsd}` : null,
      "--json",
    ]
      .filter((p): p is string => p !== null)
      .join(" ");
    return { command, args };
  }

  if (benchmark === "p2-06-opencode") {
    const groups = Array.isArray(parsed.groups) ? parsed.groups.join(",") : "";
    const tasks = Array.isArray(parsed.tasks) ? parsed.tasks.join(",") : "";
    const repetitions = asNumber(parsed.repetitions);
    const order = asString(parsed.order);
    const maxCostUsd = asNumber(parsed.maxCostUsd);
    const args: Record<string, unknown> = {
      live: parsed.live === true,
      groups,
      tasks,
      repetitions,
      order,
      maxCostUsd,
    };
    const command = [
      "bun bench/p2-06-opencode.ts --live",
      groups ? `--groups=${groups}` : null,
      tasks ? `--tasks=${tasks}` : null,
      repetitions !== null ? `--repetitions=${repetitions}` : null,
      order ? `--order=${order}` : null,
      maxCostUsd !== null ? `--max-cost-usd=${maxCostUsd}` : null,
      "--json",
      `--out-report=bench/results/${basename(rel)}`,
    ]
      .filter((p): p is string => p !== null)
      .join(" ");
    return { command, args };
  }

  if (rel.endsWith("/audit.json")) {
    const suite = asString(parsed.suite) ?? suiteForDir(dirRel.split("/").pop() ?? dirRel);
    const args: Record<string, unknown> = { suite, dir: `bench/results/${dirRel}` };
    return {
      command: `bun bench/attention-data-gen.ts --suite=${suite} --dir=bench/results/${dirRel}`,
      args,
    };
  }

  if (benchmark === "attention-nn") {
    const metadata = asRecord(parsed.metadata);
    const training = asRecord(parsed.training);
    const epochs = asNumber(training?.epochs) ?? asNumber(metadata?.epochs) ?? 20;
    const hidden = asNumber(training?.hidden) ?? asNumber(metadata?.hidden) ?? 24;
    const dataset = asRecord(parsed.dataset);
    const sources = Array.isArray(dataset?.sources) ? dataset.sources : [];
    if (sources.length > 0) {
      const dirs = sources
        .map((s) => asRecord(s))
        .filter((s): s is Record<string, unknown> => s !== null)
        .map((s) => `${asString(s.label) ?? "src"}:${normalizePath(asString(s.dir) ?? "")}`);
      const dirsArg = dirs.join(",");
      const args: Record<string, unknown> = { dirs: dirs.map((d) => d.split(":")[0]), epochs, hidden };
      const command = [
        "bun bench/attention-nn.ts",
        `--dirs=${dirsArg}`,
        `--out=bench/results/${dirRel}/model.json`,
        `--epochs=${epochs}`,
        `--hidden=${hidden}`,
      ].join(" ");
      return { command, args };
    }
    const sourceDir = normalizePath(
      asString(metadata?.sourceDir) ?? asString(parsed.sourceDir) ?? `bench/results/${dirRel}`,
    );
    const args: Record<string, unknown> = { dir: sourceDir, epochs, hidden };
    const command = [
      "bun bench/attention-nn.ts",
      `--dir=${sourceDir}`,
      `--epochs=${epochs}`,
      `--hidden=${hidden}`,
      kind === "model" ? null : null,
    ]
      .filter((p): p is string => p !== null)
      .join(" ");
    return { command, args };
  }

  if (rel.startsWith("models/")) {
    const metadata = asRecord(parsed.metadata);
    const epochs = asNumber(metadata?.epochs) ?? 20;
    const hidden = asNumber(metadata?.hidden) ?? 24;
    const sourceDir = normalizePath(asString(metadata?.sourceDir) ?? "");
    const args: Record<string, unknown> = { dir: sourceDir, epochs, hidden };
    const command = [
      "bun bench/attention-nn.ts",
      sourceDir ? `--dir=${sourceDir}` : null,
      `--epochs=${epochs}`,
      `--hidden=${hidden}`,
      `--out=~/.memd/models/${basename(rel)}`,
    ]
      .filter((p): p is string => p !== null)
      .join(" ");
    return { command, args };
  }

  return { command: null, args: null };
}

function collectDatasets(): DatasetEntry[] {
  const datasets: DatasetEntry[] = [];
  if (!existsSync(RESULTS_DIR)) return datasets;
  for (const entry of readdirSync(RESULTS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === "versioned") continue;
    const abs = join(RESULTS_DIR, entry.name, "projects.jsonl");
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    const buf = readFileSync(abs);
    const text = buf.toString("utf8");
    const lines = text.length === 0 ? 0 : text.split("\n").filter((l) => l.length > 0).length;
    const suite = suiteForDir(entry.name);
    let regenerate: string;
    if (entry.name === "attention-synth-combined") {
      regenerate =
        "bun bench/attention-data-gen.ts --suite=default --dir=bench/results/attention-synth-full && " +
        "bun bench/attention-data-gen.ts --suite=default --dir=bench/results/attention-synth-rl && " +
        "cat bench/results/attention-synth-full/projects.jsonl bench/results/attention-synth-rl/projects.jsonl > bench/results/attention-synth-combined/projects.jsonl";
    } else {
      regenerate = `bun bench/attention-data-gen.ts --suite=${suite} --dir=bench/results/${entry.name}`;
    }
    datasets.push({
      path: `bench/results/${entry.name}/projects.jsonl`,
      bytes: buf.length,
      lines,
      sha256: sha256(buf),
      regenerate,
    });
  }
  return datasets.sort((a, b) => a.path.localeCompare(b.path));
}

function refusedSummary(desiredPaths: Set<string>): string[] {
  const lines: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (dir === RESULTS_DIR && entry.name === "versioned") continue;
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = toPosix(relative(RESULTS_DIR, abs));
      if (desiredPaths.has(rel)) continue;
      const size = statSync(abs).size;
      const forbidden = isForbiddenName(entry.name);
      if (forbidden) {
        lines.push(`[recusa] bench/results/${rel}: ${forbidden}`);
      } else if (size > MAX_FILE_BYTES) {
        lines.push(`[recusa] bench/results/${rel}: maior que ${MAX_FILE_BYTES} bytes (${size})`);
      }
    }
  };
  walk(RESULTS_DIR);
  return lines.sort();
}

function buildArtifact(
  candidate: Candidate,
  text: string,
  buf: Buffer,
  commit: string,
): ArtifactEntry {
  const parsed = parseJsonObject(text);
  if (!parsed) {
    throw new Error(`artefato não é um objeto JSON válido: ${candidate.rel}`);
  }
  let commandParsed: Record<string, unknown> | null = parsed;
  if (candidate.kind === "model" && !asString(parsed.benchmark) && candidate.rel.endsWith("/model.json")) {
    const siblingReport = candidate.abs.replace(/model\.json$/, "report.json");
    if (existsSync(siblingReport)) {
      const report = parseJsonObject(readFileSync(siblingReport, "utf8"));
      if (report) {
        commandParsed = {
          ...report,
          metadata: parsed.metadata ?? report.metadata,
          sourceDir: report.sourceDir,
          dataset: report.dataset,
        };
      }
    }
  }
  const { command, args } = inferCommandAndArgs(commandParsed, candidate.rel, candidate.kind);
  const metadata = asRecord(parsed.metadata);
  const model =
    asString(parsed.model) ??
    (candidate.kind === "model" || candidate.rel.startsWith("models/") ? "attention-nn" : null);
  return {
    path: candidate.rel,
    sha256: sha256(buf),
    bytes: buf.length,
    kind: candidate.kind,
    sourceKind: inferSourceKind(parsed, candidate.rel, candidate.kind),
    model,
    commit,
    command,
    args,
    date: inferDate(parsed),
    budgetUsd:
      asNumber(parsed.budgetUsd) ??
      asNumber(parsed.maxBudgetUsd) ??
      asNumber(parsed.maxCostUsd) ??
      null,
    spentUsd: asNumber(parsed.spentUsd) ?? asNumber(metadata?.spentUsd) ?? null,
    source: candidate.source,
  };
}

function pruneVersioned(desired: Set<string>): void {
  if (!existsSync(VERSIONED_DIR)) return;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      const rel = toPosix(relative(VERSIONED_DIR, abs));
      if (NON_ARTIFACT_FILES.has(rel)) continue;
      if (!desired.has(rel)) {
        unlinkSync(abs);
        console.log(`[limpo] bench/results/versioned/${rel}`);
      }
    }
  };
  walk(VERSIONED_DIR);
}

function writeManifest(manifest: Manifest): void {
  const json = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(MANIFEST_PATH, json, "utf8");
}

function collect(): void {
  const commit = gitHead();
  const candidates = discoverCandidates();
  const desired = new Set(candidates.map((c) => c.rel));

  const refused = refusedSummary(desired);
  for (const line of refused) console.log(line);

  const prepared: Array<{ candidate: Candidate; buf: Buffer; text: string }> = [];
  let totalBytes = 0;

  for (const candidate of candidates) {
    const name = basename(candidate.abs);
    const forbidden = isForbiddenName(name);
    if (forbidden) {
      throw new Error(`artefato recusado: ${candidate.rel} (${forbidden})`);
    }
    const stat = statSync(candidate.abs);
    if (stat.size > MAX_FILE_BYTES) {
      throw new Error(
        `artefato recusado: ${candidate.rel} tem ${stat.size} bytes (> limite de ${MAX_FILE_BYTES} bytes / 256 KB)`,
      );
    }
    const buf = readFileSync(candidate.abs);
    const text = buf.toString("utf8");
    const secret = scanSecrets(text);
    if (secret) {
      throw new Error(
        `coleta abortada: possível segredo (${secret}) detectado em ${candidate.rel}; remova/anonimize o artefato antes de versionar`,
      );
    }
    totalBytes += buf.length;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new Error(
        `coleta recusada: total de artefatos excede o teto de ${MAX_TOTAL_BYTES} bytes (2 MB)`,
      );
    }
    prepared.push({ candidate, buf, text });
  }

  mkdirSync(VERSIONED_DIR, { recursive: true });
  pruneVersioned(desired);

  const artifacts: ArtifactEntry[] = [];
  for (const { candidate, buf, text } of prepared) {
    const dest = join(VERSIONED_DIR, candidate.rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, buf);
    const entry = buildArtifact(candidate, text, buf, commit);
    artifacts.push(entry);
    console.log(`[versionado] ${candidate.rel} (${buf.length} bytes, ${entry.kind}/${entry.sourceKind})`);
  }
  artifacts.sort((a, b) => a.path.localeCompare(b.path));

  const datasets = collectDatasets();
  const manifest: Manifest = {
    schema: 1,
    generatedBy: "scripts/versioned-results.ts --collect",
    commit,
    policy: {
      maxFileBytes: MAX_FILE_BYTES,
      maxTotalBytes: MAX_TOTAL_BYTES,
      excludedNames: [...FORBIDDEN_BASENAMES].sort(),
      excludedExtensions: [...FORBIDDEN_EXTENSIONS].sort(),
    },
    artifacts,
    datasets,
  };
  writeManifest(manifest);

  console.log(
    `Coleta concluída: ${artifacts.length} artefatos (${totalBytes} bytes), ${datasets.length} datasets referenciados, commit ${commit}`,
  );
}

export interface VersionedCheckResult {
  ok: boolean;
  exitCode: number;
  errors: string[];
  divergences: string[];
  message: string;
  artifacts: number;
  totalBytes: number;
  datasets: number;
}

/**
 * Verificação offline e somente leitura do manifesto/artefatos versionados.
 * Aceita uma raiz alternativa (testes em tmpdir) sem tocar o repositório real.
 * Não usa rede e não lê `~/.memd/models`.
 */
export function checkVersionedResults(rootDir: string = ROOT): VersionedCheckResult {
  const versionedDir = join(rootDir, "bench", "results", "versioned");
  const manifestPath = join(versionedDir, "manifest.json");
  const base: VersionedCheckResult = {
    ok: false,
    exitCode: 1,
    errors: [],
    divergences: [],
    message: "",
    artifacts: 0,
    totalBytes: 0,
    datasets: 0,
  };

  if (!existsSync(manifestPath)) {
    return { ...base, errors: ["manifesto ausente: bench/results/versioned/manifest.json"] };
  }
  let manifest: Manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
  } catch {
    return { ...base, errors: ["manifesto inválido: JSON malformado"] };
  }
  if (
    !manifest ||
    typeof manifest !== "object" ||
    manifest.schema !== 1 ||
    !Array.isArray(manifest.artifacts) ||
    !Array.isArray(manifest.datasets)
  ) {
    return { ...base, errors: ["esquema de manifesto não reconhecido"] };
  }

  const policy = asRecord((manifest as unknown as Record<string, unknown>).policy);
  const extraNames = new Set(
    (Array.isArray(policy?.excludedNames) ? policy.excludedNames : [])
      .filter((item): item is string => typeof item === "string" && item.length > 0),
  );
  const extraExtensions = new Set(
    (Array.isArray(policy?.excludedExtensions) ? policy.excludedExtensions : [])
      .filter((item): item is string => typeof item === "string" && item.length > 0),
  );

  const divergences: string[] = [];
  const listed = new Set<string>();
  let totalBytes = 0;

  for (const artifact of manifest.artifacts) {
    const entry = asRecord(artifact);
    if (!entry) {
      divergences.push(`entrada inválida no manifesto: ${sanitizeDiagnosticValue(artifact)}`);
      continue;
    }
    const rel = entry.path;
    if (
      typeof rel !== "string" ||
      rel.length === 0 ||
      rel.startsWith("/") ||
      rel.includes("\\") ||
      rel.split("/").includes("..") ||
      rel === "."
    ) {
      divergences.push(`caminho inválido no manifesto: ${sanitizeDiagnosticValue(rel)}`);
      continue;
    }
    const abs = join(versionedDir, rel);
    const inside = relative(versionedDir, abs);
    if (inside.startsWith("..") || inside.length === 0) {
      divergences.push(`caminho inválido no manifesto (fora do diretório versionado): ${sanitizeDiagnosticValue(rel)}`);
      continue;
    }
    listed.add(rel);
    const forbidden = forbiddenNameForArtifact(rel, extraNames, extraExtensions);
    if (forbidden) {
      divergences.push(`nome/extensão proibida no manifesto: ${sanitizeDiagnosticValue(rel)} (${forbidden})`);
      continue;
    }
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      divergences.push(`ausente: ${rel}`);
      continue;
    }
    const buf = readFileSync(abs);
    totalBytes += buf.length;
    if (buf.length !== entry.bytes) {
      divergences.push(`bytes divergentes: ${rel} (manifesto=${String(entry.bytes)}, arquivo=${buf.length})`);
    }
    const digest = sha256(buf);
    if (digest !== entry.sha256) {
      divergences.push(`sha256 divergente: ${rel} (manifesto=${String(entry.sha256)}, arquivo=${digest})`);
    }
    if (buf.length > MAX_FILE_BYTES) {
      divergences.push(`arquivo acima do limite de 256 KB: ${rel} (${buf.length} bytes)`);
    }
    const secret = scanSecrets(buf.toString("utf8"));
    if (secret) {
      divergences.push(`possível segredo (${secret}) em ${rel}`);
    }
  }

  if (totalBytes > MAX_TOTAL_BYTES) {
    divergences.push(`total acima do teto de 2 MB: ${totalBytes} bytes`);
  }

  if (existsSync(versionedDir)) {
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const abs = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(abs);
          continue;
        }
        if (!entry.isFile()) continue;
        const rel = toPosix(relative(versionedDir, abs));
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
    walk(versionedDir);
  }

  if (divergences.length > 0) {
    return {
      ...base,
      divergences,
      artifacts: manifest.artifacts.length,
      totalBytes,
      datasets: manifest.datasets.length,
    };
  }

  const message = `OK: ${manifest.artifacts.length} artefatos verificados (${totalBytes} bytes), ${manifest.datasets.length} datasets referenciados`;
  return {
    ok: true,
    exitCode: 0,
    errors: [],
    divergences: [],
    message,
    artifacts: manifest.artifacts.length,
    totalBytes,
    datasets: manifest.datasets.length,
  };
}

function printCheckResult(result: VersionedCheckResult): number {
  for (const error of result.errors) console.error(`[erro] ${error}`);
  for (const divergence of result.divergences) console.error(`[divergência] ${divergence}`);
  if (result.errors.length > 0) {
    return 1;
  }
  if (result.divergences.length > 0) {
    console.error(`Falha: ${result.divergences.length} divergência(s)`);
    return 1;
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
  const raw = rootArg ?? process.env.VERSIONED_RESULTS_ROOT;
  if (!raw || raw.trim().length === 0) return ROOT;
  return resolve(raw);
}

function main(): void {
  const argv = process.argv.slice(2);
  const collectFlag = argv.includes("--collect");
  const checkFlag = argv.includes("--check");
  if (collectFlag === checkFlag) {
    console.error("Uso: bun scripts/versioned-results.ts --collect | --check [--root <dir>]");
    process.exit(2);
  }
  if (collectFlag) {
    try {
      collect();
    } catch (error) {
      console.error(`[erro] ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }
  process.exit(printCheckResult(checkVersionedResults(resolveCliRoot(argv))));
}

if (import.meta.main) {
  main();
}
