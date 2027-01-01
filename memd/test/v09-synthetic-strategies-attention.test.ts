import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { sha256 } from "../src/util.ts";
import {
  SYNTHETIC_SA_BENCHMARK,
  SYNTHETIC_SA_LIMITS,
  SYNTHETIC_SA_NOW_MS,
  SYNTHETIC_SA_PROTOCOL_VERSION,
  SYNTHETIC_SA_SCENARIOS,
  SYNTHETIC_SA_SEED,
  SYNTHETIC_SA_VERSION,
  compareGate,
  computeSyntheticMetrics,
  evaluateScenario,
  runSyntheticStrategiesAttentionBench,
  type GateOp,
  type GateResult,
  type ObservedValues,
  type ScenarioResult,
  type SyntheticScenarioDefinition,
  type SyntheticStrategiesAttentionReport,
} from "../src/cognition/synthetic-strategies-attention.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const HEX64 = /^[0-9a-f]{64}$/;
const ALLOWED_OPS: GateOp[] = [">=", "<=", "==", "!=", ">", "<"];

let cachedReport: SyntheticStrategiesAttentionReport | undefined;
function report(): SyntheticStrategiesAttentionReport {
  if (!cachedReport) cachedReport = runSyntheticStrategiesAttentionBench();
  return cachedReport;
}

function scenarioReport(id: string): ScenarioResult {
  const found = report().scenarios.find((item) => item.id === id);
  if (!found) throw new Error(`cenário ausente: ${id}`);
  return found;
}

function scenarioDefinition(id: string): SyntheticScenarioDefinition {
  const found = SYNTHETIC_SA_SCENARIOS.find((item) => item.id === id);
  if (!found) throw new Error(`definição ausente: ${id}`);
  return found;
}

