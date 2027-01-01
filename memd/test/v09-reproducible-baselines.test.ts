import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_BENCHMARKS } from "../../scripts/bench-ci.ts";
import {
  BASE_REVISION_COMMIT,
  BASELINES_FAMILY,
  BENCHMARK_COMMANDS,
  BENCHMARK_NAMES,
  MAX_BASELINE_FILE_BYTES,
  MAX_BASELINE_TOTAL_BYTES,
  baselinesDirFor,
  checkReproducibleBaselines,
  compareReproducibleBaselines,
  projectionHash,
  scanBaselineSecrets,
  scanPrivateData,
  type BaselineArtifact,
  type BaselinesManifest,
} from "../../scripts/reproducible-baselines.ts";
import { checkVersionedResults } from "../../scripts/versioned-results.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const REPO_BASELINE_DIR = baselinesDirFor(REPO_ROOT);
const BASELINE_FILES = [
  "manifest.json",
  "projeto-h-eval.json",
  "synthetic-specializations.json",
  "synthetic-strategies-attention.json",
];
const HEX64 = /^[0-9a-f]{64}$/;

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (!fn) continue;
    try {
      fn();
    } catch {
      // ignore
    }
  }
});

function sha256(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function copyBaselinesToRoot(): { root: string; dir: string } {
  const root = tempDir("memoria-e15-baselines-");
  const dir = baselinesDirFor(root);
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(REPO_BASELINE_DIR)) {
    if (!BASELINE_FILES.includes(name)) continue;
    writeFileSync(join(dir, name), readFileSync(join(REPO_BASELINE_DIR, name)));
  }
  return { root, dir };
}

function readArtifact(dir: string, rel: string): BaselineArtifact {
  return JSON.parse(readFileSync(join(dir, rel), "utf8")) as BaselineArtifact;
}

function readManifest(dir: string): BaselinesManifest {
  return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as BaselinesManifest;
}

function writeManifest(dir: string, manifest: BaselinesManifest): void {
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

function syncArtifact(dir: string, rel: string, artifact: BaselineArtifact): void {
  const text = `${JSON.stringify(artifact, null, 2)}\n`;
  writeFileSync(join(dir, rel), text, "utf8");
  const manifest = readManifest(dir);
  const entry = manifest.artifacts.find((item) => item.path === rel);
  if (!entry) throw new Error(`entrada ausente no manifesto: ${rel}`);
  entry.sha256 = sha256(Buffer.from(text, "utf8"));
  entry.bytes = Buffer.byteLength(text, "utf8");
  entry.benchmark = artifact.benchmark;
  entry.protocolVersion = artifact.protocolVersion;
  entry.nowMs = artifact.nowMs;
  entry.seed = artifact.seed;
  entry.command = artifact.command;
  entry.projectionHash = artifact.hash;
  entry.sourceRevision = artifact.sourceRevision;
  entry.comparability = artifact.comparability;
  entry.limits = artifact.limits;
  writeManifest(dir, manifest);
}

function snapshotTree(dir: string): string {
  const lines: string[] = [];
  const walk = (current: string) => {
    if (!existsSync(current)) return;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const abs = join(current, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) {
        const digest = createHash("sha256").update(readFileSync(abs)).digest("hex");
        lines.push(`${abs.slice(dir.length)}:${digest}`);
      }
    }
  };
  walk(dir);
  return lines.sort().join("\n");
}

function runCli(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: result.status,
    signal: result.signal ?? null,
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
    error: result.error,
  };
}

function cliEnv(_root?: string): Record<string, string> {
  // HOME isolado fora do root verificado (evita cache do runtime dentro do snapshot).
  return { HOME: join(tempDir("memoria-e15-home-"), "sem-home"), DEEPSEEK_API_KEY: "" };
}

