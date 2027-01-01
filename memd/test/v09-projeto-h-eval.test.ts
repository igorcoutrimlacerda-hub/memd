import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  EVAL_NOW_MS,
  EVAL_SCENARIOS,
  PROJETO_H_EVAL_VERSION,
  dbSnapshot,
  resolveEvidenceRef,
  runProjetoHEval,
  type ProjetoHEvalReport,
} from "../src/cognition/projeto-h-eval.ts";
import { Store } from "../src/db.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");

function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

describe("E12 avaliação Projeto H — cenários sintéticos e ground truth", () => {
  test("há ao menos 6 cenários comparáveis com verdade-funda, justificativa e cobertura obrigatória", () => {
    expect(EVAL_SCENARIOS.length).toBeGreaterThanOrEqual(6);
    const ids = EVAL_SCENARIOS.map((scenario) => scenario.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const required of [
      "stagnation_real",
      "repetition_thrash",
      "scope_deviation",
      "resource_pressure",
      "healthy_verified_control",
      "self_declaration_only",
    ]) {
      expect(ids).toContain(required);
    }
    for (const scenario of EVAL_SCENARIOS) {
      expect(scenario.title.length).toBeGreaterThan(0);
      expect(scenario.description.length).toBeGreaterThan(0);
      expect(scenario.rationale.length).toBeGreaterThan(0);
      expect(scenario.positive).toBe(scenario.expectedAlerts.length > 0);
      for (const expected of scenario.expectedAlerts) {
        expect(expected.kind.length).toBeGreaterThan(0);
        expect(expected.rationale.length).toBeGreaterThan(0);
        expect(expected.simulatedImpact.tokensSaved).toBeGreaterThanOrEqual(0);
        expect(expected.simulatedImpact.attemptsAvoided).toBeGreaterThanOrEqual(0);
        expect(expected.simulatedImpact.minutesSaved).toBeGreaterThanOrEqual(0);
        expect(expected.simulatedImpact.reworkReduced).toBeGreaterThanOrEqual(0);
      }
    }
    // cenários negativos (controle) existem e declaram ground truth vazio
    const negatives = EVAL_SCENARIOS.filter((scenario) => !scenario.positive);
    expect(negatives.length).toBeGreaterThanOrEqual(2);
    for (const scenario of negatives) expect(scenario.expectedAlerts).toEqual([]);
  });

  test("ground truth e observado são registrados por cenário, com classificação coerente", () => {
    const report = runProjetoHEval();
    expect(report.scenarios).toHaveLength(EVAL_SCENARIOS.length);
    for (const scenario of report.scenarios) {
      const expectedKinds = sortedUnique(
        scenario.expectedAlerts.map((expected) => expected.kind),
      );
      expect(scenario.expectedKinds).toEqual(expectedKinds);
      expect(scenario.observedKinds).toEqual(sortedUnique(scenario.observedKinds));
      // baseline não emite alertas
      expect(scenario.baseline.emittedKinds).toEqual([]);
      expect(scenario.baseline.classification.tp).toEqual([]);
      expect(scenario.baseline.classification.fp).toEqual([]);
      expect(scenario.baseline.classification.fn).toEqual(expectedKinds);
      // classificação supervisionada decorre de esperado × observado
      expect(scenario.classification.tp).toEqual(
        expectedKinds.filter((kind) => scenario.observedKinds.includes(kind)),
      );
      expect(scenario.classification.fn).toEqual(
        expectedKinds.filter((kind) => !scenario.observedKinds.includes(kind)),
      );
      expect(scenario.classification.fp).toEqual(
        scenario.observedKinds.filter((kind) => !expectedKinds.includes(kind)),
      );
      expect(scenario.classification.tn).toBe(!scenario.positive && scenario.observedKinds.length === 0);
      // alertas emitidos carregam kind/id/refs
      expect(scenario.alerts.length).toBeGreaterThanOrEqual(scenario.observedKinds.length);
      for (const alert of scenario.alerts) {
        expect(alert.id.length).toBeGreaterThan(0);
        expect(alert.kind.length).toBeGreaterThan(0);
        expect(alert.evidenceRefs.length).toBeGreaterThan(0);
      }
      // custo por cenário: uma observação, sem LLM/aux
      expect(scenario.cost.observationCalls).toBe(1);
      expect(scenario.cost.llmCalls).toBe(0);
      expect(scenario.cost.auxTokens).toBe(0);
      expect(scenario.cost.costUsd).toBe(0);
      expect(scenario.cost.latencyMs).toBeNull();
      expect(scenario.cost.renderTokens).toBeGreaterThan(0);
      expect(scenario.cost.renderBytes).toBeGreaterThan(0);
    }
  });
});

