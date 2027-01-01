import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { evaluateTask, readProjectDirMetadata, REAL_TASK_COMMIT, TASKS as P206_TASKS, writeFixture } from "./p2-06-opencode.ts";
import {
  buildIsolatedEnv,
  buildIsolationReport,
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
  parseHarnessOptions,
  resolveBudget,
  shouldAbortForBudget,
  splitGates,
  summarizePairedDeltas,
  validateLiveBudget,
  type PairedObservation,
} from "./ab-harness-lib.ts";

const GROUPS = ["A", "B", "C", "D", "E"] as const;
const TASKS = ["cart", "ledger"] as const;

describe("rotação/ordem balanceada e seeds", () => {
  test("plano determinístico para a mesma seed e diferente para seed diferente", () => {
    const input = { taskIDs: TASKS, groups: GROUPS, repetitions: 3, seed: 7 };
    const first = buildRotationPlan(input);
    const second = buildRotationPlan(input);
    expect(second).toEqual(first);
    expect(first).toHaveLength(TASKS.length * GROUPS.length * 3);

    const otherSeed = buildRotationPlan({ ...input, seed: 8 });
    expect(otherSeed).not.toEqual(first);
    // Ordem por tarefa/repetição contém todos os grupos exatamente uma vez.
    for (const taskID of TASKS) {
      for (let repetition = 1; repetition <= 3; repetition++) {
        const groups = first
          .filter((run) => run.taskID === taskID && run.repetition === repetition)
          .sort((a, b) => a.position - b.position)
          .map((run) => run.group);
        expect([...groups].sort()).toEqual([...GROUPS].sort());
      }
    }
  });

  test("rotação latina é balanceada por posição ao longo das repetições", () => {
    const plan = buildRotationPlan({ taskIDs: ["cart"], groups: GROUPS, repetitions: GROUPS.length, seed: 0 });
    const firstPositions = plan.filter((run) => run.taskID === "cart" && run.position === 1).map((run) => run.group);
    expect(firstPositions).toHaveLength(GROUPS.length);
    expect([...firstPositions].sort()).toEqual([...GROUPS].sort());
    // Cada grupo aparece exatamente uma vez em cada posição para a tarefa.
    for (let position = 1; position <= GROUPS.length; position++) {
      const atPosition = plan.filter((run) => run.position === position).map((run) => run.group);
      expect([...atPosition].sort()).toEqual([...GROUPS].sort());
    }
  });

  test("matriz de seeds/ordens por repetição", () => {
    const matrix = buildSeedMatrix({ taskIDs: ["cart"], groups: GROUPS, repetitions: 3, seed: 2 });
    expect(matrix).toHaveLength(3);
    expect(matrix.map((row) => row.seed)).toEqual([2, 3, 4]);
    expect(matrix[0]!.taskOrders.cart).toEqual(["C", "D", "E", "A", "B"]);
    expect(matrix[1]!.taskOrders.cart).toEqual(["D", "E", "A", "B", "C"]);
    expect(matrix[2]!.taskOrders.cart).toEqual(["E", "A", "B", "C", "D"]);
  });

  test("rejeita grupos vazios, seed inválida e ordem desconhecida", () => {
    expect(() => buildRotationPlan({ taskIDs: ["cart"], groups: [], repetitions: 1, seed: 0 })).toThrow();
    expect(() => buildRotationPlan({ taskIDs: ["cart"], groups: GROUPS, repetitions: 1, seed: -1 })).toThrow();
    expect(() => buildRotationPlan({ taskIDs: ["cart"], groups: GROUPS, repetitions: 1, seed: 0, order: "x" as never })).toThrow();
  });
});

