import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { createApi } from "../src/http.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import { getCycleBoard, getNamedBoard } from "../src/core/whiteboard.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

interface TestCtx {
  tmp: string;
  store: Store;
  base: string;
  token: string;
  config: ReturnType<typeof defaultConfig>;
  post: (path: string, body: unknown, capability?: string) => Promise<Response>;
  get: (path: string) => Promise<Response>;
  issue: (projectID: string, sessionID: string, agent?: string) => Promise<string>;
}

async function startServer(): Promise<TestCtx> {
  const tmp = mkdtempSync(join(tmpdir(), "memd-whiteboard-http-"));
  const config = defaultConfig();
  config.tokenFile = join(tmp, "token");
  config.db = join(tmp, "memoria.db");
  config.backupDir = join(tmp, "backups");
  config.git = { ...config.git, enabled: false, repoDir: join(tmp, "repos"), syncFromGit: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.rag = { ...config.rag, enabled: false };
  config.snapshot = { ...config.snapshot, enabled: false };
  config.embeddings = { ...config.embeddings, mode: "off" };
  config.llm = { ...config.llm, enabled: false };
  config.guide = { mode: "off" };
  config.attention = { ...config.attention, neural: { ...config.attention.neural, enabled: false } };

  const store = new Store(":memory:");
  const server = createApi({ store, config });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;
  const token = readFileSync(config.tokenFile, "utf8").trim();

  const post = (path: string, body: unknown, capability?: string) => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    };
    if (capability) headers["x-memd-capability"] = capability;
    return fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  };
  const get = (path: string) =>
    fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
  const issue = async (projectID: string, sessionID: string, agent = "software-engineer"): Promise<string> => {
    const response = await post("/v1/capability/issue", { projectID, sessionID, agent });
    if (response.status !== 200) {
      throw new Error(`falha ao emitir capability: ${response.status} ${await response.text()}`);
    }
    const data = (await response.json()) as { capability: string };
    return data.capability;
  };

  cleanups.push(async () => {
    await new Promise<void>((done) => server.close(() => done()));
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  return { tmp, store, base, token, config, post, get, issue };
}

function setupProject(ctx: TestCtx, projectID: string, sessionID: string): void {
  const directory = join(ctx.tmp, projectID);
  ensureProject(ctx.store, { id: projectID, directory });
  ensureSession(ctx.store, { sessionID, projectID, directory });
}

async function json(response: Response): Promise<any> {
  return (await response.json()) as any;
}

describe("N2.4 HTTP /v1/whiteboard quadros nomeados + /v1/whiteboard/select", () => {
  test("GET ?board=<slug> lê quadro nomeado; 400 em slug inválido; 404 em quadro ausente", async () => {
    const ctx = await startServer();
    setupProject(ctx, "prj_wb", "ses_wb");
    const cap = await ctx.issue("prj_wb", "ses_wb");

    // Grava um quadro nomeado via POST /v1/whiteboard com body.board.
    const written = await ctx.post(
      "/v1/whiteboard",
      { projectID: "prj_wb", sessionID: "ses_wb", board: "ciclo", content: "  estado do ciclo  " },
      cap,
    );
    expect(written.status).toBe(200);
    const writtenBody = await json(written);
    expect(writtenBody.board.board).toBe("ciclo");
    expect(writtenBody.board.version).toBe(1);

    // Leitura do quadro nomeado.
    const got = await ctx.get("/v1/whiteboard?projectID=prj_wb&board=ciclo");
    expect(got.status).toBe(200);
    const body = await json(got);
    expect(body.board.board).toBe("ciclo");
    expect(body.board.content).toBe("  estado do ciclo  ");
    expect(body.board.version).toBe(1);
    expect(typeof body.board.updatedAt).toBe("number");

    // Slug inválido -> 400 nome_quadro_invalido (GET e POST).
    const badGet = await ctx.get("/v1/whiteboard?projectID=prj_wb&board=Inv%C3%A1lido!");
    expect(badGet.status).toBe(400);
    expect((await json(badGet)).error).toBe("nome_quadro_invalido");

    const badPost = await ctx.post(
      "/v1/whiteboard",
      { projectID: "prj_wb", sessionID: "ses_wb", board: "Inválido!", content: "x" },
      cap,
    );
    expect(badPost.status).toBe(400);
    expect((await json(badPost)).error).toBe("nome_quadro_invalido");

    // Quadro ausente -> 404.
    const missing = await ctx.get("/v1/whiteboard?projectID=prj_wb&board=nao-existe");
    expect(missing.status).toBe(404);

    // Segunda gravação incrementa a versão do mesmo quadro.
    const second = await ctx.post(
      "/v1/whiteboard",
      { projectID: "prj_wb", sessionID: "ses_wb", board: "ciclo", content: "v2" },
      cap,
    );
    expect(second.status).toBe(200);
    expect((await json(second)).board.version).toBe(2);
    expect(getNamedBoard(ctx.store, "prj_wb", "ciclo")?.content).toBe("v2");
  });

  test("POST com board sem writer (agente fora de writerAgents) -> 403 agente_sem_permissao_escrita sem alterar quadro", async () => {
    const ctx = await startServer();
    setupProject(ctx, "prj_wb2", "ses_wb2");

    // Emite capability para um agente leitor (temporariamente permitido emitir) e depois
    // restaura a allow-list de escrita padrão (somente software-engineer).
    const original = [...ctx.config.writerAgents];
    ctx.config.writerAgents = ["software-engineer", "reader"];
    const readerCap = await ctx.issue("prj_wb2", "ses_wb2", "reader");
    ctx.config.writerAgents = original;

    // O writer padrão grava o estado inicial.
    const writerCap = await ctx.issue("prj_wb2", "ses_wb2");
    const seed = await ctx.post(
      "/v1/whiteboard",
      { projectID: "prj_wb2", sessionID: "ses_wb2", board: "ciclo", content: "estado protegido" },
      writerCap,
    );
    expect(seed.status).toBe(200);

    // Leitor tenta sobrescrever o quadro nomeado -> 403 e conteúdo intacto.
    const denied = await ctx.post(
      "/v1/whiteboard",
      { projectID: "prj_wb2", sessionID: "ses_wb2", board: "ciclo", content: "não deve gravar" },
      readerCap,
    );
    expect(denied.status).toBe(403);
    expect((await json(denied)).error).toBe("agente_sem_permissao_escrita");
    expect(getNamedBoard(ctx.store, "prj_wb2", "ciclo")?.content).toBe("estado protegido");
    expect(getNamedBoard(ctx.store, "prj_wb2", "ciclo")?.version).toBe(1);

    // Leitor também não seleciona quadro do ciclo -> 403.
    const deniedSelect = await ctx.post(
      "/v1/whiteboard/select",
      { projectID: "prj_wb2", board: "outro" },
      readerCap,
    );
    expect(deniedSelect.status).toBe(403);
    expect((await json(deniedSelect)).error).toBe("agente_sem_permissao_escrita");
    expect(getCycleBoard(ctx.store, "prj_wb2")).toBe("ciclo");
  });

  test("POST /v1/whiteboard/select com writer grava cycle_board; slug inválido -> 400", async () => {
    const ctx = await startServer();
    setupProject(ctx, "prj_wb3", "ses_wb3");
    const cap = await ctx.issue("prj_wb3", "ses_wb3");

    expect(getCycleBoard(ctx.store, "prj_wb3")).toBe("ciclo");

    const selected = await ctx.post("/v1/whiteboard/select", { projectID: "prj_wb3", board: "ciclo-42" }, cap);
    expect(selected.status).toBe(200);
    expect((await json(selected)).cycleBoard).toBe("ciclo-42");
    expect(getCycleBoard(ctx.store, "prj_wb3")).toBe("ciclo-42");

    const badSelect = await ctx.post("/v1/whiteboard/select", { projectID: "prj_wb3", board: "Inválido!" }, cap);
    expect(badSelect.status).toBe(400);
    expect((await json(badSelect)).error).toBe("nome_quadro_invalido");
    // Estado preservado após erro de validação.
    expect(getCycleBoard(ctx.store, "prj_wb3")).toBe("ciclo-42");

    // A rota /v1/whiteboard/select exige capability (sem capability -> 403).
    const noCap = await ctx.post("/v1/whiteboard/select", { projectID: "prj_wb3", board: "ciclo" });
    expect(noCap.status).toBe(403);
  });

  test("rotas antigas sem board permanecem intactas (GET/POST por sessão)", async () => {
    const ctx = await startServer();
    setupProject(ctx, "prj_wb4", "ses_wb4");
    const cap = await ctx.issue("prj_wb4", "ses_wb4");

    // GET legado sem board: quadro vazio -> { board: null }.
    const emptyGet = await ctx.get("/v1/whiteboard?projectID=prj_wb4&sessionID=ses_wb4");
    expect(emptyGet.status).toBe(200);
    expect((await json(emptyGet)).board).toBeNull();

    // POST legado sem board grava quadro da sessão (shape { content, version, updated_at }).
    const put = await ctx.post(
      "/v1/whiteboard",
      { projectID: "prj_wb4", sessionID: "ses_wb4", content: "quadro legado" },
      cap,
    );
    expect(put.status).toBe(200);
    const putBody = await json(put);
    expect(putBody.content).toBe("quadro legado");
    expect(putBody.version).toBe(1);
    expect(typeof putBody.updated_at).toBe("number");

    // GET legado reflete a escrita por sessão.
    const legacyGet = await ctx.get("/v1/whiteboard?projectID=prj_wb4&sessionID=ses_wb4");
    expect(legacyGet.status).toBe(200);
    expect((await json(legacyGet)).board.content).toBe("quadro legado");

    // Nenhum quadro nomeado foi criado pelo caminho legado.
    expect(getNamedBoard(ctx.store, "prj_wb4", "ciclo")).toBeUndefined();

    // clear legado continua funcionando.
    const cleared = await ctx.post(
      "/v1/whiteboard",
      { projectID: "prj_wb4", sessionID: "ses_wb4", clear: true },
      cap,
    );
    expect(cleared.status).toBe(200);
    expect((await json(cleared)).cleared).toBe(true);
    const afterClear = await ctx.get("/v1/whiteboard?projectID=prj_wb4&sessionID=ses_wb4");
    expect((await json(afterClear)).board).toBeNull();
  });
});
