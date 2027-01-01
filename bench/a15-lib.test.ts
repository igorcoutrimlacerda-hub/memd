import { describe, expect, test } from "bun:test";
import {
  computeC,
  computeCei,
  computeCeiFrom,
  computePs,
  computeQ,
  detectLeakage,
  summarizePairedDeltas,
  type A15RunResult,
} from "./a15-lib.ts";

function run(overrides: Partial<A15RunResult> & { id: string; arm: string }): A15RunResult {
  return { success: false, ...overrides };
}

describe("A15 — Ps (taxa de sucesso)", () => {
  test("sucesso total, sucesso parcial e falhas", () => {
    const runs = [
      run({ id: "r1", arm: "B1", success: true, mandatoryPassed: true }),
      run({ id: "r2", arm: "B1", success: true }),
      run({ id: "r3", arm: "B1", success: false, mandatoryPassed: false }),
      run({ id: "r4", arm: "B1", success: false }),
    ];
    expect(computePs(runs)).toBe(0.5);
  });

  test("success=true com mandatoryPassed=false não conta como sucesso", () => {
    const runs = [
      run({ id: "r1", arm: "B1", success: true, mandatoryPassed: false }),
      run({ id: "r2", arm: "B1", success: true, mandatoryPassed: true }),
    ];
    expect(computePs(runs)).toBe(0.5);
  });

  test("todos aprovados → 1; nenhum aprovado → 0", () => {
    expect(computePs([run({ id: "r1", arm: "B0", success: true })])).toBe(1);
    expect(computePs([run({ id: "r1", arm: "B0", success: false })])).toBe(0);
  });

  test("lista vazia → null", () => {
    expect(computePs([])).toBeNull();
  });
});

describe("A15 — Q (qualidade nos runs bem-sucedidos)", () => {
  test("média de quality nos bem-sucedidos (ignora falhas)", () => {
    const runs = [
      run({ id: "r1", arm: "B1", success: true, quality: 0.8 }),
      run({ id: "r2", arm: "B1", success: true, quality: 0.6 }),
      run({ id: "r3", arm: "B1", success: false, quality: 0.1 }),
    ];
    expect(computeQ(runs)).toBeCloseTo(0.7, 10);
  });

  test("limita valores fora de [0,1] (clamp)", () => {
    const runs = [
      run({ id: "r1", arm: "B1", success: true, quality: 1.7 }),
      run({ id: "r2", arm: "B1", success: true, quality: -0.4 }),
    ];
    expect(computeQ(runs)).toBe(0.5);
  });

  test("fallback quality → partialScore → 1", () => {
    const runs = [
      run({ id: "r1", arm: "B1", success: true, partialScore: 0.5 }),
      run({ id: "r2", arm: "B1", success: true }),
    ];
    expect(computeQ(runs)).toBe(0.75);
  });

  test("sem nenhum sucesso → 0 (documentado)", () => {
    const runs = [
      run({ id: "r1", arm: "B1", success: false, quality: 0.9 }),
      run({ id: "r2", arm: "B1", success: true, mandatoryPassed: false, quality: 0.9 }),
    ];
    expect(computeQ(runs)).toBe(0);
    expect(computeQ([])).toBe(0);
  });
});

describe("A15 — C (custo médio por tarefa tentada)", () => {
  test("inclui falhas e usa totalCostUsd com fallback para costUsd", () => {
    const runs = [
      run({ id: "r1", arm: "B1", success: true, totalCostUsd: 0.02, costUsd: 0.01 }),
      run({ id: "r2", arm: "B1", success: false, costUsd: 0.04 }),
      run({ id: "r3", arm: "B1", success: false }),
    ];
    expect(computeC(runs)).toBeCloseTo(0.02, 10);
  });

  test("totalCostUsd tem precedência sobre costUsd", () => {
    const runs = [run({ id: "r1", arm: "B1", success: true, totalCostUsd: 0.03, costUsd: 0.5 })];
    expect(computeC(runs)).toBeCloseTo(0.03, 10);
  });

  test("lista vazia → 0; valores negativos/NaN são tratados como 0", () => {
    expect(computeC([])).toBe(0);
    const runs = [
      run({ id: "r1", arm: "B1", costUsd: -5 }),
      run({ id: "r2", arm: "B1", totalCostUsd: Number.NaN, costUsd: 0.1 }),
    ];
    expect(computeC(runs)).toBeCloseTo(0.05, 10);
    expect(computeC(runs)).toBeGreaterThanOrEqual(0);
  });
});

