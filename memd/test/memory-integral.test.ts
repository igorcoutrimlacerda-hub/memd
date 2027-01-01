import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { createApi } from "../src/http.ts";
import { ensureProject } from "../src/core/projects.ts";
import { INTEGRAL_MEMORY_CATEGORIES } from "../src/core/types.ts";
import { sha256 } from "../src/util.ts";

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
  post: (path: string, body: unknown, capability?: string) => Promise<Response>;
  get: (path: string, withAuth?: boolean) => Promise<Response>;
  issue: (projectID: string, sessionID: string) => Promise<string>;
}

async function startServer(): Promise<TestCtx> {
  const tmp = mkdtempSync(join(tmpdir(), "memd-integral-http-"));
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
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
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
  const get = (path: string, withAuth = true) =>
    fetch(`${base}${path}`, {
      headers: withAuth ? { authorization: `Bearer ${token}` } : {},
    });
  const issue = async (projectID: string, sessionID: string): Promise<string> => {
    const response = await post("/v1/capability/issue", {
      projectID,
      sessionID,
      agent: "software-engineer",
    });
    if (response.status !== 200) {
      throw new Error(`falha ao emitir capability: ${response.status} ${await response.text()}`);
    }
    const data = (await response.json()) as { capability: string };
    return data.capability;
  };

  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  return { tmp, store, base, token, post, get, issue };
}

async function bodyOf(response: Response): Promise<any> {
  return (await response.json()) as any;
}

const PROJECT_ID = "prj_nico_integral";

function memoryInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    projectID: PROJECT_ID,
    memory_id: "mem_0001",
    category: "experiencia_interacao",
    synthetic: true,
    source: "teste_p2",
    agent_id: "nico",
    body: "Uma lembrança integral da conversa de hoje.",
    emotions: { alegria: 0.7, calma: 0.4 },
    meta: { turno: 3 },
    ...overrides,
  };
}

