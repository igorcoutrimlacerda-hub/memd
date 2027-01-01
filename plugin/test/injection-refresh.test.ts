import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin, { applyInjection } from "../index.ts";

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

async function waitAck(state: FakeState, expected: number): Promise<void> {
  for (let i = 0; i < 40; i++) {
    if ((state.ackCalls ?? 0) >= expected) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function makeCtx(session: Any, options: Record<string, unknown>) {
  const hooks = new Map<string, Any>();
  const tools = new Map<string, Any>();
  const commands = new Map<string, Any>();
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
  return { ctx, hooks, tools, commands };
}

interface FakeState {
  clean: boolean;
  injectCalls: number;
  capabilityCalls: number;
  startTurnCalls: number;
  statement: string;
  baseUrl?: string;
  ackCalls?: number;
  empty?: boolean;
}

async function startFakeServer(state: FakeState): Promise<string> {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/healthz") return Response.json({ ok: true });
      if (url.pathname === "/v1/status") return Response.json({ ok: true });
      if (url.pathname === "/v1/capability/issue") {
        state.capabilityCalls++;
        return Response.json({ ok: true, capability: "cap_fake", expiresAt: Date.now() + 3_600_000 });
      }
      if (url.pathname === "/v1/turn/start") {
        state.startTurnCalls++;
        return Response.json({ enabled: true, slotID: "slot_fake", reflex: { notes: [], slots: 0 } });
      }
      if (url.pathname === "/v1/inject/ack") {
        state.ackCalls = (state.ackCalls ?? 0) + 1;
        return Response.json({ ok: true, deliveryStatus: "applied", idempotent: false });
      }
      if (url.pathname === "/v1/inject") {
        state.injectCalls++;
        const stableText = state.empty
          ? ""
          : state.clean
            ? "## Memória do projeto (estável)\n- linha limpa"
            : `## Memória do projeto (estável)\n- ${state.statement}`;
        const dynamicText = state.empty
          ? ""
          : state.clean
            ? "## Memória (adendo desta chamada)\n- adendo limpo"
            : `## Memória (adendo desta chamada)\n- ${state.statement}`;
        return Response.json({
          stable: { text: stableText, hash: state.clean ? "h2" : "h1", tokens: 10, frozen: false },
          dynamic: { text: dynamicText, noteIDs: [], checklistIDs: [], hash: state.clean ? "d2" : "d1", tokens: 5 },
          slotID: "slot_fake",
          projectID: "prj_fake",
          now: Date.now(),
          deliveryID: `inj_fake_${state.injectCalls}`,
          deliveryStatus: "prepared",
          pluginDeliveryConfirmed: false,
        });
      }
      return new Response("not_found", { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  const port = Number((server as { port?: number }).port ?? 0);
  return `http://127.0.0.1:${port}`;
}

async function setupPlugin(session: Any, state: FakeState) {
  const dir = mkdtempSync(join(tmpdir(), "memoria-plugin-e71-"));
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
  session.location = { directory: projectDir };
  const tokenFile = join(dir, "token");
  writeFileSync(tokenFile, "token");
  process.env.MEMD_HOME = join(dir, "memd");
  process.env.MEMORIA_ENABLED = "true";
  process.env.MEMORIA_CONFIG = join(dir, "memoria.json");
  delete process.env.MEMORIA_URL;
  const fake = makeCtx(session, {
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
  });
  const cleanup = await plugin.setup(fake.ctx as never);
  cleanups.push(() => cleanup as never);
  return { fake, dir, projectDir };
}

describe("E7.1 plugin — cache real de injeção (stable/dynamic) após esquecimento", () => {
  test("applyInjection substitui stable por hash novo, remove stable vazio e renova dynamic sem duplicar", () => {
    const target: Any = {
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "pergunta" }] }],
    };
    const statement = "SEGREDO_PLUGIN_E71_DIRETO";
    const inj1: Any = {
      stable: { text: `## Memória do projeto (estável)\n- ${statement}`, hash: "h1", tokens: 10, frozen: false },
      dynamic: {
        text: `## Memória (adendo)\n- ${statement}`,
        noteIDs: [],
        checklistIDs: [],
        hash: "d1",
        tokens: 4,
      },
      slotID: "s",
      projectID: "p",
      now: 1,
    };
    applyInjection(target as unknown as Parameters<typeof applyInjection>[0], inj1 as unknown as Parameters<typeof applyInjection>[1]);
    expect(target.system.length).toBe(1);
    expect(target.system[0].text).toContain(statement);
    expect(target.system[0].metadata.hash).toBe("h1");
    expect(JSON.stringify(target.messages)).toContain(statement);

    const inj2: Any = {
      stable: { text: "## Memória do projeto (estável)\n- linha limpa", hash: "h2", tokens: 8, frozen: false },
      dynamic: {
        text: "## Memória (adendo)\n- adendo limpo",
        noteIDs: [],
        checklistIDs: [],
        hash: "d2",
        tokens: 2,
      },
      slotID: "s",
      projectID: "p",
      now: 2,
    };
    applyInjection(target as unknown as Parameters<typeof applyInjection>[0], inj2 as unknown as Parameters<typeof applyInjection>[1]);
    expect(target.system.length).toBe(1);
    expect(target.system[0].text).not.toContain(statement);
    expect(target.system[0].text).toContain("linha limpa");
    expect(target.system[0].metadata.hash).toBe("h2");
    const messages2 = JSON.stringify(target.messages);
    expect(messages2).not.toContain(statement);
    expect(messages2).toContain("adendo limpo");
    expect((messages2.match(/adendo limpo/g) ?? []).length).toBe(1);

    applyInjection(target as unknown as Parameters<typeof applyInjection>[0], inj2 as unknown as Parameters<typeof applyInjection>[1]);
    expect(target.system.length).toBe(1);
    expect((JSON.stringify(target.messages).match(/adendo limpo/g) ?? []).length).toBe(1);

    const injEmpty: Any = {
      stable: { text: "", hash: "h0", tokens: 0, frozen: false },
      dynamic: { text: "", noteIDs: [], checklistIDs: [], hash: "", tokens: 0 },
      slotID: "s",
      projectID: "p",
      now: 3,
    };
    applyInjection(target as unknown as Parameters<typeof applyInjection>[0], injEmpty as unknown as Parameters<typeof applyInjection>[1]);
    expect(target.system.length).toBe(0);
    expect(JSON.stringify(target.messages)).not.toContain("adendo limpo");
  });

  test("contexto read-only com fake server: stable muda após esquecimento, substitui sem duplicar e renova inject", async () => {
    const state: FakeState = {
      clean: false,
      injectCalls: 0,
      capabilityCalls: 0,
      startTurnCalls: 0,
      statement: "SEGREDO_PLUGIN_CTX_E71",
    };
    state.baseUrl = await startFakeServer(state);
    const session = { id: "ses_planner_e71", title: "t", agent: "planner", location: { directory: "" } };
    const { fake } = await setupPlugin(session, state);
    const hook = fake.hooks.get("context") as (event: Any) => Promise<void>;
    expect(hook).toBeDefined();

    const target1: Any = {
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "primeira pergunta" }] }],
    };
    await hook({ sessionID: session.id, ...target1 });
    expect(state.injectCalls).toBe(1);
    await waitAck(state, 1);
    expect(state.ackCalls).toBe(1);
    expect(target1.system.length).toBe(1);
    expect(target1.system[0].text).toContain(state.statement);
    expect(target1.system[0].metadata.hash).toBe("h1");
    expect(JSON.stringify(target1.messages)).toContain(state.statement);

    // "Esquecimento": servidor retorna novo hash estável sem o statement.
    state.clean = true;
    const target2: Any = {
      system: target1.system.map((part: Any) => ({ ...part, metadata: { ...part.metadata } })),
      messages: [{ role: "user", content: [{ type: "text", text: "segunda pergunta" }] }],
    };
    await hook({ sessionID: session.id, ...target2 });
    expect(state.injectCalls).toBe(2);
    await waitAck(state, 2);
    expect(state.ackCalls).toBe(2);
    expect(target2.system.length).toBe(1);
    expect(target2.system[0].text).not.toContain(state.statement);
    expect(target2.system[0].text).toContain("linha limpa");
    expect(target2.system[0].metadata.hash).toBe("h2");
    const messages2 = JSON.stringify(target2.messages);
    expect(messages2).not.toContain(state.statement);
    expect(messages2).toContain("adendo limpo");
    expect((messages2.match(/adendo limpo/g) ?? []).length).toBe(1);

    const target3: Any = {
      system: target2.system.map((part: Any) => ({ ...part, metadata: { ...part.metadata } })),
      messages: [{ role: "user", content: [{ type: "text", text: "terceira pergunta" }] }],
    };
    await hook({ sessionID: session.id, ...target3 });
    expect(state.injectCalls).toBe(3);
    expect(target3.system.length).toBe(1);
    expect(target3.system[0].text).not.toContain(state.statement);
    expect(target3.system[0].metadata.hash).toBe("h2");
    expect(state.startTurnCalls).toBe(0);
  });

  test("writer: tool memory_* invalida pending.injection e próximo contexto renova injeção", async () => {
    const state: FakeState = {
      clean: false,
      injectCalls: 0,
      capabilityCalls: 0,
      startTurnCalls: 0,
      statement: "SEGREDO_PLUGIN_WRITER_E71",
    };
    state.baseUrl = await startFakeServer(state);
    const session = { id: "ses_writer_e71", title: "t", agent: "software-engineer", location: { directory: "" } };
    const { fake } = await setupPlugin(session, state);
    const hook = fake.hooks.get("context") as (event: Any) => Promise<void>;
    const target1: Any = {
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "pedido um" }] }],
    };
    await hook({ sessionID: session.id, ...target1 });
    expect(state.capabilityCalls).toBeGreaterThanOrEqual(1);
    expect(state.startTurnCalls).toBe(1);
    expect(state.injectCalls).toBe(1);
    await waitAck(state, 1);
    expect(state.ackCalls).toBe(1);
    expect(target1.system[0]?.text ?? "").toContain(state.statement);

    const toolHook = fake.hooks.get("tool.execute.after") as (event: Any) => Promise<void>;
    expect(toolHook).toBeDefined();
    await toolHook({ sessionID: session.id, tool: "memory_forget", status: "completed" });
    expect(state.injectCalls).toBe(1);

    state.clean = true;
    const target2: Any = {
      system: target1.system.map((part: Any) => ({ ...part, metadata: { ...part.metadata } })),
      messages: [{ role: "user", content: [{ type: "text", text: "pedido dois" }] }],
    };
    await hook({ sessionID: session.id, ...target2 });
    expect(state.injectCalls).toBe(2);
    expect(target2.system.length).toBe(1);
    expect(target2.system[0].text).not.toContain(state.statement);
    expect(target2.system[0].text).toContain("linha limpa");
    expect(target2.system[0].metadata.hash).toBe("h2");
  });

  test("não confirma entrega quando a injeção não é aplicada (sem userText ou injeção vazia)", async () => {
    const state: FakeState = {
      clean: true,
      injectCalls: 0,
      capabilityCalls: 0,
      startTurnCalls: 0,
      statement: "SEGREDO_PLUGIN_NAO_APLICADO",
      empty: true,
    };
    state.baseUrl = await startFakeServer(state);
    const session = { id: "ses_planner_no_apply", title: "t", agent: "planner", location: { directory: "" } };
    const { fake } = await setupPlugin(session, state);
    const hook = fake.hooks.get("context") as (event: Any) => Promise<void>;
    const withoutUserText: Any = { system: [], messages: [] };
    await hook({ sessionID: session.id, ...withoutUserText });
    expect(state.injectCalls).toBe(0);
    expect(state.ackCalls ?? 0).toBe(0);
    const emptyTarget: Any = {
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "pergunta sem memória" }] }],
    };
    await hook({ sessionID: session.id, ...emptyTarget });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(state.injectCalls).toBe(1);
    expect(state.ackCalls ?? 0).toBe(0);
  });
});