describe("E14 matriz pré-registrada de cenários sintéticos", () => {
  test("declara cenários de atenção e estratégias com objetivo, invariantes e gates determinísticos", () => {
    expect(SYNTHETIC_SA_SCENARIOS.length).toBeGreaterThanOrEqual(8);
    const ids = SYNTHETIC_SA_SCENARIOS.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);

    const attention = SYNTHETIC_SA_SCENARIOS.filter((item) => item.domain === "attention");
    const strategies = SYNTHETIC_SA_SCENARIOS.filter((item) => item.domain === "strategies");
    expect(attention.length).toBeGreaterThanOrEqual(5);
    expect(strategies.length).toBeGreaterThanOrEqual(5);

    // Cobertura pré-registrada dos invariantes obrigatórios.
    for (const id of [
      "attention-focus-priority-unblock",
      "attention-stale-snapshot-not-current",
      "attention-hysteresis-switch-cost",
      "attention-exploration-budget",
      "attention-suspend-resume-continuity",
      "strategies-candidate-not-validated",
      "strategies-multi-project-validation",
      "strategies-harmful-retired",
      "strategies-recommended-only-no-credit",
      "strategies-isolation-role-scope",
    ]) {
      expect(ids).toContain(id);
    }

    for (const scenario of SYNTHETIC_SA_SCENARIOS) {
      expect(scenario.title.length).toBeGreaterThan(3);
      expect(scenario.objective.length).toBeGreaterThan(10);
      expect(scenario.input.length).toBeGreaterThan(10);
      expect(scenario.invariants.length).toBeGreaterThanOrEqual(1);
      expect(scenario.gates.length).toBeGreaterThanOrEqual(4);
      const gateNames = scenario.gates.map((gate) => gate.name);
      expect(new Set(gateNames).size).toBe(gateNames.length);
      for (const gate of scenario.gates) {
        expect(ALLOWED_OPS).toContain(gate.op);
        expect(["string", "number", "boolean"]).toContain(typeof gate.threshold);
        expect(gate.description.length).toBeGreaterThan(5);
      }
    }
  });

  test("executa todos os cenários verdes com métricas, hash e rótulos de limite coerentes", () => {
    const r = report();
    expect(r.schema).toBe(1);
    expect(r.benchmark).toBe(SYNTHETIC_SA_BENCHMARK);
    expect(r.version).toBe(SYNTHETIC_SA_VERSION);
    expect(r.protocolVersion).toBe(SYNTHETIC_SA_PROTOCOL_VERSION);
    expect(r.syntheticData).toBe(true);
    expect(r.simulated).toBe(true);
    expect(r.noCognitiveGainClaim).toBe(true);
    expect(r.evidence).toBe(false);
    expect(r.offline).toBe(true);
    expect(r.llmCalls).toBe(0);
    expect(r.networkCalls).toBe(0);
    expect(r.nowMs).toBe(SYNTHETIC_SA_NOW_MS);
    expect(r.seed).toBe(SYNTHETIC_SA_SEED);
    expect(r.passed).toBe(true);
    expect(r.reproducible).toBe(true);
    expect(r.hash).toMatch(HEX64);
    expect(r.manifest).toBe(`${SYNTHETIC_SA_BENCHMARK}@${SYNTHETIC_SA_VERSION}:${r.hash}`);
    expect(r.limits).toEqual([...SYNTHETIC_SA_LIMITS]);
    expect(r.limits.length).toBeGreaterThanOrEqual(5);
    const limitsText = r.limits.join(" ");
    expect(limitsText).toContain("ganho cognitivo");
    expect(limitsText).toContain("LLM");
    expect(limitsText).toContain("~/.memd");
    expect(r.methodology.evaluatedModules).toContain("memd/src/core/attention.ts");
    expect(r.methodology.evaluatedModules).toContain("memd/src/core/strategies.ts");

    // Cenários e gates: todos executados, todos verdes.
    expect(r.scenarios.length).toBe(SYNTHETIC_SA_SCENARIOS.length);
    for (const scenario of r.scenarios) {
      expect(scenario.passed).toBe(true);
      expect(scenario.gates.length).toBeGreaterThanOrEqual(4);
      expect(scenario.gates.every((gate) => gate.passed)).toBe(true);
      expect(scenario.justification).toContain("não comprova ganho cognitivo");
      const keys = Object.keys(scenario.observed);
      expect(keys).toEqual([...keys].sort());
    }

    // Gates globais e agregação de métricas.
    const scenarioGates = r.scenarios.flatMap((scenario) => scenario.gates);
    expect(r.gates.length).toBe(scenarioGates.length + 12);
    expect(r.gates.every((gate) => gate.passed)).toBe(true);
    expect(r.metrics.scenarioCount).toBe(r.scenarios.length);
    expect(r.metrics.attentionScenarios).toBe(5);
    expect(r.metrics.strategiesScenarios).toBe(5);
    expect(r.metrics.scenariosPassed).toBe(r.scenarios.length);
    expect(r.metrics.scenariosFailed).toBe(0);
    expect(r.metrics.scenarioGatesTotal).toBe(scenarioGates.length);
    expect(r.metrics.scenarioGatesPassed).toBe(scenarioGates.length);
    expect(r.metrics.scenarioGatesFailed).toBe(0);
    expect(r.metrics.scenarioGatePassRate).toBe(1);
    expect(r.metrics.attentionScenarioGatesPassed + r.metrics.strategiesScenarioGatesPassed).toBe(
      r.metrics.scenarioGatesPassed,
    );
    expect(r.metrics.gatesTotal).toBe(r.gates.length);
    expect(r.metrics.gatesPassed).toBe(r.gates.length);
    expect(r.metrics.gatesFailed).toBe(0);
    expect(r.metrics.gatePassRate).toBe(1);
    expect(r.metrics.attentionWeightsUnchanged).toBe(true);
    expect(r.metrics.neuralDisabled).toBe(true);
    expect(r.metrics.rlDisabled).toBe(true);
    expect(r.metrics.llmCalls).toBe(0);
    expect(r.metrics.networkCalls).toBe(0);

    // Hash recomputável sobre o core (sem hash/manifest/reproducible).
    const { hash, manifest, reproducible, ...core } = r;
    expect(sha256(JSON.stringify(core))).toBe(hash);
    expect(manifest).toContain(hash);
    expect(reproducible).toBe(true);

    // Sem caminhos temporários, IDs aleatórios, segredos ou flags de prova real.
    const serialized = JSON.stringify(r);
    expect(serialized).not.toContain(tmpdir());
    expect(serialized).not.toContain(homedir());
    expect(serialized).not.toContain("prj_e14");
    expect(serialized).not.toContain("ses_e14");
    expect(serialized).not.toContain("strat_");
    expect(serialized).not.toContain("step:");
    expect(serialized).not.toMatch(/sk-[A-Za-z0-9_-]{16,}/);
    expect(serialized).not.toMatch(/Bearer\s+[A-Za-z0-9._-]{10,}/i);
    expect(serialized).not.toContain("ganho cognitivo demonstrado");
  });

  test("pesos de atenção permanecem os defaults após toda a matriz", () => {
    report();
    const defaults = defaultConfig();
    expect(defaults.attention.weights.importance).toBe(1);
    expect(defaults.attention.weights.unblock).toBe(0.8);
    expect(defaults.attention.weights.switchCost).toBe(-0.7);
    expect(defaults.attention.weights.neural).toBe(0);
    expect(defaults.attention.neural.enabled).toBe(false);
    expect(defaults.attention.neural.rl.enabled).toBe(false);
  });
});

