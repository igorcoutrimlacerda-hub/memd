import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadState } from "../src/state.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const CLI_PATH = join(REPO_ROOT, "pilot-h/src/cli.ts");

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pilot-h-resume-"));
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

function makeEnvelopeV0(): Record<string, unknown> {
  return {
    header: {
      contract_version: "1.0",
      agent_id: "A-PROJETO-H",
      mission_id: "M-RESUME",
      task_id: "M-RESUME",
      operation_id: "op-resume-1",
      cycle_id: 1,
      attempt_id: 1,
      prompt_manifest_id: "pm-resume-1",
      expected_state_version: 0,
    },
    operation_outcome: "MATCH",
    result: {
      type: "RESULT",
      schema_version: "1.0",
      summary: "resultado da verificação",
      payload: { ok: true },
    },
    evidence: [
      {
        evidence_id: "EV1",
        type: "TEST_RESULT",
        claim: "teste X passou",
        source: { refs: ["test:resume"] },
        epistemic_status: "FACT",
      },
    ],
    verification: {
      checks: [
        {
          check_id: "CHK1",
          criterion_id: "C1",
          method: "bun test",
          execution_status: "EXECUTED",
          result: "PASS",
          evidence_refs: ["EV1"],
        },
      ],
      limitations: [],
    },
    state_proposal: {
      expected_version: 0,
      completed: [],
      pending: [],
      blockers: [],
      checklist_updates: [],
    },
    memory_candidates: [],
    focus_proposal: {
      recommended_focus: "Verificar resultado",
      recommended_strategy: "Validar",
      recommended_next_action: "Executar teste X",
      rationale: "Critério C1 verificado com evidência EV1",
    },
    requests: [],
    control: { recommendation: "CONTINUE", reason: "tudo ok", halt: null },
  };
}

function makeHaltSuccessEnvelopeV0(): Record<string, unknown> {
  return {
    header: {
      contract_version: "1.0",
      agent_id: "A-PROJETO-H",
      mission_id: "M-RESUME",
      task_id: "M-RESUME",
      operation_id: "op-resume-halt-1",
      cycle_id: 1,
      attempt_id: 1,
      prompt_manifest_id: "pm-resume-halt-1",
      expected_state_version: 0,
    },
    operation_outcome: "MATCH",
    result: {
      type: "RESULT",
      schema_version: "1.0",
      summary: "tentativa de halt",
      payload: {},
    },
    evidence: [
      {
        evidence_id: "EV1",
        type: "TEST_RESULT",
        claim: "evidência usada",
        source: { refs: ["test:halt-smoke"] },
        epistemic_status: "FACT",
      },
    ],
    verification: { checks: [], limitations: [] },
    state_proposal: {
      expected_version: 0,
      completed: [],
      pending: [],
      blockers: [],
      checklist_updates: [],
    },
    memory_candidates: [],
    focus_proposal: null,
    requests: [],
    control: {
      recommendation: "HALT",
      reason: "encerrar",
      halt: {
        proposed_outcome: "SUCCESS",
        reason_code: "DONE",
        satisfied_criteria: ["C1"],
        unsatisfied_criteria: [],
        evidence_refs: ["EV1"],
      },
    },
  };
}

function newMission(dir: string): void {
  const res = runCli([
    "new",
    "--role",
    "Analista de dados",
    "--problem",
    "Calcular a média de três números",
    "--mission-id",
    "M-RESUME",
    "--data-dir",
    dir,
  ]);
  expect(res.exitCode).toBe(0);
}

