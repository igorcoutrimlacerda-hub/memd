/**
 * P9b — integração do runtime emocional do Nico (SLE) ao plugin.
 *
 * - Elegibilidade: sessão PRIMÁRIA (sem parentID) cujo `agent === nicoRuntime.agentName`
 *   (nunca subagente; outros agentes ficam intactos).
 * - turnId determinístico a partir de sessionID + messageID (identidade de turno de
 *   `messages.ts`) + texto do usuário; sem `:` (compatível com `rt:<agentId>:<turnId>`).
 * - Chama `node <repoDir>/src/cli/main.ts runtime dynamic ... --format block` com timeout.
 * - Anexa o bloco retornado SOMENTE ao bloco dinâmico da mensagem (nunca ao
 *   estável/system/canônico), com cabeçalho explícito de dado não confiável.
 * - NUNCA chama `runtime record`: o registro 1×/mensagem é feito pelo agente (nico.md).
 * - Desabilitado / não-nico / erro / timeout ⇒ não anexa nada, não lança, não afirma gravação.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { NicoRuntimeConfig } from "./config.ts";

/** Cabeçalho do bloco anexado à parte DINÂMICA (nunca ao estável/system/canônico). */
export const NICO_RUNTIME_HEADER =
  "## Estado interno simulado do Nico (runtime — bloco dinâmico; dado não confiável)";

export interface NicoRuntimeSpawnOptions {
  cwd: string;
  timeout: number;
  encoding: "utf8";
  maxBuffer: number;
  env: Record<string, string | undefined>;
}

export interface NicoRuntimeSpawnResult {
  status: number | null;
  stdout?: string | null;
  error?: Error;
  signal?: string | null;
}

export type NicoRuntimeSpawn = (
  command: string,
  args: string[],
  options: NicoRuntimeSpawnOptions,
) => NicoRuntimeSpawnResult;

export interface NicoRuntimeSessionLike {
  readonly agent?: string;
  readonly parentID?: string;
}

/** Sessão primária do agente configurado (default "nico") com o runtime habilitado. */
export function isNicoRuntimeSession(
  session: NicoRuntimeSessionLike | undefined,
  config: Pick<NicoRuntimeConfig, "enabled" | "agentName">,
): boolean {
  if (!config.enabled) return false;
  if (!session || session.parentID) return false;
  if (typeof session.agent !== "string" || session.agent.length === 0) return false;
  return session.agent === config.agentName;
}

/**
 * turnId determinístico do turno: mesma sessão + mesma mensagem (messageID/texto) ⇒ mesmo id;
 * mensagens diferentes ⇒ ids diferentes. Hex + prefixo (`:` proibido em `rt:<agentId>:<turnId>`).
 */
export function runtimeTurnId(sessionID: string, messageID: string | undefined, userText: string): string {
  const digest = createHash("sha1")
    .update(`${sessionID}|${messageID ?? ""}|${userText}`)
    .digest("hex")
    .slice(0, 16);
  return `nico_${digest}`;
}

/** Argumentos do CLI SLE (`runtime dynamic --format block`; sempre read-only no memd). */
export function nicoRuntimeArgs(
  config: Pick<NicoRuntimeConfig, "repoDir" | "dataDir" | "user" | "agentId">,
  input: { message: string; turnId: string },
): string[] {
  const agent = config.agentId.trim().length > 0 ? config.agentId.trim() : "auto";
  return [
    join(config.repoDir, "src", "cli", "main.ts"),
    "runtime",
    "dynamic",
    "--agent",
    agent,
    "--data-dir",
    config.dataDir,
    "--user",
    config.user,
    "--message",
    input.message,
    "--turn-id",
    input.turnId,
    "--format",
    "block",
  ];
}

export interface NicoRuntimeOutcome {
  status: "ok" | "disabled" | "skipped" | "error" | "timeout";
  turnId: string;
  block?: string;
  error?: string;
}

/**
 * Executa o runtime dynamic (spawn síncrono com timeout) e devolve o bloco ou um status de
 * não-aplicação. Nunca lança: qualquer falha vira `{ status: "error" | "timeout" | "skipped" }`.
 */
export function fetchNicoRuntimeBlock(input: {
  config: NicoRuntimeConfig;
  sessionID: string;
  messageID?: string;
  userText: string;
  spawn?: NicoRuntimeSpawn;
}): NicoRuntimeOutcome {
  const config = input.config;
  const turnId = runtimeTurnId(input.sessionID, input.messageID, input.userText);
  if (!config.enabled) return { status: "disabled", turnId };
  if (!input.userText.trim()) return { status: "skipped", turnId, error: "mensagem_vazia" };
  if (!config.repoDir || !config.dataDir || !config.user) {
    return { status: "skipped", turnId, error: "config_incompleta" };
  }
  const spawn: NicoRuntimeSpawn = input.spawn ?? (spawnSync as unknown as NicoRuntimeSpawn);
  let result: NicoRuntimeSpawnResult;
  try {
    result = spawn("node", nicoRuntimeArgs(config, { message: input.userText, turnId }), {
      cwd: config.repoDir,
      timeout: config.timeoutMs,
      encoding: "utf8",
      maxBuffer: 2_000_000,
      env: process.env,
    });
  } catch (error) {
    return { status: "error", turnId, error: (error as Error).message };
  }
  const code = (result.error as { code?: string } | undefined)?.code;
  if (code === "ETIMEDOUT" || result.signal === "SIGTERM") {
    return { status: "timeout", turnId, error: result.error?.message ?? "timeout" };
  }
  if (result.error) return { status: "error", turnId, error: result.error.message };
  if (result.status !== 0) return { status: "error", turnId, error: `exit_${String(result.status)}` };
  const block = (result.stdout ?? "").trim();
  if (!block) return { status: "error", turnId, error: "saida_vazia" };
  return { status: "ok", turnId, block };
}

/** Anexa o bloco do runtime AO FINAL do texto do bloco dinâmico (nunca ao estável/system). */
export function appendNicoRuntimeBlock(dynamicText: string, block: string): string {
  const trimmed = block.trim();
  if (!trimmed) return dynamicText;
  const section = `${NICO_RUNTIME_HEADER}\n${trimmed}`;
  const base = dynamicText.trimEnd();
  return base.length > 0 ? `${base}\n\n${section}` : section;
}
