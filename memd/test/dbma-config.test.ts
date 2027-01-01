import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultConfig,
  defaultDbmaConfig,
  loadConfig,
  normalizeDbma,
  type DbmaConfig,
} from "../src/config.ts";
import { DEFAULT_WEIGHTS } from "../src/core/dbma-router.ts";
import { DEFAULT_SUMMARY_CHARS } from "../src/core/dbma-index.ts";

const tempDirs: string[] = [];
const originalConfigEnv = process.env.MEMD_CONFIG;

/** Cria um config.json temporário (conteúdo cru) e aponta MEMD_CONFIG para ele. */
function withConfigFile(content: Record<string, unknown> | undefined): string {
  const dir = mkdtempSync(join(tmpdir(), "memd-dbma-config-"));
  tempDirs.push(dir);
  const path = join(dir, "config.json");
  if (content !== undefined) writeFileSync(path, JSON.stringify(content), "utf8");
  process.env.MEMD_CONFIG = path;
  return path;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  if (originalConfigEnv === undefined) delete process.env.MEMD_CONFIG;
  else process.env.MEMD_CONFIG = originalConfigEnv;
});

describe("D3 config.dbma — defaults desligados", () => {
  test("defaultConfig().dbma vem desligado com pesos e limites padrão", () => {
    const dbma = defaultConfig().dbma as DbmaConfig;
    expect(dbma).toBeDefined();
    expect(dbma.enabled).toBe(false);
    expect(dbma.router.enabled).toBe(false);
    expect(dbma.router.alpha).toBe(1);
    expect(dbma.router.beta).toBe(1);
    expect(dbma.router.gamma).toBe(0.5);
    expect(dbma.router.delta).toBe(0.5);
    expect(dbma.index.maxEntries).toBe(8);
    expect(dbma.index.summaryChars).toBe(160);
    expect(dbma.index.dynamicInjection).toBe(false);
  });

  test("defaults espelham DEFAULT_WEIGHTS do router e DEFAULT_SUMMARY_CHARS do índice", () => {
    const dbma = defaultDbmaConfig();
    expect(dbma.router.alpha).toBe(DEFAULT_WEIGHTS.alpha);
    expect(dbma.router.beta).toBe(DEFAULT_WEIGHTS.beta);
    expect(dbma.router.gamma).toBe(DEFAULT_WEIGHTS.gamma);
    expect(dbma.router.delta).toBe(DEFAULT_WEIGHTS.delta);
    expect(dbma.index.summaryChars).toBe(DEFAULT_SUMMARY_CHARS);
  });

  test("defaultConfig() não compartilha estado mutável entre chamadas", () => {
    const a = defaultConfig().dbma as DbmaConfig;
    a.router.alpha = 99;
    a.enabled = true;
    expect((defaultConfig().dbma as DbmaConfig).router.alpha).toBe(1);
    expect((defaultConfig().dbma as DbmaConfig).enabled).toBe(false);
  });
});

describe("D3 config.dbma — override parcial no merge de loadConfig", () => {
  test("patch parcial mantém os demais defaults", () => {
    withConfigFile({ dbma: { router: { enabled: true, alpha: 2 } } });
    const dbma = loadConfig().dbma as DbmaConfig;
    expect(dbma.enabled).toBe(false);
    expect(dbma.router.enabled).toBe(true);
    expect(dbma.router.alpha).toBe(2);
    expect(dbma.router.beta).toBe(1);
    expect(dbma.router.gamma).toBe(0.5);
    expect(dbma.router.delta).toBe(0.5);
    expect(dbma.index.maxEntries).toBe(8);
    expect(dbma.index.summaryChars).toBe(160);
    expect(dbma.index.dynamicInjection).toBe(false);
  });

  test("patch no índice e flag geral é aplicado sem tocar no router", () => {
    withConfigFile({ dbma: { enabled: true, index: { maxEntries: 3, dynamicInjection: true } } });
    const dbma = loadConfig().dbma as DbmaConfig;
    expect(dbma.enabled).toBe(true);
    expect(dbma.router.enabled).toBe(false);
    expect(dbma.router.gamma).toBe(0.5);
    expect(dbma.index.maxEntries).toBe(3);
    expect(dbma.index.summaryChars).toBe(160);
    expect(dbma.index.dynamicInjection).toBe(true);
  });

  test("config antiga sem bloco dbma continua válida e recebe os defaults", () => {
    const legacy = { port: 8123, injection: { stableTokens: 700 }, dbma: undefined };
    withConfigFile(legacy);
    const config = loadConfig();
    expect(config.port).toBe(8123);
    expect(config.injection.stableTokens).toBe(700);
    expect(config.dbma).toEqual(defaultDbmaConfig());
  });

  test("config inexistente é criada com dbma desligado", () => {
    const path = withConfigFile(undefined);
    const config = loadConfig();
    expect(config.dbma).toEqual(defaultDbmaConfig());
    const written = JSON.parse(require("node:fs").readFileSync(path, "utf8")) as { dbma?: DbmaConfig };
    expect(written.dbma?.enabled).toBe(false);
    expect(written.dbma?.router.enabled).toBe(false);
  });

  test("campos existentes não-dbma permanecem intactos com dbma customizado", () => {
    withConfigFile({ dbma: { enabled: true, router: { beta: 3, delta: 1.5 } } });
    const config = loadConfig();
    const defaults = defaultConfig();
    expect(config.port).toBe(defaults.port);
    expect(config.writerAgents).toEqual(defaults.writerAgents);
    expect(config.attention.enabled).toBe(defaults.attention.enabled);
    expect(config.dbma?.router.beta).toBe(3);
    expect(config.dbma?.router.delta).toBe(1.5);
  });
});

