import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultConfig, type Config } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import { endTurn, startTurn, type EndTurnInput } from "../src/core/turn.ts";
import { Worker } from "../src/jobs.ts";
import { extractTurn } from "../src/extraction.ts";

const FIXTURE = join(import.meta.dir, "fixtures", "turn-atomicity-child.ts");
const TOKEN = "atomicidade";
const NOTE_ID = "note_t4";
const CHECK_ID = "chk_t4";
const T0 = 1_700_000_000_000;
const USER_TEXT = `${TOKEN} conversa neutra sobre estado do turno`;

const stores: Store[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  while (stores.length > 0) {
    const store = stores.pop();
    if (!store) continue;
    try {
      store.close();
    } catch {
      // já fechada
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "memd-t4-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function baseConfig(): Config {
  const config = defaultConfig();
  config.embeddings.mode = "off";
  config.map.enabled = false;
  config.snapshot.enabled = false;
  config.llm.enabled = false;
  config.git.enabled = false;
  config.guide.mode = "off";
  config.sleep.idleMinutes = 1_000_000;
  config.sleep.checkEveryMinutes = 1_000_000;
  config.privacy.restricted = false;
  config.privacy.restrictedProjects = [];
  return config;
}

function setupStore(path: string, dir: string, projectID: string, sessionID: string) {
  const store = new Store(path);
  stores.push(store);
  const project = ensureProject(store, { id: projectID, directory: dir });
  ensureSession(store, { sessionID, projectID: project.id, directory: project.directory });
  const statement = `${TOKEN} deve ser reutilizado sem duplicar efeitos`;
  store.run(
    `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, source,
                       agent_roles, created_at, updated_at)
     VALUES(?, ?, 'projeto', 'decisao', ?, 'confirmada', 'evidencia', 'assistente', 'extrator', '[]', ?, ?)`,
    [NOTE_ID, project.id, statement, T0, T0],
  );
  store.indexNote({ id: NOTE_ID, statement, evidence: "evidencia" });
  store.run(
    `INSERT INTO checklist(id, project_id, trigger, instruction, status, confirmations, applications,
                           failures_before, failures_after, created_at, updated_at)
     VALUES(?, ?, 'trigger', 'instruction', 'ativa', 2, 0, 0, 0, ?, ?)`,
    [CHECK_ID, project.id, T0, T0],
  );
  return { store, project, config: baseConfig() };
}

function startSlot(
  store: Store,
  config: Config,
  project: { id: string; directory: string },
  sessionID: string,
  messageID: string,
  text = USER_TEXT,
  ts = T0,
): string {
  const started = startTurn(store, config, {
    project: { id: project.id, directory: project.directory },
    sessionID,
    messageID,
    text,
    ts,
  });
  if (!started.enabled) throw new Error("fixture T4: startTurn desativado");
  return started.slotID;
}

function endInput(
  project: { id: string; directory: string },
  sessionID: string,
  slotID: string,
  overrides: Partial<EndTurnInput> = {},
): EndTurnInput {
  return {
    project: { id: project.id, directory: project.directory },
    sessionID,
    slotID,
    userText: USER_TEXT,
    assistantText: "resposta atômica",
    tools: [{ name: "bash", input: { command: "bun test" }, status: "completed" }],
    checklistIDs: [CHECK_ID],
    failed: true,
    ts: T0 + 100,
    ...overrides,
  };
}

function count(store: Store, sql: string, params: Array<string | number | null> = []): number {
  return store.get<{ n: number }>(sql, params)?.n ?? 0;
}

function counters(store: Store, slotID: string) {
  const slot = store.get<{
    end_hash: string | null;
    extract_hash: string | null;
    extracted_at: number | null;
    assistant_text: string;
  }>("SELECT end_hash, extract_hash, extracted_at, assistant_text FROM slots WHERE id = ?", [slotID]);
  return {
    slots: count(store, "SELECT COUNT(*) AS n FROM slots"),
    noteUses: store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = ?", [NOTE_ID])?.use_count ?? -1,
    applications:
      store.get<{ applications: number }>("SELECT applications FROM checklist WHERE id = ?", [CHECK_ID])?.applications ?? -1,
    failuresAfter:
      store.get<{ failures_after: number }>("SELECT failures_after FROM checklist WHERE id = ?", [CHECK_ID])
        ?.failures_after ?? -1,
    lastTurnAt:
      store.get<{ last_turn_at: number | null }>("SELECT last_turn_at FROM sessions WHERE id = ?", [
        store.get<{ session_id: string }>("SELECT session_id FROM slots WHERE id = ?", [slotID])?.session_id ?? "",
      ])?.last_turn_at ?? null,
    extractJobs: count(store, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract_turn'"),
    revisions: count(store, "SELECT COUNT(*) AS n FROM turn_revisions"),
    endHash: slot?.end_hash ?? null,
    extractHash: slot?.extract_hash ?? null,
    extractedAt: slot?.extracted_at ?? null,
    assistantText: slot?.assistant_text ?? null,
  };
}

function uniqueInputPath(dbPath: string): string {
  return join(
    dirname(dbPath),
    `input-${Date.now()}-${Math.random().toString(16).slice(2)}.json`,
  );
}

function runChildSync(dbPath: string, mode: string, input: unknown, outputPath?: string) {
  const inputPath = uniqueInputPath(dbPath);
  writeFileSync(inputPath, JSON.stringify(input));
  return spawnSync(process.execPath, [FIXTURE, dbPath, mode, inputPath, outputPath ?? ""], {
    encoding: "utf8",
    env: { ...process.env, BUN_BE_BUN: "1" },
    timeout: 30_000,
  });
}

function spawnChild(dbPath: string, mode: string, input: unknown, outputPath: string) {
  const inputPath = uniqueInputPath(dbPath);
  writeFileSync(inputPath, JSON.stringify(input));
  return Bun.spawn([process.execPath, FIXTURE, dbPath, mode, inputPath, outputPath], {
    env: { ...process.env, BUN_BE_BUN: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
}

function setupFileCrash(projectID: string, sessionID: string, messageID: string) {
  const dir = makeTempDir(`memd-t4-${projectID}-`);
  const dbPath = join(dir, "memoria.db");
  const { store, project, config } = setupStore(dbPath, dir, projectID, sessionID);
  const slotID = startSlot(store, config, project, sessionID, messageID);
  const before = counters(store, slotID);
  store.close();
  return { dir, dbPath, config, project, sessionID, slotID, before };
}

describe("E4 v0.8 — atomicidade e persistência dos turnos (T4.1–T4.14)", () => {
  test("T4.1 interrupção antes de gravar o turno não deixa estado parcial; reenvio conclui 1×", () => {
    const fx = setupFileCrash("prj_t4_1", "ses_t4_1", "m41");
    expect(fx.before.endHash).toBeNull();
    const child = runChildSync(fx.dbPath, "before_slot", endInput(fx.project, fx.sessionID, fx.slotID));
    expect(child.signal).toBe("SIGKILL");
    const store = new Store(fx.dbPath);
    stores.push(store);
    const afterCrash = counters(store, fx.slotID);
    expect(afterCrash).toMatchObject({
      slots: 1,
      noteUses: 0,
      applications: 0,
      failuresAfter: 0,
      lastTurnAt: null,
      extractJobs: 0,
      revisions: 0,
      endHash: null,
      assistantText: "",
    });
    const resent = endTurn(store, fx.config, endInput(fx.project, fx.sessionID, fx.slotID));
    expect(resent.queued).toBe(true);
    expect(resent.idempotent).toBe(false);
    const after = counters(store, fx.slotID);
    expect(after).toMatchObject({
      slots: 1,
      noteUses: 1,
      applications: 1,
      failuresAfter: 1,
      lastTurnAt: T0 + 100,
      extractJobs: 1,
      revisions: 1,
    });
    expect(after.endHash).toBeTruthy();
  });

  test("T4.2 interrupção após gravar slot/end_hash antes do job faz rollback total; reenvio conclui 1×", () => {
    const fx = setupFileCrash("prj_t4_2", "ses_t4_2", "m42");
    const child = runChildSync(fx.dbPath, "after_slot", endInput(fx.project, fx.sessionID, fx.slotID));
    expect(child.signal).toBe("SIGKILL");
    const store = new Store(fx.dbPath);
    stores.push(store);
    expect(counters(store, fx.slotID)).toMatchObject({
      slots: 1,
      noteUses: 0,
      applications: 0,
      failuresAfter: 0,
      lastTurnAt: null,
      extractJobs: 0,
      revisions: 0,
      endHash: null,
      assistantText: "",
    });
    const resent = endTurn(store, fx.config, endInput(fx.project, fx.sessionID, fx.slotID));
    expect(resent.queued).toBe(true);
    const after = counters(store, fx.slotID);
    expect(after.noteUses).toBe(1);
    expect(after.applications).toBe(1);
    expect(after.failuresAfter).toBe(1);
    expect(after.extractJobs).toBe(1);
    expect(after.revisions).toBe(1);
    expect(after.endHash).toBeTruthy();
  });

  test("T4.3 interrupção após inserir o job e antes do commit faz rollback total; reenvio conclui 1×", () => {
    const fx = setupFileCrash("prj_t4_3", "ses_t4_3", "m43");
    const child = runChildSync(fx.dbPath, "after_job", endInput(fx.project, fx.sessionID, fx.slotID));
    expect(child.signal).toBe("SIGKILL");
    const store = new Store(fx.dbPath);
    stores.push(store);
    expect(counters(store, fx.slotID)).toMatchObject({
      slots: 1,
      noteUses: 0,
      applications: 0,
      failuresAfter: 0,
      lastTurnAt: null,
      extractJobs: 0,
      revisions: 0,
      endHash: null,
      assistantText: "",
    });
    const resent = endTurn(store, fx.config, endInput(fx.project, fx.sessionID, fx.slotID));
    expect(resent.queued).toBe(true);
    const after = counters(store, fx.slotID);
    expect(after.noteUses).toBe(1);
    expect(after.extractJobs).toBe(1);
    expect(after.revisions).toBe(1);
    expect(after.endHash).toBeTruthy();
  });

  test("T4.4 interrupção após commit e antes da resposta preserva outbox; replay não duplica", async () => {
    const fx = setupFileCrash("prj_t4_4", "ses_t4_4", "m44");
    const input = endInput(fx.project, fx.sessionID, fx.slotID);
    const child = runChildSync(fx.dbPath, "after_commit", input);
    expect(child.signal).toBe("SIGKILL");
    const store = new Store(fx.dbPath);
    stores.push(store);
    const afterCommit = counters(store, fx.slotID);
    expect(afterCommit).toMatchObject({
      slots: 1,
      noteUses: 1,
      applications: 1,
      failuresAfter: 1,
      lastTurnAt: T0 + 100,
      extractJobs: 1,
      revisions: 1,
      assistantText: "resposta atômica",
    });
    expect(afterCommit.endHash).toBeTruthy();
    const job = store.get<{ state: string; dedupe_key: string | null }>(
      "SELECT state, dedupe_key FROM jobs WHERE kind = 'extract_turn'",
    );
    expect(job?.state).toBe("pendente");
    expect(job?.dedupe_key).toBe(`extract_turn:${fx.slotID}:${afterCommit.endHash}`);
    const revision = store.get<{ effects_applied: number }>(
      "SELECT effects_applied FROM turn_revisions WHERE slot_id = ? AND revision = ?",
      [fx.slotID, afterCommit.endHash],
    );
    expect(revision?.effects_applied).toBe(1);

    const replay = endTurn(store, fx.config, input);
    expect(replay).toEqual({ slotID: fx.slotID, queued: false, reused: true, idempotent: true });
    expect(counters(store, fx.slotID)).toEqual(afterCommit);

    const worker = new Worker(store, fx.config);
    const ticked = await worker.tick();
    expect(ticked.processed).toBeGreaterThanOrEqual(1);
    const doneJob = store.get<{ state: string }>("SELECT state FROM jobs WHERE kind = 'extract_turn'");
    expect(doneJob?.state).toBe("concluido");
    const slot = store.get<{ extract_hash: string | null; extracted_at: number | null }>(
      "SELECT extract_hash, extracted_at FROM slots WHERE id = ?",
      [fx.slotID],
    );
    expect(slot?.extract_hash).toBeTruthy();
    expect(typeof slot?.extracted_at).toBe("number");
  });

  test("T4.5 reenvio idêntico 3 vezes produz 1 job, 1 revisão e efeitos 1×", () => {
    const dir = makeTempDir();
    const { store, project, config } = setupStore(":memory:", dir, "prj_t4_5", "ses_t4_5");
    const slotID = startSlot(store, config, project, "ses_t4_5", "m45");
    const input = endInput(project, "ses_t4_5", slotID);
    const first = endTurn(store, config, input);
    expect(first.queued).toBe(true);
    expect(first.idempotent).toBe(false);
    expect(endTurn(store, config, input)).toEqual({
      slotID,
      queued: false,
      reused: true,
      idempotent: true,
    });
    expect(endTurn(store, config, input)).toEqual({
      slotID,
      queued: false,
      reused: true,
      idempotent: true,
    });
    const after = counters(store, slotID);
    expect(after).toMatchObject({
      slots: 1,
      noteUses: 1,
      applications: 1,
      failuresAfter: 1,
      lastTurnAt: T0 + 100,
      extractJobs: 1,
      revisions: 1,
    });
    const job = store.get<{ dedupe_key: string }>("SELECT dedupe_key FROM jobs WHERE kind = 'extract_turn'");
    expect(job?.dedupe_key).toBe(`extract_turn:${slotID}:${after.endHash}`);
  });

  test("T4.6 reenvios concorrentes em processos distintos convergem para 1 job/1 revisão/efeitos 1×", async () => {
    const dir = makeTempDir("memd-t4-conc-");
    const dbPath = join(dir, "memoria.db");
    const { store, project, config } = setupStore(dbPath, dir, "prj_t4_6", "ses_t4_6");
    const slotID = startSlot(store, config, project, "ses_t4_6", "m46");
    store.close();
    const base = endInput(project, "ses_t4_6", slotID);
    const goPath = join(dir, "go");
    const ready1 = join(dir, "ready1");
    const ready2 = join(dir, "ready2");
    const input1 = { ...base, handshake: { readyPath: ready1, goPath } };
    const input2 = { ...base, handshake: { readyPath: ready2, goPath } };
    const out1 = join(dir, "out1.json");
    const out2 = join(dir, "out2.json");
    const proc1 = spawnChild(dbPath, "concurrent", input1, out1);
    const proc2 = spawnChild(dbPath, "concurrent", input2, out2);
    for (let i = 0; i < 500 && (!existsSync(ready1) || !existsSync(ready2)); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(existsSync(ready1) && existsSync(ready2)).toBe(true);
    writeFileSync(goPath, "go");
    const [code1, code2] = await Promise.all([proc1.exited, proc2.exited]);
    expect(code1).toBe(0);
    expect(code2).toBe(0);
    const r1 = JSON.parse(readFileSync(out1, "utf8")) as Record<string, unknown>;
    const r2 = JSON.parse(readFileSync(out2, "utf8")) as Record<string, unknown>;
    expect(r1.error).toBeUndefined();
    expect(r2.error).toBeUndefined();
    expect(r1.slotID).toBe(slotID);
    expect(r2.slotID).toBe(slotID);
    expect(typeof r1.queued).toBe("boolean");
    expect(typeof r2.queued).toBe("boolean");
    const reopened = new Store(dbPath);
    stores.push(reopened);
    const after = counters(reopened, slotID);
    expect(after).toMatchObject({
      slots: 1,
      noteUses: 1,
      applications: 1,
      failuresAfter: 1,
      lastTurnAt: T0 + 100,
      extractJobs: 1,
      revisions: 1,
    });
    expect(after.endHash).toBeTruthy();
  });

  test("T4.7 mensagens diferentes com texto idêntico geram slots distintos e jobs distintos", () => {
    const dir = makeTempDir();
    const { store, project, config } = setupStore(":memory:", dir, "prj_t4_7", "ses_t4_7");
    const slot1 = startSlot(store, config, project, "ses_t4_7", "m47a", USER_TEXT, T0);
    const slot2 = startSlot(store, config, project, "ses_t4_7", "m47b", USER_TEXT, T0 + 1);
    expect(slot1).not.toBe(slot2);
    expect(counters(store, slot1).slots).toBe(2);
    const r1 = endTurn(store, config, endInput(project, "ses_t4_7", slot1, { ts: T0 + 10 }));
    const r2 = endTurn(store, config, endInput(project, "ses_t4_7", slot2, { ts: T0 + 20 }));
    expect(r1.queued).toBe(true);
    expect(r2.queued).toBe(true);
    const after = counters(store, slot1);
    expect(after).toMatchObject({
      slots: 2,
      noteUses: 2,
      applications: 2,
      failuresAfter: 2,
      extractJobs: 2,
      revisions: 2,
    });
  });

  test("T4.8 worker indisponível no encerramento mantém job pendente; Worker.tick processa depois", async () => {
    const dir = makeTempDir();
    const { store, project, config } = setupStore(":memory:", dir, "prj_t4_8", "ses_t4_8");
    const slotID = startSlot(store, config, project, "ses_t4_8", "m48");
    const result = endTurn(store, config, endInput(project, "ses_t4_8", slotID));
    expect(result.queued).toBe(true);
    expect(counters(store, slotID).endHash).toBeTruthy();
    const pendingJob = store.get<{ state: string }>("SELECT state FROM jobs WHERE kind = 'extract_turn'");
    expect(pendingJob?.state).toBe("pendente");
    expect(counters(store, slotID).extractHash).toBeNull();

    const worker = new Worker(store, config);
    const ticked = await worker.tick();
    expect(ticked.processed).toBeGreaterThanOrEqual(1);
    const doneJob = store.get<{ state: string }>("SELECT state FROM jobs WHERE kind = 'extract_turn'");
    expect(doneJob?.state).toBe("concluido");
    const after = counters(store, slotID);
    expect(after.extractHash).toBeTruthy();
    expect(typeof after.extractedAt).toBe("number");
    expect(after.noteUses).toBe(1);
    expect(after.applications).toBe(1);
    expect(after.failuresAfter).toBe(1);
    expect(after.extractJobs).toBe(1);
    expect(after.revisions).toBe(1);
  });

  test("T4.9 reinicialização com trabalho pendente preserva job/revisão; Worker.tick processa 1× e reenvio é idempotente", async () => {
    const dir = makeTempDir("memd-t4-restart-");
    const dbPath = join(dir, "memoria.db");
    const first = setupStore(dbPath, dir, "prj_t4_9", "ses_t4_9");
    const slotID = startSlot(first.store, first.config, first.project, "ses_t4_9", "m49");
    const input = endInput(first.project, "ses_t4_9", slotID);
    endTurn(first.store, first.config, input);
    const before = counters(first.store, slotID);
    first.store.close();

    const reopened = new Store(dbPath);
    stores.push(reopened);
    expect(counters(reopened, slotID)).toEqual(before);
    expect(
      reopened.get<{ state: string }>("SELECT state FROM jobs WHERE kind = 'extract_turn'")?.state,
    ).toBe("pendente");
    const worker = new Worker(reopened, first.config);
    const ticked = await worker.tick();
    expect(ticked.processed).toBeGreaterThanOrEqual(1);
    expect(
      reopened.get<{ state: string }>("SELECT state FROM jobs WHERE kind = 'extract_turn'")?.state,
    ).toBe("concluido");
    const extracted = counters(reopened, slotID);
    expect(extracted.extractHash).toBeTruthy();
    const replay = endTurn(reopened, first.config, input);
    expect(replay).toEqual({ slotID, queued: false, reused: true, idempotent: true });
    const afterReplay = counters(reopened, slotID);
    expect(afterReplay).toMatchObject({
      noteUses: 1,
      applications: 1,
      failuresAfter: 1,
      lastTurnAt: T0 + 100,
      extractJobs: 1,
      revisions: 1,
    });
    expect(afterReplay.extractHash).toBe(extracted.extractHash);
  });

  test("T4.10a job de revisão antiga é pulado sem aplicar efeitos nem notas", async () => {
    const dir = makeTempDir();
    const { store, project, config } = setupStore(":memory:", dir, "prj_t4_10a", "ses_t4_10a");
    const r1Text = "Decidimos usar a estratégia antiga de obsolescência.";
    const slotID = startSlot(store, config, project, "ses_t4_10a", "m410a", r1Text, T0);
    endTurn(
      store,
      config,
      endInput(project, "ses_t4_10a", slotID, { userText: r1Text, assistantText: "R1", ts: T0 + 10 }),
    );
    const r1 = store.get<{ end_hash: string }>("SELECT end_hash FROM slots WHERE id = ?", [slotID])?.end_hash ?? "";
    expect(r1).toBeTruthy();
    const neutralText = "Conversa neutra sem decisão ou preferência registrada.";
    endTurn(
      store,
      config,
      endInput(project, "ses_t4_10a", slotID, { userText: neutralText, assistantText: "R2", ts: T0 + 20 }),
    );
    const r2 = store.get<{ end_hash: string }>("SELECT end_hash FROM slots WHERE id = ?", [slotID])?.end_hash ?? "";
    expect(r2).not.toBe(r1);
    const notesBefore = count(store, "SELECT COUNT(*) AS n FROM notes");
    const oldJobID = store.enqueue({
      kind: "extract_turn",
      projectID: project.id,
      sessionID: "ses_t4_10a",
      payload: { slotID, revision: r1 },
      dedupeKey: `legacy_old:${slotID}:${r1}`,
    });
    const worker = new Worker(store, config);
    await worker.tick();
    expect(store.get<{ state: string }>("SELECT state FROM jobs WHERE id = ?", [oldJobID])?.state).toBe("concluido");
    expect(count(store, "SELECT COUNT(*) AS n FROM notes")).toBe(notesBefore);
    const skipped = await extractTurn(store, config, slotID, r1);
    expect(skipped.skipped).toBe(true);
    expect(skipped.notes).toBe(0);
    expect(count(store, "SELECT COUNT(*) AS n FROM notes")).toBe(notesBefore);
    expect(store.get<{ extract_hash: string | null }>("SELECT extract_hash FROM slots WHERE id = ?", [slotID])?.extract_hash).toBeTruthy();
  });

  test("T4.10b resultado de LLM de revisão obsoleta é descartado; nova revisão é aplicada", async () => {
    const dir = makeTempDir();
    const { store, project, config } = setupStore(":memory:", dir, "prj_t4_10b", "ses_t4_10b");
    config.llm.enabled = true;
    config.llm.provider = "deepseek";
    config.llm.modelID = "fake-model";
    config.llm.timeoutMs = 10_000;
    config.llm.skipTrivialTurns = false;
    config.llm.maxAuxCallsPerDay = 100;
    config.llm.maxAuxTokensPerDay = 100_000;
    config.llm.apiKeyEnv = "MEMD_T4_FAKE_KEY";
    const previousKey = process.env.MEMD_T4_FAKE_KEY;
    process.env.MEMD_T4_FAKE_KEY = "fake-key";
    const sharedText = "Texto compartilhado sobre o estado do turno para evidência literal.";
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        requests++;
        const current = requests;
        if (current === 1) {
          markFirstStarted();
          await gate;
        }
        const statement =
          current === 1 ? "Nota exclusiva da revisão um" : "Nota exclusiva da revisão dois";
        const content = JSON.stringify({
          notes: [{ statement, type: "fato", scope: "projeto", evidence: sharedText }],
          tasks: [],
        });
        return Response.json({
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        });
      },
    });
    try {
      config.llm.apiBase = `http://127.0.0.1:${server.port}`;
      const slotID = startSlot(store, config, project, "ses_t4_10b", "m410b", sharedText, T0);
      endTurn(
        store,
        config,
        endInput(project, "ses_t4_10b", slotID, {
          userText: sharedText,
          assistantText: "revisão um",
          ts: T0 + 10,
        }),
      );
      const r1Revision =
        store.get<{ end_hash: string }>("SELECT end_hash FROM slots WHERE id = ?", [slotID])?.end_hash ?? "";
      const worker = new Worker(store, config);
      const processing = worker.tick();
      await firstStarted;
      const r2 = endTurn(
        store,
        config,
        endInput(project, "ses_t4_10b", slotID, {
          userText: sharedText,
          assistantText: "revisão dois",
          ts: T0 + 20,
        }),
      );
      expect(r2.queued).toBe(true);
      const r2Revision =
        store.get<{ end_hash: string }>("SELECT end_hash FROM slots WHERE id = ?", [slotID])?.end_hash ?? "";
      expect(r2Revision).not.toBe(r1Revision);
      release();
      await processing;
      const statements = store.all<{ statement: string }>("SELECT statement FROM notes").map((row) => row.statement);
      expect(statements.some((statement) => statement.includes("revisão um"))).toBe(false);
      expect(statements.some((statement) => statement.includes("revisão dois"))).toBe(true);
      expect(requests).toBe(2);
      expect(count(store, "SELECT COUNT(*) AS n FROM model_calls WHERE source = 'extract_turn'")).toBe(2);
      expect(
        count(store, "SELECT COUNT(*) AS n FROM model_calls WHERE source = 'extract_turn' AND applied = 1"),
      ).toBe(1);
      expect(
        count(store, "SELECT COUNT(*) AS n FROM model_calls WHERE source = 'extract_turn' AND applied = 0"),
      ).toBe(1);
      const slot = store.get<{ end_hash: string | null; extract_hash: string | null }>(
        "SELECT end_hash, extract_hash FROM slots WHERE id = ?",
        [slotID],
      );
      expect(slot?.end_hash).toBe(r2Revision);
      expect(slot?.extract_hash).toBeTruthy();
    } finally {
      release();
      server.stop(true);
      if (previousKey === undefined) delete process.env.MEMD_T4_FAKE_KEY;
      else process.env.MEMD_T4_FAKE_KEY = previousKey;
    }
  });

  test("T4.11 falha na inserção do job faz rollback integral; reenvio aplica efeitos 1×", () => {
    const dir = makeTempDir();
    const { store, project, config } = setupStore(":memory:", dir, "prj_t4_11", "ses_t4_11");
    const slotID = startSlot(store, config, project, "ses_t4_11", "m411");
    const input = endInput(project, "ses_t4_11", slotID);
    const before = counters(store, slotID);
    const originalRun = store.run.bind(store);
    store.run = ((...args: Parameters<Store["run"]>) => {
      const sql = String(args[0] ?? "");
      if (/INSERT\s+INTO\s+jobs/i.test(sql)) throw new Error("falha_forcada_insert_job");
      return originalRun(...args);
    }) as Store["run"];
    expect(() => endTurn(store, config, input)).toThrow("falha_forcada_insert_job");
    store.run = originalRun as unknown as Store["run"];
    expect(counters(store, slotID)).toEqual(before);
    expect(before).toMatchObject({
      noteUses: 0,
      applications: 0,
      failuresAfter: 0,
      lastTurnAt: null,
      extractJobs: 0,
      revisions: 0,
      endHash: null,
      assistantText: "",
    });
    const resent = endTurn(store, config, input);
    expect(resent.queued).toBe(true);
    const after = counters(store, slotID);
    expect(after).toMatchObject({
      noteUses: 1,
      applications: 1,
      failuresAfter: 1,
      lastTurnAt: T0 + 100,
      extractJobs: 1,
      revisions: 1,
    });
    expect(after.endHash).toBeTruthy();
  });

  test("T4.12 repetição após processamento concluído preserva job concluído; reversão não reaplica efeitos", async () => {
    const dir = makeTempDir();
    const { store, project, config } = setupStore(":memory:", dir, "prj_t4_12", "ses_t4_12");
    const slotID = startSlot(store, config, project, "ses_t4_12", "m412");
    const inputR1 = endInput(project, "ses_t4_12", slotID, { assistantText: "R1", ts: T0 + 10 });
    endTurn(store, config, inputR1);
    const worker = new Worker(store, config);
    await worker.tick();
    const jobAfterR1 = store.get<{ state: string; id: string }>(
      "SELECT state, id FROM jobs WHERE kind = 'extract_turn'",
    );
    expect(jobAfterR1?.state).toBe("concluido");
    const extractedR1 = counters(store, slotID);
    expect(extractedR1.extractHash).toBeTruthy();

    const replay = endTurn(store, config, inputR1);
    expect(replay).toEqual({ slotID, queued: false, reused: true, idempotent: true });
    expect(counters(store, slotID)).toEqual(extractedR1);

    const inputR2 = endInput(project, "ses_t4_12", slotID, { assistantText: "R2", ts: T0 + 20 });
    endTurn(store, config, inputR2);
    await worker.tick();
    const afterR2 = counters(store, slotID);
    expect(afterR2).toMatchObject({
      noteUses: 2,
      applications: 2,
      failuresAfter: 2,
      lastTurnAt: T0 + 20,
      extractJobs: 2,
      revisions: 2,
    });

    const revert = endTurn(store, config, inputR1);
    expect(revert.queued).toBe(false);
    expect(revert.idempotent).toBe(false);
    const afterRevert = counters(store, slotID);
    expect(afterRevert).toMatchObject({
      noteUses: 2,
      applications: 2,
      failuresAfter: 2,
      lastTurnAt: T0 + 20,
      extractJobs: 2,
      revisions: 2,
      endHash: extractedR1.endHash,
    });
    const r1Job = store.get<{ state: string }>("SELECT state FROM jobs WHERE id = ?", [jobAfterR1?.id ?? ""]);
    expect(r1Job?.state).toBe("concluido");
  });

  test("T4.13 repetição após falha terminal preserva job falhou; nova revisão cria novo job", () => {
    const dir = makeTempDir();
    const { store, project, config } = setupStore(":memory:", dir, "prj_t4_13", "ses_t4_13");
    const slotID = startSlot(store, config, project, "ses_t4_13", "m413");
    const inputR1 = endInput(project, "ses_t4_13", slotID, { ts: T0 + 10 });
    const first = endTurn(store, config, inputR1);
    const jobID = first.jobID ?? "";
    expect(jobID).toBeTruthy();
    store.run("UPDATE jobs SET state = 'falhou', last_error = 'falha_terminal', updated_at = ? WHERE id = ?", [
      T0 + 200,
      jobID,
    ]);
    const replay = endTurn(store, config, inputR1);
    expect(replay).toEqual({ slotID, queued: false, reused: true, idempotent: true });
    const jobsAfterReplay = store.all<{ id: string; state: string; dedupe_key: string | null }>(
      "SELECT id, state, dedupe_key FROM jobs WHERE kind = 'extract_turn'",
    );
    expect(jobsAfterReplay.length).toBe(1);
    expect(jobsAfterReplay[0]?.state).toBe("falhou");
    const effectsAfterReplay = counters(store, slotID);
    expect(effectsAfterReplay.noteUses).toBe(1);

    endTurn(store, config, endInput(project, "ses_t4_13", slotID, { assistantText: "R2", ts: T0 + 30 }));
    const jobsAfterR2 = store.all<{ id: string; state: string; dedupe_key: string | null }>(
      "SELECT id, state, dedupe_key FROM jobs WHERE kind = 'extract_turn' ORDER BY rowid ASC",
    );
    expect(jobsAfterR2.length).toBe(2);
    expect(jobsAfterR2.find((job) => job.id === jobID)?.state).toBe("falhou");
    expect(jobsAfterR2.some((job) => job.id !== jobID && job.state === "pendente")).toBe(true);
  });

  test("T4.14 contadores de notas/checklist/sessão e jobs/revisões preservados nos cenários", async () => {
    // Reenvios idênticos e mudança real de revisão.
    const dir1 = makeTempDir();
    const s1 = setupStore(":memory:", dir1, "prj_t4_14a", "ses_t4_14a");
    const slot1 = startSlot(s1.store, s1.config, s1.project, "ses_t4_14a", "m414a");
    const input1 = endInput(s1.project, "ses_t4_14a", slot1, { ts: T0 + 10 });
    endTurn(s1.store, s1.config, input1);
    endTurn(s1.store, s1.config, input1);
    let c1 = counters(s1.store, slot1);
    expect(c1).toMatchObject({
      noteUses: 1,
      applications: 1,
      failuresAfter: 1,
      lastTurnAt: T0 + 10,
      extractJobs: 1,
      revisions: 1,
    });
    endTurn(s1.store, s1.config, endInput(s1.project, "ses_t4_14a", slot1, { assistantText: "R2", ts: T0 + 20 }));
    c1 = counters(s1.store, slot1);
    expect(c1).toMatchObject({
      noteUses: 2,
      applications: 2,
      failuresAfter: 2,
      lastTurnAt: T0 + 20,
      extractJobs: 1,
      revisions: 2,
    });

    // Falha/rollback e reenvio.
    const dir2 = makeTempDir();
    const s2 = setupStore(":memory:", dir2, "prj_t4_14b", "ses_t4_14b");
    const slot2 = startSlot(s2.store, s2.config, s2.project, "ses_t4_14b", "m414b");
    const input2 = endInput(s2.project, "ses_t4_14b", slot2);
    const originalRun = s2.store.run.bind(s2.store);
    s2.store.run = ((...args: Parameters<Store["run"]>) => {
      const sql = String(args[0] ?? "");
      if (/INSERT\s+INTO\s+jobs/i.test(sql)) throw new Error("falha_t414");
      return originalRun(...args);
    }) as Store["run"];
    expect(() => endTurn(s2.store, s2.config, input2)).toThrow("falha_t414");
    s2.store.run = originalRun as unknown as Store["run"];
    let c2 = counters(s2.store, slot2);
    expect(c2).toMatchObject({
      noteUses: 0,
      applications: 0,
      failuresAfter: 0,
      lastTurnAt: null,
      extractJobs: 0,
      revisions: 0,
    });
    endTurn(s2.store, s2.config, input2);
    c2 = counters(s2.store, slot2);
    expect(c2).toMatchObject({
      noteUses: 1,
      applications: 1,
      failuresAfter: 1,
      lastTurnAt: T0 + 100,
      extractJobs: 1,
      revisions: 1,
    });

    // Restart sem incremento.
    const dir3 = makeTempDir();
    const dbPath = join(dir3, "memoria.db");
    const s3 = setupStore(dbPath, dir3, "prj_t4_14c", "ses_t4_14c");
    const slot3 = startSlot(s3.store, s3.config, s3.project, "ses_t4_14c", "m414c");
    const input3 = endInput(s3.project, "ses_t4_14c", slot3);
    endTurn(s3.store, s3.config, input3);
    const beforeRestart = counters(s3.store, slot3);
    s3.store.close();
    const reopened = new Store(dbPath);
    stores.push(reopened);
    expect(counters(reopened, slot3)).toEqual(beforeRestart);
    expect(beforeRestart).toMatchObject({
      noteUses: 1,
      applications: 1,
      failuresAfter: 1,
      lastTurnAt: T0 + 100,
      extractJobs: 1,
      revisions: 1,
    });

    // Concorrência: dois processos -> efeitos 1×.
    const dir4 = makeTempDir();
    const dbPath4 = join(dir4, "memoria.db");
    const s4 = setupStore(dbPath4, dir4, "prj_t4_14d", "ses_t4_14d");
    const slot4 = startSlot(s4.store, s4.config, s4.project, "ses_t4_14d", "m414d");
    s4.store.close();
    const input4 = { ...endInput(s4.project, "ses_t4_14d", slot4), barrierAt: Date.now() + 600 };
    const outA = join(dir4, "a.json");
    const outB = join(dir4, "b.json");
    const procA = spawnChild(dbPath4, "concurrent", input4, outA);
    const procB = spawnChild(dbPath4, "concurrent", input4, outB);
    expect(await Promise.all([procA.exited, procB.exited])).toEqual([0, 0]);
    const reopened4 = new Store(dbPath4);
    stores.push(reopened4);
    const c4 = counters(reopened4, slot4);
    expect(c4).toMatchObject({
      noteUses: 1,
      applications: 1,
      failuresAfter: 1,
      lastTurnAt: T0 + 100,
      extractJobs: 1,
      revisions: 1,
    });

    // Reversão a revisão concluída não incrementa contadores.
    const s5 = setupStore(":memory:", makeTempDir(), "prj_t4_14e", "ses_t4_14e");
    const slot5 = startSlot(s5.store, s5.config, s5.project, "ses_t4_14e", "m414e");
    const r1 = endInput(s5.project, "ses_t4_14e", slot5, { assistantText: "R1", ts: T0 + 10 });
    endTurn(s5.store, s5.config, r1);
    const worker = new Worker(s5.store, s5.config);
    await worker.tick();
    endTurn(s5.store, s5.config, endInput(s5.project, "ses_t4_14e", slot5, { assistantText: "R2", ts: T0 + 20 }));
    await worker.tick();
    const beforeRevert = counters(s5.store, slot5);
    endTurn(s5.store, s5.config, r1);
    const afterRevert = counters(s5.store, slot5);
    expect(afterRevert).toMatchObject({
      noteUses: beforeRevert.noteUses,
      applications: beforeRevert.applications,
      failuresAfter: beforeRevert.failuresAfter,
      lastTurnAt: beforeRevert.lastTurnAt,
      extractJobs: beforeRevert.extractJobs,
      revisions: beforeRevert.revisions,
    });
  });
});
