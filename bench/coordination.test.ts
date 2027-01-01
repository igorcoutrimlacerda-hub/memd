import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { runCoordinationBenchmark } from "./coordination.ts";

const TMP_PREFIX = "memd-coordination-bench-";

function benchDirs(): string[] {
  return readdirSync(tmpdir())
    .filter((name) => name.startsWith(TMP_PREFIX))
    .sort();
}

describe("benchmark determinístico da coordenação", () => {
  test("relatório reproduzível com todos os portões, métricas e limpeza de tmpdir", () => {
    const dirsBefore = benchDirs();
    const first = runCoordinationBenchmark();
    const second = runCoordinationBenchmark();
    const dirsAfter = benchDirs();

    // Determinismo: sem IDs aleatórios, timestamps ou caminhos temporários.
    const firstJson = JSON.stringify(first);
    expect(JSON.stringify(second)).toBe(firstJson);
    expect(firstJson).not.toContain(tmpdir());
    expect(firstJson).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);

    // Diretórios temporários do benchmark são removidos ao final.
    expect(dirsAfter).toEqual(dirsBefore);

    expect(first.benchmark).toBe("coordination");
    expect(first.version).toBe("0.7.0");
    expect(first.deterministic).toBe(true);
    expect(first.live).toBe(false);
    expect(first.llm).toBe(false);
    expect(first.summary.ok).toBe(true);
    expect(first.summary.total).toBeGreaterThan(0);
    expect(first.summary.passed).toBe(first.summary.total);
    expect(first.gates.length).toBe(first.summary.total);
    expect(first.gates.every((gate) => gate.passed)).toBe(true);

    expect(first.metrics.tasksCompleted).toBeGreaterThanOrEqual(2);
    expect(first.metrics.retriesEnforced).toBe(true);
    expect(first.metrics.limitsEnforced).toBe(true);
    expect(first.metrics.leaseFencingOk).toBe(true);
    expect(first.metrics.deadlockDetected).toBe(true);
    expect(first.metrics.stalledDetected).toBe(true);
    expect(first.metrics.selfVerifyRejected).toBe(true);
    expect(first.metrics.unverifiedDetected).toBe(true);
    expect(first.metrics.recoveryOk).toBe(true);
    expect(first.metrics.injectionNeutralized).toBe(true);
    expect(first.metrics.canonicalTablesUnchanged).toBe(true);
    expect(first.metrics.checkpointsRecovered).toBe(true);
    expect(first.metrics.advanceUceBudgetUnchanged).toBe(true);
    expect(first.metrics.eventsCount).toBeGreaterThan(0);

    expect(first.knownGaps.length).toBeGreaterThan(0);
    expect(first.limitations.length).toBeGreaterThan(0);
    expect(first.note).toContain("sem alegação de ganho cognitivo");
    expect(first.knownGaps.join(" ")).toContain("B6/UMAC");
    expect(first.knownGaps.join(" ")).toContain("multi-tenant");
    expect(first.knownGaps.join(" ")).toContain("live");
  });
});
