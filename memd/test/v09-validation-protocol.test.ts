import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  EXPECTED_PACKAGE_SCRIPTS,
  FROZEN_BASELINES,
  FROZEN_BASELINE_TOTAL_BYTES,
  FROZEN_LEGACY,
  FROZEN_MANIFEST_SHA256,
  FROZEN_REQUIRED_FILES,
  PROTOCOL_DOC_REL,
  PROTOCOL_MANIFEST_REL,
  PROTOCOL_SECTIONS,
  PROTOCOL_VERSION,
  REQUIRED_COMMAND_IDS,
  REQUIRED_CRITERIA_IDS,
  REQUIRED_ROLLBACK_IDS,
  checkV09Protocol,
  loadFullCommands,
  runV09Full,
} from "../../scripts/validate-v09.ts";
import {
  BASELINES_DIR_REL,
  BASELINES_MANIFEST_REL,
  checkReproducibleBaselines,
} from "../../scripts/reproducible-baselines.ts";
import { checkVersionedResults } from "../../scripts/versioned-results.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const DOC_ABS = join(REPO_ROOT, PROTOCOL_DOC_REL);
const MANIFEST_ABS = join(REPO_ROOT, PROTOCOL_MANIFEST_REL);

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

function copyFileInto(root: string, rel: string): void {
  const src = join(REPO_ROOT, rel);
  const dest = join(root, rel);
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest);
}

function copyProtocolRoot(): string {
  const root = tempDir("memoria-e16-protocol-");
  for (const rel of FROZEN_REQUIRED_FILES) copyFileInto(root, rel);
  cpSync(join(REPO_ROOT, "bench", "results", "versioned"), join(root, "bench", "results", "versioned"), {
    recursive: true,
  });
  cpSync(join(REPO_ROOT, BASELINES_DIR_REL), join(root, BASELINES_DIR_REL), { recursive: true });
  return root;
}

