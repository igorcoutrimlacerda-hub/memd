import { describe, expect, test } from "bun:test";
import {
  DEFAULT_REFRESH,
  MAX_REFRESH_LINE_CHARS,
  REFRESH_LINE_PREFIX,
  appendRefreshLine,
  createRefreshState,
  estimateContextTokens,
  formatRefreshLine,
  normalizeRefreshConfig,
} from "../src/refresh.ts";

describe("refresh — normalizeRefreshConfig", () => {
  test("ausente/inválido usa DEFAULT_REFRESH", () => {
    expect(normalizeRefreshConfig(undefined)).toEqual(DEFAULT_REFRESH);
    expect(normalizeRefreshConfig(null)).toEqual(DEFAULT_REFRESH);
    expect(normalizeRefreshConfig("lixo")).toEqual(DEFAULT_REFRESH);
    expect(normalizeRefreshConfig([1, 2, 3])).toEqual(DEFAULT_REFRESH);
    expect(
      normalizeRefreshConfig({ thresholdRatio: 0, contextWindowTokens: -5, maxForcedPerCycle: -1 }),
    ).toEqual({ ...DEFAULT_REFRESH });
    expect(normalizeRefreshConfig({ thresholdRatio: 3, contextWindowTokens: "abc" })).toEqual({
      ...DEFAULT_REFRESH,
    });
  });

  test("valores válidos são aplicados e env tem precedência", () => {
    expect(
      normalizeRefreshConfig({ enabled: false, thresholdRatio: 0.5, contextWindowTokens: 64000, maxForcedPerCycle: 2 }),
    ).toEqual({ enabled: false, thresholdRatio: 0.5, contextWindowTokens: 64000, maxForcedPerCycle: 2 });

    expect(
      normalizeRefreshConfig(
        { enabled: false, thresholdRatio: 0.5, contextWindowTokens: 64000 },
        {
          MEMORIA_REFRESH_ENABLED: "true",
          MEMORIA_REFRESH_THRESHOLD_RATIO: "0.75",
          MEMORIA_REFRESH_CONTEXT_WINDOW_TOKENS: "32000",
        },
      ),
    ).toEqual({ enabled: true, thresholdRatio: 0.75, contextWindowTokens: 32000, maxForcedPerCycle: 1 });

    // env inválido ⇒ default (não propaga lixo)
    expect(
      normalizeRefreshConfig(
        {},
        { MEMORIA_REFRESH_THRESHOLD_RATIO: "nan", MEMORIA_REFRESH_CONTEXT_WINDOW_TOKENS: "0" },
      ),
    ).toEqual(DEFAULT_REFRESH);
  });
});

describe("refresh — estimateContextTokens", () => {
  test("soma chars de system[].text + JSON.stringify(messages) e divide por 4", () => {
    const target = {
      system: [{ type: "text", text: "a".repeat(400) }, { type: "text", text: "b".repeat(400) }],
      messages: [{ role: "user", content: [{ type: "text", text: "oi" }] }],
    };
    const expected = Math.floor((800 + JSON.stringify(target.messages).length) / 4);
    expect(estimateContextTokens(target)).toBe(expected);
    expect(Number.isInteger(estimateContextTokens(target))).toBe(true);
  });

  test("tolerante a campos ausentes/inválidos (sempre inteiro ≥ 0)", () => {
    expect(estimateContextTokens(undefined)).toBe(0);
    expect(estimateContextTokens(null)).toBe(0);
    expect(estimateContextTokens({})).toBe(0);
    expect(estimateContextTokens({ system: "x", messages: undefined })).toBe(0);
    // system sem texto string e messages=[] ("[]" = 2 chars) ⇒ floor(2/4) = 0
    expect(estimateContextTokens({ system: [null, { text: 123 }, {}], messages: [] })).toBe(0);
    expect(estimateContextTokens({ system: [{ text: "abcd" }] })).toBe(1);
    const circular: Record<string, unknown> = { role: "user" };
    circular.self = circular;
    expect(estimateContextTokens({ system: [{ text: "abcd" }], messages: [circular] })).toBe(1);
  });
});

