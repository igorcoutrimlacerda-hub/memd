import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultConfig, type Config } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { createApi } from "../src/http.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import {
  cancelAdminConfirmation,
  consumeAdminConfirmation,
  createAdminConfirmation,
  getAdminConfirmation,
  issueAdminCapability,
  issueWriteCapability,
} from "../src/auth.ts";
import { startTurn, endTurn } from "../src/core/turn.ts";
import { Worker, recoverInterruptedJobs } from "../src/jobs.ts";
import { reconcileTurnPipeline, pipelineDiagnostics } from "../src/core/reconcile.ts";
import { extractTurn } from "../src/extraction.ts";
import { createMission } from "../src/cognition/cos.ts";
import { addTask, createCoordination } from "../src/cognition/coordination.ts";
import { verifyCognitiveEventChain } from "../src/cognition/events.ts";
import { now } from "../src/util.ts";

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

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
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

function setupStore(projectID = "prj_e61", sessionID = "ses_e61") {
  const dir = tempDir("memd-e61-");
  const config = baseConfig(dir);
  const store = new Store(config.db);
  cleanups.push(() => store.close());
  const directory = join(dir, projectID);
  ensureProject(store, { id: projectID, directory });
  ensureSession(store, { sessionID, projectID, directory });
  return { dir, config, store, projectID, sessionID, project: { id: projectID, directory } };
}

async function setupHttp(prefix = "memd-e61-http-") {
  const dir = tempDir(prefix);
  const config = baseConfig(dir);
  const store = new Store(config.db);
  cleanups.push(() => store.close());
  const server = createApi({ store, config });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanups.push(() => new Promise<void>((done) => server.close(() => done())));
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
  const get = (path: string) =>
    fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
  const addProject = (id: string, sessionID: string) => {
    const directory = join(dir, id);
    ensureProject(store, { id, directory });
    ensureSession(store, { sessionID, projectID: id, directory });
    return { id, directory };
  };
  const issueOperational = async (projectID: string, sessionID: string) => {
    const response = await post("/v1/capability/issue", { projectID, sessionID, agent: "software-engineer" });
    expect(response.status).toBe(200);
    return ((await response.json()) as { capability: string }).capability;
  };
  const issueAdminHttp = async (
    projectID: string,
    sessionID: string,
    purpose: "notes_purge" | "backup_create" | "ledger_admin",
    operation: string,
    resources: string[],
  ) => {
    const confirmation = createAdminConfirmation({
      store,
      projectID,
      sessionID,
      purpose,
      operation,
      resources,
    });
    expect(confirmation.ok).toBe(true);
    if (!confirmation.ok) throw new Error(confirmation.error);
    const response = await post("/v1/capability/admin", {
      projectID,
      sessionID,
      agent: "software-engineer",
      purpose,
      confirmationID: confirmation.confirmation.id,
      operation,
      resources,
    });
    expect(response.status).toBe(200);
    return {
      capability: ((await response.json()) as { capability: string }).capability,
      confirmationID: confirmation.confirmation.id,
    };
  };
  return { dir, config, store, base, token, post, get, addProject, issueOperational, issueAdminHttp };
}

async function readJson(response: Response): Promise<Record<string, any>> {
  return (await response.json()) as Record<string, any>;
}

function setupFakeLlm(config: Config, handler: (req: Request) => Response | Promise<Response>, keyEnv = "MEMD_E61_KEY") {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  cleanups.push(() => {
    server.stop(true);
  });
  process.env[keyEnv] = "fake-key";
  cleanups.push(() => {
    delete process.env[keyEnv];
  });
  config.llm = {
    ...config.llm,
    enabled: true,
    provider: "deepseek",
    apiBase: `http://127.0.0.1:${server.port}`,
    apiKeyEnv: keyEnv,
    modelID: "fake",
    skipTrivialTurns: false,
    maxAuxCallsPerDay: 100,
    maxAuxTokensPerDay: 1_000_000,
    timeoutMs: 5000,
  };
  return server;
}