describe("E14 avaliação — métricas e detecção de violação", () => {
  test("compareGate cobre operadores numéricos, booleanos e strings", () => {
    expect(compareGate(3, ">=", 3)).toBe(true);
    expect(compareGate(2, ">=", 3)).toBe(false);
    expect(compareGate(2, "<=", 3)).toBe(true);
    expect(compareGate(3, "==", 3)).toBe(true);
    expect(compareGate(3, "!=", 3)).toBe(false);
    expect(compareGate(4, ">", 3)).toBe(true);
    expect(compareGate(2, "<", 3)).toBe(true);
    expect(compareGate(true, "==", true)).toBe(true);
    expect(compareGate(false, "==", true)).toBe(false);
    expect(compareGate("desatualizado", "==", "desatualizado")).toBe(true);
    expect(compareGate("atual", "==", "desatualizado")).toBe(false);
    expect(compareGate(null, "==", true)).toBe(false);
    expect(compareGate("3", ">=", 3)).toBe(false);
  });

  test("avaliador puro: cenário verde passa; expectativa alterada/observado divergente falha sem tocar produção", () => {
    const definition = scenarioDefinition("attention-focus-priority-unblock");
    const greenObserved: ObservedValues = {
      selected_expected_candidate: true,
      state_focus: true,
      selected_executable: true,
      selected_reason_unblock: true,
      blocked_candidate_present: true,
      blocked_candidate_not_executable: true,
      candidate_window_respected: true,
      candidates_count: 4,
    };
    const green = evaluateScenario(definition, greenObserved);
    expect(green.passed).toBe(true);
    expect(green.gates).toHaveLength(definition.gates.length);
    expect(green.gates.every((gate) => gate.passed)).toBe(true);
    expect(green.justification).toContain("não comprova ganho cognitivo");

    // Expectativa alterada no pre-registro: o mesmo observado deve falhar.
    const alteredDefinition: SyntheticScenarioDefinition = {
      ...definition,
      gates: definition.gates.map((gate) =>
        gate.name === "state_focus" ? { ...gate, threshold: false } : gate,
      ),
    };
    const altered = evaluateScenario(alteredDefinition, greenObserved);
    expect(altered.passed).toBe(false);
    const failed = altered.gates.filter((gate) => !gate.passed);
    expect(failed.map((gate) => gate.name)).toEqual(["state_focus"]);
    expect(altered.justification).toContain("state_focus");

    // Observado divergente também falha e aponta o gate correspondente.
    const broken = evaluateScenario(definition, {
      ...greenObserved,
      selected_expected_candidate: false,
    });
    expect(broken.passed).toBe(false);
    expect(broken.gates.find((gate) => gate.name === "selected_expected_candidate")?.passed).toBe(false);
    expect(broken.justification).toContain("selected_expected_candidate");

    // Observado ausente vira actual=null e falha de forma explícita.
    const missingObserved: ObservedValues = { ...greenObserved };
    delete missingObserved.candidates_count;
    const missing = evaluateScenario(definition, missingObserved);
    expect(missing.passed).toBe(false);
    const missingGate = missing.gates.find((gate) => gate.name === "candidates_count");
    expect(missingGate?.actual).toBeNull();
    expect(missingGate?.passed).toBe(false);

    // A avaliação pura não altera configuração/pesos de produção.
    const weightsBefore = JSON.stringify(defaultConfig().attention.weights);
    evaluateScenario(alteredDefinition, greenObserved);
    expect(JSON.stringify(defaultConfig().attention.weights)).toBe(weightsBefore);
  });

  test("computeSyntheticMetrics agrega corretamente cenários/gates verdes e violados", () => {
    const definition = scenarioDefinition("attention-exploration-budget");
    const greenObserved: ObservedValues = {
      budget: 2,
      successful_explores: 2,
      denied_error: "orcamento_exploracao_excedido",
      count_after_denied: 2,
      explore_decisions: 2,
      select_resets_count: true,
    };
    const green = evaluateScenario(definition, greenObserved);
    const violated = evaluateScenario(definition, { ...greenObserved, successful_explores: 1 });
    expect(green.passed).toBe(true);
    expect(violated.passed).toBe(false);

    const globalOk: GateResult = {
      scenario: "global",
      name: "ok",
      op: "==",
      threshold: true,
      actual: true,
      passed: true,
      description: "gate global verde",
    };
    const metricsAll = computeSyntheticMetrics([green], [globalOk], {
      attentionWeightsUnchanged: true,
      neuralDisabled: true,
      rlDisabled: true,
    });
    expect(metricsAll.scenarioCount).toBe(1);
    expect(metricsAll.attentionScenarios).toBe(1);
    expect(metricsAll.strategiesScenarios).toBe(0);
    expect(metricsAll.scenariosPassed).toBe(1);
    expect(metricsAll.scenariosFailed).toBe(0);
    expect(metricsAll.scenarioGatesTotal).toBe(definition.gates.length);
    expect(metricsAll.scenarioGatesPassed).toBe(definition.gates.length);
    expect(metricsAll.scenarioGatePassRate).toBe(1);
    expect(metricsAll.gatesTotal).toBe(definition.gates.length + 1);
    expect(metricsAll.gatesPassed).toBe(metricsAll.gatesTotal);
    expect(metricsAll.gatePassRate).toBe(1);

    const metricsMixed = computeSyntheticMetrics([green, violated], [globalOk], {
      attentionWeightsUnchanged: false,
      neuralDisabled: true,
      rlDisabled: false,
    });
    expect(metricsMixed.scenarioCount).toBe(2);
    expect(metricsMixed.scenariosPassed).toBe(1);
    expect(metricsMixed.scenariosFailed).toBe(1);
    expect(metricsMixed.scenarioGatesTotal).toBe(definition.gates.length * 2);
    expect(metricsMixed.scenarioGatesFailed).toBe(1);
    expect(metricsMixed.scenarioGatesPassed).toBe(definition.gates.length * 2 - 1);
    expect(metricsMixed.scenarioGatePassRate).toBeLessThan(1);
    expect(metricsMixed.gatesFailed).toBe(1);
    expect(metricsMixed.gatePassRate).toBeLessThan(1);
    expect(metricsMixed.attentionWeightsUnchanged).toBe(false);
    expect(metricsMixed.neuralDisabled).toBe(true);
    expect(metricsMixed.rlDisabled).toBe(false);
    expect(metricsMixed.llmCalls).toBe(0);
    expect(metricsMixed.networkCalls).toBe(0);

    const empty = computeSyntheticMetrics([], [], {
      attentionWeightsUnchanged: true,
      neuralDisabled: true,
      rlDisabled: true,
    });
    expect(empty.scenarioGatePassRate).toBe(0);
    expect(empty.gatePassRate).toBe(0);
  });
});

