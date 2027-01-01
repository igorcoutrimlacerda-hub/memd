import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expandHome } from "./identity.ts";
import { normalizeRefreshConfig, type RefreshConfig } from "./refresh.ts";

export { normalizeRefreshConfig };
export type { RefreshConfig };

/** Allow-list padrão de agentes com escrita operacional (comportamento histórico preservado). */
export const DEFAULT_WRITER_AGENTS: readonly string[] = ["software-engineer"];

/**
 * P9b — runtime emocional do Nico (SLE) integrado ao plugin.
 * Default DESABILITADO: sem `enabled: true` o comportamento do plugin é idêntico ao atual.
 */
export interface NicoRuntimeConfig {
  enabled: boolean;
  /** Raiz do repo SLE (contém `src/cli/main.ts`). */
  repoDir: string;
  /** `--data-dir` do runtime (ex.: <SLE>/data/pilot-p6). */
  dataDir: string;
  /** `--user` do runtime (ex.: Igor). */
  user: string;
  /** `--agent` do runtime; vazio/ausente → "auto". */
  agentId: string;
  /** Nome do agente (sessão primária) dono do runtime; default "nico". */
  agentName: string;
  /** Timeout do spawn do CLI em ms; default 8000. */
  timeoutMs: number;
}

export const DEFAULT_NICO_RUNTIME: Readonly<NicoRuntimeConfig> = {
  enabled: false,
  repoDir: "",
  dataDir: "",
  user: "",
  agentId: "auto",
  agentName: "nico",
  timeoutMs: 8000,
};

export interface PluginConfig {
  enabled: boolean;
  autostart: boolean;
  url: string;
  tokenFile: string;
  memdEntry?: string;
  port: number;
  timeoutMs: number;
  startTimeoutMs: number;
  inject: boolean;
  commands: boolean;
  tools: boolean;
  telemetry: boolean;
  debug: boolean;
  writerAgents: string[];
  nicoRuntime: NicoRuntimeConfig;
  /** Regra "Refresh da memória": linha FATO `memoria-refresh-pendente:` no bloco dinâmico (só writer). */
  refresh: RefreshConfig;
}

interface FileConfig {
  enabled?: boolean;
  autostart?: boolean;
  url?: string;
  tokenFile?: string;
  memdEntry?: string;
  port?: number;
  timeoutMs?: number;
  startTimeoutMs?: number;
  inject?: boolean;
  commands?: boolean;
  tools?: boolean;
  telemetry?: boolean;
  debug?: boolean;
  writerAgents?: string[] | string;
  nicoRuntime?: Partial<NicoRuntimeConfig>;
  refresh?: Partial<RefreshConfig>;
}

/**
 * Normaliza a allow-list de agentes escritores: aceita array ou lista separada por vírgulas,
 * remove vazios e duplicatas. Ausente/inválido/vazia → allow-list padrão.
 */
export function normalizeWriterAgents(
  value: unknown,
  fallback: readonly string[] = DEFAULT_WRITER_AGENTS,
): string[] {
  const raw = typeof value === "string" ? value.split(",") : Array.isArray(value) ? value : [];
  const agents = raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const unique = [...new Set(agents)];
  const fallbackList = fallback.map((item) => item.trim()).filter((item) => item.length > 0);
  return unique.length > 0 ? unique : fallbackList.length > 0 ? fallbackList : [...DEFAULT_WRITER_AGENTS];
}

export function configPath(): string {
  return expandHome(process.env.MEMORIA_CONFIG ?? "~/.config/opencode/memoria.json");
}