describe("deltas pareados", () => {
  test("meanStd populacional", () => {
    expect(meanStd([])).toEqual({ mean: 0, std: 0 });
    expect(meanStd([2])).toEqual({ mean: 2, std: 0 });
    const result = meanStd([1, 2, 3, 4]);
    expect(result.mean).toBe(2.5);
    expect(result.std).toBeCloseTo(1.118034, 5);
  });

  test("sumariza observações pareadas por par", () => {
    const pairs = [
      { pair: "B-A", from: "A", to: "B" },
      { pair: "C-B", from: "B", to: "C" },
    ];
    const observations: PairedObservation[] = [
      { taskID: "cart", repetition: 1, pair: "B-A", from: "A", to: "B", metrics: { scoreDelta: 0.2, tokensDelta: -10 } },
      { taskID: "cart", repetition: 2, pair: "B-A", from: "A", to: "B", metrics: { scoreDelta: 0.4, tokensDelta: -30 } },
      { taskID: "cart", repetition: 1, pair: "C-B", from: "B", to: "C", metrics: { scoreDelta: 0.1, tokensDelta: 5 } },
    ];
    const summary = summarizePairedDeltas(observations, pairs);
    expect(summary).toHaveLength(2);
    const ba = summary.find((row) => row.pair === "B-A")!;
    expect(ba.n).toBe(2);
    expect(ba.metrics.scoreDelta).toEqual({ mean: 0.3, std: 0.1 });
    expect(ba.metrics.tokensDelta).toEqual({ mean: -20, std: 10 });
    const cb = summary.find((row) => row.pair === "C-B")!;
    expect(cb.n).toBe(1);
    expect(cb.metrics.scoreDelta).toEqual({ mean: 0.1, std: 0 });
  });
});

describe("orçamento, reserva e aborto", () => {
  test("aborta quando gasto + reserva > teto", () => {
    expect(shouldAbortForBudget({ spentUsd: 0.26, safetyCostPerRunUsd: 0.05, maxCostUsd: 0.3 })).toBe(true);
    expect(shouldAbortForBudget({ spentUsd: 0.2, safetyCostPerRunUsd: 0.05, maxCostUsd: 0.3 })).toBe(false);
    const decision = budgetDecision({ spentUsd: 0.26, safetyCostPerRunUsd: 0.05, maxCostUsd: 0.3 });
    expect(decision.abort).toBe(true);
    expect(decision.capDefined).toBe(true);
    expect(decision.remainingUsd).toBeCloseTo(0.04, 6);
  });

  test("aborto durante o run considera custo corrente", () => {
    expect(shouldAbortForBudget({ spentUsd: 0.1, currentRunCostUsd: 0.16, safetyCostPerRunUsd: 0.05, maxCostUsd: 0.3 })).toBe(true);
    expect(shouldAbortForBudget({ spentUsd: 0.1, currentRunCostUsd: 0.1, safetyCostPerRunUsd: 0.05, maxCostUsd: 0.3 })).toBe(false);
  });

  test("teto zero com custo zero não aborta", () => {
    expect(shouldAbortForBudget({ spentUsd: 0, currentRunCostUsd: 0, safetyCostPerRunUsd: 0, maxCostUsd: 0 })).toBe(false);
    expect(budgetDecision({ spentUsd: 0, safetyCostPerRunUsd: 0, maxCostUsd: 0 }).abort).toBe(false);
    // Custo não zero com teto zero aborta.
    expect(shouldAbortForBudget({ spentUsd: 0, currentRunCostUsd: 0.000001, safetyCostPerRunUsd: 0, maxCostUsd: 0 })).toBe(true);
    expect(shouldAbortForBudget({ spentUsd: 0.01, safetyCostPerRunUsd: 0, maxCostUsd: 0 })).toBe(true);
  });

  test("modelo pago sem teto é rejeitado antes do spawn; gratuito e teto válido passam", () => {
    const refused = validateLiveBudget({ live: true, model: "deepseek/deepseek-flash" });
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("--max-cost-usd>0");
    expect(validateLiveBudget({ live: true, model: "deepseek/deepseek-flash", maxCostUsd: 0 }).ok).toBe(false);
    expect(validateLiveBudget({ live: true, model: "deepseek/deepseek-flash", maxCostUsd: 0.3 }).ok).toBe(true);
    expect(validateLiveBudget({ live: true, model: "opencode/deepseek-v4.1-flash-free" }).ok).toBe(true);
    // dry-run não é afetado pela regra de live
    expect(validateLiveBudget({ live: false, model: "deepseek/deepseek-flash" }).ok).toBe(true);
  });

  test("resolveBudget define teto/reserva por tipo de modelo", () => {
    expect(resolveBudget({ modelIsFree: true })).toEqual({ maxCostUsd: 0, safetyCostPerRunUsd: 0 });
    expect(resolveBudget({ modelIsFree: true, maxCostUsd: 2 })).toEqual({ maxCostUsd: 2, safetyCostPerRunUsd: 0 });
    expect(resolveBudget({ modelIsFree: false })).toEqual({ maxCostUsd: null, safetyCostPerRunUsd: 0.05 });
    expect(resolveBudget({ modelIsFree: false, maxCostUsd: 1, safetyRaw: "0.02" })).toEqual({ maxCostUsd: 1, safetyCostPerRunUsd: 0.02 });
  });
});