describe("E6.1 — consolidação de segurança", () => {
  test("confirm:true isolado não emite admin; confirmação vinculada válida emite", async () => {
    const ctx = await setupHttp("memd-e61-conf-");
    const project = ctx.addProject("prj_e61_conf", "ses_e61_conf");
    const before = ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM capabilities")?.n ?? 0;
    const denied = await ctx.post("/v1/capability/admin", {
      projectID: project.id,
      sessionID: "ses_e61_conf",
      agent: "software-engineer",
      purpose: "notes_purge",
      confirm: true,
    });
    expect(denied.status).toBe(403);
    expect((await readJson(denied)).error).toBe("confirmacao_administrativa_obrigatoria");
    expect(ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM capabilities")?.n ?? 0).toBe(before);

    const confirmation = createAdminConfirmation({
      store: ctx.store,
      projectID: project.id,
      sessionID: "ses_e61_conf",
      purpose: "notes_purge",
      operation: "notes:purge",
      resources: ["note_a"],
    });
    expect(confirmation.ok).toBe(true);
    if (!confirmation.ok) return;
    const issued = await ctx.post("/v1/capability/admin", {
      projectID: project.id,
      sessionID: "ses_e61_conf",
      agent: "software-engineer",
      purpose: "notes_purge",
      confirmationID: confirmation.confirmation.id,
      operation: "notes:purge",
      resources: ["note_a"],
    });
    expect(issued.status).toBe(200);
    const body = await readJson(issued);
    expect(body.kind).toBe("admin");
    expect(body.operation).toBe("notes:purge");
    expect(body.resources).toEqual(["note_a"]);
    expect(body.confirmationID).toBe(confirmation.confirmation.id);
  });

  test("confirmação vinculada: divergência de campo/TTL/cancelamento/operação negam emissão", () => {
    const { store, projectID, sessionID } = setupStore("prj_e61_bind", "ses_e61_bind");
    const base = {
      projectID,
      sessionID,
      purpose: "notes_purge" as const,
      operation: "notes:purge",
      resources: ["note_a", "note_b"],
      ttlMs: 60_000,
    };
    const created = createAdminConfirmation({ store, ...base });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const confirmationID = created.confirmation.id;
    const issue = (patch: Record<string, unknown>) =>
      issueAdminCapability({
        projectID,
        sessionID,
        agent: "software-engineer",
        purpose: "notes_purge",
        confirmationID,
        operation: "notes:purge",
        resources: ["note_b", "note_a"],
        store,
        ...patch,
      });
    expect(issue({}).ok).toBe(true);
    expect(issue({ projectID: "outro" }).ok).toBe(false);
    expect(issue({ sessionID: "outra" }).ok).toBe(false);
    expect(issue({ purpose: "backup_create", operation: "backup:create", resources: [] }).ok).toBe(false);
    expect(issue({ operation: "ledger:commit", resources: [] }).ok).toBe(false);
    expect(issue({ resources: ["note_a"] }).ok).toBe(false);

    const expired = createAdminConfirmation({ store, ...base });
    expect(expired.ok).toBe(true);
    if (!expired.ok) return;
    store.run("UPDATE admin_confirmations SET expires_at = 0 WHERE id = ?", [expired.confirmation.id]);
    const expiredIssue = issueAdminCapability({
      projectID,
      sessionID,
      agent: "software-engineer",
      purpose: "notes_purge",
      confirmationID: expired.confirmation.id,
      operation: "notes:purge",
      resources: ["note_a", "note_b"],
      store,
    });
    expect(expiredIssue.ok).toBe(false);
    if (!expiredIssue.ok) expect(expiredIssue.error).toBe("confirmacao_expirada");

    const cancelled = createAdminConfirmation({ store, ...base });
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    const cancel = cancelAdminConfirmation(store, { confirmationID: cancelled.confirmation.id });
    expect(cancel).toEqual({ ok: true, cancelled: 1 });
    const cancelIssue = issueAdminCapability({
      projectID,
      sessionID,
      agent: "software-engineer",
      purpose: "notes_purge",
      confirmationID: cancelled.confirmation.id,
      operation: "notes:purge",
      resources: ["note_a", "note_b"],
      store,
    });
    expect(cancelIssue.ok).toBe(false);
    if (!cancelIssue.ok) expect(cancelIssue.error).toBe("confirmacao_cancelada");
  });

  test("uso único em purge: repetição negada sem mutação; falha reverte consumo (rollback)", async () => {
    const ctx = await setupHttp("memd-e61-single-");
    const project = ctx.addProject("prj_e61_single", "ses_e61_single");
    const oper = await ctx.issueOperational(project.id, "ses_e61_single");
    const remember = await ctx.post(
      "/v1/remember",
      { project, sessionID: "ses_e61_single", text: "Sempre manter nota single t e61" },
      oper,
    );
    expect(remember.status).toBe(200);
    const noteID = (await readJson(remember)).note.id as string;
    const admin = await ctx.issueAdminHttp(
      project.id,
      "ses_e61_single",
      "notes_purge",
      "notes:purge",
      [noteID],
    );
    const first = await ctx.post(
      "/v1/notes/purge",
      { projectID: project.id, noteIDs: [noteID], confirm: true },
      admin.capability,
    );
    expect(first.status).toBe(200);
    const second = await ctx.post(
      "/v1/notes/purge",
      { projectID: project.id, noteIDs: [noteID], confirm: true },
      admin.capability,
    );
    expect(second.status).toBe(403);
    expect((await readJson(second)).error).toBe("confirmacao_utilizada");
    expect(getAdminConfirmation(ctx.store, admin.confirmationID)?.usedAt).toBeGreaterThan(0);

    // Rollback: trigger aborta DELETE da nota; consumo e mutações devem ser revertidos.
    const remember2 = await ctx.post(
      "/v1/remember",
      { project, sessionID: "ses_e61_single", text: "Sempre manter nota rollback t e61" },
      oper,
    );
    const note2 = (await readJson(remember2)).note.id as string;
    const admin2 = await ctx.issueAdminHttp(
      project.id,
      "ses_e61_single",
      "notes_purge",
      "notes:purge",
      [note2],
    );
    ctx.store.run(
      "CREATE TRIGGER falha_purge_e61 BEFORE DELETE ON notes BEGIN SELECT RAISE(ABORT, 'falha_forcada_e61'); END",
    );
    const failed = await ctx.post(
      "/v1/notes/purge",
      { projectID: project.id, noteIDs: [note2], confirm: true },
      admin2.capability,
    );
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect(getAdminConfirmation(ctx.store, admin2.confirmationID)?.usedAt).toBeNull();
    expect(ctx.store.get("SELECT 1 AS n FROM notes WHERE id = ?", [note2])).toBeDefined();
    ctx.store.run("DROP TRIGGER falha_purge_e61");
    const retry = await ctx.post(
      "/v1/notes/purge",
      { projectID: project.id, noteIDs: [note2], confirm: true },
      admin2.capability,
    );
    expect(retry.status).toBe(200);
    expect(ctx.store.get("SELECT 1 AS n FROM notes WHERE id = ?", [note2])).toBeUndefined();

    // Recursos divergentes do corpo são negados sem mutação.
    const remember3 = await ctx.post(
      "/v1/remember",
      { project, sessionID: "ses_e61_single", text: "Sempre manter nota mismatch t e61" },
      oper,
    );
    const note3 = (await readJson(remember3)).note.id as string;
    const admin3 = await ctx.issueAdminHttp(
      project.id,
      "ses_e61_single",
      "notes_purge",
      "notes:purge",
      [note3],
    );
    const mismatch = await ctx.post(
      "/v1/notes/purge",
      { projectID: project.id, noteIDs: ["note_outra"], confirm: true },
      admin3.capability,
    );
    expect(mismatch.status).toBe(403);
    expect(ctx.store.get("SELECT 1 AS n FROM notes WHERE id = ?", [note3])).toBeDefined();
  });

  test("restore/consumo single-use e operação divergente; cancelamento via HTTP revoga", async () => {
    const { store, projectID, sessionID } = setupStore("prj_e61_rest", "ses_e61_rest");
    const created = createAdminConfirmation({
      store,
      projectID,
      sessionID,
      purpose: "ledger_admin",
      operation: "ledger:restore",
      resources: ["deadbeef", "note", "note_1"],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const id = created.confirmation.id;
    const wrongResources = consumeAdminConfirmation(store, {
      confirmationID: id,
      projectID,
      sessionID,
      purpose: "ledger_admin",
      operation: "ledger:restore",
      resources: ["deadbeef", "note", "note_2"],
      capabilityID: "cap_x",
    });
    expect(wrongResources.ok).toBe(false);
    const first = consumeAdminConfirmation(store, {
      confirmationID: id,
      projectID,
      sessionID,
      purpose: "ledger_admin",
      operation: "ledger:restore",
      resources: ["deadbeef", "note", "note_1"],
      capabilityID: "cap_x",
    });
    expect(first.ok).toBe(true);
    const second = consumeAdminConfirmation(store, {
      confirmationID: id,
      projectID,
      sessionID,
      purpose: "ledger_admin",
      operation: "ledger:restore",
      resources: ["deadbeef", "note", "note_1"],
      capabilityID: "cap_x",
    });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error).toBe("confirmacao_utilizada");

    const other = createAdminConfirmation({
      store,
      projectID,
      sessionID,
      purpose: "notes_purge",
      operation: "notes:purge",
      resources: ["note_a"],
    });
    expect(other.ok).toBe(true);
    if (!other.ok) return;
    const cross = consumeAdminConfirmation(store, {
      confirmationID: other.confirmation.id,
      projectID,
      sessionID,
      purpose: "ledger_admin",
      operation: "ledger:restore",
      resources: [],
    });
    expect(cross.ok).toBe(false);

    const ctx = await setupHttp("memd-e61-cancel-");
    const project = ctx.addProject("prj_e61_cancel", "ses_e61_cancel");
    const toCancel = createAdminConfirmation({
      store: ctx.store,
      projectID: project.id,
      sessionID: "ses_e61_cancel",
      purpose: "notes_purge",
      operation: "notes:purge",
      resources: ["note_a"],
    });
    expect(toCancel.ok).toBe(true);
    if (!toCancel.ok) return;
    const revoke = await ctx.post("/v1/capability/confirmation/revoke", {
      confirmationID: toCancel.confirmation.id,
    });
    expect(revoke.status).toBe(200);
    expect(getAdminConfirmation(ctx.store, toCancel.confirmation.id)?.cancelledAt).toBeGreaterThan(0);
  });

  test("CLI confirm-admin recusa sem TTY e não cria confirmação", () => {
    const dir = tempDir("memd-e61-cli-");
    const memdHome = join(dir, "memd");
    const result = Bun.spawnSync(
      [
        process.execPath,
        resolve(import.meta.dir, "../src/main.ts"),
        "confirm-admin",
        "--project",
        "prj_cli",
        "--session",
        "ses_cli",
        "--purpose",
        "notes_purge",
        "--operation",
        "notes:purge",
        "--resources",
        '["note_a"]',
      ],
      {
        env: {
          ...process.env,
          BUN_BE_BUN: "1",
          MEMD_HOME: memdHome,
          XDG_CONFIG_HOME: join(dir, "xdg-config"),
          XDG_DATA_HOME: join(dir, "xdg-data"),
          XDG_CACHE_HOME: join(dir, "xdg-cache"),
          DEEPSEEK_API_KEY: "",
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(result.exitCode).not.toBe(0);
    const stderr = new TextDecoder().decode(result.stderr);
    expect(stderr).toContain("confirm-admin exige terminal interativo");
    const dbPath = join(memdHome, "memoria.db");
    if (existsSync(dbPath)) {
      const store = new Store(dbPath);
      try {
        expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM admin_confirmations")?.n ?? 0).toBe(0);
      } finally {
        store.close();
      }
    }
  });

  test("isolamento cognitivo: projectID obrigatório e IDs cross-project recusados sem vazamento", async () => {
    const ctx = await setupHttp("memd-e61-cog-");
    const projectA = ctx.addProject("prj_e61_cog_a", "ses_e61_cog_a");
    const projectB = ctx.addProject("prj_e61_cog_b", "ses_e61_cog_b");
    const missionA = createMission(ctx.store, {
      projectID: projectA.id,
      sessionID: "ses_e61_cog_a",
      role: "software-engineer",
      problem: "missão A e61",
    });
    const missionB = createMission(ctx.store, {
      projectID: projectB.id,
      sessionID: "ses_e61_cog_b",
      role: "software-engineer",
      problem: "SEGREDO_MISSAO_B_e61",
    });
    createCoordination(ctx.store, { projectID: projectA.id, missionID: missionA.id as string, operationID: "op_a" });
    createCoordination(ctx.store, { projectID: projectB.id, missionID: missionB.id as string, operationID: "op_b" });
    const coordA = ctx.store.get<{ id: string }>("SELECT id FROM cognitive_coordinations WHERE mission_id = ?", [
      missionA.id,
    ])!.id;
    const coordB = ctx.store.get<{ id: string }>("SELECT id FROM cognitive_coordinations WHERE mission_id = ?", [
      missionB.id,
    ])!.id;
    const taskB = addTask(ctx.store, {
      coordinationID: coordB,
      projectID: projectB.id,
      title: "SEGREDO_TAREFA_B_e61",
      operationID: "op_task_b",
    });

    for (const url of [
      `/v1/cognition/state?missionID=${encodeURIComponent(missionA.id as string)}`,
      `/v1/cognition/events?missionID=${encodeURIComponent(missionA.id as string)}`,
      `/v1/cognition/coordination?coordinationID=${encodeURIComponent(coordA)}`,
      `/v1/cognition/ups?missionID=${encodeURIComponent(missionA.id as string)}`,
    ]) {
      const response = await ctx.get(url);
      expect(response.status).toBe(400);
      const body = await readJson(response);
      expect(body.error).toBe("entrada_invalida");
      expect(body.details.field).toBe("projectID");
    }

    for (const url of [
      `/v1/cognition/state?missionID=${encodeURIComponent(missionB.id as string)}&projectID=${encodeURIComponent(projectA.id)}`,
      `/v1/cognition/events?missionID=${encodeURIComponent(missionB.id as string)}&projectID=${encodeURIComponent(projectA.id)}`,
      `/v1/cognition/coordination?coordinationID=${encodeURIComponent(coordB)}&projectID=${encodeURIComponent(projectA.id)}`,
      `/v1/cognition/ups?missionID=${encodeURIComponent(missionB.id as string)}&projectID=${encodeURIComponent(projectA.id)}`,
      `/v1/cognition/ups?missionID=${encodeURIComponent(missionA.id as string)}&projectID=${encodeURIComponent(projectA.id)}&coordinationID=${encodeURIComponent(coordA)}&taskID=${encodeURIComponent(taskB.id)}`,
    ]) {
      const response = await ctx.get(url);
      expect(response.status).toBe(404);
      expect(JSON.stringify(await readJson(response))).not.toContain("SEGREDO_");
    }

    const eventsA = await ctx.get(
      `/v1/cognition/events?projectID=${encodeURIComponent(projectA.id)}&missionID=${encodeURIComponent(missionA.id as string)}`,
    );
    expect(eventsA.status).toBe(200);
    const bodyA = await readJson(eventsA);
    expect(bodyA.events.every((event: any) => event.project_id === projectA.id)).toBe(true);
    expect(verifyCognitiveEventChain(ctx.store)).toBeTruthy();
  });

  test("model_calls: 1 linha por chamada efetiva e usage_status known/unknown", async () => {
    const { dir, config, store, project, sessionID } = setupStore("prj_e61_mc", "ses_e61_mc");
    setupFakeLlm(config, () =>
      Response.json({
        choices: [{ message: { content: "isto nao e json e61" } }],
        usage: { prompt_tokens: 7, completion_tokens: 3 },
      }),
    );
    const started = startTurn(store, config, {
      project,
      sessionID,
      slotID: "slot_e61_mc_invalid",
      text: "Sempre rodar bun test e61 invalido",
    });
    expect(started.enabled).toBe(true);
    const ended = endTurn(store, config, {
      project,
      sessionID,
      slotID: "slot_e61_mc_invalid",
      assistantText: "ok",
      tools: [],
      ts: now(),
    });
    const worker = new Worker(store, config);
    await worker.tick();
    const invalidCalls = store.all<{
      applied: number;
      finish: string;
      discard_reason: string | null;
      input_tokens: number;
      output_tokens: number;
      usage_status: string;
    }>(
      "SELECT applied, finish, discard_reason, input_tokens, output_tokens, usage_status FROM model_calls WHERE source = 'extract_turn'",
    );
    expect(invalidCalls.length).toBe(1);
    expect(invalidCalls[0]).toMatchObject({
      applied: 0,
      finish: "invalid",
      discard_reason: "resposta_invalida",
      input_tokens: 7,
      output_tokens: 3,
      usage_status: "known",
    });
    expect(ended.queued).toBe(true);

    // Erro + fallback descartado: continua 1 linha (unknown/0 tokens).
    const { dir: dir2, config: config2, store: store2, project: project2, sessionID: session2 } =
      setupStore("prj_e61_mc2", "ses_e61_mc2");
    let storeRef = store2;
    setupFakeLlm(config2, () => {
      storeRef.run("UPDATE slots SET end_hash = 'rev_mudou_e61' WHERE id = 'slot_e61_mc_err'");
      return Response.json({ error: { message: "erro_rede_simulado" } }, { status: 500 });
    });
    startTurn(store2, config2, {
      project: project2,
      sessionID: session2,
      slotID: "slot_e61_mc_err",
      text: "texto sem padrao deterministico e61 erro",
    });
    const end2 = endTurn(store2, config2, {
      project: project2,
      sessionID: session2,
      slotID: "slot_e61_mc_err",
      assistantText: "ok",
      tools: [],
      ts: now(),
    });
    const rev = store2.get<{ end_hash: string }>("SELECT end_hash FROM slots WHERE id = 'slot_e61_mc_err'")?.end_hash;
    void end2;
    void rev;
    const slot = store2.get<{ end_hash: string }>("SELECT end_hash FROM slots WHERE id = 'slot_e61_mc_err'")!;
    // força a revisão observada pelo extractTurn antes da chamada; handler altera o slot durante o await.
    store2.run("UPDATE slots SET end_hash = 'rev_inicial_e61' WHERE id = 'slot_e61_mc_err'");
    const result = await extractTurn(store2, config2, "slot_e61_mc_err", "rev_inicial_e61", {
      projectID: project2.id,
      sessionID: session2,
    });
    expect(result.skipped).toBe(true);
    expect(result.skipReason).toBe("revisao_divergente");
    const errorCalls = store2.all<{
      applied: number;
      finish: string;
      input_tokens: number;
      output_tokens: number;
      usage_status: string;
    }>("SELECT applied, finish, input_tokens, output_tokens, usage_status FROM model_calls WHERE source = 'extract_turn'");
    expect(errorCalls.length).toBe(1);
    expect(errorCalls[0]).toMatchObject({
      applied: 0,
      finish: "discarded",
      input_tokens: 0,
      output_tokens: 0,
      usage_status: "unknown",
    });
    void dir;
    void dir2;
    void slot;
  });

  test("jobs: recover exige config; ownership_ausente; outcomes processado/suspenso/descartado", async () => {
    const { store, config, project, sessionID, projectID } = setupStore("prj_e61_jobs", "ses_e61_jobs");
    expect(() => (recoverInterruptedJobs as unknown as (s: Store) => unknown)(store)).toThrow("config_obrigatoria");

    const ts = now();
    store.run(
      `INSERT INTO jobs(id, kind, project_id, session_id, payload, state, attempts, run_after, created_at, updated_at)
       VALUES('job_sem_owner_e61', 'sleep', NULL, NULL, '{}', 'pendente', 0, ?, ?, ?)`,
      [ts, ts, ts],
    );
    reconcileTurnPipeline(store, config, ts + 1);
    const ownerless = store.get<{ state: string; last_error: string | null; outcome: string | null; discard_reason: string | null }>(
      "SELECT state, last_error, outcome, discard_reason FROM jobs WHERE id = 'job_sem_owner_e61'",
    );
    expect(ownerless).toEqual({
      state: "falhou",
      last_error: "ownership_ausente",
      outcome: "descartado",
      discard_reason: "ownership_ausente",
    });
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM discard_log WHERE reason = 'job_sem_owner'")?.n ?? 0).toBeGreaterThanOrEqual(1);
    expect(pipelineDiagnostics(store, config).jobsOwnershipMissing).toBeGreaterThanOrEqual(1);

    // Processado
    startTurn(store, config, {
      project,
      sessionID,
      slotID: "slot_e61_proc",
      text: "Sempre rodar bun test e61 job",
    });
    const ended = endTurn(store, config, {
      project,
      sessionID,
      slotID: "slot_e61_proc",
      assistantText: "ok",
      tools: [],
      ts: now(),
    });
    const worker = new Worker(store, config);
    await worker.tick();
    const processed = store.get<{ state: string; outcome: string | null }>(
      "SELECT state, outcome FROM jobs WHERE id = ?",
      [ended.jobID ?? ""],
    );
    expect(processed).toEqual({ state: "concluido", outcome: "processado" });

    // Suspenso: runJob com projeto excluído antes do dispatch devolve a pendente/suspenso.
    const excludedDir = join(tempDir("memd-e61-ex-"), "proj");
    ensureProject(store, { id: "prj_e61_excl", directory: excludedDir });
    store.run("UPDATE projects SET excluded = 1 WHERE id = ?", ["prj_e61_excl"]);
    store.run(
      `INSERT INTO jobs(id, kind, project_id, session_id, payload, state, attempts, run_after, created_at, updated_at)
       VALUES('job_susp_e61', 'sleep', 'prj_e61_excl', NULL, '{}', 'pendente', 0, ?, ?, ?)`,
      [ts, ts, ts],
    );
    store.run("UPDATE jobs SET state = 'rodando', attempts = 1 WHERE id = 'job_susp_e61'");
    const suspJob = store.get<any>("SELECT * FROM jobs WHERE id = 'job_susp_e61'")!;
    await (worker as any).runJob({ ...suspJob, state: "rodando", attempts: 1 });
    const suspended = store.get<{ state: string; outcome: string | null; discard_reason: string | null }>(
      "SELECT state, outcome, discard_reason FROM jobs WHERE id = 'job_susp_e61'",
    );
    expect(suspended).toEqual({ state: "pendente", outcome: "suspenso", discard_reason: "projeto_excluido" });
    expect(pipelineDiagnostics(store, config).jobsSuspended).toBeGreaterThanOrEqual(1);

    // Descartado: exclusão durante LLM → job descartado (não concluído), model_calls aplicada=0.
    const llmCtx = setupStore("prj_e61_excl2", "ses_e61_excl2");
    setupFakeLlm(llmCtx.config, () => {
      llmCtx.store.run("UPDATE projects SET excluded = 1 WHERE id = ?", [llmCtx.projectID]);
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ notes: [], tasks: [] }) } }],
        usage: { prompt_tokens: 5, completion_tokens: 5 },
      });
    });
    startTurn(llmCtx.store, llmCtx.config, {
      project: llmCtx.project,
      sessionID: llmCtx.sessionID,
      slotID: "slot_e61_disc",
      text: "Sempre rodar bun test e61 descartado",
    });
    const endDisc = endTurn(llmCtx.store, llmCtx.config, {
      project: llmCtx.project,
      sessionID: llmCtx.sessionID,
      slotID: "slot_e61_disc",
      assistantText: "ok",
      tools: [],
      ts: now(),
    });
    await new Worker(llmCtx.store, llmCtx.config).tick();
    const discarded = llmCtx.store.get<{ state: string; outcome: string | null; discard_reason: string | null }>(
      "SELECT state, outcome, discard_reason FROM jobs WHERE id = ?",
      [endDisc.jobID ?? ""],
    );
    expect(discarded).toEqual({ state: "descartado", outcome: "descartado", discard_reason: "projeto_excluido" });
    expect(pipelineDiagnostics(llmCtx.store, llmCtx.config).jobsDiscarded).toBeGreaterThanOrEqual(1);
    void projectID;
  });

  test("SQLite: espera limitada por orçamento (80ms/1500ms ok; 6000ms banco_ocupado) e HTTP 503", async () => {
    // holds de 80ms + 1500ms + 6000ms (budget 2500ms) + HTTP 503; timeouts explícitos.
    void 0;
    const dir = tempDir("memd-e61-lock-");
    const config = baseConfig(dir);
    const store = new Store(config.db);
    cleanups.push(() => store.close());
    const project = { id: "prj_e61_lock", directory: join(dir, "proj") };
    ensureProject(store, { id: project.id, directory: project.directory });
    const sessionID = "ses_e61_lock";
    ensureSession(store, { sessionID, projectID: project.id, directory: project.directory });
    const fixture = resolve(import.meta.dir, "fixtures/lock-holder-child.ts");

    const runLocked = async (tag: string, holdMs: number) => {
      startTurn(store, config, {
        project,
        sessionID,
        slotID: `slot_${tag}`,
        text: `texto lock ${tag} e61`,
        ts: now(),
      });
      const ready = join(dir, `ready_${tag}`);
      const child = Bun.spawn([process.execPath, fixture, config.db, String(holdMs), ready], {
        env: { ...process.env, BUN_BE_BUN: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const deadline = Date.now() + 10_000;
      while (!existsSync(ready) && Date.now() < deadline) {
        await new Promise((done) => setTimeout(done, 10));
      }
      expect(existsSync(ready)).toBe(true);
      let error = "";
      const t0 = performance.now();
      try {
        endTurn(store, config, {
          project,
          sessionID,
          slotID: `slot_${tag}`,
          assistantText: "ok",
          tools: [],
          ts: now(),
        });
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      const elapsed = performance.now() - t0;
      if (holdMs <= 1500) {
        await child.exited;
        expect(error).toBe("");
      } else {
        expect(error).toBe("banco_ocupado");
        process.kill(child.pid, "SIGKILL");
        await child.exited;
      }
      console.log(`E61_LOCK hold=${holdMs}ms elapsed=${elapsed.toFixed(1)}ms outcome=${error || "ok"}`);
      return elapsed;
    };

    const baselineStart = performance.now();
    endTurn(store, config, {
      project,
      sessionID,
      slotID: (() => {
        startTurn(store, config, {
          project,
          sessionID,
          slotID: "slot_baseline_e61",
          text: "baseline e61",
          ts: now(),
        });
        return "slot_baseline_e61";
      })(),
      assistantText: "ok",
      tools: [],
      ts: now(),
    });
    const baseline = performance.now() - baselineStart;
    const e80 = await runLocked("80", 80);
    const e1500 = await runLocked("1500", 1500);
    const e6000 = await runLocked("6000", 6000);
    expect(baseline).toBeLessThan(1000);
    expect(e80).toBeGreaterThanOrEqual(40);
    expect(e1500).toBeLessThan(4500);
    expect(e6000).toBeLessThan(4200);

    // HTTP 503 banco_ocupado + retry posterior com sucesso.
    const httpDir = tempDir("memd-e61-http-lock-");
    const httpConfig = baseConfig(httpDir);
    const httpStore = new Store(httpConfig.db);
    cleanups.push(() => httpStore.close());
    const server = createApi({ store: httpStore, config: httpConfig });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    cleanups.push(() => new Promise<void>((done) => server.close(() => done())));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    const token = readFileSync(httpConfig.tokenFile, "utf8").trim();
    const projectHttp = { id: "prj_e61_httplock", directory: join(httpDir, "proj") };
    ensureProject(httpStore, { id: projectHttp.id, directory: projectHttp.directory });
    ensureSession(httpStore, { sessionID: "ses_e61_httplock", projectID: projectHttp.id, directory: projectHttp.directory });
    const issueResp = await fetch(`${base}/v1/capability/issue`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ projectID: projectHttp.id, sessionID: "ses_e61_httplock", agent: "software-engineer" }),
    });
    expect(issueResp.status).toBe(200);
    const oper = ((await issueResp.json()) as { capability: string }).capability;
    startTurn(httpStore, httpConfig, {
      project: projectHttp,
      sessionID: "ses_e61_httplock",
      slotID: "slot_http_lock_e61",
      text: "texto http lock",
      ts: now(),
    });
    const readyHttp = join(httpDir, "ready_http");
    const holder = Bun.spawn([process.execPath, fixture, httpConfig.db, "6000", readyHttp], {
      env: { ...process.env, BUN_BE_BUN: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const deadline2 = Date.now() + 10_000;
    while (!existsSync(readyHttp) && Date.now() < deadline2) {
      await new Promise((done) => setTimeout(done, 10));
    }
    expect(existsSync(readyHttp)).toBe(true);
    const tHttp = performance.now();
    const response = await fetch(`${base}/v1/turn/end`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "x-memd-capability": oper,
        "x-memd-agent": "software-engineer",
      },
      body: JSON.stringify({
        project: projectHttp,
        sessionID: "ses_e61_httplock",
        slotID: "slot_http_lock_e61",
        assistantText: "ok",
        tools: [],
      }),
    });
    const httpElapsed = performance.now() - tHttp;
    process.kill(holder.pid, "SIGKILL");
    await holder.exited;
    console.log(`E61_LOCK_HTTP hold=6000ms elapsed=${httpElapsed.toFixed(1)}ms status=${response.status}`);
    expect(response.status).toBe(503);
    expect((await readJson(response)).error).toBe("banco_ocupado");
    expect(httpElapsed).toBeLessThan(4200);
    const retry = await fetch(`${base}/v1/turn/end`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "x-memd-capability": oper,
        "x-memd-agent": "software-engineer",
      },
      body: JSON.stringify({
        project: projectHttp,
        sessionID: "ses_e61_httplock",
        slotID: "slot_http_lock_e61",
        assistantText: "ok",
        tools: [],
      }),
    });
    expect(retry.status).toBe(200);
  }, 20_000);
});