function readFileConfig(): FileConfig {
  const path = configPath();
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as FileConfig;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function bool(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value !== "false" && value !== "0";
  return fallback;
}

function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function text(value: unknown, fallback: string): string {
  return typeof value === "string" ? value.trim() : fallback;
}

/**
 * Normaliza `nicoRuntime` (options/arquivo + env `MEMORIA_NICO_RUNTIME_*`).
 * Ausente/inválido → default DESABILITADO (`DEFAULT_NICO_RUNTIME`).
 */
export function normalizeNicoRuntimeConfig(
  value: unknown,
  env: Record<string, string | undefined> = {},
): NicoRuntimeConfig {
  const raw =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const timeoutRaw = env.MEMORIA_NICO_RUNTIME_TIMEOUT_MS ?? raw.timeoutMs;
  const timeoutNum = typeof timeoutRaw === "string" ? Number(timeoutRaw) : timeoutRaw;
  const timeout =
    typeof timeoutNum === "number" && Number.isFinite(timeoutNum) && timeoutNum > 0
      ? Math.floor(timeoutNum)
      : DEFAULT_NICO_RUNTIME.timeoutMs;
  return {
    enabled: bool(env.MEMORIA_NICO_RUNTIME_ENABLED ?? raw.enabled, DEFAULT_NICO_RUNTIME.enabled),
    repoDir: text(env.MEMORIA_NICO_RUNTIME_REPO_DIR ?? raw.repoDir, DEFAULT_NICO_RUNTIME.repoDir),
    dataDir: text(env.MEMORIA_NICO_RUNTIME_DATA_DIR ?? raw.dataDir, DEFAULT_NICO_RUNTIME.dataDir),
    user: text(env.MEMORIA_NICO_RUNTIME_USER ?? raw.user, DEFAULT_NICO_RUNTIME.user),
    agentId: text(env.MEMORIA_NICO_RUNTIME_AGENT_ID ?? raw.agentId, DEFAULT_NICO_RUNTIME.agentId) || "auto",
    agentName:
      text(env.MEMORIA_NICO_RUNTIME_AGENT_NAME ?? raw.agentName, DEFAULT_NICO_RUNTIME.agentName) || "nico",
    timeoutMs: timeout,
  };
}

export function loadPluginConfig(options: Record<string, unknown> = {}): PluginConfig {
  const file = readFileConfig();
  return {
    enabled: bool(process.env.MEMORIA_ENABLED ?? options.enabled ?? file.enabled, true),
    autostart: bool(options.autostart ?? file.autostart, true),
    url: String(process.env.MEMORIA_URL ?? options.url ?? file.url ?? "http://127.0.0.1:7099"),
    tokenFile: expandHome(String(options.tokenFile ?? file.tokenFile ?? "~/.memd/token")),
    memdEntry: String(process.env.MEMORIA_MEMD_ENTRY ?? options.memdEntry ?? file.memdEntry ?? "") || undefined,
    port: num(options.port ?? file.port, 7099),
    timeoutMs: num(options.timeoutMs ?? file.timeoutMs, 1500),
    startTimeoutMs: num(options.startTimeoutMs ?? file.startTimeoutMs, 6000),
    inject: bool(options.inject ?? file.inject, true),
    commands: bool(options.commands ?? file.commands, true),
    tools: bool(options.tools ?? file.tools, true),
    telemetry: bool(options.telemetry ?? file.telemetry, true),
    debug: bool(options.debug ?? file.debug, true),
    writerAgents: normalizeWriterAgents(
      process.env.MEMORIA_WRITER_AGENTS ?? options.writerAgents ?? file.writerAgents,
    ),
    nicoRuntime: normalizeNicoRuntimeConfig(options.nicoRuntime ?? file.nicoRuntime, process.env),
    refresh: normalizeRefreshConfig(options.refresh ?? file.refresh, process.env),
  };
}

export function memdHome(): string {
  return expandHome(process.env.MEMD_HOME ?? "~/.memd");
}

export function serviceFile(): string {
  return join(memdHome(), "service.json");
}

export function readToken(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

export function readService(): { url?: string; port?: number; pid?: number } | undefined {
  try {
    return JSON.parse(readFileSync(serviceFile(), "utf8")) as { url?: string; port?: number; pid?: number };
  } catch {
    return undefined;
  }
}
