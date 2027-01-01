import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { defaultConfig, type Config } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { createApi } from "../src/http.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import { endTurn, startTurn, type EndTurnInput } from "../src/core/turn.ts";
import { claimJob, recoverInterruptedJobs, Worker, MAX_ATTEMPTS } from "../src/jobs.ts";
import { extractTurn } from "../src/extraction.ts";
import { pipelineDiagnostics, reconcileTurnPipeline } from "../src/core/reconcile.ts";
import { auxUsageToday } from "../src/llm.ts";
import { now, sha1 } from "../src/util.ts";

const FIXTURE = join(import.meta.dir, "fixtures", "turn-atomicity-child.ts");
const TOKEN = "recuperacao";
const NOTE_ID = "note_t5";
const CHECK_ID = "chk_t5";
const T0 = 1_700_000_000_000;
const USER_TEXT = `${TOKEN} conversa neutra sobre recuperação de turnos`;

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

function makeTempDir(prefix = "memd-t5-"): string {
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
  config.rag.enabled = false;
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

function setupMemory(projectID: string, sessionID = `ses_${projectID}`) {
  const dir = makeTempDir();
  const setup = setupStore(":memory:", dir, projectID, sessionID);
  return { ...setup, dir, sessionID };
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
  if (!started.enabled) throw new Error(`fixture T5: startTurn rejeitado (${started.rejected ?? ""})`);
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
    assistantText: "resposta",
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

function slotRow(store: Store, slotID: string) {
  return store.get<{
    project_id: string;
    session_id: string;
    user_text: string;
    assistant_text: string;
    branch: string;
    commit_sha: string;
    ts: number;
    reflex_json: string;
    end_hash: string | null;
    extract_hash: string | null;
    extract_result: string | null;
  }>("SELECT project_id, session_id, user_text, assistant_text, branch, commit_sha, ts, reflex_json, end_hash, extract_hash, extract_result FROM slots WHERE id = ?", [slotID])!;
}

function effects(store: Store) {
  return {
    notes: count(store, "SELECT COUNT(*) AS n FROM notes"),
    noteUses: store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = ?", [NOTE_ID])?.use_count ?? -1,
    applications:
      store.get<{ applications: number }>("SELECT applications FROM checklist WHERE id = ?", [CHECK_ID])?.applications ?? -1,
    failuresAfter:
      store.get<{ failures_after: number }>("SELECT failures_after FROM checklist WHERE id = ?", [CHECK_ID])
        ?.failures_after ?? -1,
  };
}

function uniqueFile(dir: string, name: string): string {
  return join(dir, `${name}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
}

function runChildSync(dbPath: string, mode: string, input: unknown, outputPath?: string) {
  const inputPath = uniqueFile(dirname(dbPath), "input");
  writeFileSync(inputPath, JSON.stringify(input));
  return spawnSync(process.execPath, [FIXTURE, dbPath, mode, inputPath, outputPath ?? ""], {
    encoding: "utf8",
    env: { ...process.env, BUN_BE_BUN: "1" },
    timeout: 30_000,
  });
}

function spawnChild(dbPath: string, mode: string, input: unknown, outputPath: string) {
  const inputPath = uniqueFile(dirname(dbPath), "input");
  writeFileSync(inputPath, JSON.stringify(input));
  return Bun.spawn([process.execPath, FIXTURE, dbPath, mode, inputPath, outputPath], {
    env: { ...process.env, BUN_BE_BUN: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function waitForFiles(paths: string[]): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (paths.every((path) => existsSync(path))) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timeout aguardando handshake dos subprocessos");
}

async function startApi(store: Store, config: Config, worker?: { poke: () => void }) {
  const dir = makeTempDir("memd-t5-http-");
  config.tokenFile = join(dir, "token");
  config.db = join(dir, "memoria.db");
  config.backupDir = join(dir, "backups");
  config.git = { ...config.git, enabled: false, repoDir: join(dir, "repos"), syncFromGit: false };
  const server = createApi({ store, config, worker: worker as never });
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
  const get = (path: string) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
  const issue = async (projectID: string, sessionID: string): Promise<string> => {
    const response = await post("/v1/capability/issue", {
      projectID,
      sessionID,
      agent: "software-engineer",
    });
    if (response.status !== 200) throw new Error(`capability issue ${response.status}: ${await response.text()}`);
    return ((await response.json()) as { capability: string }).capability;
  };
  return { server, base, post, get, issue };
}

describe("E5 v0.8 — recuperação, identidade e isolamento (T5.1–T5.23)", () => {
  test("T5.1 mesmo slotID em projetos diferentes é recusado sem mutar slot do dono", () => {
    const { store, project, config, dir } = setupMemory("prj_t5_1", "ses_t5_1");
    const slotID = "slot_shared_t51";
    const started = startTurn(store, config, {
      project: { id: project.id, directory: project.directory },
      sessionID: "ses_t5_1",
      slotID,
      text: "texto do dono",
      branch: "main",
      commit: "abc111",
      ts: T0,
    });
    expect(started.enabled).toBe(true);
    const before = slotRow(store, slotID);
    const effectsBefore = effects(store);
    const otherDir = join(dir, "outro");
    ensureProject(store, { id: "prj_t5_1_other", directory: otherDir });
    ensureSession(store, { sessionID: "ses_t5_other", projectID: "prj_t5_1_other", directory: otherDir });

    const foreignStart = startTurn(store, config, {
      project: { id: "prj_t5_1_other", directory: otherDir },
      sessionID: "ses_t5_other",
      slotID,
      text: "ataque",
      branch: "evil",
      commit: "bad999",
      ts: T0 + 50,
    });
    expect(foreignStart).toMatchObject({ enabled: false, slotID: "", rejected: "slot_ownership_mismatch" });
    expect(slotRow(store, slotID)).toEqual(before);
    expect(effects(store)).toEqual(effectsBefore);
    expect(count(store, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract_turn'")).toBe(0);
    expect(count(store, "SELECT COUNT(*) AS n FROM turn_revisions")).toBe(0);

    const foreignEnd = endTurn(
      store,
      config,
      endInput({ id: "prj_t5_1_other", directory: otherDir }, "ses_t5_other", slotID, {
        userText: "texto do dono",
        ts: T0 + 60,
      }),
    );
    expect(foreignEnd).toMatchObject({ slotID, queued: false, rejected: "slot_ownership_mismatch" });
    expect(slotRow(store, slotID)).toEqual(before);
    expect(count(store, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract_turn'")).toBe(0);
    expect(count(store, "SELECT COUNT(*) AS n FROM turn_revisions")).toBe(0);
  });

  test("T5.2 mesmo slotID em sessões diferentes do mesmo projeto é recusado sem mutar", () => {
    const { store, project, config } = setupMemory("prj_t5_2", "ses_t5_2a");
    const slotID = "slot_shared_t52";
    startTurn(store, config, {
      project: { id: project.id, directory: project.directory },
      sessionID: "ses_t5_2a",
      slotID,
      text: "dono",
      branch: "main",
      ts: T0,
    });
    ensureSession(store, { sessionID: "ses_t5_2b", projectID: project.id, directory: project.directory });
    const before = slotRow(store, slotID);
    const otherStart = startTurn(store, config, {
      project: { id: project.id, directory: project.directory },
      sessionID: "ses_t5_2b",
      slotID,
      text: "invasor",
      ts: T0 + 10,
    });
    expect(otherStart).toMatchObject({ enabled: false, rejected: "slot_ownership_mismatch" });
    expect(slotRow(store, slotID)).toEqual(before);
    const otherEnd = endTurn(
      store,
      config,
      endInput({ id: project.id, directory: project.directory }, "ses_t5_2b", slotID, {
        userText: "dono",
        ts: T0 + 20,
      }),
    );
    expect(otherEnd).toMatchObject({ queued: false, rejected: "slot_ownership_mismatch" });
    expect(slotRow(store, slotID)).toEqual(before);
    expect(count(store, "SELECT COUNT(*) AS n FROM turn_revisions")).toBe(0);
  });

  test("T5.3 reparo legado com ownership divergente é recusado sem criar revisão/job", () => {
    const { store, project, config } = setupMemory("prj_t5_3", "ses_t5_3a");
    const slotID = startSlot(store, config, project, "ses_t5_3a", "m53");
    const input = endInput({ id: project.id, directory: project.directory }, "ses_t5_3a", slotID);
    endTurn(store, config, input);
    // Remove obrigações para simular slot legado (end_hash sem job/rev); efeitos ficam como históricos.
    store.run("DELETE FROM jobs WHERE kind = 'extract_turn'");
    store.run("DELETE FROM turn_revisions WHERE slot_id = ?", [slotID]);
    const before = slotRow(store, slotID);
    expect(before.end_hash).toBeTruthy();
    ensureSession(store, { sessionID: "ses_t5_3b", projectID: project.id, directory: project.directory });
    const foreign = endTurn(
      store,
      config,
      endInput({ id: project.id, directory: project.directory }, "ses_t5_3b", slotID),
    );
    expect(foreign).toMatchObject({ queued: false, rejected: "slot_ownership_mismatch" });
    expect(slotRow(store, slotID)).toEqual(before);
    expect(count(store, "SELECT COUNT(*) AS n FROM turn_revisions")).toBe(0);
    expect(count(store, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract_turn'")).toBe(0);
  });

  test("T5.4 replay com ownership divergente é recusado sem tocar estado", async () => {
    const { store, project, config } = setupMemory("prj_t5_4", "ses_t5_4a");
    const slotID = startSlot(store, config, project, "ses_t5_4a", "m54");
    const input = endInput({ id: project.id, directory: project.directory }, "ses_t5_4a", slotID);
    endTurn(store, config, input);
    const worker = new Worker(store, config);
    await worker.tick();
    const before = {
      slot: slotRow(store, slotID),
      jobs: count(store, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract_turn'"),
      revs: count(store, "SELECT COUNT(*) AS n FROM turn_revisions"),
      effects: effects(store),
    };
    ensureSession(store, { sessionID: "ses_t5_4b", projectID: project.id, directory: project.directory });
    const foreign = endTurn(
      store,
      config,
      endInput({ id: project.id, directory: project.directory }, "ses_t5_4b", slotID),
    );
    expect(foreign).toMatchObject({ queued: false, rejected: "slot_ownership_mismatch" });
    expect({
      slot: slotRow(store, slotID),
      jobs: count(store, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract_turn'"),
      revs: count(store, "SELECT COUNT(*) AS n FROM turn_revisions"),
      effects: effects(store),
    }).toEqual(before);
  });

  test("T5.5 job interrompido mantém attempts coerente e envenena no limite", () => {
    const { store, config } = setupMemory("prj_t5_5");
    const jobID = store.enqueue({ kind: "snapshot_refresh", payload: {} });
    expect(claimJob(store, jobID, T0)).toBe(true);
    expect(store.get<{ state: string; attempts: number }>("SELECT state, attempts FROM jobs WHERE id = ?", [jobID])).toEqual({
      state: "rodando",
      attempts: 1,
    });
    const rec1 = recoverInterruptedJobs(store, config, T0 + 10);
    expect(rec1).toEqual({ requeued: 1, failed: 0 });
    expect(store.get<{ state: string; attempts: number }>("SELECT state, attempts FROM jobs WHERE id = ?", [jobID])).toEqual({
      state: "pendente",
      attempts: 1,
    });
    expect(claimJob(store, jobID, T0 + 20)).toBe(true);
    expect(store.get<{ attempts: number }>("SELECT attempts FROM jobs WHERE id = ?", [jobID])?.attempts).toBe(2);
    store.run("UPDATE jobs SET attempts = ?, state = 'rodando' WHERE id = ?", [MAX_ATTEMPTS, jobID]);
    const rec2 = recoverInterruptedJobs(store, config, T0 + 30);
    expect(rec2).toEqual({ requeued: 0, failed: 1 });
    expect(store.get<{ state: string; attempts: number }>("SELECT state, attempts FROM jobs WHERE id = ?", [jobID])).toEqual({
      state: "falhou",
      attempts: MAX_ATTEMPTS,
    });
    const rec3 = recoverInterruptedJobs(store, config, T0 + 40);
    expect(rec3).toEqual({ requeued: 0, failed: 0 });
    expect(count(store, "SELECT COUNT(*) AS n FROM discard_log WHERE reason = 'job_falhou'")).toBe(1);
  });

  test("T5.6 reconcile repara turno finalizado sem job sem reaplicar efeitos; worker processa", async () => {
    const { store, project, config } = setupMemory("prj_t5_6");
    const slotID = startSlot(store, config, project, "ses_prj_t5_6", "m56");
    store.run("UPDATE slots SET end_hash = ?, updated_at = ? WHERE id = ?", ["rev_legacy_t56", T0 + 50, slotID]);
    const beforeEffects = effects(store);
    const summary = reconcileTurnPipeline(store, config, T0 + 60);
    expect(summary.repairedTurns).toBe(1);
    const revision = store.get<{ effects_applied: number; job_id: string | null; revision: string }>(
      "SELECT effects_applied, job_id, revision FROM turn_revisions WHERE slot_id = ?",
      [slotID],
    );
    expect(revision?.revision).toBe("rev_legacy_t56");
    expect(revision?.effects_applied).toBe(1);
    expect(revision?.job_id).toBeTruthy();
    const job = store.get<{ state: string; dedupe_key: string }>(
      "SELECT state, dedupe_key FROM jobs WHERE kind = 'extract_turn'",
    );
    expect(job?.state).toBe("pendente");
    expect(job?.dedupe_key).toBe(`extract_turn:${slotID}:rev_legacy_t56`);
    expect(effects(store)).toEqual(beforeEffects);
    const worker = new Worker(store, config);
    await worker.tick();
    expect(
      store.get<{ state: string }>("SELECT state FROM jobs WHERE kind = 'extract_turn'")?.state,
    ).toBe("concluido");
    expect(effects(store)).toEqual(beforeEffects);
  });

  test("T5.7 reconcile 3× é idempotente e meta cumulativa fica estável", () => {
    const { store, project, config } = setupMemory("prj_t5_7");
    const slotID = startSlot(store, config, project, "ses_prj_t5_7", "m57");
    store.run("UPDATE slots SET end_hash = ? WHERE id = ?", ["rev_t57", slotID]);
    const s1 = reconcileTurnPipeline(store, config, T0 + 60);
    expect(s1.repairedTurns).toBe(1);
    const state1 = {
      revs: count(store, "SELECT COUNT(*) AS n FROM turn_revisions"),
      jobs: count(store, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract_turn'"),
      metrics: store.metaJson<Record<string, unknown>>("pipeline_metrics", {}),
    };
    const s2 = reconcileTurnPipeline(store, config, T0 + 70);
    const s3 = reconcileTurnPipeline(store, config, T0 + 80);
    expect(s2.repairedTurns).toBe(0);
    expect(s3.repairedTurns).toBe(0);
    expect(s2.revisionsWithoutJob).toBe(0);
    expect(s3.revisionsWithoutJob).toBe(0);
    expect(count(store, "SELECT COUNT(*) AS n FROM turn_revisions")).toBe(state1.revs);
    expect(count(store, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract_turn'")).toBe(state1.jobs);
    const metrics3 = store.metaJson<Record<string, unknown>>("pipeline_metrics", {});
    expect(metrics3.jobsObsolete).toBe(state1.metrics.jobsObsolete);
    expect(metrics3.ownershipDivergences).toBe(state1.metrics.ownershipDivergences);
    expect(metrics3.revisionsInconsistent).toBe(state1.metrics.revisionsInconsistent);
    expect(metrics3.jobsRecovered).toBe(state1.metrics.jobsRecovered);
  });

  test("T5.8 falha terminal do job é preservada; nova revisão cria novo job", async () => {
    const { store, project, config } = setupMemory("prj_t5_8");
    const slotID = startSlot(store, config, project, "ses_prj_t5_8", "m58");
    const first = endTurn(store, config, endInput({ id: project.id, directory: project.directory }, "ses_prj_t5_8", slotID));
    const failedJobID = first.jobID ?? "";
    store.run("UPDATE jobs SET state = 'falhou', last_error = 'falha_terminal', updated_at = ? WHERE id = ?", [
      T0 + 200,
      failedJobID,
    ]);
    reconcileTurnPipeline(store, config, T0 + 210);
    expect(store.get<{ state: string }>("SELECT state FROM jobs WHERE id = ?", [failedJobID])?.state).toBe("falhou");
    expect(count(store, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract_turn'")).toBe(1);
    endTurn(
      store,
      config,
      endInput({ id: project.id, directory: project.directory }, "ses_prj_t5_8", slotID, {
        assistantText: "R2",
        ts: T0 + 300,
      }),
    );
    const jobs = store.all<{ id: string; state: string }>(
      "SELECT id, state FROM jobs WHERE kind = 'extract_turn' ORDER BY rowid ASC",
    );
    expect(jobs.length).toBe(2);
    expect(jobs.find((job) => job.id === failedJobID)?.state).toBe("falhou");
    expect(jobs.some((job) => job.id !== failedJobID && job.state === "pendente")).toBe(true);
  });

  test("T5.9 expectedRevision/ownership/end_hash nulo/slot inexistente retornam skipped sem mutar", async () => {
    const { store, project, config } = setupMemory("prj_t5_9");
    const slotID = startSlot(store, config, project, "ses_prj_t5_9", "m59");
    const before = slotRow(store, slotID);
    const notAvailable = await extractTurn(store, config, "slot_inexistente_t59");
    expect(notAvailable).toMatchObject({ skipped: true, skipReason: "slot_inexistente" });
    const nullEnd = await extractTurn(store, config, slotID, "rev_qualquer");
    expect(nullEnd).toMatchObject({ skipped: true, skipReason: "end_hash_nulo" });
    store.run("UPDATE slots SET end_hash = ? WHERE id = ?", ["rev_actual_t59", slotID]);
    const mismatch = await extractTurn(store, config, slotID, "rev_old_t59");
    expect(mismatch).toMatchObject({ skipped: true, skipReason: "revisao_divergente" });
    const ownerSkip = await extractTurn(store, config, slotID, "rev_actual_t59", { projectID: "prj_outro" });
    expect(ownerSkip).toMatchObject({ skipped: true, skipReason: "ownership_divergente" });
    const sessionSkip = await extractTurn(store, config, slotID, "rev_actual_t59", { sessionID: "ses_outra" });
    expect(sessionSkip).toMatchObject({ skipped: true, skipReason: "ownership_divergente" });
    const after = slotRow(store, slotID);
    expect(after.extract_hash).toBe(before.extract_hash);
    expect(after.extract_result).toBe(before.extract_result);
    expect(effects(store).notes).toBe(1);
  });

  test("T5.10 duas revisões concorrentes diferentes mantêm invariantes finais e worker aplica só a final", async () => {
    const dir = makeTempDir("memd-t5-10-");
    const dbPath = join(dir, "memoria.db");
    const { store, project, config, sessionID } = setupStore(dbPath, dir, "prj_t5_10", "ses_t5_10") as ReturnType<typeof setupStore> & { sessionID?: string };
    void sessionID;
    const slotID = startSlot(store, config, project, "ses_t5_10", "m510");
    store.close();
    const goPath = join(dir, "go");
    const ready1 = join(dir, "ready1");
    const ready2 = join(dir, "ready2");
    const base = endInput(project, "ses_t5_10", slotID);
    const input1 = { ...base, assistantText: "R1", ts: T0 + 10, handshake: { readyPath: ready1, goPath } };
    const input2 = { ...base, assistantText: "R2", ts: T0 + 20, handshake: { readyPath: ready2, goPath } };
    const out1 = join(dir, "out1.json");
    const out2 = join(dir, "out2.json");
    const p1 = spawnChild(dbPath, "concurrent", input1, out1);
    const p2 = spawnChild(dbPath, "concurrent", input2, out2);
    await waitForFiles([ready1, ready2]);
    writeFileSync(goPath, "go");
    expect(await Promise.all([p1.exited, p2.exited])).toEqual([0, 0]);
    const reopened = new Store(dbPath);
    stores.push(reopened);
    const slot = slotRow(reopened, slotID);
    expect(slot.end_hash).toBeTruthy();
    const revs = reopened.all<{ id: string; revision: string; job_id: string | null }>(
      "SELECT id, revision, job_id FROM turn_revisions WHERE slot_id = ? ORDER BY revision_seq ASC",
      [slotID],
    );
    expect(revs.length).toBe(2);
    const job = reopened.get<{ id: string; state: string; dedupe_key: string | null; payload: string }>(
      "SELECT id, state, dedupe_key, payload FROM jobs WHERE kind = 'extract_turn'",
    );
    expect(job?.dedupe_key).toBe(`extract_turn:${slotID}:${slot.end_hash}`);
    expect((JSON.parse(job?.payload ?? "{}") as { revision?: string }).revision).toBe(slot.end_hash ?? "");
    const currentRev = revs.find((rev) => rev.revision === slot.end_hash);
    expect(currentRev?.job_id).toBe(job?.id);
    for (const old of revs.filter((rev) => rev.revision !== slot.end_hash)) {
      expect(old.job_id).toBeNull();
    }
    expect(count(reopened, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract_turn'")).toBe(1);
    expect(slot.extract_hash).toBeNull();
    const worker = new Worker(reopened, config);
    await worker.tick();
    expect(
      reopened.get<{ state: string }>("SELECT state FROM jobs WHERE id = ?", [job?.id ?? ""])?.state,
    ).toBe("concluido");
    expect(slotRow(reopened, slotID).extract_hash).toBeTruthy();
    expect(effects(reopened)).toMatchObject({ noteUses: 2, applications: 2, failuresAfter: 2 });
  });

  test("T5.11 R1→R2→R1 limpa cache de R2, não reaplica efeitos nem duplica notas/job concluído", async () => {
    const { store, project, config } = setupMemory("prj_t5_11");
    const slotID = startSlot(store, config, project, "ses_prj_t5_11", "m511");
    const inputR1 = endInput({ id: project.id, directory: project.directory }, "ses_prj_t5_11", slotID, {
      assistantText: "R1",
      ts: T0 + 10,
    });
    endTurn(store, config, inputR1);
    const worker = new Worker(store, config);
    await worker.tick();
    expect(slotRow(store, slotID).extract_hash).toBeTruthy();
    endTurn(
      store,
      config,
      endInput({ id: project.id, directory: project.directory }, "ses_prj_t5_11", slotID, {
        assistantText: "R2",
        ts: T0 + 20,
      }),
    );
    await worker.tick();
    const beforeRevert = effects(store);
    const notesBefore = count(store, "SELECT COUNT(*) AS n FROM notes");
    const revert = endTurn(store, config, inputR1);
    expect(revert.queued).toBe(false);
    const slot = slotRow(store, slotID);
    expect(slot.extract_hash).toBeNull();
    expect(slot.extract_result).toBeNull();
    expect(effects(store)).toEqual(beforeRevert);
    expect(count(store, "SELECT COUNT(*) AS n FROM notes")).toBe(notesBefore);
    expect(count(store, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract_turn'")).toBe(2);
    expect(count(store, "SELECT COUNT(*) AS n FROM turn_revisions WHERE slot_id = ?", [slotID])).toBe(2);
    const r1Job = store.get<{ state: string }>(
      "SELECT state FROM jobs WHERE dedupe_key = ?",
      [`extract_turn:${slotID}:${slot.end_hash}`],
    );
    expect(r1Job?.state).toBe("concluido");
  });

  test("T5.12 identidade do plugin estável sob compactação com id/tempo (fallback sem id/tempo documentado)", async () => {
    const { turnIdentity, storedTurnIdentity } = await import("../../plugin/src/messages.ts");
    const msg = (id?: string, created?: number) => ({
      role: "user",
      ...(id ? { id } : {}),
      ...(created !== undefined ? { time: { created } } : {}),
      content: [{ type: "text", text: "mesmo texto" }],
    });
    const full = [msg("m1", 1), { role: "assistant", content: [{ type: "text", text: "a" }] }, msg("m2", 3)];
    const compacted = [msg("m2", 3)];
    expect(turnIdentity(full, "ses")).toBe(turnIdentity(compacted, "ses"));
    const noIdA = [msg(undefined, 10)];
    const noIdCompacted = [{ role: "assistant", content: [{ type: "text", text: "x" }] }, msg(undefined, 10)];
    expect(turnIdentity(noIdA, "ses")).toBe(turnIdentity(noIdCompacted, "ses"));
    const fallbackA = [msg(undefined, undefined)];
    const fallbackB = [
      { role: "assistant", content: [{ type: "text", text: "x" }] },
      msg(undefined, undefined),
    ];
    expect(turnIdentity(fallbackA, "ses")).not.toBe(turnIdentity(fallbackB, "ses"));
    const stored: Array<Record<string, unknown>> = [
      { type: "user", id: "s1", time: { created: 1 }, text: "mesmo" },
      { type: "assistant", content: [{ type: "text", text: "r" }], time: { created: 2 } },
      { type: "user", id: "s2", time: { created: 3 }, text: "mesmo" },
    ];
    expect(storedTurnIdentity(stored as never, "ses")).toBe(turnIdentity([msg("s2", 3)], "ses"));
  });

  test("T5.13 reinício do serviço com mesmo messageID reutiliza slot e não duplica turno/job/efeitos", () => {
    const dir = makeTempDir("memd-t5-13-");
    const dbPath = join(dir, "memoria.db");
    const first = setupStore(dbPath, dir, "prj_t5_13", "ses_t5_13");
    const started1 = startTurn(first.store, first.config, {
      project: { id: first.project.id, directory: first.project.directory },
      sessionID: "ses_t5_13",
      messageID: "m513",
      text: USER_TEXT,
      ts: T0,
    });
    expect(started1.enabled).toBe(true);
    first.store.close();
    const reopened = new Store(dbPath);
    stores.push(reopened);
    const started2 = startTurn(reopened, first.config, {
      project: { id: first.project.id, directory: first.project.directory },
      sessionID: "ses_t5_13",
      messageID: "m513",
      text: USER_TEXT,
      ts: T0 + 5,
    });
    expect(started2.slotID).toBe(started1.slotID);
    expect(count(reopened, "SELECT COUNT(*) AS n FROM slots")).toBe(1);
    const ended = endTurn(
      reopened,
      first.config,
      endInput({ id: first.project.id, directory: first.project.directory }, "ses_t5_13", started1.slotID),
    );
    expect(ended.queued).toBe(true);
    expect(count(reopened, "SELECT COUNT(*) AS n FROM turn_revisions")).toBe(1);
    expect(count(reopened, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract_turn'")).toBe(1);
    expect(effects(reopened)).toMatchObject({ noteUses: 1, applications: 1, failuresAfter: 1 });
  });

  test("T5.14 HTTP real com worker instrumentado: poke pós-commit, replay elegível, backoff sem poke", async () => {
    const { store, project, config } = setupMemory("prj_t5_14", "ses_t5_14");
    let pokes = 0;
    let sawCommitted = false;
    let slotSeen = "";
    const worker = {
      poke: () => {
        pokes++;
        slotSeen = slotSeen || "";
        if (slotSeen) {
          const slot = slotRow(store, slotSeen);
          const job = store.get<{ id: string }>(
            "SELECT id FROM jobs WHERE kind = 'extract_turn' AND state = 'pendente' AND project_id = ?",
            [project.id],
          );
          if (slot?.end_hash && job) sawCommitted = true;
        }
      },
    };
    const api = await startApi(store, config, worker);
    try {
      const cap = await api.issue(project.id, "ses_t5_14");
      const startRes = await api.post(
        "/v1/turn/start",
        {
          project: { id: project.id, directory: project.directory },
          sessionID: "ses_t5_14",
          messageID: "m514",
          text: USER_TEXT,
        },
        cap,
      );
      expect(startRes.status).toBe(200);
      const started = (await startRes.json()) as { slotID: string };
      slotSeen = started.slotID;
      const endBody = {
        project: { id: project.id, directory: project.directory },
        sessionID: "ses_t5_14",
        slotID: started.slotID,
        userText: USER_TEXT,
        assistantText: "http",
        ts: T0 + 10,
      };
      const endRes = await api.post("/v1/turn/end", endBody, cap);
      expect(endRes.status).toBe(200);
      const endData = (await endRes.json()) as { queued: boolean };
      expect(endData.queued).toBe(true);
      expect(pokes).toBe(1);
      expect(sawCommitted).toBe(true);

      // Replay com job pendente elegível -> poke novamente.
      const replayRes = await api.post("/v1/turn/end", endBody, cap);
      expect(replayRes.status).toBe(200);
      expect(((await replayRes.json()) as { idempotent?: boolean }).idempotent).toBe(true);
      expect(pokes).toBe(2);

      // Backoff futuro: não faz poke.
      store.run("UPDATE jobs SET run_after = ? WHERE kind = 'extract_turn'", [now() + 100_000]);
      const futureReplay = await api.post("/v1/turn/end", endBody, cap);
      expect(futureReplay.status).toBe(200);
      expect(pokes).toBe(2);
    } finally {
      await new Promise<void>((resolve) => api.server.close(() => resolve()));
    }
  });

  test("T5.15 HTTP rollback sem poke quando INSERT jobs falha", async () => {
    const { store, project, config } = setupMemory("prj_t5_15", "ses_t5_15");
    let pokes = 0;
    const worker = { poke: () => { pokes++; } };
    const api = await startApi(store, config, worker);
    try {
      const cap = await api.issue(project.id, "ses_t5_15");
      const startRes = await api.post(
        "/v1/turn/start",
        {
          project: { id: project.id, directory: project.directory },
          sessionID: "ses_t5_15",
          messageID: "m515",
          text: USER_TEXT,
        },
        cap,
      );
      const started = (await startRes.json()) as { slotID: string };
      const originalRun = store.run.bind(store);
      store.run = ((...args: Parameters<Store["run"]>) => {
        const sql = String(args[0] ?? "");
        if (/INSERT\s+INTO\s+jobs/i.test(sql)) throw new Error("falha_http_job");
        return originalRun(...args);
      }) as Store["run"];
      const endRes = await api.post(
        "/v1/turn/end",
        {
          project: { id: project.id, directory: project.directory },
          sessionID: "ses_t5_15",
          slotID: started.slotID,
          userText: USER_TEXT,
          assistantText: "http",
        },
        cap,
      );
      store.run = originalRun as unknown as Store["run"];
      expect(endRes.status).toBeGreaterThanOrEqual(400);
      expect(pokes).toBe(0);
      const slot = slotRow(store, started.slotID);
      expect(slot?.end_hash).toBeNull();
      expect(count(store, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract_turn'")).toBe(0);
      expect(count(store, "SELECT COUNT(*) AS n FROM turn_revisions")).toBe(0);
    } finally {
      await new Promise<void>((resolve) => api.server.close(() => resolve()));
    }
  });

  test("T5.16 banco legado sem turn_revisions: Store migra, reconcile repara e replay é idempotente", async () => {
    const dir = makeTempDir("memd-t5-16-");
    const dbPath = join(dir, "legacy.db");
    const raw = new Database(dbPath, { create: true });
    raw.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, directory TEXT NOT NULL, remote TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '', guide_text TEXT, excluded INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, directory TEXT NOT NULL, stable_text TEXT, stable_hash TEXT, stable_tokens INTEGER, created_at INTEGER NOT NULL, last_turn_at INTEGER);
      CREATE TABLE slots (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, session_id TEXT NOT NULL, message_id TEXT,
        turn_index INTEGER NOT NULL DEFAULT 0, ts INTEGER NOT NULL, branch TEXT NOT NULL DEFAULT '',
        commit_sha TEXT NOT NULL DEFAULT '', user_text TEXT NOT NULL DEFAULT '', assistant_text TEXT NOT NULL DEFAULT '',
        actions_text TEXT NOT NULL DEFAULT '', tools_json TEXT NOT NULL DEFAULT '[]', files_json TEXT NOT NULL DEFAULT '[]',
        commands_json TEXT NOT NULL DEFAULT '[]', errors_json TEXT NOT NULL DEFAULT '[]', usage_json TEXT NOT NULL DEFAULT '{}',
        reflex_json TEXT NOT NULL DEFAULT '[]', consolidated INTEGER NOT NULL DEFAULT 0, end_hash TEXT, created_at INTEGER NOT NULL
      );
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, project_id TEXT, session_id TEXT, payload TEXT NOT NULL DEFAULT '{}',
        state TEXT NOT NULL DEFAULT 'pendente', attempts INTEGER NOT NULL DEFAULT 0, run_after INTEGER NOT NULL,
        last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
    `);
    const userText = "legado texto";
    const assistantText = "legado resposta";
    const endHash = sha1(
      JSON.stringify({
        userText,
        assistantText,
        actions: [],
        tools: [],
        files: [],
        commands: [],
        errors: [],
        checklistIDs: [],
        failed: false,
      }),
    );
    raw.query("INSERT INTO projects(id, directory, remote, name, guide_text, excluded, created_at) VALUES(?, ?, '', 'legacy', NULL, 0, ?)").run(
      "prj_t5_16",
      dir,
      T0,
    );
    raw.query("INSERT INTO sessions(id, project_id, directory, stable_text, stable_hash, stable_tokens, created_at, last_turn_at) VALUES(?, ?, ?, NULL, NULL, NULL, ?, NULL)").run(
      "ses_t5_16",
      "prj_t5_16",
      dir,
      T0,
    );
    raw.query(
      `INSERT INTO slots(id, project_id, session_id, message_id, turn_index, ts, branch, commit_sha, user_text,
                         assistant_text, actions_text, tools_json, files_json, commands_json, errors_json, usage_json,
                         reflex_json, consolidated, end_hash, created_at)
       VALUES(?, ?, ?, NULL, 1, ?, '', '', ?, ?, '', '[]', '[]', '[]', '[]', '{}', '[]', 0, ?, ?)`,
    ).run("slot_legacy_t516", "prj_t5_16", "ses_t5_16", T0, userText, assistantText, endHash, T0);
    raw.close();

    const store = new Store(dbPath);
    stores.push(store);
    expect(
      store.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'turn_revisions'")?.name,
    ).toBe("turn_revisions");
    const jobColumns = store.all<{ name: string }>("PRAGMA table_info(jobs)").map((column) => column.name);
    expect(jobColumns).toContain("dedupe_key");
    const config = baseConfig();
    const summary = reconcileTurnPipeline(store, config, T0 + 100);
    expect(summary.repairedTurns).toBe(1);
    const worker = new Worker(store, config);
    await worker.tick();
    expect(
      store.get<{ state: string }>("SELECT state FROM jobs WHERE kind = 'extract_turn'")?.state,
    ).toBe("concluido");
    const replay = endTurn(store, config, {
      project: { id: "prj_t5_16", directory: dir },
      sessionID: "ses_t5_16",
      slotID: "slot_legacy_t516",
      userText,
      assistantText,
      ts: T0 + 150,
    });
    expect(replay).toEqual({
      slotID: "slot_legacy_t516",
      queued: false,
      reused: true,
      idempotent: true,
    });
  });

  test("T5.17 banco legado sem jobs.dedupe_key preserva job legado e adiciona coluna/índice", () => {
    const dir = makeTempDir("memd-t5-17-");
    const dbPath = join(dir, "legacy.db");
    const raw = new Database(dbPath, { create: true });
    raw.exec(`
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, project_id TEXT, session_id TEXT, payload TEXT NOT NULL DEFAULT '{}',
        state TEXT NOT NULL DEFAULT 'pendente', attempts INTEGER NOT NULL DEFAULT 0, run_after INTEGER NOT NULL,
        last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
    `);
    raw.query(
      "INSERT INTO jobs(id, kind, project_id, session_id, payload, state, attempts, run_after, last_error, created_at, updated_at) VALUES(?, 'legacy_kind', NULL, NULL, '{}', 'pendente', 0, ?, NULL, ?, ?)",
    ).run("job_legacy_t517", T0, T0, T0);
    raw.close();
    const store = new Store(dbPath);
    stores.push(store);
    const columns = store.all<{ name: string }>("PRAGMA table_info(jobs)").map((column) => column.name);
    expect(columns).toContain("dedupe_key");
    const index = store.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'jobs_kind_dedupe'",
    );
    expect(index?.name).toBe("jobs_kind_dedupe");
    expect(store.get<{ dedupe_key: string | null }>("SELECT dedupe_key FROM jobs WHERE id = ?", ["job_legacy_t517"])).toEqual({
      dedupe_key: null,
    });
    const first = store.enqueue({ kind: "extract_turn", payload: { slotID: "s" }, dedupeKey: "k1" });
    const second = store.enqueue({ kind: "extract_turn", payload: { slotID: "s" }, dedupeKey: "k1" });
    expect(second).toBe(first);
  });

  test("T5.18 trabalho obsoleto durante chamada auxiliar: R1 descartado, R2 aplicado", async () => {
    const { store, project, config } = setupMemory("prj_t5_18", "ses_t5_18");
    config.llm.enabled = true;
    config.llm.provider = "deepseek";
    config.llm.modelID = "fake";
    config.llm.skipTrivialTurns = false;
    config.llm.maxAuxCallsPerDay = 100;
    config.llm.maxAuxTokensPerDay = 1_000_000;
    config.llm.apiKeyEnv = "MEMD_T5_FAKE_KEY";
    const previous = process.env.MEMD_T5_FAKE_KEY;
    process.env.MEMD_T5_FAKE_KEY = "fake";
    const sharedText = "Texto compartilhado sobre estado do turno para evidência local.";
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        requests++;
        const current = requests;
        if (current === 1) {
          markStarted();
          await gate;
        }
        const content = JSON.stringify({
          notes: [
            {
              statement: current === 1 ? "Nota R1 obsoleta" : "Nota R2 válida",
              type: "fato",
              scope: "projeto",
              evidence: sharedText,
            },
          ],
          tasks: current === 1 ? [{ title: "Tarefa R1 obsoleta" }] : [],
        });
        return Response.json({
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 11, completion_tokens: 7, cost: 0.0123 },
        });
      },
    });
    try {
      config.llm.apiBase = `http://127.0.0.1:${server.port}`;
      const slotID = startSlot(store, config, project, "ses_t5_18", "m518", sharedText, T0);
      endTurn(
        store,
        config,
        endInput({ id: project.id, directory: project.directory }, "ses_t5_18", slotID, {
          userText: sharedText,
          assistantText: "R1",
          ts: T0 + 10,
        }),
      );
      const worker = new Worker(store, config);
      const processing = worker.tick();
      await started;
      endTurn(
        store,
        config,
        endInput({ id: project.id, directory: project.directory }, "ses_t5_18", slotID, {
          userText: sharedText,
          assistantText: "R2",
          ts: T0 + 20,
        }),
      );
      release();
      await processing;
      const statements = store.all<{ statement: string }>("SELECT statement FROM notes").map((row) => row.statement);
      expect(statements.some((statement) => statement.includes("R1"))).toBe(false);
      expect(statements.some((statement) => statement.includes("R2"))).toBe(true);
      expect(count(store, "SELECT COUNT(*) AS n FROM tasks WHERE title LIKE '%R1%'")).toBe(0);
      expect(slotRow(store, slotID).extract_hash).toBeTruthy();
    } finally {
      release();
      server.stop(true);
      if (previous === undefined) delete process.env.MEMD_T5_FAKE_KEY;
      else process.env.MEMD_T5_FAKE_KEY = previous;
    }
  });

  test("T5.19 consumo de chamada descartada é contabilizado com applied=0, sem crédito e sem duplicar", async () => {
    const { store, project, config } = setupMemory("prj_t5_19", "ses_t5_19");
    config.llm.enabled = true;
    config.llm.provider = "deepseek";
    config.llm.modelID = "fake";
    config.llm.skipTrivialTurns = false;
    config.llm.maxAuxCallsPerDay = 100;
    config.llm.maxAuxTokensPerDay = 1_000_000;
    config.llm.apiKeyEnv = "MEMD_T5_FAKE_KEY";
    const previous = process.env.MEMD_T5_FAKE_KEY;
    process.env.MEMD_T5_FAKE_KEY = "fake";
    const sharedText = "Texto compartilhado para contabilização de chamada auxiliar local.";
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        requests++;
        const current = requests;
        if (current === 1) {
          markStarted();
          await gate;
        }
        const content = JSON.stringify({
          notes: [],
          tasks: [],
        });
        return Response.json({
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 13, completion_tokens: 9, cost_usd: 0.0456 },
        });
      },
    });
    try {
      config.llm.apiBase = `http://127.0.0.1:${server.port}`;
      const slotID = startSlot(store, config, project, "ses_t5_19", "m519", sharedText, T0);
      endTurn(
        store,
        config,
        endInput({ id: project.id, directory: project.directory }, "ses_t5_19", slotID, {
          userText: sharedText,
          assistantText: "R1",
          ts: T0 + 10,
        }),
      );
      const r1Revision = slotRow(store, slotID).end_hash ?? "";
      const worker = new Worker(store, config);
      const processing = worker.tick();
      await started;
      endTurn(
        store,
        config,
        endInput({ id: project.id, directory: project.directory }, "ses_t5_19", slotID, {
          userText: sharedText,
          assistantText: "R2",
          ts: T0 + 20,
        }),
      );
      release();
      await processing;

      const calls = store.all<{
        id: string;
        applied: number;
        finish: string;
        discard_reason: string | null;
        revision: string | null;
        slot_id: string | null;
        input_tokens: number;
        output_tokens: number;
        cost_usd: number;
      }>(
        "SELECT id, applied, finish, discard_reason, revision, slot_id, input_tokens, output_tokens, cost_usd FROM model_calls WHERE source = 'extract_turn' ORDER BY rowid ASC",
      );
      expect(calls.length).toBe(2);
      const discarded = calls.find((call) => call.applied === 0);
      const applied = calls.find((call) => call.applied === 1);
      expect(discarded).toBeTruthy();
      expect(discarded).toMatchObject({
        finish: "discarded",
        discard_reason: "revisao_divergente",
        revision: r1Revision,
        slot_id: slotID,
        input_tokens: 13,
        output_tokens: 9,
        cost_usd: 0.0456,
      });
      expect(applied).toMatchObject({ finish: "ok", discard_reason: null, slot_id: slotID });
      expect(auxUsageToday(store, config).calls).toBe(2);
      // reconcile/replay não duplicam contabilização
      reconcileTurnPipeline(store, config, now());
      expect(count(store, "SELECT COUNT(*) AS n FROM model_calls WHERE source = 'extract_turn'")).toBe(2);
      expect(effects(store).notes).toBe(1);
    } finally {
      release();
      server.stop(true);
      if (previous === undefined) delete process.env.MEMD_T5_FAKE_KEY;
      else process.env.MEMD_T5_FAKE_KEY = previous;
    }
  });

  test("T5.20 excluído/forgotten/privacy: reconcile respeita exclusões e órfãos; provider não é chamado sob privacy", async () => {
    const { store, project, config } = setupMemory("prj_t5_20", "ses_t5_20");
    // Projeto excluído.
    const excludedDir = makeTempDir("memd-t5-20-ex-");
    ensureProject(store, { id: "prj_t5_20_excluded", directory: excludedDir });
    store.run("UPDATE projects SET excluded = 1 WHERE id = ?", ["prj_t5_20_excluded"]);
    store.run(
      `INSERT INTO slots(id, project_id, session_id, ts, user_text, assistant_text, created_at, end_hash)
       VALUES(?, ?, ?, ?, ?, '', ?, ?)`,
      ["slot_t520_ex", "prj_t5_20_excluded", "ses_ex", T0, "segredo_t520", T0, "rev_ex"],
    );
    // Projeto restrito por config.exclude.
    const excludedByConfig = makeTempDir("memd-t5-20-cfg-");
    ensureProject(store, { id: "prj_t5_20_cfg", directory: excludedByConfig });
    store.run(
      `INSERT INTO slots(id, project_id, session_id, ts, user_text, assistant_text, created_at, end_hash)
       VALUES(?, ?, ?, ?, ?, '', ?, ?)`,
      ["slot_t520_cfg", "prj_t5_20_cfg", "ses_cfg", T0, "segredo_cfg", T0, "rev_cfg"],
    );
    const configExclude = { ...config, exclude: [excludedByConfig] };
    // Revisão órfã (slot removido/inexistente).
    store.run(
      `INSERT INTO turn_revisions(id, slot_id, project_id, session_id, revision, revision_seq, effects_applied, job_id, created_at)
       VALUES('trv_orphan_t520', 'slot_removido_t520', ?, 'ses', 'rev_orphan', 1, 1, NULL, ?)`,
      [project.id, T0],
    );
    const summary = reconcileTurnPipeline(store, configExclude, T0 + 100);
    expect(summary.skippedExcluded).toBeGreaterThanOrEqual(2);
    expect(summary.skippedMissingProject).toBe(0);
    expect(summary.revisionsInconsistent).toBeGreaterThanOrEqual(1);
    expect(count(store, "SELECT COUNT(*) AS n FROM jobs WHERE project_id IN ('prj_t5_20_excluded','prj_t5_20_cfg')")).toBe(0);
    expect(
      store.get<{ id: string }>("SELECT id FROM turn_revisions WHERE id = 'trv_orphan_t520'")?.id,
    ).toBe("trv_orphan_t520");
    expect(count(store, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract_turn' AND payload LIKE '%slot_removido_t520%'")).toBe(0);

    // Privacy restrita: provider local não é chamado, determinístico segue.
    const { store: pstore, project: pproject, config: pconfig } = setupMemory("prj_t5_20_priv", "ses_t5_20_priv");
    pconfig.llm.enabled = true;
    pconfig.llm.provider = "deepseek";
    pconfig.llm.modelID = "fake";
    pconfig.llm.skipTrivialTurns = false;
    pconfig.llm.apiKeyEnv = "MEMD_T5_PRIV_KEY";
    pconfig.llm.apiBase = "http://127.0.0.1:1";
    pconfig.privacy.restricted = true;
    process.env.MEMD_T5_PRIV_KEY = "fake";
    let called = 0;
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        called++;
        return Response.json({ choices: [{ message: { content: "{}" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
      },
    });
    try {
      pconfig.llm.apiBase = `http://127.0.0.1:${srv.port}`;
      const slotID = startSlot(pstore, pconfig, pproject, "ses_t5_20_priv", "m520p");
      endTurn(pstore, pconfig, endInput({ id: pproject.id, directory: pproject.directory }, "ses_t5_20_priv", slotID));
      const worker = new Worker(pstore, pconfig);
      await worker.tick();
      expect(called).toBe(0);
      expect(slotRow(pstore, slotID).extract_hash).toBeTruthy();
    } finally {
      srv.stop(true);
      delete process.env.MEMD_T5_PRIV_KEY;
    }
  });

  test("T5.21 backoff e rate limit são respeitados; provider só é chamado após liberar", async () => {
    const { store, project, config } = setupMemory("prj_t5_21", "ses_t5_21");
    config.llm.enabled = true;
    config.llm.provider = "deepseek";
    config.llm.modelID = "fake";
    config.llm.skipTrivialTurns = false;
    config.llm.apiKeyEnv = "MEMD_T5_21_KEY";
    config.llm.maxAuxCallsPerDay = 100;
    config.llm.maxAuxTokensPerDay = 1_000_000;
    process.env.MEMD_T5_21_KEY = "fake";
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        requests++;
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ notes: [], tasks: [] }) } }],
          usage: { prompt_tokens: 5, completion_tokens: 5 },
        });
      },
    });
    try {
      config.llm.apiBase = `http://127.0.0.1:${server.port}`;
      const slotID = startSlot(store, config, project, "ses_t5_21", "m521");
      const first = endTurn(
        store,
        config,
        endInput({ id: project.id, directory: project.directory }, "ses_t5_21", slotID),
      );
      const jobID = first.jobID ?? "";
      store.run("UPDATE jobs SET run_after = ? WHERE id = ?", [now() + 60_000, jobID]);
      const worker = new Worker(store, config);
      const tick1 = await worker.tick();
      expect(tick1.processed).toBe(0);
      expect(store.get<{ run_after: number }>("SELECT run_after FROM jobs WHERE id = ?", [jobID])?.run_after).toBeGreaterThan(now());
      expect(requests).toBe(0);

      // Rate limit ativo: job disponível processa sem chamar provider.
      store.run(
        "INSERT INTO meta(key, value) VALUES('llm_state', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [JSON.stringify({ until: now() + 60_000, reason: "rate", provider: "deepseek", model: "fake" })],
      );
      store.run("UPDATE jobs SET run_after = ? WHERE id = ?", [now() - 1, jobID]);
      const tick2 = await worker.tick();
      expect(tick2.processed).toBeGreaterThanOrEqual(1);
      expect(requests).toBe(0);
      expect(store.get<{ state: string }>("SELECT state FROM jobs WHERE id = ?", [jobID])?.state).toBe("concluido");

      // Libera bloqueio; nova revisão chama provider.
      store.run("DELETE FROM meta WHERE key = 'llm_state'");
      endTurn(
        store,
        config,
        endInput({ id: project.id, directory: project.directory }, "ses_t5_21", slotID, {
          assistantText: "R2",
          ts: T0 + 200,
        }),
      );
      const tick3 = await worker.tick();
      expect(tick3.processed).toBeGreaterThanOrEqual(1);
      expect(requests).toBeGreaterThanOrEqual(1);
    } finally {
      server.stop(true);
      delete process.env.MEMD_T5_21_KEY;
    }
  });

  test("T5.22 concorrência determinística por handshake de arquivos mantém 1 job/1 revisão/efeitos 1×", async () => {
    const dir = makeTempDir("memd-t5-22-");
    const dbPath = join(dir, "memoria.db");
    const { store, project, config } = setupStore(dbPath, dir, "prj_t5_22", "ses_t5_22");
    const slotID = startSlot(store, config, project, "ses_t5_22", "m522");
    store.close();
    const goPath = join(dir, "go");
    const ready1 = join(dir, "ready1");
    const ready2 = join(dir, "ready2");
    const base = endInput(project, "ses_t5_22", slotID);
    const input1 = { ...base, handshake: { readyPath: ready1, goPath } };
    const input2 = { ...base, handshake: { readyPath: ready2, goPath } };
    const p1 = spawnChild(dbPath, "concurrent", input1, join(dir, "o1.json"));
    const p2 = spawnChild(dbPath, "concurrent", input2, join(dir, "o2.json"));
    await waitForFiles([ready1, ready2]);
    writeFileSync(goPath, "go");
    expect(await Promise.all([p1.exited, p2.exited])).toEqual([0, 0]);
    const reopened = new Store(dbPath);
    stores.push(reopened);
    expect(slotRow(reopened, slotID).end_hash).toBeTruthy();
    expect(count(reopened, "SELECT COUNT(*) AS n FROM turn_revisions WHERE slot_id = ?", [slotID])).toBe(1);
    expect(count(reopened, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract_turn'")).toBe(1);
    expect(effects(reopened)).toMatchObject({ noteUses: 1, applications: 1, failuresAfter: 1 });
  });

  test("T5.23 pipelineDiagnostics e /v1/status.pipeline são sanitizados e refletem contadores", async () => {
    const { store, project, config } = setupMemory("prj_t5_23", "ses_t5_23");
    // Turno órfão (será reparado) + job terminal falhou + job obsoleto + job ownership divergente + model_call descartada.
    const slotID = startSlot(store, config, project, "ses_t5_23", "m523");
    store.run("UPDATE slots SET end_hash = ? WHERE id = ?", ["rev_t523", slotID]);
    store.run("UPDATE slots SET user_text = ? WHERE id = ?", ["segredo_texto_unico_t523", slotID]);
    store.run(
      "INSERT INTO jobs(id, kind, project_id, session_id, payload, state, attempts, run_after, created_at, updated_at) VALUES(?, 'legacy_test', NULL, NULL, '{}', 'falhou', 1, ?, ?, ?)",
      ["job_failed_t523", T0, T0, T0],
    );
    store.run(
      "INSERT INTO jobs(id, kind, project_id, session_id, payload, state, attempts, run_after, created_at, updated_at) VALUES(?, 'extract_turn', ?, ?, ?, 'pendente', 0, ?, ?, ?)",
      [
        "job_obsolete_t523",
        project.id,
        "ses_t5_23",
        JSON.stringify({ slotID, revision: "rev_old_t523" }),
        T0 + 500_000,
        T0,
        T0,
      ],
    );
    store.run(
      "INSERT INTO jobs(id, kind, project_id, session_id, payload, state, attempts, run_after, created_at, updated_at) VALUES(?, 'extract_turn', ?, ?, ?, 'pendente', 0, ?, ?, ?)",
      [
        "job_owner_t523",
        "prj_outro_t523",
        "ses_outro_t523",
        JSON.stringify({ slotID, revision: "rev_t523" }),
        T0 + 500_000,
        T0,
        T0,
      ],
    );
    store.run(
      `INSERT INTO turn_revisions(id, slot_id, project_id, session_id, revision, revision_seq, effects_applied, job_id, created_at)
       VALUES('trv_orphan_t523', 'slot_missing_t523', ?, 'ses', 'rev_orph', 1, 1, NULL, ?)`,
      [project.id, T0],
    );
    store.run(
      `INSERT INTO model_calls(id, project_id, session_id, ts, kind, source, provider, model, input_tokens, output_tokens, finish, applied, discard_reason)
       VALUES('call_disc_t523', ?, 'ses_t5_23', ?, 'aux', 'extract_turn', 'deepseek', 'fake', 10, 5, 'discarded', 0, 'revisao_divergente')`,
      [project.id, T0],
    );
    const summary = reconcileTurnPipeline(store, config, T0 + 100);
    expect(summary.jobsObsolete).toBeGreaterThanOrEqual(1);
    expect(summary.jobsOwnershipDiverged).toBeGreaterThanOrEqual(1);
    expect(summary.revisionsInconsistent).toBeGreaterThanOrEqual(1);
    const diagnostics = pipelineDiagnostics(store, config);
    expect(diagnostics.eligibleTurnsWithoutProcessing).toBe(0);
    expect(diagnostics.jobsTerminalFailed).toBeGreaterThanOrEqual(2);
    expect(diagnostics.jobsObsolete).toBeGreaterThanOrEqual(1);
    expect(diagnostics.ownershipDivergences).toBeGreaterThanOrEqual(1);
    expect(diagnostics.revisionsInconsistent).toBeGreaterThanOrEqual(1);
    expect(diagnostics.auxResultsDiscarded).toBeGreaterThanOrEqual(1);
    expect(typeof diagnostics.oldestPendingJobAgeMs === "number" || diagnostics.oldestPendingJobAgeMs === null).toBe(true);
    const serialized = JSON.stringify(diagnostics);
    expect(serialized).not.toContain("segredo_texto_unico_t523");
    expect(serialized).not.toContain("statement");
    expect(serialized).not.toContain("revisao_divergente");
    expect(Object.keys(diagnostics).sort()).toEqual(
      [
        "auxResultsDiscarded",
        "eligibleTurnsWithoutProcessing",
        "jobsObsolete",
        "jobsOwnershipMissing",
        "jobsDiscarded",
        "jobsSuspended",
        "jobsRecovered",
        "jobsTerminalFailed",
        "lastReconcileAt",
        "oldestPendingJobAgeMs",
        "ownershipDivergences",
        "revisionsInconsistent",
      ].sort(),
    );

    const api = await startApi(store, config);
    try {
      const statusRes = await api.get("/v1/status");
      expect(statusRes.status).toBe(200);
      const status = (await statusRes.json()) as { pipeline?: Record<string, unknown> };
      expect(status.pipeline).toBeTruthy();
      expect(status.pipeline?.eligibleTurnsWithoutProcessing).toBe(diagnostics.eligibleTurnsWithoutProcessing);
      expect(JSON.stringify(status.pipeline)).not.toContain("segredo_texto_unico_t523");
      expect(JSON.stringify(status.pipeline)).not.toContain("statement");
    } finally {
      await new Promise<void>((resolve) => api.server.close(() => resolve()));
    }
  });
});