describe("portões mandatory vs informative e custo zero", () => {
  test("classificação de nomes e split", () => {
    expect(classifyGateKind("same_agent_model_tools")).toBe("mandatory");
    expect(classifyGateKind("complete_artifacts")).toBe("mandatory");
    expect(classifyGateKind("cost_observed")).toBe("informative");
    expect(classifyGateKind("unknown_gate")).toBe("informative");
    const gates = [
      makeGate({ name: "isolation_global_memd", passed: true, detail: "ok" }),
      makeGate({ name: "budget_respected", passed: false, detail: "falhou" }),
      makeGate({ name: "tokens_observed", passed: false, detail: "informativo" }),
    ];
    const split = splitGates(gates);
    expect(split.mandatory.map((gate) => gate.name)).toEqual(["isolation_global_memd", "budget_respected"]);
    expect(split.informative.map((gate) => gate.name)).toEqual(["tokens_observed"]);
    // Falha informativa não bloqueia; falha obrigatória bloqueia.
    expect(mandatoryGatesPassed(gates)).toBe(false);
    expect(mandatoryGatesPassed(gates.filter((gate) => gate.kind === "mandatory" && gate.status === "pass"))).toBe(true);
  });

  test("portão de custo zero vira n/a e não falha (M4)", () => {
    const gate = makeNumericGate({
      name: "cost_observed",
      kind: "informative",
      value: 0,
      threshold: 0.001,
      op: ">=",
      detail: "custo absoluto",
      bothArmsZeroCost: true,
      zeroCostApplies: true,
    });
    expect(gate.status).toBe("not_applicable");
    expect(gate.passed).toBeNull();
    expect(gate.kind).toBe("informative");
    expect(mandatoryGatesPassed([gate])).toBe(true);

    const nonzero = makeNumericGate({
      name: "cost_observed",
      kind: "informative",
      value: 0.002,
      threshold: 0.001,
      op: ">=",
      bothArmsZeroCost: false,
      zeroCostApplies: true,
    });
    expect(nonzero.status).toBe("pass");
    expect(nonzero.passed).toBe(true);
  });
});

