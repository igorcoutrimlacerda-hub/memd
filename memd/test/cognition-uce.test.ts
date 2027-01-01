import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, type Config } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { createApi } from "../src/http.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import { createPlan, updatePlanStep } from "../src/core/plans.ts";
import { createMission } from "../src/cognition/cos.ts";
import { runCognitiveCycle } from "../src/cognition/uce.ts";
import { CognitionError, type CognitionErrorCode } from "../src/cognition/types.ts";
import { listCognitiveEvents } from "../src/cognition/events.ts";
import {
  getCognitiveBudget,
  haltCognitiveMission,
  updateCognitiveMissionState,
} from "../src/cognition/kernel.ts";

// ---------------------------------------------------------------------------
// Infra de teste (tmpdir isolado, nunca ~/.memd)
// ---------------------------------------------------------------------------

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeConfig(tmp: string): Config {
  const config = defaultConfig();
  config.db = join(tmp, "memoria.db");
  config.tokenFile = join(tmp, "token");
  config.backupDir = join(tmp, "backups");
  config.git = { ...config.git, enabled: false, repoDir: join(tmp, "repos"), syncFromGit: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.rag = { ...config.rag, enabled: false };
  config.snapshot = { ...config.snapshot, enabled: false };
  config.embeddings = { ...config.embeddings, mode: "off" };
  config.llm = { ...config.llm, enabled: false };
  config.guide = { mode: "off" };
  config.attention = { ...config.attention, neural: { ...config.attention.neural, enabled: false } };
  return config;
}

function openMemoryEnv(): { store: Store; config: Config; tmp: string } {
  const tmp = mkdtempSync(join(tmpdir(), "memd-uce-"));
  const config = makeConfig(tmp);
  const store = new Store(":memory:");
  cleanups.push(() => {
    try {
      store.close();
    } catch {
      // já fechada
    }
    rmSync(tmp, { recursive: true, force: true });
  });
  return { store, config, tmp };
}

const CYCLE_EVENT_TYPES = [
  "UCO.OPEN",
  "UCE.OBSERVE",
  "UCE.FOCUS",
  "UCE.PROCESS",
  "UCE.INTERPRET",
  "UCE.EVALUATE",
  "UCE.ADAPT",
  "UCE.DECIDE",
  "UCO.COMPLETED",
] as const;

interface Fixture {
  projectID: string;
  sessionID: string;
  planID: string;
  stepID: string;
  missionID: string;
}

function setupFixture(
  store: Store,
  tmp: string,
  options: {
    projectID?: string;
    sessionID?: string;
    maxCycles?: number;
    status?: "pendente" | "bloqueada";
  } = {},
): Fixture {
  const projectID = options.projectID ?? "prj_uce";
  const sessionID = options.sessionID ?? "ses_uce";
  ensureProject(store, { id: projectID, directory: tmp });
  ensureSession(store, { sessionID, projectID, directory: tmp });
  const plan = createPlan(store, {
    projectID,
    sessionID,
    title: "Plano UCE",
    goal: "Validar ciclo UCE/UCO determinístico",
    steps: [{ title: "Etapa 1", acceptance: "teste passa" }],
  });
  const stepID = plan.steps[0]!.id;
  if (options.status === "bloqueada") {
    updatePlanStep(store, projectID, plan.id, stepID, { status: "bloqueada" });
  }
  const mission = createMission(store, {
    projectID,
    sessionID,
    role: "Builder",
    problem: "Executar ciclo cognitivo determinístico",
    agentId: "A-UCE",
    planID: plan.id,
    criteria: [
      { id: "C1", condition: "testes passam", mandatory: true, status: "OPEN", evidenceRefs: [] },
      { id: "C2", condition: "observação registrada", mandatory: false, status: "OPEN", evidenceRefs: [] },
    ],
    focus: { current: "inicio" },
    budget: options.maxCycles !== undefined ? { maxCycles: options.maxCycles } : undefined,
  });
  return { projectID, sessionID, planID: plan.id, stepID, missionID: mission.id };
}

function expectCognitionError(fn: () => unknown, code: CognitionErrorCode, status?: number): CognitionError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(CognitionError);
    const cognitionError = error as CognitionError;
    expect(cognitionError.code).toBe(code);
    if (status !== undefined) expect(cognitionError.status).toBe(status);
    return cognitionError;
  }
  throw new Error(`esperava CognitionError(${code}), mas nada foi lançado`);
}

