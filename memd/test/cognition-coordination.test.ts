import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import { createPlan, getPlan } from "../src/core/plans.ts";
import { recordToolEvidence } from "../src/core/orchestration.ts";
import { createMission } from "../src/cognition/cos.ts";
import {
  CognitionError,
  DEFAULT_COORDINATION_LIMITS,
  type CognitionErrorCode,
  type CoordinationAgentView,
  type CoordinationTaskView,
} from "../src/cognition/types.ts";
import { listCognitiveEvents, verifyCognitiveEventChain } from "../src/cognition/events.ts";
import {
  getCognitiveBudget,
  getCognitiveCheckpoint,
  getCognitiveLease,
  haltCognitiveMission,
  verifyCognitiveLease,
} from "../src/cognition/kernel.ts";
import {
  addTask,
  advanceCoordination,
  assertCoordinationMutable,
  claimTask,
  consumeMessage,
  createCoordination,
  getCoordination,
  getCoordinationView,
  haltCoordination,
  listCoordinations,
  listMessages,
  registerAgent,
  releaseTask,
  resumeCoordination,
  sendMessage,
  submitTask,
  updateTask,
  verifyCoordinationTask,
} from "../src/cognition/coordination.ts";

// ---------------------------------------------------------------------------
// Infra de teste (tmpdir isolado, nunca ~/.memd, sem rede)
// ---------------------------------------------------------------------------

const stores: Store[] = [];
const tempDirs: string[] = [];

function openStore(): Store {
  const store = new Store(":memory:");
  stores.push(store);
  return store;
}

afterEach(() => {
  while (stores.length > 0) {
    const store = stores.pop();
    if (store) {
      try {
        store.close();
      } catch {
        // já fechada
      }
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "memd-coord-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function expectCognitionError(fn: () => unknown, code: CognitionErrorCode, status?: number): CognitionError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(CognitionError);
    const cognitionError = error as CognitionError;
    expect(cognitionError.code).toBe(code);
    expect(typeof cognitionError.status).toBe("number");
    if (status !== undefined) expect(cognitionError.status).toBe(status);
    return cognitionError;
  }
  throw new Error(`esperava CognitionError(${code}), mas nada foi lançado`);
}

interface Fixture {
  projectID: string;
  sessionID: string;
  missionID: string;
  planID: string;
  stepID: string;
  dir: string;
}

function makeFixture(store: Store, options: { dir?: string; projectID?: string; sessionID?: string } = {}): Fixture {
  const dir = options.dir ?? makeTempDir();
  const projectID = options.projectID ?? "prj_coord";
  const sessionID = options.sessionID ?? "sess_coord";
  ensureProject(store, { id: projectID, directory: dir });
  ensureSession(store, { sessionID, projectID, directory: dir });
  const plan = createPlan(store, {
    projectID,
    sessionID,
    title: "Plano coord",
    goal: "Coordenar papéis",
    steps: [{ title: "Etapa 1", doneWhen: [{ kind: "test", command: "bun test foo" }] }],
  });
  const mission = createMission(store, {
    projectID,
    sessionID,
    role: "software-engineer",
    problem: "Coordenação determinística",
    planID: plan.id,
  });
  return {
    projectID,
    sessionID,
    missionID: mission.id,
    planID: plan.id,
    stepID: plan.steps[0]?.id ?? "",
    dir,
  };
}

function makeCoord(store: Store, fx: Fixture, limits?: Record<string, unknown>): string {
  return createCoordination(store, {
    projectID: fx.projectID,
    missionID: fx.missionID,
    ...(limits ? { limits } : {}),
  }).coordination.id;
}

function reg(store: Store, coordID: string, role: string, parentAgentID?: string): CoordinationAgentView {
  return registerAgent(store, {
    coordinationID: coordID,
    role,
    ...(parentAgentID ? { parentAgentID } : {}),
  });
}

function canonicalSnapshot(store: Store): string {
  const tables = [
    "plans",
    "plan_steps",
    "notes",
    "tasks",
    "whiteboard",
    "checklist",
    "attention_states",
    "attention_decisions",
    "attention_signals",
    "ledger_events",
  ];
  const out: Record<string, unknown[]> = {};
  for (const table of tables) {
    const exists = store.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      [table],
    );
    out[table] = exists ? store.all(`SELECT * FROM ${table} ORDER BY rowid`) : [];
  }
  return JSON.stringify(out);
}

function eventTypes(store: Store, projectID: string): string[] {
  return listCognitiveEvents(store, { projectID }).map((event) => event.type);
}

function completeTask(
  store: Store,
  coordID: string,
  taskID: string,
  executorID: string,
  verifierID: string,
  evidenceRefs: string[],
  nowMs: number,
): void {
  claimTask(store, { coordinationID: coordID, taskID, agentID: executorID, nowMs });
  submitTask(store, {
    coordinationID: coordID,
    taskID,
    agentID: executorID,
    summary: "resultado",
    evidenceRefs,
    nowMs,
  });
  const verified = verifyCoordinationTask(store, {
    coordinationID: coordID,
    taskID,
    verifierAgentID: verifierID,
    decision: "ACCEPT",
    nowMs,
  });
  expect(verified.status).toBe("ACCEPTED");
}

// ---------------------------------------------------------------------------
// Schema e criação
// ---------------------------------------------------------------------------

describe("schema e criação de coordenação", () => {
  test("tabelas aditivas existem e createCoordination aplica defaults + idempotência", () => {
    const store = openStore();
    const names = new Set(
      store.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => row.name),
    );
    for (const table of [
      "cognitive_coordinations",
      "cognitive_tasks",
      "cognitive_agents",
      "cognitive_messages",
    ]) {
      expect(names.has(table)).toBe(true);
    }
    const fx = makeFixture(store);
    const created = createCoordination(store, {
      projectID: fx.projectID,
      missionID: fx.missionID,
      operationID: "op-create-1",
    });
    expect(created.coordination.state).toBe("ACTIVE");
    expect(created.coordination.stateVersion).toBe(0);
    expect(created.coordination.tickCount).toBe(0);
    expect(created.coordination.planID).toBe(fx.planID);
    expect(created.limits).toEqual(DEFAULT_COORDINATION_LIMITS);
    expect(created.limits).toEqual({
      maxTasks: 20,
      maxAgents: 4,
      maxDepth: 1,
      maxAttempts: 3,
      maxTicks: 20,
      leaseTtlMs: 60_000,
    });
    expect(created.tasks).toEqual([]);
    expect(created.agents).toEqual([]);

    // Replay idempotente: mesmo id, sem nova linha nem novo evento.
    const replayed = createCoordination(store, {
      projectID: fx.projectID,
      missionID: fx.missionID,
      operationID: "op-create-1",
    });
    expect(replayed.coordination.id).toBe(created.coordination.id);
    const rows = store.all<{ id: string }>("SELECT id FROM cognitive_coordinations");
    expect(rows.length).toBe(1);
    expect(eventTypes(store, fx.projectID).filter((type) => type === "COORD.CREATED").length).toBe(1);

    // Mesmo operationID com request divergente -> conflito.
    expectCognitionError(
      () =>
        createCoordination(store, {
          projectID: fx.projectID,
          missionID: fx.missionID,
          planID: fx.planID,
          operationID: "op-create-1",
        }),
      "operation_id_conflict",
      409,
    );

    expect(getCoordination(store, created.coordination.id)?.state).toBe("ACTIVE");
    expect(getCoordination(store, created.coordination.id, "prj_outro")).toBeUndefined();
    expect(listCoordinations(store, fx.projectID).length).toBe(1);
    expect(listCoordinations(store, fx.projectID, fx.missionID).length).toBe(1);
    expect(listCoordinations(store, fx.projectID, "cms_outra").length).toBe(0);
  });

  test("createCoordination valida plano, missão e limites", () => {
    const store = openStore();
    const fx = makeFixture(store);

    expectCognitionError(
      () =>
        createCoordination(store, {
          projectID: fx.projectID,
          missionID: fx.missionID,
          planID: "plan_missing",
        }),
      "plano_inexistente",
      404,
    );
    expectCognitionError(
      () =>
        createCoordination(store, {
          projectID: "prj_outro",
          missionID: fx.missionID,
        }),
      "missao_nao_encontrada",
      404,
    );
    expectCognitionError(
      () =>
        createCoordination(store, {
          projectID: fx.projectID,
          missionID: fx.missionID,
          limits: { maxTasks: 0 },
        }),
      "entrada_invalida",
      400,
    );
    expectCognitionError(
      () =>
        createCoordination(store, {
          projectID: fx.projectID,
          missionID: fx.missionID,
          limits: { maxAgents: 1.5 },
        }),
      "entrada_invalida",
      400,
    );

    const haltedMission = createMission(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      role: "software-engineer",
      problem: "Missão encerrada",
    });
    haltCognitiveMission(store, { missionID: haltedMission.id, outcome: "PARTIAL", reasonCode: "fim" });
    expectCognitionError(
      () =>
        createCoordination(store, {
          projectID: fx.projectID,
          missionID: haltedMission.id,
        }),
      "mission_halted",
      409,
    );
  });
});

