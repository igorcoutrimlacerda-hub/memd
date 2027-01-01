/**
 * Regra "Refresh da memória" — módulo PURO (sem I/O, sem rede, sem relógio).
 *
 * - `normalizeRefreshConfig`: config/options + env `MEMORIA_REFRESH_*` (inválido → default).
 * - `estimateContextTokens`: estimativa barata (~4 chars/token) do contexto alvo.
 * - `createRefreshState`: decisão determinística de refresh por sessão
 *   (`compaction` tem precedência e consome a pendência; `threshold` = 1 forçado por turno).
 * - `formatRefreshLine` / `appendRefreshLine`: linha FATO `memoria-refresh-pendente: ...`
 *   anexada SOMENTE ao bloco dinâmico (nunca ao estável/system/canônico).
 */

/** Prefixo canônico da linha FATO injetada no bloco dinâmico. */
export const REFRESH_LINE_PREFIX = "memoria-refresh-pendente:";

/** Tamanho máximo (chars) da linha de refresh. */
export const MAX_REFRESH_LINE_CHARS = 120;

export interface RefreshConfig {
  /** Liga/desliga a linha de refresh pendente (default true). */
  enabled: boolean;
  /** Fração da janela do modelo que dispara o refresh forçado (default 0.6). */
  thresholdRatio: number;
  /** Janela de contexto do modelo em tokens (default 128000). */
  contextWindowTokens: number;
  /** Máximo de refreshes forçados por ciclo/turno (default 1). */
  maxForcedPerCycle: number;
}

export const DEFAULT_REFRESH: Readonly<RefreshConfig> = {
  enabled: true,
  thresholdRatio: 0.6,
  contextWindowTokens: 128000,
  maxForcedPerCycle: 1,
};

export type RefreshReason = "compaction" | "threshold";

export interface RefreshDecision {
  reason: RefreshReason;
  tokens?: number;
}

export interface RefreshObservation {
  sessionID: string;
  messageID?: string;
  tokens: number;
}

export interface RefreshState {
  /** Marca que o contexto desta sessão foi compactado (próximo `observe` devolve `compaction`). */
  noteCompaction(sessionID: string): void;
  /** Decide se há refresh pendente para este contexto (1 decisão por chamada; consome a pendência). */
  observe(input: RefreshObservation): RefreshDecision | null;
  /** Ajusta a config efetiva (ex.: `config.refresh` do plugin). Não apaga o estado das sessões. */
  configure(config: Partial<RefreshConfig>): void;
  /** Descarta o estado (útil em testes). */
  reset(sessionID?: string): void;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function boolLike(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "" || normalized === "default") return fallback;
    return normalized !== "false" && normalized !== "0" && normalized !== "no";
  }
  return fallback;
}

