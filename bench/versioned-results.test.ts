import { describe, expect, test } from "bun:test";
import {
  inferCommandAndArgs,
  inferSourceKind,
  scanSecrets,
} from "../scripts/versioned-results.ts";

describe("scanSecrets", () => {
  test("não sinaliza SHA-1 hex de 40 chars (hash público de commit git)", () => {
    const sha = "8750b24c7faa0ad684227e4836b1100e8c5295c5";
    expect(sha).toHaveLength(40);
    expect(scanSecrets(`{"commit":"${sha}"}`)).toBeNull();
    expect(scanSecrets(`commit ${sha} repetido ${sha}`)).toBeNull();
  });

  test("continua detectando token longo aleatório com dígitos", () => {
    const token = "A9z8Y7x6W5v4U3t2S1r0Q9p8O7n6M5l4K3j2I1h0G9f8E7d6C5b4A3";
    expect(token.length).toBeGreaterThanOrEqual(40);
    expect(scanSecrets(`{"value":"${token}"}`)).toBe("long-token");
    // Hex com mais de 40 chars não é SHA-1 válido e permanece detectado.
    expect(scanSecrets(`{"value":"${"a".repeat(41)}1"}`)).toBe("long-token");
  });

  test("continua detectando sk- e Bearer", () => {
    expect(scanSecrets('{"key":"sk-abcdefghijklmnop1234"}')).toBe("sk-key");
    expect(scanSecrets("Authorization: Bearer abcdefghij.klmnop1234")).toBe("bearer");
  });
});

describe("classificação e comando dos artefatos A15", () => {
  const deterministicA15 = {
    benchmark: "a15-matrix",
    version: "0.5.0",
    deterministic: true,
    live: false,
    llm: false,
  };

  test("a15-e001/a15-e002/a15-matrix determinísticos são classificados como deterministic", () => {
    for (const benchmark of ["a15-e001", "a15-e002", "a15-matrix"]) {
      const parsed = { ...deterministicA15, benchmark };
      expect(inferSourceKind(parsed, `${benchmark}.json`, "report")).toBe("deterministic");
    }
  });

  test("a15 com live:true é classificado como live (ex.: a15-live futuro)", () => {
    const parsed = {
      benchmark: "a15-live",
      version: "0.5.0",
      deterministic: false,
      live: true,
      llm: true,
    };
    expect(inferSourceKind(parsed, "a15-live.json", "report")).toBe("live");
    // Mesmo que deterministic/llm estejam ausentes, live continua vencendo.
    expect(inferSourceKind({ benchmark: "a15-live", live: true }, "a15-live.json", "report")).toBe(
      "live",
    );
  });

  test("a15 sem deterministic:true/llm:false e sem live não é classificado como deterministic", () => {
    expect(
      inferSourceKind({ benchmark: "a15-x", deterministic: false, llm: false }, "a15-x.json", "report"),
    ).toBe("unknown");
    expect(
      inferSourceKind({ benchmark: "a15-x", deterministic: true, llm: true }, "a15-x.json", "report"),
    ).toBe("unknown");
  });

  test("comando e args são inferidos para a15-e001, a15-e002 e a15-matrix", () => {
    for (const benchmark of ["a15-e001", "a15-e002", "a15-matrix"]) {
      const rel = `${benchmark}.json`;
      const out = `bench/results/${rel}`;
      const inferred = inferCommandAndArgs({ ...deterministicA15, benchmark }, rel, "report");
      expect(inferred.command).toBe(
        `bun bench/${benchmark}.ts --json --out-report=${out}`,
      );
      expect(inferred.args).toEqual({ json: true, out });
    }
  });
});
