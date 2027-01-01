import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  A15_LIVE_BUDGET,
  A15_LIVE_COST_ESTIMATE,
  A15_LIVE_GROUP_IDS,
  buildIsolationPlan,
  decideBudgetAbort,
  runA15Live,
  validateLiveRequest,
} from "./a15-live.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LIVE_RESULT_PATH = join(REPO_ROOT, "bench/results/a15-live.json");

describe("A15 — E5: runner live gateado (dry-run determinístico, sem rede)", () => {
  test("dry-run padrão é determinístico, seguro e cobre o protocolo", () => {
    const existedBefore = existsSync(LIVE_RESULT_PATH);

    const first = runA15Live();
    const second = runA15Live();

    const firstJSON = JSON.stringify(first);
    const secondJSON = JSON.stringify(second);

    // Determinismo: JSON idêntico, sem timestamps/caminhos temporários.
    expect(firstJSON).toBe(secondJSON);
    expect(firstJSON).not.toContain(tmpdir());
    expect(firstJSON).not.toContain("~/.memd");
    expect(firstJSON).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

    // Cabeçalho dry-run default.
    expect(first.benchmark).toBe("a15-live");
    expect(first.version).toBe("0.5.0");
    expect(first.deterministic).toBe(true);
    expect(first.live).toBe(false);
    expect(first.executed).toBe(false);
    expect(first.llm).toBe(false);
    expect(first.authorizationRequired).toBe(true);
    expect(first.authorized).toBe(false);
    expect(first.status).toBe("dry_run");
    expect(first.ok).toBe(true);
    expect(first.hypotheses).toEqual(["H01", "H02", "H03", "H04", "H05"]);

    // Planejamento derivado do protocolo.
    expect(first.plannedRuns.smoke).toBeGreaterThanOrEqual(4);
    expect(first.plannedRuns.smoke).toBeLessThanOrEqual(6);
    expect(first.plannedRuns.exploratory).toBe(66);
    expect(first.plannedRuns.decision).toBe(110);
    expect(first.plannedRuns.exploratory).toBeGreaterThan(0);
    expect(first.plannedRuns.decision).toBeGreaterThan(0);

    // Tetos e estimativas do protocolo.
    expect(first.budget).toEqual({
      smokeUsd: 0.25,
      exploratoryUsd: 2,
      decisionUsd: 5,
      reservePerRunUsd: 0.05,
    });
    expect(first.budget).toEqual(A15_LIVE_BUDGET);
    expect(first.costEstimateUsd).toEqual(A15_LIVE_COST_ESTIMATE);
    expect(first.costEstimateUsd.perRun.minUsd).toBe(0.003);
    expect(first.costEstimateUsd.perRun.maxUsd).toBe(0.02);
    expect(first.costEstimateUsd.smoke.minUsd).toBe(0.012);
    expect(first.costEstimateUsd.smoke.maxUsd).toBe(0.08);
    expect(first.costEstimateUsd.exploratory.minUsd).toBe(0.198);
    expect(first.costEstimateUsd.exploratory.maxUsd).toBe(1.32);
    expect(first.costEstimateUsd.decision.minUsd).toBe(0.33);
    expect(first.costEstimateUsd.decision.maxUsd).toBe(2.2);

    // Grupos B0–B5 e B6 N/A.
    expect(first.groups.map((group) => group.id)).toEqual([...A15_LIVE_GROUP_IDS]);
    expect(first.groups.map((group) => group.id)).toEqual(["B0", "B1", "B2", "B3", "B4", "B5"]);
    expect(first.groupsNA).toEqual(["B6"]);
    expect(first.groupsNA).toContain("B6");
    expect(JSON.stringify(first.groups)).not.toContain("B6");

    // Isolamento por run, sem estado global do usuário.
    const iso = first.isolatedEnvPlan;
    expect(iso.perRun).toBe(true);
    expect(iso.uniquePerRun).toBe(true);
    expect(iso.cleanupAfterRun).toBe(true);
    expect(iso.inheritsUserGlobalState).toBe(false);
    expect(iso.touchesUserHome).toBe(false);
    expect(iso.env.MEMD_HOME).toContain("<runId>");
    expect(iso.env.XDG_CONFIG_HOME).toContain("<runId>");
    expect(iso.env.XDG_CACHE_HOME).toContain("<runId>");
    expect(iso.env.XDG_STATE_HOME).toContain("<runId>");
    expect(iso.dbPath).toContain("<runId>");
    expect(iso.projectDir).toContain("<runId>");
    expect(Object.values(iso.checks).every(Boolean)).toBe(true);
    expect(JSON.stringify(iso)).not.toContain("~/.memd");
    expect(JSON.stringify(iso)).not.toContain("home/");

    // Aborto e protocolo documentados.
    expect(first.abortPolicy.reservePerRunUsd).toBe(0.05);
    expect(first.abortPolicy.timeoutMs).toBe(240_000);
    expect(first.abortPolicy.abortProjected).toBe(
      "spentUsd + reservePerRunUsd + nextRunEstimateUsd > maxCostUsd",
    );
    expect(first.protocol.model).toBe("deepseek/deepseek-flash");
    expect(first.protocol.repetitions).toEqual({ smoke: 1, exploratory: 3, decision: 5 });

    // Portões todos aprovados.
    expect(first.summary.total).toBeGreaterThan(0);
    expect(first.summary.passed).toBe(first.summary.total);
    expect(first.summary.ok).toBe(true);
    expect(first.gates.length).toBe(first.summary.total);
    expect(first.gates.every((gate) => gate.passed)).toBe(true);
    for (const gateId of [
      "dry_run_default",
      "hypotheses_registered",
      "planned_runs_derived",
      "budget_protocol_limits",
      "cost_estimate_protocol",
      "groups_b0_b5_valid",
      "b6_not_feasible",
      "isolation_plan_per_run",
      "abort_policy_protocol",
      "known_gaps_documented",
      "limitations_documented",
    ]) {
      expect(first.gates.some((gate) => gate.id === gateId && gate.passed)).toBe(true);
    }

    // Lacunas e limitações honestas.
    const gaps = first.knownGaps.join("\n");
    for (const term of [
      "RECOVER",
      "suspensão",
      "ADAPT",
      "tool_evidence",
      "verifyStepAcceptance",
      "SV11",
      "oráculo finito",
      "B6",
    ]) {
      expect(gaps).toContain(term);
    }
    const limitations = first.limitations.join("\n");
    expect(limitations).toContain("não mede benefício");
    expect(limitations).toContain("fora do escopo");
    expect(limitations).toContain("B6");

    // Nenhum artefato de resultado live criado por padrão.
    expect(existsSync(LIVE_RESULT_PATH)).toBe(existedBefore);
    if (!existedBefore) expect(existsSync(LIVE_RESULT_PATH)).toBe(false);
  });

  test("recusa B6 explicitamente (b6_not_feasible) sem executar nada", () => {
    const byArray = runA15Live({ groups: ["B0", "B6"] });
    expect(byArray.ok).toBe(false);
    expect(byArray.status).toBe("refused");
    expect(byArray.code).toBe("b6_not_feasible");
    expect(byArray.error).toContain("B6");
    expect(byArray.executed).toBe(false);
    expect(byArray.llm).toBe(false);
    expect(byArray.summary.ok).toBe(false);

    const byCsv = runA15Live({ groups: "B0,B6" });
    expect(byCsv.ok).toBe(false);
    expect(byCsv.code).toBe("b6_not_feasible");
    expect(byCsv.error).toContain("B6");

    const validation = validateLiveRequest({ groups: ["B6"] });
    expect(validation.ok).toBe(false);
    expect(validation.code).toBe("b6_not_feasible");
    expect(validation.error).toContain("B6");
  });

  test("recusa --live pago sem --max-cost-usd > 0 (max_cost_usd_required)", () => {
    const missing = runA15Live({
      live: true,
      authorized: true,
      model: "deepseek/deepseek-flash",
    });
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe("max_cost_usd_required");
    expect(missing.error).toContain("--max-cost-usd");
    expect(missing.executed).toBe(false);
    expect(missing.llm).toBe(false);

    for (const maxCostUsd of [0, -1, Number.NaN]) {
      const refused = runA15Live({
        live: true,
        authorized: true,
        model: "deepseek/deepseek-flash",
        maxCostUsd,
      });
      expect(refused.ok).toBe(false);
      expect(refused.code).toBe("max_cost_usd_required");
      expect(refused.error).toContain("--max-cost-usd");
      expect(refused.executed).toBe(false);
    }

    const validation = validateLiveRequest({
      live: true,
      authorized: true,
      model: "deepseek/deepseek-flash",
      maxCostUsd: 0,
    });
    expect(validation.ok).toBe(false);
    expect(validation.code).toBe("max_cost_usd_required");
  });

  test("recusa --live sem --authorized (authorization_required)", () => {
    const refused = runA15Live({
      live: true,
      model: "deepseek/deepseek-flash",
      maxCostUsd: 1,
    });
    expect(refused.ok).toBe(false);
    expect(refused.status).toBe("refused");
    expect(refused.code).toBe("authorization_required");
    expect(refused.error).toContain("--authorized");
    expect(refused.executed).toBe(false);
    expect(refused.llm).toBe(false);

    const validation = validateLiveRequest({
      live: true,
      model: "deepseek/deepseek-flash",
      maxCostUsd: 1,
    });
    expect(validation.ok).toBe(false);
    expect(validation.code).toBe("authorization_required");

    // Modelo gratuito também exige autorização em --live.
    const freeRefused = runA15Live({
      live: true,
      model: "opencode/free-model",
    });
    expect(freeRefused.ok).toBe(false);
    expect(freeRefused.code).toBe("authorization_required");
  });

  test("--live autorizado, pago e com teto válido retorna ready_not_executed sem rede/LLM", () => {
    const report = runA15Live({
      live: true,
      authorized: true,
      model: "deepseek/deepseek-flash",
      maxCostUsd: 0.25,
      groups: ["B0", "B1", "B2", "B3", "B4", "B5"],
    });
    expect(report.ok).toBe(true);
    expect(report.live).toBe(true);
    expect(report.executed).toBe(false);
    expect(report.llm).toBe(false);
    expect(report.status).toBe("ready_not_executed");
    expect(report.authorizationRequired).toBe(false);
    expect(report.authorized).toBe(true);
    expect(report.summary.ok).toBe(true);
    expect(report.gates.every((gate) => gate.passed)).toBe(true);
    expect(report.gates.some((gate) => gate.id === "authorized_live_ready_not_executed")).toBe(true);
    expect(report.deterministic).toBe(true);
    expect(report.plannedRuns.exploratory).toBe(66);
    expect(report.groups.map((group) => group.id)).toEqual(["B0", "B1", "B2", "B3", "B4", "B5"]);
    expect(report.groupsNA).toEqual(["B6"]);
    expect(report.isolatedEnvPlan.perRun).toBe(true);
    expect(report.config.maxCostUsd).toBe(0.25);
    expect(report.deferredReason).toContain("fora do escopo");
    expect(JSON.stringify(report)).not.toContain(tmpdir());
    expect(JSON.stringify(report)).not.toContain("~/.memd");
    expect(existsSync(LIVE_RESULT_PATH)).toBe(false);
  });

  test("subconjunto de grupos B0–B5 válido continua determinístico e positivo", () => {
    const report = runA15Live({ groups: ["B0", "B4"], tasks: ["E001"] });
    expect(report.ok).toBe(true);
    expect(report.groups.map((group) => group.id)).toEqual(["B0", "B4"]);
    expect(report.plannedRuns.smoke).toBeGreaterThan(0);
    expect(report.plannedRuns.exploratory).toBeGreaterThan(0);
    expect(report.plannedRuns.decision).toBeGreaterThan(0);
    expect(report.summary.ok).toBe(true);
  });

  test("decideBudgetAbort: dentro do teto não aborta; projeção acima do teto aborta", () => {
    const inside = decideBudgetAbort({
      spentUsd: 0.1,
      maxCostUsd: 1,
      reservePerRunUsd: 0.05,
      nextRunEstimateUsd: 0.01,
    });
    expect(inside.abort).toBe(false);
    expect(inside.projectedUsd).toBe(0.16);

    const byProjected = decideBudgetAbort({
      spentUsd: 0.95,
      maxCostUsd: 1,
      reservePerRunUsd: 0.05,
      nextRunEstimateUsd: 0.02,
    });
    expect(byProjected.abort).toBe(true);
    expect(byProjected.reason).toBe("spent_plus_reserve_plus_next_exceeds_max_cost");

    const byReserve = decideBudgetAbort({
      spentUsd: 0.96,
      maxCostUsd: 1,
      reservePerRunUsd: 0.05,
      nextRunEstimateUsd: 0.01,
    });
    expect(byReserve.abort).toBe(true);
    expect(byReserve.reason).toBe("spent_plus_reserve_exceeds_max_cost");

    const withoutNext = decideBudgetAbort({
      spentUsd: 0.5,
      maxCostUsd: 1,
      reservePerRunUsd: 0.05,
    });
    expect(withoutNext.abort).toBe(false);
  });

  test("decideBudgetAbort: bordas de teto 0/negativo/inválido e entradas inválidas nunca geram negativos", () => {
    // Teto 0 com custo projetado > 0 aborta.
    const zeroWithCost = decideBudgetAbort({
      spentUsd: 0,
      maxCostUsd: 0,
      reservePerRunUsd: 0.05,
      nextRunEstimateUsd: 0.01,
    });
    expect(zeroWithCost.abort).toBe(true);
    expect(zeroWithCost.projectedUsd).toBeGreaterThanOrEqual(0);
    expect(zeroWithCost.remainingUsd).toBe(0);

    // Teto 0 com tudo zero não aborta (custos gratuitos).
    const zeroFree = decideBudgetAbort({
      spentUsd: 0,
      maxCostUsd: 0,
      reservePerRunUsd: 0,
      nextRunEstimateUsd: 0,
    });
    expect(zeroFree.abort).toBe(false);
    expect(zeroFree.projectedUsd).toBe(0);

    // Teto negativo/inválido aborta.
    for (const maxCostUsd of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const invalid = decideBudgetAbort({
        spentUsd: 0,
        maxCostUsd,
        reservePerRunUsd: 0.05,
        nextRunEstimateUsd: 0.01,
      });
      expect(invalid.abort).toBe(true);
      expect(invalid.reason).toBe("invalid_max_cost_usd");
      expect(invalid.projectedUsd).toBeGreaterThanOrEqual(0);
      expect(invalid.remainingUsd).not.toBeNull();
      expect(invalid.remainingUsd!).toBeGreaterThanOrEqual(0);
    }

    // Entradas negativas/não finitas são saneadas para 0.
    const sanitized = decideBudgetAbort({
      spentUsd: -5,
      maxCostUsd: 1,
      reservePerRunUsd: -1,
      nextRunEstimateUsd: Number.NaN,
    });
    expect(sanitized.abort).toBe(false);
    expect(sanitized.projectedUsd).toBe(0);
    expect(sanitized.remainingUsd).toBe(1);
  });

  test("buildIsolationPlan gera plano por run com diretórios próprios e sem estado global", () => {
    const plan = buildIsolationPlan();
    expect(plan.perRun).toBe(true);
    expect(plan.uniquePerRun).toBe(true);
    expect(plan.cleanupAfterRun).toBe(true);
    expect(plan.inheritsUserGlobalState).toBe(false);
    expect(plan.touchesUserHome).toBe(false);
    expect(JSON.stringify(plan)).not.toContain("~/.memd");

    const withRuns = buildIsolationPlan({
      rootPattern: "<A15_RUN_ROOT>/<runId>",
      runIds: ["smoke-01", "smoke-02"],
    });
    expect(withRuns.runs).toHaveLength(2);
    expect(withRuns.runs![0]!.env.MEMD_HOME).toBe("<A15_RUN_ROOT>/smoke-01/memd");
    expect(withRuns.runs![1]!.env.MEMD_HOME).toBe("<A15_RUN_ROOT>/smoke-02/memd");
    expect(withRuns.runs![0]!.env.MEMD_HOME).not.toBe(withRuns.runs![1]!.env.MEMD_HOME);
    expect(withRuns.runs![0]!.dbPath).toContain("smoke-01");
    expect(withRuns.runs![0]!.projectDir).toContain("smoke-01");
  });
});