describe("parsing/validação de opções e isolamento", () => {
  test("protocolo final exige n>=3 e marca exploratory com aviso", () => {
    const exploratory = parseHarnessOptions(["--repetitions=1", "--tasks=cart"], { allGroups: GROUPS, allTasks: TASKS });
    expect(exploratory.protocol).toBe("final");
    expect(exploratory.exploratory).toBe(true);
    expect(exploratory.warnings.join(" ")).toContain("repetitions>=3");

    const final = parseHarnessOptions(["--repetitions=3", "--tasks=cart", "--seed=5"], { allGroups: GROUPS, allTasks: TASKS });
    expect(final.protocol).toBe("final");
    expect(final.exploratory).toBe(false);
    expect(final.seed).toBe(5);
    expect(final.warnings).toHaveLength(0);

    const explicit = parseHarnessOptions(["--protocol=exploratory", "--repetitions=4"], { allGroups: GROUPS, allTasks: TASKS });
    expect(explicit.protocol).toBe("exploratory");
    expect(explicit.exploratory).toBe(true);
  });

  test("validação de flags e teto/modelo/projeto", () => {
    expect(() => parseHarnessOptions(["--repetitions=0"], { allGroups: GROUPS, allTasks: TASKS })).toThrow();
    expect(() => parseHarnessOptions(["--seed=-1"], { allGroups: GROUPS, allTasks: TASKS })).toThrow();
    expect(() => parseHarnessOptions(["--protocol=x"], { allGroups: GROUPS, allTasks: TASKS })).toThrow();
    expect(() => parseHarnessOptions(["--max-cost-usd=-1"], { allGroups: GROUPS, allTasks: TASKS })).toThrow();
    expect(() => parseHarnessOptions(["--order=random"], { allGroups: GROUPS, allTasks: TASKS })).toThrow();
    expect(() => parseHarnessOptions(["--groups=Z"], { allGroups: GROUPS, allTasks: TASKS })).toThrow();
    expect(() => parseHarnessOptions(["--tasks=nope"], { allGroups: GROUPS, allTasks: TASKS })).toThrow();
    const parsed = parseHarnessOptions(["--max-cost-usd=0.5", "--project-dir=/tmp/x", "--json", "--groups=A,C"], {
      allGroups: GROUPS,
      allTasks: TASKS,
    });
    expect(parsed.maxCostUsd).toBe(0.5);
    expect(parsed.projectDir).toBe("/tmp/x");
    expect(parsed.projectCommit).toBeUndefined();
    expect(parsed.json).toBe(true);
    expect(parsed.groups).toEqual(["A", "C"]);
  });

  test("parsing de --project-commit e validações de projeto", () => {
    const pin = "8750b24c7faa0ad684227e4836b1100e8c5295c5";
    const parsed = parseHarnessOptions([`--project-dir=/tmp/x`, `--project-commit=${pin}`], {
      allGroups: GROUPS,
      allTasks: TASKS,
    });
    expect(parsed.projectDir).toBe("/tmp/x");
    expect(parsed.projectCommit).toBe(pin);

    const abbreviated = parseHarnessOptions(["--project-dir=/tmp/x", "--project-commit=8750b24"], {
      allGroups: GROUPS,
      allTasks: TASKS,
    });
    expect(abbreviated.projectCommit).toBe("8750b24");

    expect(() => parseHarnessOptions(["--project-dir=/tmp/x", "--project-commit="], { allGroups: GROUPS, allTasks: TASKS })).toThrow();
    expect(() => parseHarnessOptions(["--project-dir=/tmp/x", "--project-commit=zzzzzzz"], { allGroups: GROUPS, allTasks: TASKS })).toThrow();
    expect(() => parseHarnessOptions(["--project-dir=/tmp/x", "--project-commit=abc"], { allGroups: GROUPS, allTasks: TASKS })).toThrow();
    expect(() => parseHarnessOptions(["--project-commit=8750b24"], { allGroups: GROUPS, allTasks: TASKS })).toThrow("--project-dir");
  });

  test("isolamento remove MEMD_*/MEMORIA_* herdados, usa temporários e não referencia ~/.memd", () => {
    const home = "/home/tester";
    const root = "/tmp/run-123";
    const isolated = buildIsolatedEnv({
      baseEnv: {
        PATH: "/usr/bin",
        HOME: home,
        MEMD_HOME: `${home}/.memd`,
        MEMD_DB: `${home}/.memd/memoria.db`,
        MEMORIA_CONFIG: `${home}/.memd/config.json`,
        MEMORIA_ENABLED: "true",
        CUSTOM: `${home}/.memd/custom.json`,
        BUN_BE_BUN: "1",
      },
      root,
      memoryEnabled: false,
      homeDir: home,
      extra: { EXTRA_FLAG: "1" },
    });
    expect(isolated.removedKeys).toEqual(expect.arrayContaining(["MEMD_HOME", "MEMD_DB", "MEMORIA_CONFIG", "MEMORIA_ENABLED", "CUSTOM", "BUN_BE_BUN"]));
    expect(isolated.env.XDG_CONFIG_HOME).toBe(`${root}/xdg-config`);
    expect(isolated.env.XDG_CACHE_HOME).toBe(`${root}/xdg-cache`);
    expect(isolated.env.XDG_STATE_HOME).toBe(`${root}/xdg-state`);
    expect(isolated.env.MEMD_HOME).toBe(`${root}/memd`);
    expect(isolated.env.MEMORIA_ENABLED).toBe("false");
    expect(isolated.env.EXTRA_FLAG).toBe("1");
    expect(Object.values(isolated.env).some((value) => value.includes(`${home}/.memd`))).toBe(false);

    const report = buildIsolationReport({
      root,
      env: isolated.env,
      memoryEnabled: false,
      memoryPluginIncluded: false,
      globalMemoryPluginsRemoved: 1,
      removedEnvKeys: isolated.removedKeys,
      homeDir: home,
    });
    expect(report.passed).toBe(true);
    expect(report.checks.memoriaEnabledMatches).toBe(true);
    expect(report.checks.noInheritedGlobalMemdPaths).toBe(true);
    expect(report.checks.memoryPluginPolicyMatches).toBe(true);
    expect(report.pluginPolicy).toContain("removido");

    const broken = buildIsolationReport({
      root,
      env: { ...isolated.env, MEMD_HOME: `${home}/.memd`, MEMORIA_ENABLED: "true" },
      memoryEnabled: true,
      memoryPluginIncluded: false,
      globalMemoryPluginsRemoved: 0,
      homeDir: home,
    });
    expect(broken.passed).toBe(false);
    expect(broken.checks.memdHomeUnderRoot).toBe(false);
    expect(broken.checks.noInheritedGlobalMemdPaths).toBe(false);
    expect(broken.checks.memoryPluginPolicyMatches).toBe(false);
  });

  test("detecta plugins de memória e tokens/custo incremental", () => {
    expect(isMemoryPluginSpecifier("memoria-estendida")).toBe(true);
    expect(isMemoryPluginSpecifier("@scope/memd-plugin")).toBe(true);
    expect(isMemoryPluginSpecifier("other-plugin")).toBe(false);

    const totals = computeTokenTotals({ input: 100, output: 50, reasoning: 10, cacheRead: 1000, cacheWrite: 200 });
    expect(totals.inputPlusOutput).toBe(150);
    expect(totals.total).toBe(160);
    expect(totals.totalWithCache).toBe(1360);
    expect(totals.cacheRead).toBe(1000);
    expect(totals.cacheWrite).toBe(200);

    const line = JSON.stringify({ type: "message", part: { type: "step-finish", cost: 0.0125 } });
    expect(extractLineCostUsd(line)).toBeCloseTo(0.0125, 8);
    expect(extractLineCostUsd("not json")).toBe(0);
    expect(extractLineCostUsd(JSON.stringify({ part: { type: "text" } }))).toBe(0);
  });
});