// ---------------------------------------------------------------------------
// Tarefas e agentes
// ---------------------------------------------------------------------------

describe("tarefas e agentes", () => {
  test("addTask: READY sem deps, PENDING com deps, valida deps/plano sem alterar plano", () => {
    const store = openStore();
    const fx = makeFixture(store);
    const before = canonicalSnapshot(store);
    const coordID = makeCoord(store, fx);

    const t1 = addTask(store, { coordinationID: coordID, title: "Tarefa 1" });
    expect(t1.status).toBe("READY");
    expect(t1.dependsOn).toEqual([]);
    expect(t1.attemptCount).toBe(0);
    expect(t1.maxAttempts).toBe(3);

    const t2 = addTask(store, { coordinationID: coordID, title: "Tarefa 2", dependsOn: [t1.id] });
    expect(t2.status).toBe("PENDING");
    expect(t2.dependsOn).toEqual([t1.id]);

    const t3 = addTask(store, {
      coordinationID: coordID,
      title: "Tarefa ligada ao plano",
      planStepID: fx.stepID,
    });
    expect(t3.status).toBe("READY");
    expect(t3.planID).toBe(fx.planID);
    expect(t3.planStepID).toBe(fx.stepID);

    // Dependência inexistente / auto-dependência / ciclo / etapa inválida.
    expectCognitionError(
      () => addTask(store, { coordinationID: coordID, title: "X", dependsOn: ["ctk_missing"] }),
      "dependencia_invalida",
      400,
    );
    expectCognitionError(
      () => addTask(store, { coordinationID: coordID, id: "t_self", title: "Self", dependsOn: ["t_self"] }),
      "dependencia_invalida",
      400,
    );
    expectCognitionError(
      () => updateTask(store, { coordinationID: coordID, taskID: t1.id, dependsOn: [t2.id] }),
      "ciclo_dependencia",
      400,
    );
    expectCognitionError(
      () => updateTask(store, { coordinationID: coordID, taskID: t1.id, dependsOn: [t1.id] }),
      "dependencia_invalida",
      400,
    );
    expectCognitionError(
      () => addTask(store, { coordinationID: coordID, title: "Etapa ruim", planStepID: "step_missing" }),
      "entrada_invalida",
      400,
    );
    expectCognitionError(
      () => addTask(store, { coordinationID: coordID, title: "Missão ruim", missionID: "cms_missing" }),
      "missao_nao_encontrada",
      404,
    );

    // Transições de metadados/ статуса permitidas e bloqueadas.
    const blocked = updateTask(store, { coordinationID: coordID, taskID: t1.id, status: "BLOCKED", title: "T1 bloqueada" });
    expect(blocked.status).toBe("BLOCKED");
    expect(blocked.title).toBe("T1 bloqueada");
    const backReady = updateTask(store, { coordinationID: coordID, taskID: t1.id, status: "READY" });
    expect(backReady.status).toBe("READY");
    expectCognitionError(
      () => updateTask(store, { coordinationID: coordID, taskID: t1.id, status: "ACCEPTED" }),
      "transicao_invalida",
      409,
    );

    // O plano canônico não foi alterado.
    expect(getPlan(store, fx.projectID, fx.planID)?.steps[0]?.status).toBe("pendente");
    expect(canonicalSnapshot(store)).toBe(before);
  });

  test("limites de tarefas, agentes e profundidade", () => {
    const store = openStore();
    const fx = makeFixture(store);

    const coordA = makeCoord(store, fx, { maxTasks: 1, maxAgents: 2, maxDepth: 1 });
    addTask(store, { coordinationID: coordA, title: "Única" });
    expectCognitionError(
      () => addTask(store, { coordinationID: coordA, title: "Excedente" }),
      "limite_tarefas_excedido",
      409,
    );

    const root = reg(store, coordA, "builder");
    expect(root.depth).toBe(0);
    expect(root.status).toBe("IDLE");
    const child = reg(store, coordA, "builder", root.id);
    expect(child.depth).toBe(1);
    expectCognitionError(
      () => reg(store, coordA, "builder", root.id),
      "limite_agentes_excedido",
      409,
    );

    const coordB = makeCoord(store, fx, { maxAgents: 5, maxDepth: 1 });
    const r2 = reg(store, coordB, "software-engineer");
    const c2 = reg(store, coordB, "builder", r2.id);
    expectCognitionError(
      () => reg(store, coordB, "builder", c2.id),
      "profundidade_excedida",
      409,
    );
    expectCognitionError(
      () => reg(store, coordB, "builder", "cag_missing"),
      "agente_nao_encontrado",
      404,
    );
    expectCognitionError(
      () => registerAgent(store, { coordinationID: coordB, role: "  " }),
      "entrada_invalida",
      400,
    );
  });
});

