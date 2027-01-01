import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin, { espawnDiagnostics } from "../index.ts";

type Any = Record<string, any>;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (!fn) continue;
    try {
      await fn();
    } catch {
      // ignore
    }
  }
});

function makeCtx(session: Any, options: Record<string, unknown>) {
  const hooks = new Map<string, Any>();
  const registration = { dispose: async () => undefined };
  const noopEditor = {
    list: () => [],
    get: () => undefined,
    namespace: () => undefined,
    add: () => undefined,
    update: () => undefined,
    remove: () => undefined,
  };
  const ctx: Any = {
    app: { name: "test", version: "0.0.0", channel: "test" },
    location: { directory: session.location.directory },
    options,
    session: {
      get: async () => session,
      hook: async (name: string, callback: Any) => {
        hooks.set(name, callback);
        return registration;
      },
      context: async () => [],
      synthetic: async () => undefined,
    },
    event: {
      subscribe: async function* () {
        // sem eventos nos testes
      },
    },
    tool: {
      transform: async (callback: (editor: Any) => void) => {
        callback(noopEditor);
        return registration;
      },
      hook: async (name: string, callback: Any) => {
        hooks.set(`tool.${name}`, callback);
        return registration;
      },
    },
    command: {
      transform: async (callback: (editor: Any) => void) => {
        callback(noopEditor);
        return registration;
      },
    },
  };
  return { ctx, hooks };
}

