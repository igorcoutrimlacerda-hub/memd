import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../index.ts";
import { MemdClient } from "../src/client.ts";
import { DEFAULT_WRITER_AGENTS, loadPluginConfig, normalizeWriterAgents } from "../src/config.ts";
import type { Deps } from "../src/deps.ts";
import { registerTools } from "../src/tools.ts";

type Any = Record<string, any>;
type Call = { method: string; input: unknown };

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

function saveEnv(keys: string[]): () => void {
  const saved = new Map<string, string | undefined>();
  for (const key of keys) saved.set(key, process.env[key]);
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(payload);
}

describe("P3 plugin — writerAgents (config, tools, client, hooks, comandos)", () => {
  test("loadPluginConfig: default ['software-engineer'], options/env/arquivo normalizados e inválidos viram default", () => {
    const dir = mkdtempSync(join(tmpdir(), "memoria-plugin-wa-cfg-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const restore = saveEnv(["MEMORIA_CONFIG", "MEMORIA_WRITER_AGENTS", "MEMORIA_ENABLED"]);
    cleanups.push(restore);
    process.env.MEMORIA_CONFIG = join(dir, "memoria.json");
    process.env.MEMORIA_ENABLED = "true";
    delete process.env.MEMORIA_WRITER_AGENTS;

    expect([...DEFAULT_WRITER_AGENTS]).toEqual(["software-engineer"]);
    expect(normalizeWriterAgents(undefined)).toEqual(["software-engineer"]);
    expect(normalizeWriterAgents([])).toEqual(["software-engineer"]);
    expect(normalizeWriterAgents(["", "  "])).toEqual(["software-engineer"]);
    expect(normalizeWriterAgents([" nico ", "software-engineer", "nico", ""])).toEqual(["nico", "software-engineer"]);
    expect(normalizeWriterAgents("nico, software-engineer")).toEqual(["nico", "software-engineer"]);

    // Sem arquivo e sem options → default.
    expect(loadPluginConfig({}).writerAgents).toEqual(["software-engineer"]);
    // Options.
    expect(loadPluginConfig({ writerAgents: ["software-engineer", "nico"] }).writerAgents).toEqual([
      "software-engineer",
      "nico",
    ]);
    // Options inválidas → default.
    expect(loadPluginConfig({ writerAgents: [] }).writerAgents).toEqual(["software-engineer"]);
    expect(loadPluginConfig({ writerAgents: ["", "   "] }).writerAgents).toEqual(["software-engineer"]);
    expect(loadPluginConfig({ writerAgents: "  " }).writerAgents).toEqual(["software-engineer"]);

    // Arquivo de configuração.
    writeFileSync(join(dir, "memoria.json"), JSON.stringify({ writerAgents: ["software-engineer", "nico"] }));
    expect(loadPluginConfig({}).writerAgents).toEqual(["software-engineer", "nico"]);
    // Options sobrescrevem arquivo.
    expect(loadPluginConfig({ writerAgents: ["software-engineer"] }).writerAgents).toEqual(["software-engineer"]);

    // Env sobrescreve options/arquivo.
    process.env.MEMORIA_WRITER_AGENTS = "nico, software-engineer";
    expect(loadPluginConfig({ writerAgents: ["software-engineer"] }).writerAgents).toEqual([
      "nico",
      "software-engineer",
    ]);
    // Env inválida → default.
    process.env.MEMORIA_WRITER_AGENTS = " , ";
    expect(loadPluginConfig({}).writerAgents).toEqual(["software-engineer"]);
  });

  test("registerTools: default bloqueia nico primário; allow-list com nico permite memory_remember", async () => {
    const tools = new Map<string, Any>();
    const calls: Call[] = [];
    const editor = {
      list: () => [...tools.values()],
      get: (id: string) => tools.get(id),
      namespace: () => undefined,
      add: (tool: Any) => {
        tools.set(tool.name, tool);
      },
      update: () => undefined,
      remove: (id: string) => {
        tools.delete(id);
      },
    };
    const ctx = {
      tool: {
        transform: async (callback: (e: Any) => void) => {
          callback(editor);
          return { dispose: async () => undefined };
        },
      },
    };
    const makeHarness = async (options: {
      agent: string;
      parentID?: string;
      writerAgents?: string[];
      writer?: boolean;
    }) => {
      const localTools = new Map<string, Any>();
      const localCalls: Call[] = [];
      const localEditor = {
        list: () => [...localTools.values()],
        get: (id: string) => localTools.get(id),
        namespace: () => undefined,
        add: (tool: Any) => {
          localTools.set(tool.name, tool);
        },
        update: () => undefined,
        remove: (id: string) => {
          localTools.delete(id);
        },
      };
      const localCtx = {
        tool: {
          transform: async (callback: (e: Any) => void) => {
            callback(localEditor);
            return { dispose: async () => undefined };
          },
        },
      };
      const client = {
        ensureWriterCapability: async (input: unknown) => {
          localCalls.push({ method: "ensureWriterCapability", input });
          return options.writer ?? true;
        },
        remember: async (input: Any) => {
          localCalls.push({ method: "remember", input });
          return { note: { id: "note_1", statement: input.text } };
        },
      };
      const session: Any = {
        id: "ses_tool",
        agent: options.agent,
        location: { directory: "/tmp/prj_tool" },
      };
      if (options.parentID) session.parentID = options.parentID;
      const deps: Deps = {
        ensure: async () => client as never,
        sessionInfo: async () => session,
        projectOf: () => ({ id: "prj_tool", directory: "/tmp/prj_tool" }),
        ...(options.writerAgents !== undefined ? { writerAgents: options.writerAgents } : {}),
      };
      await registerTools(localCtx as never, deps);
      return { tools: localTools, calls: localCalls };
    };
    void ctx;
    void editor;
    void calls;

    // default bloqueia nico primário (sem chamar capability nem remember)
    const defaultNico = await makeHarness({ agent: "nico" });
    const blocked = await defaultNico.tools.get("memory_remember")!.execute(
      { text: "Nota do nico sem allow-list" },
      { sessionID: "ses_tool", agent: "nico" },
    );
    expect(String(blocked.content)).toContain("Software Engineer");
    expect(String(blocked.content)).toContain("agente atual: nico");
    expect(String(blocked.content)).not.toContain("Nota registrada");
    expect(defaultNico.calls.some((call) => call.method === "remember")).toBe(false);
    expect(defaultNico.calls.some((call) => call.method === "ensureWriterCapability")).toBe(false);

    // allow-list com nico: sessão primária nico escreve
    const nicoAllowed = await makeHarness({
      agent: "nico",
      writerAgents: ["software-engineer", "nico"],
    });
    const saved = await nicoAllowed.tools.get("memory_remember")!.execute(
      { text: "Nota do nico primário" },
      { sessionID: "ses_tool", agent: "nico" },
    );
    expect(String(saved.content)).toContain("Nota registrada");
    expect(String(saved.content)).toContain("Nota do nico primário");
    const ensureCall = nicoAllowed.calls.find((call) => call.method === "ensureWriterCapability");
    expect(ensureCall?.input).toMatchObject({ sessionID: "ses_tool", agent: "nico", projectID: "prj_tool" });
    expect((ensureCall?.input as Any)?.parentID).toBeUndefined();
    expect(nicoAllowed.calls.some((call) => call.method === "remember")).toBe(true);

    // subagente nico é sempre bloqueado, mesmo com nico na allow-list
    const nicoSub = await makeHarness({
      agent: "nico",
      parentID: "ses_parent",
      writerAgents: ["software-engineer", "nico"],
    });
    const deniedSub = await nicoSub.tools.get("memory_remember")!.execute(
      { text: "Nota do subagente nico" },
      { sessionID: "ses_tool", agent: "nico" },
    );
    expect(String(deniedSub.content)).toContain("subagentes são somente leitura");
    expect(String(deniedSub.content)).not.toContain("Nota registrada");
    expect(nicoSub.calls.some((call) => call.method === "remember")).toBe(false);
    expect(nicoSub.calls.some((call) => call.method === "ensureWriterCapability")).toBe(false);

    // builder continua bloqueado (default e allow-list com nico)
    for (const writerAgents of [undefined, ["software-engineer", "nico"]]) {
      const builder = await makeHarness({ agent: "builder", ...(writerAgents ? { writerAgents } : {}) });
      const denied = await builder.tools.get("memory_remember")!.execute(
        { text: "Nota do builder" },
        { sessionID: "ses_tool", agent: "builder" },
      );
      expect(String(denied.content)).toContain("agente atual: builder");
      expect(String(denied.content)).not.toContain("Nota registrada");
      expect(builder.calls.some((call) => call.method === "remember")).toBe(false);
    }

    // software-engineer inalterado (default e allow-list ampliada)
    for (const writerAgents of [undefined, ["software-engineer", "nico"]]) {
      const se = await makeHarness({ agent: "software-engineer", ...(writerAgents ? { writerAgents } : {}) });
      const ok = await se.tools.get("memory_remember")!.execute(
        { text: "Nota do software-engineer" },
        { sessionID: "ses_tool", agent: "software-engineer" },
      );
      expect(String(ok.content)).toContain("Nota registrada");
      const call = se.calls.find((item) => item.method === "ensureWriterCapability");
      expect(call?.input).toMatchObject({ agent: "software-engineer", sessionID: "ses_tool", projectID: "prj_tool" });
    }
  });
});

describe("P3 MemdClient — capability com agente real e x-memd-agent", () => {
  interface MockState {
    issueBodies: Array<Record<string, unknown>>;
    issuedTokens: Array<{ token: string; agent: string }>;
    rememberHeaders: Array<{ capability: string; agent: string }>;
    rejectNextScoped: boolean;
  }

  const startMock = async (state: MockState) => {
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/v1/capability/issue") {
        const body = await readBody(req);
        state.issueBodies.push(body);
        const token = `cap_${state.issueBodies.length}`;
        state.issuedTokens.push({ token, agent: String(body.agent ?? "") });
        send(res, 200, { ok: true, capability: token, expiresAt: Date.now() + 6 * 60 * 60 * 1000 });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/remember") {
        const body = await readBody(req);
        const capability = String(req.headers["x-memd-capability"] ?? "");
        const agent = String(req.headers["x-memd-agent"] ?? "");
        state.rememberHeaders.push({ capability, agent });
        if (state.rejectNextScoped) {
          state.rejectNextScoped = false;
          send(res, 401, { error: "capability_expirada" });
          return;
        }
        const entry = state.issuedTokens.find((item) => item.token === capability);
        if (!entry || entry.agent !== agent) {
          send(res, 403, { error: "capability_escopo_invalido" });
          return;
        }
        send(res, 200, { ok: true, note: { statement: body.text } });
        return;
      }
      send(res, 404, { error: "not_found" });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return `http://127.0.0.1:${port}`;
  };

  const tokenFileOf = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "memoria-plugin-wa-client-"));
    const tokenFile = join(dir, "token");
    writeFileSync(tokenFile, "token-teste");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return tokenFile;
  };

  test("default bloqueia nico; allow-list permite nico e envia agent real + x-memd-agent nico", async () => {
    const state: MockState = { issueBodies: [], issuedTokens: [], rememberHeaders: [], rejectNextScoped: false };
    const baseUrl = await startMock(state);
    const tokenFile = tokenFileOf();

    // Default: nico, builder e subagente bloqueados sem emitir capability.
    const defaultClient = new MemdClient(baseUrl, tokenFile, 2000);
    expect(await defaultClient.ensureWriterCapability({ sessionID: "ses_nico", agent: "nico", projectID: "prj_A" })).toBe(false);
    expect(await defaultClient.ensureWriterCapability({ sessionID: "ses_builder", agent: "builder", projectID: "prj_A" })).toBe(false);
    expect(await defaultClient.ensureWriterCapability({ sessionID: "ses_sub", agent: "software-engineer", projectID: "prj_A", parentID: "ses_parent" })).toBe(false);
    expect(state.issueBodies.length).toBe(0);

    // Default: software-engineer continua inalterado.
    expect(await defaultClient.ensureWriterCapability({ sessionID: "ses_se", agent: "software-engineer", projectID: "prj_A" })).toBe(true);
    expect(state.issueBodies[0]).toMatchObject({ sessionID: "ses_se", agent: "software-engineer", projectID: "prj_A" });
    const seRemember = await defaultClient.remember({
      project: { id: "prj_A", directory: "/tmp/prj_A" },
      sessionID: "ses_se",
      text: "Nota se",
    });
    expect(seRemember.ok).toBe(true);
    expect(state.rememberHeaders.at(-1)).toEqual({ capability: "cap_1", agent: "software-engineer" });

    // Allow-list com nico: sessão primária nico emite capability com agent real.
    const client = new MemdClient(baseUrl, tokenFile, 2000, ["software-engineer", "nico"]);
    expect(await client.ensureWriterCapability({ sessionID: "ses_nico", agent: "nico", projectID: "prj_A" })).toBe(true);
    const nicoIssue = state.issueBodies.at(-1)!;
    expect(nicoIssue).toMatchObject({ sessionID: "ses_nico", agent: "nico", projectID: "prj_A" });
    expect(nicoIssue.agent).not.toBe("software-engineer");

    const remembered = await client.remember({
      project: { id: "prj_A", directory: "/tmp/prj_A" },
      sessionID: "ses_nico",
      text: "Nota nico",
    });
    expect(remembered.ok).toBe(true);
    expect(state.rememberHeaders.at(-1)).toEqual({ capability: "cap_2", agent: "nico" });

    // Subagente nico e builder seguem bloqueados mesmo com a allow-list.
    expect(await client.ensureWriterCapability({ sessionID: "ses_nico_sub", agent: "nico", projectID: "prj_A", parentID: "ses_parent" })).toBe(false);
    expect(await client.ensureWriterCapability({ sessionID: "ses_builder", agent: "builder", projectID: "prj_A" })).toBe(false);
    expect(state.issueBodies.length).toBe(2);

    // Reemissão após 401 preserva o agente real (não volta para software-engineer).
    state.rejectNextScoped = true;
    const retried = await client.remember({
      project: { id: "prj_A", directory: "/tmp/prj_A" },
      sessionID: "ses_nico",
      text: "Nota nico após reemissão",
    });
    expect(retried.ok).toBe(true);
    expect(state.issueBodies.at(-1)).toMatchObject({ sessionID: "ses_nico", agent: "nico", projectID: "prj_A" });
    expect(state.rememberHeaders.at(-1)?.agent).toBe("nico");
    expect(state.rememberHeaders.at(-1)?.capability).not.toBe("cap_2");
  });
});

