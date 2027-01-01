import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Store } from "../src/db.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import { createPlan, updatePlanStep, type AcceptanceCriterionInput } from "../src/core/plans.ts";
import { recordToolEvidence, verifyStepAcceptance } from "../src/core/orchestration.ts";
import { createMission } from "../src/cognition/cos.ts";
import {
  CognitionError,
  type CognitionErrorCode,
  type CognitiveCriterion,
  type CoordinationStateView,
} from "../src/cognition/types.ts";
import { listCognitiveEvents, verifyCognitiveEventChain } from "../src/cognition/events.ts";
import {
  getCognitiveMission,
  haltCognitiveMission,
  parseCognitiveCriteria,
  updateCognitiveMissionState,
} from "../src/cognition/kernel.ts";
import {
  acceptanceStillValid,
  addTask,
  advanceCoordination,
  assertCoordinationMutable,
  claimTask,
  consumeMessage,
  createCoordination,
  getCoordination,
  getCoordinationView,
  haltCoordination,
  registerAgent,
  releaseTask,
  reopenCoordinationTask,
  resumeCoordination,
  sendMessage,
  submitTask,
  updateTask,
  verifyCoordinationTask,
} from "../src/cognition/coordination.ts";

// ---------------------------------------------------------------------------
// Viabilidade de encerramento (v0.8) — contrato T3.1–T3.6:
// consistência coordenação × missão × derivação de status × HALT.
// Tudo em memória/tmpdir isolado, sem rede e sem LLM.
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