describe("P2 — memória integral no memd (aditivo, retrocompatível)", () => {
  test("migração aditiva: tabela memories_integral é criada em banco existente sem perder dados", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memd-integral-mig-"));
    const dbPath = join(tmp, "memoria.db");
    try {
      const first = new Store(dbPath);
      ensureProject(first, { id: "prj_legacy", directory: join(tmp, "proj") });
      // Simula banco legado anterior à P2: remove apenas a tabela nova e reabre.
      first.run("DROP TABLE memories_integral");
      first.close();

      const reopened = new Store(dbPath);
      try {
        const table = reopened.get<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories_integral'",
        );
        expect(table?.name).toBe("memories_integral");
        const cols = reopened.all<{ name: string }>("PRAGMA table_info(memories_integral)").map((c) => c.name);
        expect(cols).toEqual([
          "project_id",
          "memory_id",
          "agent_id",
          "category",
          "synthetic",
          "source",
          "body",
          "emotions_json",
          "meta_json",
          "working_note_id",
          "accessible",
          "archived",
          "content_hash",
          "created_at",
          "updated_at",
        ]);
        const indexes = reopened
          .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'memories_integral'")
          .map((row) => row.name);
        expect(indexes).toContain("memories_integral_project_category");
        expect(indexes).toContain("memories_integral_project_state");
        // Dados pré-existentes intactos.
        expect(reopened.get<{ id: string }>("SELECT id FROM projects WHERE id = ?", ["prj_legacy"])?.id).toBe("prj_legacy");

        // PK composta (project_id, memory_id) e CHECK de synthetic.
        const insert = (synthetic: number) =>
          reopened.run(
            `INSERT INTO memories_integral(project_id, memory_id, agent_id, category, synthetic, source, body,
               emotions_json, meta_json, working_note_id, accessible, archived, content_hash, created_at, updated_at)
             VALUES('prj_legacy', 'm1', '', 'conhecimento_tecnico', ?, 's', 'b', '{}', '{}', NULL, 1, 0, 'h', 1, 1)`,
            [synthetic],
          );
        insert(0);
        expect(() => insert(0)).toThrow();
        expect(() => insert(2)).toThrow();
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("POST cria e GET por id devolve body longo (>3000 chars) sem truncamento", async () => {
    const { post, get, issue } = await startServer();
    const capability = await issue(PROJECT_ID, "ses_nico");
    const longBody = `Início da narrativa. ${"x".repeat(4000)} Fim da narrativa.`;
    expect(longBody.length).toBeGreaterThan(3000);

    const created = await post("/v1/memory/integral", memoryInput({ body: longBody }), capability);
    expect(created.status).toBe(200);
    const createdBody = await bodyOf(created);
    expect(createdBody.ok).toBe(true);
    expect(createdBody.duplicate).toBe(false);
    expect(createdBody.memory.body).toBe(longBody);
    expect(createdBody.memory.content_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(createdBody.memory.accessible).toBe(true);
    expect(createdBody.memory.archived).toBe(false);
    expect(createdBody.memory.emotions).toEqual({ alegria: 0.7, calma: 0.4 });
    expect(createdBody.memory.meta).toEqual({ turno: 3 });

    const fetched = await get(`/v1/memory/integral?projectID=${PROJECT_ID}&id=mem_0001`);
    expect(fetched.status).toBe(200);
    const fetchedBody = await bodyOf(fetched);
    expect(fetchedBody.memory.body).toBe(longBody);
    expect(fetchedBody.memory.body.length).toBe(longBody.length);
    expect(fetchedBody.memory.body.endsWith("Fim da narrativa.")).toBe(true);
    expect(fetchedBody.memory.content_hash).toBe(createdBody.memory.content_hash);
    expect(fetchedBody.memory.category).toBe("experiencia_interacao");
    expect(fetchedBody.memory.source).toBe("teste_p2");
    expect(fetchedBody.memory.agent_id).toBe("nico");
    expect(fetchedBody.memory.synthetic).toBe(true);

    // Alias memory_id= também funciona.
    const fetchedAlias = await get(`/v1/memory/integral?projectID=${PROJECT_ID}&memory_id=mem_0001`);
    expect(fetchedAlias.status).toBe(200);
    expect((await bodyOf(fetchedAlias)).memory.body).toBe(longBody);

    // Id inexistente → 404.
    const missing = await get(`/v1/memory/integral?projectID=${PROJECT_ID}&id=mem_inexistente`);
    expect(missing.status).toBe(404);
    expect((await bodyOf(missing)).error).toBe("memoria_integral_nao_encontrada");
  });

  test("idempotência: mesma id+hash → duplicate:true sem duplicar; hash diferente → 409 sem sobrescrever", async () => {
    const { post, get, store, issue } = await startServer();
    const capability = await issue(PROJECT_ID, "ses_nico");
    const input = memoryInput({ memory_id: "mem_idem", body: "conteúdo idempotente" });

    const first = await post("/v1/memory/integral", input, capability);
    expect(first.status).toBe(200);
    const firstBody = await bodyOf(first);
    expect(firstBody.duplicate).toBe(false);

    // Reenvio idêntico (mesmo conteúdo → mesmo hash canônico) → duplicate:true, 1 linha.
    const replay = await post("/v1/memory/integral", { ...input, meta: { turno: 3 } }, capability);
    expect(replay.status).toBe(200);
    const replayBody = await bodyOf(replay);
    expect(replayBody.ok).toBe(true);
    expect(replayBody.duplicate).toBe(true);
    expect(replayBody.memory.content_hash).toBe(firstBody.memory.content_hash);
    expect(replayBody.memory.created_at).toBe(firstBody.memory.created_at);
    const count = store.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM memories_integral WHERE project_id = ? AND memory_id = ?",
      [PROJECT_ID, "mem_idem"],
    )?.n;
    expect(count).toBe(1);

    // Mesma id com corpo diferente (hash diferente) → 409, registro original intacto.
    const conflict = await post(
      "/v1/memory/integral",
      { ...input, body: "conteúdo divergente para a mesma id" },
      capability,
    );
    expect(conflict.status).toBe(409);
    expect((await bodyOf(conflict)).error).toBe("memoria_integral_conflito");
    const after = await get(`/v1/memory/integral?projectID=${PROJECT_ID}&id=mem_idem`);
    const afterBody = await bodyOf(after);
    expect(afterBody.memory.body).toBe("conteúdo idempotente");
    expect(afterBody.memory.content_hash).toBe(firstBody.memory.content_hash);

    // content_hash explícito: mesmo hash com corpo divergente → duplicate:true; hash divergente → 409.
    const explicit = memoryInput({ memory_id: "mem_hash", body: "corpo A", content_hash: "hash_explicito_1" });
    expect((await post("/v1/memory/integral", explicit, capability)).status).toBe(200);
    const explicitDup = await post(
      "/v1/memory/integral",
      { ...explicit, body: "corpo B (ignorado na comparação por hash explícito)" },
      capability,
    );
    expect(explicitDup.status).toBe(200);
    expect((await bodyOf(explicitDup)).duplicate).toBe(true);
    const explicitConflict = await post("/v1/memory/integral", { ...explicit, content_hash: "outro_hash" }, capability);
    expect(explicitConflict.status).toBe(409);
    expect((await bodyOf(explicitConflict)).error).toBe("memoria_integral_conflito");
  });

  test("anti-dedupe: dois memory_ids distintos com corpo idêntico/similar viram duas linhas", async () => {
    const { post, store, issue } = await startServer();
    const capability = await issue(PROJECT_ID, "ses_nico");
    const body = "Eu gosto de conversar sobre o mar ao entardecer.";
    const a = await post("/v1/memory/integral", memoryInput({ memory_id: "mem_a", body }), capability);
    const b = await post("/v1/memory/integral", memoryInput({ memory_id: "mem_b", body }), capability);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const aBody = await bodyOf(a);
    const bBody = await bodyOf(b);
    expect(aBody.duplicate).toBe(false);
    expect(bBody.duplicate).toBe(false);
    // Corpo idêntico com id diferente gera hash diferente (memory_id entra no hash canônico).
    expect(aBody.memory.content_hash).not.toBe(bBody.memory.content_hash);
    const count = store.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM memories_integral WHERE project_id = ? AND body = ?",
      [PROJECT_ID, body],
    )?.n;
    expect(count).toBe(2);
  });

  test("GET list filtra por projectID/category/agent_id/archived/inaccessible e limita/ordena", async () => {
    const { post, get, issue, store } = await startServer();
    const capability = await issue(PROJECT_ID, "ses_nico");
    const otherCapability = await issue("prj_outro", "ses_outro");

    const seeds: Array<Record<string, unknown>> = [
      memoryInput({ memory_id: "m_03", category: "conhecimento_tecnico", agent_id: "nico", body: "c3" }),
      memoryInput({ memory_id: "m_01", category: "conhecimento_tecnico", agent_id: "nico", body: "c1" }),
      memoryInput({ memory_id: "m_02", category: "experiencia_interacao", agent_id: "nico", body: "c2" }),
      memoryInput({ memory_id: "m_04", category: "conhecimento_tecnico", agent_id: "outro", body: "c4" }),
      memoryInput({ projectID: "prj_outro", memory_id: "m_x", category: "conhecimento_tecnico", agent_id: "nico", body: "cx" }),
    ];
    for (const seed of seeds) {
      const response = await post("/v1/memory/integral", seed, seed.projectID === "prj_outro" ? otherCapability : capability);
      expect(response.status).toBe(200);
    }
    // Fixa created_at distintos para ordenação determinística independente do relógio.
    const createdAt: Record<string, number> = { m_01: 1000, m_02: 2000, m_03: 3000, m_04: 4000 };
    for (const [memoryID, ts] of Object.entries(createdAt)) {
      store.run("UPDATE memories_integral SET created_at = ? WHERE project_id = ? AND memory_id = ?", [ts, PROJECT_ID, memoryID]);
    }
    // Arquiva e torna inacessível uma memória.
    await post("/v1/memory/integral/access", { projectID: PROJECT_ID, memory_id: "m_02", archived: true }, capability);
    await post("/v1/memory/integral/access", { projectID: PROJECT_ID, memory_id: "m_04", accessible: false }, capability);

    const list = async (qs: string) => {
      const response = await get(`/v1/memory/integral/list?${qs}`);
      expect(response.status).toBe(200);
      return bodyOf(response);
    };

    // Default: exclui archived e inaccessible; isola por projectID; ordena por (created_at, memory_id).
    const def = await list(`projectID=${PROJECT_ID}`);
    expect(def.memories.map((m: any) => m.memory_id)).toEqual(["m_01", "m_03"]);
    expect(def.total).toBe(2);

    const withArchived = await list(`projectID=${PROJECT_ID}&include_archived=1`);
    expect(withArchived.memories.map((m: any) => m.memory_id)).toEqual(["m_01", "m_02", "m_03"]);

    const withInaccessible = await list(`projectID=${PROJECT_ID}&include_inaccessible=1`);
    expect(withInaccessible.memories.map((m: any) => m.memory_id)).toEqual(["m_01", "m_03", "m_04"]);

    const all = await list(`projectID=${PROJECT_ID}&include_archived=1&include_inaccessible=1`);
    expect(all.memories.map((m: any) => m.memory_id)).toEqual(["m_01", "m_02", "m_03", "m_04"]);
    expect(all.total).toBe(4);

    const byCategory = await list(`projectID=${PROJECT_ID}&category=conhecimento_tecnico`);
    expect(byCategory.memories.map((m: any) => m.memory_id)).toEqual(["m_01", "m_03"]);

    const byAgent = await list(`projectID=${PROJECT_ID}&include_inaccessible=1&agent_id=outro`);
    expect(byAgent.memories.map((m: any) => m.memory_id)).toEqual(["m_04"]);

    const limited = await list(`projectID=${PROJECT_ID}&include_archived=1&limit=2`);
    expect(limited.memories.map((m: any) => m.memory_id)).toEqual(["m_01", "m_02"]);
    expect(limited.limit).toBe(2);

    const offset = await list(`projectID=${PROJECT_ID}&include_archived=1&include_inaccessible=1&limit=2&offset=2`);
    expect(offset.memories.map((m: any) => m.memory_id)).toEqual(["m_03", "m_04"]);

    // Limite acima do teto é limitado a 200 (parseLimit).
    const capped = await list(`projectID=${PROJECT_ID}&limit=9999`);
    expect(capped.limit).toBe(200);
    // Default de limit = 50.
    const defaultLimit = await list(`projectID=${PROJECT_ID}`);
    expect(defaultLimit.limit).toBe(50);

    // projectID ausente → 400; categoria inválida → 400.
    expect((await get("/v1/memory/integral/list")).status).toBe(400);
    const badCategory = await get(`/v1/memory/integral/list?projectID=${PROJECT_ID}&category=invalida`);
    expect(badCategory.status).toBe(400);
    expect((await bodyOf(badCategory)).error).toBe("category_invalida");
  });

  test("access altera accessible/archived/working_note_id sem alterar body; GET recupera após esquecer", async () => {
    const { post, get, issue } = await startServer();
    const capability = await issue(PROJECT_ID, "ses_nico");
    const originalBody = "Memória que não pode ser destruída pelo esquecimento. ".repeat(20);
    const created = await post(
      "/v1/memory/integral",
      memoryInput({ memory_id: "mem_esquecer", body: originalBody, working_note_id: "wn_1" }),
      capability,
    );
    expect(created.status).toBe(200);
    const original = (await bodyOf(created)).memory;

    const hidden = await post(
      "/v1/memory/integral/access",
      { projectID: PROJECT_ID, memory_id: "mem_esquecer", accessible: false, archived: true, working_note_id: "wn_2" },
      capability,
    );
    expect(hidden.status).toBe(200);
    const hiddenBody = (await bodyOf(hidden)).memory;
    expect(hiddenBody.accessible).toBe(false);
    expect(hiddenBody.archived).toBe(true);
    expect(hiddenBody.working_note_id).toBe("wn_2");
    expect(hiddenBody.body).toBe(originalBody);
    expect(hiddenBody.content_hash).toBe(original.content_hash);
    expect(hiddenBody.created_at).toBe(original.created_at);
    expect(hiddenBody.updated_at).toBeGreaterThanOrEqual(original.updated_at);

    // GET por id continua recuperando o registro completo após accessible=0/archived=1.
    const fetched = await get(`/v1/memory/integral?projectID=${PROJECT_ID}&id=mem_esquecer`);
    expect(fetched.status).toBe(200);
    const fetchedBody = (await bodyOf(fetched)).memory;
    expect(fetchedBody.body).toBe(originalBody);
    expect(fetchedBody.accessible).toBe(false);
    expect(fetchedBody.archived).toBe(true);

    // List default exclui o registro esquecido/arquivado.
    const def = await bodyOf(await get(`/v1/memory/integral/list?projectID=${PROJECT_ID}`));
    expect(def.memories).toHaveLength(0);

    // Reativar acessibilidade sem tocar em archived.
    const visible = await post(
      "/v1/memory/integral/access",
      { projectID: PROJECT_ID, memory_id: "mem_esquecer", accessible: true },
      capability,
    );
    expect(visible.status).toBe(200);
    const visibleBody = (await bodyOf(visible)).memory;
    expect(visibleBody.accessible).toBe(true);
    expect(visibleBody.archived).toBe(true);
    expect(visibleBody.body).toBe(originalBody);

    // Corpo no SQLite continua byte a byte igual ao original.
    const raw = await get(`/v1/memory/integral?projectID=${PROJECT_ID}&id=mem_esquecer`);
    expect((await bodyOf(raw)).memory.body).toBe(originalBody);

    // working_note_id: null limpa o ponteiro.
    const cleared = await post(
      "/v1/memory/integral/access",
      { projectID: PROJECT_ID, memory_id: "mem_esquecer", working_note_id: null },
      capability,
    );
    expect(cleared.status).toBe(200);
    expect((await bodyOf(cleared)).memory.working_note_id).toBeNull();

    // Nenhum campo a atualizar → 400; memória inexistente → 404.
    const none = await post("/v1/memory/integral/access", { projectID: PROJECT_ID, memory_id: "mem_esquecer" }, capability);
    expect(none.status).toBe(400);
    expect((await bodyOf(none)).error).toBe("nada_para_atualizar");
    const missing = await post(
      "/v1/memory/integral/access",
      { projectID: PROJECT_ID, memory_id: "nao_existe", accessible: false },
      capability,
    );
    expect(missing.status).toBe(404);
  });

  test("auth: bearer em GET e capability com memory:write/escopo de projeto em POST", async () => {
    const { post, get, issue, store } = await startServer();
    const capability = await issue(PROJECT_ID, "ses_nico");
    const otherCapability = await issue("prj_outro", "ses_outro");

    // GET sem bearer → 401.
    const noAuthGet = await get(`/v1/memory/integral/list?projectID=${PROJECT_ID}`, false);
    expect(noAuthGet.status).toBe(401);
    const noAuthGetById = await get(`/v1/memory/integral?projectID=${PROJECT_ID}&id=x`, false);
    expect(noAuthGetById.status).toBe(401);

    // POST sem capability → 403 (mesmo com bearer).
    const noCap = await post("/v1/memory/integral", memoryInput());
    expect(noCap.status).toBe(403);
    const noCapAccess = await post("/v1/memory/integral/access", { projectID: PROJECT_ID, memory_id: "x", accessible: false });
    expect(noCapAccess.status).toBe(403);

    // Capability inválida → 403.
    const badCap = await post("/v1/memory/integral", memoryInput(), "cap_invalida");
    expect(badCap.status).toBe(403);

    // Capability de outro projeto → 403 e nada é gravado.
    const wrongProject = await post("/v1/memory/integral", memoryInput(), otherCapability);
    expect(wrongProject.status).toBe(403);
    expect((await bodyOf(wrongProject)).error).toBe("capability_escopo_invalido");
    expect(
      store.get<{ n: number }>("SELECT COUNT(*) AS n FROM memories_integral WHERE project_id = ?", [PROJECT_ID])?.n,
    ).toBe(0);

    // Capability válida grava no próprio projeto.
    const created = await post("/v1/memory/integral", memoryInput(), capability);
    expect(created.status).toBe(200);

    // Capability sem memory:write (ex.: só evidence:append) → 403.
    const restrictedToken = "cap_somente_evidence_teste";
    store.run(
      `INSERT INTO capabilities(token_hash, capability_id, session_id, project_id, agent, kind,
         permissions_json, created_at, expires_at)
       VALUES(?, ?, ?, ?, ?, 'operational', ?, ?, ?)`,
      [
        sha256(restrictedToken),
        "cap_test_restricted",
        "ses_restricted",
        PROJECT_ID,
        "software-engineer",
        JSON.stringify(["evidence:append"]),
        Date.now(),
        Date.now() + 3_600_000,
      ],
    );
    const restricted = await post(
      "/v1/memory/integral",
      memoryInput({ memory_id: "mem_sem_permissao" }),
      restrictedToken,
    );
    expect(restricted.status).toBe(403);
    expect((await bodyOf(restricted)).error).toBe("capability_permissao_negada");
    expect(
      store.get<{ n: number }>("SELECT COUNT(*) AS n FROM memories_integral WHERE memory_id = ?", ["mem_sem_permissao"])?.n,
    ).toBe(0);

    // Capability revogada → 401 capability_revogada.
    const revoke = await post("/v1/capability/revoke", { projectID: PROJECT_ID });
    expect(revoke.status).toBe(200);
    const revoked = await post("/v1/memory/integral", memoryInput({ memory_id: "mem_revogada" }), capability);
    expect(revoked.status).toBe(401);
    expect((await bodyOf(revoked)).error).toBe("capability_revogada");
  });

  test("validações: category, synthetic, body, source, memory_id, projectID, emotions/meta, content_hash", async () => {
    const { post, get, store, issue } = await startServer();
    const capability = await issue(PROJECT_ID, "ses_nico");
    const expectError = async (input: Record<string, unknown>, error: string) => {
      const response = await post("/v1/memory/integral", input, capability);
      expect(response.status).toBe(400);
      expect((await bodyOf(response)).error).toBe(error);
    };

    // Escopo de projeto (capability): projectID ausente/vazio é negado na camada de auth (403), como nas rotas project-scope.
    for (const projectID of [undefined, ""]) {
      const noProject = await post("/v1/memory/integral", memoryInput({ projectID }), capability);
      expect(noProject.status).toBe(403);
      expect((await bodyOf(noProject)).error).toBe("capability_escopo_invalido");
    }
    await expectError(memoryInput({ memory_id: "" }), "memory_id_obrigatorio");
    await expectError(memoryInput({ category: "categoria_inexistente" }), "category_invalida");
    await expectError(memoryInput({ category: 42 }), "category_invalida");
    await expectError(memoryInput({ synthetic: "true" }), "synthetic_invalido");
    await expectError(memoryInput({ synthetic: undefined }), "synthetic_invalido");
    await expectError(memoryInput({ source: "" }), "source_obrigatorio");
    await expectError(memoryInput({ body: "" }), "body_vazio");
    await expectError(memoryInput({ body: "   \n\t " }), "body_vazio");
    await expectError(memoryInput({ body: 123 }), "body_vazio");
    await expectError(memoryInput({ body: undefined }), "body_vazio");
    await expectError(memoryInput({ emotions: "feliz" }), "emotions_invalidas");
    await expectError(memoryInput({ emotions: [1, 2] }), "emotions_invalidas");
    await expectError(memoryInput({ meta: "x" }), "meta_invalido");
    await expectError(memoryInput({ working_note_id: 12 }), "working_note_id_invalido");
    await expectError(memoryInput({ content_hash: "" }), "content_hash_invalido");
    await expectError(memoryInput({ content_hash: 123 }), "content_hash_invalido");

    // Categorias sintéticas exigem synthetic=true (documentado no tipo INTEGRAL_SYNTHETIC_CATEGORIES).
    for (const category of [
      "autobiografica_sintetica",
      "emocional_simulada",
      "relacionamentos",
      "estado_psicologico",
    ]) {
      await expectError(memoryInput({ memory_id: `mem_${category}_false`, category, synthetic: false }), "synthetic_incoerente_com_categoria");
    }
    // Categorias factuais aceitam synthetic=true ou false.
    const factual = await post(
      "/v1/memory/integral",
      memoryInput({ memory_id: "mem_factual", category: "decisao_fato_projeto", synthetic: false }),
      capability,
    );
    expect(factual.status).toBe(200);
    expect((await bodyOf(factual)).memory.synthetic).toBe(false);

    // Todas as 7 categorias canônicas são aceitas.
    expect(INTEGRAL_MEMORY_CATEGORIES).toHaveLength(7);
    for (const [index, category] of INTEGRAL_MEMORY_CATEGORIES.entries()) {
      const response = await post(
        "/v1/memory/integral",
        memoryInput({ memory_id: `mem_cat_${index}`, category, synthetic: true }),
        capability,
      );
      expect(response.status).toBe(200);
    }
    // Nenhuma tentativa inválida gravou linha.
    const total = store.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM memories_integral WHERE project_id = ?",
      [PROJECT_ID],
    )?.n;
    expect(total).toBe(1 + INTEGRAL_MEMORY_CATEGORIES.length);

    // GET por id sem memory_id → 400; GET sem projectID → 400.
    expect((await get(`/v1/memory/integral?projectID=${PROJECT_ID}`)).status).toBe(400);
    expect((await get("/v1/memory/integral?memory_id=mem_0001")).status).toBe(400);
    expect((await get("/v1/memory/integral/list")).status).toBe(400);
  });
});
