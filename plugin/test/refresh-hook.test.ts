import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../index.ts";
import { REFRESH_LINE_PREFIX } from "../src/refresh.ts";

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

interface FakeState {
  injectCalls: number;
  capabilityCalls: number;
  startTurnCalls: number;
  ackCalls: number;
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
        state.ackCalls++;
        return Response.json({ ok: true, deliveryStatus: "applied", idempotent: false });
      }
      if (url.pathname === "/v1/inject") {
        state.injectCalls++;
        return Response.json({
          stable: {
            text: "## Memória do projeto (estável)\n- linha estável",
            hash: "h1",
            tokens: 10,
            frozen: false,
          },
          dynamic: {
            text: "## Memória (adendo desta chamada)\n- adendo dinâmico",
            noteIDs: [],
            checklistIDs: [],
            hash: "d1",
            tokens: 5,
          },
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

const REFRESH_ENV_KEYS = [
  "MEMORIA_REFRESH_ENABLED",
  "MEMORIA_REFRESH_THRESHOLD_RATIO",
  "MEMORIA_REFRESH_CONTEXT_WINDOW_TOKENS",
] as const;

async function setupPlugin(options: {
  sessionID: string;
  agent: string;
  refresh?: Record<string, unknown>;
}) {
  const dir = mkdtempSync(join(tmpdir(), "memoria-plugin-refresh-"));
  const savedEnv: Record<string, string | undefined> = {
    MEMD_HOME: process.env.MEMD_HOME,
    MEMORIA_URL: process.env.MEMORIA_URL,
    MEMORIA_ENABLED: process.env.MEMORIA_ENABLED,
    MEMORIA_CONFIG: process.env.MEMORIA_CONFIG,
  };
  for (const key of REFRESH_ENV_KEYS) savedEnv[key] = process.env[key];
  cleanups.push(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  for (const key of REFRESH_ENV_KEYS) delete process.env[key];

  const projectDir = join(dir, "projeto");
  mkdirSync(projectDir, { recursive: true });
  const session: Any = {
    id: options.sessionID,
    title: "teste refresh",
    agent: options.agent,
    location: { directory: projectDir },
  };
  const tokenFile = join(dir, "token");
  writeFileSync(tokenFile, "token");
  process.env.MEMD_HOME = join(dir, "memd");
  process.env.MEMORIA_ENABLED = "true";
  process.env.MEMORIA_CONFIG = join(dir, "memoria.json");
  delete process.env.MEMORIA_URL;

  const state: FakeState = { injectCalls: 0, capabilityCalls: 0, startTurnCalls: 0, ackCalls: 0 };
  const baseUrl = await startFakeServer(state);
  const fake = makeCtx(session, {
    enabled: true,
    autostart: false,
    url: baseUrl,
    tokenFile,
    telemetry: false,
    commands: false,
    tools: false,
    debug: false,
    timeoutMs: 2000,
    startTimeoutMs: 1000,
    ...(options.refresh ? { refresh: options.refresh } : {}),
  });
  const cleanup = await plugin.setup(fake.ctx as never);
  cleanups.push(() => cleanup as never);
  const context = fake.hooks.get("context") as (event: Any) => Promise<void>;
  const compaction = fake.hooks.get("compaction") as (event: Any) => Promise<void>;
  return { hooks: fake.hooks, context, compaction, state };
}

function targetWith(input: { messageID: string; text: string; systemText?: string }): Any {
  return {
    system: input.systemText ? [{ type: "text", text: input.systemText }] : [],
    messages: [
      {
        role: "user",
        id: input.messageID,
        content: [{ type: "text", text: input.text }],
      },
    ],
  };
}

function textOf(target: Any): string {
  return JSON.stringify({ system: target.system, messages: target.messages });
}

function countRefreshLines(target: Any): number {
  return (textOf(target).match(new RegExp(REFRESH_LINE_PREFIX, "g")) ?? []).length;
}

describe("refresh hook — linha FATO memoria-refresh-pendente no bloco dinâmico (só writer)", () => {
  test("compaction ⇒ próximo contexto injeta reason=compaction e consome a pendência", async () => {
    const sessionID = "ses_refresh_compaction";
    const { context, compaction } = await setupPlugin({
      sessionID,
      agent: "software-engineer",
      refresh: { thresholdRatio: 0.6, contextWindowTokens: 1_000_000, maxForcedPerCycle: 1 },
    });
    await compaction({ sessionID });

    const target1 = targetWith({ messageID: "msg_c1", text: "pedido após compactação" });
    await context({ sessionID, ...target1 });
    const text1 = textOf(target1);
    expect(text1).toContain(`${REFRESH_LINE_PREFIX} reason=compaction`);
    expect(countRefreshLines(target1)).toBe(1);
    // nunca no bloco estável
    expect(JSON.stringify(target1.system)).not.toContain(REFRESH_LINE_PREFIX);

    const target2 = targetWith({ messageID: "msg_c1", text: "pedido após compactação" });
    await context({ sessionID, ...target2 });
    expect(countRefreshLines(target2)).toBe(0);
    expect(JSON.stringify(target2.system)).not.toContain(REFRESH_LINE_PREFIX);
  });

  test("tokens ≥ 60% da janela ⇒ injeta reason=threshold 1× por messageID (não repete no mesmo turno)", async () => {
    const sessionID = "ses_refresh_threshold";
    const { context } = await setupPlugin({
      sessionID,
      agent: "software-engineer",
      refresh: { thresholdRatio: 0.6, contextWindowTokens: 1000, maxForcedPerCycle: 1 },
    });
    // threshold = 600 tokens ⇒ ~2400 chars no alvo
    const bigText = "x".repeat(2600);

    const target1 = targetWith({ messageID: "msg_t1", text: bigText });
    await context({ sessionID, ...target1 });
    const text1 = textOf(target1);
    expect(text1).toContain(`${REFRESH_LINE_PREFIX} reason=threshold tokens=`);
    expect(text1).toContain("/1000");
    expect(countRefreshLines(target1)).toBe(1);

    // segundo contexto no mesmo turno (mesmo messageID): não repete
    const target2 = targetWith({ messageID: "msg_t1", text: bigText });
    await context({ sessionID, ...target2 });
    expect(countRefreshLines(target2)).toBe(0);

    // novo messageID (novo turno): novo forçado
    const target3 = targetWith({ messageID: "msg_t2", text: bigText });
    await context({ sessionID, ...target3 });
    expect(countRefreshLines(target3)).toBe(1);
  });

  test("sessão não-writer nunca recebe a linha (nem após compaction, nem com contexto grande)", async () => {
    const sessionID = "ses_refresh_planner";
    const { context, compaction } = await setupPlugin({
      sessionID,
      agent: "planner",
      refresh: { thresholdRatio: 0.6, contextWindowTokens: 1000, maxForcedPerCycle: 1 },
    });
    await compaction({ sessionID });
    const target1 = targetWith({ messageID: "msg_p1", text: "x".repeat(2600) });
    await context({ sessionID, ...target1 });
    expect(textOf(target1)).not.toContain(REFRESH_LINE_PREFIX);
    expect(countRefreshLines(target1)).toBe(0);
  });

  test("refresh.enabled=false não injeta (mesmo após compaction e contexto grande)", async () => {
    const sessionID = "ses_refresh_disabled";
    const { context, compaction } = await setupPlugin({
      sessionID,
      agent: "software-engineer",
      refresh: { enabled: false, thresholdRatio: 0.6, contextWindowTokens: 1000, maxForcedPerCycle: 1 },
    });
    await compaction({ sessionID });
    const target1 = targetWith({ messageID: "msg_d1", text: "x".repeat(2600) });
    await context({ sessionID, ...target1 });
    expect(textOf(target1)).not.toContain(REFRESH_LINE_PREFIX);
  });
});