const CANONICAL_TABLES = [
  "plans",
  "plan_steps",
  "plan_runs",
  "tasks",
  "notes",
  "whiteboard",
  "checklist",
  "episodes",
  "agent_strategies",
  "strategy_tracking",
  "attention_states",
  "attention_decisions",
  "attention_signals",
  "slots",
  "ledger_events",
  "retrieval_usage",
  "memory_outcomes",
] as const;

function canonicalSnapshot(store: Store): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const table of CANONICAL_TABLES) {
    out[table] = store.all(`SELECT * FROM ${table} ORDER BY rowid`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. Ciclo determinístico + eventos + persistência + imutabilidade
// ---------------------------------------------------------------------------

describe("UCE ciclo determinístico", () => {
  test("executa OBSERVE..DECIDE, grava ciclo/eventos e não muta tabelas canônicas", () => {
    const { store, config, tmp } = openMemoryEnv();
    const fx = setupFixture(store, tmp);

    const canonicalBefore = canonicalSnapshot(store);

    const result = runCognitiveCycle(store, config, {
      missionID: fx.missionID,
      operationID: "OP1",
      actor: "Builder",
    });

    const canonicalAfter = canonicalSnapshot(store);
    expect(JSON.stringify(canonicalAfter)).toBe(JSON.stringify(canonicalBefore));

    // eventos do ciclo em ordem estrita por seq
    const missionEvents = listCognitiveEvents(store, { missionID: fx.missionID });
    const cycleEvents = missionEvents.filter((event) => event.cycle_id === result.cycleID);
    expect(cycleEvents.map((event) => event.type)).toEqual([...CYCLE_EVENT_TYPES]);
    for (let i = 1; i < cycleEvents.length; i += 1) {
      expect(cycleEvents[i]!.seq).toBeGreaterThan(cycleEvents[i - 1]!.seq);
    }
    for (const event of cycleEvents) {
      expect(event.mission_id).toBe(fx.missionID);
      expect(event.cycle_id).toBe(result.cycleID);
    }
    expect(result.events.map((event) => event.type)).toEqual([...CYCLE_EVENT_TYPES]);

    // linha em cognitive_cycles
    const cycleRows = store.all<Record<string, any>>(
      "SELECT * FROM cognitive_cycles WHERE mission_id = ? ORDER BY cycle_number",
      [fx.missionID],
    );
    expect(cycleRows.length).toBe(1);
    const cycle = cycleRows[0]!;
    expect(cycle.id).toBe(result.cycleID);
    expect(cycle.cycle_number).toBe(1);
    expect(cycle.state_version_before).toBe(0);
    expect(cycle.state_version_after).toBe(1);
    expect(cycle.operation_id).toBe("OP1");
    expect(cycle.control_recommendation).toBe(result.decision.recommendation);
    expect(cycle.control_recommendation).toBe("CONTINUE");
    expect(JSON.parse(cycle.decision_json).recommendation).toBe("CONTINUE");
    expect(JSON.parse(cycle.observation_json).plan.planID).toBe(fx.planID);
    expect(JSON.parse(cycle.processing_json).modelRef).toBe("deterministic");

    // missão com state_version 1
    const missionRow = store.get<{ state_version: number }>(
      "SELECT state_version FROM cognitive_missions WHERE id = ?",
      [fx.missionID],
    );
    expect(missionRow?.state_version).toBe(1);
    expect(result.stateVersion).toBe(1);
    expect(result.mission.stateVersion).toBe(1);
    expect(result.decision.recommendation).toBe("CONTINUE");

    // includeRag default false (não chama RAG)
    expect(result.observation.includeRag).toBe(false);
    expect(result.observation.rag).toBeNull();

    // budget consumido uma vez
    expect(result.budget?.cycles_used).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 2. Bloqueio -> HALT_RECOMMENDED BLOCKED
// ---------------------------------------------------------------------------

describe("UCE decisão de bloqueio", () => {
  test("etapa bloqueada no plano e critério pendente -> HALT_RECOMMENDED/BLOCKED", () => {
    const { store, config, tmp } = openMemoryEnv();
    const fx = setupFixture(store, tmp, { status: "bloqueada" });
    // critério pendente explícito na missão
    updateCognitiveMissionState(store, fx.missionID, { pending: ["C1"] });

    const result = runCognitiveCycle(store, config, {
      missionID: fx.missionID,
      operationID: "OP_BLOCKED_STEP",
    });

    expect(result.decision.recommendation).toBe("HALT_RECOMMENDED");
    expect(result.decision.proposedOutcome).toBe("BLOCKED");
    expect(result.decision.reason.trim().length).toBeGreaterThan(0);
    expect(result.recommendation).toBe("HALT_RECOMMENDED");

    const cycle = store.get<{ control_recommendation: string; decision_json: string }>(
      "SELECT control_recommendation, decision_json FROM cognitive_cycles WHERE mission_id = ? ORDER BY cycle_number DESC LIMIT 1",
      [fx.missionID],
    );
    expect(cycle?.control_recommendation).toBe("HALT_RECOMMENDED");
    expect(JSON.parse(cycle!.decision_json).proposedOutcome).toBe("BLOCKED");
  });

  test("blockers da missão -> HALT_RECOMMENDED/BLOCKED", () => {
    const { store, config, tmp } = openMemoryEnv();
    const fx = setupFixture(store, tmp);
    updateCognitiveMissionState(store, fx.missionID, { blockers: ["dependência externa indisponível"] });

    const result = runCognitiveCycle(store, config, {
      missionID: fx.missionID,
      operationID: "OP_BLOCKED_MISSION",
    });
    expect(result.decision.recommendation).toBe("HALT_RECOMMENDED");
    expect(result.decision.proposedOutcome).toBe("BLOCKED");
    expect(result.decision.reason).toContain("blocker");
  });
});

// ---------------------------------------------------------------------------
// 3. Fluxo CONTINUE e progressão de cycle_number/state_version
// ---------------------------------------------------------------------------

describe("UCE fluxo CONTINUE", () => {
  test("segundo ciclo com outro operationID incrementa cycle_number e state_version", () => {
    const { store, config, tmp } = openMemoryEnv();
    const fx = setupFixture(store, tmp);

    const first = runCognitiveCycle(store, config, {
      missionID: fx.missionID,
      operationID: "OP_CONT_1",
    });
    expect(first.decision.recommendation).toBe("CONTINUE");
    expect(first.cycle.cycle_number).toBe(1);
    expect(first.cycle.state_version_after).toBe(1);

    const second = runCognitiveCycle(store, config, {
      missionID: fx.missionID,
      operationID: "OP_CONT_2",
    });
    expect(second.decision.recommendation).toBe("CONTINUE");
    expect(second.cycle.cycle_number).toBe(2);
    expect(second.cycle.state_version_before).toBe(1);
    expect(second.cycle.state_version_after).toBe(2);
    expect(second.stateVersion).toBe(2);
    expect(second.mission.stateVersion).toBe(2);
    expect(second.budget?.cycles_used).toBe(2);

    const rows = store.all<{ cycle_number: number }>(
      "SELECT cycle_number FROM cognitive_cycles WHERE mission_id = ? ORDER BY cycle_number",
      [fx.missionID],
    );
    expect(rows.map((row) => row.cycle_number)).toEqual([1, 2]);
  });
});

// ---------------------------------------------------------------------------
// 4. Idempotência
// ---------------------------------------------------------------------------

describe("UCE idempotência", () => {
  test("replay devolve resposta cacheada sem novo ciclo/evento/budget; payload divergente -> conflict", () => {
    const { store, config, tmp } = openMemoryEnv();
    const fx = setupFixture(store, tmp);

    const input = { missionID: fx.missionID, operationID: "OP_IDEM", actor: "Builder" };
    const first = runCognitiveCycle(store, config, input);
    expect(first.replayed).toBe(false);

    const eventsCountBefore = listCognitiveEvents(store, { missionID: fx.missionID }).length;
    const cyclesCountBefore =
      store.get<{ n: number }>("SELECT COUNT(*) AS n FROM cognitive_cycles WHERE mission_id = ?", [fx.missionID])?.n ??
      0;
    const budgetBefore = getCognitiveBudget(store, fx.missionID)?.cycles_used;

    const replay = runCognitiveCycle(store, config, input);
    expect(replay.replayed).toBe(true);
    expect(replay.cycleID).toBe(first.cycleID);
    expect(replay.cycleNumber).toBe(first.cycleNumber);
    expect(replay.stateVersion).toBe(first.stateVersion);
    expect(replay.decision).toEqual(first.decision);
    expect(replay.recommendation).toBe(first.recommendation);

    const eventsCountAfter = listCognitiveEvents(store, { missionID: fx.missionID }).length;
    const cyclesCountAfter =
      store.get<{ n: number }>("SELECT COUNT(*) AS n FROM cognitive_cycles WHERE mission_id = ?", [fx.missionID])?.n ??
      0;
    const budgetAfter = getCognitiveBudget(store, fx.missionID)?.cycles_used;
    expect(cyclesCountAfter).toBe(cyclesCountBefore);
    expect(eventsCountAfter).toBe(eventsCountBefore);
    expect(budgetAfter).toBe(budgetBefore);

    // mesmo operationID com payload divergente -> operation_id_conflict (409)
    const conflict = expectCognitionError(
      () =>
        runCognitiveCycle(store, config, {
          missionID: fx.missionID,
          operationID: "OP_IDEM",
          actor: "OutroAtor",
        }),
      "operation_id_conflict",
      409,
    );
    expect(conflict.status).toBe(409);

    // nada mudou após o conflito
    expect(
      store.get<{ n: number }>("SELECT COUNT(*) AS n FROM cognitive_cycles WHERE mission_id = ?", [fx.missionID])?.n,
    ).toBe(cyclesCountBefore);
    expect(listCognitiveEvents(store, { missionID: fx.missionID }).length).toBe(eventsCountBefore);
  });
});

// ---------------------------------------------------------------------------
// 5. Orçamento
// ---------------------------------------------------------------------------

describe("UCE orçamento", () => {
  test("segundo ciclo com maxCycles 1 -> budget_exhausted 429 sem novo ciclo", () => {
    const { store, config, tmp } = openMemoryEnv();
    const fx = setupFixture(store, tmp, { maxCycles: 1 });

    const first = runCognitiveCycle(store, config, {
      missionID: fx.missionID,
      operationID: "OP_BUDGET_1",
    });
    expect(first.budget?.cycles_used).toBe(1);

    expectCognitionError(
      () =>
        runCognitiveCycle(store, config, {
          missionID: fx.missionID,
          operationID: "OP_BUDGET_2",
        }),
      "budget_exhausted",
      429,
    );

    const cycles = store.all<{ cycle_number: number }>(
      "SELECT cycle_number FROM cognitive_cycles WHERE mission_id = ? ORDER BY cycle_number",
      [fx.missionID],
    );
    expect(cycles.length).toBe(1);
    expect(cycles[0]!.cycle_number).toBe(1);
    expect(getCognitiveBudget(store, fx.missionID)?.cycles_used).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 6. Missão HALTED
// ---------------------------------------------------------------------------

describe("UCE missão haltada", () => {
  test("missão HALTED (PARTIAL) rejeita ciclo com mission_halted 409", () => {
    const { store, config, tmp } = openMemoryEnv();
    const fx = setupFixture(store, tmp);

    haltCognitiveMission(store, {
      missionID: fx.missionID,
      outcome: "PARTIAL",
      reasonCode: "PARCIAL",
    });

    expectCognitionError(
      () =>
        runCognitiveCycle(store, config, {
          missionID: fx.missionID,
          operationID: "OP_AFTER_HALT",
        }),
      "mission_halted",
      409,
    );

    expect(
      store.get<{ n: number }>("SELECT COUNT(*) AS n FROM cognitive_cycles WHERE mission_id = ?", [fx.missionID])?.n,
    ).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 7. Persistência pós-restart (Store em arquivo)
// ---------------------------------------------------------------------------

describe("UCE persistência pós-restart", () => {
  test("ciclo/eventos/state_version preservados após reabrir Store; novo ciclo continua numeração", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memd-uce-file-"));
    const dbPath = join(tmp, "cog.db");
    const config = makeConfig(tmp);
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));

    const firstStore = new Store(dbPath);
    const fx = setupFixture(firstStore, tmp);
    const first = runCognitiveCycle(firstStore, config, {
      missionID: fx.missionID,
      operationID: "OP_FILE_1",
    });
    expect(first.cycleNumber).toBe(1);
    expect(first.stateVersion).toBe(1);
    const firstCycleID = first.cycleID;
    firstStore.close();

    const secondStore = new Store(dbPath);
    cleanups.push(() => {
      try {
        secondStore.close();
      } catch {
        // já fechada
      }
    });

    const mission = secondStore.get<{ state_version: number }>(
      "SELECT state_version FROM cognitive_missions WHERE id = ?",
      [fx.missionID],
    );
    expect(mission?.state_version).toBe(1);
    const cycles = secondStore.all<{ cycle_number: number; state_version_after: number }>(
      "SELECT cycle_number, state_version_after FROM cognitive_cycles WHERE mission_id = ? ORDER BY cycle_number",
      [fx.missionID],
    );
    expect(cycles).toEqual([{ cycle_number: 1, state_version_after: 1 }]);
    const persistedEvents = listCognitiveEvents(secondStore, { missionID: fx.missionID }).filter(
      (event) => event.cycle_id === firstCycleID,
    );
    expect(persistedEvents.map((event) => event.type)).toEqual([...CYCLE_EVENT_TYPES]);

    const second = runCognitiveCycle(secondStore, config, {
      missionID: fx.missionID,
      operationID: "OP_FILE_2",
    });
    expect(second.cycleNumber).toBe(2);
    expect(second.stateVersion).toBe(2);
    expect(second.cycle.state_version_before).toBe(1);
    expect(second.cycle.state_version_after).toBe(2);
    expect(second.decision.recommendation).toBe("CONTINUE");
  });
});

// ---------------------------------------------------------------------------
// 8. HTTP POST /v1/cognition/cycle
// ---------------------------------------------------------------------------

describe("UCE HTTP /v1/cognition/cycle", () => {
  test("403 sem capability; 200 com capability; GET events traz eventos do ciclo", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "memd-uce-http-"));
    const config = makeConfig(tmp);
    const store = new Store(":memory:");
    const server = createApi({ store, config });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    const token = readFileSync(config.tokenFile, "utf8").trim();
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    });

    const fx = setupFixture(store, tmp);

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

    const issue = await post("/v1/capability/issue", {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      agent: "software-engineer",
    });
    expect(issue.status).toBe(200);
    const capability = ((await issue.json()) as { capability: string }).capability;

    const cycleBody = {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      missionID: fx.missionID,
      operationID: "OP_HTTP_1",
      actor: "Builder",
    };

    // sem capability -> 403
    const noCap = await post("/v1/cognition/cycle", cycleBody);
    expect(noCap.status).toBe(403);
    expect(((await noCap.json()) as { error: string }).error).toBe("escrita_nao_autorizada");

    // campos obrigatórios ausentes -> 400
    const missing = await post(
      "/v1/cognition/cycle",
      { projectID: fx.projectID, sessionID: fx.sessionID, missionID: fx.missionID },
      capability,
    );
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: string }).error).toBe("entrada_invalida");

    // com capability -> 200
    const ok = await post("/v1/cognition/cycle", cycleBody, capability);
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as Record<string, any>;
    expect(body.replayed).toBe(false);
    expect(body.decision.recommendation).toBe("CONTINUE");
    expect(body.recommendation).toBe("CONTINUE");
    expect(body.cycle.cycle_number).toBe(1);
    expect(body.cycle.operation_id).toBe("OP_HTTP_1");
    expect(body.mission.stateVersion).toBe(1);
    const cycleID = body.cycleID as string;

    // replay HTTP idempotente
    const replay = await post("/v1/cognition/cycle", cycleBody, capability);
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as Record<string, any>;
    expect(replayBody.replayed).toBe(true);
    expect(replayBody.cycleID).toBe(cycleID);

    // GET events traz eventos do ciclo em ordem
    const eventsResponse = await get(`/v1/cognition/events?missionID=${encodeURIComponent(fx.missionID)}&projectID=${encodeURIComponent(fx.projectID)}`);
    expect(eventsResponse.status).toBe(200);
    const eventsBody = (await eventsResponse.json()) as { events: Array<{ type: string; cycle_id: string | null }> };
    const cycleEventTypes = eventsBody.events
      .filter((event) => event.cycle_id === cycleID)
      .map((event) => event.type);
    expect(cycleEventTypes).toEqual([...CYCLE_EVENT_TYPES]);
  });
});