describe("E14 atenção — invariantes observados nos cenários sintéticos", () => {
  test("seleção por prioridade/desbloqueio escolhe o candidato esperado e não o bloqueado", () => {
    const scenario = scenarioReport("attention-focus-priority-unblock");
    expect(scenario.domain).toBe("attention");
    expect(scenario.observed.selected_expected_candidate).toBe(true);
    expect(scenario.observed.state_focus).toBe(true);
    expect(scenario.observed.selected_executable).toBe(true);
    expect(scenario.observed.selected_reason_unblock).toBe(true);
    expect(scenario.observed.blocked_candidate_present).toBe(true);
    expect(scenario.observed.blocked_candidate_not_executable).toBe(true);
    expect(scenario.observed.candidate_window_respected).toBe(true);
    expect(Number(scenario.observed.candidates_count)).toBeGreaterThanOrEqual(2);
  });

  test("snapshot stale não é tratado como atual nem retomado silenciosamente", () => {
    const scenario = scenarioReport("attention-stale-snapshot-not-current");
    expect(scenario.observed.resume_ok).toBe(true);
    expect(scenario.observed.stale).toBe(true);
    expect(scenario.observed.freshness).toBe("desatualizado");
    expect(scenario.observed.snapshot_freshness).toBe("desatualizado");
    expect(scenario.observed.snapshot_stale_flag).toBe(true);
    expect(scenario.observed.resume_meta_stale).toBe(true);
    expect(scenario.observed.resume_reason_mentions_change).toBe(true);
    expect(scenario.observed.not_treated_as_current).toBe(true);
  });

  test("histerese/custo de troca e orçamento de exploração são respeitados", () => {
    const hysteresis = scenarioReport("attention-hysteresis-switch-cost");
    expect(hysteresis.observed.first_focus_main).toBe(true);
    expect(hysteresis.observed.hysteresis_keeps_active).toBe(true);
    expect(hysteresis.observed.switch_without_checkpoint_error).toBe("checkpoint_obrigatorio");
    expect(hysteresis.observed.force_with_checkpoint_ok).toBe(true);
    expect(hysteresis.observed.switch_recorded).toBe(true);
    expect(hysteresis.observed.old_focus_snapshot_saved).toBe(true);
    expect(hysteresis.observed.switch_cost_positive).toBe(true);

    const exploration = scenarioReport("attention-exploration-budget");
    expect(exploration.observed.budget).toBe(2);
    expect(exploration.observed.successful_explores).toBe(2);
    expect(exploration.observed.denied_error).toBe("orcamento_exploracao_excedido");
    expect(exploration.observed.count_after_denied).toBe(2);
    expect(exploration.observed.explore_decisions).toBe(2);
    expect(exploration.observed.select_resets_count).toBe(true);
  });

  test("estagnação leva a suspender com checkpoint e retomada preserva continuidade", () => {
    const scenario = scenarioReport("attention-suspend-resume-continuity");
    expect(scenario.observed.first_reassess_continue).toBe(true);
    expect(scenario.observed.stagnation_decision).toBe("reconsider");
    expect(scenario.observed.stagnation_state).toBe("REASSESS");
    expect(scenario.observed.suspend_ok).toBe(true);
    expect(scenario.observed.suspend_state).toBe("SUSPEND");
    expect(scenario.observed.checkpoint_persisted).toBe(true);
    expect(scenario.observed.attempts_preserved_on_suspend).toBe(true);
    expect(scenario.observed.resume_ok).toBe(true);
    expect(scenario.observed.resume_focus_same_work).toBe(true);
    expect(scenario.observed.resume_state_focus).toBe(true);
    expect(scenario.observed.continuity_preserved).toBe(true);
    expect(scenario.observed.attempts_after_resume).toBe(1);
    expect(scenario.observed.snapshot_retomado).toBe(true);
  });
});