// ---------------------------------------------------------------------------
// Claim / release / lease
// ---------------------------------------------------------------------------

describe("claim, release e lease fencing", () => {
  test("claim exclusivo, papel incompatível, tarefa não pronta e release", () => {
    const store = openStore();
    const fx = makeFixture(store);
    const coordID = makeCoord(store, fx);
    const builder = reg(store, coordID, "builder");
    const builder2 = reg(store, coordID, "builder");
    const planner = reg(store, coordID, "planner");

    const task = addTask(store, { coordinationID: coordID, title: "Implementar", roleRequired: "builder" });
    const dependent = addTask(store, { coordinationID: coordID, title: "Dependente", dependsOn: [task.id] });

    expectCognitionError(
      () => claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: planner.id, nowMs: 1000 }),
      "papel_incompativel",
      403,
    );
    expectCognitionError(
      () => claimTask(store, { coordinationID: coordID, taskID: dependent.id, agentID: builder.id, nowMs: 1000 }),
      "tarefa_nao_pronta",
      409,
    );

    const claimed = claimTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: builder.id,
      nowMs: 1000,
    });
    expect(claimed.task.status).toBe("CLAIMED");
    expect(claimed.task.claimedBy).toBe(builder.id);
    expect(claimed.task.fencingToken).toBe(1);
    expect(claimed.task.attemptCount).toBe(1);
    expect(claimed.task.leaseExpiresAt).toBe(61_000);
    expect(claimed.lease.fencingToken).toBe(1);
    expect(claimed.lease.resourceID).toBe(`task:${task.id}`);
    expect(claimed.agent.status).toBe("BUSY");

    const busyError = expectCognitionError(
      () => claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: builder2.id, nowMs: 1100 }),
      "tarefa_em_uso",
      409,
    );
    expect(busyError.details?.holder).toBeDefined();

    expectCognitionError(
      () => releaseTask(store, { coordinationID: coordID, taskID: task.id, agentID: builder2.id, nowMs: 1200 }),
      "tarefa_em_uso",
      409,
    );
    expectCognitionError(
      () =>
        verifyCoordinationTask(store, {
          coordinationID: coordID,
          taskID: task.id,
          verifierAgentID: planner.id,
          decision: "ACCEPT",
        }),
      "transicao_invalida",
      409,
    );

    const released = releaseTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: builder.id,
      reason: "pausa",
      nowMs: 1200,
    });
    expect(released.task.status).toBe("READY");
    expect(released.task.claimedBy).toBeNull();
    expect(released.task.fencingToken).toBeNull();
    expect(released.task.leaseExpiresAt).toBeNull();
    expect(released.task.attemptCount).toBe(1);
    expect(released.agent.status).toBe("IDLE");
    const releasedEvents = listCognitiveEvents(store, { projectID: fx.projectID, type: "COORD.RELEASED" });
    expect(releasedEvents.length).toBe(1);
    expect(releasedEvents[0]?.payload_json ?? "").toContain("pausa");
  });

  test("lease expirado no advance: takeover muda fencing token e agente antigo perde", () => {
    const store = openStore();
    const fx = makeFixture(store);
    const coordID = makeCoord(store, fx);
    const agentA = reg(store, coordID, "builder");
    const agentB = reg(store, coordID, "builder");
    const task = addTask(store, { coordinationID: coordID, title: "Tarefa lease" });

    const first = claimTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: agentA.id,
      ttlMs: 1000,
      nowMs: 1_000_000,
    });
    expect(first.lease.fencingToken).toBe(1);
    expect(first.task.attemptCount).toBe(1);

    const advanced = advanceCoordination(store, { coordinationID: coordID, nowMs: 1_002_000 });
    expect(advanced.tickCount).toBe(1);
    const afterExpire = getCoordinationView(store, coordID);
    const taskAfterExpire = afterExpire.tasks.find((item) => item.id === task.id);
    expect(taskAfterExpire?.status).toBe("READY");
    expect(taskAfterExpire?.claimedBy).toBeNull();
    expect(afterExpire.agents.find((item) => item.id === agentA.id)?.status).toBe("IDLE");
    expect(listCognitiveEvents(store, { projectID: fx.projectID, type: "COORD.LEASE.EXPIRED" }).length).toBe(1);

    const second = claimTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: agentB.id,
      ttlMs: 60_000,
      nowMs: 1_002_000,
    });
    expect(second.lease.fencingToken).toBeGreaterThan(first.lease.fencingToken);
    expect(second.lease.fencingToken).toBe(2);
    expect(second.task.attemptCount).toBe(2);
    expect(second.task.claimedBy).toBe(agentB.id);

    // Agente antigo perde o lease e a submissão.
    expectCognitionError(
      () =>
        verifyCognitiveLease(store, {
          resourceID: `task:${task.id}`,
          projectID: fx.projectID,
          sessionID: agentA.id,
          fencingToken: 1,
          nowMs: 1_002_100,
        }),
      "lease_fenced",
      409,
    );
    expect(
      verifyCognitiveLease(store, {
        resourceID: `task:${task.id}`,
        projectID: fx.projectID,
        sessionID: agentB.id,
        fencingToken: 2,
        nowMs: 1_002_100,
      }).fencing_token,
    ).toBe(2);
    expectCognitionError(
      () =>
        submitTask(store, {
          coordinationID: coordID,
          taskID: task.id,
          agentID: agentA.id,
          nowMs: 1_002_100,
        }),
      "tarefa_em_uso",
      409,
    );
  });

  test("tentativas: claim+release e expiração até maxAttempts → FAILED/tentativas_excedidas", () => {
    const store = openStore();
    const fx = makeFixture(store);
    const agent = reg(store, makeCoord(store, fx), "builder");

    // Release até esgotar (maxAttempts 2).
    const coordA = makeCoord(store, fx);
    const agentA = reg(store, coordA, "builder");
    const taskA = addTask(store, { coordinationID: coordA, title: "Duas tentativas", maxAttempts: 2 });
    claimTask(store, { coordinationID: coordA, taskID: taskA.id, agentID: agentA.id });
    const r1 = releaseTask(store, { coordinationID: coordA, taskID: taskA.id, agentID: agentA.id });
    expect(r1.task.status).toBe("READY");
    expect(r1.task.attemptCount).toBe(1);
    claimTask(store, { coordinationID: coordA, taskID: taskA.id, agentID: agentA.id });
    const r2 = releaseTask(store, { coordinationID: coordA, taskID: taskA.id, agentID: agentA.id });
    expect(r2.task.status).toBe("FAILED");
    expect(r2.task.attemptCount).toBe(2);
    expectCognitionError(
      () => claimTask(store, { coordinationID: coordA, taskID: taskA.id, agentID: agentA.id }),
      "tentativas_excedidas",
      409,
    );

    // Expiração até esgotar (maxAttempts 1).
    const coordB = makeCoord(store, fx);
    const agentB = reg(store, coordB, "builder");
    const taskB = addTask(store, { coordinationID: coordB, title: "Uma tentativa", maxAttempts: 1 });
    claimTask(store, {
      coordinationID: coordB,
      taskID: taskB.id,
      agentID: agentB.id,
      ttlMs: 1000,
      nowMs: 2_000_000,
    });
    advanceCoordination(store, { coordinationID: coordB, nowMs: 2_002_000 });
    const taskBView = getCoordinationView(store, coordB).tasks.find((item) => item.id === taskB.id);
    expect(taskBView?.status).toBe("FAILED");
    expectCognitionError(
      () => claimTask(store, { coordinationID: coordB, taskID: taskB.id, agentID: agentB.id }),
      "tentativas_excedidas",
      409,
    );
    expect(agent.id).toBeTruthy();
    expect(agentA.id).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Submit / verificação independente
// ---------------------------------------------------------------------------

describe("submit e verificação independente", () => {
  test("auto_verificacao, UNVERIFIED sem evidência autenticável, REJECT e transição inválida", () => {
    const store = openStore();
    const fx = makeFixture(store);
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");

    const task = addTask(store, { coordinationID: coordID, title: "Tarefa verificável" });

    // Estado inválido (READY): verificação rejeitada por transição.
    expectCognitionError(
      () =>
        verifyCoordinationTask(store, {
          coordinationID: coordID,
          taskID: task.id,
          verifierAgentID: verifier.id,
          decision: "ACCEPT",
        }),
      "transicao_invalida",
      409,
    );
    // Verificador obrigatório/registrado.
    expectCognitionError(
      () =>
        verifyCoordinationTask(store, {
          coordinationID: coordID,
          taskID: task.id,
          verifierAgentID: "   ",
          decision: "ACCEPT",
        }),
      "verificador_invalido",
      400,
    );
    expectCognitionError(
      () =>
        verifyCoordinationTask(store, {
          coordinationID: coordID,
          taskID: task.id,
          verifierAgentID: "cag_missing",
          decision: "ACCEPT",
        }),
      "agente_nao_encontrado",
      404,
    );

    claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executor.id });
    const submitted = submitTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: executor.id,
      summary: "feito",
      evidenceRefs: ["texto solto"],
      payload: { extra: 1 },
    });
    expect(submitted.task.status).toBe("SUBMITTED");
    expect(submitted.agent.status).toBe("IDLE");
    expect(submitted.task.payload).toMatchObject({
      summary: "feito",
      evidenceRefs: ["texto solto"],
      submittedBy: executor.id,
    });

    // Auto-verificação bloqueada.
    expectCognitionError(
      () =>
        verifyCoordinationTask(store, {
          coordinationID: coordID,
          taskID: task.id,
          verifierAgentID: executor.id,
          decision: "ACCEPT",
        }),
      "auto_verificacao",
      409,
    );

    // ACCEPT sem evidência autenticável -> UNVERIFIED (não ACCEPTED).
    const unverified = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT",
    });
    expect(unverified.accepted).toBe(false);
    expect(unverified.status).toBe("UNVERIFIED");
    expect(unverified.unverified).toBe(true);
    expect(unverified.limitations).toContain("evidencia_nao_autenticavel");
    expect(getCoordinationView(store, coordID).tasks.find((item) => item.id === task.id)?.status).toBe("SUBMITTED");
    expect(listCognitiveEvents(store, { projectID: fx.projectID, type: "COORD.UNVERIFIED" }).length).toBe(1);

    // REJECT -> FAILED.
    const rejected = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      verifierAgentID: verifier.id,
      decision: "REJECT",
      limitations: ["resultado incompleto"],
    });
    expect(rejected.accepted).toBe(false);
    expect(rejected.status).toBe("REJECTED");
    expect(rejected.task.status).toBe("FAILED");
    expect(listCognitiveEvents(store, { projectID: fx.projectID, type: "COORD.REJECTED" }).length).toBe(1);

    // Verificar tarefa FAILED -> transição inválida.
    expectCognitionError(
      () =>
        verifyCoordinationTask(store, {
          coordinationID: coordID,
          taskID: task.id,
          verifierAgentID: verifier.id,
          decision: "ACCEPT",
        }),
      "transicao_invalida",
      409,
    );
  });

  test("ACCEPT com tool_evidence real, via plan_step done_when e idempotência do verify", () => {
    const store = openStore();
    const fx = makeFixture(store);
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");

    // 1) Evidência real em tool_evidence referenciada no payload de submissão.
    const task1 = addTask(store, { coordinationID: coordID, title: "Com evidência direta" });
    const evd = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test" },
      output: { exitCode: 0 },
    });
    claimTask(store, { coordinationID: coordID, taskID: task1.id, agentID: executor.id, nowMs: 1000 });
    submitTask(store, {
      coordinationID: coordID,
      taskID: task1.id,
      agentID: executor.id,
      summary: "testes ok",
      evidenceRefs: [evd.id],
      nowMs: 1000,
    });
    const verified1 = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task1.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT",
      nowMs: 1000,
    });
    expect(verified1.accepted).toBe(true);
    expect(verified1.status).toBe("ACCEPTED");
    expect(verified1.unverified).toBe(false);
    expect(verified1.task.status).toBe("ACCEPTED");
    expect(verified1.verification?.status).toBe("VERIFIED");
    expect(verified1.verification?.verifierAgentID).toBe(verifier.id);
    expect(verified1.verification?.executorAgentID).toBe(executor.id);
    const verifiedBy = verified1.verification?.verifiedBy as string[] | undefined;
    expect(verifiedBy ?? []).toContain(`tool_evidence:${evd.id}`);
    expect(verified1.task.payload).toMatchObject({
      verification: { status: "VERIFIED", executorAgentID: executor.id, verifierAgentID: verifier.id },
    });
    const types = eventTypes(store, fx.projectID);
    expect(types).toContain("COORD.VERIFIED");
    expect(types).toContain("COORD.ACCEPTED");

    // 2) Evidência autenticada via done_when do plan_step (verifyStepAcceptance).
    recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test foo" },
      output: { exitCode: 0 },
    });
    const task2 = addTask(store, {
      coordinationID: coordID,
      title: "Com etapa de plano",
      planStepID: fx.stepID,
    });
    claimTask(store, { coordinationID: coordID, taskID: task2.id, agentID: executor.id, nowMs: 1100 });
    submitTask(store, {
      coordinationID: coordID,
      taskID: task2.id,
      agentID: executor.id,
      summary: "etapa ok",
      nowMs: 1100,
    });
    const verified2 = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task2.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT",
      nowMs: 1100,
    });
    expect(verified2.status).toBe("ACCEPTED");
    expect((verified2.verification?.verifiedBy as string[] | undefined)?.length ?? 0).toBeGreaterThan(0);

    // 3) Idempotência do verify: replay não muda estado nem cria eventos.
    const task3 = addTask(store, { coordinationID: coordID, title: "Verify idempotente" });
    const evd3 = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test" },
      output: { exitCode: 0 },
    });
    claimTask(store, { coordinationID: coordID, taskID: task3.id, agentID: executor.id, nowMs: 1200 });
    submitTask(store, {
      coordinationID: coordID,
      taskID: task3.id,
      agentID: executor.id,
      summary: "ok",
      evidenceRefs: [evd3.id],
      nowMs: 1200,
    });
    const acceptedBefore = listCognitiveEvents(store, { projectID: fx.projectID, type: "COORD.ACCEPTED" }).length;
    const firstVerify = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task3.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT",
      operationID: "op-verify-3",
      nowMs: 1200,
    });
    expect(firstVerify.status).toBe("ACCEPTED");
    const acceptedAfter = listCognitiveEvents(store, { projectID: fx.projectID, type: "COORD.ACCEPTED" }).length;
    expect(acceptedAfter).toBe(acceptedBefore + 1);
    const replayVerify = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task3.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT",
      operationID: "op-verify-3",
      nowMs: 9999,
    });
    expect(replayVerify.status).toBe("ACCEPTED");
    expect(replayVerify.task.id).toBe(task3.id);
    expect(listCognitiveEvents(store, { projectID: fx.projectID, type: "COORD.ACCEPTED" }).length).toBe(acceptedAfter);
  });
});

