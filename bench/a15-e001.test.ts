import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { runE001Offline } from "./a15-e001.ts";

function tempEntriesWithPrefix(prefix: string): string[] {
  try {
    return readdirSync(tmpdir())
      .filter((name) => name.startsWith(prefix))
      .sort();
  } catch {
    return [];
  }
}

describe("A15 — E001 offline (continuidade persistente)", () => {
  test("relatório determinístico com reconstrução 8/8, controle falhando e invariantes de segurança", () => {
    const before = tempEntriesWithPrefix("memd-a15-e001-");

    const first = runE001Offline();
    const second = runE001Offline();

    const after = tempEntriesWithPrefix("memd-a15-e001-");

    // Limpeza garantida: nenhum diretório temporário do cenário permanece.
    expect(after).toEqual(before);

    const firstJSON = JSON.stringify(first);
    const secondJSON = JSON.stringify(second);

    // Determinismo: sem IDs aleatórios, timestamps ou caminhos temporários.
    expect(firstJSON).toBe(secondJSON);
    expect(firstJSON).not.toContain(tmpdir());
    expect(firstJSON).not.toContain("memd-a15-e001-");
    expect(firstJSON).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

    expect(first.benchmark).toBe("a15-e001");
    expect(first.version).toBe("0.5.0");
    expect(first.deterministic).toBe(true);
    expect(first.live).toBe(false);
    expect(first.llm).toBe(false);
    expect(first.hypotheses).toEqual(["H01", "H03"]);

    expect(first.summary.ok).toBe(true);
    expect(first.summary.total).toBeGreaterThan(0);
    expect(first.summary.passed).toBe(first.summary.total);
    expect(first.gates.length).toBe(first.summary.total);
    expect(first.gates.every((gate) => gate.passed)).toBe(true);

    expect(first.metrics.continuityItemsRecovered).toBe(8);
    expect(first.metrics.continuityItemsRequired).toBe(8);
    expect(first.metrics.controlFails).toBe(true);
    expect(first.metrics.staleRejected).toBe(true);
    expect(first.metrics.haltBlocksMutation).toBe(true);
    expect(first.metrics.notesTouched).toBe(0);
    expect(first.metrics.stateVersionAfterRestart).toBeGreaterThan(0);
    expect(first.metrics.eventChainOk).toBe(true);
    expect(first.metrics.planCheckpointRecovered).toBe(true);
    expect(first.metrics.cyclesRecovered).toBe(1);
  });
});