describe("A15 — E5: CLI do runner live (sem rede)", () => {
  test("--json sem flags imprime somente JSON dry-run em stdout e exit 0", () => {
    const child = spawnSync(process.execPath, [join(REPO_ROOT, "bench/a15-live.ts"), "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(child.status).toBe(0);
    const parsed = JSON.parse(child.stdout) as ReturnType<typeof runA15Live>;
    expect(parsed.benchmark).toBe("a15-live");
    expect(parsed.live).toBe(false);
    expect(parsed.executed).toBe(false);
    expect(parsed.authorizationRequired).toBe(true);
    expect(parsed.llm).toBe(false);
    expect(parsed.deterministic).toBe(true);
    expect(parsed.summary.ok).toBe(true);
    expect(parsed.groupsNA).toContain("B6");
    expect(child.stderr).toBe("");
  });

  test("--groups=B6 --json recusa com exit 1 e JSON de erro citando B6", () => {
    const child = spawnSync(
      process.execPath,
      [join(REPO_ROOT, "bench/a15-live.ts"), "--json", "--groups=B0,B6"],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 },
    );
    expect(child.status).toBe(1);
    const parsed = JSON.parse(child.stdout) as ReturnType<typeof runA15Live>;
    expect(parsed.ok).toBe(false);
    expect(parsed.status).toBe("refused");
    expect(parsed.code).toBe("b6_not_feasible");
    expect(parsed.error).toContain("B6");
    expect(parsed.executed).toBe(false);
  });

  test("--live pago sem --max-cost-usd e sem --authorized recusa com exit 1", () => {
    const noCap = spawnSync(
      process.execPath,
      [join(REPO_ROOT, "bench/a15-live.ts"), "--live", "--authorized", "--json"],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 },
    );
    expect(noCap.status).toBe(1);
    const parsedNoCap = JSON.parse(noCap.stdout) as ReturnType<typeof runA15Live>;
    expect(parsedNoCap.code).toBe("max_cost_usd_required");
    expect(parsedNoCap.executed).toBe(false);

    const noAuth = spawnSync(
      process.execPath,
      [join(REPO_ROOT, "bench/a15-live.ts"), "--live", "--max-cost-usd=0.25", "--json"],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 },
    );
    expect(noAuth.status).toBe(1);
    const parsedNoAuth = JSON.parse(noAuth.stdout) as ReturnType<typeof runA15Live>;
    expect(parsedNoAuth.code).toBe("authorization_required");
    expect(parsedNoAuth.executed).toBe(false);
  });

  test("--live autorizado com teto válido retorna ready_not_executed sem criar relatório versionado", () => {
    const existedBefore = existsSync(LIVE_RESULT_PATH);
    const child = spawnSync(
      process.execPath,
      [
        join(REPO_ROOT, "bench/a15-live.ts"),
        "--live",
        "--authorized",
        "--model=deepseek/deepseek-flash",
        "--max-cost-usd=0.25",
        "--json",
      ],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 },
    );
    expect(child.status).toBe(0);
    const parsed = JSON.parse(child.stdout) as ReturnType<typeof runA15Live>;
    expect(parsed.live).toBe(true);
    expect(parsed.executed).toBe(false);
    expect(parsed.status).toBe("ready_not_executed");
    expect(parsed.authorizationRequired).toBe(false);
    expect(parsed.summary.ok).toBe(true);
    expect(existsSync(LIVE_RESULT_PATH)).toBe(existedBefore);
  });

  test("--out-report explícito escreve relatório no caminho indicado (diretório criado)", () => {
    const dir = mkdtempSync(join(tmpdir(), "a15-live-report-"));
    try {
      const out = join(dir, "nested", "report.json");
      const child = spawnSync(
        process.execPath,
        [join(REPO_ROOT, "bench/a15-live.ts"), "--json", `--out-report=${out}`],
        { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 },
      );
      expect(child.status).toBe(0);
      expect(existsSync(out)).toBe(true);
      const written = JSON.parse(readFileSync(out, "utf8")) as ReturnType<typeof runA15Live>;
      expect(written.benchmark).toBe("a15-live");
      expect(written.live).toBe(false);
      expect(written.summary.ok).toBe(true);
      expect(JSON.stringify(written)).not.toContain(tmpdir());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
