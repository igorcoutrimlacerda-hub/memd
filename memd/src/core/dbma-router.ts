/**
 * Roteador de utilidade DBMA (D1) — módulo puro.
 * Sem store/config/rede/relógio/aleatoriedade: apenas aritmética determinística.
 */

/** Candidato a quadro nomeado, com as dimensões de utilidade já medidas pelo chamador. */
export interface BoardCandidate {
  /** Nome do quadro (identificador estável usado no desempate). */
  name: string;
  /** Relevância do quadro para a consulta atual. */
  relevance: number;
  /** Utilidade prática do conteúdo do quadro. */
  usefulness: number;
  /** Alinhamento com o objetivo ativo da sessão. */
  goal: number;
  /** Custo (tokens/ruído) de ler o quadro. */
  cost: number;
}

/** Pesos da fórmula linear de utilidade. */
export interface Weights {
  alpha: number;
  beta: number;
  gamma: number;
  delta: number;
}

/** Pesos padrão: relevance + usefulness + 0.5*goal - 0.5*cost. */
export const DEFAULT_WEIGHTS: Weights = Object.freeze({
  alpha: 1,
  beta: 1,
  gamma: 0.5,
  delta: 0.5,
});

/** Opções de ordenação (todas determinísticas). */
export interface RankOptions {
  /** Limita a quantidade de quadros devolvidos (inteiro >= 0). */
  limit?: number;
}

/** Quadro candidato com o score calculado. */
export interface RankedBoard {
  name: string;
  score: number;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Valida um peso: precisa ser número finito e não negativo. */
function checkWeight(label: string, value: unknown): number {
  if (!isFiniteNumber(value)) {
    throw new Error(`dbma-router: peso '${label}' inválido (deve ser número finito, recebido ${String(value)})`);
  }
  if (value < 0) {
    throw new Error(`dbma-router: peso '${label}' inválido (deve ser >= 0, recebido ${value})`);
  }
  return value;
}

/** Valida e devolve os quatro pesos, aplicando os padrões quando ausentes. */
function resolveWeights(weights?: Partial<Weights>): Weights {
  const source = weights ?? DEFAULT_WEIGHTS;
  if (source === null || typeof source !== "object") {
    throw new Error("dbma-router: pesos inválidos (deve ser objeto com alpha, beta, gamma, delta)");
  }
  return {
    alpha: checkWeight("alpha", source.alpha ?? DEFAULT_WEIGHTS.alpha),
    beta: checkWeight("beta", source.beta ?? DEFAULT_WEIGHTS.beta),
    gamma: checkWeight("gamma", source.gamma ?? DEFAULT_WEIGHTS.gamma),
    delta: checkWeight("delta", source.delta ?? DEFAULT_WEIGHTS.delta),
  };
}

/** Valida um campo numérico do candidato: precisa ser número finito. */
function checkField(boardName: string, field: string, value: unknown): number {
  if (!isFiniteNumber(value)) {
    throw new Error(
      `dbma-router: campo '${field}' do quadro '${boardName}' inválido (deve ser número finito, recebido ${String(value)})`,
    );
  }
  return value;
}

/** Valida um candidato e devolve os campos numéricos já checados. */
function resolveCandidate(candidate: BoardCandidate): {
  name: string;
  relevance: number;
  usefulness: number;
  goal: number;
  cost: number;
} {
  if (candidate === null || typeof candidate !== "object") {
    throw new Error("dbma-router: candidato inválido (deve ser objeto BoardCandidate)");
  }
  if (typeof candidate.name !== "string" || candidate.name.trim() === "") {
    throw new Error("dbma-router: candidato inválido ('name' deve ser string não vazia)");
  }
  const name = candidate.name;
  return {
    name,
    relevance: checkField(name, "relevance", candidate.relevance),
    usefulness: checkField(name, "usefulness", candidate.usefulness),
    goal: checkField(name, "goal", candidate.goal),
    cost: checkField(name, "cost", candidate.cost),
  };
}

/** Limita o score ao intervalo [0, 1]. */
function clamp01(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * Score de utilidade de um quadro: `clamp(alpha*relevance + beta*usefulness + gamma*goal - delta*cost, 0, 1)`.
 * Determinístico e puro; lança Error se pesos ou campos estiverem fora do domínio válido.
 */
export function scoreBoard(candidate: BoardCandidate, weights: Weights = DEFAULT_WEIGHTS): number {
  const w = resolveWeights(weights);
  const c = resolveCandidate(candidate);
  const raw = w.alpha * c.relevance + w.beta * c.usefulness + w.gamma * c.goal - w.delta * c.cost;
  return clamp01(raw);
}

/** Comparação por code point: ordem total e independente de locale/ICU. */
function compareName(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Ordena os quadros por score decrescente, com desempate alfabético por `name`.
 * `opts.limit` corta o resultado depois da ordenação. Lista vazia devolve `[]`.
 */
export function rankBoards(
  candidates: readonly BoardCandidate[],
  weights: Weights = DEFAULT_WEIGHTS,
  opts: RankOptions = {},
): RankedBoard[] {
  if (!Array.isArray(candidates)) {
    throw new Error("dbma-router: 'candidates' deve ser um array de BoardCandidate");
  }
  const w = resolveWeights(weights);
  const limit = opts.limit;
  if (limit !== undefined) {
    if (!isFiniteNumber(limit) || !Number.isInteger(limit) || limit < 0) {
      throw new Error(`dbma-router: 'limit' inválido (deve ser inteiro >= 0, recebido ${String(limit)})`);
    }
  }

  const scored: RankedBoard[] = candidates.map((candidate) => {
    const c = resolveCandidate(candidate);
    const raw = w.alpha * c.relevance + w.beta * c.usefulness + w.gamma * c.goal - w.delta * c.cost;
    return { name: c.name, score: clamp01(raw) };
  });

  scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    return compareName(a.name, b.name);
  });

  if (limit === undefined) return scored;
  return scored.slice(0, limit);
}
