/**
 * Avaliação experimental determinística da supervisão do Projeto H (E12).
 *
 * Offline: bancos sintéticos em memória, sem LLM, rede, daemon ou escrita no
 * estado oficial. Reporta baseline (sem supervisão) × supervisionado (E11),
 * falsos positivos/negativos, custo proxy determinístico, invariantes
 * read-only e trabalho/retrabalho SIMULADOS (counterfactual).
 *
 * Uso: bun bench/projeto-h-eval.ts [--json]
 */
import { EVAL_NOW_MS, runProjetoHEval } from "../memd/src/cognition/projeto-h-eval.ts";

function main(): void {
  const argv = process.argv.slice(2);
  const json = argv.includes("--json");
  const report = runProjetoHEval();

  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const b = report.baseline.classification;
    const s = report.supervised.classification;
    console.log(
      `Projeto H — avaliação E12 (${report.evaluation.version}, nowMs=${EVAL_NOW_MS}) · hash ${report.hash.slice(0, 12)} · ${report.manifestID}`,
    );
    console.log(
      `Cenários: ${report.scenarios.length} (${s.positiveScenarios} positivos, ${s.negativeScenarios} negativos) · simulados/counterfactual`,
    );
    console.log(
      `Baseline (sem supervisão): TP=${b.tp} FP=${b.fp} FN=${b.fn} TN=${b.tn} · precisão=${b.precision ?? "n/d"} recall=${b.recall} · custo=0`,
    );
    console.log(
      `Supervisionado (E11): TP=${s.tp} FP=${s.fp} FN=${s.fn} TN=${s.tn} · precisão=${s.precision ?? "n/d"} recall=${s.recall} · FPR=${s.falsePositiveRate} FNR=${s.falseNegativeRate}`,
    );
    console.log(
      `Custo proxy: ${report.supervised.cost.observationCalls} observação(ões) · ${report.supervised.cost.renderTokens} tokens renderizados · ${report.supervised.cost.renderBytes} bytes · alertas=${report.supervised.cost.alerts} · llmCalls=${report.supervised.cost.llmCalls} auxTokens=${report.supervised.cost.auxTokens} costUsd=${report.supervised.cost.costUsd} · latência=null`,
    );
    console.log(
      `Trabalho SIMULADO (counterfactual): tokens poupados=${report.work.supervised.tokensSaved} · tentativas evitadas=${report.work.supervised.attemptsAvoided} · minutos=${report.work.supervised.minutesSaved} · retrabalho=${report.work.supervised.reworkReduced} · líquido após custo de render=${report.work.netTokensAfterSupervisionCost}`,
    );
    if (report.comparison.observedFalseNegatives.length > 0) {
      console.log(
        `Falsos negativos: ${report.comparison.observedFalseNegatives.map((item) => `${item.scenarioID}:${item.kind}`).join(", ")}`,
      );
    }
    if (report.comparison.observedFalsePositives.length > 0) {
      console.log(
        `Falsos positivos: ${report.comparison.observedFalsePositives.map((item) => `${item.scenarioID}:${item.kind}`).join(", ")}`,
      );
    } else {
      console.log("Falsos positivos: nenhum");
    }
    console.log(`Invariantes: ${report.invariants.allPassed ? "OK" : "FALHARAM"}`);
  }

  process.exit(report.invariants.allPassed ? 0 : 1);
}

if (import.meta.main) {
  main();
}