describe("E12 avaliação Projeto H — baseline × supervisionado e métricas", () => {
  test("baseline sem supervisão: TP=0, FP=0, FN=esperados, TN=negativos, recall=0, custo=0", () => {
    const report = runProjetoHEval();
    const expectedTotal = report.scenarios.reduce((sum, scenario) => sum + scenario.expectedKinds.length, 0);
    const negatives = report.scenarios.filter((scenario) => !scenario.positive).length;
    const b = report.baseline.classification;
    expect(expectedTotal).toBeGreaterThanOrEqual(6);
    expect(b.tp).toBe(0);
    expect(b.fp).toBe(0);
    expect(b.fn).toBe(expectedTotal);
    expect(b.tn).toBe(negatives);
    expect(b.precision).toBeNull();
    expect(b.recall).toBe(0);
    expect(b.falsePositiveRate).toBe(0);
    expect(b.falseNegativeRate).toBe(1);
    expect(b.detectedPositiveScenarios).toBe(0);
    expect(b.positiveScenarios).toBe(report.scenarios.filter((scenario) => scenario.positive).length);
    expect(b.negativeScenarios).toBe(negatives);
    expect(report.baseline.cost).toEqual({
      observationCalls: 0,
      renderTokens: 0,
      renderBytes: 0,
      observationTokensEstimate: 0,
      observationBytes: 0,
      alerts: 0,
      recommendations: 0,
      llmCalls: 0,
      auxTokens: 0,
      costUsd: 0,
      latencyMs: null,
    });
    expect(report.baseline.work).toEqual({
      attemptsAvoided: 0,
      tokensSaved: 0,
      minutesSaved: 0,
      reworkReduced: 0,
    });
    for (const kind of report.baseline.perKind) {
      expect(kind.detectedScenarios).toBe(0);
      expect(kind.missedScenarios).toBe(kind.expectedScenarios);
      expect(kind.falseAlertScenarios).toBe(0);
      expect(kind.precision).toBeNull();
      expect(kind.recall).toBe(0);
    }
  });

  test("supervisionado detecta todos os alertas esperados sem falsos positivos/negativos e calcula taxas", () => {
    const report = runProjetoHEval();
    const s = report.supervised.classification;
    expect(s.tp).toBe(7);
    expect(s.fp).toBe(0);
    expect(s.fn).toBe(0);
    expect(s.tn).toBe(2);
    expect(s.precision).toBe(1);
    expect(s.recall).toBe(1);
    expect(s.falsePositiveRate).toBe(0);
    expect(s.falseNegativeRate).toBe(0);
    expect(s.positiveScenarios).toBe(5);
    expect(s.negativeScenarios).toBe(2);
    expect(s.detectedPositiveScenarios).toBe(5);
    expect(s.falsePositiveScenarios).toBe(0);
    expect(s.trueNegativeScenarios).toBe(2);

    expect(report.comparison.tpDelta).toBe(7);
    expect(report.comparison.fpDelta).toBe(0);
    expect(report.comparison.fnDelta).toBe(-7);
    expect(report.comparison.tnDelta).toBe(0);
    expect(report.comparison.precisionBaseline).toBeNull();
    expect(report.comparison.precisionSupervised).toBe(1);
    expect(report.comparison.recallBaseline).toBe(0);
    expect(report.comparison.recallSupervised).toBe(1);
    expect(report.comparison.recallDelta).toBe(1);
    expect(report.comparison.falseNegativeRateDelta).toBe(-1);
    expect(report.comparison.observedFalseNegatives).toEqual([]);
    expect(report.comparison.observedFalsePositives).toEqual([]);

    // métricas por tipo de alerta
    const expectedKinds = sortedUnique(
      report.scenarios.flatMap((scenario) => scenario.expectedKinds),
    );
    expect(report.supervised.perKind.map((item) => item.kind)).toEqual(expectedKinds);
    for (const metric of report.supervised.perKind) {
      expect(metric.detectedScenarios).toBe(metric.expectedScenarios);
      expect(metric.missedScenarios).toBe(0);
      expect(metric.falseAlertScenarios).toBe(0);
      expect(metric.precision).toBe(1);
      expect(metric.recall).toBe(1);
    }
    const stagnation = report.supervised.perKind.find((item) => item.kind === "stagnation")!;
    expect(stagnation.expectedScenarios).toBe(2);
    expect(stagnation.detectedScenarios).toBe(2);
  });

  test("controles negativos: progresso verificado saudável e inatividade não geram alerta", () => {
    const report = runProjetoHEval();
    const healthy = report.scenarios.find((scenario) => scenario.id === "healthy_verified_control")!;
    expect(healthy.positive).toBe(false);
    expect(healthy.observedKinds).toEqual([]);
    expect(healthy.classification.tn).toBe(true);
    expect(healthy.observation.verificationStatus).toBe("verified");
    expect(healthy.observation.verifiableCount).toBe(1);
    expect(healthy.observation.observedStagnant).toBe(false);

    const inactive = report.scenarios.find((scenario) => scenario.id === "inactive_run_control")!;
    expect(inactive.positive).toBe(false);
    expect(inactive.observedKinds).toEqual([]);
    expect(inactive.classification.tn).toBe(true);
    expect(inactive.observation.observedStagnant).toBe(false);

    // auto-declaração sem evidência não vira progresso verificado
    const selfDeclared = report.scenarios.find((scenario) => scenario.id === "self_declaration_only")!;
    expect(selfDeclared.observation.verifiableCount).toBe(0);
    expect(selfDeclared.observation.verificationStatus).not.toBe("verified");
    expect(selfDeclared.observedKinds).toContain("stagnation");
  });
});

