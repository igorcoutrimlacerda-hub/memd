import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInitialState, loadState } from "../src/state.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const CLI_PATH = join(REPO_ROOT, "pilot-h/src/cli.ts");
const GATE = "DIGITAR PAPEL E PROBLEMA POR FAVOR";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pilot-h-start-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface RunOptions {
  env?: Record<string, string | undefined>;
  stdin?: string;
}

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  combined: string;
}

function runCli(args: string[], opts: RunOptions = {}): RunResult {
  const env: Record<string, string> = {};
  if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
  if (process.env.HOME !== undefined) env.HOME = process.env.HOME;
  if (process.env.TMPDIR !== undefined) env.TMPDIR = process.env.TMPDIR;
  for (const [key, value] of Object.entries(opts.env ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const result = Bun.spawnSync([process.execPath, "run", CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    env,
    stdout: "pipe",
    stderr: "pipe",
    stdin: opts.stdin !== undefined ? Buffer.from(opts.stdin, "utf8") : undefined,
  });
  const stdout = result.stdout.toString();
  const stderr = result.stderr.toString();
  return { exitCode: result.exitCode, stdout, stderr, combined: `${stdout}${stderr}` };
}

function readHistoryLines(dataDir: string): Array<Record<string, unknown>> {
  const historyPath = join(dataDir, "history.jsonl");
  if (!existsSync(historyPath)) return [];
  return readFileSync(historyPath, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("E6 — CLI new / gate de papel e problema", () => {
  test("1. new sem role e sem problem imprime a frase exata, exit 2, nada criado", () => {
    const dir = makeTempDir();
    const res = runCli(["new", "--data-dir", dir]);
    expect(res.exitCode).toBe(2);
    expect(res.stdout.trim()).toBe(GATE);
    expect(res.stdout.trim().split("\n")).toHaveLength(1);
    expect(existsSync(join(dir, "current.json"))).toBe(false);
    expect(existsSync(join(dir, "history.jsonl"))).toBe(false);
  });

  test("2. new só com role pede o PROBLEMA, exit 2, nada criado", () => {
    const dir = makeTempDir();
    const res = runCli(["new", "--role", "Analista de dados", "--data-dir", dir]);
    expect(res.exitCode).toBe(2);
    expect(res.combined).toContain("PROBLEMA");
    expect(res.combined).not.toContain(GATE);
    expect(existsSync(join(dir, "current.json"))).toBe(false);
    expect(existsSync(join(dir, "history.jsonl"))).toBe(false);
  });

  test("3. new só com problem pede o PAPEL, exit 2, nada criado", () => {
    const dir = makeTempDir();
    const res = runCli(["new", "--problem", "Calcular a média", "--data-dir", dir]);
    expect(res.exitCode).toBe(2);
    expect(res.combined).toContain("PAPEL");
    expect(res.combined).not.toContain(GATE);
    expect(existsSync(join(dir, "current.json"))).toBe(false);
    expect(existsSync(join(dir, "history.jsonl"))).toBe(false);
  });

  test("4. new com role e problem cria estado v0 e history task.created", () => {
    const dir = makeTempDir();
    const res = runCli([
      "new",
      "--role",
      "Analista de dados",
      "--problem",
      "Calcular a média de três números",
      "--mission-id",
      "M-TEST-1",
      "--data-dir",
      dir,
    ]);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("M-TEST-1");
    expect(res.combined).not.toContain(GATE);

    const state = loadState(dir);
    expect(state).not.toBeNull();
    expect(state?.stateVersion).toBe(0);
    expect(state?.missionId).toBe("M-TEST-1");
    expect(state?.role).toBe("Analista de dados");
    expect(state?.problem).toBe("Calcular a média de três números");
    expect(state?.phase).toBe("ACTIVE");
    expect(state?.criteria).toHaveLength(1);
    expect(state?.criteria[0]?.id).toBe("C1");
    expect(state?.criteria[0]?.mandatory).toBe(true);
    expect(state?.criteria[0]?.status).toBe("OPEN");

    const historyPath = join(dir, "history.jsonl");
    expect(existsSync(historyPath)).toBe(true);
    const history = readHistoryLines(dir);
    expect(history).toHaveLength(1);
    expect(history[0]?.type).toBe("task.created");
    expect(history[0]?.missionId).toBe("M-TEST-1");
    expect(history[0]?.stateVersion).toBe(0);
  });

  test("5. primeiro só role (exit 2, nada criado), depois role+problem (exit 0) começa imediatamente", () => {
    const dir = makeTempDir();
    const first = runCli(["new", "--role", "Analista de dados", "--data-dir", dir]);
    expect(first.exitCode).toBe(2);
    expect(first.combined).toContain("PROBLEMA");
    expect(existsSync(join(dir, "current.json"))).toBe(false);

    const second = runCli([
      "new",
      "--role",
      "Analista de dados",
      "--problem",
      "Calcular a média de três números",
      "--mission-id",
      "M-TEST-2",
      "--data-dir",
      dir,
    ]);
    expect(second.exitCode).toBe(0);
    expect(second.combined).not.toContain(GATE);
    expect(existsSync(join(dir, "current.json"))).toBe(true);
    const state = loadState(dir);
    expect(state?.missionId).toBe("M-TEST-2");
    expect(state?.stateVersion).toBe(0);
  });

  test("6. new em data-dir com estado existente recusa (exit 1) e mantém current.json byte-idêntico", () => {
    const dir = makeTempDir();
    const initial = runCli([
      "new",
      "--role",
      "Builder",
      "--problem",
      "Problema original",
      "--mission-id",
      "M-ORIGINAL",
      "--data-dir",
      dir,
    ]);
    expect(initial.exitCode).toBe(0);

    const currentPath = join(dir, "current.json");
    const beforeBytes = readFileSync(currentPath);
    const historyBefore = readHistoryLines(dir);

    const second = runCli([
      "new",
      "--role",
      "Outro papel",
      "--problem",
      "Outro problema",
      "--mission-id",
      "M-OUTRO",
      "--data-dir",
      dir,
    ]);
    expect(second.exitCode).toBe(1);
    expect(second.combined).toMatch(/resume/i);

    const afterBytes = readFileSync(currentPath);
    expect(Buffer.from(afterBytes).equals(Buffer.from(beforeBytes))).toBe(true);

    const state = loadState(dir);
    expect(state?.missionId).toBe("M-ORIGINAL");
    expect(state?.role).toBe("Builder");

    const historyAfter = readHistoryLines(dir);
    expect(historyAfter.filter((event) => event.type === "task.created")).toHaveLength(1);
    expect(historyAfter).toHaveLength(historyBefore.length);
  });

  test("7. new com --criteria válido persiste critérios; --criteria inválido sai 2 sem criar nada", () => {
    const dirValid = makeTempDir();
    const criteria = [
      { id: "C1", condition: "Entregar o relatório", mandatory: true, status: "OPEN", evidenceRefs: [] },
      { id: "C2", condition: "Revisar os números", mandatory: false, status: "OPEN", evidenceRefs: [] },
    ];
    const okRes = runCli([
      "new",
      "--role",
      "Analista de dados",
      "--problem",
      "Calcular a média",
      "--mission-id",
      "M-CRIT-1",
      "--criteria",
      JSON.stringify(criteria),
      "--data-dir",
      dirValid,
    ]);
    expect(okRes.exitCode).toBe(0);
    const state = loadState(dirValid);
    expect(state?.criteria).toHaveLength(2);
    expect(state?.criteria[0]?.id).toBe("C1");
    expect(state?.criteria[0]?.condition).toBe("Entregar o relatório");
    expect(state?.criteria[1]?.id).toBe("C2");
    expect(state?.criteria[1]?.mandatory).toBe(false);

    const dirInvalid = makeTempDir();
    const badJsonRes = runCli([
      "new",
      "--role",
      "Analista",
      "--problem",
      "Problema",
      "--criteria",
      "{nao-e-json",
      "--data-dir",
      dirInvalid,
    ]);
    expect(badJsonRes.exitCode).toBe(2);
    expect(existsSync(join(dirInvalid, "current.json"))).toBe(false);
    expect(existsSync(join(dirInvalid, "history.jsonl"))).toBe(false);

    const dirBadShape = makeTempDir();
    const badShapeRes = runCli([
      "new",
      "--role",
      "Analista",
      "--problem",
      "Problema",
      "--criteria",
      '{"id":"C1"}',
      "--data-dir",
      dirBadShape,
    ]);
    expect(badShapeRes.exitCode).toBe(2);
    expect(existsSync(join(dirBadShape, "current.json"))).toBe(false);
  });

  test("8. --data-dir e env PILOT_H_DATA funcionam; flag vence env", () => {
    const envDir = makeTempDir();
    const envRes = runCli(
      ["new", "--role", "Analista", "--problem", "Problema via env", "--mission-id", "M-ENV"],
      { env: { PILOT_H_DATA: envDir } },
    );
    expect(envRes.exitCode).toBe(0);
    expect(loadState(envDir)?.missionId).toBe("M-ENV");

    const envDir2 = makeTempDir();
    const flagDir = makeTempDir();
    const flagRes = runCli(
      [
        "new",
        "--role",
        "Analista",
        "--problem",
        "Problema via flag",
        "--mission-id",
        "M-FLAG",
        "--data-dir",
        flagDir,
      ],
      { env: { PILOT_H_DATA: envDir2 } },
    );
    expect(flagRes.exitCode).toBe(0);
    expect(loadState(flagDir)?.missionId).toBe("M-FLAG");
    expect(existsSync(join(envDir2, "current.json"))).toBe(false);
  });
});
