import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import {
  A15_MATRIX_COMPARISON_IDS,
  A15_MATRIX_GROUP_IDS,
  runA15Matrix,
} from "./a15-matrix.ts";

describe("A15 — E4: matriz dry-run B0–B6 (determinística, offline)", () => {
  test("relatório determinístico, portões todos aprovados, B0–B6 honestos e B6 fora das comparações", () => {
    const first = runA15Matrix();
    const second = runA15Matrix();

    const firstJSON = JSON.stringify(first);
    const secondJSON = JSON.stringify(second);

    // Determinismo: duas execuções produzem JSON idêntico, sem timestamps/caminhos temporários.
    expect(firstJSON).toBe(secondJSON);
    expect(firstJSON).not.toContain(tmpdir());
    expect(firstJSON).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

    // Cabeçalho offline/dry-run (sem alegação live/LLM).
    expect(first.benchmark).toBe("a15-matrix");
    expect(first.version).toBe("0.5.0");
    expect(first.deterministic).toBe(true);
    expect(first.live).toBe(false);
    expect(first.llm).toBe(false);

    // Portões: todos presentes e aprovados.
    expect(first.summary.total).toBeGreaterThan(0);
    expect(first.summary.passed).toBe(first.summary.total);
    expect(first.summary.ok).toBe(true);
    expect(first.gates.length).toBe(first.summary.total);
    expect(first.gates.every((gate) => gate.passed)).toBe(true);
    for (const gateId of [
      "groups_b0_b6_present",
      "full_groups_declared",
      "partial_groups_declared",
      "b6_not_feasible",
      "comparisons_exclude_b6",
      "confounders_documented",
      "known_gaps_documented",
      "not_measured_declared",
      "limitations_documented",
      "mutations_coverage_honest",
      "no_live_claim",
    ]) {
      expect(first.gates.some((gate) => gate.id === gateId && gate.passed)).toBe(true);
    }

    // 7 grupos B0..B6 na ordem, com viabilidade honesta.
    expect(first.groups.map((group) => group.id)).toEqual([...A15_MATRIX_GROUP_IDS]);
    const byId = new Map(first.groups.map((group) => [group.id, group]));
    expect(byId.get("B0")?.feasible).toBe("full");
    expect(byId.get("B1")?.feasible).toBe("full");
    expect(byId.get("B2")?.feasible).toBe("full");
    expect(byId.get("B3")?.feasible).toBe("partial");
    expect(byId.get("B4")?.feasible).toBe("partial");
    expect(byId.get("B5")?.feasible).toBe("partial");
    expect(byId.get("B6")?.feasible).toBe("not_feasible");
    for (const group of first.groups) {
      expect(group.name.length).toBeGreaterThan(0);
      expect(group.configuration.length).toBeGreaterThan(0);
      expect(group.injection.length).toBeGreaterThan(0);
      expect(group.reason.length).toBeGreaterThan(0);
      expect(Array.isArray(group.mutations)).toBe(true);
      expect(Array.isArray(group.mutationsCovered)).toBe(true);
    }
    expect(byId.get("B3")?.reason).toContain("Memory Agent");
    expect(byId.get("B4")?.reason).toContain("RECOVER");
    expect(byId.get("B6")?.reason).toContain("UMAC");

    // 5 comparações B1-B0..B5-B4, nunca B6.
    expect(first.comparisons.map((comparison) => comparison.id)).toEqual([
      ...A15_MATRIX_COMPARISON_IDS,
    ]);
    expect(first.comparisons).toHaveLength(5);
    expect(JSON.stringify(first.comparisons)).not.toContain("B6");
    expect(first.comparisons.slice(0, 2).every((comparison) => comparison.feasible === "full")).toBe(
      true,
    );
    expect(
      first.comparisons.slice(2).every((comparison) => comparison.feasible === "partial"),
    ).toBe(true);
    expect(
      first.comparisons.every(
        (comparison) => comparison.description.length > 0 && comparison.note.length > 0,
      ),
    ).toBe(true);

    // Confounders, não medidos, lacunas e limitações declarados.
    const confounders = first.confounders.join("\n").toLowerCase();
    for (const term of [
      "modelo",
      "agente",
      "ferramentas",
      "permissões",
      "rotação",
      "seeds",
      "tokens",
      "cache",
      "retries",
      "tempo",
      "passos",
      "agentes",
    ]) {
      expect(confounders).toContain(term);
    }

    const notMeasured = first.notMeasured.join("\n");
    for (const term of ["B6", "UMAC", "Memory", "Focus", "UAS", "ganho cognitivo", "causalidade"]) {
      expect(notMeasured).toContain(term);
    }

    const knownGaps = first.knownGaps.join("\n");
    for (const term of [
      "RECOVER",
      "suspensão",
      "ADAPT",
      "tool_evidence",
      "verifyStepAcceptance",
      "SV11",
    ]) {
      expect(knownGaps).toContain(term);
    }

    const limitations = first.limitations.join("\n");
    expect(limitations).toContain("mecanismo");
    expect(limitations).toContain("não benefício");
    expect(limitations).toContain("B3–B5");
    expect(limitations).toContain("B6");
  });
});