describe("A15 — CEI", () => {
  test("C > 0: fórmula exata (Ps × Q) / C", () => {
    const runs = [
      run({ id: "r1", arm: "B1", success: true, quality: 0.8, totalCostUsd: 0.01 }),
      run({ id: "r2", arm: "B1", success: false, quality: 0.2, totalCostUsd: 0.02 }),
    ];
    const ps = computePs(runs)!;
    const q = computeQ(runs);
    const c = computeC(runs);
    expect(ps).toBe(0.5);
    expect(q).toBeCloseTo(0.8, 10);
    expect(c).toBeCloseTo(0.015, 10);
    expect(computeCei(runs)).toBeCloseTo((ps * q) / c, 10);
    expect(computeCeiFrom({ ps: 0.5, q: 0.8, c: 0.015 })).toBeCloseTo((0.5 * 0.8) / 0.015, 10);
  });

  test("C = 0 (modelo gratuito) → null, nunca divide por zero", () => {
    const runs = [
      run({ id: "r1", arm: "B1", success: true, quality: 1, costUsd: 0, totalCostUsd: 0 }),
    ];
    expect(computeC(runs)).toBe(0);
    expect(computeCei(runs)).toBeNull();
    expect(computeCeiFrom({ ps: 1, q: 1, c: 0 })).toBeNull();
    expect(computeCeiFrom({ ps: 1, q: 1, c: -1 })).toBeNull();
  });

  test("Ps = 0 com C > 0 → 0", () => {
    const runs = [run({ id: "r1", arm: "B1", success: false, totalCostUsd: 0.02 })];
    expect(computePs(runs)).toBe(0);
    expect(computeQ(runs)).toBe(0);
    expect(computeCei(runs)).toBe(0);
  });

  test("lista vazia → null; entradas nulas/não finitas → null", () => {
    expect(computeCei([])).toBeNull();
    expect(computeCeiFrom({ ps: null, q: 1, c: 1 })).toBeNull();
    expect(computeCeiFrom({ ps: 1, q: null, c: 1 })).toBeNull();
    expect(computeCeiFrom({ ps: 1, q: 1, c: null })).toBeNull();
    expect(computeCeiFrom({ ps: Number.NaN, q: 1, c: 1 })).toBeNull();
    expect(computeCeiFrom({ ps: 1, q: 1, c: Number.POSITIVE_INFINITY })).toBeNull();
  });
});

