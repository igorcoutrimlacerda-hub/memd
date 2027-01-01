/**
 * Benchmark determinístico E14 — estratégias e atenção em cenários sintéticos.
 *
 * Offline: bancos sintéticos em memória, sem LLM, rede, daemon ou escrita no
 * estado oficial. Executa a matriz pré-registrada de invariantes sobre os
 * módulos reais de atenção e estratégias e valida gates determinísticos.
 *
 * DADO SINTÉTICO — mede invariantes em cenários controlados; não prova ganho
 * cognitivo em produção/LLM real.
 * Uso: bun bench/synthetic-strategies-attention.ts [--json]
 */
import {
  runSyntheticStrategiesAttentionBench,
  type SyntheticStrategiesAttentionReport,
} from "../memd/src/cognition/synthetic-strategies-attention.ts";

export type { SyntheticStrategiesAttentionReport };

export function runBench(): SyntheticStrategiesAttentionReport {
  return runSyntheticStrategiesAttentionBench();
}

function printHuman(report: SyntheticStrategiesAttentionReport): void {
  console.log(
    `E14 — estratégias e atenção em cenários sintéticos (protocolo ${report.protocolVersion}) · hash ${report.hash.slice(0, 12)} · syntheticData=${report.syntheticData} offline=${report.offline} llmCalls=${report.llmCalls} networkCalls=${report.networkCalls}`,
  );
  console.log(report.label);
  for (const scenario of report.scenarios) {
    console.log(
      `${scenario.passed ? "✓" : "✗"} ${scenario.id} [${scenario.domain}] — ${scenario.gates.filter((g) => g.passed).length}/${scenario.gates.length} gates · ${scenario.justification}`,
    );
    for (const gate of scenario.gates) {
      if (!gate.passed) console.log(`   ✗ ${gate.name}: ${JSON.stringify(gate.actual)} (${gate.op} ${JSON.stringify(gate.threshold)})`);
    }
  }
  console.log(
    `Cenários: ${report.metrics.scenariosPassed}/${report.metrics.scenarioCount} · gates: ${report.metrics.gatesPassed}/${report.metrics.gatesTotal} · reproducível=${report.reproducible} · noCognitiveGainClaim=${report.noCognitiveGainClaim}`,
  );
  const failedGlobal = report.gates.filter((item) => item.scenario === "global" && !item.passed);
  if (failedGlobal.length > 0) {
    console.log(`Gates globais falharam: ${failedGlobal.map((item) => item.name).join(", ")}`);
  }
  console.log("Limites:");
  for (const limit of report.limits) console.log(`  · ${limit}`);
}

function main(): void {
  const json = process.argv.slice(2).includes("--json");
  const report = runBench();
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHuman(report);
  }
  process.exit(report.passed && report.reproducible ? 0 : 1);
}

if (import.meta.main) main();