describe("D3 config.dbma — normalização tolerante de valores inválidos", () => {
  test("pesos NaN/Infinity/negativos caem no default", () => {
    withConfigFile({
      dbma: { router: { alpha: Number.NaN, beta: -1, gamma: Infinity, delta: "0.9" } },
    });
    const dbma = loadConfig().dbma as DbmaConfig;
    expect(dbma.router.alpha).toBe(1);
    expect(dbma.router.beta).toBe(1);
    expect(dbma.router.gamma).toBe(0.5);
    expect(dbma.router.delta).toBe(0.5);
  });

  test("maxEntries/summaryChars não finitos, < 1 ou não numéricos caem no default", () => {
    withConfigFile({ dbma: { index: { maxEntries: 0, summaryChars: Number.NaN } } });
    expect(loadConfig().dbma?.index).toEqual({ maxEntries: 8, summaryChars: 160, dynamicInjection: false });

    withConfigFile({ dbma: { index: { maxEntries: -5, summaryChars: Infinity } } });
    expect(loadConfig().dbma?.index.maxEntries).toBe(8);
    expect(loadConfig().dbma?.index.summaryChars).toBe(160);

    withConfigFile({ dbma: { index: { maxEntries: "8", summaryChars: null } } });
    expect(loadConfig().dbma?.index.maxEntries).toBe(8);
    expect(loadConfig().dbma?.index.summaryChars).toBe(160);

    withConfigFile({ dbma: { index: { maxEntries: 1, summaryChars: 1 } } });
    expect(loadConfig().dbma?.index.maxEntries).toBe(1);
    expect(loadConfig().dbma?.index.summaryChars).toBe(1);
  });

  test("flags não booleanas caem no default (false)", () => {
    withConfigFile({
      dbma: { enabled: "true", router: { enabled: 1 }, index: { dynamicInjection: "yes" } },
    });
    const dbma = loadConfig().dbma as DbmaConfig;
    expect(dbma.enabled).toBe(false);
    expect(dbma.router.enabled).toBe(false);
    expect(dbma.index.dynamicInjection).toBe(false);
  });

  test("normalizeDbma aceita undefined/null/primitivo/array sem lançar", () => {
    const defaults = defaultDbmaConfig();
    expect(normalizeDbma(undefined)).toEqual(defaults);
    expect(normalizeDbma(null)).toEqual(defaults);
    expect(normalizeDbma("dbma")).toEqual(defaults);
    expect(normalizeDbma(42)).toEqual(defaults);
    expect(normalizeDbma([])).toEqual(defaults);
    expect(normalizeDbma({ router: "x", index: [] })).toEqual(defaults);
  });

  test("normalizeDbma preserva valores válidos e é idempotente", () => {
    const input: DbmaConfig = {
      enabled: true,
      router: { enabled: true, alpha: 2, beta: 0, gamma: 1.25, delta: 0.75 },
      index: { maxEntries: 12, summaryChars: 240, dynamicInjection: true },
    };
    const once = normalizeDbma(input);
    expect(once).toEqual(input);
    expect(normalizeDbma(once)).toEqual(once);
  });
});
