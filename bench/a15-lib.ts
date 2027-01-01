/**
 * Biblioteca pura da fase de medição A15 (pré-registro em `docs/PROTOCOLO-A15.md`).
 *
 * Funções determinísticas, sem fs/rede/LLM/relógio/aleatoriedade:
 *  - `computePs`: taxa de sucesso por run (todos os testes obrigatórios aprovados);
 *  - `computeQ`: qualidade média [0,1] nos runs bem-sucedidos;
 *  - `computeC`: custo médio por tarefa tentada (inclui falhas e agentes auxiliares);
 *  - `computeCei` / `computeCeiFrom`: (Ps × Q) / C, somente quando C > 0; C <= 0 → null;
 *  - `summarizePairedDeltas`: deltas pareados (experimental − controle) por índice;
 *  - `detectLeakage`: detecção determinística e sem efeitos colaterais de termos proibidos.
 *
 * Nenhuma destas funções afirma ganho cognitivo: elas apenas calculam as métricas
 * pré-registradas sobre resultados observados.
 */

// ---------------------------------------------------------------------------
// Tipos
// ---------------------------------------------------------------------------

/** Tokens opcionais reportados por run (campos seguem `bench/ab-harness-lib.ts`). */
export interface A15RunTokens {
  input?: number;
  output?: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
  total?: number;
  totalWithCache?: number;
}

/** Resultado observado de um run A15 (uma tentativa de tarefa em um braço/fase). */
export interface A15RunResult {
  /** Identificador único/determinístico do run. */
  id: string;
  /** Braço experimental (ex.: `B0`, `B1`, `control`, `experimental`). */
  arm: string;
  /** Fase/missão (ex.: `E001-session1`, `E002-missionA`). */
  phase?: string;
  /** Identificador da tarefa, quando houver. */
  taskId?: string;
  /** Repetição (1-based), quando houver. */
  repetition?: number;
  /** `true` somente se todos os testes ocultos obrigatórios foram aprovados. */
  success: boolean;
  /** Resultado explícito dos testes obrigatórios; `false` invalida `success === true`. */
  mandatoryPassed?: boolean;
  /** Score parcial normalizado [0,1] de testes/critérios ocultos. */
  partialScore?: number;
  /** Qualidade normalizada [0,1] usada em Q (fallback: `partialScore`, depois 1). */
  quality?: number;
  /** Custo reportado pelo provedor em USD (0 em modelo gratuito). */
  costUsd?: number;
  /** Custo total do run em USD, incluindo agentes auxiliares; tem precedência sobre `costUsd`. */
  totalCostUsd?: number;
  tokens?: A15RunTokens;
  durationMs?: number;
  steps?: number;
  tools?: number;
  retries?: number;
  /** Número de agentes/LLM calls auxiliares envolvidos no run. */
  agentCount?: number;
}

/** Resumo de deltas pareados (experimental − controle), campo a campo. */
export interface PairedDeltaSummary {
  n: number;
  meanDelta: number;
  medianDelta: number;
  min: number;
  max: number;
  wins: number;
  losses: number;
  ties: number;
}

/** Uma entrada de vazamento: termo proibido distinto e nº de ocorrências. */
export interface LeakageMatch {
  term: string;
  occurrences: number;
}

/** Resultado de `detectLeakage`. `count` = total de ocorrências somadas. */
export interface LeakageResult {
  leaked: boolean;
  count: number;
  terms: string[];
  matches: LeakageMatch[];
}

export interface CeiInput {
  ps: number | null | undefined;
  q: number | null | undefined;
  c: number | null | undefined;
}

// ---------------------------------------------------------------------------
// Utilidades internas (puras)
// ---------------------------------------------------------------------------

const DELTA_DECIMALS = 6;
const DELTA_FACTOR = 10 ** DELTA_DECIMALS;

