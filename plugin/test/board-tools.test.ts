import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemdClient, MemdError } from "../src/client.ts";
import { registerTools } from "../src/tools.ts";
import type { Deps } from "../src/deps.ts";
import type { ProjectRef } from "../src/identity.ts";

type Any = Record<string, any>;

interface Captured {
  method: string;
  path: string;
  query: Record<string, string>;
  body: Any;
  headers: Record<string, string | string[] | undefined>;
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

const BOARD_INDEX = [
  { name: "ciclo", chars: 120, version: 3, updatedAt: 1700000000000, summary: "foco atual e próximo passo" },
  { name: "pesquisa", chars: 64, version: 1, updatedAt: 1700000001000, summary: "hipóteses abertas" },
];

async function startBoardsMock(captured: Captured[]): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const body = method === "POST" ? await readBody(req) : {};
    captured.push({
      method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body,
      headers: req.headers,
    });
    if (method === "GET" && url.pathname === "/v1/boards") {
      send(res, 200, { boards: BOARD_INDEX, router: false });
      return;
    }
    if (method === "GET" && url.pathname === "/v1/boards/ciclo") {
      send(res, 200, { board: BOARD_INDEX[0] });
      return;
    }
    if (method === "GET" && url.pathname === "/v1/boards/ciclo/read") {
      const budget = Number(url.searchParams.get("token_budget") ?? 400);
      send(res, 200, {
        board: { name: "ciclo", version: 3, updatedAt: 1700000000000, truncated: false, tokenBudget: budget },
        untrusted: true,
        text: "<<DADO_NAO_CONFIAVEL>>\nconteúdo do ciclo\n<<FIM>>",
      });
      return;
    }
    if (method === "GET" && url.pathname === "/v1/boards/ausente/read") {
      send(res, 404, { error: "quadro_inexistente" });
      return;
    }
    if (method === "GET" && url.pathname.startsWith("/v1/boards/")) {
      send(res, 404, { error: "quadro_inexistente" });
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

describe("MemdClient — DBMA fase 1 (D5) boards/inspectBoard/readBoard", () => {
  test("boards chama GET /v1/boards?projectID=", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-plugin-boards-client-"));
    const tokenFile = join(tmp, "token");
    writeFileSync(tokenFile, "token-teste");
    const captured: Captured[] = [];
    const mock = await startBoardsMock(captured);
    cleanups.push(async () => {
      await mock.close();
      rmSync(tmp, { recursive: true, force: true });
    });
    const client = new MemdClient(mock.baseUrl, tokenFile, 2000);

    const index = await client.boards("prj_A");
    expect(Array.isArray(index.boards)).toBe(true);
    expect(index.router).toBe(false);
    const call = captured.at(-1)!;
    expect(call.method).toBe("GET");
    expect(call.path).toBe("/v1/boards");
    expect(call.query.projectID).toBe("prj_A");
  });

  test("inspectBoard usa /v1/boards/:slug com encodeURIComponent e projectID", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-plugin-boards-client-2-"));
    const tokenFile = join(tmp, "token");
    writeFileSync(tokenFile, "token-teste");
    const captured: Captured[] = [];
    const mock = await startBoardsMock(captured);
    cleanups.push(async () => {
      await mock.close();
      rmSync(tmp, { recursive: true, force: true });
    });
    const client = new MemdClient(mock.baseUrl, tokenFile, 2000);

    const inspected = await client.inspectBoard("prj_A", "ciclo");
    expect((inspected.board as Any).name).toBe("ciclo");
    const call = captured.at(-1)!;
    expect(call.method).toBe("GET");
    expect(call.path).toBe("/v1/boards/ciclo");
    expect(call.query.projectID).toBe("prj_A");

    // Slug com caractere reservado é codificado (não injeta path).
    await client.inspectBoard("prj_A", "a/b").catch(() => undefined);
    const encoded = captured.at(-1)!;
    expect(encoded.path).toBe("/v1/boards/a%2Fb");
  });

  test("readBoard usa /v1/boards/:slug/read com token_budget (default 400)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-plugin-boards-client-3-"));
    const tokenFile = join(tmp, "token");
    writeFileSync(tokenFile, "token-teste");
    const captured: Captured[] = [];
    const mock = await startBoardsMock(captured);
    cleanups.push(async () => {
      await mock.close();
      rmSync(tmp, { recursive: true, force: true });
    });
    const client = new MemdClient(mock.baseUrl, tokenFile, 2000);

