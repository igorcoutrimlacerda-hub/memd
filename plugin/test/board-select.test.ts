import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemdClient } from "../src/client.ts";
import { registerTools } from "../src/tools.ts";
import type { Deps } from "../src/deps.ts";
import type { ProjectRef } from "../src/identity.ts";

type Any = Record<string, any>;

interface Captured {
  method: string;
  path: string;
  query: Record<string, string>;
  body: Any;
}

async function readBody(req: IncomingMessage): Promise<Any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? (JSON.parse(text) as Any) : {};
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function startWhiteboardMock(
  captured: Captured[],
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const body = method === "POST" ? await readBody(req) : {};
    captured.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
    if (method === "POST" && url.pathname === "/v1/capability/issue") {
      send(res, 200, { ok: true, capability: "cap_1", expiresAt: Date.now() + 6 * 60 * 60 * 1000 });
      return;
    }
    if (method === "GET" && url.pathname === "/v1/whiteboard") {
      const board = url.searchParams.get("board");
      if (board) {
        send(res, 200, { board: { board, content: `conteúdo de ${board}`, version: 2, updatedAt: 1 } });
        return;
      }
      send(res, 200, { board: { content: "conteúdo da sessão", version: 1, updated_at: 1 } });
      return;
    }
    if (method === "POST" && url.pathname === "/v1/whiteboard") {
      if (typeof body.board === "string") {
        send(res, 200, { board: { board: body.board, content: String(body.content ?? ""), version: 1, updatedAt: 1 } });
        return;
      }
      send(res, 200, { content: String(body.content ?? ""), version: 1, updated_at: 1 });
      return;
    }
    if (method === "POST" && url.pathname === "/v1/whiteboard/select") {
      send(res, 200, { cycleBoard: String(body.board ?? "") });
      return;
    }
    send(res, 404, { error: "not_found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("MemdClient — quadro nomeado (N2.5) é aditivo", () => {
  test("whiteboard com board envia ?board=; sem board mantém a query legada", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-plugin-board-client-"));
    const tokenFile = join(tmp, "token");
    writeFileSync(tokenFile, "token-teste");
    const captured: Captured[] = [];
    const mock = await startWhiteboardMock(captured);
    cleanups.push(async () => {
      await mock.close();
      rmSync(tmp, { recursive: true, force: true });
    });
    const client = new MemdClient(mock.baseUrl, tokenFile, 2000);

    await client.whiteboard("prj_A", "ses_1", "pesquisa");
    const withBoard = captured.filter((item) => item.path === "/v1/whiteboard").at(-1)!;
    expect(withBoard.query.board).toBe("pesquisa");
    expect(withBoard.query.projectID).toBe("prj_A");
    expect(withBoard.query.sessionID).toBe("ses_1");

    await client.whiteboard("prj_A", "ses_1");
    const withoutBoard = captured.filter((item) => item.path === "/v1/whiteboard").at(-1)!;
    expect(withoutBoard.query.board).toBeUndefined();
    expect(withoutBoard.query.projectID).toBe("prj_A");
  });

  test("writeWhiteboard repassa board no body e selectBoard chama POST /v1/whiteboard/select", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-plugin-board-client-2-"));
    const tokenFile = join(tmp, "token");
    writeFileSync(tokenFile, "token-teste");
    const captured: Captured[] = [];
    const mock = await startWhiteboardMock(captured);
    cleanups.push(async () => {
      await mock.close();
      rmSync(tmp, { recursive: true, force: true });
    });
    const client = new MemdClient(mock.baseUrl, tokenFile, 2000);
    await client.ensureWriterCapability({ sessionID: "ses_1", agent: "software-engineer", projectID: "prj_A" });

    await client.writeWhiteboard({ projectID: "prj_A", sessionID: "ses_1", board: "pesquisa", content: "x" });
    const write = captured.filter((item) => item.path === "/v1/whiteboard" && item.method === "POST").at(-1)!;
    expect(write.body.board).toBe("pesquisa");
    expect(write.body.content).toBe("x");

    const selected = await client.selectBoard({ projectID: "prj_A", sessionID: "ses_1", board: "pesquisa" });
    expect(selected.cycleBoard).toBe("pesquisa");
    const select = captured.filter((item) => item.path === "/v1/whiteboard/select").at(-1)!;
    expect(select.method).toBe("POST");
    expect(select.body.board).toBe("pesquisa");
    expect(select.body.projectID).toBe("prj_A");
  });
});

function fakeCtx(): { ctx: Any; tools: Map<string, Any> } {
  const tools = new Map<string, Any>();
  const editor = {
    add: (tool: Any) => {
      tools.set(tool.name, tool);
    },
  };
  return {
    ctx: { tool: { transform: async (callback: (e: Any) => void) => callback(editor) } } as Any,
    tools,
  };
}