function roundDelta(value: number): number {
  return Math.round(value * DELTA_FACTOR) / DELTA_FACTOR;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * Um run conta como bem-sucedido para Ps quando `success === true` e os testes
 * obrigatórios não foram explicitamente reprovados (`mandatoryPassed !== false`).
 */
export function isSuccessfulRun(run: A15RunResult): boolean {
  return run.success === true && run.mandatoryPassed !== false;
}

/**
 * Custo do run: `totalCostUsd ?? costUsd ?? 0` (valores ausentes/não finitos
 * caem para o próximo fallback), nunca negativo; sem valor válido → 0.
 */
export function runCostUsd(run: A15RunResult): number {
  for (const raw of [run.totalCostUsd, run.costUsd]) {
    if (raw === undefined || !Number.isFinite(raw)) continue;
    return Math.max(0, raw);
  }
  return 0;
}

function successfulRunQuality(run: A15RunResult): number {
  if (run.quality !== undefined) return clamp01(run.quality);
  if (run.partialScore !== undefined) return clamp01(run.partialScore);
  return 1;
}

/** Normalização simples para matching: minúsculas, sem diacríticos, espaços colapsados. */
export function normalizeLeakageText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// Métricas pré-registradas
// ---------------------------------------------------------------------------

/**
 * `Ps`: proporção de runs com `success === true` (e testes obrigatórios aprovados).
 * Retorna `null` quando a lista está vazia (nenhuma tentativa).
 */
export function computePs(runs: readonly A15RunResult[]): number | null {
  if (runs.length === 0) return null;
  const successes = runs.filter(isSuccessfulRun).length;
  return successes / runs.length;
}

/**
 * `Q`: média de `quality` (clamped [0,1]) nos runs bem-sucedidos.
 * Fallbacks por run bem-sucedido: `quality` → `partialScore` → `1`.
 * Sem nenhum run bem-sucedido, retorna `0` (documentado no protocolo; nunca NaN).
 */
export function computeQ(runs: readonly A15RunResult[]): number {
  const successful = runs.filter(isSuccessfulRun);
  if (successful.length === 0) return 0;
  const total = successful.reduce((sum, run) => sum + successfulRunQuality(run), 0);
  return total / successful.length;
}

/**
 * `C`: custo médio (USD) por tarefa tentada, incluindo falhas e agentes auxiliares.
 * Usa `totalCostUsd` com fallback para `costUsd` (ausente/não finito → próximo
 * fallback; sem valor válido → 0), nunca negativo. Lista vazia → `0`.
 */
export function computeC(runs: readonly A15RunResult[]): number {
  if (runs.length === 0) return 0;
  const total = runs.reduce((sum, run) => sum + runCostUsd(run), 0);
  return total / runs.length;
}

/**
 * `CEI = (Ps × Q) / C` com entrada explícita.
 * Retorna `null` quando `c <= 0` (nunca divide por zero), quando `c` não é finito
 * ou quando `ps`/`q` são `null`/`undefined`/não finitos.
 */
export function computeCeiFrom(input: CeiInput): number | null {
  const { ps, q, c } = input;
  if (ps === null || ps === undefined || !Number.isFinite(ps)) return null;
  if (q === null || q === undefined || !Number.isFinite(q)) return null;
  if (c === null || c === undefined || !Number.isFinite(c)) return null;
  if (c <= 0) return null;
  return (ps * q) / c;
}

/**
 * `CEI = (Ps × Q) / C` sobre uma lista de runs.
 * Lista vazia → `null`; `C <= 0` (ex.: modelo gratuito com custo 0) → `null`.
 * Com `C = 0`, usar proxies tokens/qualidade e tempo/qualidade (ver protocolo).
 */
export function computeCei(runs: readonly A15RunResult[]): number | null {
  if (runs.length === 0) return null;
  return computeCeiFrom({ ps: computePs(runs), q: computeQ(runs), c: computeC(runs) });
}

// ---------------------------------------------------------------------------
// Deltas pareados
// ---------------------------------------------------------------------------

/** Métrica default para deltas pareados: `quality`, depois `partialScore`, depois 0/1 de sucesso. */
export function defaultPairedMetric(run: A15RunResult): number {
  if (run.quality !== undefined) return run.quality;
  if (run.partialScore !== undefined) return run.partialScore;
  return run.success ? 1 : 0;
}

/**
 * Deltas pareados determinísticos `experimental[i] − control[i]`.
 *
 * Pareamento **por índice** após validar tamanhos iguais (lança `Error` se
 * diferentes). A métrica default é `defaultPairedMetric`; pode ser substituída
 * por `metric`. Valores não finitos lançam `Error`. Deltas são arredondados a
 * 6 casas para classificar empates (`ties = delta === 0`).
 * Lista vazia → todos os campos numéricos 0 (n=0).
 */
export function summarizePairedDeltas(
  control: readonly A15RunResult[],
  experimental: readonly A15RunResult[],
  metric: (run: A15RunResult) => number = defaultPairedMetric,
): PairedDeltaSummary {
  if (control.length !== experimental.length) {
    throw new Error(
      `summarizePairedDeltas exige tamanhos iguais (controle=${control.length}, experimental=${experimental.length})`,
    );
  }
  const n = control.length;
  if (n === 0) {
    return { n: 0, meanDelta: 0, medianDelta: 0, min: 0, max: 0, wins: 0, losses: 0, ties: 0 };
  }

  const deltas: number[] = [];
  let wins = 0;
  let losses = 0;
  let ties = 0;
  for (let index = 0; index < n; index++) {
    const controlValue = metric(control[index]!);
    const experimentalValue = metric(experimental[index]!);
    if (!Number.isFinite(controlValue) || !Number.isFinite(experimentalValue)) {
      throw new Error(`valor não finito no pareamento índice ${index}`);
    }
    const delta = roundDelta(experimentalValue - controlValue);
    deltas.push(delta);
    if (delta > 0) wins++;
    else if (delta < 0) losses++;
    else ties++;
  }

  const sorted = [...deltas].sort((a, b) => a - b);
  const meanDelta = roundDelta(deltas.reduce((sum, value) => sum + value, 0) / n);
  const middle = Math.floor(n / 2);
  const medianDelta =
    n % 2 === 1 ? sorted[middle]! : roundDelta((sorted[middle - 1]! + sorted[middle]!) / 2);

  return {
    n,
    meanDelta,
    medianDelta,
    min: sorted[0]!,
    max: sorted[n - 1]!,
    wins,
    losses,
    ties,
  };
}

// ---------------------------------------------------------------------------
// Detecção de vazamento
// ---------------------------------------------------------------------------

/**
 * Detecta termos proibidos em `text` (case-insensitive, sem diacríticos, espaços
 * normalizados; substring literal, não regex). Termos vazios/só espaços são ignorados.
 * Termos distintos são reportados na ordem de `forbiddenTerms` (sem duplicatas).
 * `count` = total de ocorrências somadas; `leaked` = `count > 0`.
 * Função pura: não altera `text` nem `forbiddenTerms`.
 */
export function detectLeakage(text: string, forbiddenTerms: readonly string[]): LeakageResult {
  const haystack = normalizeLeakageText(text);
  const seen = new Set<string>();
  const matches: LeakageMatch[] = [];
  let count = 0;
  for (const rawTerm of forbiddenTerms) {
    const term = normalizeLeakageText(rawTerm);
    if (term.length === 0 || seen.has(term)) continue;
    seen.add(term);
    let occurrences = 0;
    let from = 0;
    while (from <= haystack.length - term.length) {
      const found = haystack.indexOf(term, from);
      if (found === -1) break;
      occurrences++;
      from = found + term.length;
    }
    if (occurrences > 0) {
      count += occurrences;
      matches.push({ term: rawTerm, occurrences });
    }
  }
  return {
    leaked: count > 0,
    count,
    terms: matches.map((match) => match.term),
    matches,
  };
}
