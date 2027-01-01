import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, type Config } from "../src/config.ts";
import { Store, type ProjectRow, type SessionRow } from "../src/db.ts";
import { createApi } from "../src/http.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import { buildDynamicBlock, type DynamicBlock } from "../src/core/inject.ts";
import {
  getCycleBoard,
  getEffectiveBoard,
  getNamedBoard,
  isMemoryWriter,
  listBoards,
  putBoardAsMemoryAgent,
  putNamedBoard,
  selectCycleBoard,
} from "../src/core/whiteboard.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try {
      await fn?.();
    } catch {
      // ignore
    }
  }
});

function newStore(): Store {
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  return store;
}

// ---------------------------------------------------------------------------
// N2.8: fixture HTTP (mesma base de whiteboard-http.test.ts) para exercitar o
// gate de papel das rotas /v1/whiteboard e /v1/whiteboard/select de ponta a ponta.
// ---------------------------------------------------------------------------

interface HttpCtx {
  tmp: string;
  store: Store;
  config: ReturnType<typeof defaultConfig>;
  post: (path: string, body: unknown, capability?: string) => Promise<Response>;
  get: (path: string) => Promise<Response>;
}

async function startHttpServer(): Promise<HttpCtx> {
  const tmp = mkdtempSync(join(tmpdir(), "memd-wb-roles-http-"));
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

  cleanups.push(async () => {
    await new Promise<void>((done) => server.close(() => done()));
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  return { tmp, store, config, post, get };
}

function setupHttpProject(ctx: HttpCtx, projectID: string, sessionID: string): void {
  const directory = join(ctx.tmp, projectID);
  ensureProject(ctx.store, { id: projectID, directory });
  ensureSession(ctx.store, { sessionID, projectID, directory });
}

async function issueCapability(
  ctx: HttpCtx,
  projectID: string,
  sessionID: string,
  agent = "software-engineer",
): Promise<string> {
  const response = await ctx.post("/v1/capability/issue", { projectID, sessionID, agent });
  if (response.status !== 200) {
    throw new Error(`falha ao emitir capability: ${response.status} ${await response.text()}`);
  }
  const data = (await response.json()) as { capability: string };
  return data.capability;
}

/**
 * Emite capability para um agente fora da allow-list de escrita (para testar o gate
 * das rotas de quadro nomeado). A allow-list é ampliada só durante a emissão e depois
 * restaurada, de modo que a capability exista mas o papel de escrita permaneça negado.
 */
async function issueNonWriterCapability(
  ctx: HttpCtx,
  projectID: string,
  sessionID: string,
  agent: string,
): Promise<string> {
  const original = [...ctx.config.writerAgents];
  ctx.config.writerAgents = [...original, agent];
  try {
    return await issueCapability(ctx, projectID, sessionID, agent);
  } finally {
    ctx.config.writerAgents = original;
  }
}

async function bodyOf<T = any>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

// ---------------------------------------------------------------------------
// N2.8: fixture de injeção (buildDynamicBlock) — mesmo recorte de seções de
// whiteboard-cycle-inject.test.ts, com todas as seções de agente zeradas para
// isolar o trecho do quadro do ciclo.
// ---------------------------------------------------------------------------

interface InjectFixture {
  store: Store;
  project: ProjectRow;
  session: SessionRow;
  config: Config;
}

function makeInjectFixture(writerAgents: string[]): InjectFixture {
  const dir = mkdtempSync(join(tmpdir(), "memd-wb-roles-inject-"));
  const store = new Store(":memory:");
  cleanups.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const project = ensureProject(store, { id: "prj_roles_inject", directory: dir });
  const session = ensureSession(store, { sessionID: "ses_roles_inject", projectID: project.id, directory: dir });

  const config = defaultConfig();
  config.writerAgents = [...writerAgents];
  config.llm = { ...config.llm, enabled: false };
  config.git = { ...config.git, enabled: false };
  config.rag = { ...config.rag, enabled: false };
  config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
  config.attention = { ...config.attention, enabled: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  // Sem seções específicas de agente: o único conteúdo variável é o quadro do ciclo.
  config.agents = {
    ...config.agents,
    adaptiveTokens: 0,
    dynamicTokens: 0,
    specializationTokens: 0,
    strategiesTokens: 0,
    intermemoriaTokens: 0,
  };
  config.injection.dynamicTokens = 1200;
  config.injection.whiteboardTokens = 400;
  config.injection.tokenEconomy = true;
  config.locale = "pt";
  return { store, project, session, config };
}

function dynamicFor(fixture: InjectFixture, agent?: string): DynamicBlock {
  return buildDynamicBlock(
    fixture.store,
    { project: fixture.project, session: fixture.session, query: "quadro do ciclo", agent, head: "" },
    fixture.config,
  );
}

/** Segmento emitido da seção do quadro: linha do título + conteúdo imediatamente seguinte. */
function boardSegment(text: string, title: string): string {
  const lines = text.split("\n");
  const idx = lines.findIndex((line) => line === title);
  if (idx < 0) return "";
  const collected: string[] = [lines[idx]!];
  for (let i = idx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.length === 0 || line.startsWith("[")) break;
    collected.push(line);
  }
  return collected.join("\n");
}

describe("N2.7 papéis memory-writer x reader", () => {
  test("isMemoryWriter reusa config.writerAgents (sem lista hardcoded)", () => {
    const config = defaultConfig();
    expect(config.writerAgents).toEqual(["software-engineer"]);
    expect(isMemoryWriter(config, "software-engineer")).toBe(true);
    expect(isMemoryWriter(config, "memory-writer")).toBe(false);
    expect(isMemoryWriter(config, "builder")).toBe(false);
    expect(isMemoryWriter(config, null)).toBe(false);
    expect(isMemoryWriter(config, undefined)).toBe(false);

    // A allow-list vem exclusivamente da config: trocar writerAgents muda o resultado.
    const custom = defaultConfig();
    custom.writerAgents = ["software-engineer", "memory-writer"];
    expect(isMemoryWriter(custom, "memory-writer")).toBe(true);
    expect(isMemoryWriter(custom, "software-engineer")).toBe(true);
    expect(isMemoryWriter(custom, "reader")).toBe(false);

    const other = defaultConfig();
    other.writerAgents = ["nico"];
    expect(isMemoryWriter(other, "nico")).toBe(true);
    expect(isMemoryWriter(other, "software-engineer")).toBe(false);
  });

  test("putBoardAsMemoryAgent rejeita não-writer com agente_sem_permissao_escrita", () => {
    const store = newStore();
    const config = defaultConfig();
    const projectID = "prj_roles";

    for (const agent of ["reader", "builder", "planner", "nico", null, undefined]) {
      const result = putBoardAsMemoryAgent(store, config, {
        projectID,
        agent,
        board: "ciclo",
        content: "tentativa de escrita por leitor",
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBe("agente_sem_permissao_escrita");
    }
    expect(getNamedBoard(store, projectID, "ciclo")).toBeUndefined();

    // Nada foi gravado por leitores.
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM whiteboards WHERE project_id = ?", [projectID])?.n).toBe(0);
  });

  test("memory-writer grava no quadro do ciclo; leitura permanece aberta a todos os agentes", () => {
    const store = newStore();
    const config = defaultConfig();
    config.writerAgents = ["software-engineer", "memory-writer"];
    const projectID = "prj_roles_ok";

    // Sem 'board' explícito: usa o quadro do ciclo selecionado pelo lead/usuário.
    expect(getCycleBoard(store, projectID)).toBe("ciclo");
    selectCycleBoard(store, projectID, "ciclo-42");
    expect(getCycleBoard(store, projectID)).toBe("ciclo-42");

    const written = putBoardAsMemoryAgent(store, config, {
      projectID,
      agent: "memory-writer",
      content: "linha 1 do ciclo\nlinha 2 do ciclo",
    });
    expect(written.ok).toBe(true);
    if (written.ok) {
      expect(written.board.board).toBe("ciclo-42");
      expect(written.board.version).toBe(1);
    }

    // Escrita explícita em outro quadro.
    const otherBoard = putBoardAsMemoryAgent(store, config, {
      projectID,
      agent: "software-engineer",
      board: "auditoria",
      content: "linhas da auditoria",
    });
    expect(otherBoard.ok).toBe(true);
    if (otherBoard.ok) expect(otherBoard.board.board).toBe("auditoria");

    // Leitura sem gate: qualquer agente (inclusive leitor) lê o quadro do ciclo.
    expect(getCycleBoard(store, projectID)).toBe("ciclo-42");
    expect(getNamedBoard(store, projectID, getCycleBoard(store, projectID))?.content).toBe(
      "linha 1 do ciclo\nlinha 2 do ciclo",
    );
    expect(getEffectiveBoard(store, projectID, "ses_reader")?.content).toBe(
      "linha 1 do ciclo\nlinha 2 do ciclo",
    );
    expect(listBoards(store, projectID).map((item) => item.board).sort()).toEqual(["auditoria", "ciclo-42"]);

    // Nome de quadro inválido é rejeitado sem gravar.
    const invalid = putBoardAsMemoryAgent(store, config, {
      projectID,
      agent: "memory-writer",
      board: "Nome Inválido!",
      content: "x",
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error).toBe("nome_quadro_invalido");

    // Escrita por agente fora da allow-list não altera o quadro do ciclo.
    const denied = putBoardAsMemoryAgent(store, config, {
      projectID,
      agent: "reader",
      content: "não deve sobrescrever",
    });
    expect(denied.ok).toBe(false);
    expect(getNamedBoard(store, projectID, "ciclo-42")?.content).toBe("linha 1 do ciclo\nlinha 2 do ciclo");
  });

  test("writer da allow-list padrão (software-engineer) grava no quadro 'ciclo' default", () => {
    const store = newStore();
    const config = defaultConfig();
    const projectID = "prj_roles_default";
    putNamedBoard(store, projectID, "ciclo", "estado inicial");
    const result = putBoardAsMemoryAgent(store, config, {
      projectID,
      agent: "software-engineer",
      content: "estado atualizado pelo writer padrão",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.board.board).toBe("ciclo");
      expect(result.board.version).toBe(2);
    }
    expect(getNamedBoard(store, projectID, "ciclo")?.content).toBe("estado atualizado pelo writer padrão");
  });
});

describe("N2.8 papéis x leitura do quadro do ciclo (cobertura integrada)", () => {
  test("HTTP: builder, planner e testador recebem 403 em POST /v1/whiteboard (board) e /v1/whiteboard/select sem alterar estado", async () => {
    const ctx = await startHttpServer();
    const projectID = "prj_roles_http";
    const sessionID = "ses_roles_http";
    setupHttpProject(ctx, projectID, sessionID);

    // Writer padrão (software-engineer) grava o estado inicial e seleciona o quadro do ciclo.
    const writerCap = await issueCapability(ctx, projectID, sessionID);
    const seed = await ctx.post(
      "/v1/whiteboard",
      { projectID, sessionID, board: "ciclo", content: "estado protegido do ciclo" },
      writerCap,
    );
    expect(seed.status).toBe(200);
    expect((await bodyOf(seed)).board.version).toBe(1);

    const selected = await ctx.post("/v1/whiteboard/select", { projectID, board: "ciclo-42" }, writerCap);
    expect(selected.status).toBe(200);
    expect(getCycleBoard(ctx.store, projectID)).toBe("ciclo-42");

    // Leitores (builder/planner/testador) com capability válida continuam sem papel de escrita.
    for (const agent of ["builder", "planner", "testador"]) {
      const cap = await issueNonWriterCapability(ctx, projectID, sessionID, agent);

      // Antes: estado conhecido via HTTP e store.
      const beforeGet = await ctx.get(`/v1/whiteboard?projectID=${projectID}&board=ciclo`);
      expect(beforeGet.status).toBe(200);
      expect((await bodyOf(beforeGet)).board.content).toBe("estado protegido do ciclo");

      // (a1) POST /v1/whiteboard com body.board -> 403 agente_sem_permissao_escrita.
      const deniedWrite = await ctx.post(
        "/v1/whiteboard",
        { projectID, sessionID, board: "ciclo", content: `tentativa de escrita por ${agent}` },
        cap,
      );
      expect(deniedWrite.status).toBe(403);
      expect((await bodyOf(deniedWrite)).error).toBe("agente_sem_permissao_escrita");

      // (a2) POST /v1/whiteboard/select -> 403 agente_sem_permissao_escrita.
      const deniedSelect = await ctx.post("/v1/whiteboard/select", { projectID, board: "outro-quadro" }, cap);
      expect(deniedSelect.status).toBe(403);
      expect((await bodyOf(deniedSelect)).error).toBe("agente_sem_permissao_escrita");

      // Depois: quadro nomeado e quadro do ciclo intactos (via HTTP e via store).
      const afterGet = await ctx.get(`/v1/whiteboard?projectID=${projectID}&board=ciclo`);
      expect(afterGet.status).toBe(200);
      const afterBody = await bodyOf(afterGet);
      expect(afterBody.board.board).toBe("ciclo");
      expect(afterBody.board.content).toBe("estado protegido do ciclo");
      expect(afterBody.board.version).toBe(1);
      expect(getNamedBoard(ctx.store, projectID, "ciclo")?.content).toBe("estado protegido do ciclo");
      expect(getNamedBoard(ctx.store, projectID, "ciclo")?.version).toBe(1);
      expect(getNamedBoard(ctx.store, projectID, "outro-quadro")).toBeUndefined();
      expect(getCycleBoard(ctx.store, projectID)).toBe("ciclo-42");
    }

    // Nenhum quadro extra foi criado pelas tentativas negadas (além de 'ciclo').
    expect(listBoards(ctx.store, projectID).map((item) => item.board)).toEqual(["ciclo"]);
  });

  test("HTTP: writer da config (software-engineer e nico) grava quadro nomeado e seleciona o quadro do ciclo", async () => {
    const ctx = await startHttpServer();
    const projectID = "prj_roles_writers";
    const sessionID = "ses_roles_writers";
    setupHttpProject(ctx, projectID, sessionID);
    ctx.config.writerAgents = ["software-engineer", "nico"];

    for (const agent of ["software-engineer", "nico"]) {
      const cap = await issueCapability(ctx, projectID, sessionID, agent);
      const board = agent === "nico" ? "nico-board" : "se-board";

      const written = await ctx.post(
        "/v1/whiteboard",
        { projectID, sessionID, board, content: `conteúdo de ${agent}` },
        cap,
      );
      expect(written.status).toBe(200);
      const writtenBody = await bodyOf(written);
      expect(writtenBody.board.board).toBe(board);
      expect(writtenBody.board.content).toBe(`conteúdo de ${agent}`);
      expect(writtenBody.board.version).toBe(1);

      const selected = await ctx.post("/v1/whiteboard/select", { projectID, board }, cap);
      expect(selected.status).toBe(200);
      expect((await bodyOf(selected)).cycleBoard).toBe(board);
      expect(getCycleBoard(ctx.store, projectID)).toBe(board);
      expect(getNamedBoard(ctx.store, projectID, board)?.content).toBe(`conteúdo de ${agent}`);

      const got = await ctx.get(`/v1/whiteboard?projectID=${projectID}&board=${board}`);
      expect(got.status).toBe(200);
      expect((await bodyOf(got)).board.content).toBe(`conteúdo de ${agent}`);
    }

    // Fora da allow-list configurada continua negado (gate reusa config.writerAgents).
    const original = [...ctx.config.writerAgents];
    ctx.config.writerAgents = ["software-engineer", "nico"];
    const builderCap = await issueNonWriterCapability(ctx, projectID, sessionID, "builder");
    ctx.config.writerAgents = original;
    const denied = await ctx.post(
      "/v1/whiteboard",
      { projectID, sessionID, board: "nico-board", content: "não deve gravar" },
      builderCap,
    );
    expect(denied.status).toBe(403);
    expect((await bodyOf(denied)).error).toBe("agente_sem_permissao_escrita");
    expect(getNamedBoard(ctx.store, projectID, "nico-board")?.content).toBe("conteúdo de nico");
  });

  test("buildDynamicBlock devolve o mesmo trecho do quadro 'etapa-2' para os 6 agentes, sem conteúdo de outro quadro", () => {
    const fixture = makeInjectFixture(["software-engineer", "nico"]);
    const projectID = fixture.project.id;

    putNamedBoard(fixture.store, projectID, "etapa-1", "CONTEUDO_ETAPA_1_NAO_INJETAR");
    putNamedBoard(fixture.store, projectID, "etapa-2", "CONTEUDO_ETAPA_2_DO_CICLO");
    putNamedBoard(fixture.store, projectID, "etapa-3", "CONTEUDO_ETAPA_3_NAO_INJETAR");
    expect(selectCycleBoard(fixture.store, projectID, "etapa-2")).toBe("etapa-2");
    expect(getCycleBoard(fixture.store, projectID)).toBe("etapa-2");

    const title = "Quadro branco do ciclo: etapa-2";
    const expectedSegment = `${title}\nCONTEUDO_ETAPA_2_DO_CICLO`;
    const agents = ["builder", "planner", "testador", "inventor", "software-engineer", "nico"];

    const blocks = agents.map((agent) => ({ agent, block: dynamicFor(fixture, agent) }));

    // O trecho do quadro é exatamente o mesmo para todos os papéis (inclui writer e não-writer).
    for (const { agent, block } of blocks) {
      const segment = boardSegment(block.text, title);
      expect({ agent, segment }).toEqual({ agent, segment: expectedSegment });
      // Nenhum conteúdo de outro quadro nomeado aparece em nenhum bloco.
      expect(block.text).not.toContain("CONTEUDO_ETAPA_1_NAO_INJETAR");
      expect(block.text).not.toContain("CONTEUDO_ETAPA_3_NAO_INJETAR");
      expect(block.text).not.toContain("Quadro branco do ciclo: etapa-1");
      expect(block.text).not.toContain("Quadro branco do ciclo: etapa-3");
      expect(block.text).toContain("CONTEUDO_ETAPA_2_DO_CICLO");
    }

    // Comparação direta dos trechos extraídos: todos idênticos.
    const segments = blocks.map(({ block }) => boardSegment(block.text, title));
    expect(new Set(segments).size).toBe(1);
    expect(segments[0]).toBe(expectedSegment);
  });
});