function fakeDeps(client: Any, agents: Record<string, { agent: string }>): Deps {
  const project: ProjectRef = { id: "prj_board", directory: "/tmp/prj_board" };
  return {
    ensure: async () => client as never,
    sessionInfo: async (sessionID: string) => agents[sessionID] as never,
    projectOf: () => project,
  };
}

async function boardTool(client: Any, agents: Record<string, { agent: string }>): Promise<Any> {
  const { ctx, tools } = fakeCtx();
  await registerTools(ctx as never, fakeDeps(client, agents));
  const tool = tools.get("memory_board");
  expect(tool).toBeTruthy();
  return tool as Any;
}

describe("memory_board — action select e parâmetro board (N2.5)", () => {
  test("schema declara board (maxLength 64) e action select", async () => {
    const tool = await boardTool(
      { ensureWriterCapability: async () => true },
      { ses_se: { agent: "software-engineer" } },
    );
    expect(tool.input.properties.board.type).toBe("string");
    expect(tool.input.properties.board.maxLength).toBe(64);
    expect(tool.input.properties.action.enum).toEqual(["read", "write", "clear", "select"]);
  });

  test("read com board chama whiteboard(projectID, sessionID, board) e devolve o quadro nomeado", async () => {
    const calls: Any[] = [];
    const client = {
      ensureWriterCapability: async () => true,
      whiteboard: async (...args: Any[]) => {
        calls.push(args);
        return { board: { board: args[2], content: "conteúdo nomeado", version: 1 } };
      },
    };
    const tool = await boardTool(client, { ses_se: { agent: "software-engineer" } });
    const result = await tool.execute({ action: "read", board: "pesquisa" }, { sessionID: "ses_se" });
    expect(calls).toEqual([["prj_board", "ses_se", "pesquisa"]]);
    expect(String(result.content)).toBe("conteúdo nomeado");
  });

  test("write/clear/select com board enviam board ao client", async () => {
    const writes: Any[] = [];
    const selects: Any[] = [];
    const client = {
      ensureWriterCapability: async () => true,
      writeWhiteboard: async (input: Any) => {
        writes.push(input);
        return {};
      },
      selectBoard: async (input: Any) => {
        selects.push(input);
        return { cycleBoard: input.board };
      },
    };
    const tool = await boardTool(client, { ses_se: { agent: "software-engineer" } });

    const wrote = await tool.execute({ action: "write", board: "pesquisa", content: "hipótese" }, { sessionID: "ses_se" });
    expect(wrote.content).toContain("Quadro pesquisa atualizado");
    expect(writes.at(-1)).toEqual({ projectID: "prj_board", sessionID: "ses_se", board: "pesquisa", content: "hipótese" });

    const selected = await tool.execute({ action: "select", board: "pesquisa" }, { sessionID: "ses_se" });
    expect(String(selected.content)).toContain("Quadro do ciclo: pesquisa");
    expect(selects).toEqual([{ projectID: "prj_board", sessionID: "ses_se", board: "pesquisa" }]);

    // Sem board: write/clear mantêm o comportamento legado (quadro por sessão).
    await tool.execute({ action: "write", content: "legado" }, { sessionID: "ses_se" });
    expect(writes.at(-1)).toEqual({ projectID: "prj_board", sessionID: "ses_se", content: "legado" });
    await tool.execute({ action: "clear" }, { sessionID: "ses_se" });
    expect(writes.at(-1)).toEqual({ projectID: "prj_board", sessionID: "ses_se", clear: true });
  });

  test("não-writer é bloqueado em write/clear/select, mas pode ler", async () => {
    const calls: string[] = [];
    const client = {
      ensureWriterCapability: async () => false,
      whiteboard: async () => {
        calls.push("whiteboard");
        return { board: { content: "leitura permitida" } };
      },
      writeWhiteboard: async () => {
        calls.push("write");
        return {};
      },
      selectBoard: async () => {
        calls.push("select");
        return {};
      },
    };
    const tool = await boardTool(client, { ses_builder: { agent: "builder" } });
    const ctx = { sessionID: "ses_builder", agent: "builder" };

    const read = await tool.execute({ action: "read", board: "pesquisa" }, ctx);
    expect(String(read.content)).toContain("leitura permitida");

    for (const input of [
      { action: "write", board: "pesquisa", content: "x" },
      { action: "clear", board: "pesquisa" },
      { action: "select", board: "pesquisa" },
      { action: "write", content: "x" },
      { action: "clear" },
    ]) {
      const denied = await tool.execute(input, ctx);
      expect(String(denied.content)).toContain("Software Engineer");
    }
    expect(calls).toEqual(["whiteboard"]);
  });

  test("select sem board devolve aviso", async () => {
    const tool = await boardTool(
      { ensureWriterCapability: async () => true, selectBoard: async () => ({}) },
      { ses_se: { agent: "software-engineer" } },
    );
    const result = await tool.execute({ action: "select" }, { sessionID: "ses_se" });
    expect(String(result.content)).toContain("Informe o nome do quadro");
  });
});
