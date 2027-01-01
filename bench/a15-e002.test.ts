import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  E002_EXTRACTION_PRECISION_MIN,
  E002_EXTRACTION_RECALL_MIN,
  runE002Offline,
} from "./a15-e002.ts";

function tempEntriesWithPrefix(prefix: string): string[] {
  try {
    return readdirSync(tmpdir())
      .filter((name) => name.startsWith(prefix))
      .sort();
  } catch {
    return [];
  }
}

describe("A15 — E002 offline (extração, whiteboard e foco sem LLM)", () => {
  test("relatório determinístico com extração verificada, whiteboard íntegro, foco > baseline e controle sem vazamento", () => {
    const before = tempEntriesWithPrefix("memd-a15-e002-");

    const first = runE002Offline();
    const second = runE002Offline();

    const after = tempEntriesWithPrefix("memd-a15-e002-");

    // Limpeza garantida: nenhum diretório temporário do cenário permanece.
    expect(after).toEqual(before);

    const firstJSON = JSON.stringify(first);
    const secondJSON = JSON.stringify(second);

    // Determinismo: sem IDs aleatórios, timestamps ou caminhos temporários.
    expect(firstJSON).toBe(secondJSON);
    expect(firstJSON).not.toContain(tmpdir());
    expect(firstJSON).not.toContain("memd-a15-e002-");
    expect(firstJSON).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

    expect(first.benchmark).toBe("a15-e002");
    expect(first.version).toBe("0.5.0");
    expect(first.deterministic).toBe(true);
    expect(first.live).toBe(false);
    expect(first.llm).toBe(false);
    expect(first.hypotheses).toEqual(["H02", "H03", "H04"]);

    expect(first.summary.ok).toBe(true);
    expect(first.summary.total).toBeGreaterThan(0);
    expect(first.summary.passed).toBe(first.summary.total);
    expect(first.gates.length).toBe(first.summary.total);
    expect(first.gates.every((gate) => gate.passed)).toBe(true);

    // Extração determinística/verificada dentro dos limiares do protocolo.
    expect(first.metrics.extractionPrecision).toBeGreaterThanOrEqual(E002_EXTRACTION_PRECISION_MIN);
    expect(first.metrics.extractionRecall).toBeGreaterThanOrEqual(E002_EXTRACTION_RECALL_MIN);
    // Há ruído real: precisão < 1 (nem toda nota extraída está no oráculo) sem cair do limiar.
    expect(first.metrics.extractionPrecision).toBeLessThan(1);
    expect(first.metrics.extractionRecall).toBe(1);
    expect(first.metrics.extractionProvenanceOk).toBe(true);

    // Whiteboard (H03) preservado após restart com conflito/alternativa.
    expect(first.metrics.whiteboardPreserved).toBe(true);
    expect(first.metrics.whiteboardIntegrity).toBe(true);
    expect(first.metrics.conflictsPreserved).toBe(true);

    // Foco (H04) supera baseline sem foco dentro do orçamento.
    expect(first.metrics.selectionPrecision).toBeGreaterThanOrEqual(first.metrics.baselinePrecision);
    expect(first.metrics.selectionRecall).toBeGreaterThanOrEqual(first.metrics.baselineRecall);
    expect(first.metrics.selectionRecall).toBeGreaterThan(first.metrics.baselineRecall);
    expect(first.metrics.selectionRecall).toBe(1);
    expect(first.metrics.baselineRecall).toBeLessThan(1);
    expect(first.metrics.budgetRespected).toBe(true);
    expect(first.metrics.selectedTokenEstimate).toBeLessThanOrEqual(first.metrics.selectionBudgetTokens);
    expect(first.metrics.selectedTokenEstimate).toBeGreaterThan(0);
    expect(first.metrics.selectionBudgetTokens).toBeGreaterThanOrEqual(80);
    expect(first.metrics.selectionBudgetTokens).toBeLessThanOrEqual(120);

    // Controle sem vazamento e candidato UAO não promovido a nota.
    expect(first.metrics.leakageCount).toBe(0);
    expect(first.metrics.notesNotAutopromoted).toBe(true);
    expect(first.metrics.notesTouched).toBe(0);

    // Lacunas e limitações honestas presentes no relatório.
    expect(first.knownGaps.join("\n")).toContain("RECOVER");
    expect(first.knownGaps.join("\n")).toContain("SV11");
    expect(first.limitations.join("\n")).toContain("não benefício");
  });
});