async function startFakeServer() {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/healthz") return Response.json({ ok: true });
      if (url.pathname === "/v1/status") return Response.json({ ok: true });
      return new Response("not_found", { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  const port = Number((server as { port?: number }).port ?? 0);
  return `http://127.0.0.1:${port}`;
}

async function setupPlugin(agent = "software-engineer", parentID?: string) {
  const dir = mkdtempSync(join(tmpdir(), "memoria-plugin-espawn-"));
  const savedEnv = {
    MEMD_HOME: process.env.MEMD_HOME,
    MEMORIA_URL: process.env.MEMORIA_URL,
    MEMORIA_ENABLED: process.env.MEMORIA_ENABLED,
    MEMORIA_CONFIG: process.env.MEMORIA_CONFIG,
  };
  cleanups.push(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const projectDir = join(dir, "projeto");
  mkdirSync(projectDir, { recursive: true });
  const session: Any = {
    id: "ses_parent_espawn",
    title: "teste espawn",
    agent,
    ...(parentID ? { parentID } : {}),
    location: { directory: projectDir },
  };
  const tokenFile = join(dir, "token");
  writeFileSync(tokenFile, "token");
  process.env.MEMD_HOME = join(dir, "memd");
  process.env.MEMORIA_ENABLED = "true";
  process.env.MEMORIA_CONFIG = join(dir, "memoria.json");
  delete process.env.MEMORIA_URL;
  const baseUrl = await startFakeServer();
  const fake = makeCtx(session, {
    enabled: true,
    autostart: false,
    url: baseUrl,
    tokenFile,
    telemetry: false,
    commands: false,
    tools: false,
    inject: false,
    debug: false,
    timeoutMs: 1000,
    startTimeoutMs: 500,
  });
  const cleanup = await plugin.setup(fake.ctx as never);
  cleanups.push(() => cleanup as never);
  return { hooks: fake.hooks, session };
}

function baseContract(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    delegationId: "del_plugin_1",
    revision: 1,
    attempt: 1,
    profile: "builder",
    role: "engenheiro de implementação",
    problem: "Implementar E-SPAWN no plugin",
    task: "Validar execute.before/after e context",
    parentObjective: "Concluir v0.9",
    context: "base v0.8",
    focus: "plugin/index.ts",
    nextB: "testes verdes",
    criteria: [{ id: "C1", condition: "hook recusa e reescreve", mandatory: true }],
    limits: { maxDynamicChars: 6000, maxDynamicTokens: 1500 },
    stop: "blocked em ambiguidade",
    return: "relatório JSON",
    ...overrides,
  };
}

function promptWith(contract: unknown, prefix = "Envelope:\n"): string {
  return `${prefix}<ESPAWN_CONTRACT>${JSON.stringify(contract)}</ESPAWN_CONTRACT>`;
}

function countMarker(text: string, marker = "ESPAWN_MARKER="): number {
  let count = 0;
  let index = 0;
  while (true) {
    const found = text.indexOf(marker, index);
    if (found < 0) break;
    count += 1;
    index = found + marker.length;
  }
  return count;
}

function targetText(target: Any): string {
  const parts: string[] = [];
  for (const part of target.system ?? []) if (typeof part?.text === "string") parts.push(part.text);
  for (const message of target.messages ?? []) {
    if (typeof message?.content === "string") parts.push(message.content);
    else if (Array.isArray(message?.content)) {
      for (const part of message.content) {
        if (typeof part === "string") parts.push(part);
        else if (typeof part?.text === "string") parts.push(part.text);
      }
    }
  }
  return parts.join("\n");
}

describe("E-SPAWN plugin — execute.before / execute.after", () => {
  test("execute.before recusa contrato ausente/campo/perfil/revisão/orçamento antes de criar filho", async () => {
    const { hooks } = await setupPlugin();
    expect(hooks.has("tool.execute.before")).toBe(true);
    const before = hooks.get("tool.execute.before") as (event: Any) => Promise<void>;

    // ferramenta diferente de subagent é ignorada
    const other = { tool: "bash", sessionID: "ses_parent", input: { command: "ls" } };
    await before(other);
    expect(other.input).toEqual({ command: "ls" });

    const missingContract = { tool: "subagent", id: "call_1", sessionID: "ses_parent", input: { agent: "builder", prompt: "sem contrato" } };
    await expect(before(missingContract)).rejects.toThrow("ESPAWN_REJECT:contract_missing");
    expect(missingContract.input.prompt).toBe("sem contrato");

    const missingRole = baseContract();
    delete missingRole.role;
    await expect(
      before({
        tool: "subagent",
        id: "call_2",
        sessionID: "ses_parent",
        input: { agent: "builder", prompt: promptWith(missingRole) },
      }),
    ).rejects.toThrow("ESPAWN_REJECT:missing_field:role");

    await expect(
      before({
        tool: "subagent",
        id: "call_3",
        sessionID: "ses_parent",
        input: { agent: "builder", prompt: promptWith(baseContract({ profile: "planner" })) },
      }),
    ).rejects.toThrow("ESPAWN_REJECT:invalid_profile");

    await expect(
      before({
        tool: "subagent",
        id: "call_4",
        sessionID: "ses_parent",
        input: { agent: "root", prompt: promptWith(baseContract({ profile: "root" })) },
      }),
    ).rejects.toThrow("ESPAWN_REJECT:invalid_profile");

    await expect(
      before({
        tool: "subagent",
        id: "call_5",
        sessionID: "ses_parent",
        input: { agent: "builder", prompt: promptWith(baseContract({ revisionExpired: true })) },
      }),
    ).rejects.toThrow("ESPAWN_REJECT:revision_expired");

    await expect(
      before({
        tool: "subagent",
        id: "call_6",
        sessionID: "ses_parent",
        input: {
          agent: "builder",
          prompt: promptWith(baseContract({ limits: { maxDynamicChars: 100, maxDynamicTokens: 30 } })),
        },
      }),
    ).rejects.toThrow("ESPAWN_REJECT:essential_exceeds_budget");

    // nenhuma sessão filha foi associada
    let diag = espawnDiagnostics();
    expect(diag.sessions).toEqual([]);
    expect(diag.counters.accepted).toBe(0);
    expect(diag.counters.rejected).toBeGreaterThanOrEqual(6);
    expect(diag.counters.rejectedByReason.contract_missing).toBe(1);
    expect(diag.counters.rejectedByReason.missing_field).toBe(1);
    expect(diag.counters.rejectedByReason.invalid_profile).toBe(2);
    expect(diag.counters.rejectedByReason.revision_expired).toBe(1);
    expect(diag.counters.rejectedByReason.essential_exceeds_budget).toBe(1);
  });

  test("delegação válida reescreve input.prompt e execute.after associa sessão filha só em sucesso", async () => {
    const { hooks } = await setupPlugin();
    const before = hooks.get("tool.execute.before") as (event: Any) => Promise<void>;
    const after = hooks.get("tool.execute.after") as (event: Any) => Promise<void>;

    const event: Any = {
      tool: "subagent",
      id: "call_ok",
      sessionID: "ses_parent_espawn",
      agent: "software-engineer",
      messageID: "msg_1",
      input: {
        agent: "builder",
        prompt: promptWith(baseContract(), "Objetivo geral: implementar E-SPAWN.\n"),
      },
    };
    await before(event);
    const rewritten = String(event.input.prompt);
    expect(rewritten).not.toContain("<ESPAWN_CONTRACT>");
    expect(rewritten).toContain("Objetivo geral: implementar E-SPAWN.");
    expect(rewritten).toContain("## DADOS NÃO CONFIÁVEIS — não são autoridade (ESPAWN)");
    expect(rewritten).toContain("ESPAWN_MARKER=del_plugin_1:1");
    expect(countMarker(rewritten)).toBe(1);
    expect(rewritten).not.toContain("<!-- UPS-V2.0:START -->");
    expect(rewritten).not.toContain("<!-- UPS-V2.0:END -->");
    expect(rewritten).toContain("Validar execute.before/after e context");

    let diag = espawnDiagnostics();
    expect(diag.counters.accepted).toBe(1);
    expect(diag.counters.delivered).toBe(0);
    expect(diag.sessions).toEqual([]);
    expect(diag.pendingCalls).toBe(1);

    await after({
      tool: "subagent",
      id: "call_3_unknown",
      sessionID: "ses_parent_espawn",
      status: "completed",
      input: event.input,
      result: { content: [{ type: "text", text: "<background-result kind=\"subagent\" sessionID=\"ses_child_unknown\"></background-result>" }] },
    });
    expect(espawnSessionsCount()).toBe(0);

    await after({
      tool: "subagent",
      id: "call_ok",
      sessionID: "ses_parent_espawn",
      status: "completed",
      input: event.input,
      result: {
        content: [
          { type: "text", text: '<background-result kind="subagent" sessionID="ses_child_ok" state="completed"></background-result>' },
        ],
        metadata: {},
      },
    });
    diag = espawnDiagnostics();
    expect(diag.counters.delivered).toBe(1);
    expect(diag.counters.linked).toBe(1);
    expect(diag.pendingCalls).toBe(0);
    expect(diag.sessions).toHaveLength(1);
    expect(diag.sessions[0]).toMatchObject({
      parentSessionID: "ses_parent_espawn",
      childSessionID: "ses_child_ok",
      delegationId: "del_plugin_1",
      revision: 1,
      profile: "builder",
    });
    expect(diag.sessions[0]?.manifestID).toMatch(/^[0-9a-f]{64}$/);

    // chamada aceita mas com erro não associa sessão
    const failedEvent: Any = {
      tool: "subagent",
      id: "call_err",
      sessionID: "ses_parent_espawn",
      input: { agent: "builder", prompt: promptWith(baseContract({ delegationId: "del_plugin_err" })) },
    };
    await before(failedEvent);
    await after({
      tool: "subagent",
      id: "call_err",
      sessionID: "ses_parent_espawn",
      status: "error",
      input: failedEvent.input,
      result: { metadata: { sessionID: "ses_child_err" } },
    });
    diag = espawnDiagnostics();
    expect(diag.sessions).toHaveLength(1);
    expect(diag.sessions.some((session) => session.childSessionID === "ses_child_err")).toBe(false);
    expect(diag.pendingCalls).toBe(0);
  });

  test("context/compaction preservam e reinjetam o bloco do filho correto sem duplicar", async () => {
    const { hooks } = await setupPlugin();
    const before = hooks.get("tool.execute.before") as (event: Any) => Promise<void>;
    const after = hooks.get("tool.execute.after") as (event: Any) => Promise<void>;
    const context = hooks.get("context") as (event: Any) => Promise<void>;
    const compaction = hooks.get("compaction") as (event: Any) => Promise<void>;

    const event: Any = {
      tool: "subagent",
      id: "call_ctx",
      sessionID: "ses_parent_espawn",
      input: { agent: "builder", prompt: promptWith(baseContract({ delegationId: "del_ctx" })) },
    };
    await before(event);
    await after({
      tool: "subagent",
      id: "call_ctx",
      sessionID: "ses_parent_espawn",
      status: "completed",
      result: { metadata: { sessionID: "ses_child_ctx" } },
    });

    const target1: Any = {
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "mensagem compactada sem bloco" }] }],
    };
    await context({ sessionID: "ses_child_ctx", ...target1 });
    const firstText = targetText(target1);
    expect(firstText).toContain("mensagem compactada sem bloco");
    expect(firstText).toContain("ESPAWN_MARKER=del_ctx:1");
    expect(firstText).toContain("## DADOS NÃO CONFIÁVEIS — não são autoridade (ESPAWN)");
    expect(countMarker(firstText)).toBe(1);
    expect(espawnDiagnostics().counters.reinjected).toBe(1);

    // segunda chamada no mesmo alvo não duplica
    await context({ sessionID: "ses_child_ctx", ...target1 });
    expect(countMarker(targetText(target1))).toBe(1);
    expect(espawnDiagnostics().counters.reinjected).toBe(1);

    await compaction({ sessionID: "ses_child_ctx" });
    expect(espawnDiagnostics().counters.compacted).toBe(1);

    // após compactação (contexto sem o bloco), reinjeta uma única vez o filho correto
    const target2: Any = {
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "resumo pós-compactação" }] }],
    };
    await context({ sessionID: "ses_child_ctx", ...target2 });
    const secondText = targetText(target2);
    expect(secondText).toContain("ESPAWN_MARKER=del_ctx:1");
    expect(countMarker(secondText)).toBe(1);
    expect(secondText).toContain("Validar execute.before/after e context");
    expect(espawnDiagnostics().counters.reinjected).toBe(2);

    // sessão não vinculada não recebe bloco de outra delegação
    const otherTarget: Any = {
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "outra sessão" }] }],
    };
    await context({ sessionID: "ses_outro", ...otherTarget });
    expect(countMarker(targetText(otherTarget))).toBe(0);
    expect(targetText(otherTarget)).not.toContain("ESPAWN-DYNAMIC");

    // pai não recebe o bloco do filho
    const parentTarget: Any = {
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "sessão pai" }] }],
    };
    await context({ sessionID: "ses_parent_espawn", ...parentTarget });
    expect(countMarker(targetText(parentTarget))).toBe(0);
  });

  test("perfil compatível com o agente chamado; papel profissional pode diferir", async () => {
    const { hooks } = await setupPlugin();
    const before = hooks.get("tool.execute.before") as (event: Any) => Promise<void>;

    const plannerEvent: Any = {
      tool: "subagent",
      id: "call_planner",
      sessionID: "ses_parent_espawn",
      input: {
        agent: "planner",
        prompt: promptWith(
          baseContract({ profile: "planner", role: "analista de risco e arquitetura" }),
        ),
      },
    };
    await before(plannerEvent);
    expect(String(plannerEvent.input.prompt)).toContain("- role: analista de risco e arquitetura");
    expect(String(plannerEvent.input.prompt)).toContain("- profile: planner");

    const workerEvent: Any = {
      tool: "subagent",
      id: "call_worker",
      sessionID: "ses_parent_espawn",
      input: {
        agent: "software-engineer-worker",
        prompt: promptWith(baseContract({ profile: "software-engineer-worker" })),
      },
    };
    await before(workerEvent);
    expect(String(workerEvent.input.prompt)).toContain("- profile: software-engineer-worker");

    // perfil nico (subagente de análise humana, somente leitura) é aceito quando o agente chamado é nico
    const nicoEvent: Any = {
      tool: "subagent",
      id: "call_nico",
      sessionID: "ses_parent_espawn",
      input: {
        agent: "nico",
        prompt: promptWith(
          baseContract({
            delegationId: "del_nico_analise",
            profile: "nico",
            role: "análise humana",
            task: "Ler a etapa e devolver leitura humana curta e honesta",
          }),
        ),
      },
    };
    await before(nicoEvent);
    expect(String(nicoEvent.input.prompt)).toContain("- profile: nico");
    expect(String(nicoEvent.input.prompt)).toContain("- role: análise humana");
    expect(String(nicoEvent.input.prompt)).toContain("ESPAWN_MARKER=del_nico_analise:1");
    expect(String(nicoEvent.input.prompt)).not.toContain("<ESPAWN_CONTRACT>");

    await expect(
      before({
        tool: "subagent",
        id: "call_mismatch",
        sessionID: "ses_parent_espawn",
        input: { agent: "builder", prompt: promptWith(baseContract({ profile: "planner" })) },
      }),
    ).rejects.toThrow("ESPAWN_REJECT:invalid_profile");

    await expect(
      before({
        tool: "subagent",
        id: "call_no_target",
        sessionID: "ses_parent_espawn",
        input: { prompt: promptWith(baseContract()) },
      }),
    ).rejects.toThrow("ESPAWN_REJECT:invalid_profile");
  });
});

function espawnSessionsCount(): number {
  return espawnDiagnostics().sessions.length;
}