describe("E12 avaliação Projeto H — trabalho/retrabalho simulado e custo", () => {
  test("trabalho/retrabalho é simulado/counterfactual, aplicado só a TPs, com baseline zero", () => {
    const report = runProjetoHEval();
    expect(report.work.simulated).toBe(true);
    expect(report.work.counterfactual).toBe(true);
    expect(report.work.disclaimer).toContain("simulação");
    expect(report.work.disclaimer).toContain("não");
    expect(report.work.baseline).toEqual({
      attemptsAvoided: 0,
      tokensSaved: 0,
      minutesSaved: 0,
      reworkReduced: 0,
    });

    // realizações por cenário == soma dos pesos dos alertas esperados que viraram TP
    let expectedTokens = 0;
    let expectedAttempts = 0;
    for (const scenario of report.scenarios) {
      const realized = scenario.counterfactual.realizedFromTruePositives;
      const unrealized = scenario.counterfactual.unrealizedFromFalseNegatives;
      let tokens = 0;
      let attempts = 0;
      let minutes = 0;
      let rework = 0;
      for (const expected of scenario.expectedAlerts) {
        if (scenario.classification.tp.includes(expected.kind)) {
          tokens += expected.simulatedImpact.tokensSaved;
          attempts += expected.simulatedImpact.attemptsAvoided;
          minutes += expected.simulatedImpact.minutesSaved;
          rework += expected.simulatedImpact.reworkReduced;
        }
      }
      expect(realized).toEqual({
        attemptsAvoided: attempts,
        tokensSaved: tokens,
        minutesSaved: minutes,
        reworkReduced: rework,
      });
      let missedTokens = 0;
      for (const expected of scenario.expectedAlerts) {
        if (scenario.classification.fn.includes(expected.kind)) {
          missedTokens += expected.simulatedImpact.tokensSaved;
        }
      }
      expect(unrealized.tokensSaved).toBe(missedTokens);
      expect(scenario.counterfactual.simulated).toBe(true);
      expectedTokens += tokens;
      expectedAttempts += attempts;
    }

    expect(report.work.supervised.tokensSaved).toBe(expectedTokens);
    expect(report.work.supervised.attemptsAvoided).toBe(expectedAttempts);
    expect(report.work.delta).toEqual(report.work.supervised);
    // sem FNs neste recorte, nada ficou não realizado
    expect(report.work.unrealizedFromFalseNegatives.tokensSaved).toBe(0);
    expect(report.work.netTokensAfterSupervisionCost).toBe(
      report.work.supervised.tokensSaved - report.supervised.cost.renderTokens,
    );
  });

  test("custo da supervisão é proxy determinístico com llmCalls=0, auxTokens=0, costUsd=0", () => {
    const report = runProjetoHEval();
    const cost = report.supervised.cost;
    expect(cost.observationCalls).toBe(report.scenarios.length);
    expect(cost.renderTokens).toBeGreaterThan(0);
    expect(cost.renderBytes).toBeGreaterThan(0);
    expect(cost.observationTokensEstimate).toBeGreaterThan(0);
    expect(cost.observationBytes).toBeGreaterThan(0);
    expect(cost.alerts).toBe(report.supervised.classification.tp + report.supervised.classification.fp);
    expect(cost.recommendations).toBeGreaterThanOrEqual(cost.alerts);
    expect(cost.llmCalls).toBe(0);
    expect(cost.auxTokens).toBe(0);
    expect(cost.costUsd).toBe(0);
    expect(cost.latencyMs).toBeNull();
    expect(report.cost.supervised).toEqual(cost);
    expect(report.cost.delta.renderTokens).toBe(cost.renderTokens);
    expect(report.cost.delta.llmCalls).toBe(0);
    expect(report.cost.overheadTokensPerCorrectAlert).toBe(
      Number((cost.renderTokens / report.supervised.classification.tp).toFixed(3)),
    );
    expect(report.cost.note).toContain("Proxy determinístico");
    expect(report.cost.note).toContain("latência");
    expect(report.invariants.noLlmCalls).toBe(true);
    expect(report.invariants.noAuxTokens).toBe(true);
    expect(report.invariants.noCostUsd).toBe(true);
  });
});