function snapshotTree(paths: string[], base: string = REPO_ROOT): string {
  const lines: string[] = [];
  const walk = (abs: string) => {
    if (!existsSync(abs)) return;
    const stat = readFileSync(abs);
    lines.push(`${abs.slice(base.length)}:${sha256(stat)}`);
  };
  const visit = (abs: string) => {
    if (!existsSync(abs)) return;
    try {
      const entries = readdirSync(abs, { withFileTypes: true });
      for (const entry of entries) {
        const child = join(abs, entry.name);
        if (entry.isDirectory()) visit(child);
        else if (entry.isFile()) walk(child);
      }
    } catch {
      walk(abs);
    }
  };
  for (const rel of paths) visit(join(base, rel));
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

function isolatedEnv(): Record<string, string> {
  return { HOME: join(tempDir("memoria-e16-home-"), "sem-home"), DEEPSEEK_API_KEY: "" };
}

function combined(result: { errors: string[]; divergences: string[] }): string {
  return [...result.errors, ...result.divergences].join(" | ");
}

describe("E16 — protocolo de validação pré-registrado (v0.9)", () => {
  test("E16.1 protocolo pré-registrado documentado: seções, C1–C5, métricas, baselines, nulos/negativos, rollback, limites e privacidade", () => {
    expect(existsSync(DOC_ABS)).toBe(true);
    expect(existsSync(MANIFEST_ABS)).toBe(true);
    const doc = readFileSync(DOC_ABS, "utf8");
    const manifest = JSON.parse(readFileSync(MANIFEST_ABS, "utf8")) as Record<string, unknown>;

    // Seções obrigatórias e honestidade temporal
    for (const section of PROTOCOL_SECTIONS) expect(doc).toContain(section);
    expect(doc).toContain("Honestidade temporal");
    expect(doc).toMatch(/antes\*\* da validação final integrada|antes da validação final integrada/);
    expect(doc).toMatch(/confirmatória|confirmat/i);
    expect(doc).toMatch(/não reescrevem|não reescreve/i);
    expect(doc).toMatch(/E11–E15 foram desenvolvimento\/exploratórios/);

    // Critérios C1–C5 mapeados
    for (const id of REQUIRED_CRITERIA_IDS) {
      expect(doc).toContain(id);
    }
    expect(doc).toContain("OpenCode 2.5.1");
    expect(doc).toContain("E-SPAWN");
    expect(doc).toContain("Projeto H");
    expect(doc).toContain("prova de execução real");
    expect(doc).toContain("typecheck");

    // Métricas/gates congelados
    for (const token of [
      "TP=0",
      "FN=7",
      "TN=2",
      "TP=7",
      "renderTokens=758",
      "renderBytes=3181",
      "attemptsAvoided=7",
      "tokensSaved=8100",
      "minutesSaved=57",
      "reworkReduced=6",
      "netTokensAfterSupervisionCost=7342",
      "11/11",
      "46/46",
      "99/99",
      "120",
      "80",
      "T5a",
      "T5b",
      "não controladas",
      "sem alegação de ganho cognitivo",
    ]) {
      expect(doc).toContain(token);
    }

    // Hashes congelados dos baselines e legado E10
    expect(doc).toContain("25126");
    expect(doc).toContain(FROZEN_MANIFEST_SHA256);
    for (const artifact of FROZEN_BASELINES) {
      expect(doc).toContain(artifact.sha256);
      expect(doc).toContain(artifact.projectionHash);
    }
    expect(doc).toContain("37 artefatos");
    expect(doc).toContain("494033");
    expect(doc).toContain("9 datasets");

    // Regras de resultados nulos/negativos/incertezas e proibições
    expect(doc).toContain("Resultados nulos, negativos e incertezas");
    expect(doc).toMatch(/resultado nulo/i);
    expect(doc).toMatch(/resultados negativos/i);
    expect(doc).toMatch(/flutuaç/i);
    expect(doc).toMatch(/E9\.1/);
    expect(doc).toMatch(/ocultar/i);
    expect(doc).toMatch(/afrouxar/i);
    expect(doc).toMatch(/trocar threshold/i);
    expect(doc).toMatch(/declarar sucesso/);

    // Rollback por grupo e preservação da v0.8/detalhado.md
    expect(doc).toContain("Rollback documentado");
    for (const id of REQUIRED_ROLLBACK_IDS) {
      expect(manifest.rollbackGroups).toEqual(
        expect.arrayContaining([expect.objectContaining({ id })]),
      );
    }
    expect(doc).toContain("detalhado.md");
    expect(doc).toContain("v0.8-checkpoint-E10");
    expect(doc).toMatch(/não\s+há commit nem\s+push|sem commit\/push|Sem commit, push/i);
    expect(doc).toMatch(/banco real/i);
    expect(doc).toMatch(/daemon/i);

    // Privacidade/segurança
    expect(doc).toMatch(/Dados sintéticos/i);
    expect(doc).toMatch(/sem rede|offline/i);
    expect(doc).toMatch(/neural.*shadow/i);
    expect(doc).toMatch(/RL desativado|rlDisabled/i);
    expect(doc).toMatch(/pesos.*inalterados|pesos permanecem intactos/i);
    expect(doc).not.toMatch(/\bsk-[A-Za-z0-9_-]{16,}/);
    expect(doc).not.toMatch(/\bPassword\s*[:=]/i);

    // Manifesto legível por máquina
    expect(manifest.schema).toBe(1);
    expect(manifest.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(manifest.docPath).toBe(PROTOCOL_DOC_REL);
    expect(Array.isArray(manifest.criteria)).toBe(true);
    const ids = (manifest.criteria as Array<{ id: string }>).map((item) => item.id).sort();
    expect(ids).toEqual([...REQUIRED_CRITERIA_IDS].sort());
    expect(Array.isArray(manifest.requiredFiles)).toBe(true);
    expect((manifest.requiredFiles as string[]).sort()).toEqual([...FROZEN_REQUIRED_FILES].sort());
    expect((manifest.validationMatrix as Array<{ id: string }>).map((item) => item.id).sort()).toEqual(
      [...REQUIRED_COMMAND_IDS].sort(),
    );
  });

  test("E16.2 check/--check/--protocol passam no estado atual, são somente leitura e determinísticos", () => {
    const direct = checkV09Protocol(REPO_ROOT);
    expect(direct.ok).toBe(true);
    expect(direct.exitCode).toBe(0);
    expect(direct.errors).toEqual([]);
    expect(direct.divergences).toEqual([]);
    expect(direct.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(direct.criteria).toEqual([...REQUIRED_CRITERIA_IDS]);
    expect(direct.sections).toBe(PROTOCOL_SECTIONS.length);
    expect(direct.requiredFiles).toBe(FROZEN_REQUIRED_FILES.length);
    expect(direct.commands).toBe(REQUIRED_COMMAND_IDS.length);
    expect(direct.rollbackGroups).toEqual([...REQUIRED_ROLLBACK_IDS]);
    expect(direct.baselines.ok).toBe(true);
    expect(direct.baselines.artifacts).toBe(3);
    expect(direct.baselines.totalBytes).toBe(FROZEN_BASELINE_TOTAL_BYTES);
    expect(direct.baselines.message).toContain("OK: 3 baselines v0.9 verificados (25126 bytes)");
    expect(direct.legacy.ok).toBe(true);
    expect(direct.legacy.artifacts).toBe(FROZEN_LEGACY.artifacts);
    expect(direct.legacy.bytes).toBe(FROZEN_LEGACY.bytes);
    expect(direct.legacy.datasets).toBe(FROZEN_LEGACY.datasets);
    expect(direct.legacy.message).toBe(FROZEN_LEGACY.message);
    expect(direct.message).toContain("OK: protocolo E16 verificado");

    // Hashes atuais correspondem ao manifesto v0.9 e ao congelado E16.
    const manifest = JSON.parse(
      readFileSync(join(REPO_ROOT, BASELINES_MANIFEST_REL), "utf8"),
    ) as { artifacts: Array<{ path: string; sha256: string; bytes: number; projectionHash: string }> };
    expect(manifest.artifacts.length).toBe(FROZEN_BASELINES.length);
    for (const expected of FROZEN_BASELINES) {
      const entry = manifest.artifacts.find((item) => item.path === expected.path);
      expect(entry).toBeDefined();
      expect(entry!.sha256).toBe(expected.sha256);
      expect(entry!.bytes).toBe(expected.bytes);
      expect(entry!.projectionHash).toBe(expected.projectionHash);
      const file = readFileSync(join(REPO_ROOT, BASELINES_DIR_REL, expected.path));
      expect(file.length).toBe(expected.bytes);
      expect(sha256(file)).toBe(expected.sha256);
      const artifact = JSON.parse(file.toString("utf8")) as { hash: string };
      expect(artifact.hash).toBe(expected.projectionHash);
    }
    const baselineManifestFile = readFileSync(join(REPO_ROOT, BASELINES_MANIFEST_REL));
    expect(baselineManifestFile.length).toBe(10102);
    expect(sha256(baselineManifestFile)).toBe(FROZEN_MANIFEST_SHA256);
    const baselinesCheck = checkReproducibleBaselines(REPO_ROOT);
    expect(baselinesCheck.ok).toBe(true);
    expect(baselinesCheck.message).toContain("OK: 3 baselines v0.9 verificados (25126 bytes)");

    // Legado E10 preservado.
    const legacy = checkVersionedResults(REPO_ROOT);
    expect(legacy.ok).toBe(true);
    expect(legacy.message).toBe(FROZEN_LEGACY.message);

    const snapshotPaths = [
      "docs",
      "scripts",
      "bench/baselines",
      "bench/results/versioned",
      "package.json",
    ];
    const before = snapshotTree(snapshotPaths);

    const cli1 = runCli(["scripts/validate-v09.ts", "--check", "--json"], isolatedEnv());
    expect(cli1.error).toBeUndefined();
    expect(cli1.signal).toBeNull();
    expect(cli1.status).toBe(0);
    expect(cli1.stderr).toBe("");
    const cli2 = runCli(["scripts/validate-v09.ts", "--check", "--json"], isolatedEnv());
    expect(cli2.status).toBe(0);
    expect(cli2.stdout).toBe(cli1.stdout);
    expect(cli2.stderr).toBe("");
    const protocolAlias = runCli(["scripts/validate-v09.ts", "--protocol", "--json"], isolatedEnv());
    expect(protocolAlias.status).toBe(0);
    expect(protocolAlias.stdout).toBe(cli1.stdout);

    const parsed = JSON.parse(cli1.stdout) as Record<string, unknown>;
    expect(parsed.ok).toBe(true);
    expect(parsed.exitCode).toBe(0);
    expect(parsed.message).toContain("OK: protocolo E16 verificado");

    const text = runCli(["scripts/validate-v09.ts", "--check"], isolatedEnv());
    expect(text.status).toBe(0);
    expect(text.stderr).toBe("");
    expect(text.stdout).toContain("OK: protocolo E16 verificado");

    expect(snapshotTree(snapshotPaths)).toBe(before);
  });

  test("E16.3 detecta tamper/inconsistência em cópia temporária com exit != 0 e saída sanitizada", () => {
    // (a) baseline adulterado (bytes/sha divergentes) — check direto e CLI
    {
      const root = copyProtocolRoot();
      const baselinePath = join(root, BASELINES_DIR_REL, "projeto-h-eval.json");
      writeFileSync(baselinePath, `${readFileSync(baselinePath, "utf8")} `, "utf8");
      const before = snapshotTree(["."], root);
      const result = checkV09Protocol(root);
      expect(result.ok).toBe(false);
      expect(result.exitCode).toBe(1);
      const text = combined(result);
      expect(text).toContain("sha256 divergente");
      expect(text).toContain("baseline congelado divergente");
      const cli = runCli(
        ["scripts/validate-v09.ts", "--check", "--json", "--root", root],
        isolatedEnv(),
      );
      expect(cli.status).toBe(1);
      expect(cli.stdout.includes(root)).toBe(false);
      expect(cli.stderr.includes(root)).toBe(false);
      const parsed = JSON.parse(cli.stdout) as { ok: boolean; exitCode: number };
      expect(parsed.ok).toBe(false);
      expect(parsed.exitCode).toBe(1);
      expect(snapshotTree(["."], root)).toBe(before);
    }

    // (a2) manifesto do protocolo com hash de baseline divergente
    {
      const root = copyProtocolRoot();
      const manifestPath = join(root, PROTOCOL_MANIFEST_REL);
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        baselines: { artifacts: Array<{ path: string; sha256: string }> };
      };
      const entry = manifest.baselines.artifacts.find((item) => item.path === "projeto-h-eval.json")!;
      entry.sha256 = "0".repeat(64);
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      const result = checkV09Protocol(root);
      expect(result.ok).toBe(false);
      expect(combined(result)).toContain("sha256 divergente");
    }

    // (b) protocolo sem seção obrigatória
    {
      const root = copyProtocolRoot();
      const docPath = join(root, PROTOCOL_DOC_REL);
      const doc = readFileSync(docPath, "utf8").replace(
        "## 5. Resultados nulos, negativos e incertezas\n",
        "",
      );
      writeFileSync(docPath, doc, "utf8");
      const result = checkV09Protocol(root);
      expect(result.ok).toBe(false);
      expect(combined(result)).toContain(
        "seção obrigatória ausente no protocolo: ## 5. Resultados nulos, negativos e incertezas",
      );
      const cli = runCli(["scripts/validate-v09.ts", "--check", "--root", root], isolatedEnv());
      expect(cli.status).toBe(1);
      expect(cli.stderr).toContain("seção obrigatória ausente");
    }

    // (c) arquivo obrigatório ausente
    {
      const root = copyProtocolRoot();
      rmSync(join(root, "docs", "ESPAWN.md"));
      const result = checkV09Protocol(root);
      expect(result.ok).toBe(false);
      expect(combined(result)).toContain("arquivo obrigatório ausente: docs/ESPAWN.md");
    }

    // (d) comando obrigatório ausente no manifesto
    {
      const root = copyProtocolRoot();
      const manifestPath = join(root, PROTOCOL_MANIFEST_REL);
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        validationMatrix: Array<{ id: string }>;
      };
      manifest.validationMatrix = manifest.validationMatrix.filter((item) => item.id !== "test-memd");
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      const result = checkV09Protocol(root);
      expect(result.ok).toBe(false);
      expect(combined(result)).toContain("comando obrigatório ausente no manifesto: test-memd");
    }

    // (e) segredo e caminho privado no protocolo — saída sanitizada (não ecoa o valor)
    {
      const root = copyProtocolRoot();
      const docPath = join(root, PROTOCOL_DOC_REL);
      const secret = "sk-abcdefghijklmnop1234";
      writeFileSync(docPath, `${readFileSync(docPath, "utf8")}\n${secret}\n`, "utf8");
      const result = checkV09Protocol(root);
      expect(result.ok).toBe(false);
      const text = combined(result);
      expect(text).toContain("possível segredo (sk-key)");
      expect(text.includes(secret)).toBe(false);
      const cli = runCli(
        ["scripts/validate-v09.ts", "--check", "--json", "--root", root],
        isolatedEnv(),
      );
      expect(cli.status).toBe(1);
      expect(cli.stdout.includes(secret)).toBe(false);
      expect(cli.stderr.includes(secret)).toBe(false);
      expect(cli.stdout.includes(root)).toBe(false);
      expect(cli.stderr.includes(root)).toBe(false);
    }
    {
      const root = copyProtocolRoot();
      const docPath = join(root, PROTOCOL_DOC_REL);
      const privatePath = "/Users/alice/privado.txt";
      writeFileSync(docPath, `${readFileSync(docPath, "utf8")}\n${privatePath}\n`, "utf8");
      const result = checkV09Protocol(root);
      expect(result.ok).toBe(false);
      const text = combined(result);
      expect(text).toContain("possível dado privado (home-path)");
      expect(text.includes(privatePath)).toBe(false);
    }
  });

  test("E16.4 scripts preservados, package.json, documentação e runner offline/somente leitura", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    const scripts = pkg.scripts ?? {};
    for (const [key, expected] of Object.entries(EXPECTED_PACKAGE_SCRIPTS)) {
      expect(scripts[key]).toBe(expected);
    }
    expect(scripts["validate:v09"]).toBe("bun scripts/validate-v09.ts --check");
    // Scripts testados existentes preservados (E10/E15).
    expect(scripts["bench:ci"]).toBe("bun scripts/bench-ci.ts");
    expect(scripts["bench:artifacts:check"]).toBe("bun scripts/versioned-results.ts --check");
    expect(scripts["bench:baselines:check"]).toBe("bun scripts/reproducible-baselines.ts --check");
    expect(scripts["bench:baselines:compare"]).toBe(
      "bun scripts/reproducible-baselines.ts --compare",
    );

    // Documentação E16 referenciada sem remover E10/E15.
    const operations = readFileSync(join(REPO_ROOT, "docs", "OPERATIONS.md"), "utf8");
    expect(operations).toContain("E16");
    expect(operations).toContain("PROTOCOLO-VALIDACAO-v0.9.md");
    expect(operations).toContain("validate:v09");
    expect(operations).toContain("E15");
    expect(operations).toContain("E10");
    const artefatos = readFileSync(join(REPO_ROOT, "docs", "ARTEFATOS-REPRODUZIVEIS.md"), "utf8");
    expect(artefatos).toContain("E16");
    expect(artefatos).toContain("PROTOCOLO-VALIDACAO-v0.9.md");
    expect(artefatos).toContain("E15");
    const avaliacao = readFileSync(join(REPO_ROOT, "docs", "PROJETO-H-AVALIACAO.md"), "utf8");
    expect(avaliacao).toContain("PROTOCOLO-VALIDACAO-v0.9.md");
    expect(avaliacao).toContain("E16");

    // Runner não usa rede/escrita e apenas reutiliza funções existentes.
    const source = readFileSync(join(REPO_ROOT, "scripts", "validate-v09.ts"), "utf8");
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/node:https?\b|node:net\b|node:dgram\b|node:dns\b/);
    expect(source).not.toMatch(/https?:\/\//);
    expect(source).not.toMatch(/\b(writeFileSync|appendFileSync|mkdirSync|rmSync|unlinkSync|renameSync|copyFileSync)\b/);
    expect(source).toContain("checkReproducibleBaselines");
    expect(source).toContain("checkVersionedResults");
  });

  test("E16.5 --full: matriz carregada do manifesto, falha de protocolo bloqueia execução e nunca mascara exit code", () => {
    const commands = loadFullCommands(REPO_ROOT);
    expect(commands.length).toBe(REQUIRED_COMMAND_IDS.length);
    expect(commands.map((item) => item.id)).toEqual([...REQUIRED_COMMAND_IDS]);
    for (const command of commands) {
      expect(command.args.length).toBeGreaterThan(0);
      expect(command.full).toBe(true);
      expect(typeof command.command).toBe("string");
      expect(command.command.length).toBeGreaterThan(0);
    }

    // Em cópia tampered, --full falha no check inicial e não executa comandos.
    const root = copyProtocolRoot();
    const baselinePath = join(root, BASELINES_DIR_REL, "projeto-h-eval.json");
    writeFileSync(baselinePath, `${readFileSync(baselinePath, "utf8")} `, "utf8");
    const full = runV09Full(root);
    expect(full.ok).toBe(false);
    expect(full.exitCode).toBe(1);
    expect(full.results).toEqual([]);
    expect(full.message).toContain("Falha");

    const cli = runCli(["scripts/validate-v09.ts", "--full", "--json", "--root", root], isolatedEnv());
    expect(cli.status).toBe(1);
    const parsed = JSON.parse(cli.stdout) as { ok: boolean; exitCode: number; results: unknown[] };
    expect(parsed.ok).toBe(false);
    expect(parsed.exitCode).toBe(1);
    expect(parsed.results).toEqual([]);
  });

  test("E16.6 uso inválido da CLI retorna exit 2", () => {
    const noFlag = runCli(["scripts/validate-v09.ts"], isolatedEnv());
    expect(noFlag.status).toBe(2);
    const both = runCli(["scripts/validate-v09.ts", "--check", "--full"], isolatedEnv());
    expect(both.status).toBe(2);
  });
});