const REPO_ROOT = resolve(import.meta.dir, "..");
const repoCommitAvailable =
  spawnSync("git", ["-C", REPO_ROOT, "cat-file", "-e", `${REAL_TASK_COMMIT}^{commit}`], { encoding: "utf8" }).status === 0;

if (repoCommitAvailable) {
  describe("tarefas reais de projeto real (sec03/rag01)", () => {
    test(
      "materializa git archive do commit pinado sem node_modules e testes ocultos falham→passam com correção simulada",
      async () => {
        const fixedFiles: Record<"sec03" | "rag01", string> = {
          sec03: "memd/src/core/projects.ts",
          rag01: "memd/src/rag/budget.ts",
        };
        for (const id of ["sec03", "rag01"] as const) {
          const task = P206_TASKS.find((item) => item.id === id);
          expect(task).toBeDefined();
          expect(task?.source).toEqual({ kind: "repo", commit: REAL_TASK_COMMIT });
          expect(task?.hiddenTest).toBeDefined();
          const workDir = mkdtempSync(join(tmpdir(), `p206-real-${id}-`));
          try {
            writeFixture(workDir, task!, { path: REPO_ROOT, commitSha: REAL_TASK_COMMIT });
            expect(existsSync(join(workDir, "memd/src/core/projects.ts"))).toBe(true);
            expect(existsSync(join(workDir, "memd/src/rag/budget.ts"))).toBe(true);
            expect(existsSync(join(workDir, "node_modules"))).toBe(false);
            expect(spawnSync("git", ["-C", workDir, "rev-parse", "HEAD"], { encoding: "utf8" }).status).toBe(0);
            // Teste oculto nunca é materializado no workspace antes/depois da avaliação.
            expect(existsSync(join(workDir, task!.hiddenTest!.fileName))).toBe(false);

            const before = await evaluateTask(task!, workDir);
            expect(before.passed).toBe(false);
            expect(before.criteria.hidden_tests_exit0).toBe(false);
            expect(existsSync(join(workDir, task!.hiddenTest!.fileName))).toBe(false);
            if (id === "sec03") {
              expect(before.criteria.sec03_same_project_ok).toBe(true);
              expect(before.criteria.sec03_divergent_throws).toBe(false);
              expect(before.criteria.sec03_session_preserved).toBe(false);
            } else {
              expect(before.criteria.rag01_channel_limit).toBe(false);
              expect(before.criteria.rag01_overflow_no_leak).toBe(false);
            }

            // Fix simulado no workspace antigo: copia o arquivo já corrigido do repositório atual.
            copyFileSync(join(REPO_ROOT, fixedFiles[id]), join(workDir, fixedFiles[id]));
            const after = await evaluateTask(task!, workDir);
            expect(after.passed).toBe(true);
            expect(after.criteria.hidden_tests_exit0).toBe(true);
            expect(Object.values(after.criteria).every(Boolean)).toBe(true);
            expect(Object.keys(after.criteria).sort()).toEqual([...task!.criteria, "hidden_tests_exit0"].sort());
            expect(existsSync(join(workDir, task!.hiddenTest!.fileName))).toBe(false);
          } finally {
            rmSync(workDir, { recursive: true, force: true });
          }
        }
      },
      60_000,
    );

    test("metadados do projeto real validam commit pinado e dry-run mostra tarefas/critérios/commit", () => {
      const meta = readProjectDirMetadata(REPO_ROOT, { projectCommit: REAL_TASK_COMMIT, repoCommit: REAL_TASK_COMMIT });
      expect(meta.executionSupported).toBe(true);
      expect(meta.repoCommitValidated).toBe(true);
      expect(meta.commitSha).toBe(REAL_TASK_COMMIT);
      expect(meta.pinnedCommit).toBe(REAL_TASK_COMMIT);
      expect(meta.usedFor).toBe("repo-task-materialization");
      expect(() =>
        readProjectDirMetadata(REPO_ROOT, {
          projectCommit: "0000000000000000000000000000000000000000",
          repoCommit: REAL_TASK_COMMIT,
        }),
      ).toThrow();

      const dry = spawnSync(
        process.execPath,
        [
          join(REPO_ROOT, "bench/p2-06-opencode.ts"),
          "--groups=A,B,C",
          "--tasks=sec03,rag01",
          "--repetitions=3",
          `--project-dir=${REPO_ROOT}`,
          `--project-commit=${REAL_TASK_COMMIT}`,
          "--json",
        ],
        { encoding: "utf8", timeout: 30_000 },
      );
      expect(dry.status).toBe(0);
      const design = JSON.parse(dry.stdout) as {
        tasks: string[];
        taskSources: Record<string, unknown>;
        plannedRuns: number;
        seedMatrix: unknown[];
        criteria: Record<string, string[]>;
        metadata: { projectDir: { commitSha: string; executionSupported: boolean; usedFor: string } };
        gates: { mandatory: unknown[]; informative: unknown[] };
      };
      expect(design.tasks).toEqual(["sec03", "rag01"]);
      expect(design.taskSources.sec03).toEqual({ kind: "repo", commit: REAL_TASK_COMMIT });
      expect(design.taskSources.rag01).toEqual({ kind: "repo", commit: REAL_TASK_COMMIT });
      expect(design.plannedRuns).toBe(18);
      expect(design.seedMatrix).toHaveLength(3);
      expect(design.metadata.projectDir.commitSha).toBe(REAL_TASK_COMMIT);
      expect(design.metadata.projectDir.executionSupported).toBe(true);
      expect(design.metadata.projectDir.usedFor).toBe("repo-task-materialization");
      expect(design.criteria.sec03).toContain("hidden_tests_exit0");
      expect(design.criteria.rag01).toContain("hidden_tests_exit0");
      expect(design.gates.mandatory).toHaveLength(6);
      expect(design.gates.informative).toHaveLength(5);
    });
  });
} else {
  test("tarefas reais: commit pinado 8750b24 ausente no clone atual (testes offline pulados)", () => {
    expect(repoCommitAvailable).toBe(false);
  });
}