describe("E12 avaliação Projeto H — invariantes read-only e autoridade", () => {
  test("nenhuma escrita no banco oficial, authority none, applied false e sem troca automática de foco/plano/tarefa", () => {
    const report = runProjetoHEval();
    expect(report.evaluation.authority).toBe("none");
    expect(report.evaluation.readOnly).toBe(true);
    expect(report.evaluation.applied).toBe(false);
    expect(report.invariants.allPassed).toBe(true);
    expect(report.invariants.authorityNone).toBe(true);
    expect(report.invariants.readOnly).toBe(true);
    expect(report.invariants.appliedFalse).toBe(true);
    expect(report.invariants.noAutomaticFocusPlanTaskChange).toBe(true);
    expect(report.invariants.noOfficialWrites).toBe(true);
    expect(report.invariants.evidenceRefsTraceable).toBe(true);
    expect(report.invariants.deterministic).toBe(true);
    expect(report.invariants.scenarios).toHaveLength(report.scenarios.length);

    const refPrefixes = new Set([
      "tool_evidence:",
      "plan_step:",
      "plan:",
      "plan_attempt:",
      "plan_run:",
      "attention_decision:",
      "attention_signal:",
      "task_snapshot:",
      "model_call:",
      "retrieval_usage:",
      "criterion:",
      "git_commit:",
    ]);
    for (const scenario of report.scenarios) {
      const invariant = scenario.invariant;
      expect(invariant.ok).toBe(true);
      expect(invariant.authorityNone).toBe(true);
      expect(invariant.readOnly).toBe(true);
      expect(invariant.appliedFalse).toBe(true);
      expect(invariant.writeCapableFalse).toBe(true);
      expect(invariant.canChangeFocusFalse).toBe(true);
      expect(invariant.canChangePlanFalse).toBe(true);
      expect(invariant.dbUnchanged).toBe(true);
      expect(invariant.snapshotBefore).toBe(invariant.snapshotAfter);
      expect(invariant.snapshotBefore).toMatch(/^[0-9a-f]{64}$/);
      expect(invariant.evidenceRefsTraceable).toBe(true);
      expect(invariant.alertsHaveEvidence).toBe(true);
      expect(invariant.recommendationsHaveEvidence).toBe(true);
      expect(invariant.deterministicObservation).toBe(true);
      for (const alert of scenario.alerts) {
        for (const ref of alert.evidenceRefs) {
          expect([...refPrefixes].some((prefix) => ref.startsWith(prefix)), `ref inválida: ${ref}`).toBe(true);
        }
      }
    }
  });

  test("snapshot SHA-256 e resolução de refs são determinísticos e somente leitura em banco em memória", () => {
    const store = new Store(":memory:");
    try {
      store.run(
        "INSERT INTO projects(id, directory, remote, name, excluded, created_at) VALUES('prj_ro_eval', '/projeto-h-eval/ro', '', 'ro', 0, 1)",
      );
      store.run(
        "INSERT INTO plans(id, project_id, title, goal, scope, acceptance, status, created_at, updated_at) VALUES('plan_ro_eval', 'prj_ro_eval', 't', 'g', '', '', 'ativo', 1, 1)",
      );
      const before = dbSnapshot(store);
      expect(before).toBe(dbSnapshot(store));
      expect(before).toMatch(/^[0-9a-f]{64}$/);
      expect(resolveEvidenceRef(store, "prj_ro_eval", "plan:plan_ro_eval")).toBe(true);
      expect(resolveEvidenceRef(store, "prj_ro_eval", "plan:inexistente")).toBe(false);
      expect(resolveEvidenceRef(store, "prj_ro_eval", "tool_evidence:inexistente")).toBe(false);
      expect(dbSnapshot(store)).toBe(before);
    } finally {
      store.close();
    }
  });
});