// ---------------------------------------------------------------------------
// Mensagens e advance
// ---------------------------------------------------------------------------

describe("mensagens", () => {
  test("send/consume: validações, idempotência, filtros e inbox no advance", () => {
    const store = openStore();
    const fx = makeFixture(store);
    const coordID = makeCoord(store, fx);
    const agentA = reg(store, coordID, "builder");
    const agentB = reg(store, coordID, "planner");
    const task = addTask(store, { coordinationID: coordID, title: "Tarefa msg" });

    expectCognitionError(
      () =>
        sendMessage(store, {
          coordinationID: coordID,
          kind: "BAD" as never,
          payload: {},
        }),
      "entrada_invalida",
      400,
    );
    expectCognitionError(
      () =>
        sendMessage(store, {
          coordinationID: coordID,
          fromAgentID: "cag_missing",
          kind: "NOTICE",
        }),
      "agente_nao_encontrado",
      404,
    );
    expectCognitionError(
      () =>
        sendMessage(store, {
          coordinationID: coordID,
          toAgentID: "cag_missing",
          kind: "NOTICE",
        }),
      "agente_nao_encontrado",
      404,
    );
    expectCognitionError(
      () =>
        sendMessage(store, {
          coordinationID: coordID,
          taskID: "ctk_missing",
          kind: "NOTICE",
        }),
      "tarefa_nao_encontrada",
      404,
    );

    const sent = sendMessage(store, {
      coordinationID: coordID,
      fromAgentID: agentA.id,
      toAgentID: agentB.id,
      taskID: task.id,
      kind: "HANDOFF",
      payload: { note: "continuar" },
      operationID: "op-msg-1",
      nowMs: 1000,
    });
    expect(sent.status).toBe("PENDING");
    expect(sent.kind).toBe("HANDOFF");
    expect(sent.payload).toEqual({ note: "continuar" });
    expect(sent.consumedAt).toBeNull();
    const replayed = sendMessage(store, {
      coordinationID: coordID,
      fromAgentID: agentA.id,
      toAgentID: agentB.id,
      taskID: task.id,
      kind: "HANDOFF",
      payload: { note: "continuar" },
      operationID: "op-msg-1",
      nowMs: 2000,
    });
    expect(replayed.id).toBe(sent.id);
    expect(listMessages(store, { coordinationID: coordID }).length).toBe(1);
    expect(listMessages(store, { coordinationID: coordID, status: "PENDING" }).length).toBe(1);
    expect(listMessages(store, { coordinationID: coordID, toAgentID: agentB.id }).length).toBe(1);
    expect(listMessages(store, { coordinationID: coordID, taskID: task.id }).length).toBe(1);

    // Consumo por agente errado é bloqueado.
    expectCognitionError(
      () =>
        consumeMessage(store, {
          coordinationID: coordID,
          messageID: sent.id,
          agentID: agentA.id,
        }),
      "papel_incompativel",
      403,
    );
    const consumed = consumeMessage(store, {
      coordinationID: coordID,
      messageID: sent.id,
      agentID: agentB.id,
      operationID: "op-consume-1",
      nowMs: 3000,
    });
    expect(consumed.status).toBe("CONSUMED");
    expect(consumed.consumedAt).toBe(3000);
    const consumedReplay = consumeMessage(store, {
      coordinationID: coordID,
      messageID: sent.id,
      agentID: agentB.id,
      operationID: "op-consume-1",
      nowMs: 4000,
    });
    expect(consumedReplay.consumedAt).toBe(3000);
    expectCognitionError(
      () => consumeMessage(store, { coordinationID: coordID, messageID: sent.id, agentID: agentB.id }),
      "transicao_invalida",
      409,
    );
    expectCognitionError(
      () => consumeMessage(store, { coordinationID: coordID, messageID: "cmg_missing", agentID: agentB.id }),
      "mensagem_nao_encontrada",
      404,
    );
    expect(eventTypes(store, fx.projectID)).toContain("COORD.MESSAGE.SENT");
    expect(eventTypes(store, fx.projectID)).toContain("COORD.MESSAGE.CONSUMED");

    // advance emite mensagem TASK PENDING para a próxima tarefa READY (sem duplicar).
    const adv1 = advanceCoordination(store, { coordinationID: coordID, nowMs: 5000 });
    expect(adv1.nextAction).toBe("DISPATCH");
    expect(adv1.task?.id).toBe(task.id);
    expect(adv1.message?.kind).toBe("TASK");
    expect(adv1.message?.status).toBe("PENDING");
    expect(adv1.message?.payload).toMatchObject({
      coordinationID: coordID,
      taskID: task.id,
      title: "Tarefa msg",
    });
    expect(adv1.inbox.length).toBe(1);
    expect(adv1.inbox[0]?.id).toBe(adv1.message?.id);

    const adv2 = advanceCoordination(store, { coordinationID: coordID, nowMs: 6000 });
    expect(adv2.nextAction).toBe("DISPATCH");
    expect(adv2.message?.id).toBe(adv1.message?.id);
    expect(listMessages(store, { coordinationID: coordID, taskID: task.id, kind: "TASK" }).length).toBe(1);
  });
});