function makeTempDir(prefix = "memd-v08-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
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

function makeFixture(
  store: Store,
  options: { criteria?: CognitiveCriterion[]; doneWhen?: AcceptanceCriterionInput[] } = {},
): Fixture {
  const dir = makeTempDir();
  const projectID = "prj_v08";
  const sessionID = "sess_v08";
  ensureProject(store, { id: projectID, directory: dir });
  ensureSession(store, { sessionID, projectID, directory: dir });
  const plan = createPlan(store, {
    projectID,
    sessionID,
    title: "Plano v08",
    goal: "Consistência de encerramento",
    steps: [
      {
        title: "Etapa v08",
        doneWhen: options.doneWhen ?? [
          { id: "tests", kind: "test", description: "teste passa", command: "bun test v08" },
        ],
      },
    ],
  });
  const mission = createMission(store, {
    projectID,
    sessionID,
    role: "software-engineer",
    problem: "Consistência de encerramento",
    planID: plan.id,
    ...(options.criteria !== undefined ? { criteria: options.criteria } : {}),
  });
  const stepID = plan.steps[0]?.id ?? "";
  if (!stepID) throw new Error("fixture sem etapa de plano");
  return {
    projectID,
    sessionID,
    missionID: mission.id,
    planID: plan.id,
    stepID,
    dir,
  };
}

function startCoordination(
  store: Store,
  fx: Fixture,
): { coordID: string; executorID: string; verifierID: string } {
  const coordID = createCoordination(store, { projectID: fx.projectID, missionID: fx.missionID }).coordination.id;
  const executor = registerAgent(store, { coordinationID: coordID, role: "builder" });
  const verifier = registerAgent(store, { coordinationID: coordID, role: "planner" });
  return { coordID, executorID: executor.id, verifierID: verifier.id };
}

function recordPassingEvidence(store: Store, fx: Fixture, command = "bun test v08"): string {
  return recordToolEvidence(store, {
    projectID: fx.projectID,
    sessionID: fx.sessionID,
    directory: fx.dir,
    tool: "bash",
    status: "completed",
    input: { command },
    output: { exitCode: 0 },
  }).id;
}

function acceptTask(
  store: Store,
  coordID: string,
  taskID: string,
  executorID: string,
  verifierID: string,
  options: { evidenceRefs?: string[]; nowMs?: number } = {},
): void {
  const nowMs = options.nowMs ?? 1000;
  claimTask(store, { coordinationID: coordID, taskID, agentID: executorID, nowMs });
  submitTask(store, {
    coordinationID: coordID,
    taskID,
    agentID: executorID,
    summary: "resultado",
    ...(options.evidenceRefs !== undefined ? { evidenceRefs: options.evidenceRefs } : {}),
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

interface HaltAttempt {
  view: CoordinationStateView;
  error: unknown;
  declaredSuccess: boolean;
}

function attemptSuccessHalt(store: Store, coordinationID: string): HaltAttempt {
  let error: unknown = null;
  try {
    haltCoordination(store, {
      coordinationID,
      outcome: "SUCCESS",
      reasonCode: "sucesso_contratual",
      nowMs: 5000,
    });
  } catch (caught) {
    error = caught;
  }
  const view = getCoordinationView(store, coordinationID);
  return {
    view,
    error,
    declaredSuccess: view.coordination.state === "HALTED" && view.coordination.haltOutcome === "SUCCESS",
  };
}

// Cenário comum a T3.3/T3.4: aceite inicialmente válido vinculado ao doneWhen
// (inclui critério file_content) e prova invalidada depois do aceite.
function setupInvalidatedAcceptance(store: Store): {
  fx: Fixture;
  coordID: string;
  taskID: string;
  stepID: string;
} {
  const fx = makeFixture(store, {
    doneWhen: [
      { id: "tests", kind: "test", description: "teste passa", command: "bun test v08" },
      {
        id: "content1",
        kind: "file_content",
        description: "flag ready ativa",
        path: "src/feature.ts",
        pattern: "ready\\s*=\\s*true",
      },
    ],
  });
  writeFile(fx.dir, "src/feature.ts", "export const ready = true;\n");
  recordPassingEvidence(store, fx);
  const { coordID, executorID, verifierID } = startCoordination(store, fx);
  const task = addTask(store, {
    coordinationID: coordID,
    title: "Tarefa com prova de arquivo",
    planStepID: fx.stepID,
  });
  // Submissão sem evidenceRefs diretas: a autenticação depende do doneWhen
  // (teste + file_content verificados na cópia de trabalho).
  acceptTask(store, coordID, task.id, executorID, verifierID, { nowMs: 1000 });
  expect(verifyStepAcceptance(store, fx.projectID, fx.stepID).ok).toBe(true);

  // Invalidação da prova: o arquivo deixa de satisfazer o critério file_content.
  writeFile(fx.dir, "src/feature.ts", "export const ready = false;\n");
  return { fx, coordID, taskID: task.id, stepID: fx.stepID };
}

// ---------------------------------------------------------------------------
// T3.1 — Coordenação concluída com missão ainda pendente
// ---------------------------------------------------------------------------

describe("T3 — consistência de encerramento (coordenação × missão × derivação × HALT)", () => {
  test("T3.1 coordenação concluída não encerra missão com critério obrigatório pendente", () => {
    const store = openStore();
    const fx = makeFixture(store, {
      criteria: [
        { id: "C1", condition: "prova obrigatória da missão", mandatory: true, status: "OPEN", evidenceRefs: [] },
      ],
    });
    const evd = recordPassingEvidence(store, fx);
    const { coordID, executorID, verifierID } = startCoordination(store, fx);
    const task = addTask(store, {
      coordinationID: coordID,
      title: "Escopo da coordenação",
      planStepID: fx.stepID,
    });
    acceptTask(store, coordID, task.id, executorID, verifierID, { evidenceRefs: [evd], nowMs: 1000 });
    expect(verifyStepAcceptance(store, fx.projectID, fx.stepID).ok).toBe(true);

    const halted = haltCoordination(store, {
      coordinationID: coordID,
      outcome: "SUCCESS",
      reasonCode: "escopo_concluido",
      nowMs: 2000,
    });
    expect(halted.view.coordination.state).toBe("HALTED");
    expect(halted.view.coordination.haltOutcome).toBe("SUCCESS");
    expect(getCoordination(store, coordID)?.haltOutcome).toBe("SUCCESS");

    // A coordenação concluída não marca a missão como concluída nem altera critérios.
    const missionAfterCoord = getCognitiveMission(store, fx.missionID);
    expect(missionAfterCoord?.state).toBe("ACTIVE");
    expect(missionAfterCoord?.halt_outcome).toBeNull();
    expect(missionAfterCoord?.halted_at).toBeNull();
    const criteria = parseCognitiveCriteria(missionAfterCoord?.criteria_json ?? null);
    const c1 = criteria.find((criterion) => criterion.id === "C1");
    expect(c1?.mandatory).toBe(true);
    expect(c1?.status).toBe("OPEN");
    expect(c1?.evidenceRefs).toEqual([]);

    // A missão recusa SUCCESS até a prova obrigatória.
    expectCognitionError(
      () => haltCognitiveMission(store, { missionID: fx.missionID, outcome: "SUCCESS", reasonCode: "tenta_sucesso" }),
      "criterio_obrigatorio_pendente",
      409,
    );
    const missionAtEnd = getCognitiveMission(store, fx.missionID);
    expect(missionAtEnd?.state).toBe("ACTIVE");
    expect(missionAtEnd?.halt_outcome).toBeNull();
    expect(listCognitiveEvents(store, { missionID: fx.missionID, type: "KERNEL.HALT" }).length).toBe(0);
  });

  // -------------------------------------------------------------------------
  // T3.2 — Missão recusa SUCCESS por critério obrigatório aberto/sem evidência
  // -------------------------------------------------------------------------

  test("T3.2 missão recusa SUCCESS com critério obrigatório aberto ou sem evidenceRefs", () => {
    const store = openStore();
    const fx = makeFixture(store, {
      criteria: [
        { id: "C1", condition: "obrigatório", mandatory: true, status: "OPEN", evidenceRefs: [] },
        { id: "C2", condition: "não obrigatório", mandatory: false, status: "OPEN", evidenceRefs: [] },
      ],
    });

    expectCognitionError(
      () => haltCognitiveMission(store, { missionID: fx.missionID, outcome: "SUCCESS", reasonCode: "cedo" }),
      "criterio_obrigatorio_pendente",
      409,
    );
    expect(getCognitiveMission(store, fx.missionID)?.state).toBe("ACTIVE");

    // PASS sem evidenceRefs também é recusado.
    updateCognitiveMissionState(store, fx.missionID, {
      criteria: [
        { id: "C1", condition: "obrigatório", mandatory: true, status: "PASS", evidenceRefs: [] },
        { id: "C2", condition: "não obrigatório", mandatory: false, status: "OPEN", evidenceRefs: [] },
      ],
    });
    expectCognitionError(
      () => haltCognitiveMission(store, { missionID: fx.missionID, outcome: "SUCCESS", reasonCode: "sem_refs" }),
      "criterio_obrigatorio_pendente",
      409,
    );
    const mission = getCognitiveMission(store, fx.missionID);
    expect(mission?.state).toBe("ACTIVE");
    expect(mission?.halt_outcome).toBeNull();

    // Após as recusas, a missão continua mutável.
    const updated = updateCognitiveMissionState(store, fx.missionID, { pending: ["C1-ev"] });
    expect(updated.pending_json).toContain("C1-ev");
  });

  // -------------------------------------------------------------------------
  // T3.3 — Coordenação recusa SUCCESS com aceite invalidado
  // -------------------------------------------------------------------------

  test("T3.3 coordenação recusa SUCCESS quando a prova do aceite foi invalidada", () => {
    const store = openStore();
    const { fx, coordID, taskID, stepID } = setupInvalidatedAcceptance(store);

    // Pré-condições: tarefa segue ACCEPTED, mas a prova do critério não se sustenta mais.
    const taskStatus = getCoordinationView(store, coordID).tasks.find((task) => task.id === taskID)?.status;
    expect(taskStatus).toBe("ACCEPTED");
    const recheck = verifyStepAcceptance(store, fx.projectID, stepID);
    expect(recheck.ok).toBe(false);
    expect(recheck.missing).toContain("content1");

    const attempt = attemptSuccessHalt(store, coordID);
    if (attempt.error !== null) {
      expect(attempt.error).toBeInstanceOf(CognitionError);
      const cognitionError = attempt.error as CognitionError;
      expect(typeof cognitionError.code).toBe("string");
      expect([400, 409, 422]).toContain(cognitionError.status);
      expect(attempt.view.coordination.state).not.toBe("HALTED");
    } else {
      // Sem erro de domínio, o contrato ainda proíbe declarar SUCCESS.
      expect(attempt.declaredSuccess).toBe(false);
    }
  });

  // -------------------------------------------------------------------------
  // T3.4 — Derivação (view) coerente com haltCoordination
  // -------------------------------------------------------------------------

  test("T3.4 visão não recomenda SUCCESS com aceite invalidado e HALT é coerente com a visão", () => {
    const store = openStore();
    const { coordID } = setupInvalidatedAcceptance(store);

    const before = getCoordinationView(store, coordID);
    const attempt = attemptSuccessHalt(store, coordID);

    const viewRecommendsSuccess =
      before.nextAction === "HALT_RECOMMENDED" && before.proposedOutcome === "SUCCESS";
    const refusalIsDomainError =
      attempt.error === null ||
      (attempt.error instanceof CognitionError && typeof (attempt.error as CognitionError).code === "string");
    const haltRefused = attempt.error !== null || !attempt.declaredSuccess;

    expect({
      viewRecommendsSuccess,
      haltDeclaredSuccess: attempt.declaredSuccess,
      haltRefused,
      refusalIsDomainError,
    }).toEqual({
      viewRecommendsSuccess: false,
      haltDeclaredSuccess: false,
      haltRefused: true,
      refusalIsDomainError: true,
    });
  });

  // -------------------------------------------------------------------------
  // T3.5 — Imutabilidade após HALT (coordenação e missão)
  // -------------------------------------------------------------------------

  test("T3.5 HALT torna coordenação e missão terminais para mutações", () => {
    const store = openStore();
    const fx = makeFixture(store);
    const { coordID, executorID, verifierID } = startCoordination(store, fx);
    const task = addTask(store, { coordinationID: coordID, title: "Mutável antes do HALT" });

    const haltedCoord = haltCoordination(store, {
      coordinationID: coordID,
      outcome: "PARTIAL",
      reasonCode: "encerramento_terminal",
      nowMs: 1000,
    });
    expect(haltedCoord.view.coordination.state).toBe("HALTED");

    // Códigos reais: mutações em coordenação HALTED -> coordenacao_haltada
    // (assertCoordinationMutable); novo HALT -> coordenacao_ja_haltada.
    expectCognitionError(() => assertCoordinationMutable(store, coordID), "coordenacao_haltada", 409);
    expectCognitionError(
      () => addTask(store, { coordinationID: coordID, title: "Depois do HALT" }),
      "coordenacao_haltada",
      409,
    );
    expectCognitionError(
      () => updateTask(store, { coordinationID: coordID, taskID: task.id, title: "x" }),
      "coordenacao_haltada",
      409,
    );
    expectCognitionError(
      () => registerAgent(store, { coordinationID: coordID, role: "builder" }),
      "coordenacao_haltada",
      409,
    );
    expectCognitionError(
      () => claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executorID }),
      "coordenacao_haltada",
      409,
    );
    expectCognitionError(
      () => releaseTask(store, { coordinationID: coordID, taskID: task.id, agentID: executorID }),
      "coordenacao_haltada",
      409,
    );
    expectCognitionError(
      () => submitTask(store, { coordinationID: coordID, taskID: task.id, agentID: executorID }),
      "coordenacao_haltada",
      409,
    );
    expectCognitionError(
      () =>
        verifyCoordinationTask(store, {
          coordinationID: coordID,
          taskID: task.id,
          verifierAgentID: verifierID,
          decision: "ACCEPT",
        }),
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
      () => resumeCoordination(store, { coordinationID: coordID }),
      "coordenacao_haltada",
      409,
    );
    expectCognitionError(
      () => haltCoordination(store, { coordinationID: coordID, outcome: "PARTIAL", reasonCode: "de_novo" }),
      "coordenacao_ja_haltada",
      409,
    );
    expect(getCoordination(store, coordID)?.state).toBe("HALTED");
    expect(getCoordination(store, coordID)?.haltOutcome).toBe("PARTIAL");

    // Missão HALTED: mutações -> mission_halted (assertMissionMutable);
    // novo HALT -> missao_ja_haltada.
    const haltedMission = haltCognitiveMission(store, {
      missionID: fx.missionID,
      outcome: "PARTIAL",
      reasonCode: "parcial",
    });
    expect(haltedMission.state).toBe("HALTED");
    expectCognitionError(
      () => updateCognitiveMissionState(store, fx.missionID, { pending: ["x"] }),
      "mission_halted",
      409,
    );
    expectCognitionError(
      () => haltCognitiveMission(store, { missionID: fx.missionID, outcome: "PARTIAL", reasonCode: "de_novo" }),
      "missao_ja_haltada",
      409,
    );
  });

  // -------------------------------------------------------------------------
  // T3.6 — Encerramento válido com todas as provas exigidas
  // -------------------------------------------------------------------------

  test("T3.6 encerramento válido com todas as provas exigidas declara SUCCESS em coordenação e missão", () => {
    const store = openStore();
    const fx = makeFixture(store, {
      doneWhen: [
        { id: "tests", kind: "test", description: "teste passa", command: "bun test v08" },
        {
          id: "content1",
          kind: "file_content",
          description: "flag ready ativa",
          path: "src/feature.ts",
          pattern: "ready\\s*=\\s*true",
        },
      ],
    });
    writeFile(fx.dir, "src/feature.ts", "export const ready = true;\n");
    const evd = recordPassingEvidence(store, fx);
    const { coordID, executorID, verifierID } = startCoordination(store, fx);
    const task = addTask(store, {
      coordinationID: coordID,
      title: "Prova completa",
      planStepID: fx.stepID,
    });
    acceptTask(store, coordID, task.id, executorID, verifierID, { evidenceRefs: [evd], nowMs: 1000 });
    expect(verifyStepAcceptance(store, fx.projectID, fx.stepID).ok).toBe(true);

    // Critério obrigatório da missão com PASS e evidenceRefs não vazio.
    updateCognitiveMissionState(store, fx.missionID, {
      criteria: [
        { id: "C1", condition: "testes e arquivo atuais", mandatory: true, status: "PASS", evidenceRefs: [evd] },
      ],
    });

    const haltedCoord = haltCoordination(store, {
      coordinationID: coordID,
      outcome: "SUCCESS",
      reasonCode: "tudo_comprovado",
      nowMs: 2000,
    });
    expect(haltedCoord.view.coordination.state).toBe("HALTED");
    expect(haltedCoord.view.coordination.haltOutcome).toBe("SUCCESS");
    expect(haltedCoord.checkpointID.startsWith("ccp_")).toBe(true);
    expect(getCoordination(store, coordID)?.state).toBe("HALTED");
    expect(getCoordination(store, coordID)?.haltOutcome).toBe("SUCCESS");

    const haltedMission = haltCognitiveMission(store, {
      missionID: fx.missionID,
      outcome: "SUCCESS",
      reasonCode: "tudo_comprovado",
      report: { summary: "ok" },
    });
    expect(haltedMission.state).toBe("HALTED");
    expect(haltedMission.halt_outcome).toBe("SUCCESS");
    expect(typeof haltedMission.halted_at).toBe("number");
    const mission = getCognitiveMission(store, fx.missionID);
    expect(mission?.state).toBe("HALTED");
    expect(mission?.halt_outcome).toBe("SUCCESS");

    const coordEvents = listCognitiveEvents(store, { projectID: fx.projectID, type: "COORD.HALTED" });
    expect(coordEvents.length).toBe(1);
    const coordPayload = JSON.parse(coordEvents[0]?.payload_json ?? "{}") as {
      outcome?: string;
      checkpointID?: string;
    };
    expect(coordPayload.outcome).toBe("SUCCESS");
    expect(coordPayload.checkpointID).toBe(haltedCoord.checkpointID);

    const haltEvents = listCognitiveEvents(store, { missionID: fx.missionID, type: "KERNEL.HALT" });
    expect(haltEvents.length).toBe(1);
    const haltPayload = JSON.parse(haltEvents[0]?.payload_json ?? "{}") as {
      outcome?: string;
      reasonCode?: string;
    };
    expect(haltPayload.outcome).toBe("SUCCESS");
    expect(haltPayload.reasonCode).toBe("tudo_comprovado");

    const chain = verifyCognitiveEventChain(store);
    expect(chain.ok).toBe(true);
  });

  test("T3.7 aceite invalidado e posteriormente reverificado", () => {
    const store = openStore();
    const fx = makeFixture(store, {
      doneWhen: [
        { id: "tests", kind: "test", description: "teste passa", command: "bun test v08" },
        {
          id: "content1",
          kind: "file_content",
          description: "flag ready ativa",
          path: "src/feature.ts",
          pattern: "ready\\s*=\\s*true",
        },
      ],
    });
    writeFile(fx.dir, "src/feature.ts", "export const ready = true;\n");
    recordPassingEvidence(store, fx);
    const { coordID, executorID, verifierID } = startCoordination(store, fx);
    const task = addTask(store, {
      coordinationID: coordID,
      title: "T3.7 reverificação",
      planStepID: fx.stepID,
    });
    acceptTask(store, coordID, task.id, executorID, verifierID, { nowMs: 1000 });
    expect(
      acceptanceStillValid(store, { taskID: task.id, projectID: fx.projectID, coordinationID: coordID }).valid,
    ).toBe(true);

    // (a) aceite ainda válido não pode ser reaberto.
    expectCognitionError(
      () => reopenCoordinationTask(store, { coordinationID: coordID, taskID: task.id, reason: "cedo" }),
      "reabertura_invalida",
      409,
    );

    // (b) invalida a prova e reabre preservando o histórico de aprovação.
    writeFile(fx.dir, "src/feature.ts", "export const ready = false;\n");
    expect(
      acceptanceStillValid(store, { taskID: task.id, projectID: fx.projectID, coordinationID: coordID }).valid,
    ).toBe(false);
    const reopened = reopenCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      reason: "prova invalidada",
      nowMs: 2000,
    });
    expect(reopened.reopened).toBe(true);
    expect(reopened.task.status).toBe("SUBMITTED");
    expect(reopened.previousVerification?.status).toBe("VERIFIED");
    const afterReopen = getCoordinationView(store, coordID).tasks.find((item) => item.id === task.id);
    const reopenedPayload = afterReopen?.payload as {
      approvalHistory?: unknown[];
      verification?: unknown;
    } | null;
    expect(reopenedPayload?.approvalHistory?.length).toBe(1);
    expect(reopenedPayload?.verification).toBeNull();

    // (c) restaura a prova e reverifica com novo operationID.
    writeFile(fx.dir, "src/feature.ts", "export const ready = true;\n");
    const reverified = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      verifierAgentID: verifierID,
      decision: "ACCEPT",
      operationID: "op-v08-t37-reverify",
      nowMs: 3000,
    });
    expect({ accepted: reverified.accepted, status: reverified.status }).toEqual({
      accepted: true,
      status: "ACCEPTED",
    });
    const afterReverify = getCoordinationView(store, coordID).tasks.find((item) => item.id === task.id);
    const reverifiedPayload = afterReverify?.payload as {
      approvalHistory?: unknown[];
      verification?: { status?: string };
    } | null;
    expect(reverifiedPayload?.approvalHistory?.length).toBe(1);
    expect(reverifiedPayload?.verification?.status).toBe("VERIFIED");
    expect(listCognitiveEvents(store, { projectID: fx.projectID, type: "COORD.ACCEPTED" }).length).toBe(2);
    expect(
      acceptanceStillValid(store, { taskID: task.id, projectID: fx.projectID, coordinationID: coordID }).valid,
    ).toBe(true);
    const halted = haltCoordination(store, {
      coordinationID: coordID,
      outcome: "SUCCESS",
      reasonCode: "reverificado",
      nowMs: 4000,
    });
    expect(halted.view.coordination.haltOutcome).toBe("SUCCESS");
  });

  test("T3.8 critério removido ou modificado antes do HALT", () => {
    const runCase = (change: (store: Store, fx: Fixture) => void): void => {
      const store = openStore();
      const fx = makeFixture(store);
      const evd = recordPassingEvidence(store, fx);
      const { coordID, executorID, verifierID } = startCoordination(store, fx);
      const task = addTask(store, {
        coordinationID: coordID,
        title: "T3.8 critério mutável",
        planStepID: fx.stepID,
      });
      acceptTask(store, coordID, task.id, executorID, verifierID, { evidenceRefs: [evd], nowMs: 1000 });
      change(store, fx);

      const validity = acceptanceStillValid(store, {
        taskID: task.id,
        projectID: fx.projectID,
        coordinationID: coordID,
      });
      expect(validity.valid).toBe(false);
      expect(validity.reasons).toContain("criterios_alterados");
      const view = getCoordinationView(store, coordID);
      expect(view.nextAction === "HALT_RECOMMENDED" && view.proposedOutcome === "SUCCESS").toBe(false);
      expectCognitionError(
        () =>
          haltCoordination(store, {
            coordinationID: coordID,
            outcome: "SUCCESS",
            reasonCode: "ok",
            nowMs: 3000,
          }),
        "aceite_invalidado",
        409,
      );
    };

    runCase((store, fx) => {
      updatePlanStep(store, fx.projectID, fx.planID, fx.stepID, { doneWhen: [] });
    });
    runCase((store, fx) => {
      updatePlanStep(store, fx.projectID, fx.planID, fx.stepID, {
        doneWhen: [{ id: "tests", kind: "test", description: "novo critério", command: "bun test v9" }],
      });
    });
  });

  test("T3.9 repetição idempotente do encerramento", () => {
    const store = openStore();
    const fx = makeFixture(store);
    const evd = recordPassingEvidence(store, fx);
    const { coordID, executorID, verifierID } = startCoordination(store, fx);
    const task = addTask(store, {
      coordinationID: coordID,
      title: "T3.9 HALT idempotente",
      planStepID: fx.stepID,
    });
    acceptTask(store, coordID, task.id, executorID, verifierID, { evidenceRefs: [evd], nowMs: 1000 });

    const request = {
      coordinationID: coordID,
      outcome: "SUCCESS" as const,
      reasonCode: "ok",
      operationID: "op-halt-e3",
      nowMs: 3000,
    };
    const first = haltCoordination(store, request);
    expect(first.view.coordination.state).toBe("HALTED");
    expect(first.view.coordination.haltOutcome).toBe("SUCCESS");
    const haltedEventsBefore = listCognitiveEvents(store, {
      projectID: fx.projectID,
      type: "COORD.HALTED",
    }).length;
    const checkpointsBefore =
      store.get<{ c: number }>("SELECT COUNT(*) AS c FROM cognitive_checkpoints WHERE mission_id = ?", [
        fx.missionID,
      ])?.c ?? 0;
    expect(haltedEventsBefore).toBe(1);
    expect(checkpointsBefore).toBe(1);

    const replay = haltCoordination(store, { ...request, nowMs: 9999 });
    expect(replay.checkpointID).toBe(first.checkpointID);
    expect(replay.view.coordination.state).toBe("HALTED");
    expect(replay.view.coordination.haltOutcome).toBe("SUCCESS");
    expect(
      listCognitiveEvents(store, { projectID: fx.projectID, type: "COORD.HALTED" }).length,
    ).toBe(haltedEventsBefore);
    const checkpointsAfterReplay =
      store.get<{ c: number }>("SELECT COUNT(*) AS c FROM cognitive_checkpoints WHERE mission_id = ?", [
        fx.missionID,
      ])?.c ?? 0;
    expect(checkpointsAfterReplay).toBe(checkpointsBefore);

    expectCognitionError(
      () =>
        haltCoordination(store, {
          coordinationID: coordID,
          outcome: "SUCCESS",
          reasonCode: "ok",
          operationID: "op-halt-e3-2",
          nowMs: 5000,
        }),
      "coordenacao_ja_haltada",
      409,
    );
  });

  test("T3.10 falha durante encerramento sem mutação parcial", () => {
    const store = openStore();
    const fx = makeFixture(store, {
      doneWhen: [
        { id: "tests", kind: "test", description: "teste passa", command: "bun test v08" },
        {
          id: "content1",
          kind: "file_content",
          description: "flag ready ativa",
          path: "src/feature.ts",
          pattern: "ready\\s*=\\s*true",
        },
      ],
    });
    writeFile(fx.dir, "src/feature.ts", "export const ready = true;\n");
    const evd = recordPassingEvidence(store, fx);
    const { coordID, executorID, verifierID } = startCoordination(store, fx);
    const task1 = addTask(store, {
      coordinationID: coordID,
      title: "T3.10 tarefa 1",
      planStepID: fx.stepID,
    });
    const task2 = addTask(store, {
      coordinationID: coordID,
      title: "T3.10 tarefa 2",
      planStepID: fx.stepID,
    });
    acceptTask(store, coordID, task1.id, executorID, verifierID, { evidenceRefs: [evd], nowMs: 1000 });
    acceptTask(store, coordID, task2.id, executorID, verifierID, { evidenceRefs: [evd], nowMs: 1100 });

    writeFile(fx.dir, "src/feature.ts", "export const ready = false;\n");
    const coordBefore = getCoordination(store, coordID);
    const viewBefore = getCoordinationView(store, coordID);
    const taskStatusesBefore = viewBefore.tasks.map((task) => ({ id: task.id, status: task.status }));
    const agentStatusesBefore = viewBefore.agents.map((agent) => ({ id: agent.id, status: agent.status }));
    const haltedEventsBefore = listCognitiveEvents(store, {
      projectID: fx.projectID,
      type: "COORD.HALTED",
    }).length;
    const checkpointsBefore =
      store.get<{ c: number }>("SELECT COUNT(*) AS c FROM cognitive_checkpoints WHERE mission_id = ?", [
        fx.missionID,
      ])?.c ?? 0;

    expectCognitionError(
      () =>
        haltCoordination(store, {
          coordinationID: coordID,
          outcome: "SUCCESS",
          reasonCode: "deve_falhar",
          nowMs: 3000,
        }),
      "aceite_invalidado",
      409,
    );

    const coordAfter = getCoordination(store, coordID);
    expect(coordAfter?.state).toBe("ACTIVE");
    expect(coordAfter?.stateVersion).toBe(coordBefore?.stateVersion);
    expect(coordAfter?.haltOutcome).toBeNull();
    expect(coordAfter?.haltReason).toBeNull();
    expect(coordAfter?.haltedAt).toBeNull();
    const viewAfter = getCoordinationView(store, coordID);
    expect(viewAfter.tasks.map((task) => ({ id: task.id, status: task.status }))).toEqual(taskStatusesBefore);
    expect(viewAfter.agents.map((agent) => ({ id: agent.id, status: agent.status }))).toEqual(agentStatusesBefore);
    expect(
      listCognitiveEvents(store, { projectID: fx.projectID, type: "COORD.HALTED" }).length,
    ).toBe(haltedEventsBefore);
    const checkpointsAfter =
      store.get<{ c: number }>("SELECT COUNT(*) AS c FROM cognitive_checkpoints WHERE mission_id = ?", [
        fx.missionID,
      ])?.c ?? 0;
    expect(checkpointsAfter).toBe(checkpointsBefore);
    expect(verifyCognitiveEventChain(store).ok).toBe(true);
  });
});