describe("E12 avaliação Projeto H — determinismo e reprodutibilidade", () => {
  test("duas execuções produzem JSON, hash, manifestID e hashes por cenário idênticos", () => {
    const first = runProjetoHEval();
    const second = runProjetoHEval();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(first.hash).toBe(second.hash);
    expect(first.manifestID).toBe(second.manifestID);
    expect(first.hash).toMatch(/^[0-9a-f]{40}$/);
    expect(first.manifestID).toMatch(/^projeto-h-eval:[0-9a-f]{24}$/);
    expect(first.evaluation.version).toBe(PROJETO_H_EVAL_VERSION);
    expect(first.evaluation.generatedAt).toBe(EVAL_NOW_MS);
    expect(first.evaluation.latencyMs).toBeNull();
    expect(first.protocol.preRegistered).toBe(true);
    for (let index = 0; index < first.scenarios.length; index++) {
      expect(second.scenarios[index]!.observation.hash).toBe(first.scenarios[index]!.observation.hash);
      expect(second.scenarios[index]!.observation.manifestID).toBe(first.scenarios[index]!.observation.manifestID);
      expect(second.scenarios[index]!.invariant.snapshotBefore).toBe(first.scenarios[index]!.invariant.snapshotBefore);
    }
    // hash cobre o conteúdo (excluindo o próprio hash): alterar hash deve invalidar a igualdade
    const { hash: _hash, manifestID: _manifestID, ...content } = first;
    expect(JSON.stringify(content)).not.toBe(JSON.stringify(first));
  });
});

describe("E12 avaliação Projeto H — privacidade, limites e honestidade", () => {
  test("relatório não expõe segredos, caminhos temporários, home ou textos sensíveis dos cenários", () => {
    const report = runProjetoHEval();
    const json = JSON.stringify(report);
    const forbidden = [
      "sk-",
      "SEGREDO",
      "falha sintetica recorrente X",
      "feito sem evidencia",
      "evd_s6_inexistente",
      tmpdir(),
      homedir(),
      "apiKey",
      "deepseek.key",
    ];
    for (const needle of forbidden) {
      if (!needle) continue;
      expect(json.includes(needle), `relatório contém dado proibido: ${needle}`).toBe(false);
    }
    for (const scenario of report.scenarios) {
      expect(scenario.renderedText).not.toContain("SEGREDO");
    }
    // diretório sintético é rótulo fixo, não caminho temporário
    expect(json).not.toContain(osTempPrefix());
  });

  test("marca claramente simulação, limites e ausência de alegação de ganho causal", () => {
    const report = runProjetoHEval();
    expect(report.evaluation.simulated).toBe(true);
    expect(report.evaluation.disclaimer).toContain("simulados");
    expect(report.evaluation.disclaimer).toContain("não");
    expect(report.protocol.workSimulationDefinition).toContain("simulados");
    expect(report.protocol.costModelDefinition).toContain("latencyMs=null");
    expect(report.limitations.length).toBeGreaterThanOrEqual(5);
    const limits = report.limitations.join(" ");
    expect(limits).toContain("sintéticos");
    expect(limits).toContain("counterfactual");
    expect(limits).toContain("LLM");
    expect(limits).toContain("não generalizam");
    for (const scenario of report.scenarios) {
      expect(scenario.counterfactual.simulated).toBe(true);
    }
    // não há campo de "ganho cognitivo" declarado como facto
    expect(JSON.stringify(report)).not.toContain("ganho cognitivo demonstrado");
  });
});

function osTempPrefix(): string {
  const dir = tmpdir();
  const segments = dir.split("/").filter(Boolean);
  return segments.length > 0 ? `/${segments[0]}/` : "/tmp/";
}

describe("E12 avaliação Projeto H — CLI determinística", () => {
  test("bench/projeto-h-eval.ts --json sai 0 e coincide com o módulo", () => {
    const result = spawnSync(process.execPath, ["bench/projeto-h-eval.ts", "--json"], {
      cwd: REPO_ROOT,
      env: { ...process.env, BUN_BE_BUN: "1" },
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    expect(result.status, `stderr: ${result.stderr}`).toBe(0);
    const parsed = JSON.parse(result.stdout) as ProjetoHEvalReport;
    const direct = runProjetoHEval();
    expect(parsed.hash).toBe(direct.hash);
    expect(parsed.manifestID).toBe(direct.manifestID);
    expect(parsed.invariants.allPassed).toBe(true);
    expect(JSON.stringify(parsed)).toBe(JSON.stringify(direct));
    // saída --json sem timestamps voláteis/caminhos temporários
    expect(result.stdout).not.toContain(tmpdir());
  });
});