describe("E6 — CLI resume e continuação de checkpoint", () => {
  test("1. novo processo retoma checkpoint v0 com resume --json sem escrever", () => {
    const dir = makeTempDir();
    newMission(dir);

    const currentPath = join(dir, "current.json");
    const historyPath = join(dir, "history.jsonl");
    const beforeCurrent = readFileSync(currentPath);
    const beforeHistory = readFileSync(historyPath);

    const res = runCli(["resume", "--json", "--data-dir", dir]);
    expect(res.exitCode).toBe(0);
    const data = JSON.parse(res.stdout) as Record<string, any>;
    expect(data.ok).toBe(true);
    expect(data.missionId).toBe("M-RESUME");
    expect(data.role).toBe("Analista de dados");
    expect(data.problem).toBe("Calcular a média de três números");
    expect(data.stateVersion).toBe(0);
    expect(data.phase).toBe("ACTIVE");

    const afterCurrent = readFileSync(currentPath);
    const afterHistory = readFileSync(historyPath);
    expect(Buffer.from(afterCurrent).equals(Buffer.from(beforeCurrent))).toBe(true);
    expect(Buffer.from(afterHistory).equals(Buffer.from(beforeHistory))).toBe(true);
  });

  test("2. propor + aplicar em processos separados e retomar v1 sem reiniciar", () => {
    const dir = makeTempDir();
    newMission(dir);

    const currentPath = join(dir, "current.json");
    const envelopePath = join(dir, "envelope-v0.json");
    writeFileSync(envelopePath, JSON.stringify(makeEnvelopeV0(), null, 2), "utf8");

    const beforePropose = readFileSync(currentPath);
    const proposeRes = runCli(["propose", "--file", envelopePath, "--data-dir", dir]);
    expect(proposeRes.exitCode).toBe(0);
    expect(proposeRes.combined).toContain("op-resume-1");
    expect(proposeRes.combined).toContain("valid: true");
    const afterPropose = readFileSync(currentPath);
    expect(Buffer.from(afterPropose).equals(Buffer.from(beforePropose))).toBe(true);

    const applyRes = runCli([
      "apply",
      "op-resume-1",
      "--next-b-description",
      "Executar teste X",
      "--next-b-expected",
      "teste verde",
      "--next-b-verify",
      "saída do teste",
      "--data-dir",
      dir,
    ]);
    expect(applyRes.exitCode).toBe(0);
    expect(applyRes.combined).toContain("APLICADO");
    expect(applyRes.combined).toContain("1");

    const stateV1 = loadState(dir);
    expect(stateV1?.stateVersion).toBe(1);

    const beforeResumeCurrent = readFileSync(currentPath);
    const beforeResumeHistory = readFileSync(join(dir, "history.jsonl"));
    const resumeRes = runCli(["resume", "--json", "--data-dir", dir]);
    expect(resumeRes.exitCode).toBe(0);
    const data = JSON.parse(resumeRes.stdout) as Record<string, any>;
    expect(data.missionId).toBe("M-RESUME");
    expect(data.role).toBe("Analista de dados");
    expect(data.problem).toBe("Calcular a média de três números");
    expect(data.stateVersion).toBe(1);
    expect(data.phase).toBe("ACTIVE");
    expect(data.focus.current).toBe("Verificar resultado");
    expect(data.nextB.description).toBe("Executar teste X");
    expect(data.nextB.expectedResult).toBe("teste verde");
    expect(data.nextB.verificationMethod).toBe("saída do teste");
    const c1 = (data.criteria as Array<Record<string, unknown>>).find((criterion) => criterion.id === "C1");
    expect(c1?.status).toBe("PASS");

    const afterResumeCurrent = readFileSync(currentPath);
    const afterResumeHistory = readFileSync(join(dir, "history.jsonl"));
    expect(Buffer.from(afterResumeCurrent).equals(Buffer.from(beforeResumeCurrent))).toBe(true);
    expect(Buffer.from(afterResumeHistory).equals(Buffer.from(beforeResumeHistory))).toBe(true);

    const newAgain = runCli([
      "new",
      "--role",
      "Outro",
      "--problem",
      "Outro problema",
      "--mission-id",
      "M-OUTRO",
      "--data-dir",
      dir,
    ]);
    expect(newAgain.exitCode).toBe(1);
    const afterNew = loadState(dir);
    expect(afterNew?.missionId).toBe("M-RESUME");
    expect(afterNew?.stateVersion).toBe(1);
  });

  test("3. resume sem estado sai 1 com mensagem clara e não cria arquivos", () => {
    const dir = makeTempDir();
    const res = runCli(["resume", "--data-dir", dir]);
    expect(res.exitCode).toBe(1);
    expect(res.combined.toLowerCase()).toContain("checkpoint");
    expect(existsSync(join(dir, "current.json"))).toBe(false);
  });

  test("4. resume com current.json corrompido sai 1 sem sobrescrever nem criar arquivos", () => {
    const dir = makeTempDir();
    const currentPath = join(dir, "current.json");
    const corrupted = "{ isto não é json";
    writeFileSync(currentPath, corrupted, "utf8");

    const res = runCli(["resume", "--data-dir", dir]);
    expect(res.exitCode).toBe(1);
    expect(res.combined.length).toBeGreaterThan(0);
    expect(readFileSync(currentPath, "utf8")).toBe(corrupted);
    expect(existsSync(join(dir, "history.jsonl"))).toBe(false);
    expect(existsSync(join(dir, "proposals"))).toBe(false);
  });

  test("5. status e render --json funcionam no estado v1 e não alteram arquivos", () => {
    const dir = makeTempDir();
    newMission(dir);
    const envelopePath = join(dir, "envelope-v0.json");
    writeFileSync(envelopePath, JSON.stringify(makeEnvelopeV0(), null, 2), "utf8");
    expect(runCli(["propose", "--file", envelopePath, "--data-dir", dir]).exitCode).toBe(0);
    expect(
      runCli([
        "apply",
        "op-resume-1",
        "--next-b-description",
        "Executar teste X",
        "--next-b-expected",
        "teste verde",
        "--next-b-verify",
        "saída do teste",
        "--data-dir",
        dir,
      ]).exitCode,
    ).toBe(0);

    const currentPath = join(dir, "current.json");
    const historyPath = join(dir, "history.jsonl");
    const beforeCurrent = readFileSync(currentPath);
    const beforeHistory = readFileSync(historyPath);

    const statusRes = runCli(["status", "--data-dir", dir]);
    expect(statusRes.exitCode).toBe(0);
    expect(statusRes.stdout).toContain("M-RESUME");
    expect(statusRes.stdout).toContain("Analista de dados");
    expect(statusRes.stdout).toContain("Verificar resultado");
    expect(statusRes.stdout).toContain("C1");

    const renderRes = runCli(["render", "--json", "--data-dir", dir]);
    expect(renderRes.exitCode).toBe(0);
    const bundle = JSON.parse(renderRes.stdout) as Record<string, string>;
    expect(typeof bundle.systemCanonical).toBe("string");
    expect(typeof bundle.systemDynamic).toBe("string");
    expect(typeof bundle.starterCanonical).toBe("string");
    expect(typeof bundle.starterDynamic).toBe("string");
    const all = `${bundle.systemCanonical}\n${bundle.systemDynamic}\n${bundle.starterCanonical}\n${bundle.starterDynamic}`;
    expect(all).toContain("Analista de dados");
    expect(all).toContain("Calcular a média de três números");
    expect(all).toContain("C1");
    expect(all).toContain("Verificar resultado");

    const afterCurrent = readFileSync(currentPath);
    const afterHistory = readFileSync(historyPath);
    expect(Buffer.from(afterCurrent).equals(Buffer.from(beforeCurrent))).toBe(true);
    expect(Buffer.from(afterHistory).equals(Buffer.from(beforeHistory))).toBe(true);
  });

  test("6. halt de fumaça: HALT SUCCESS com C1 pendente é rejeitado e mantém current.json byte-idêntico", () => {
    const dir = makeTempDir();
    newMission(dir);
    const currentPath = join(dir, "current.json");
    const before = readFileSync(currentPath);

    const envelopePath = join(dir, "halt-invalido.json");
    writeFileSync(envelopePath, JSON.stringify(makeHaltSuccessEnvelopeV0(), null, 2), "utf8");
    const res = runCli(["halt", "--file", envelopePath, "--data-dir", dir]);
    expect(res.exitCode).toBe(1);
    expect(res.combined).toContain("REJEITADO");
    expect(res.combined).toMatch(/SV10/);

    const after = readFileSync(currentPath);
    expect(Buffer.from(after).equals(Buffer.from(before))).toBe(true);
    expect(loadState(dir)?.stateVersion).toBe(0);
  });
});