function assertCheckFailure(root: string, expected: string[]): void {
  const before = snapshotTree(root);
  const result = checkReproducibleBaselines(root);
  expect(result.ok).toBe(false);
  expect(result.exitCode).toBe(1);
  const combined = [...result.errors, ...result.divergences].join(" | ");
  for (const needle of expected) expect(combined).toContain(needle);
  expect(snapshotTree(root)).toBe(before);

  const cli = runCli(
    ["scripts/reproducible-baselines.ts", "--check", "--root", root],
    cliEnv(root),
  );
  expect(cli.error).toBeUndefined();
  expect(cli.signal).toBeNull();
  expect(cli.status).toBe(1);
  expect(cli.stderr).toContain("[");
  expect(snapshotTree(root)).toBe(before);
}

describe("E15 — calibração e artefatos reproduzíveis (v0.9)", () => {
  test("E15.1 baselines v0.9 congelados/compactos: manifesto, check offline, somente leitura e fonte sem rede", () => {
    const check = checkReproducibleBaselines(REPO_ROOT);
    expect(check.ok).toBe(true);
    expect(check.exitCode).toBe(0);
    expect(check.errors).toEqual([]);
    expect(check.divergences).toEqual([]);
    expect(check.artifacts).toBe(3);
    expect(check.benchmarks).toEqual([...BENCHMARK_NAMES].sort());
    expect(check.totalBytes).toBeGreaterThan(0);
    expect(check.totalBytes).toBeLessThanOrEqual(MAX_BASELINE_TOTAL_BYTES);
    expect(check.message).toContain("OK: 3 baselines v0.9 verificados");
    expect(check.message).toContain(`família ${BASELINES_FAMILY}`);

    expect(readdirSync(REPO_BASELINE_DIR).filter((name) => !name.startsWith(".")).sort()).toEqual(
      [...BASELINE_FILES].sort(),
    );

    const manifest = readManifest(REPO_BASELINE_DIR);
    expect(manifest.schema).toBe(1);
    expect(manifest.generatedBy).toBe("scripts/reproducible-baselines.ts --collect");
    expect(manifest.family).toBe(BASELINES_FAMILY);
    expect(manifest.policy.maxFileBytes).toBe(MAX_BASELINE_FILE_BYTES);
    expect(manifest.policy.maxTotalBytes).toBe(MAX_BASELINE_TOTAL_BYTES);
    expect(manifest.policy.excludedNames).toContain("state.json");
    expect(manifest.policy.excludedExtensions).toContain(".err");
    expect(manifest.artifacts.length).toBe(BENCHMARK_NAMES.length);

    let total = 0;
    for (const benchmark of BENCHMARK_NAMES) {
      const rel = `${benchmark}.json`;
      const path = join(REPO_BASELINE_DIR, rel);
      const buf = readFileSync(path);
      total += buf.length;
      expect(buf.length).toBeLessThan(MAX_BASELINE_FILE_BYTES);
      const artifact = readArtifact(REPO_BASELINE_DIR, rel);
      expect(artifact.schema).toBe(1);
      expect(artifact.identity).toBe(`v09:${benchmark}`);
      expect(artifact.family).toBe(BASELINES_FAMILY);
      expect(artifact.benchmark).toBe(benchmark);
      expect(artifact.command).toBe(BENCHMARK_COMMANDS[benchmark]);
      expect(artifact.protocolVersion.length).toBeGreaterThan(0);
      expect(Number.isFinite(artifact.nowMs)).toBe(true);
      expect(artifact.projection.benchmark).toBe(benchmark);
      expect(artifact.projection.protocolVersion).toBe(artifact.protocolVersion);
      expect(artifact.projection.nowMs).toBe(artifact.nowMs);
      expect(artifact.projection.seed).toBe(artifact.seed);
      expect(artifact.hash).toMatch(HEX64);
      expect(artifact.hash).toBe(projectionHash(artifact.projection));
      expect(artifact.projection.passed).toBe(true);
      expect(artifact.projection.reproducible).toBe(true);
      expect(artifact.projection.gates.allPassed).toBe(true);
      expect(artifact.projection.gates.passed).toBe(artifact.projection.gates.total);
      expect(artifact.projection.gates.failed).toBe(0);
      expect(artifact.projection.gates.failedNames).toEqual([]);
      expect(artifact.projection.gates.total).toBeGreaterThan(0);
      expect(artifact.sourceRevision.baseCommit).toBe(BASE_REVISION_COMMIT);
      expect(artifact.sourceRevision.artifactCommit).toBeNull();
      expect(artifact.sourceRevision.worktreeState).toBe("uncommitted-v0.9");
      expect(artifact.comparability.family).toBe(BASELINES_FAMILY);
      expect(artifact.limits.length).toBeGreaterThan(0);

      const entry = manifest.artifacts.find((item) => item.path === rel);
      expect(entry).toBeDefined();
      expect(entry!.bytes).toBe(buf.length);
      expect(entry!.sha256).toBe(sha256(buf));
      expect(entry!.benchmark).toBe(benchmark);
      expect(entry!.projectionHash).toBe(artifact.hash);
      expect(entry!.command).toBe(BENCHMARK_COMMANDS[benchmark]);
    }
    expect(total).toBe(check.totalBytes);
    expect(total).toBeLessThanOrEqual(MAX_BASELINE_TOTAL_BYTES);

    const before = snapshotTree(REPO_BASELINE_DIR);
    const cli = runCli(["scripts/reproducible-baselines.ts", "--check"], cliEnv(REPO_ROOT));
    expect(cli.error).toBeUndefined();
    expect(cli.signal).toBeNull();
    expect(cli.status).toBe(0);
    expect(cli.stdout).toContain("OK: 3 baselines v0.9 verificados");
    expect(cli.stderr).toBe("");
    expect(snapshotTree(REPO_BASELINE_DIR)).toBe(before);

    const source = readFileSync(join(REPO_ROOT, "scripts", "reproducible-baselines.ts"), "utf8");
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/node:https?\b|node:net\b|node:dgram\b|node:dns\b/);
    expect(source).not.toMatch(/https?:\/\//);
  });

  test("E15.2 compare offline: hashes/métricas/gates atuais idênticos ao congelado e determinístico", () => {
    const before = snapshotTree(REPO_BASELINE_DIR);
    const first = compareReproducibleBaselines(REPO_ROOT);
    expect(first.ok).toBe(true);
    expect(first.exitCode).toBe(0);
    expect(first.errors).toEqual([]);
    expect(first.divergences).toEqual([]);
    expect(first.check.ok).toBe(true);
    expect(first.baselines.length).toBe(BENCHMARK_NAMES.length);
    expect(first.message).toContain("OK: 3 baselines v0.9 comparados");

    for (const benchmark of BENCHMARK_NAMES) {
      const artifact = readArtifact(REPO_BASELINE_DIR, `${benchmark}.json`);
      const entry = first.baselines.find((item) => item.benchmark === benchmark);
      expect(entry).toBeDefined();
      expect(entry!.ok).toBe(true);
      expect(entry!.passed).toBe(true);
      expect(entry!.reproducible).toBe(true);
      expect(entry!.gatesPassed).toBe(artifact.projection.gates.total);
      expect(entry!.gatesTotal).toBe(artifact.projection.gates.total);
      expect(entry!.hash).toBe(artifact.hash);
      expect(entry!.baselineHash).toBe(artifact.hash);
      expect(entry!.divergences).toBe(0);
    }

    const second = compareReproducibleBaselines(REPO_ROOT);
    expect(second.ok).toBe(true);
    expect(second.baselines).toEqual(first.baselines);
    expect(second.message).toBe(first.message);

    const cli = runCli(["scripts/reproducible-baselines.ts", "--compare"], cliEnv(REPO_ROOT));
    expect(cli.error).toBeUndefined();
    expect(cli.signal).toBeNull();
    expect(cli.status).toBe(0);
    expect(cli.stderr).toBe("");
    expect(cli.stdout).toContain("OK: 3 baselines v0.9 comparados");
    for (const entry of first.baselines) {
      expect(cli.stdout).toContain(`[ok] ${entry.benchmark} hash=${entry.hash}`);
      expect(cli.stdout).toContain(`gates=${entry.gatesPassed}/${entry.gatesTotal}`);
    }
    expect(snapshotTree(REPO_BASELINE_DIR)).toBe(before);
  });

  test("E15.3 drift/tamper: baseline adulterado ou expectativa divergente falha no check/compare sem mutação", () => {
    // Baseline com métrica adulterada + hash interno e manifesto recalculados:
    // passa no check estrutural, mas o compare detecta divergência contra o benchmark atual.
    const metricTamper = copyBaselinesToRoot();
    const artifact = readArtifact(metricTamper.dir, "projeto-h-eval.json");
    const originalScenarios = artifact.projection.metrics.scenarios;
    expect(typeof originalScenarios).toBe("number");
    artifact.projection.metrics.scenarios = Number(originalScenarios) + 1;
    artifact.hash = projectionHash(artifact.projection);
    syncArtifact(metricTamper.dir, "projeto-h-eval.json", artifact);

    const checkTamper = checkReproducibleBaselines(metricTamper.root);
    expect(checkTamper.ok).toBe(true);
    expect(checkTamper.errors).toEqual([]);
    expect(checkTamper.divergences).toEqual([]);

    const beforeCompare = snapshotTree(metricTamper.root);
    const compare = compareReproducibleBaselines(metricTamper.root);
    expect(compare.ok).toBe(false);
    expect(compare.exitCode).toBe(1);
    const compareText = [...compare.errors, ...compare.divergences].join(" | ");
    expect(compareText).toContain("projeto-h-eval");
    expect(compareText).toContain("hash divergente");
    expect(compareText).toContain("metrics.scenarios");
    const entry = compare.baselines.find((item) => item.benchmark === "projeto-h-eval");
    expect(entry?.ok).toBe(false);
    expect((entry?.divergences ?? 0) > 0).toBe(true);
    expect(snapshotTree(metricTamper.root)).toBe(beforeCompare);

    const cliTamper = runCli(
      ["scripts/reproducible-baselines.ts", "--compare", "--root", metricTamper.root],
      cliEnv(metricTamper.root),
    );
    expect(cliTamper.status).toBe(1);
    expect(cliTamper.stderr).toContain("[divergência]");
    expect(snapshotTree(metricTamper.root)).toBe(beforeCompare);

    // Hash interno alterado (mesmo com sha do arquivo/manifesto sincronizado): check e compare falham.
    const hashTamper = copyBaselinesToRoot();
    const hashArtifact = readArtifact(hashTamper.dir, "synthetic-specializations.json");
    hashArtifact.hash = "0".repeat(64);
    syncArtifact(hashTamper.dir, "synthetic-specializations.json", hashArtifact);
    const checkHash = checkReproducibleBaselines(hashTamper.root);
    expect(checkHash.ok).toBe(false);
    expect(checkHash.divergences.some((item) => item.includes("hash interno da projeção divergente"))).toBe(true);
    const compareHash = compareReproducibleBaselines(hashTamper.root);
    expect(compareHash.ok).toBe(false);
    expect(compareHash.exitCode).toBe(1);
    const cliHash = runCli(
      ["scripts/reproducible-baselines.ts", "--compare", "--root", hashTamper.root],
      cliEnv(hashTamper.root),
    );
    expect(cliHash.status).toBe(1);
    expect(cliHash.stderr).toContain("[divergência]");
  });

  test("E15.4 falhas controladas em tmpdir (--root): manifesto/schema/path/segredo/privacidade/proibido/limites/extra", () => {
    {
      const { root, dir } = copyBaselinesToRoot();
      rmSync(join(dir, "manifest.json"));
      assertCheckFailure(root, ["manifesto ausente"]);
    }
    {
      const { root, dir } = copyBaselinesToRoot();
      writeFileSync(join(dir, "manifest.json"), "{nao-json", "utf8");
      assertCheckFailure(root, ["manifesto inválido: JSON malformado"]);
    }
    {
      const { root, dir } = copyBaselinesToRoot();
      const manifest = readManifest(dir);
      (manifest as unknown as { schema: number }).schema = 2;
      writeManifest(dir, manifest);
      assertCheckFailure(root, ["esquema de manifesto não reconhecido"]);
    }
    {
      const { root, dir } = copyBaselinesToRoot();
      rmSync(join(dir, "projeto-h-eval.json"));
      assertCheckFailure(root, ["ausente: projeto-h-eval.json"]);
    }
    {
      const { root, dir } = copyBaselinesToRoot();
      writeFileSync(
        join(dir, "synthetic-specializations.json"),
        `${readFileSync(join(dir, "synthetic-specializations.json"), "utf8")} `,
        "utf8",
      );
      assertCheckFailure(root, ["bytes divergentes", "sha256 divergente"]);
    }
    {
      const { root, dir } = copyBaselinesToRoot();
      writeFileSync(join(dir, "extra.json"), "{}", "utf8");
      assertCheckFailure(root, ["não listado no manifesto: extra.json"]);
    }
    {
      const { root, dir } = copyBaselinesToRoot();
      const manifest = readManifest(dir);
      manifest.artifacts[0]!.path = "../fora.json";
      writeManifest(dir, manifest);
      assertCheckFailure(root, ["caminho inválido no manifesto"]);
    }
    {
      const { root, dir } = copyBaselinesToRoot();
      const manifest = readManifest(dir);
      manifest.artifacts[0]!.path = "state.json";
      writeManifest(dir, manifest);
      assertCheckFailure(root, ["nome proibido (state.json)"]);
    }
    {
      const { root, dir } = copyBaselinesToRoot();
      const manifest = readManifest(dir);
      manifest.artifacts[0]!.path = "log.err";
      writeManifest(dir, manifest);
      assertCheckFailure(root, ["extensão proibida (.err)"]);
    }
    {
      const { root, dir } = copyBaselinesToRoot();
      const manifest = readManifest(dir);
      manifest.policy.excludedNames.push("projeto-h-eval.json");
      writeManifest(dir, manifest);
      assertCheckFailure(root, ["nome proibido (projeto-h-eval.json)"]);
    }
    {
      const { root, dir } = copyBaselinesToRoot();
      const artifact = readArtifact(dir, "projeto-h-eval.json");
      artifact.limits[0] = `${artifact.limits[0]} sk-abcdefghijklmnop1234`;
      syncArtifact(dir, "projeto-h-eval.json", artifact);
      assertCheckFailure(root, ["possível segredo (sk-key) em projeto-h-eval.json"]);
    }
    {
      const { root, dir } = copyBaselinesToRoot();
      const manifest = readManifest(dir);
      manifest.generatedBy = "Bearer abcdefghij.klmnop1234";
      writeManifest(dir, manifest);
      assertCheckFailure(root, ["possível segredo no manifesto (bearer)"]);
    }
    {
      const { root, dir } = copyBaselinesToRoot();
      const artifact = readArtifact(dir, "projeto-h-eval.json");
      artifact.limits[1] = `${artifact.limits[1]} /Users/alice/privado.txt`;
      syncArtifact(dir, "projeto-h-eval.json", artifact);
      assertCheckFailure(root, ["possível dado privado (home-path) em projeto-h-eval.json"]);
    }
    {
      const { root, dir } = copyBaselinesToRoot();
      const big = `{"data":"${"a ".repeat(131073)}"}`;
      expect(Buffer.byteLength(big)).toBeGreaterThan(MAX_BASELINE_FILE_BYTES);
      writeFileSync(join(dir, "projeto-h-eval.json"), big, "utf8");
      const manifest = readManifest(dir);
      const entry = manifest.artifacts.find((item) => item.path === "projeto-h-eval.json")!;
      entry.bytes = Buffer.byteLength(big);
      entry.sha256 = sha256(big);
      writeManifest(dir, manifest);
      assertCheckFailure(root, ["acima do limite de 256 KB"]);
    }
    {
      // Total > 2 MB: 9 arquivos listados de ~240 KB cada (cada um < 256 KB).
      const root = tempDir("memoria-e15-total-");
      const dir = baselinesDirFor(root);
      mkdirSync(dir, { recursive: true });
      const medium = `{"data":"${"a ".repeat(119980)}"}`;
      expect(Buffer.byteLength(medium)).toBeLessThan(MAX_BASELINE_FILE_BYTES);
      const entries = Array.from({ length: 9 }, (_, index) => {
        const rel = `part${index}.json`;
        const buf = Buffer.from(medium, "utf8");
        writeFileSync(join(dir, rel), buf);
        return {
          path: rel,
          sha256: sha256(buf),
          bytes: buf.length,
          benchmark: "projeto-h-eval",
          protocolVersion: "e12",
          nowMs: 0,
          seed: null,
          command: BENCHMARK_COMMANDS["projeto-h-eval"],
          projectionHash: "0".repeat(64),
          sourceRevision: {},
          comparability: {},
          limits: [],
        };
      });
      const manifest = {
        schema: 1,
        generatedBy: "test",
        family: BASELINES_FAMILY,
        policy: {
          maxFileBytes: MAX_BASELINE_FILE_BYTES,
          maxTotalBytes: MAX_BASELINE_TOTAL_BYTES,
          excludedNames: ["state.json"],
          excludedExtensions: [".err"],
        },
        artifacts: entries,
      };
      writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
      assertCheckFailure(root, ["total acima do teto de 2 MB"]);
    }
  });

  test("E15.5 privacidade/segurança: baselines sem segredos, caminhos privados, tmpdir/homedir ou dados reais", () => {
    const home = homedir();
    const temp = tmpdir();
    for (const file of BASELINE_FILES) {
      const text = readFileSync(join(REPO_BASELINE_DIR, file), "utf8");
      expect(text.includes(home)).toBe(false);
      expect(text.includes(temp)).toBe(false);
      expect(text).not.toMatch(/\/(?:Users|home)\/[A-Za-z0-9._-]+/);
      expect(text).not.toMatch(/\/(?:tmp|var\/folders)\//);
      expect(text).not.toMatch(/[A-Za-z]:\\Users\\/);
      expect(text).not.toMatch(/\b(?:https?|file):\/\//i);
      expect(text).not.toMatch(/sk-[A-Za-z0-9_-]{16,}/);
      expect(text).not.toMatch(/Bearer\s+[A-Za-z0-9._-]{10,}/i);
      expect(text).not.toMatch(/\bpassword\s*[:=]/i);
      expect(text).not.toMatch(/-----BEGIN [A-Z ]*PRIVATE KEY-----/);
      expect(scanPrivateData(text)).toBeNull();
      expect(scanBaselineSecrets(JSON.parse(text))).toBeNull();
    }

    for (const benchmark of BENCHMARK_NAMES) {
      const artifact = readArtifact(REPO_BASELINE_DIR, `${benchmark}.json`);
      expect(artifact.comparability.syntheticData).toBe(true);
      expect(artifact.comparability.noCognitiveGainClaim).toBe(true);
      expect(artifact.comparability.offline).toBe(true);
      expect(artifact.comparability.live).toBe(false);
      expect(artifact.comparability.historical).toBe(false);
      const limitsText = artifact.limits.join(" ");
      expect(limitsText).toMatch(/não comparável ao baseline E10 do alias-recall/);
      expect(limitsText).toMatch(/sem alegação de ganho cognitivo/i);
      expect(artifact.sourceRevision.baseCommit).toBe(BASE_REVISION_COMMIT);
      expect(artifact.sourceRevision.baseCommit.startsWith("e328e89")).toBe(true);
      expect(artifact.sourceRevision.artifactCommit).toBeNull();
      expect(artifact.sourceRevision.worktreeState).toBe("uncommitted-v0.9");
      expect(artifact.command).toBe(BENCHMARK_COMMANDS[benchmark]);
    }

    const ph = readArtifact(REPO_BASELINE_DIR, "projeto-h-eval.json");
    expect(ph.seed).toBeNull();
    expect(ph.protocolVersion).toBe("e12");
    expect(ph.projection.metrics.scenarios).toBe(7);
    const eps = readArtifact(REPO_BASELINE_DIR, "synthetic-specializations.json");
    expect(typeof eps.seed).toBe("string");
    expect(eps.projection.gates.total).toBeGreaterThan(0);
    const esa = readArtifact(REPO_BASELINE_DIR, "synthetic-strategies-attention.json");
    expect(esa.seed).toBe(42);
    expect((esa.projection.metrics.metrics as Record<string, unknown>).scenarioCount).toBe(10);
    expect((esa.projection.metrics.metrics as Record<string, unknown>).llmCalls).toBe(0);
  });

  test("E15.6 comparabilidade explícita, legado E10 preservado, scripts e documentação", () => {
    const manifest = readManifest(REPO_BASELINE_DIR);
    expect(manifest.family).toBe(BASELINES_FAMILY);
    expect(manifest.artifacts.map((item) => item.benchmark).sort()).toEqual([...BENCHMARK_NAMES].sort());
    for (const entry of manifest.artifacts) {
      const notComparable = entry.comparability.notComparableWith.join(" | ");
      expect(notComparable).toMatch(/alias-recall/);
      expect(notComparable).toMatch(/E10/);
      expect(notComparable).toMatch(/hist[oó]ric|live/i);
      expect(entry.comparability.family).toBe(BASELINES_FAMILY);
      expect(entry.comparability.requires.length).toBeGreaterThan(0);
      expect(entry.comparability.requires.join(" ")).toMatch(/mesmo benchmark/);
      expect(entry.comparability.requires.join(" ")).toMatch(/mesma protocolVersion/);
    }

    // Legado E10 intacto: checkVersionedResults e CLI.
    const legacy = checkVersionedResults(REPO_ROOT);
    expect(legacy.ok).toBe(true);
    expect(legacy.exitCode).toBe(0);
    expect(legacy.message).toBe(
      "OK: 37 artefatos verificados (494033 bytes), 9 datasets referenciados",
    );
    const legacyCli = runCli(["scripts/versioned-results.ts", "--check"], cliEnv(REPO_ROOT));
    expect(legacyCli.status).toBe(0);
    expect(legacyCli.stdout).toContain(
      "OK: 37 artefatos verificados (494033 bytes), 9 datasets referenciados",
    );

    // Scripts do package.json e lista fixa do bench:ci preservados.
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    const scripts = pkg.scripts ?? {};
    expect(scripts["bench:baselines:check"]).toBe("bun scripts/reproducible-baselines.ts --check");
    expect(scripts["bench:baselines:compare"]).toBe(
      "bun scripts/reproducible-baselines.ts --compare",
    );
    expect(scripts["bench:baselines:collect"]).toBe(
      "bun scripts/reproducible-baselines.ts --collect",
    );
    expect(scripts["bench:artifacts:check"]).toBe("bun scripts/versioned-results.ts --check");
    expect(scripts["bench:artifacts:collect"]).toBe("bun scripts/versioned-results.ts --collect");
    expect(scripts["bench:ci"]).toBe("bun scripts/bench-ci.ts");
    expect(DEFAULT_BENCHMARKS.length).toBe(11);
    expect(DEFAULT_BENCHMARKS.some((item) => item.benchmark === "alias-recall")).toBe(true);

    const workflow = readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
    expect(workflow).not.toContain("baselines:collect");
    expect(workflow).not.toContain("reproducible-baselines.ts --collect");

    // Documentação de artefatos reproduzíveis e preservação das seções E10.
    const docs = readFileSync(join(REPO_ROOT, "docs", "ARTEFATOS-REPRODUZIVEIS.md"), "utf8");
    for (const needle of [
      "bench/baselines/v09/manifest.json",
      "bench:baselines:check",
      "bench:baselines:compare",
      "alias-recall",
      "E10",
      "e328e89",
      "privacidade",
      "ganho cognitivo",
      "Rollback",
    ]) {
      expect(docs).toContain(needle);
    }
    expect(docs).toMatch(/não\s+comparável/);
    const operations = readFileSync(join(REPO_ROOT, "docs", "OPERATIONS.md"), "utf8");
    expect(operations).toContain("E15");
    expect(operations).toContain("bench:baselines:check");
    expect(operations).toContain("E10");
    const budget = readFileSync(join(REPO_ROOT, "docs", "CONTEXTO-USO-ORCAMENTO.md"), "utf8");
    expect(budget).toContain("E15");
    expect(budget).toContain("E10");
  });
});