describe("refresh — createRefreshState", () => {
  test("compaction tem precedência, consome a pendência e vira 1 injeção", () => {
    const state = createRefreshState();
    state.noteCompaction("ses_a");
    expect(state.observe({ sessionID: "ses_a", messageID: "m1", tokens: 10 })).toEqual({
      reason: "compaction",
    });
    expect(state.observe({ sessionID: "ses_a", messageID: "m1", tokens: 10 })).toBeNull();
    // outra sessão não é afetada
    state.noteCompaction("ses_a");
    expect(state.observe({ sessionID: "ses_b", messageID: "m1", tokens: 10 })).toBeNull();
  });

  test("threshold dispara 1× por messageID e zera quando o messageID muda", () => {
    const state = createRefreshState({ thresholdRatio: 0.6, contextWindowTokens: 1000, maxForcedPerCycle: 1 });
    // 600 tokens = threshold
    expect(state.observe({ sessionID: "ses_t", messageID: "m1", tokens: 599 })).toBeNull();
    expect(state.observe({ sessionID: "ses_t", messageID: "m1", tokens: 600 })).toEqual({
      reason: "threshold",
      tokens: 600,
    });
    // mesmo turno/messageID ⇒ não repete
    expect(state.observe({ sessionID: "ses_t", messageID: "m1", tokens: 9000 })).toBeNull();
    // novo messageID ⇒ novo ciclo
    expect(state.observe({ sessionID: "ses_t", messageID: "m2", tokens: 601 })).toEqual({
      reason: "threshold",
      tokens: 601,
    });
    // sessão diferente tem contador próprio
    expect(state.observe({ sessionID: "ses_u", messageID: "m1", tokens: 700 })).toEqual({
      reason: "threshold",
      tokens: 700,
    });
  });

  test("maxForcedPerCycle > 1 permite mais de um forçado no mesmo turno", () => {
    const state = createRefreshState({ thresholdRatio: 0.5, contextWindowTokens: 100, maxForcedPerCycle: 2 });
    expect(state.observe({ sessionID: "s", messageID: "m", tokens: 60 })).toEqual({ reason: "threshold", tokens: 60 });
    expect(state.observe({ sessionID: "s", messageID: "m", tokens: 60 })).toEqual({ reason: "threshold", tokens: 60 });
    expect(state.observe({ sessionID: "s", messageID: "m", tokens: 60 })).toBeNull();
  });

  test("compaction ainda consome pendência mesmo com o forçado já usado no turno", () => {
    const state = createRefreshState({ thresholdRatio: 0.5, contextWindowTokens: 100, maxForcedPerCycle: 1 });
    expect(state.observe({ sessionID: "s", messageID: "m", tokens: 60 })).toEqual({ reason: "threshold", tokens: 60 });
    state.noteCompaction("s");
    expect(state.observe({ sessionID: "s", messageID: "m", tokens: 60 })).toEqual({ reason: "compaction" });
    expect(state.observe({ sessionID: "s", messageID: "m", tokens: 60 })).toBeNull();
  });

  test("desabilitado não decide nada; reset limpa o estado", () => {
    const state = createRefreshState({ enabled: false, thresholdRatio: 0.5, contextWindowTokens: 100 });
    state.noteCompaction("s");
    expect(state.observe({ sessionID: "s", messageID: "m", tokens: 1000 })).toBeNull();
    expect(state.observe({ sessionID: "", messageID: "m", tokens: 1000 })).toBeNull();

    const on = createRefreshState({ thresholdRatio: 0.5, contextWindowTokens: 100 });
    expect(on.observe({ sessionID: "s", messageID: "m", tokens: 100 })).toEqual({ reason: "threshold", tokens: 100 });
    on.reset("s");
    expect(on.observe({ sessionID: "s", messageID: "m", tokens: 100 })).toEqual({ reason: "threshold", tokens: 100 });
  });

  test("configure aplica config efetiva sem apagar o estado", () => {
    const state = createRefreshState();
    state.configure({ thresholdRatio: 0.5, contextWindowTokens: 100 });
    expect(state.observe({ sessionID: "s", messageID: "m", tokens: 50 })).toEqual({ reason: "threshold", tokens: 50 });
    state.configure({ enabled: false });
    expect(state.observe({ sessionID: "s", messageID: "m2", tokens: 500 })).toBeNull();
  });
});

describe("refresh — formatRefreshLine / appendRefreshLine", () => {
  test("formata compaction e threshold em ≤120 chars", () => {
    expect(formatRefreshLine("compaction")).toBe(`${REFRESH_LINE_PREFIX} reason=compaction`);
    expect(formatRefreshLine("threshold", 76800, 128000)).toBe(
      `${REFRESH_LINE_PREFIX} reason=threshold tokens=76800/128000`,
    );
    expect(formatRefreshLine("threshold", 90000)).toContain("tokens=90000/128000");
    expect(formatRefreshLine("threshold", Number.NaN as unknown as number, 0)).toBe(
      `${REFRESH_LINE_PREFIX} reason=threshold tokens=0/128000`,
    );
    for (const line of [formatRefreshLine("compaction"), formatRefreshLine("threshold", 1, 1)]) {
      expect(line.length).toBeLessThanOrEqual(MAX_REFRESH_LINE_CHARS);
    }
    expect(formatRefreshLine("threshold", 1 % 1, 1).length).toBeLessThanOrEqual(MAX_REFRESH_LINE_CHARS);
  });

  test("appendRefreshLine anexa ao fim do dinâmico, é idempotente e não duplica", () => {
    const line = formatRefreshLine("compaction");
    const base = "## Memória (adendo)\n- algo";
    const once = appendRefreshLine(base, line);
    expect(once).toBe(`${base}\n\n${line}`);
    expect(appendRefreshLine(once, line)).toBe(once);
    expect((appendRefreshLine(once, line).match(/memoria-refresh-pendente:/g) ?? []).length).toBe(1);

    // texto vazio → só a linha
    expect(appendRefreshLine("", line)).toBe(line);
    // linha vazia → texto intacto
    expect(appendRefreshLine(base, "   ")).toBe(base);

    // linha nova substitui a anterior (1 sinal pendente por bloco)
    const threshold = formatRefreshLine("threshold", 80000, 128000);
    const replaced = appendRefreshLine(once, threshold);
    expect(replaced).toBe(`${base}\n\n${threshold}`);
    expect(replaced).not.toContain("reason=compaction");
  });
});
