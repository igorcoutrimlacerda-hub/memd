import { describe, expect, test } from "bun:test";
import {
  DEFAULT_WEIGHTS,
  rankBoards,
  scoreBoard,
  type BoardCandidate,
  type Weights,
} from "../src/core/dbma-router.ts";

/** Candidato de base; cada teste ajusta só o que importa. */
function board(name: string, relevance: number, usefulness: number, goal: number, cost: number): BoardCandidate {
  return { name, relevance, usefulness, goal, cost };
}

describe("D1 dbma-router (módulo puro)", () => {
  test("DEFAULT_WEIGHTS tem os valores do plano", () => {
    expect(DEFAULT_WEIGHTS).toEqual({ alpha: 1, beta: 1, gamma: 0.5, delta: 0.5 });
  });

  test("scoreBoard aplica a fórmula linear com os pesos padrão", () => {
    // 1*0.5 + 1*0.3 + 0.5*0.4 - 0.5*0.2 = 0.9
    expect(scoreBoard(board("a", 0.5, 0.3, 0.4, 0.2))).toBeCloseTo(0.9, 10);
    // 1*0.1 + 1*0.2 + 0.5*0.0 - 0.5*0.1 = 0.25
    expect(scoreBoard(board("b", 0.1, 0.2, 0, 0.1))).toBeCloseTo(0.25, 10);
    // Custo alto derruba o score: 0.2 + 0.2 + 0.1 - 0.5*1.0 = 0
    expect(scoreBoard(board("c", 0.2, 0.2, 0.2, 1))).toBeCloseTo(0, 10);
  });

  test("scoreBoard respeita pesos customizados", () => {
    const weights: Weights = { alpha: 2, beta: 0, gamma: 1, delta: 1 };
    // 2*0.1 + 0*0.9 + 1*0.3 - 1*0.2 = 0.3
    expect(scoreBoard(board("a", 0.1, 0.9, 0.3, 0.2), weights)).toBeCloseTo(0.3, 10);
    const onlyCost: Weights = { alpha: 0, beta: 0, gamma: 0, delta: 0 };
    expect(scoreBoard(board("a", 1, 1, 1, 0), onlyCost)).toBe(0);
  });

  test("scoreBoard faz clamp no intervalo [0, 1]", () => {
    // Teto: 1 + 1 + 0.5 - 0 = 2.5 → 1
    expect(scoreBoard(board("alto", 1, 1, 1, 0))).toBe(1);
    expect(scoreBoard(board("alto2", 5, 5, 5, 0))).toBe(1);
    // Piso: 0 + 0 + 0 - 0.5*4 = -2 → 0
    expect(scoreBoard(board("baixo", 0, 0, 0, 4))).toBe(0);
    expect(scoreBoard(board("baixo2", 0, 0, 0, 100))).toBe(0);

    // Varredura: nenhum score escapa de [0, 1].
    for (let i = 0; i < 50; i++) {
      const value = scoreBoard(board(`n${i}`, i / 50, 1 - i / 50, (i % 10) / 10, (i % 7) / 7));
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
  });

  test("scoreBoard não muta o candidato nem os pesos", () => {
    const candidate = board("a", 0.5, 0.3, 0.4, 0.2);
    const weights: Weights = { alpha: 1, beta: 1, gamma: 0.5, delta: 0.5 };
    const snapshotCandidate = JSON.stringify(candidate);
    const snapshotWeights = JSON.stringify(weights);
    scoreBoard(candidate, weights);
    expect(JSON.stringify(candidate)).toBe(snapshotCandidate);
    expect(JSON.stringify(weights)).toBe(snapshotWeights);
  });

  test("rankBoards ordena por score decrescente", () => {
    const candidates = [
      board("meio", 0.1, 0.1, 0.1, 0.1), // 0.2
      board("projeto", 0.4, 0.4, 0.4, 0.2), // 0.9
      board("zeta", 0.2, 0.2, 0.2, 0.2), // 0.4
      board("alpha", 0.3, 0.3, 0.3, 0.2), // 0.65
    ];
    const ranked = rankBoards(candidates);
    expect(ranked.map((r) => r.name)).toEqual(["projeto", "alpha", "zeta", "meio"]);
    expect(ranked[0]!.score).toBeCloseTo(0.9, 10);
    expect(ranked[1]!.score).toBeCloseTo(0.65, 10);
    expect(ranked[2]!.score).toBeCloseTo(0.4, 10);
    expect(ranked[3]!.score).toBeCloseTo(0.2, 10);
    // O array de entrada não é reordenado.
    expect(candidates.map((c) => c.name)).toEqual(["meio", "projeto", "zeta", "alpha"]);
  });

  test("rankBoards desempata pelo nome em ordem alfabética", () => {
    const tied = [
      board("zeta", 0.5, 0.5, 0, 0.5),
      board("alfa", 0.5, 0.5, 0, 0.5),
      board("Meio", 0.5, 0.5, 0, 0.5),
      board("beta", 0.5, 0.5, 0, 0.5),
    ];
    // Todos com score idêntico (0.5 + 0.5 + 0 - 0.25 = 0.75).
    for (const c of tied) expect(scoreBoard(c)).toBeCloseTo(0.75, 10);
    // Ordem por code point: maiúsculas antes de minúsculas (determinístico, sem locale).
    expect(rankBoards(tied).map((r) => r.name)).toEqual(["Meio", "alfa", "beta", "zeta"]);
    // Embaralhando a entrada (reverso), o resultado é o mesmo.
    expect(rankBoards([...tied].reverse()).map((r) => r.name)).toEqual(["Meio", "alfa", "beta", "zeta"]);
  });

  test("rankBoards é determinístico em 100 execuções", () => {
    const candidates = [
      board("projeto-x", 0.42, 0.37, 0.29, 0.13),
      board("plano", 0.11, 0.9, 0.05, 0.4),
      board(" memoria ", 0.7, 0.2, 0.6, 0.1),
      board("empate-a", 0.5, 0.5, 0, 0.5),
      board("empate-b", 0.5, 0.5, 0, 0.5),
      board("custo-alto", 0.9, 0.9, 0.9, 3),
      board("vazio", 0, 0, 0, 0),
    ];
    const first = JSON.stringify(rankBoards(candidates));
    for (let i = 0; i < 100; i++) {
      expect(JSON.stringify(rankBoards(candidates))).toBe(first);
      expect(JSON.stringify(rankBoards(candidates, DEFAULT_WEIGHTS))).toBe(first);
    }
    // Scores também são estáveis individualmente.
    for (const candidate of candidates) {
      const expected = scoreBoard(candidate);
      for (let i = 0; i < 100; i++) expect(scoreBoard(candidate)).toBe(expected);
    }
  });

  test("rankBoards devolve [] para lista vazia", () => {
    expect(rankBoards([])).toEqual([]);
    expect(rankBoards([], DEFAULT_WEIGHTS)).toEqual([]);
    expect(rankBoards([], DEFAULT_WEIGHTS, { limit: 5 })).toEqual([]);
  });

  test("rankBoards aplica limit após a ordenação", () => {
    const candidates = [
      board("zeta", 0.2, 0.2, 0.2, 0.2),
      board("alpha", 0.3, 0.3, 0.3, 0.2),
      board("projeto", 0.4, 0.4, 0.4, 0.2),
    ];
    expect(rankBoards(candidates, DEFAULT_WEIGHTS, { limit: 2 }).map((r) => r.name)).toEqual(["projeto", "alpha"]);
    expect(rankBoards(candidates, DEFAULT_WEIGHTS, { limit: 0 })).toEqual([]);
    expect(rankBoards(candidates, DEFAULT_WEIGHTS, { limit: 99 })).toHaveLength(3);
  });

  test("pesos inválidos lançam erro com mensagem clara", () => {
    const c = board("a", 0.5, 0.3, 0.4, 0.2);

    expect(() => scoreBoard(c, { alpha: Number.NaN, beta: 1, gamma: 1, delta: 1 })).toThrow(/peso 'alpha'/);
    expect(() => scoreBoard(c, { alpha: 1, beta: Number.NaN, gamma: 1, delta: 1 })).toThrow(/peso 'beta'/);
    expect(() => scoreBoard(c, { alpha: 1, beta: 1, gamma: Number.NaN, delta: 1 })).toThrow(/peso 'gamma'/);
    expect(() => scoreBoard(c, { alpha: 1, beta: 1, gamma: 1, delta: Number.NaN })).toThrow(/peso 'delta'/);

    expect(() => scoreBoard(c, { alpha: -1, beta: 1, gamma: 1, delta: 1 })).toThrow(/>= 0/);
    expect(() => scoreBoard(c, { alpha: 1, beta: -0.1, gamma: 1, delta: 1 })).toThrow(/>= 0/);
    expect(() => scoreBoard(c, { alpha: 1, beta: 1, gamma: -2, delta: 1 })).toThrow(/>= 0/);
    expect(() => scoreBoard(c, { alpha: 1, beta: 1, gamma: 1, delta: -5 })).toThrow(/>= 0/);

    expect(() => scoreBoard(c, { alpha: Number.POSITIVE_INFINITY, beta: 1, gamma: 1, delta: 1 })).toThrow(
      /número finito/,
    );
    expect(() => scoreBoard(c, { alpha: 1, beta: Number.NEGATIVE_INFINITY, gamma: 1, delta: 1 })).toThrow(
      /número finito/,
    );

    // rankBoards valida os pesos antes de ordenar.
    expect(() => rankBoards([c], { alpha: Number.NaN, beta: 1, gamma: 1, delta: 1 })).toThrow(/peso 'alpha'/);
    expect(() => rankBoards([c], { alpha: -1, beta: 1, gamma: 1, delta: 1 })).toThrow(/>= 0/);
  });

  test("campos não finitos do candidato lançam erro", () => {
    expect(() => scoreBoard(board("a", Number.NaN, 0, 0, 0))).toThrow(/campo 'relevance' do quadro 'a'/);
    expect(() => scoreBoard(board("b", 0, Number.POSITIVE_INFINITY, 0, 0))).toThrow(/campo 'usefulness' do quadro 'b'/);
    expect(() => scoreBoard(board("c", 0, 0, Number.NaN, 0))).toThrow(/campo 'goal' do quadro 'c'/);
    expect(() => scoreBoard(board("d", 0, 0, 0, Number.NEGATIVE_INFINITY))).toThrow(/campo 'cost' do quadro 'd'/);
    expect(() => rankBoards([board("ok", 0.1, 0.1, 0.1, 0.1), board("ruim", Number.NaN, 0, 0, 0)])).toThrow(
      /campo 'relevance' do quadro 'ruim'/,
    );
  });

  test("opções e candidatos malformados lançam erro", () => {
    expect(() => rankBoards([board("a", 0.1, 0.1, 0.1, 0.1)], DEFAULT_WEIGHTS, { limit: -1 })).toThrow(/limit/);
    expect(() => rankBoards([board("a", 0.1, 0.1, 0.1, 0.1)], DEFAULT_WEIGHTS, { limit: 1.5 })).toThrow(/limit/);
    expect(() => scoreBoard(board("   ", 0.1, 0.1, 0.1, 0.1))).toThrow(/name/);
  });
});