describe("E14 estratégias — invariantes observados nos cenários sintéticos", () => {
  test("candidata não é validada/recomendada/injetada e declaração não credita", () => {
    const scenario = scenarioReport("strategies-candidate-not-validated");
    expect(scenario.domain).toBe("strategies");
    expect(scenario.observed.initial_status).toBe("candidata");
    expect(scenario.observed.status_after_one_measure).toBe("candidata");
    expect(scenario.observed.helpful_after_one_measure).toBe(1);
    expect(scenario.observed.distinct_after_one_measure).toBe(1);
    expect(scenario.observed.recommended_while_candidate).toBe(0);
    expect(scenario.observed.injected_while_candidate).toBe(false);
    expect(scenario.observed.declared_application_no_credit).toBe(true);
    expect(scenario.observed.declared_application_no_app_row).toBe(true);
  });

  test("evidência medida multi-projeto valida e habilita recomendação/injeção em outro projeto", () => {
    const scenario = scenarioReport("strategies-multi-project-validation");
    expect(scenario.observed.status_after_first).toBe("candidata");
    expect(scenario.observed.status_after_second).toBe("validada");
    expect(scenario.observed.helpful).toBe(2);
    expect(scenario.observed.harmful).toBe(0);
    expect(scenario.observed.distinct_projects).toBe(2);
    expect(scenario.observed.confidence_positive).toBe(true);
    expect(scenario.observed.recommended_in_other_project).toBe(true);
    expect(scenario.observed.injected_in_other_project).toBe(true);
    expect(scenario.observed.ledger_validated_events).toBe(1);
  });

  test("estratégia prejudicial é aposentada, removida e rejeitada após retirada", () => {
    const scenario = scenarioReport("strategies-harmful-retired");
    expect(scenario.observed.status_before).toBe("candidata");
    expect(scenario.observed.harmful).toBe(3);
    expect(scenario.observed.helpful).toBe(1);
    expect(scenario.observed.recommended_before).toBe(false);
    expect(scenario.observed.retire_ok).toBe(true);
    expect(scenario.observed.status_after).toBe("aposentada");
    expect(scenario.observed.listed_after).toBe(false);
    expect(scenario.observed.recommended_after).toBe(false);
    expect(scenario.observed.apply_after_retire_error).toBe("estrategia_aposentada");
    expect(scenario.observed.row_preserved).toBe(true);
    expect(scenario.observed.ledger_retired).toBe(true);
    expect(scenario.observed.ledger_validated).toBe(false);
  });

  test("recomendação/declaração sem crédito; apenas aplicação explícita credita e audita tracking", () => {
    const scenario = scenarioReport("strategies-recommended-only-no-credit");
    expect(scenario.observed.recommended_tracking_set).toBe(true);
    expect(scenario.observed.recommended_only_no_credit).toBe(true);
    expect(scenario.observed.recommended_only_no_app_rows).toBe(true);
    expect(scenario.observed.declared_application_no_credit).toBe(true);
    expect(scenario.observed.declared_application_no_app_rows).toBe(true);
    expect(scenario.observed.explicit_applied_credits).toBe(true);
    expect(scenario.observed.explicit_applied_tracking_verified).toBe(true);
  });

  test("isolamento por papel e escopo de projeto; global exige confirmação", () => {
    const scenario = scenarioReport("strategies-isolation-role-scope");
    expect(scenario.observed.builder_recs_include_builder).toBe(true);
    expect(scenario.observed.builder_recs_include_project_scoped).toBe(true);
    expect(scenario.observed.builder_recs_exclude_planner).toBe(true);
    expect(scenario.observed.project_b_recs_include_builder).toBe(true);
    expect(scenario.observed.project_b_recs_exclude_project_scoped).toBe(true);
    expect(scenario.observed.planner_recs_include_planner).toBe(true);
    expect(scenario.observed.planner_recs_exclude_builder).toBe(true);
    expect(scenario.observed.builder_list_excludes_planner).toBe(true);
    expect(scenario.observed.global_create_requires_confirm).toBe(true);
    expect(scenario.observed.global_validate_requires_confirm).toBe(true);
  });
});