describe("advance determinístico", () => {
  test("promove PENDING→READY, DISPATCH, SUCCESS, replay idempotente e sem budget UCE", () => {
    const store = openStore();
    const fx = makeFixture(store);
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");

    const t1 = addTask(store, { coordinationID: coordID, title: "Primeira" });
    const t2 = addTask(store, { coordinationID: coordID, title: "Segunda", dependsOn: [t1.id] });
    expect(t2.status).toBe("PENDING");

    const budgetBefore = getCognitiveBudget(store, fx.missionID);
    expect(budgetBefore?.cycles_used).toBe(0);
    expect(budgetBefore?.applications_used).toBe(0);

    const adv1 = advanceCoordination(store, {
      coordinationID: coordID,
      operationID: "op-adv-1",
      nowMs: 1000,
    });
    expect(adv1.tickCount).toBe(1);
    expect(adv1.stalled).toBe(false);
    expect(adv1.deadlock).toBe(false);
    expect(adv1.nextAction).toBe("DISPATCH");
    expect(adv1.proposedOutcome).toBeNull();
    expect(adv1.task?.id).toBe(t1.id);
    expect(adv1.message?.kind).toBe("TASK");

    // Replay idempotente: não incrementa tick nem cria evento novo.
    const eventsBeforeReplay = listCognitiveEvents(store, { projectID: fx.projectID }).length;
    const replay = advanceCoordination(store, {
      coordinationID: coordID,
      operationID: "op-adv-1",
      nowMs: 9999,
    });
    expect(replay.tickCount).toBe(1);
    expect(getCoordinationView(store, coordID).coordination.tickCount).toBe(1);
    expect(listCognitiveEvents(store, { projectID: fx.projectID }).length).toBe(eventsBeforeReplay);
    expect(listCognitiveEvents(store, { projectID: fx.projectID, type: "COORD.ADVANCED" }).length).toBe(1);

    // Completa t1 com evidência real.
    const evd1 = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test t1" },
      output: { exitCode: 0 },
    });
    completeTask(store, coordID, t1.id, executor.id, verifier.id, [evd1.id], 1500);

    const adv2 = advanceCoordination(store, { coordinationID: coordID, nowMs: 2000 });
    expect(adv2.tickCount).toBe(2);
    const view2 = getCoordinationView(store, coordID);
    expect(view2.tasks.find((item) => item.id === t2.id)?.status).toBe("READY");
    expect(adv2.nextAction).toBe("DISPATCH");
    expect(adv2.task?.id).toBe(t2.id);
    expect(adv2.proposedOutcome).toBeNull();

    // Completa t2 -> todas ACCEPTED → HALT_RECOMMENDED SUCCESS.
    const evd2 = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test t2" },
      output: { exitCode: 0 },
    });
    completeTask(store, coordID, t2.id, executor.id, verifier.id, [evd2.id], 2500);
    const adv3 = advanceCoordination(store, { coordinationID: coordID, nowMs: 3000 });
    expect(adv3.tickCount).toBe(3);
    expect(adv3.nextAction).toBe("HALT_RECOMMENDED");
    expect(adv3.proposedOutcome).toBe("SUCCESS");
    expect(adv3.stalled).toBe(false);
    expect(adv3.deadlock).toBe(false);
    expect(adv3.task).toBeNull();
    expect(adv3.message).toBeNull();

    // advance não consome budget UCE.
    const budgetAfter = getCognitiveBudget(store, fx.missionID);
    expect(budgetAfter?.cycles_used).toBe(0);
    expect(budgetAfter?.applications_used).toBe(0);
  });

  test("deadlock (BLOCKED e dependência impossível) e stalled por maxTicks", () => {
    const store = openStore();
    const fx = makeFixture(store);

    // 1) Tarefa BLOCKED sem trabalho ativo -> deadlock.
    const coordBlocked = makeCoord(store, fx);
    const tBlocked = addTask(store, { coordinationID: coordBlocked, title: "Bloqueada" });
    updateTask(store, { coordinationID: coordBlocked, taskID: tBlocked.id, status: "BLOCKED" });
    const advBlocked = advanceCoordination(store, { coordinationID: coordBlocked, nowMs: 1000 });
    expect(advBlocked.deadlock).toBe(true);
    expect(advBlocked.nextAction).toBe("HALT_RECOMMENDED");
    expect(advBlocked.proposedOutcome).toBe("BLOCKED");
    expect(advBlocked.blockers).toContain("coord:deadlock");
    expect(advBlocked.blockers).toContain(`task:${tBlocked.id}:bloqueada`);
    expect(listCognitiveEvents(store, { projectID: fx.projectID, type: "COORD.DEADLOCK" }).length).toBe(1);

    // 2) PENDING com dependência FAILED (impossível) -> deadlock.
    const coordDep = makeCoord(store, fx);
    const executor = reg(store, coordDep, "builder");
    const verifier = reg(store, coordDep, "planner");
    const first = addTask(store, { coordinationID: coordDep, title: "Falha" });
    const second = addTask(store, { coordinationID: coordDep, title: "Depende da falha", dependsOn: [first.id] });
    claimTask(store, { coordinationID: coordDep, taskID: first.id, agentID: executor.id, nowMs: 1500 });
    submitTask(store, {
      coordinationID: coordDep,
      taskID: first.id,
      agentID: executor.id,
      summary: "ruim",
      nowMs: 1500,
    });
    verifyCoordinationTask(store, {
      coordinationID: coordDep,
      taskID: first.id,
      verifierAgentID: verifier.id,
      decision: "REJECT",
      nowMs: 1500,
    });
    const advDep = advanceCoordination(store, { coordinationID: coordDep, nowMs: 2000 });
    expect(advDep.deadlock).toBe(true);
    expect(advDep.nextAction).toBe("HALT_RECOMMENDED");
    expect(advDep.proposedOutcome).toBe("BLOCKED");
    expect(advDep.blockers).toContain(`task:${second.id}:dependencia_impossivel:${first.id}`);

    // 3) maxTicks excedido -> stalled.
    const coordStalled = makeCoord(store, fx, { maxTicks: 1 });
    addTask(store, { coordinationID: coordStalled, title: "Tarefa longa" });
    const tick1 = advanceCoordination(store, { coordinationID: coordStalled, nowMs: 3000 });
    expect(tick1.tickCount).toBe(1);
    expect(tick1.stalled).toBe(false);
    expect(tick1.nextAction).toBe("DISPATCH");
    const tick2 = advanceCoordination(store, { coordinationID: coordStalled, nowMs: 4000 });
    expect(tick2.tickCount).toBe(2);
    expect(tick2.stalled).toBe(true);
    expect(tick2.nextAction).toBe("HALT_RECOMMENDED");
    expect(tick2.proposedOutcome).toBe("BLOCKED");
    expect(tick2.blockers).toContain("coord:max_ticks_excedido");
    expect(listCognitiveEvents(store, { projectID: fx.projectID, type: "COORD.STALLED" }).length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// HALT e resume
// ---------------------------------------------------------------------------

describe("HALT terminal e resume", () => {
  test("HALT: validações, checkpoint COORD, lease liberado e bloqueio de mutações", () => {
    const store = openStore();
    const fx = makeFixture(store);
    const coordID = makeCoord(store, fx);
    const builder = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");

    // SUCCESS sem tarefas.
    expectCognitionError(
      () => haltCoordination(store, { coordinationID: coordID, outcome: "SUCCESS", reasonCode: "vazio" }),
      "sem_tarefas",
      409,
    );
    // outcome / reasonCode inválidos.
    expectCognitionError(
      () =>
        haltCoordination(store, {
          coordinationID: coordID,
          outcome: "NOPE" as never,
          reasonCode: "x",
        }),
      "halt_invalido",
      400,
    );
    expectCognitionError(
      () => haltCoordination(store, { coordinationID: coordID, outcome: "PARTIAL", reasonCode: "   " }),
      "halt_invalido",
      400,
    );

    const task = addTask(store, { coordinationID: coordID, title: "Pendente" });
    // SUCCESS com tarefa pendente.
    expectCognitionError(
      () => haltCoordination(store, { coordinationID: coordID, outcome: "SUCCESS", reasonCode: "cedo" }),
      "tarefas_pendentes",
      409,
    );

    // Claim ativo para checar liberação de lease no HALT.
    claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: builder.id });
    expect(getCognitiveLease(store, `task:${task.id}`)?.expires_at ?? 0).toBeGreaterThan(0);

    const halted = haltCoordination(store, {
      coordinationID: coordID,
      outcome: "PARTIAL",
      reasonCode: "parcial",
      report: { note: "interrompido" },
      operationID: "op-halt-1",
      nowMs: 5000,
    });
    expect(halted.view.coordination.state).toBe("HALTED");
    expect(halted.view.coordination.haltOutcome).toBe("PARTIAL");
    expect(halted.view.coordination.haltReason).toBe("parcial");
    expect(halted.view.coordination.haltedAt).toBe(5000);
    expect(halted.view.agents.every((agent) => agent.status === "STOPPED")).toBe(true);
    expect(halted.checkpointID.startsWith("ccp_")).toBe(true);

    // Lease liberado e checkpoint COORD criado com snapshot.
    expect(getCognitiveLease(store, `task:${task.id}`)?.expires_at).toBe(0);
    const checkpoint = getCognitiveCheckpoint(store, halted.checkpointID);
    expect(checkpoint?.kind).toBe("COORD");
    expect(checkpoint?.mission_id).toBe(fx.missionID);
    const checkpointPayload = JSON.parse(checkpoint?.payload_json ?? "{}") as Record<string, unknown>;
    expect(checkpointPayload.coordinationID).toBe(coordID);
    expect(checkpointPayload.state).toBe("HALTED");
    const types = eventTypes(store, fx.projectID);
    expect(types).toContain("COORD.HALTED");
    expect(types).toContain("KERNEL.CHECKPOINT");

    // Replay idempotente do HALT não cria novo evento/checkpoint.
    const haltedEventsBefore = listCognitiveEvents(store, { projectID: fx.projectID, type: "COORD.HALTED" }).length;
    const haltReplay = haltCoordination(store, {
      coordinationID: coordID,
      outcome: "PARTIAL",
      reasonCode: "parcial",
      report: { note: "interrompido" },
      operationID: "op-halt-1",
      nowMs: 6000,
    });
    expect(haltReplay.checkpointID).toBe(halted.checkpointID);
    expect(listCognitiveEvents(store, { projectID: fx.projectID, type: "COORD.HALTED" }).length).toBe(
      haltedEventsBefore,
    );
    // Segundo HALT (novo operationID) -> já haltada.
    expectCognitionError(
      () => haltCoordination(store, { coordinationID: coordID, outcome: "PARTIAL", reasonCode: "de novo" }),
      "coordenacao_ja_haltada",
      409,
    );

    // HALT terminal bloqueia todas as mutações.
    expectCognitionError(
      () => assertCoordinationMutable(store, coordID),
      "coordenacao_haltada",
      409,
    );
    expectCognitionError(
      () => addTask(store, { coordinationID: coordID, title: "Depois do halt" }),
      "coordenacao_haltada",
      409,
    );
    expectCognitionError(
      () => registerAgent(store, { coordinationID: coordID, role: "builder" }),
      "coordenacao_haltada",
      409,
    );
    expectCognitionError(
      () => updateTask(store, { coordinationID: coordID, taskID: task.id, title: "x" }),
      "coordenacao_haltada",
      409,
    );
    expectCognitionError(
      () => claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: builder.id }),
      "coordenacao_haltada",
      409,
    );
    expectCognitionError(
      () => releaseTask(store, { coordinationID: coordID, taskID: task.id, agentID: builder.id }),
      "coordenacao_haltada",
      409,
    );
    expectCognitionError(
      () => submitTask(store, { coordinationID: coordID, taskID: task.id, agentID: builder.id }),
      "coordenacao_haltada",
      409,
    );
    expectCognitionError(
      () => sendMessage(store, { coordinationID: coordID, kind: "NOTICE", payload: {} }),
      "coordenacao_haltada",
      409,
    );
    expectCognitionError(
      () => consumeMessage(store, { coordinationID: coordID, messageID: "cmg_x" }),
      "coordenacao_haltada",
      409,
    );
    expectCognitionError(
      () => advanceCoordination(store, { coordinationID: coordID }),
      "coordenacao_haltada",
      409,
    );
    expectCognitionError(
      () =>
        verifyCoordinationTask(store, {
          coordinationID: coordID,
          taskID: task.id,
          verifierAgentID: verifier.id,
          decision: "ACCEPT",
        }),
      "coordenacao_haltada",
      409,
    );
    expectCognitionError(
      () => resumeCoordination(store, { coordinationID: coordID }),
      "coordenacao_haltada",
      409,
    );
  });

  test("HALT SUCCESS aceita quando todas as tarefas estão ACCEPTED", () => {
    const store = openStore();
    const fx = makeFixture(store);
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");
    const task = addTask(store, { coordinationID: coordID, title: "Concluível" });
    const evd = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test done" },
      output: { exitCode: 0 },
    });
    completeTask(store, coordID, task.id, executor.id, verifier.id, [evd.id], 1000);
    const halted = haltCoordination(store, {
      coordinationID: coordID,
      outcome: "SUCCESS",
      reasonCode: "tudo_aceito",
      nowMs: 2000,
    });
    expect(halted.view.coordination.state).toBe("HALTED");
    expect(halted.view.coordination.haltOutcome).toBe("SUCCESS");
    expect(halted.checkpointID.length).toBeGreaterThan(0);
  });

  test("resume/restart em arquivo preserva estado, event chain e emite COORD.RESUMED", () => {
    const dir = makeTempDir("memd-coord-file-");
    const dbPath = join(dir, "coord.db");
    const first = new Store(dbPath);
    const fx = makeFixture(first, { dir });
    const coordID = makeCoord(first, fx);
    const builder = reg(first, coordID, "builder");
    const task = addTask(first, { coordinationID: coordID, title: "Persistente" });
    sendMessage(first, {
      coordinationID: coordID,
      fromAgentID: builder.id,
      kind: "NOTICE",
      payload: { ok: true },
    });
    advanceCoordination(first, { coordinationID: coordID, nowMs: 1000 });
    first.close();

    const second = new Store(dbPath);
    stores.push(second);
    const view = getCoordinationView(second, coordID, fx.projectID);
    expect(view.coordination.state).toBe("ACTIVE");
    expect(view.coordination.tickCount).toBe(1);
    expect(view.tasks.length).toBe(1);
    expect(view.tasks[0]?.title).toBe("Persistente");
    expect(view.agents.length).toBe(1);
    expect(view.agents[0]?.id).toBe(builder.id);
    expect(view.messages.length).toBe(2); // NOTICE + TASK emitida pelo advance
    expect(view.inbox.length).toBe(2);
    expect(view.nextAction).toBe("DISPATCH");
    expect(view.nextTask?.id).toBe(task.id);

    // Reconstrução via resume em coordenação ACTIVE.
    const resumed = resumeCoordination(second, { coordinationID: coordID, nowMs: 2000 });
    expect(resumed.view.coordination.id).toBe(coordID);
    expect(resumed.nextAction).toBe("DISPATCH");
    expect(resumed.checkpoint).toBeNull();
    expect(eventTypes(second, fx.projectID)).toContain("COORD.RESUMED");

    // Hash chain dos eventos cognitivos permanece íntegra.
    const chain = verifyCognitiveEventChain(second);
    expect(chain.ok).toBe(true);
    expect(chain.checked).toBeGreaterThan(0);
    const types = new Set(eventTypes(second, fx.projectID));
    for (const expected of [
      "COORD.CREATED",
      "COORD.AGENT.REGISTERED",
      "COORD.TASK.ADDED",
      "COORD.MESSAGE.SENT",
      "COORD.ADVANCED",
      "COORD.RESUMED",
    ]) {
      expect(types.has(expected)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Read-only sobre tabelas canônicas
// ---------------------------------------------------------------------------

describe("read-only sobre tabelas canônicas", () => {
  test("fluxo completo de coordenação não altera tabelas canônicas", () => {
    const store = openStore();
    const fx = makeFixture(store);
    const before = canonicalSnapshot(store);

    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");
    const evd = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test foo" },
      output: { exitCode: 0 },
    });
    const task = addTask(store, {
      coordinationID: coordID,
      title: "Tarefa completa",
      planStepID: fx.stepID,
      roleRequired: "builder",
      doneWhen: [{ kind: "manual" }],
    });
    advanceCoordination(store, { coordinationID: coordID, nowMs: 1000 });
    claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executor.id, nowMs: 1100 });
    submitTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: executor.id,
      summary: "ok",
      evidenceRefs: [evd.id],
      nowMs: 1100,
    });
    const verified = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT",
      manualConfirmations: ["crit_1"],
      nowMs: 1100,
    });
    expect(verified.status).toBe("ACCEPTED");
    advanceCoordination(store, { coordinationID: coordID, nowMs: 1200 });
    const halted = haltCoordination(store, {
      coordinationID: coordID,
      outcome: "SUCCESS",
      reasonCode: "fluxo_ok",
      nowMs: 1300,
    });
    expect(halted.view.coordination.haltOutcome).toBe("SUCCESS");

    expect(canonicalSnapshot(store)).toBe(before);
    expect(getPlan(store, fx.projectID, fx.planID)?.steps[0]?.status).toBe("pendente");
  });
});
