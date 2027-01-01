import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { defaultConfig, type Config } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { createApi, POST_ROUTE_POLICY } from "../src/http.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import { createAdminConfirmation, issueWriteCapability, type AdminPurpose } from "../src/auth.ts";
import { startTurn, endTurn, slotContext } from "../src/core/turn.ts";
import { Worker } from "../src/jobs.ts";
import { reconcileTurnPipeline, pipelineDiagnostics } from "../src/core/reconcile.ts";
import { extractTurn } from "../src/extraction.ts";
import { createPlan } from "../src/core/plans.ts";
import { upsertTask } from "../src/core/tasks.ts";
import { promoteSpecialization, listSpecializations } from "../src/core/specializations.ts";
import { createMission } from "../src/cognition/cos.ts";
import { addTask, createCoordination } from "../src/cognition/coordination.ts";
import { auxUsageToday } from "../src/llm.ts";
import { now } from "../src/util.ts";

const cleanupFns: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
    if (!fn) continue;
    try {
      await fn();
    } catch {
      // best-effort cleanup
    }
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseConfig(dir: string): Config {
  const config = defaultConfig();
  config.db = join(dir, "memoria.db");
  config.tokenFile = join(dir, "token");
  config.backupDir = join(dir, "backups");
  config.git = { ...config.git, enabled: false, repoDir: join(dir, "repos"), syncFromGit: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.snapshot = { ...config.snapshot, enabled: false };
  config.llm = { ...config.llm, enabled: false, apiKeyFile: join(dir, "deepseek.key") };
  config.embeddings = { ...config.embeddings, mode: "off" };
  config.guide = { mode: "off" };
  config.sleep = { ...config.sleep, idleMinutes: 1_000_000, checkEveryMinutes: 1_000_000 };
  config.attention = { ...config.attention, neural: { ...config.attention.neural, enabled: false } };
  config.exclude = [];
  return config;
}

function openStore(config: Config): Store {
  const store = new Store(config.db);
  cleanupFns.push(() => store.close());
  return store;
}

interface HttpCtx {
  dir: string;
  config: Config;
  store: Store;
  base: string;
  token: string;
  post: (path: string, body: unknown, capability?: string) => Promise<Response>;
  get: (path: string) => Promise<Response>;
  project: (id: string, sessionID: string) => { id: string; directory: string };
  issue: (projectID: string, sessionID: string) => Promise<string>;
  issueFull: (projectID: string, sessionID: string) => Promise<{ capability: string; capabilityID: string }>;
  issueAdmin: (
    projectID: string,
    sessionID: string,
    purpose: AdminPurpose,
    opts?: { operation?: string; resources?: string[]; ttlMs?: number },
  ) => Promise<{ capability: string; capabilityID: string; confirmationID: string }>;
}

async function setupHttp(prefix = "memd-t6-http-"): Promise<HttpCtx> {
  const dir = tempDir(prefix);
  const config = baseConfig(dir);
  const store = openStore(config);
  const server = createApi({ store, config });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanupFns.push(() => new Promise<void>((done) => server.close(() => done())));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;
  const token = readFileSync(config.tokenFile, "utf8").trim();
  const post = (path: string, body: unknown, capability?: string) => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    };
    if (capability) {
      headers["x-memd-capability"] = capability;
      headers["x-memd-agent"] = "software-engineer";
    }
    return fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  };
  const get = (path: string) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
  const project = (id: string, sessionID: string) => {
    const directory = join(dir, id);
    ensureProject(store, { id, directory });
    ensureSession(store, { sessionID, projectID: id, directory });
    return { id, directory };
  };
  const issueFull = async (projectID: string, sessionID: string) => {
    const response = await post("/v1/capability/issue", { projectID, sessionID, agent: "software-engineer" });
    expect(response.status).toBe(200);
    return (await response.json()) as { capability: string; capabilityID: string };
  };
  const issue = async (projectID: string, sessionID: string) => (await issueFull(projectID, sessionID)).capability;
  const issueAdmin = async (
    projectID: string,
    sessionID: string,
    purpose: AdminPurpose,
    opts: { operation?: string; resources?: string[]; ttlMs?: number } = {},
  ) => {
    const operation =
      opts.operation ??
      (purpose === "notes_purge" ? "notes:purge" : purpose === "backup_create" ? "backup:create" : "ledger:commit");
    const resources = opts.resources ?? (purpose === "notes_purge" ? ["note_x"] : []);
    const confirmation = createAdminConfirmation({
      store,
      projectID,
      sessionID,
      purpose,
      operation,
      resources,
      ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
    });
    if (!confirmation.ok) throw new Error(confirmation.error);
    const response = await post("/v1/capability/admin", {
      projectID,
      sessionID,
      agent: "software-engineer",
      purpose,
      confirmationID: confirmation.confirmation.id,
      operation,
      resources,
      ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { capability: string; capabilityID: string };
    return { ...body, confirmationID: confirmation.confirmation.id };
  };
  return { dir, config, store, base, token, post, get, project, issue, issueFull, issueAdmin };
}

function setupStore(projectID = "prj_t6", sessionID = "ses_t6", prefix = "memd-t6-") {
  const dir = tempDir(prefix);
  const config = baseConfig(dir);
  const store = openStore(config);
  const directory = join(dir, projectID);
  ensureProject(store, { id: projectID, directory });
  ensureSession(store, { sessionID, projectID, directory });
  return { dir, config, store, projectID, sessionID, project: { id: projectID, directory } };
}

function makeSlot(
  store: Store,
  config: Config,
  project: { id: string; directory: string },
  sessionID: string,
  slotID: string,
  text: string,
  ts = now(),
): string {
  const started = startTurn(store, config, { project, sessionID, slotID, text, ts });
  expect(started.enabled).toBe(true);
  return slotID;
}

function endPending(
  store: Store,
  config: Config,
  project: { id: string; directory: string },
  sessionID: string,
  slotID: string,
  patch: Record<string, unknown> = {},
) {
  return endTurn(store, config, {
    project,
    sessionID,
    slotID,
    assistantText: "resposta",
    tools: [],
    ts: now(),
    ...patch,
  } as never);
}

interface FakeLlm {
  apiBase: string;
  requests: () => number;
}

function setupFakeLlm(
  config: Config,
  dir: string,
  handler: (req: Request) => Response | Promise<Response>,
  keyEnv = "MEMD_T6_FAKE_KEY",
): FakeLlm {
  let count = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      count++;
      return handler(req);
    },
  });
  cleanupFns.push(() => {
    server.stop(true);
  });
  process.env[keyEnv] = "fake-key";
  cleanupFns.push(() => {
    delete process.env[keyEnv];
  });
  config.llm = {
    ...config.llm,
    enabled: true,
    provider: "deepseek",
    apiBase: `http://127.0.0.1:${server.port}`,
    apiKeyEnv: keyEnv,
    modelID: "fake-model",
    skipTrivialTurns: false,
    maxAuxCallsPerDay: 100,
    maxAuxTokensPerDay: 1_000_000,
    timeoutMs: 5000,
    apiKeyFile: join(dir, "deepseek.key"),
  };
  return { apiBase: `http://127.0.0.1:${server.port}`, requests: () => count };
}

function okLlmResponse(content = JSON.stringify({ notes: [], tasks: [] })): Response {
  return Response.json({
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 5, completion_tokens: 5, cost: 0 },
  });
}

async function jsonOf(response: Response): Promise<Record<string, any>> {
  return (await response.json()) as Record<string, any>;
}