describe("E14 determinismo, CLI offline e uso de dados sintéticos", () => {
  test("duas execuções completas produzem mesmo hash/manifesto/saída", () => {
    const first = runSyntheticStrategiesAttentionBench();
    const second = runSyntheticStrategiesAttentionBench();
    expect(first.passed).toBe(true);
    expect(second.passed).toBe(true);
    expect(first.reproducible).toBe(true);
    expect(second.reproducible).toBe(true);
    expect(second.hash).toBe(first.hash);
    expect(second.manifest).toBe(first.manifest);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  test("CLI --json sai 0, é idêntico byte a byte em duas execuções e não toca ~/.memd/temp", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "memoria-e14-home-"));
    try {
      const runCli = () =>
        spawnSync(process.execPath, ["bench/synthetic-strategies-attention.ts", "--json"], {
          cwd: REPO_ROOT,
          env: { ...process.env, BUN_BE_BUN: "1", MEMD_HOME: fakeHome },
          encoding: "utf8",
          timeout: 120_000,
          maxBuffer: 16 * 1024 * 1024,
        });
      const firstRun = runCli();
      const secondRun = runCli();
      expect(firstRun.status, `stderr: ${firstRun.stderr}`).toBe(0);
      expect(secondRun.status, `stderr: ${secondRun.stderr}`).toBe(0);
      expect(firstRun.signal).toBeNull();
      expect(firstRun.stdout.length).toBeGreaterThan(1000);
      // Byte a byte idêntico entre duas invocações CLI --json.
      expect(secondRun.stdout).toBe(firstRun.stdout);
      const parsed = JSON.parse(firstRun.stdout) as SyntheticStrategiesAttentionReport;
      const direct = report();
      expect(parsed.hash).toBe(direct.hash);
      expect(parsed.manifest).toBe(direct.manifest);
      expect(parsed.passed).toBe(true);
      expect(parsed.reproducible).toBe(true);
      expect(parsed.offline).toBe(true);
      expect(parsed.llmCalls).toBe(0);
      expect(parsed.networkCalls).toBe(0);
      expect(JSON.stringify(parsed)).toBe(JSON.stringify(direct));
      // Sem caminhos temporários/home real e sem escrever no MEMD_HOME alternativo.
      expect(firstRun.stdout).not.toContain(tmpdir());
      expect(firstRun.stdout).not.toContain(homedir());
      expect(readdirSync(fakeHome)).toEqual([]);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test("saída declara limites e não contém alegação de ganho cognitivo real", () => {
    const r = report();
    expect(r.noCognitiveGainClaim).toBe(true);
    expect(r.simulated).toBe(true);
    expect(r.syntheticData).toBe(true);
    expect(r.evidence).toBe(false);
    expect(r.limits.join(" ")).toContain("não comprova");
    expect(r.limits.join(" ")).toContain("Não mede ganho cognitivo");
    expect(r.methodology.note).toContain("NÃO prova melhoria em produção/LLM real");
    for (const scenario of r.scenarios) {
      expect(scenario.justification).not.toContain("ganho cognitivo comprovado");
      expect(scenario.justification).not.toContain("melhoria comprovada");
    }
  });
});