function numLike(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** Inteiro não-negativo (floor) ou `fallback` quando ausente/inválido/negativo. */
function nonNegativeIntOr(value: unknown, fallback: number): number {
  const parsed = numLike(value);
  return parsed !== undefined && parsed >= 0 ? Math.floor(parsed) : fallback;
}

/** Inteiro estritamente positivo (floor) ou `fallback` quando ausente/inválido/≤0. */
function positiveIntOr(value: unknown, fallback: number): number {
  const parsed = numLike(value);
  return parsed !== undefined && parsed > 0 ? Math.floor(parsed) : fallback;
}

/** Como `positiveIntOr`, mas aceita SOMENTE número finito (não faz parse de string). */
function positiveNumberIntOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/**
 * Normaliza `refresh` (options/arquivo) com override por env:
 * `MEMORIA_REFRESH_ENABLED`, `MEMORIA_REFRESH_THRESHOLD_RATIO`,
 * `MEMORIA_REFRESH_CONTEXT_WINDOW_TOKENS`. Inválido/ausente → default.
 */
export function normalizeRefreshConfig(
  value: unknown,
  env: Record<string, string | undefined> = {},
): RefreshConfig {
  const raw = asRecord(value);

  const ratioRaw = numLike(env.MEMORIA_REFRESH_THRESHOLD_RATIO ?? raw.thresholdRatio);
  const thresholdRatio =
    ratioRaw !== undefined && ratioRaw > 0 && ratioRaw <= 1 ? ratioRaw : DEFAULT_REFRESH.thresholdRatio;

  return {
    enabled: boolLike(env.MEMORIA_REFRESH_ENABLED ?? raw.enabled, DEFAULT_REFRESH.enabled),
    thresholdRatio,
    contextWindowTokens: positiveIntOr(
      env.MEMORIA_REFRESH_CONTEXT_WINDOW_TOKENS ?? raw.contextWindowTokens,
      DEFAULT_REFRESH.contextWindowTokens,
    ),
    maxForcedPerCycle: nonNegativeIntOr(raw.maxForcedPerCycle, DEFAULT_REFRESH.maxForcedPerCycle),
  };
}

/**
 * Estimativa barata do tamanho do contexto alvo: (chars de `system[].text` +
 * `JSON.stringify(messages)`) / 4, inteiro ≥ 0. Tolerante a campos ausentes/inválidos.
 */
export function estimateContextTokens(target: unknown): number {
  if (target === null || target === undefined || typeof target !== "object") return 0;
  const record = target as { system?: unknown; messages?: unknown };
  let chars = 0;
  if (Array.isArray(record.system)) {
    for (const part of record.system) {
      const text = part !== null && typeof part === "object" ? (part as { text?: unknown }).text : undefined;
      if (typeof text === "string") chars += text.length;
    }
  }
  if (record.messages !== undefined) {
    try {
      const serialized = JSON.stringify(record.messages);
      if (typeof serialized === "string") chars += serialized.length;
    } catch {
      // payload não serializável (ex.: referência circular): ignora a parte de mensagens
    }
  }
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.floor(chars / 4);
}

/**
 * Estado determinístico do refresh por sessão.
 * - `compaction` tem precedência e consome a pendência (1 injeção por compactação);
 * - `threshold` quando `tokens ≥ thresholdRatio × contextWindowTokens` e o contador
 *   forçado do turno ainda não atingiu `maxForcedPerCycle` (default 1 por messageID/turno;
 *   o contador zera quando o `messageID` muda).
 */
interface SessionEntry {
  compacted: boolean;
  messageID: string | undefined;
  forcedCount: number;
}

export function createRefreshState(initial: Partial<RefreshConfig> = {}): RefreshState {
  let config: RefreshConfig = normalizeRefreshConfig(initial, {});
  const entries = new Map<string, SessionEntry>();

  const entryFor = (sessionID: string): SessionEntry => {
    let entry = entries.get(sessionID);
    if (!entry) {
      entry = { compacted: false, messageID: undefined, forcedCount: 0 };
      entries.set(sessionID, entry);
    }
    return entry;
  };

  const decideThreshold = (entry: SessionEntry, tokens: unknown): RefreshDecision | null => {
    if (config.maxForcedPerCycle <= 0) return null;
    if (entry.forcedCount >= config.maxForcedPerCycle) return null;
    const tokensCount = nonNegativeIntOr(tokens, 0);
    if (tokensCount < config.thresholdRatio * config.contextWindowTokens) return null;
    entry.forcedCount += 1;
    return { reason: "threshold", tokens: tokensCount };
  };

  return {
    noteCompaction(sessionID: string): void {
      const key = typeof sessionID === "string" ? sessionID : "";
      if (!key) return;
      entryFor(key).compacted = true;
    },

    observe(input: RefreshObservation): RefreshDecision | null {
      const key = typeof input?.sessionID === "string" ? input.sessionID : "";
      if (!key) return null;
      const entry = entryFor(key);
      if (entry.messageID !== input.messageID) {
        entry.messageID = input.messageID;
        entry.forcedCount = 0;
      }
      if (!config.enabled) return null;
      if (entry.compacted) {
        entry.compacted = false;
        return { reason: "compaction" };
      }
      return decideThreshold(entry, input.tokens);
    },

    configure(next: Partial<RefreshConfig>): void {
      config = normalizeRefreshConfig({ ...config, ...asRecord(next) }, {});
    },

    reset(sessionID?: string): void {
      if (typeof sessionID === "string" && sessionID.length > 0) entries.delete(sessionID);
      else entries.clear();
    },
  };
}

function clampLine(line: string): string {
  return line.length > MAX_REFRESH_LINE_CHARS ? line.slice(0, MAX_REFRESH_LINE_CHARS) : line;
}

/**
 * Linha FATO do refresh pendente (≤120 chars):
 * `memoria-refresh-pendente: reason=compaction` ou
 * `memoria-refresh-pendente: reason=threshold tokens=<n>/<janela>`.
 */
export function formatRefreshLine(reason: RefreshReason, tokens?: number, window?: number): string {
  if (reason === "threshold") {
    const used = positiveNumberIntOr(tokens, 0);
    const total = positiveNumberIntOr(window, DEFAULT_REFRESH.contextWindowTokens);
    return clampLine(`${REFRESH_LINE_PREFIX} reason=threshold tokens=${used}/${total}`);
  }
  return `${REFRESH_LINE_PREFIX} reason=compaction`;
}

/**
 * Anexa a linha de refresh AO FINAL do texto do bloco dinâmico (nunca ao estável/system).
 * Idempotente: reescreve a linha de refresh pendente existente em vez de duplicar.
 */
export function appendRefreshLine(dynamicText: string, line: string): string {
  const trimmed = typeof line === "string" ? line.trim() : "";
  const base = typeof dynamicText === "string" ? dynamicText : "";
  if (!trimmed) return base;
  const next = clampLine(trimmed);
  const kept = base
    .split("\n")
    .filter((item) => !item.trim().startsWith(REFRESH_LINE_PREFIX))
    .join("\n")
    .trimEnd();
  return kept.length > 0 ? `${kept}\n\n${next}` : next;
}