describe("P3 plugin index/commands — hooks e comandos respeitam writerAgents", () => {
  interface FakeState {
    baseUrl?: string;
    capabilityBodies: Array<Record<string, unknown>>;
    injectCalls: number;
    startTurnCalls: number;
    telemetryCalls: Array<{ agent: string; body: Any }>;
    evidenceCalls: Array<{ agent: string; body: Any }>;
    rememberCalls: Array<{ agent: string; body: Any }>;
    stepEvents: Any[];
  }

  const newState = (): FakeState => ({
    capabilityBodies: [],
    injectCalls: 0,
    startTurnCalls: 0,
    telemetryCalls: [],
    evidenceCalls: [],
    rememberCalls: [],
    stepEvents: [],
  });

  const startFakeServer = async (state: FakeState): Promise<string> => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/healthz") return Response.json({ ok: true });
        if (url.pathname === "/v1/status") return Response.json({ ok: true, counts: {}, llm: {} });
        if (url.pathname === "/v1/capability/issue") {
          const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
          state.capabilityBodies.push(body);
          return Response.json({
            ok: true,
            capability: `cap_fake_${state.capabilityBodies.length}`,
            expiresAt: Date.now() + 3_600_000,
            permissions: ["memory:write", "evidence:append"],
            kind: "operational",
          });
        }
        if (url.pathname === "/v1/capability/admin") {
          return Response.json({ ok: false, error: "permissao_administrativa_exige_emissao_propria" }, { status: 403 });
        }
        if (url.pathname === "/v1/turn/start") {
          state.startTurnCalls++;
          return Response.json({ enabled: true, slotID: "slot_fake", reflex: { notes: [], slots: 0 } });
        }
        if (url.pathname === "/v1/turn/end") return Response.json({ slotID: "slot_fake", queued: false });
        if (url.pathname === "/v1/inject/ack") return Response.json({ ok: true });
        if (url.pathname === "/v1/inject") {
          state.injectCalls++;
          return Response.json({
            stable: { text: "## Memória do projeto (estável)\n- linha fake", hash: "h1", tokens: 10, frozen: false },
            dynamic: { text: "## Memória (adendo)\n- adendo fake", noteIDs: [], checklistIDs: [], hash: "d1", tokens: 5 },
            slotID: "slot_fake",
            projectID: "prj_fake",
            now: Date.now(),
            deliveryID: `inj_fake_${state.injectCalls}`,
            deliveryStatus: "prepared",
            pluginDeliveryConfirmed: false,
          });
        }
        if (url.pathname === "/v1/telemetry") {
          const body = (await req.json().catch(() => ({}))) as Any;
          state.telemetryCalls.push({ agent: String(req.headers.get("x-memd-agent") ?? ""), body });
          return Response.json({ ok: true });
        }
        if (url.pathname === "/v1/evidence") {
          const body = (await req.json().catch(() => ({}))) as Any;
          state.evidenceCalls.push({ agent: String(req.headers.get("x-memd-agent") ?? ""), body });
          return Response.json({ ok: true });
        }
        if (url.pathname === "/v1/remember") {
          const body = (await req.json().catch(() => ({}))) as Any;
          state.rememberCalls.push({ agent: String(req.headers.get("x-memd-agent") ?? ""), body });
          return Response.json({ ok: true, note: { id: "note_fake", statement: body.text } });
        }
        return new Response("not_found", { status: 404 });
      },
    });
    cleanups.push(() => server.stop(true));
    const port = Number((server as { port?: number }).port ?? 0);
    return `http://127.0.0.1:${port}`;
  };

  const setupPlugin = async (
    session: Any,
    state: FakeState,
    options: Record<string, unknown> = {},
  ) => {
    const dir = mkdtempSync(join(tmpdir(), "memoria-plugin-wa-e2e-"));
    const restore = saveEnv([
      "MEMD_HOME",
      "MEMORIA_URL",
      "MEMORIA_ENABLED",
      "MEMORIA_CONFIG",
      "MEMORIA_WRITER_AGENTS",
    ]);
    cleanups.push(() => {
      restore();
      rmSync(dir, { recursive: true, force: true });
    });
    const projectDir = join(dir, "projeto");
    mkdirSync(projectDir, { recursive: true });
    session.location = { directory: projectDir };
    const tokenFile = join(dir, "token");
    writeFileSync(tokenFile, "token");
    process.env.MEMD_HOME = join(dir, "memd");
    process.env.MEMORIA_ENABLED = "true";
    process.env.MEMORIA_CONFIG = join(dir, "memoria.json");
    delete process.env.MEMORIA_URL;
    delete process.env.MEMORIA_WRITER_AGENTS;

    const hooks = new Map<string, Any>();
    const tools = new Map<string, Any>();
    const commands = new Map<string, Any>();
    const synthetic: Array<{ sessionID: string; text: string }> = [];
    const registration = { dispose: async () => undefined };
    const toolEditor = {
      list: () => [...tools.values()],
      get: (id: string) => tools.get(id),
      namespace: () => undefined,
      add: (tool: Any) => {
        tools.set(tool.name, tool);
      },
      update: () => undefined,
      remove: (id: string) => {
        tools.delete(id);
      },
    };
    const commandEditor = {
      add: (definition: Any) => {
        commands.set(definition.name, definition);
      },
      list: () => [...commands.values()],
    };
    const ctx: Any = {
      app: { name: "test", version: "0.0.0", channel: "test" },
      location: { directory: projectDir },
      options: {
        enabled: true,
        autostart: false,
        url: state.baseUrl,
        tokenFile,
        telemetry: false,
        commands: false,
        tools: false,
        debug: false,
        timeoutMs: 2000,
        startTimeoutMs: 1000,
        ...options,
      },
      session: {
        get: async () => session,
        hook: async (name: string, callback: Any) => {
          hooks.set(name, callback);
          return registration;
        },
        context: async () => [],
        synthetic: async (input: { sessionID: string; text: string }) => {
          synthetic.push({ sessionID: String(input.sessionID), text: String(input.text) });
        },
      },
      event: {
        subscribe: async function* (opts?: { signal?: AbortSignal }) {
          for (const item of state.stepEvents) yield item;
          while (!opts?.signal?.aborted) {
            await new Promise((done) => setTimeout(done, 20));
          }
        },
      },
      tool: {
        transform: async (callback: (editor: Any) => void) => {
          callback(toolEditor);
          return registration;
        },
        hook: async (name: string, callback: Any) => {
          hooks.set(`tool.${name}`, callback);
          return registration;
        },
      },
      command: {
        transform: async (callback: (editor: Any) => void) => {
          callback(commandEditor);
          return registration;
        },
      },
    };
    const cleanup = await plugin.setup(ctx as never);
    cleanups.push(() => cleanup as never);
    return { hooks, tools, commands, synthetic };
  };

  const waitFor = async <T>(read: () => T | undefined, timeoutMs = 2000): Promise<T | undefined> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = read();
      if (value !== undefined) return value;
      await new Promise((done) => setTimeout(done, 20));
    }
    return undefined;
  };

  test("context hook: default bloqueia nico; allow-list com nico emite capability com agent nico e inicia turno", async () => {
    // Default: nico é somente leitura.
    const defaultState = newState();
    defaultState.baseUrl = await startFakeServer(defaultState);
    const defaultSession = { id: "ses_nico_default", title: "t", agent: "nico" };
    const defaultPlugin = await setupPlugin(defaultSession, defaultState);
    const defaultContext = defaultPlugin.hooks.get("context") as (event: Any) => Promise<void>;
    await defaultContext({
      sessionID: defaultSession.id,
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "pergunta nico default" }] }],
    });
    expect(defaultState.capabilityBodies.length).toBe(0);
    expect(defaultState.startTurnCalls).toBe(0);
    expect(defaultState.injectCalls).toBe(1);

    // Allow-list com nico: escreve.
    const state = newState();
    state.baseUrl = await startFakeServer(state);
    const session = { id: "ses_nico_allowed", title: "t", agent: "nico" };
    const fake = await setupPlugin(session, state, { writerAgents: ["software-engineer", "nico"] });
    const hook = fake.hooks.get("context") as (event: Any) => Promise<void>;
    await hook({
      sessionID: session.id,
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "pergunta nico allow-list" }] }],
    });
    expect(state.capabilityBodies.length).toBeGreaterThanOrEqual(1);
    expect(state.capabilityBodies[0]).toMatchObject({ sessionID: session.id, agent: "nico" });
    expect(state.startTurnCalls).toBe(1);
    expect(state.injectCalls).toBe(1);
  });

  test("subagente nico e builder continuam bloqueados nos hooks mesmo com writerAgents incluindo nico", async () => {
    // Subagente nico (parentID)
    const subState = newState();
    subState.baseUrl = await startFakeServer(subState);
    const subSession = { id: "ses_nico_sub_hook", title: "t", agent: "nico", parentID: "ses_parent" };
    const subPlugin = await setupPlugin(subSession, subState, { writerAgents: ["software-engineer", "nico"] });
    const subContext = subPlugin.hooks.get("context") as (event: Any) => Promise<void>;
    await subContext({
      sessionID: subSession.id,
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "pergunta subagente nico" }] }],
    });
    expect(subState.capabilityBodies.length).toBe(0);
    expect(subState.startTurnCalls).toBe(0);
    expect(subState.injectCalls).toBe(1);

    // Builder
    const builderState = newState();
    builderState.baseUrl = await startFakeServer(builderState);
    const builderSession = { id: "ses_builder_hook", title: "t", agent: "builder" };
    const builderPlugin = await setupPlugin(builderSession, builderState, {
      writerAgents: ["software-engineer", "nico"],
    });
    const builderContext = builderPlugin.hooks.get("context") as (event: Any) => Promise<void>;
    await builderContext({
      sessionID: builderSession.id,
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "pergunta builder" }] }],
    });
    expect(builderState.capabilityBodies.length).toBe(0);
    expect(builderState.startTurnCalls).toBe(0);
    expect(builderState.injectCalls).toBe(1);
  });

  test("idle/execute.after/telemetria/comandos: nico permitido só com writerAgents; default bloqueia", async () => {
    // Default: idle, execute.after e comando não emitem capability para nico.
    const defaultState = newState();
    defaultState.baseUrl = await startFakeServer(defaultState);
    const defaultSession = { id: "ses_nico_hooks_default", title: "t", agent: "nico" };
    const defaultPlugin = await setupPlugin(defaultSession, defaultState, { commands: true });
    await (defaultPlugin.hooks.get("experimental.idle") as (event: Any) => Promise<void>)({
      sessionID: defaultSession.id,
      background: [],
    });
    await (defaultPlugin.hooks.get("tool.execute.after") as (event: Any) => Promise<void>)({
      sessionID: defaultSession.id,
      tool: "bash",
      status: "completed",
      agent: "nico",
      input: {},
      result: {},
    });
    await defaultPlugin.commands.get("memoria")!.execute({
      sessionID: defaultSession.id,
      prompt: { text: "/memoria status" },
    });
    expect(defaultState.capabilityBodies.length).toBe(0);
    expect(defaultState.evidenceCalls.length).toBe(0);
    expect(defaultState.telemetryCalls.length).toBe(0);

    // Allow-list com nico: idle, execute.after, telemetria e comandos reconhecem nico como escritor.
    const state = newState();
    state.baseUrl = await startFakeServer(state);
    state.stepEvents.push({
      id: "evt_1",
      type: "session.step.ended",
      created: Date.now(),
      data: { sessionID: "ses_nico_hooks_allowed", tokens: {}, model: {} },
    });
    const session = { id: "ses_nico_hooks_allowed", title: "t", agent: "nico" };
    const fake = await setupPlugin(session, state, {
      writerAgents: ["software-engineer", "nico"],
      commands: true,
      telemetry: true,
    });
    await (fake.hooks.get("experimental.idle") as (event: Any) => Promise<void>)({
      sessionID: session.id,
      background: [],
    });
    expect(state.capabilityBodies.some((body) => body.agent === "nico")).toBe(true);

    await (fake.hooks.get("tool.execute.after") as (event: Any) => Promise<void>)({
      sessionID: session.id,
      tool: "bash",
      status: "completed",
      agent: "nico",
      input: {},
      result: { ok: true },
    });
    expect(state.evidenceCalls.at(-1)?.agent).toBe("nico");
    expect(state.evidenceCalls.at(-1)?.body).toMatchObject({ sessionID: session.id, tool: "bash" });

    await fake.commands.get("memoria")!.execute({
      sessionID: session.id,
      prompt: { text: "/memoria status" },
    });
    expect(fake.synthetic.at(-1)?.text ?? "").toContain("Projeto:");
    expect(state.capabilityBodies.some((body) => body.agent === "nico")).toBe(true);

    // Telemetria (session.step.ended) emite para nico com x-memd-agent nico.
    const telemetry = await waitFor(() => (state.telemetryCalls.length > 0 ? state.telemetryCalls[0] : undefined));
    expect(telemetry).toBeDefined();
    expect(telemetry?.agent).toBe("nico");
    expect(telemetry?.body?.sessionID).toBe(session.id);
  });
});