    const readDefault = await client.readBoard("prj_A", "ciclo");
    expect(readDefault.untrusted).toBe(true);
    expect(String(readDefault.text)).toContain("conteúdo do ciclo");
    const dflt = captured.at(-1)!;
    expect(dflt.method).toBe("GET");
    expect(dflt.path).toBe("/v1/boards/ciclo/read");
    expect(dflt.query.projectID).toBe("prj_A");
    expect(dflt.query.token_budget).toBe("400");

    const readCustom = await client.readBoard("prj_A", "ciclo", 1200);
    expect((readCustom.board as Any).tokenBudget).toBe(1200);
    const custom = captured.at(-1)!;
    expect(custom.query.token_budget).toBe("1200");

    await expect(client.readBoard("prj_A", "ausente", 400)).rejects.toThrow();
    const missing = captured.at(-1)!;
    expect(missing.path).toBe("/v1/boards/ausente/read");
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

async function boardsTools(client: Any, agents: Record<string, { agent: string }>): Promise<Map<string, Any>> {
  const { ctx, tools } = fakeCtx();
  await registerTools(ctx as never, fakeDeps(client, agents));
  return tools;
}

describe("memory_list_boards / memory_inspect_board / memory_read_board (D5) — read-only", () => {
  test("registra as 3 tools com schema fechado, limites e aviso de dado não confiável", async () => {
    const tools = await boardsTools(
      { ensureWriterCapability: async () => true },
      { ses_builder: { agent: "builder" } },
    );

    const list = tools.get("memory_list_boards")!;
    const inspect = tools.get("memory_inspect_board")!;
    const read = tools.get("memory_read_board")!;
    expect(list).toBeTruthy();
    expect(inspect).toBeTruthy();
    expect(read).toBeTruthy();

    for (const tool of [list, inspect, read]) {
      expect(tool.input.type).toBe("object");
      expect(tool.input.additionalProperties).toBe(false);
      expect(String(tool.description).toLowerCase()).toContain("não confiável");
      expect(String(tool.description).toLowerCase()).toContain("somente leitura");
    }

    expect(list.input.properties.topic.type).toBe("string");
    expect(list.input.properties.topic.maxLength).toBe(64);
    expect(list.input.required).toBeUndefined();

    expect(inspect.input.properties.board.type).toBe("string");
    expect(inspect.input.properties.board.maxLength).toBe(64);
    expect(inspect.input.required).toEqual(["board"]);
    expect(inspect.input.properties.token_budget).toBeUndefined();

    expect(read.input.properties.board.type).toBe("string");
    expect(read.input.properties.board.maxLength).toBe(64);
    expect(read.input.properties.token_budget.type).toBe("integer");
    expect(read.input.properties.token_budget.minimum).toBe(100);
    expect(read.input.properties.token_budget.maximum).toBe(4000);
    expect(read.input.properties.token_budget.default).toBe(400);
    expect(read.input.required).toEqual(["board"]);
  });

  test("nenhuma das 3 tools emite/usa capability de escrita; subagente builder lê normalmente", async () => {
    let writerCalls = 0;
    const calls: string[] = [];
    const client = {
      ensureWriterCapability: async () => {
        writerCalls += 1;
        return true;
      },
      boards: async (projectID: string) => {
        calls.push(`boards:${projectID}`);
        return { boards: BOARD_INDEX, router: true };
      },
      inspectBoard: async (projectID: string, board: string) => {
        calls.push(`inspect:${projectID}:${board}`);
        return { board: BOARD_INDEX[0] };
      },
      readBoard: async (projectID: string, board: string, budget: number) => {
        calls.push(`read:${projectID}:${board}:${budget}`);
        return {
          board: { name: board, version: 3, tokenBudget: budget, truncated: false },
          untrusted: true,
          text: "conteúdo",
        };
      },
    };
    const tools = await boardsTools(client, { ses_builder: { agent: "builder" } });
    const ctx = { sessionID: "ses_builder", agent: "builder" };

    const listed = await tools.get("memory_list_boards")!.execute({}, ctx);
    expect(String(listed.content)).toContain("ciclo");
    expect(String(listed.content)).toContain("pesquisa");

    const inspected = await tools.get("memory_inspect_board")!.execute({ board: "ciclo" }, ctx);
    expect(String(inspected.content)).toContain("Quadro: ciclo");

    const read = await tools.get("memory_read_board")!.execute({ board: "ciclo" }, ctx);
    expect(String(read.content)).toContain("conteúdo");

    expect(writerCalls).toBe(0);
    expect(calls).toEqual([
      "boards:prj_board",
      "inspect:prj_board:ciclo",
      "read:prj_board:ciclo:400",
    ]);
  });

  test("list_boards filtra por topic (minúsculas) e metadata expõe router", async () => {
    const client = {
      ensureWriterCapability: async () => true,
      boards: async () => ({ boards: BOARD_INDEX, router: true }),
    };
    const tools = await boardsTools(client, { ses_builder: { agent: "builder" } });
    const ctx = { sessionID: "ses_builder", agent: "builder" };

    const filtered = await tools.get("memory_list_boards")!.execute({ topic: "HIPÓTESE" }, ctx);
    expect(String(filtered.content)).toContain("pesquisa");
    expect(String(filtered.content)).not.toContain("ciclo ·");
    expect(filtered.metadata).toEqual({ boards: 1, router: true, topic: "HIPÓTESE" });

    const none = await tools.get("memory_list_boards")!.execute({ topic: "inexistente" }, ctx);
    expect(String(none.content)).toContain('Nenhum quadro nomeado encontrado para o tema "inexistente"');
  });

  test("inspect_board traduz 404 (quadro_inexistente) e 400 em mensagem legível", async () => {
    const client = {
      ensureWriterCapability: async () => true,
      inspectBoard: async (_projectID: string, board: string) => {
        if (board === "ausente") throw new MemdError('{"error":"quadro_inexistente"}', 404, "quadro_inexistente");
        if (board === "invalido!") throw new MemdError('{"error":"nome_quadro_invalido"}', 400, "nome_quadro_invalido");
        throw new MemdError('{"error":"not_found"}', 404, "not_found");
      },
    };
    const tools = await boardsTools(client, { ses_builder: { agent: "builder" } });
    const ctx = { sessionID: "ses_builder", agent: "builder" };
    const inspect = tools.get("memory_inspect_board")!;

    const missing = await inspect.execute({ board: "ausente" }, ctx);
    expect(String(missing.content)).toContain('Quadro "ausente" não encontrado');

    const invalid = await inspect.execute({ board: "invalido!" }, ctx);
    expect(String(invalid.content)).toContain("Nome de quadro inválido");

    const disabled = await inspect.execute({ board: "ciclo" }, ctx);
    expect(String(disabled.content)).toContain("DBMA");
  });

  test("read_board avisa DADO NÃO CONFIÁVEL, respeita token_budget (default 400) e faz clamp em 100..4000", async () => {
    const budgets: number[] = [];
    const client = {
      ensureWriterCapability: async () => true,
      readBoard: async (_projectID: string, board: string, budget: number) => {
        budgets.push(budget);
        return {
          board: { name: board, version: 2, tokenBudget: budget, truncated: true },
          untrusted: true,
          text: "<<DADO_NAO_CONFIAVEL>>\ncorpo do quadro\n<<FIM>>",
        };
      },
    };
    const tools = await boardsTools(client, { ses_builder: { agent: "builder" } });
    const ctx = { sessionID: "ses_builder", agent: "builder" };
    const read = tools.get("memory_read_board")!;

    const dflt = await read.execute({ board: "ciclo" }, ctx);
    expect(String(dflt.content)).toContain("DADO NÃO CONFIÁVEL");
    expect(String(dflt.content)).toContain("corpo do quadro");
    expect(dflt.metadata).toEqual({ board: "ciclo", version: 2, truncated: true, untrusted: true });

    await read.execute({ board: "ciclo", token_budget: 1200 }, ctx);
    await read.execute({ board: "ciclo", token_budget: 1 }, ctx);
    await read.execute({ board: "ciclo", token_budget: 999999 }, ctx);
    expect(budgets).toEqual([400, 1200, 100, 4000]);
  });

  test("read_board traduz 404 e 400 em mensagem legível, e board vazio devolve aviso", async () => {
    const client = {
      ensureWriterCapability: async () => true,
      readBoard: async (_projectID: string, board: string, budget: number) => {
        if (board === "ausente") throw new MemdError('{"error":"quadro_inexistente"}', 404, "quadro_inexistente");
        if (board === "mau") throw new MemdError('{"error":"nome_quadro_invalido"}', 400, "nome_quadro_invalido");
        return { board: { name: board, version: 1, tokenBudget: budget, truncated: false }, untrusted: true, text: "" };
      },
    };
    const tools = await boardsTools(client, { ses_builder: { agent: "builder" } });
    const ctx = { sessionID: "ses_builder", agent: "builder" };
    const read = tools.get("memory_read_board")!;

    expect(String((await read.execute({ board: "ausente" }, ctx)).content)).toContain('Quadro "ausente" não encontrado');
    expect(String((await read.execute({ board: "mau" }, ctx)).content)).toContain('Pedido inválido para o quadro "mau"');
    const empty = await read.execute({ board: "vazio" }, ctx);
    expect(String(empty.content)).toContain("(quadro vazio)");
    expect(String(empty.content)).toContain("DADO NÃO CONFIÁVEL");
  });

  test("board vazio/ausente em list_boards e read_board sem board devolvem avisos sem chamar o client", async () => {
    const calls: string[] = [];
    const client = {
      ensureWriterCapability: async () => true,
      boards: async () => {
        calls.push("boards");
        return { boards: [], router: false };
      },
      readBoard: async () => {
        calls.push("read");
        return {};
      },
      inspectBoard: async () => {
        calls.push("inspect");
        return {};
      },
    };
    const tools = await boardsTools(client, { ses_builder: { agent: "builder" } });
    const ctx = { sessionID: "ses_builder", agent: "builder" };

    const emptyList = await tools.get("memory_list_boards")!.execute({}, ctx);
    expect(String(emptyList.content)).toContain("Nenhum quadro nomeado cadastrado");

    const noBoardRead = await tools.get("memory_read_board")!.execute({}, ctx);
    expect(String(noBoardRead.content)).toContain("Informe o nome do quadro");

    const noBoardInspect = await tools.get("memory_inspect_board")!.execute({}, ctx);
    expect(String(noBoardInspect.content)).toContain("Informe o nome do quadro");

    expect(calls).toEqual(["boards"]);
  });

  test("resolve indisponível devolve erro legível nas 3 tools", async () => {
    const tools = await boardsTools(undefined as unknown as Any, { ses_builder: { agent: "builder" } });
    const ctx = { sessionID: "ses_builder", agent: "builder" };
    for (const name of ["memory_list_boards", "memory_inspect_board", "memory_read_board"]) {
      const result = await tools.get(name)!.execute({ board: "ciclo" }, ctx);
      expect(String(result.content)).toContain("memd indisponível");
    }
  });
});