describe("E6 v0.8 — segurança, isolamento e menor privilégio (T6.1–T6.35)", () => {
  test("T6.1 /v1/inject com slot de outro projeto/sessão é recusado sem usar conteúdo alheio", async () => {
    const ctx = await setupHttp("memd-t61-");
    const projectA = ctx.project("prj_t61_a", "ses_t61_a");
    const projectB = ctx.project("prj_t61_b", "ses_t61_b");
    const slotB = makeSlot(ctx.store, ctx.config, projectB, "ses_t61_b", "slot_t61_b", "SEGREDO_SLOT_B_t61");
    const slotA = makeSlot(ctx.store, ctx.config, projectA, "ses_t61_a", "slot_t61_a", "SEGREDO_SLOT_A_t61");
    ensureSession(ctx.store, { sessionID: "ses_t61_a2", projectID: projectA.id, directory: projectA.directory });

    const foreign = await ctx.post("/v1/inject", { project: projectA, sessionID: "ses_t61_a", slotID: slotB, query: "x" });
    expect(foreign.status).toBe(403);
    const foreignBody = await jsonOf(foreign);
    expect(foreignBody.error).toBe("slot_ownership_mismatch");
    expect(JSON.stringify(foreignBody)).not.toContain("SEGREDO_SLOT_B_t61");

    const crossSession = await ctx.post("/v1/inject", { project: projectA, sessionID: "ses_t61_a2", slotID: slotA, query: "x" });
    expect(crossSession.status).toBe(403);
    expect((await jsonOf(crossSession)).error).toBe("slot_ownership_mismatch");
  });

  test("T6.2 /v1/rag/retrieve com sessão divergente ou slot de outro projeto é recusado", async () => {
    const ctx = await setupHttp("memd-t62-");
    const projectA = ctx.project("prj_t62_a", "ses_t62_a1");
    const projectB = ctx.project("prj_t62_b", "ses_t62_b");
    ensureSession(ctx.store, { sessionID: "ses_t62_a2", projectID: projectA.id, directory: projectA.directory });
    const slotA1 = makeSlot(ctx.store, ctx.config, projectA, "ses_t62_a1", "slot_t62_a1", "texto a1");
    ctx.store.run("UPDATE slots SET reflex_json = ? WHERE id = ?", [JSON.stringify(["note_secret_t62"]), slotA1]);
    const slotB = makeSlot(ctx.store, ctx.config, projectB, "ses_t62_b", "slot_t62_b", "texto b");
    const capA2 = await ctx.issue(projectA.id, "ses_t62_a2");

    const sessionMismatch = await ctx.post(
      "/v1/rag/retrieve",
      { projectID: projectA.id, sessionID: "ses_t62_a2", slotID: slotA1, query: "x" },
      capA2,
    );
    expect(sessionMismatch.status).toBe(403);
    const mismatchBody = await jsonOf(sessionMismatch);
    expect(mismatchBody.error).toBe("slot_ownership_mismatch");
    expect(JSON.stringify(mismatchBody)).not.toContain("note_secret_t62");

    const projectMismatch = await ctx.post(
      "/v1/rag/retrieve",
      { projectID: projectA.id, sessionID: "ses_t62_a2", slotID: slotB, query: "x" },
      capA2,
    );
    expect(projectMismatch.status).toBe(403);
    expect((await jsonOf(projectMismatch)).error).toBe("slot_ownership_mismatch");

    const foreignSessionCap = issueWriteCapability({
      projectID: projectA.id,
      sessionID: "ses_t62_b",
      agent: "software-engineer",
    });
    expect(foreignSessionCap.ok).toBe(true);
    if (!foreignSessionCap.ok) return;
    const foreignSession = await ctx.post(
      "/v1/rag/retrieve",
      { projectID: projectA.id, sessionID: "ses_t62_b", query: "x" },
      foreignSessionCap.capability,
    );
    expect(foreignSession.status).toBe(403);
    expect((await jsonOf(foreignSession)).error).toBe("session_projeto_divergente");
  });

  test("T6.3 slotContext exige dono compatível (senão retorna vazio)", () => {
    const { store, config, project, sessionID, projectID } = setupStore("prj_t63", "ses_t63");
    const slotID = makeSlot(store, config, project, sessionID, "slot_t63", "contexto do slot t63");
    expect(slotContext(store, slotID, { projectID, sessionID })).toContain("contexto do slot t63");
    expect(slotContext(store, slotID, { projectID, sessionID: "outra_sessao" })).toBe("");
    expect(slotContext(store, slotID, { projectID: "outro_projeto", sessionID })).toBe("");
    expect(slotContext(store, "slot_inexistente", { projectID, sessionID })).toBe("");
  });

  test("T6.4 capability de outro projeto é recusada com capability_escopo_invalido", async () => {
    const ctx = await setupHttp("memd-t64-");
    const projectA = ctx.project("prj_t64_a", "ses_t64_a");
    const projectB = ctx.project("prj_t64_b", "ses_t64_b");
    const capA = await ctx.issue(projectA.id, "ses_t64_a");
    const response = await ctx.post(
      "/v1/remember",
      { project: projectB, sessionID: "ses_t64_b", text: "cross project" },
      capA,
    );
    expect(response.status).toBe(403);
    expect((await jsonOf(response)).error).toBe("capability_escopo_invalido");
  });

  test("T6.5 capability de outra sessão (mesmo projeto) é recusada com capability_escopo_invalido", async () => {
    const ctx = await setupHttp("memd-t65-");
    const projectA = ctx.project("prj_t65_a", "ses_t65_a");
    ensureSession(ctx.store, { sessionID: "ses_t65_other", projectID: projectA.id, directory: projectA.directory });
    const capA = await ctx.issue(projectA.id, "ses_t65_a");
    const response = await ctx.post(
      "/v1/remember",
      { project: projectA, sessionID: "ses_t65_other", text: "cross session" },
      capA,
    );
    expect(response.status).toBe(403);
    expect((await jsonOf(response)).error).toBe("capability_escopo_invalido");
  });

  test("T6.6 capability operacional expirada → 401 capability_expirada", async () => {
    const ctx = await setupHttp("memd-t66-");
    const projectA = ctx.project("prj_t66_a", "ses_t66_a");
    const cap = await ctx.issue(projectA.id, "ses_t66_a");
    ctx.store.run("UPDATE capabilities SET expires_at = 0 WHERE session_id = ? AND kind = 'operational'", ["ses_t66_a"]);
    const response = await ctx.post(
      "/v1/remember",
      { project: projectA, sessionID: "ses_t66_a", text: "expirada" },
      cap,
    );
    expect(response.status).toBe(401);
    expect((await jsonOf(response)).error).toBe("capability_expirada");
  });

  test("T6.7 capability revogada → 401 capability_revogada sem apagar o registro", async () => {
    const ctx = await setupHttp("memd-t67-");
    const projectA = ctx.project("prj_t67_a", "ses_t67_a");
    const issued = await ctx.issueFull(projectA.id, "ses_t67_a");
    const revoke = await ctx.post("/v1/capability/revoke", { capabilityID: issued.capabilityID });
    expect(revoke.status).toBe(200);
    const revokedBody = await jsonOf(revoke);
    expect(revokedBody.ok).toBe(true);
    expect(revokedBody.revoked).toBe(1);
    const row = ctx.store.get<{ revoked_at: number | null }>(
      "SELECT revoked_at FROM capabilities WHERE capability_id = ?",
      [issued.capabilityID],
    );
    expect(row).toBeDefined();
    expect(row?.revoked_at).toBeGreaterThan(0);
    const response = await ctx.post(
      "/v1/remember",
      { project: projectA, sessionID: "ses_t67_a", text: "revogada" },
      issued.capability,
    );
    expect(response.status).toBe(401);
    expect((await jsonOf(response)).error).toBe("capability_revogada");
  });

  test("T6.8 capability operacional tentando purge → 403 capability_permissao_negada sem mutação", async () => {
    const ctx = await setupHttp("memd-t68-");
    const projectA = ctx.project("prj_t68_a", "ses_t68_a");
    const cap = await ctx.issue(projectA.id, "ses_t68_a");
    const remember = await ctx.post(
      "/v1/remember",
      { project: projectA, sessionID: "ses_t68_a", text: "Sempre manter nota no projeto t68" },
      cap,
    );
    expect(remember.status).toBe(200);
    const noteID = (await jsonOf(remember)).note.id as string;
    const before = ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE project_id = ? AND valid = 1", [projectA.id])?.n ?? 0;
    const purge = await ctx.post(
      "/v1/notes/purge",
      { projectID: projectA.id, noteIDs: [noteID], confirm: true },
      cap,
    );
    expect(purge.status).toBe(403);
    expect((await jsonOf(purge)).error).toBe("capability_permissao_negada");
    const after = ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE project_id = ? AND valid = 1", [projectA.id])?.n ?? 0;
    expect(after).toBe(before);
  });

  test("T6.9 operacional negada em backup/ledger e issue nunca emite admin", async () => {
    const ctx = await setupHttp("memd-t69-");
    const projectA = ctx.project("prj_t69_a", "ses_t69_a");
    const cap = await ctx.issue(projectA.id, "ses_t69_a");
    const backup = await ctx.post("/v1/backup", {}, cap);
    expect(backup.status).toBe(403);
    expect((await jsonOf(backup)).error).toBe("capability_permissao_negada");
    const ledger = await ctx.post("/v1/ledger/commit", { projectID: projectA.id }, cap);
    expect(ledger.status).toBe(403);
    expect((await jsonOf(ledger)).error).toBe("capability_permissao_negada");

    const totalBefore = ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM capabilities")?.n ?? 0;
    const askPermissions = await ctx.post("/v1/capability/issue", {
      projectID: projectA.id,
      sessionID: "ses_t69_a",
      agent: "software-engineer",
      permissions: ["backup:create"],
    });
    expect(askPermissions.status).toBe(403);
    expect((await jsonOf(askPermissions)).error).toBe("permissao_administrativa_exige_emissao_propria");
    const askPurpose = await ctx.post("/v1/capability/issue", {
      projectID: projectA.id,
      sessionID: "ses_t69_a",
      agent: "software-engineer",
      purpose: "backup_create",
      confirm: true,
    });
    expect(askPurpose.status).toBe(403);
    expect((await jsonOf(askPurpose)).error).toBe("permissao_administrativa_exige_emissao_propria");
    const totalAfter = ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM capabilities")?.n ?? 0;
    expect(totalAfter).toBe(totalBefore);
  });

  test("T6.10 capability admin é específica por purpose e exige confirmação", async () => {
    const ctx = await setupHttp("memd-t610-");
    const projectA = ctx.project("prj_t610_a", "ses_t610_a");
    const operCap = await ctx.issue(projectA.id, "ses_t610_a");
    const remember = await ctx.post(
      "/v1/remember",
      { project: projectA, sessionID: "ses_t610_a", text: "Sempre preservar nota t610" },
      operCap,
    );
    expect(remember.status).toBe(200);
    const noteID = (await jsonOf(remember)).note.id as string;

    const purgeAdmin = await ctx.issueAdmin(projectA.id, "ses_t610_a", "notes_purge", {
      operation: "notes:purge",
      resources: [noteID],
    });
    const missingConfirm = await ctx.post(
      "/v1/notes/purge",
      { projectID: projectA.id, noteIDs: [noteID] },
      purgeAdmin.capability,
    );
    expect(missingConfirm.status).toBe(400);
    expect((await jsonOf(missingConfirm)).error).toBe("confirmacao_obrigatoria");
    const purgeOk = await ctx.post(
      "/v1/notes/purge",
      { projectID: projectA.id, noteIDs: [noteID], confirm: true },
      purgeAdmin.capability,
    );
    expect(purgeOk.status).toBe(200);
    const remaining = ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE project_id = ? AND valid = 1", [projectA.id])?.n ?? 0;
    expect(remaining).toBe(0);
    const purgeOnBackup = await ctx.post("/v1/backup", {}, purgeAdmin.capability);
    expect(purgeOnBackup.status).toBe(403);
    expect((await jsonOf(purgeOnBackup)).error).toBe("capability_permissao_negada");
    const purgeOnLedger = await ctx.post("/v1/ledger/commit", { projectID: projectA.id }, purgeAdmin.capability);
    expect(purgeOnLedger.status).toBe(403);
    expect((await jsonOf(purgeOnLedger)).error).toBe("capability_permissao_negada");

    const backupAdmin = await ctx.issueAdmin(projectA.id, "ses_t610_a", "backup_create");
    const backupOk = await ctx.post("/v1/backup", { label: "t610" }, backupAdmin.capability);
    expect(backupOk.status).toBe(200);
    expect((await jsonOf(backupOk)).ok).toBe(true);
    const backupOnPurge = await ctx.post(
      "/v1/notes/purge",
      { projectID: projectA.id, noteIDs: ["note_x"], confirm: true },
      backupAdmin.capability,
    );
    expect(backupOnPurge.status).toBe(403);
    expect((await jsonOf(backupOnPurge)).error).toBe("capability_permissao_negada");

    const ledgerAdmin = await ctx.issueAdmin(projectA.id, "ses_t610_a", "ledger_admin", {
      operation: "ledger:restore",
      resources: ["deadbeef", "note", "note_x"],
    });
    const restoreNoConfirm = await ctx.post(
      "/v1/ledger/restore",
      { projectID: projectA.id, commitSha: "deadbeef", entityType: "note", entityID: "note_x" },
      ledgerAdmin.capability,
    );
    expect(restoreNoConfirm.status).toBe(400);
    expect((await jsonOf(restoreNoConfirm)).error).toBe("confirmacao_obrigatoria");
    const restoreConfirm = await ctx.post(
      "/v1/ledger/restore",
      { projectID: projectA.id, commitSha: "deadbeef", entityType: "note", entityID: "note_x", confirm: true },
      ledgerAdmin.capability,
    );
    expect(restoreConfirm.status).toBe(400);
    expect(String((await jsonOf(restoreConfirm)).error ?? "")).not.toStartWith("capability_");
    const ledgerOnPurge = await ctx.post(
      "/v1/notes/purge",
      { projectID: projectA.id, noteIDs: ["note_x"], confirm: true },
      ledgerAdmin.capability,
    );
    expect(ledgerOnPurge.status).toBe(403);
    expect((await jsonOf(ledgerOnPurge)).error).toBe("capability_permissao_negada");
  });

  test("T6.11 capability admin expirada → 401 capability_expirada", async () => {
    const ctx = await setupHttp("memd-t611-");
    const projectA = ctx.project("prj_t611_a", "ses_t611_a");
    const admin = await ctx.issueAdmin(projectA.id, "ses_t611_a", "notes_purge");
    ctx.store.run("UPDATE capabilities SET expires_at = 0 WHERE purpose = 'notes_purge' AND session_id = ?", ["ses_t611_a"]);
    const response = await ctx.post(
      "/v1/notes/purge",
      { projectID: projectA.id, noteIDs: ["note_x"], confirm: true },
      admin.capability,
    );
    expect(response.status).toBe(401);
    expect((await jsonOf(response)).error).toBe("capability_expirada");
  });

  test("T6.12 subagente (parentID) não obtém escrita nem admin", async () => {
    const ctx = await setupHttp("memd-t612-");
    const projectA = ctx.project("prj_t612_a", "ses_t612_a");
    const issue = await ctx.post("/v1/capability/issue", {
      projectID: projectA.id,
      sessionID: "ses_t612_a",
      agent: "software-engineer",
      parentID: "ses_parent_t612",
    });
    expect(issue.status).toBe(403);
    expect((await jsonOf(issue)).error).toBe("subagente_sem_escrita");
    const admin = await ctx.post("/v1/capability/admin", {
      projectID: projectA.id,
      sessionID: "ses_t612_a",
      agent: "software-engineer",
      parentID: "ses_parent_t612",
      purpose: "backup_create",
      confirm: true,
    });
    expect(admin.status).toBe(403);
    expect((await jsonOf(admin)).error).toBe("subagente_sem_escrita");
  });

  test("T6.13 agente desconhecido/não canônico → 403 agente_sem_permissao_escrita", async () => {
    const ctx = await setupHttp("memd-t613-");
    const projectA = ctx.project("prj_t613_a", "ses_t613_a");
    const issue = await ctx.post("/v1/capability/issue", {
      projectID: projectA.id,
      sessionID: "ses_t613_a",
      agent: "builder",
    });
    expect(issue.status).toBe(403);
    expect((await jsonOf(issue)).error).toBe("agente_sem_permissao_escrita");
    const admin = await ctx.post("/v1/capability/admin", {
      projectID: projectA.id,
      sessionID: "ses_t613_a",
      agent: "planner",
      purpose: "backup_create",
      confirm: true,
    });
    expect(admin.status).toBe(403);
    expect((await jsonOf(admin)).error).toBe("agente_sem_permissao_escrita");
  });

  test("T6.14 /v1/focus/* exige escopo project-session e work do mesmo projeto", async () => {
    const ctx = await setupHttp("memd-t614-");
    const projectA = ctx.project("prj_t614_a", "ses_t614_a");
    const projectB = ctx.project("prj_t614_b", "ses_t614_b");
    const capA = await ctx.issue(projectA.id, "ses_t614_a");
    const planB = createPlan(ctx.store, {
      projectID: projectB.id,
      title: "Plano B",
      steps: [{ title: "Etapa B" }],
    });
    const stepB = planB?.steps[0]?.id ?? "";
    const taskB = upsertTask(ctx.store, projectB.id, { title: "Tarefa B" });

    const projectDivergent = await ctx.post(
      "/v1/focus/observe",
      { projectID: projectB.id, sessionID: "ses_t614_b" },
      capA,
    );
    expect(projectDivergent.status).toBe(403);
    expect((await jsonOf(projectDivergent)).error).toBe("capability_escopo_invalido");

    const sessionDivergent = await ctx.post(
      "/v1/focus/observe",
      { projectID: projectA.id, sessionID: "ses_t614_other" },
      capA,
    );
    expect(sessionDivergent.status).toBe(403);
    expect((await jsonOf(sessionDivergent)).error).toBe("capability_escopo_invalido");

    const missingSession = await ctx.post("/v1/focus/observe", { projectID: projectA.id }, capA);
    expect(missingSession.status).toBe(403);
    expect((await jsonOf(missingSession)).error).toBe("capability_escopo_invalido");

    const foreignStep = await ctx.post(
      "/v1/focus/select",
      { projectID: projectA.id, sessionID: "ses_t614_a", workID: `step:${planB?.id}:${stepB}` },
      capA,
    );
    expect(foreignStep.status).toBe(403);
    expect((await jsonOf(foreignStep)).error).toBe("capability_escopo_invalido");

    const foreignTask = await ctx.post(
      "/v1/focus/select",
      { projectID: projectA.id, sessionID: "ses_t614_a", workID: `task:${taskB.id}` },
      capA,
    );
    expect(foreignTask.status).toBe(403);
    expect((await jsonOf(foreignTask)).error).toBe("capability_escopo_invalido");

    const valid = await ctx.post("/v1/focus/observe", { projectID: projectA.id, sessionID: "ses_t614_a" }, capA);
    expect(valid.status).toBe(200);
  });

  test("T6.15 POST sem política é negado (default-deny) e todas as rotas POST estão declaradas", async () => {
    const ctx = await setupHttp("memd-t615-");
    const unknown = await ctx.post("/v1/rota_nao_existe_t615", {});
    expect(unknown.status).toBe(403);
    expect((await jsonOf(unknown)).error).toBe("rota_post_nao_permitida");
    const source = readFileSync(resolve(import.meta.dir, "../src/http.ts"), "utf8");
    const declared = new Set(Object.keys(POST_ROUTE_POLICY));
    const missing: string[] = [];
    const regex = /method === "POST" && path === "([^"]+)"/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(source)) !== null) {
      const path = match[1]!;
      if (declared.has(path) || path.startsWith("/v1/focus/")) continue;
      missing.push(path);
    }
    expect(missing).toEqual([]);
    expect(declared.size).toBeGreaterThan(40);
  });

  test("T6.16 projeto excluído com job pendente não é processado nem reenfileirado", async () => {
    const { store, config, project, sessionID, projectID } = setupStore("prj_t616", "ses_t616", "memd-t616-");
    const slotID = makeSlot(store, config, project, sessionID, "slot_t616", "Sempre rodar bun test t616");
    const ended = endPending(store, config, project, sessionID, slotID);
    const jobID = ended.jobID ?? "";
    expect(jobID).toBeTruthy();
    store.run("UPDATE projects SET excluded = 1 WHERE id = ?", [projectID]);
    const worker = new Worker(store, config);
    const tick = await worker.tick();
    expect(tick.processed).toBe(0);
    expect(store.get<{ state: string }>("SELECT state FROM jobs WHERE id = ?", [jobID])?.state).toBe("pendente");
    const summary = reconcileTurnPipeline(store, config, now());
    expect(summary.skippedExcluded).toBeGreaterThanOrEqual(1);
    const countJobs = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract_turn'")?.n ?? 0;
    expect(countJobs).toBe(1);
    expect(store.get<{ state: string }>("SELECT state FROM jobs WHERE id = ?", [jobID])?.state).toBe("pendente");
    store.run("UPDATE projects SET excluded = 0 WHERE id = ?", [projectID]);
    config.exclude = [project.directory];
    const tick2 = await worker.tick();
    expect(tick2.processed).toBe(0);
    expect(store.get<{ state: string }>("SELECT state FROM jobs WHERE id = ?", [jobID])?.state).toBe("pendente");
  });

  test("T6.17 projeto excluído com revisão órfã: reconcile não cria job e preserva a revisão", async () => {
    const { store, config, project, sessionID, projectID } = setupStore("prj_t617", "ses_t617", "memd-t617-");
    const slotID = makeSlot(store, config, project, sessionID, "slot_t617", "texto t617");
    store.run("UPDATE slots SET end_hash = ? WHERE id = ?", ["rev_t617", slotID]);
    store.run(
      `INSERT INTO turn_revisions(id, slot_id, project_id, session_id, revision, revision_seq, effects_applied, job_id, created_at)
       VALUES('trv_t617', ?, ?, ?, 'rev_t617', 1, 1, NULL, ?)`,
      [slotID, projectID, sessionID, now()],
    );
    store.run("UPDATE projects SET excluded = 1 WHERE id = ?", [projectID]);
    const summary = reconcileTurnPipeline(store, config, now());
    expect(summary.skippedExcluded).toBeGreaterThanOrEqual(1);
    expect(summary.repairedTurns).toBe(0);
    expect(summary.revisionsWithoutJob).toBe(0);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract_turn'")?.n ?? 0).toBe(0);
    const revision = store.get<{ job_id: string | null }>("SELECT job_id FROM turn_revisions WHERE id = 'trv_t617'");
    expect(revision).toEqual({ job_id: null });
  });

  test("T6.18 projeto fica excluído durante processamento/LLM → resultado descartado e contabilizado", async () => {
    const { dir, store, config, project, sessionID, projectID } = setupStore("prj_t618", "ses_t618", "memd-t618-");
    let requests = 0;
    setupFakeLlm(config, dir, () => {
      requests++;
      store.run("UPDATE projects SET excluded = 1 WHERE id = ?", [projectID]);
      return okLlmResponse();
    });
    const slotID = makeSlot(store, config, project, sessionID, "slot_t618", "Sempre rodar bun test t618");
    const ended = endPending(store, config, project, sessionID, slotID);
    const jobID = ended.jobID ?? "";
    const worker = new Worker(store, config);
    const tick = await worker.tick();
    expect(tick.processed).toBeGreaterThanOrEqual(1);
    expect(requests).toBeGreaterThanOrEqual(1);
    const notes = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE project_id = ?", [projectID])?.n ?? 0;
    expect(notes).toBe(0);
    const call = store.get<{
      applied: number;
      finish: string;
      discard_reason: string | null;
      job_id: string | null;
    }>("SELECT applied, finish, discard_reason, job_id FROM model_calls WHERE source = 'extract_turn' ORDER BY rowid DESC LIMIT 1");
    expect(call).toBeDefined();
    expect(call?.applied).toBe(0);
    expect(call?.finish).toBe("discarded");
    expect(call?.discard_reason).toBe("projeto_excluido");
    expect(call?.job_id).toBe(jobID);
    const slot = store.get<{ extract_hash: string | null }>("SELECT extract_hash FROM slots WHERE id = ?", [slotID]);
    expect(slot?.extract_hash ?? null).toBeNull();
  });

  test("T6.19 projeto restrito processa extração determinística local", async () => {
    const { dir, store, config, project, sessionID, projectID } = setupStore("prj_t619", "ses_t619", "memd-t619-");
    config.privacy = { restricted: false, restrictedProjects: [projectID] };
    const llm = setupFakeLlm(config, dir, () => okLlmResponse());
    const slotID = makeSlot(store, config, project, sessionID, "slot_t619", "Sempre rodar bun test no projeto restrito t619");
    endPending(store, config, project, sessionID, slotID);
    const worker = new Worker(store, config);
    const tick = await worker.tick();
    expect(tick.processed).toBeGreaterThanOrEqual(1);
    expect(llm.requests()).toBe(0);
    const notes = store.all<{ statement: string }>("SELECT statement FROM notes WHERE project_id = ?", [projectID]);
    expect(notes.some((note) => note.statement.includes("Sempre rodar bun test"))).toBe(true);
    const modelCalls = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM model_calls WHERE source = 'extract_turn'")?.n ?? 0;
    expect(modelCalls).toBe(0);
  });

  test("T6.20 projeto restrito não chama provider externo simulado", async () => {
    const { dir, store, config, project, sessionID, projectID } = setupStore("prj_t620", "ses_t620", "memd-t620-");
    config.privacy = { restricted: false, restrictedProjects: [projectID] };
    const llm = setupFakeLlm(config, dir, () => okLlmResponse());
    const slotID = makeSlot(store, config, project, sessionID, "slot_t620", "Nunca usar eval no projeto restrito t620");
    endPending(store, config, project, sessionID, slotID);
    const worker = new Worker(store, config);
    await worker.tick();
    expect(llm.requests()).toBe(0);
    const notes = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE project_id = ?", [projectID])?.n ?? 0;
    expect(notes).toBeGreaterThanOrEqual(1);
  });

  test("T6.21 job legado com dono nulo é normalizado pelo slot; conflito de dono falha", async () => {
    const { store, config, project, sessionID, projectID } = setupStore("prj_t621", "ses_t621", "memd-t621-");
    const slotID = makeSlot(store, config, project, sessionID, "slot_t621", "Sempre rodar bun test t621");
    store.run("UPDATE slots SET end_hash = ? WHERE id = ?", ["rev_t621", slotID]);
    const ts = now();
    store.run(
      "INSERT INTO jobs(id, kind, project_id, session_id, payload, state, attempts, run_after, created_at, updated_at) VALUES(?, 'extract_turn', NULL, NULL, ?, 'pendente', 0, ?, ?, ?)",
      ["job_legacy_t621", JSON.stringify({ slotID, revision: "rev_t621" }), ts, ts, ts],
    );
    const summary = reconcileTurnPipeline(store, config, ts);
    expect(summary.jobsOwnershipDiverged).toBe(0);
    const normalized = store.get<{ project_id: string | null; session_id: string | null }>(
      "SELECT project_id, session_id FROM jobs WHERE id = 'job_legacy_t621'",
    );
    expect(normalized?.project_id).toBe(projectID);
    expect(normalized?.session_id).toBe(sessionID);

    const worker = new Worker(store, config);
    const tick = await worker.tick();
    expect(tick.processed).toBeGreaterThanOrEqual(1);
    expect(store.get<{ state: string }>("SELECT state FROM jobs WHERE id = 'job_legacy_t621'")?.state).toBe("concluido");
    const notes = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE project_id = ?", [projectID])?.n ?? 0;
    expect(notes).toBeGreaterThanOrEqual(1);

    const slot2 = makeSlot(store, config, project, sessionID, "slot_t621b", "texto conflito");
    store.run("UPDATE slots SET end_hash = ? WHERE id = ?", ["rev_t621c", slot2]);
    store.run(
      "INSERT INTO jobs(id, kind, project_id, session_id, payload, state, attempts, run_after, created_at, updated_at) VALUES(?, 'extract_turn', ?, NULL, ?, 'pendente', 0, ?, ?, ?)",
      ["job_conflict_t621", "prj_outro_t621", JSON.stringify({ slotID: slot2, revision: "rev_t621c" }), ts + 100, ts, ts],
    );
    const summary2 = reconcileTurnPipeline(store, config, ts + 200);
    expect(summary2.jobsOwnershipDiverged).toBeGreaterThanOrEqual(1);
    const conflict = store.get<{ state: string; last_error: string | null }>(
      "SELECT state, last_error FROM jobs WHERE id = 'job_conflict_t621'",
    );
    expect(conflict?.state).toBe("falhou");
    expect(conflict?.last_error).toBe("ownership_divergente");
  });

  test("T6.22 auditoria sanitizada: security.log sem token/capability nem conteúdo privado", async () => {
    const ctx = await setupHttp("memd-t622-");
    const projectA = ctx.project("prj_t622_a", "ses_t622_a");
    const oper = await ctx.issueFull(projectA.id, "ses_t622_a");
    const admin = await ctx.issueAdmin(projectA.id, "ses_t622_a", "notes_purge");
    const secretNote = "SEGREDO_NOTA_T622_abc";
    const secretTurn = "SEGREDO_TURNO_T622_def";
    const remember = await ctx.post(
      "/v1/remember",
      { project: projectA, sessionID: "ses_t622_a", text: secretNote },
      oper.capability,
    );
    expect(remember.status).toBe(200);
    const deniedRemember = await ctx.post("/v1/remember", {
      project: projectA,
      sessionID: "ses_t622_a",
      text: "SEGREDO_DENIED_T622_xyz",
    });
    expect(deniedRemember.status).toBe(403);
    const turn = await ctx.post(
      "/v1/turn/start",
      { project: projectA, sessionID: "ses_t622_a", text: secretTurn },
      oper.capability,
    );
    expect(turn.status).toBe(200);
    const deniedPurge = await ctx.post(
      "/v1/notes/purge",
      { projectID: projectA.id, noteIDs: ["note_x"], confirm: true },
      oper.capability,
    );
    expect(deniedPurge.status).toBe(403);
    const askAdmin = await ctx.post("/v1/capability/issue", {
      projectID: projectA.id,
      sessionID: "ses_t622_a",
      agent: "software-engineer",
      permissions: ["notes:purge"],
    });
    expect(askAdmin.status).toBe(403);

    const logPath = join(ctx.dir, "security.log");
    expect(existsSync(logPath)).toBe(true);
    const log = readFileSync(logPath, "utf8");
    const events = log
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const kinds = new Set(events.map((event) => event.kind));
    expect(kinds.has("capability_issued")).toBe(true);
    expect(kinds.has("capability_admin_issued")).toBe(true);
    expect(kinds.has("write_denied")).toBe(true);
    expect(kinds.has("capability_denied")).toBe(true);
    for (const event of events) {
      expect(event.token).toBeUndefined();
      expect(event.capability).toBeUndefined();
      expect(event.statement).toBeUndefined();
      expect(event.user_text).toBeUndefined();
    }
    expect(log).not.toContain(oper.capability);
    expect(log).not.toContain(admin.capability);
    expect(log).not.toContain(secretNote);
    expect(log).not.toContain(secretTurn);
    expect(log).not.toContain("SEGREDO_DENIED_T622_xyz");
  });

  test("T6.23 repetição de operação recusada permanece 403 sem mutação", async () => {
    const ctx = await setupHttp("memd-t623-");
    const projectA = ctx.project("prj_t623_a", "ses_t623_a");
    const oper = await ctx.issue(projectA.id, "ses_t623_a");
    const remember = await ctx.post(
      "/v1/remember",
      { project: projectA, sessionID: "ses_t623_a", text: "Sempre manter nota t623" },
      oper,
    );
    expect(remember.status).toBe(200);
    const noteID = (await jsonOf(remember)).note.id as string;
    const notesBefore = ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE project_id = ? AND valid = 1", [projectA.id])?.n ?? 0;
    for (let i = 0; i < 3; i++) {
      const denied = await ctx.post(
        "/v1/notes/purge",
        { projectID: projectA.id, noteIDs: [noteID], confirm: true },
        oper,
      );
      expect(denied.status).toBe(403);
      expect((await jsonOf(denied)).error).toBe("capability_permissao_negada");
    }
    const notesAfter = ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE project_id = ? AND valid = 1", [projectA.id])?.n ?? 0;
    expect(notesAfter).toBe(notesBefore);
    const ledgerAdmin = await ctx.issueAdmin(projectA.id, "ses_t623_a", "ledger_admin");
    for (let i = 0; i < 3; i++) {
      const denied = await ctx.post("/v1/backup", {}, ledgerAdmin.capability);
      expect(denied.status).toBe(403);
      expect((await jsonOf(denied)).error).toBe("capability_permissao_negada");
    }
    expect(existsSync(ctx.config.backupDir)).toBe(false);
  });

  test("T6.24 compartilhamento global autorizado continua preservado", async () => {
    const ctx = await setupHttp("memd-t624-");
    const projectA = ctx.project("prj_t624_a", "ses_t624_a");
    const projectB = ctx.project("prj_t624_b", "ses_t624_b");
    const oper = await ctx.issue(projectA.id, "ses_t624_a");
    const remember = await ctx.post(
      "/v1/remember",
      {
        project: projectA,
        sessionID: "ses_t624_a",
        text: "Sempre rodar bun test em todos os projetos globalmente",
        type: "decisao",
        scope: "global",
      },
      oper,
    );
    expect(remember.status).toBe(200);
    const note = (await jsonOf(remember)).note as { id: string; scope: string };
    expect(note.scope).toBe("global");
    const search = await ctx.post("/v1/search", { projectID: projectB.id, query: "bun test" });
    expect(search.status).toBe(200);
    const found = ((await jsonOf(search)).notes as Array<{ id: string }>).some((item) => item.id === note.id);
    expect(found).toBe(true);

    const promoted = promoteSpecialization(ctx.store, {
      projectID: projectA.id,
      noteID: note.id,
      role: "software-engineer",
      scope: "agente",
      reason: "t624",
      confirm: true,
    });
    expect(promoted.ok).toBe(true);
    expect(listSpecializations(ctx.store, { role: "software-engineer" }).some((item) => item.noteID === note.id)).toBe(true);
    const listed = await ctx.get("/v1/agent/specializations?role=software-engineer");
    expect(listed.status).toBe(200);
    const listedIds = ((await jsonOf(listed)).specializations as Array<{ noteID: string }>).map((item) => item.noteID);
    expect(listedIds).toContain(note.id);
  });

  test("T6.27 isolamento entre workspaces/sessões: inject/rag/slotContext/evidence não vazam", async () => {
    const ctx = await setupHttp("memd-t627-");
    const projectA = ctx.project("prj_t627_a", "ses_t627_ws1");
    const ws2 = join(ctx.dir, "ws2");
    ensureSession(ctx.store, { sessionID: "ses_t627_ws2", projectID: projectA.id, directory: ws2 });
    const ws1Row = ctx.store.get<{ workspace_id: string }>("SELECT workspace_id FROM sessions WHERE id = 'ses_t627_ws1'");
    const ws2Row = ctx.store.get<{ workspace_id: string }>("SELECT workspace_id FROM sessions WHERE id = 'ses_t627_ws2'");
    expect(ws1Row?.workspace_id).toBeTruthy();
    expect(ws2Row?.workspace_id).toBeTruthy();
    expect(ws1Row?.workspace_id).not.toBe(ws2Row?.workspace_id);

    const slot = makeSlot(ctx.store, ctx.config, projectA, "ses_t627_ws1", "slot_t627", "contexto workspace um");
    const inject = await ctx.post("/v1/inject", {
      project: projectA,
      sessionID: "ses_t627_ws2",
      slotID: slot,
      query: "x",
    });
    expect(inject.status).toBe(403);
    expect((await jsonOf(inject)).error).toBe("slot_ownership_mismatch");

    const cap2 = await ctx.issue(projectA.id, "ses_t627_ws2");
    const rag = await ctx.post(
      "/v1/rag/retrieve",
      { projectID: projectA.id, sessionID: "ses_t627_ws2", slotID: slot, query: "x" },
      cap2,
    );
    expect(rag.status).toBe(403);
    expect((await jsonOf(rag)).error).toBe("slot_ownership_mismatch");

    expect(slotContext(ctx.store, slot, { projectID: projectA.id, sessionID: "ses_t627_ws2" })).toBe("");
    expect(slotContext(ctx.store, slot, { projectID: projectA.id, sessionID: "ses_t627_ws1" })).toContain("contexto workspace um");

    const cap1 = await ctx.issue(projectA.id, "ses_t627_ws1");
    const evidence = await ctx.post(
      "/v1/evidence",
      { project: projectA, sessionID: "ses_t627_ws2", tool: "bash", status: "completed" },
      cap1,
    );
    expect(evidence.status).toBe(403);
    expect((await jsonOf(evidence)).error).toBe("capability_escopo_invalido");
  });

  test("T6.28 reinício real do plugin durante turno mantém mesma identidade (1 slot/1 revisão/1 job)", async () => {
    const dir = tempDir("memd-t628-");
    const dbPath = join(dir, "memoria.db");
    const initial = new Store(dbPath);
    initial.close();
    const fixture = resolve(import.meta.dir, "fixtures/plugin-restart-child.ts");
    const project = { id: "prj_t628", directory: join(dir, "projeto") };
    const sessionID = "ses_t628";
    const text = "Sempre rodar bun test no projeto reiniciado t628";
    const messages = [{ role: "user", id: "msg_restart_t628", content: [{ type: "text", text }] }];
    const storedAfterCompaction = [
      { type: "assistant", id: "msg_old_1", content: [{ type: "text", text: "contexto antigo" }] },
      { type: "assistant", id: "msg_old_2", content: [{ type: "text", text: "mais contexto" }] },
      { type: "user", id: "msg_restart_t628", content: [{ type: "text", text }], time: { created: 1234567890 } },
    ];
    const input1 = join(dir, "input1.json");
    const ready = join(dir, "ready.json");
    const output1 = join(dir, "output1.json");
    writeFileSync(input1, JSON.stringify({ sessionID, project, messages, text, readyPath: ready }));
    const child1 = Bun.spawn([process.execPath, fixture, dbPath, "start", input1, output1], {
      env: { ...process.env, BUN_BE_BUN: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const deadline = Date.now() + 15_000;
    while (!existsSync(ready) && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 20));
    }
    expect(existsSync(ready)).toBe(true);
    const readyData = JSON.parse(readFileSync(ready, "utf8")) as { messageID: string; slotID: string };
    expect(readyData.messageID).toBe("p_msg_restart_t628");
    process.kill(child1.pid, "SIGKILL");
    await child1.exited;

    const input2 = join(dir, "input2.json");
    const output2 = join(dir, "output2.json");
    writeFileSync(
      input2,
      JSON.stringify({ sessionID, project, stored: storedAfterCompaction, useStored: true, text, assistantText: "ok t628" }),
    );
    const finish = Bun.spawnSync([process.execPath, fixture, dbPath, "finish", input2, output2], {
      env: { ...process.env, BUN_BE_BUN: "1" },
    });
    expect(finish.exitCode).toBe(0);
    const finishData = JSON.parse(readFileSync(output2, "utf8")) as {
      messageID: string;
      result: { slotID: string; queued: boolean };
    };
    expect(finishData.messageID).toBe(readyData.messageID);
    expect(finishData.result.slotID).toBe(readyData.slotID);
    expect(finishData.result.queued).toBe(true);

    const config = baseConfig(dir);
    config.db = dbPath;
    const reopened = new Store(dbPath);
    cleanupFns.push(() => reopened.close());
    const slotCount = reopened.get<{ n: number }>("SELECT COUNT(*) AS n FROM slots WHERE id = ?", [readyData.slotID])?.n ?? 0;
    expect(slotCount).toBe(1);
    expect(reopened.get<{ n: number }>("SELECT COUNT(*) AS n FROM turn_revisions WHERE slot_id = ?", [readyData.slotID])?.n ?? 0).toBe(1);
    expect(reopened.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract_turn'")?.n ?? 0).toBe(1);
    const worker = new Worker(reopened, config);
    await worker.tick();
    expect(reopened.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE project_id = ?", [project.id])?.n ?? 0).toBe(1);
    expect(reopened.get<{ n: number }>("SELECT COUNT(*) AS n FROM turn_revisions WHERE slot_id = ?", [readyData.slotID])?.n ?? 0).toBe(1);
    expect(readFileSync(output1, "utf8")).toContain(readyData.slotID);
  });

  test("T6.29 reconciliação repetida não infla revisionsInconsistent", () => {
    const { store, config, project, sessionID, projectID } = setupStore("prj_t629", "ses_t629", "memd-t629-");
    const slotID = makeSlot(store, config, project, sessionID, "slot_t629", "texto t629");
    store.run("UPDATE slots SET end_hash = ? WHERE id = ?", ["rev_t629", slotID]);
    store.run(
      `INSERT INTO turn_revisions(id, slot_id, project_id, session_id, revision, revision_seq, effects_applied, job_id, created_at)
       VALUES('trv_real_t629', ?, ?, ?, 'rev_t629', 1, 1, NULL, ?)`,
      [slotID, projectID, sessionID, now()],
    );
    store.run(
      `INSERT INTO turn_revisions(id, slot_id, project_id, session_id, revision, revision_seq, effects_applied, job_id, created_at)
       VALUES('trv_orphan_t629', 'slot_missing_t629', ?, ?, 'rev_orph', 1, 1, NULL, ?)`,
      [projectID, sessionID, now()],
    );
    const t0 = now();
    const s1 = reconcileTurnPipeline(store, config, t0);
    const s2 = reconcileTurnPipeline(store, config, t0 + 100);
    const s3 = reconcileTurnPipeline(store, config, t0 + 200);
    expect(s1.revisionsInconsistent).toBe(1);
    expect(s2.revisionsInconsistent).toBe(1);
    expect(s3.revisionsInconsistent).toBe(1);
    expect(s2.revisionsWithoutJob).toBe(0);
    expect(s3.revisionsWithoutJob).toBe(0);
    const diagnostics = pipelineDiagnostics(store, config);
    expect(diagnostics.revisionsInconsistent).toBe(1);
    const metrics = store.metaJson<Record<string, number>>("pipeline_metrics", {});
    expect(metrics.revisionsInconsistent).toBe(1);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract_turn'")?.n ?? 0).toBe(1);
  });

  test("T6.30 model_calls grava job_id/revision/slot/project correlacionados ao job", async () => {
    const { dir, store, config, project, sessionID, projectID } = setupStore("prj_t630", "ses_t630", "memd-t630-");
    setupFakeLlm(config, dir, () => okLlmResponse());
    const slotID = makeSlot(store, config, project, sessionID, "slot_t630", "texto sem padrao deterministico t630");
    const ended = endPending(store, config, project, sessionID, slotID);
    const jobID = ended.jobID ?? "";
    const slot = store.get<{ end_hash: string }>("SELECT end_hash FROM slots WHERE id = ?", [slotID]);
    const worker = new Worker(store, config);
    const tick = await worker.tick();
    expect(tick.processed).toBeGreaterThanOrEqual(1);
    expect(store.get<{ state: string }>("SELECT state FROM jobs WHERE id = ?", [jobID])?.state).toBe("concluido");
    const call = store.get<{
      job_id: string | null;
      revision: string | null;
      slot_id: string | null;
      project_id: string | null;
      applied: number;
      finish: string;
    }>(
      "SELECT job_id, revision, slot_id, project_id, applied, finish FROM model_calls WHERE source = 'extract_turn' ORDER BY rowid DESC LIMIT 1",
    );
    expect(call?.job_id).toBe(jobID);
    expect(call?.revision).toBe(slot?.end_hash);
    expect(call?.slot_id).toBe(slotID);
    expect(call?.project_id).toBe(projectID);
    expect(call?.applied).toBe(1);
    expect(call?.finish).toBe("ok");
  });

  test("T6.31 retarget de job durante backoff preserva run_after futuro e processa revisão nova depois", async () => {
    const { store, config, project, sessionID } = setupStore("prj_t631", "ses_t631", "memd-t631-");
    const slotID = makeSlot(store, config, project, sessionID, "slot_t631", "Sempre rodar bun test t631");
    const first = endPending(store, config, project, sessionID, slotID);
    const jobID = first.jobID ?? "";
    const future = now() + 600_000;
    store.run("UPDATE jobs SET run_after = ? WHERE id = ?", [future, jobID]);
    const second = endPending(store, config, project, sessionID, slotID, { assistantText: "resposta revisada t631" });
    expect(second.queued).toBe(true);
    const job = store.get<{ run_after: number; payload: string; dedupe_key: string | null }>(
      "SELECT run_after, payload, dedupe_key FROM jobs WHERE id = ?",
      [jobID],
    );
    expect(job?.run_after).toBe(future);
    const newRevision = (JSON.parse(job?.payload ?? "{}") as { revision?: string }).revision;
    const slot = store.get<{ end_hash: string }>("SELECT end_hash FROM slots WHERE id = ?", [slotID]);
    expect(newRevision).toBe(slot?.end_hash);
    expect(job?.dedupe_key).toBe(`extract_turn:${slotID}:${slot?.end_hash}`);
    const worker = new Worker(store, config);
    const tickBefore = await worker.tick();
    expect(tickBefore.processed).toBe(0);
    expect(store.get<{ state: string }>("SELECT state FROM jobs WHERE id = ?", [jobID])?.state).toBe("pendente");
    store.run("UPDATE jobs SET run_after = ? WHERE id = ?", [now() - 1, jobID]);
    const tickAfter = await worker.tick();
    expect(tickAfter.processed).toBeGreaterThanOrEqual(1);
    expect(store.get<{ state: string }>("SELECT state FROM jobs WHERE id = ?", [jobID])?.state).toBe("concluido");
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM turn_revisions WHERE slot_id = ?", [slotID])?.n ?? 0).toBe(2);
  });

  test("T6.32 resposta inválida do LLM com usage: applied=0/invalid/resposta_invalida e fallback determinístico", async () => {
    const { dir, store, config, project, sessionID, projectID } = setupStore("prj_t632", "ses_t632", "memd-t632-");
    setupFakeLlm(config, dir, () =>
      Response.json({
        choices: [{ message: { content: "isto nao e json t632" } }],
        usage: { prompt_tokens: 7, completion_tokens: 3, cost: 0.001 },
      }),
    );
    const slotID = makeSlot(store, config, project, sessionID, "slot_t632", "Sempre rodar bun test resposta invalida t632");
    const ended = endPending(store, config, project, sessionID, slotID);
    const jobID = ended.jobID ?? "";
    const worker = new Worker(store, config);
    await worker.tick();
    const call = store.get<{
      applied: number;
      finish: string;
      discard_reason: string | null;
      input_tokens: number;
      output_tokens: number;
      job_id: string | null;
    }>(
      "SELECT applied, finish, discard_reason, input_tokens, output_tokens, job_id FROM model_calls WHERE source = 'extract_turn' ORDER BY rowid DESC LIMIT 1",
    );
    expect(call?.applied).toBe(0);
    expect(call?.finish).toBe("invalid");
    expect(call?.discard_reason).toBe("resposta_invalida");
    expect(call?.input_tokens).toBe(7);
    expect(call?.output_tokens).toBe(3);
    expect(call?.job_id).toBe(jobID);
    const notes = store.all<{ statement: string; source: string }>("SELECT statement, source FROM notes WHERE project_id = ?", [projectID]);
    expect(notes.length).toBeGreaterThanOrEqual(1);
    expect(notes[0]?.source).toBe("deterministico");
    expect(auxUsageToday(store, config).tokens).toBeGreaterThanOrEqual(10);
  });

  test("T6.33 erro de provedor/rede registra model_calls finish=error com tokens 0 e sem crédito", async () => {
    const { dir, store, config, project, sessionID, projectID } = setupStore("prj_t633", "ses_t633", "memd-t633-");
    const llm = setupFakeLlm(config, dir, () =>
      Response.json({ error: { message: "erro_provider_t633" } }, { status: 500 }),
    );
    const slot1 = makeSlot(store, config, project, sessionID, "slot_t633_a", "Sempre rodar bun test erro provider t633");
    const end1 = endPending(store, config, project, sessionID, slot1);
    expect(end1.queued).toBe(true);
    const rev1 = store.get<{ end_hash: string }>("SELECT end_hash FROM slots WHERE id = ?", [slot1])?.end_hash;
    await extractTurn(store, config, slot1, rev1, { projectID: project.id, sessionID });
    const providerCall = store.get<{
      applied: number;
      finish: string;
      discard_reason: string | null;
      input_tokens: number;
      output_tokens: number;
      cost_usd: number;
    }>(
      "SELECT applied, finish, discard_reason, input_tokens, output_tokens, cost_usd FROM model_calls WHERE source = 'extract_turn' AND finish = 'error' ORDER BY rowid DESC LIMIT 1",
    );
    expect(providerCall?.applied).toBe(0);
    expect(providerCall?.finish).toBe("error");
    expect(providerCall?.discard_reason).toBe("erro_provider");
    expect(providerCall?.input_tokens).toBe(0);
    expect(providerCall?.output_tokens).toBe(0);
    expect(providerCall?.cost_usd).toBe(0);
    expect(llm.requests()).toBe(1);

    const dead = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") });
    const deadPort = dead.port;
    dead.stop(true);
    config.llm.apiBase = `http://127.0.0.1:${deadPort}`;
    const slot2 = makeSlot(store, config, project, sessionID, "slot_t633_b", "Sempre rodar bun test erro rede t633");
    const end2 = endPending(store, config, project, sessionID, slot2);
    expect(end2.queued).toBe(true);
    const rev2 = store.get<{ end_hash: string }>("SELECT end_hash FROM slots WHERE id = ?", [slot2])?.end_hash;
    await extractTurn(store, config, slot2, rev2, { projectID: project.id, sessionID });
    const networkCall = store.get<{
      applied: number;
      finish: string;
      discard_reason: string | null;
      input_tokens: number;
      output_tokens: number;
    }>(
      "SELECT applied, finish, discard_reason, input_tokens, output_tokens FROM model_calls WHERE source = 'extract_turn' AND finish = 'error' ORDER BY rowid DESC LIMIT 1",
    );
    expect(networkCall?.applied).toBe(0);
    expect(networkCall?.finish).toBe("error");
    expect(networkCall?.discard_reason).toBe("erro_rede");
    expect(networkCall?.input_tokens).toBe(0);
    expect(networkCall?.output_tokens).toBe(0);
    const notes = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE project_id = ? AND source = 'deterministico'", [projectID])?.n ?? 0;
    expect(notes).toBeGreaterThanOrEqual(1);
  });

  test("T6.34 capability legada com permissões admin é rebaixada a operacional sem apagar", async () => {
    const dir = tempDir("memd-t634-");
    const dbPath = join(dir, "legacy.db");
    const legacyToken = "cap_legacy_t634_abcdef0123456789";
    const tokenHash = createHash("sha256").update(legacyToken, "utf8").digest("hex");
    const raw = new Database(dbPath);
    raw.exec(`CREATE TABLE capabilities (
      token_hash TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      permissions_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );`);
    raw
      .query(
        "INSERT INTO capabilities(token_hash, session_id, project_id, agent, permissions_json, created_at, expires_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        tokenHash,
        "ses_t634",
        "prj_t634",
        "software-engineer",
        JSON.stringify(["memory:write", "evidence:append", "backup:create", "ledger:admin", "notes:purge"]),
        now(),
        now() + 3_600_000,
      );
    raw.close();

    const config = baseConfig(dir);
    config.db = dbPath;
    const store = new Store(dbPath);
    cleanupFns.push(() => store.close());
    const columns = store.all<{ name: string }>("PRAGMA table_info(capabilities)").map((col) => col.name);
    expect(columns).toContain("capability_id");
    expect(columns).toContain("kind");
    expect(columns).toContain("purpose");
    expect(columns).toContain("revoked_at");
    const row = store.get<{ kind: string; permissions_json: string; revoked_at: number | null }>(
      "SELECT kind, permissions_json, revoked_at FROM capabilities WHERE token_hash = ?",
      [tokenHash],
    );
    expect(row?.kind).toBe("operational");
    expect(JSON.parse(row?.permissions_json ?? "[]")).toEqual(["memory:write", "evidence:append"]);
    expect(row?.revoked_at).toBeNull();
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM capabilities")?.n ?? 0).toBe(1);

    const server = createApi({ store, config });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    cleanupFns.push(() => new Promise<void>((done) => server.close(() => done())));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    const token = readFileSync(config.tokenFile, "utf8").trim();
    const post = (path: string, body: unknown, cap?: string) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          ...(cap ? { "x-memd-capability": cap, "x-memd-agent": "software-engineer" } : {}),
        },
        body: JSON.stringify(body),
      });
    const project = { id: "prj_t634", directory: join(dir, "prj_t634") };
    const remember = await post(
      "/v1/remember",
      { project, sessionID: "ses_t634", text: "Sempre manter operacional legado t634" },
      legacyToken,
    );
    expect(remember.status).toBe(200);
    const purge = await post(
      "/v1/notes/purge",
      { projectID: project.id, noteIDs: ["note_x"], confirm: true },
      legacyToken,
    );
    expect(purge.status).toBe(403);
    expect(((await purge.json()) as { error?: string }).error).toBe("capability_permissao_negada");
  });

  test("T6 extras — IDs de recurso de outro projeto são recusados sem vazamento", async () => {
    const ctx = await setupHttp("memd-t6-extra-");
    const projectA = ctx.project("prj_t6x_a", "ses_t6x_a");
    const projectB = ctx.project("prj_t6x_b", "ses_t6x_b");
    const capA = await ctx.issue(projectA.id, "ses_t6x_a");
    const capB = await ctx.issue(projectB.id, "ses_t6x_b");
    const missionB = createMission(ctx.store, {
      projectID: projectB.id,
      sessionID: "ses_t6x_b",
      role: "software-engineer",
      problem: "missao secreta B t6x",
    });
    createCoordination(ctx.store, { projectID: projectB.id, missionID: missionB.id as string, operationID: "op_t6x_b" });
    const coordB =
      ctx.store.get<{ id: string }>("SELECT id FROM cognitive_coordinations WHERE mission_id = ?", [missionB.id])?.id ?? "";
    const taskB = addTask(ctx.store, {
      coordinationID: coordB,
      projectID: projectB.id,
      title: "tarefa secreta B t6x",
      operationID: "op_task_b",
    });
    const missionA = createMission(ctx.store, {
      projectID: projectA.id,
      sessionID: "ses_t6x_a",
      role: "software-engineer",
      problem: "missao A t6x",
    });
    createCoordination(ctx.store, { projectID: projectA.id, missionID: missionA.id as string, operationID: "op_t6x_a" });
    const coordA =
      ctx.store.get<{ id: string }>("SELECT id FROM cognitive_coordinations WHERE mission_id = ?", [missionA.id])?.id ?? "";

    const stateRes = await ctx.get(
      `/v1/cognition/state?missionID=${encodeURIComponent(missionB.id as string)}&projectID=${encodeURIComponent(projectA.id)}`,
    );
    expect(stateRes.status).toBe(404);
    expect(JSON.stringify(await jsonOf(stateRes))).not.toContain("missao secreta B");

    const coordRes = await ctx.get(
      `/v1/cognition/coordination?coordinationID=${encodeURIComponent(coordB)}&projectID=${encodeURIComponent(projectA.id)}`,
    );
    expect(coordRes.status).toBe(404);

    const upsRes = await ctx.get(
      `/v1/cognition/ups?missionID=${encodeURIComponent(missionA.id as string)}&projectID=${encodeURIComponent(projectA.id)}&coordinationID=${encodeURIComponent(coordA)}&taskID=${encodeURIComponent(taskB.id)}`,
    );
    expect(upsRes.status).toBe(404);
    expect(JSON.stringify(await jsonOf(upsRes))).not.toContain("tarefa secreta B");

    const lease = await ctx.post(
      "/v1/cognition/lease",
      { projectID: projectA.id, sessionID: "ses_t6x_a", missionID: missionB.id },
      capA,
    );
    expect(lease.status).toBe(404);

    const planB = createPlan(ctx.store, {
      projectID: projectB.id,
      title: "Plano secreto B t6x",
      steps: [{ title: "etapa secreta B t6x" }],
    });
    const stepB = planB?.steps[0]?.id ?? "";
    const planGet = await ctx.get(
      `/v1/plans?projectID=${encodeURIComponent(projectA.id)}&planID=${encodeURIComponent(planB?.id as string)}`,
    );
    expect(planGet.status).toBe(404);
    expect(JSON.stringify(await jsonOf(planGet))).not.toContain("Plano secreto B");

    const verify = await ctx.post(
      "/v1/plans/verify",
      { projectID: projectA.id, planID: planB?.id, stepID: stepB },
      capA,
    );
    expect(verify.status).toBe(404);

    const ts = now();
    ctx.store.run(
      "INSERT INTO episodes(id, project_id, session_id, goal, outcome, state, started_at, ended_at, created_at) VALUES('ep_t6x_b', ?, 'ses_t6x_b', 'gol secreto B t6x', '', 'fechado', ?, ?, ?)",
      [projectB.id, ts, ts, ts],
    );
    const apply = await ctx.post(
      "/v1/episodes/apply",
      { projectID: projectA.id, episodeID: "ep_t6x_b", lesson: "licao" },
      capA,
    );
    expect(apply.status).toBe(403);
    expect((await jsonOf(apply)).error).toBe("capability_escopo_invalido");

    ctx.store.run(
      "INSERT INTO agent_strategies(id, project_id, role, scope, title, created_at, updated_at) VALUES('stg_t6x_b', ?, 'builder', 'projeto', 'estrategia secreta B t6x', ?, ?)",
      [projectB.id, ts, ts],
    );
    const retire = await ctx.post(
      "/v1/strategies/retire",
      { projectID: projectA.id, strategyID: "stg_t6x_b" },
      capA,
    );
    expect(retire.status).toBe(403);
    expect((await jsonOf(retire)).error).toBe("capability_escopo_invalido");

    ctx.store.run(
      "INSERT INTO checklist(id, project_id, trigger, instruction, status, created_at, updated_at) VALUES('chk_t6x_b', ?, 'gatilho secreto B t6x', 'instrucao secreta B t6x', 'candidata', ?, ?)",
      [projectB.id, ts, ts],
    );
    const approve = await ctx.post("/v1/checklist/approve", { projectID: projectA.id, id: "chk_t6x_b" }, capA);
    expect(approve.status).toBe(403);
    expect((await jsonOf(approve)).error).toBe("capability_escopo_invalido");

    const wsB = ctx.store.get<{ workspace_id: string }>("SELECT workspace_id FROM sessions WHERE id = 'ses_t6x_b'")?.workspace_id ?? "";
    const evidence = await ctx.post(
      "/v1/evidence",
      { project: projectA, sessionID: "ses_t6x_a", workspaceID: wsB, tool: "bash", status: "completed" },
      capA,
    );
    expect(evidence.status).toBe(403);
    expect((await jsonOf(evidence)).error).toBe("capability_escopo_invalido");

    const rememberB = await ctx.post(
      "/v1/remember",
      { project: projectB, sessionID: "ses_t6x_b", text: "SEGREDO_NOTA_B_T6X_xyz" },
      capB,
    );
    expect(rememberB.status).toBe(200);
    const searchA = await ctx.post("/v1/search", { projectID: projectA.id, query: "SEGREDO_NOTA_B_T6X_xyz" });
    expect(searchA.status).toBe(200);
    expect(JSON.stringify(await jsonOf(searchA))).not.toContain("SEGREDO_NOTA_B_T6X_xyz");
  });

  test("T6.35 medição real do bloqueio síncrono do turno com lock de escrita", async () => {
    const dir = tempDir("memd-t635-");
    const config = baseConfig(dir);
    const store = openStore(config);
    const project = { id: "prj_t635", directory: join(dir, "prj_t635") };
    ensureProject(store, { id: project.id, directory: project.directory });
    const sessionID = "ses_t635";
    ensureSession(store, { sessionID, projectID: project.id, directory: project.directory });

    const baseSlot = makeSlot(store, config, project, sessionID, "slot_t635_base", "texto baseline t635");
    const tBase0 = performance.now();
    endPending(store, config, project, sessionID, baseSlot);
    const baselineMs = performance.now() - tBase0;

    const holdMs = Number(process.env.MEMD_T6_LOCK_HOLD_MS ?? 80) || 80;
    const slotID = makeSlot(store, config, project, sessionID, "slot_t635_locked", "texto lock t635");
    const ready = join(dir, "lock-ready");
    const fixture = resolve(import.meta.dir, "fixtures/lock-holder-child.ts");
    const holder = Bun.spawn([process.execPath, fixture, config.db, String(holdMs), ready], {
      env: { ...process.env, BUN_BE_BUN: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const deadline = Date.now() + 10_000;
    while (!existsSync(ready) && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 10));
    }
    expect(existsSync(ready)).toBe(true);
    let lockedError = "";
    const t0 = performance.now();
    try {
      endPending(store, config, project, sessionID, slotID);
    } catch (error) {
      lockedError = error instanceof Error ? error.message : String(error);
    }
    const lockedMs = performance.now() - t0;
    await holder.exited;
    console.log(
      `T6.35 medida bloqueio síncrono: hold=${holdMs}ms baseline=${baselineMs.toFixed(1)}ms bloqueado=${lockedMs.toFixed(1)}ms outcome=${lockedError ? `erro:${lockedError.slice(0, 80)}` : "ok"}`,
    );
    if (!lockedError) expect(lockedMs).toBeGreaterThanOrEqual(holdMs * 0.5);
    expect(lockedMs).toBeLessThan(holdMs + 6000);
    expect(baselineMs).toBeLessThan(1000);
  });
});
