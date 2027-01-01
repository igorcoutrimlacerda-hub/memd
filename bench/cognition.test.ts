import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { runCognitionBenchmark } from "./cognition.ts";

describe("benchmark cognitivo determinístico", () => {
  test("relatório reproduzível com todos os portões e invariantes", () => {
    const first = runCognitionBenchmark();
    const second = runCognitionBenchmark();

    // Determinismo: sem IDs aleatórios, timestamps ou caminhos temporários.
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(JSON.stringify(first)).not.toContain(tmpdir());

    expect(first.benchmark).toBe("cognition");
    expect(first.version).toBe("0.5.0");
    expect(first.deterministic).toBe(true);
    expect(first.summary.ok).toBe(true);
    expect(first.summary.total).toBeGreaterThan(0);
    expect(first.summary.passed).toBe(first.summary.total);
    expect(first.gates.length).toBe(first.summary.total);
    expect(first.gates.every((gate) => gate.passed)).toBe(true);

    expect(first.metrics.duplicatedApplications).toBe(0);
    expect(first.metrics.cyclesToHalt).toBe(2);
    expect(first.metrics.staleDetected).toBe(true);
    expect(first.metrics.budgetRespected).toBe(true);
    expect(first.metrics.recoveryOk).toBe(true);
    expect(first.metrics.eventChainOk).toBe(true);
    expect(first.metrics.canonicalTablesUnchanged).toBe(true);
    expect(first.metrics.notesTouched).toBe(0);
    expect(first.metrics.ucaResolved).toBe(true);
    expect(first.metrics.ucaRejected).toBe(true);
  });
});