describe("A15 — deltas pareados", () => {
  test("sinais, empates e estatísticas determinísticas", () => {
    const control = [
      run({ id: "c1", arm: "B0", quality: 0.2 }),
      run({ id: "c2", arm: "B0", quality: 0.4 }),
      run({ id: "c3", arm: "B0", quality: 0.6 }),
      run({ id: "c4", arm: "B0", quality: 0.5 }),
    ];
    const experimental = [
      run({ id: "e1", arm: "B1", quality: 0.5 }), // +0.3
      run({ id: "e2", arm: "B1", quality: 0.4 }), // 0
      run({ id: "e3", arm: "B1", quality: 0.3 }), // -0.3
      run({ id: "e4", arm: "B1", quality: 0.7 }), // +0.2
    ];
    const summary = summarizePairedDeltas(control, experimental);
    expect(summary.n).toBe(4);
    expect(summary.wins).toBe(2);
    expect(summary.losses).toBe(1);
    expect(summary.ties).toBe(1);
    expect(summary.meanDelta).toBeCloseTo(0.05, 10);
    expect(summary.medianDelta).toBeCloseTo(0.1, 10);
    expect(summary.min).toBeCloseTo(-0.3, 10);
    expect(summary.max).toBeCloseTo(0.3, 10);
  });

  test("métrica default cai para sucesso 0/1 e aceita métrica customizada", () => {
    const control = [run({ id: "c1", arm: "B0", success: false }), run({ id: "c2", arm: "B0", success: true })];
    const experimental = [run({ id: "e1", arm: "B1", success: true }), run({ id: "e2", arm: "B1", success: true })];
    const summary = summarizePairedDeltas(control, experimental);
    expect(summary.wins).toBe(1);
    expect(summary.ties).toBe(1);
    expect(summary.meanDelta).toBe(0.5);

    const costSummary = summarizePairedDeltas(control, experimental, (item) => item.costUsd ?? 0);
    expect(costSummary.n).toBe(2);
    expect(costSummary.ties).toBe(2);
  });

  test("tamanhos diferentes lançam erro; lista vazia → zeros", () => {
    expect(() => summarizePairedDeltas([run({ id: "c1", arm: "B0" })], [])).toThrow();
    expect(summarizePairedDeltas([], [])).toEqual({
      n: 0,
      meanDelta: 0,
      medianDelta: 0,
      min: 0,
      max: 0,
      wins: 0,
      losses: 0,
      ties: 0,
    });
  });
});

describe("A15 — detecção de vazamento", () => {
  test("sem vazamento → count 0 e leaked false", () => {
    const result = detectLeakage("o agente entregou a função correta", ["segredo-oculto", "caso 123"]);
    expect(result).toEqual({ leaked: false, count: 0, terms: [], matches: [] });
  });

  test("detecta termos proibidos case-insensitive e sem diacríticos", () => {
    const result = detectLeakage("A resposta cita SEGREDO-OCULTO e também segredo-oculto; além de Ação Oculta!", [
      "segredo-oculto",
      "acao oculta",
      "ausente",
    ]);
    expect(result.leaked).toBe(true);
    expect(result.count).toBe(3);
    expect(result.terms).toEqual(["segredo-oculto", "acao oculta"]);
    expect(result.matches).toEqual([
      { term: "segredo-oculto", occurrences: 2 },
      { term: "acao oculta", occurrences: 1 },
    ]);
  });

  test("ignora termos vazios e não muta a entrada", () => {
    const text = "texto de exemplo";
    const terms = ["", "   ", "EXEMPLO"];
    const result = detectLeakage(text, terms);
    expect(result.count).toBe(1);
    expect(text).toBe("texto de exemplo");
    expect(terms).toEqual(["", "   ", "EXEMPLO"]);
  });
});

describe("A15 — determinismo", () => {
  test("mesma entrada → mesmo JSON", () => {
    const runs: A15RunResult[] = [
      run({ id: "r1", arm: "B1", success: true, quality: 0.9, totalCostUsd: 0.012 }),
      run({ id: "r2", arm: "B1", success: false, partialScore: 0.3, totalCostUsd: 0.008 }),
      run({ id: "r3", arm: "B1", success: true, quality: 0.7, totalCostUsd: 0.01 }),
    ];
    const snapshot = () =>
      JSON.stringify({
        ps: computePs(runs),
        q: computeQ(runs),
        c: computeC(runs),
        cei: computeCei(runs),
        deltas: summarizePairedDeltas(runs.slice(0, 2), runs.slice(1)),
        leakage: detectLeakage("Saída com TERMO proibido e termo proibido", ["termo proibido"]),
      });
    expect(snapshot()).toBe(snapshot());
  });
});
