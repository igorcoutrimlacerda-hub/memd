import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "../src/db.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import { createPlan, recordPlanResult, updatePlanStep, type AcceptanceCriterionInput } from "../src/core/plans.ts";
import { recordToolEvidence, startPlanStep, verifyStepAcceptance } from "../src/core/orchestration.ts";
import { createMission } from "../src/cognition/cos.ts";
import { listCognitiveEvents } from "../src/cognition/events.ts";
import { CognitionError } from "../src/cognition/types.ts";
import {
  bumpStateVersion,
  getCognitiveMission,
  parseCognitiveCriteria,
  updateCognitiveMissionState,
} from "../src/cognition/kernel.ts";
import {
  acceptanceStillValid,
  addTask,
  claimTask,
  createCoordination,
  getCoordinationView,
  haltCoordination,
  latestAttemptBinding,
  latestTaskDelegation,
  listTaskDelegations,
  registerAgent,
  submitTask,
  updateTask,
  verifyCoordinationTask,
} from "../src/cognition/coordination.ts";
import { composeUpsForMission } from "../src/cognition/ups.ts";

// ---------------------------------------------------------------------------
// Contrato v0.8 — T2 (validade temporal e versionamento do aceite)
// Testes de contrato: assertam o comportamento DESEJADO, não o atual.
// Infra isolada (Store em memória + tmpdir), sem rede/LLM.
// ---------------------------------------------------------------------------

const ROOT = resolve(import.meta.dir, "../..");
const CANON = readFileSync(
  join(ROOT, "docs/prompts/STARTER-PROMPT-UNIVERSAL-PROBLEM-SOLVER-v2.0-EN.md"),
  "utf8",
);

const stores: Store[] = [];
const tempDirs: string[] = [];

function openStore(): Store {
  const store = new Store(":memory:");
  stores.push(store);
  return store;
}

function makeTempDir(prefix = "memd-v08-t2-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function write(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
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

interface Fixture {
  projectID: string;
  sessionID: string;
  missionID: string;
  planID: string;
  stepID: string;
  dir: string;
}

function makeFixture(store: Store, doneWhen: AcceptanceCriterionInput[]): Fixture {
  const dir = makeTempDir();
  const projectID = "prj_v08_t2";
  const sessionID = "sess_v08_t2";
  ensureProject(store, { id: projectID, directory: dir });
  ensureSession(store, { sessionID, projectID, directory: dir });
  const plan = createPlan(store, {
    projectID,
    sessionID,
    title: "Plano v0.8 T2",
    goal: "Validade temporal e versionamento do aceite",
    steps: [{ title: "Etapa T2", doneWhen }],
  });
  const mission = createMission(store, {
    projectID,
    sessionID,
    role: "software-engineer",
    problem: "Validade temporal e versionamento do aceite",
    planID: plan.id,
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

function makeCoord(store: Store, fx: Fixture): string {
  return createCoordination(store, {
    projectID: fx.projectID,
    missionID: fx.missionID,
  }).coordination.id;
}

function reg(store: Store, coordID: string, role: string): { id: string } {
  return registerAgent(store, { coordinationID: coordID, role });
}

type VerifyOutcome = ReturnType<typeof verifyCoordinationTask>;

/**
 * Avalia uma tentativa de verificação contra o contrato de recusa:
 * - lançar CognitionError de domínio conta como recusa;
 * - retornar accepted !== true e status !== "ACCEPTED" conta como recusa;
 * - qualquer outra exceção é erro de teste/infra e é propagada.
 */
function verifyMustRefuse(fn: () => VerifyOutcome): { refused: boolean; observed: string } {
  try {
    const result = fn();
    return {
      refused: result.accepted !== true && result.status !== "ACCEPTED",
      observed: `status=${result.status} accepted=${result.accepted} limitations=${result.limitations.join(",")}`,
    };
  } catch (error) {
    if (error instanceof CognitionError) {
      return { refused: true, observed: `CognitionError(${error.code})` };
    }
    throw error;
  }
}

function parseJsonStringList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function composeManifest(store: Store, missionID: string, role: string): { promptManifestID: string } {
  const mission = getCognitiveMission(store, missionID);
  if (!mission) throw new Error(`missão ausente para composição UPS: ${missionID}`);
  return composeUpsForMission({
    canonicalDoc: CANON,
    role,
    mission: {
      id: mission.id,
      role: mission.role,
      problem: mission.problem,
      state: mission.state,
      stateVersion: mission.state_version,
      criteria: parseCognitiveCriteria(mission.criteria_json),
      pending: parseJsonStringList(mission.pending_json),
      blockers: parseJsonStringList(mission.blockers_json),
      lastResult: mission.last_result,
    },
  });
}

function viewRecommendsSuccess(store: Store, coordID: string): boolean {
  const view = getCoordinationView(store, coordID);
  return view.nextAction === "HALT_RECOMMENDED" && view.proposedOutcome === "SUCCESS";
}

function expectHaltSuccessRefused(store: Store, coordID: string): void {
  let error: unknown = null;
  let declaredSuccess = false;
  try {
    const halted = haltCoordination(store, {
      coordinationID: coordID,
      outcome: "SUCCESS",
      reasonCode: "deve_recusar",
      nowMs: 5000,
    });
    declaredSuccess = halted.view.coordination.haltOutcome === "SUCCESS";
  } catch (caught) {
    error = caught;
  }
  expect(declaredSuccess).toBe(false);
  if (error !== null) {
    expect(error).toBeInstanceOf(CognitionError);
    const cognitionError = error as CognitionError;
    expect(cognitionError.code).toBe("aceite_invalidado");
    expect(cognitionError.status).toBe(409);
  }
}

describe("v0.8 T2 — validade temporal e versionamento do aceite", () => {
  test("T2.1 critério (doneWhen) alterado após delegação: verificação não pode aceitar evidência dos critérios antigos", () => {
    const store = openStore();
    const fx = makeFixture(store, [
      { id: "tests", kind: "test", description: "teste antigo", command: "bun test old" },
    ]);
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");

    expect(startPlanStep(store, fx.projectID, fx.planID, fx.sessionID).ok).toBe(true);
    // Evidência que atende apenas aos critérios antigos.
    const evd = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test old" },
      output: { exitCode: 0 },
    });
    const task = addTask(store, {
      coordinationID: coordID,
      title: "Tarefa delegada antes da mudança de critério",
      planStepID: fx.stepID,
    });
    // Alteração do critério da etapa DEPOIS da delegação.
    const updatedPlan = updatePlanStep(store, fx.projectID, fx.planID, fx.stepID, {
      doneWhen: [{ id: "tests", kind: "test", description: "teste novo", command: "bun test new" }],
    });
    expect(updatedPlan?.steps[0]?.doneWhen[0]?.command).toBe("bun test new");
    expect(verifyStepAcceptance(store, fx.projectID, fx.stepID).ok).toBe(false);

    claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executor.id, nowMs: 1000 });
    submitTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: executor.id,
      summary: "rodou o teste antigo",
      evidenceRefs: [evd.id],
      nowMs: 1000,
    });

    const verdict = verifyMustRefuse(() =>
      verifyCoordinationTask(store, {
        coordinationID: coordID,
        taskID: task.id,
        verifierAgentID: verifier.id,
        decision: "ACCEPT",
        nowMs: 2000,
      }),
    );
    expect(verdict.refused ? "refused" : verdict.observed).toBe("refused");
  });

  test("T2.2 arquivo relevante alterado após submissão: verificação não pode resultar ACCEPTED", () => {
    const store = openStore();
    const fx = makeFixture(store, [
      {
        id: "content1",
        kind: "file_content",
        description: "flag ready ativa",
        path: "src/feature.ts",
        pattern: "ready\\s*=\\s*true",
      },
    ]);
    write(fx.dir, "src/feature.ts", "export const ready = true;\n");
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");

    expect(startPlanStep(store, fx.projectID, fx.planID, fx.sessionID).ok).toBe(true);
    const task = addTask(store, {
      coordinationID: coordID,
      title: "Tarefa com critério de conteúdo de arquivo",
      planStepID: fx.stepID,
    });
    claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executor.id, nowMs: 1000 });
    submitTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: executor.id,
      summary: "arquivo criado com flag ready",
      nowMs: 1000,
    });
    // O pattern passa no momento da submissão.
    expect(verifyStepAcceptance(store, fx.projectID, fx.stepID).ok).toBe(true);

    // Alteração do arquivo relevante após a submissão (quebra o pattern).
    write(fx.dir, "src/feature.ts", "export const ready = false;\n");
    expect(verifyStepAcceptance(store, fx.projectID, fx.stepID).ok).toBe(false);

    const verdict = verifyMustRefuse(() =>
      verifyCoordinationTask(store, {
        coordinationID: coordID,
        taskID: task.id,
        verifierAgentID: verifier.id,
        decision: "ACCEPT",
        nowMs: 2000,
      }),
    );
    expect(verdict.refused ? "refused" : verdict.observed).toBe("refused");
  });

  test("T2.3 alteração irrelevante de estado da missão não invalida o aceite", () => {
    const store = openStore();
    const fx = makeFixture(store, [
      { id: "tests", kind: "test", description: "bun test t23", command: "bun test t23" },
    ]);
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");

    expect(startPlanStep(store, fx.projectID, fx.planID, fx.sessionID).ok).toBe(true);
    const evd = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test t23" },
      output: { exitCode: 0 },
    });
    const task = addTask(store, {
      coordinationID: coordID,
      title: "Tarefa com evidência válida",
      planStepID: fx.stepID,
    });
    claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executor.id, nowMs: 1000 });
    submitTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: executor.id,
      summary: "testes ok",
      evidenceRefs: [evd.id],
      nowMs: 1000,
    });

    // Mudança neutra via API real: não altera critério, evidência nem escopo.
    const versionBefore = getCognitiveMission(store, fx.missionID)?.state_version ?? 0;
    const patched = updateCognitiveMissionState(store, fx.missionID, {
      lastResult: "nota irrelevante registrada durante a coordenação",
    });
    expect(patched.last_result).toBe("nota irrelevante registrada durante a coordenação");
    expect(patched.role).toBe("software-engineer");
    const versionAfter = bumpStateVersion(store, fx.missionID);
    expect(versionAfter).toBeGreaterThan(versionBefore);
    expect(getCognitiveMission(store, fx.missionID)?.state_version).toBe(versionAfter);
    expect(verifyStepAcceptance(store, fx.projectID, fx.stepID).ok).toBe(true);

    const result = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT",
      nowMs: 2000,
    });
    expect({ accepted: result.accepted, status: result.status }).toEqual({
      accepted: true,
      status: "ACCEPTED",
    });
  });

  test("T2.4 manifesto UPS incompatível com a delegação: verificação deve recusar", () => {
    const store = openStore();
    const fx = makeFixture(store, [
      { id: "tests", kind: "test", description: "bun test manifesto", command: "bun test manifesto" },
    ]);
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");

    expect(startPlanStep(store, fx.projectID, fx.planID, fx.sessionID).ok).toBe(true);
    const evd = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test manifesto" },
      output: { exitCode: 0 },
    });

    // Manifesto A composto para o estado atual da missão/papel/tarefa.
    const manifestA = composeManifest(store, fx.missionID, "software-engineer");
    expect(manifestA.promptManifestID).toMatch(/^[0-9a-f]{64}$/);

    const task = addTask(store, {
      coordinationID: coordID,
      title: "Tarefa delegada com manifesto A",
      planStepID: fx.stepID,
      payload: { promptManifestID: manifestA.promptManifestID },
    });
    expect((task.payload as { promptManifestID?: string } | null)?.promptManifestID).toBe(
      manifestA.promptManifestID,
    );

    claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executor.id, nowMs: 1000 });
    submitTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: executor.id,
      summary: "submetido sob o manifesto A",
      evidenceRefs: [evd.id],
      payload: { promptManifestID: manifestA.promptManifestID },
      nowMs: 1000,
    });

    // Missão e papel mudam → manifesto B incompatível com a delegação original.
    updateCognitiveMissionState(store, fx.missionID, {
      pending: ["nova pendência que altera o bloco dinâmico"],
      criteria: [{ id: "C1", condition: "critério novo", mandatory: true, status: "OPEN", evidenceRefs: [] }],
    });
    const manifestB = composeManifest(store, fx.missionID, "builder");
    expect(manifestB.promptManifestID).not.toBe(manifestA.promptManifestID);

    const verdict = verifyMustRefuse(() =>
      verifyCoordinationTask(store, {
        coordinationID: coordID,
        taskID: task.id,
        verifierAgentID: verifier.id,
        decision: "ACCEPT",
        nowMs: 2000,
      }),
    );
    expect(verdict.refused ? "refused" : verdict.observed).toBe("refused");
  });

  test("T2.5 reenvio idempotente da mesma verificação não duplica resultado nem evento", () => {
    const store = openStore();
    const fx = makeFixture(store, [
      { id: "tests", kind: "test", description: "bun test t25", command: "bun test t25" },
    ]);
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");

    expect(startPlanStep(store, fx.projectID, fx.planID, fx.sessionID).ok).toBe(true);
    const evd = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test t25" },
      output: { exitCode: 0 },
    });
    const task = addTask(store, {
      coordinationID: coordID,
      title: "Tarefa com verificação idempotente",
      planStepID: fx.stepID,
    });
    claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executor.id, nowMs: 1000 });
    submitTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: executor.id,
      summary: "ok",
      evidenceRefs: [evd.id],
      nowMs: 1000,
    });

    const verifyInput = {
      coordinationID: coordID,
      taskID: task.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT" as const,
      operationID: "op-v08-t25-verify",
      nowMs: 5000,
    };
    const first = verifyCoordinationTask(store, verifyInput);
    expect({ accepted: first.accepted, status: first.status }).toEqual({
      accepted: true,
      status: "ACCEPTED",
    });

    const acceptedEventsBefore = listCognitiveEvents(store, {
      projectID: fx.projectID,
      type: "COORD.ACCEPTED",
    }).length;
    const verifiedEventsBefore = listCognitiveEvents(store, {
      projectID: fx.projectID,
      type: "COORD.VERIFIED",
    }).length;
    const taskBefore = getCoordinationView(store, coordID).tasks.find((item) => item.id === task.id);

    // Mesmo operationID e mesmo payload (incluindo nowMs).
    const replay = verifyCoordinationTask(store, verifyInput);
    expect(replay.status).toBe(first.status);
    expect(replay.accepted).toBe(first.accepted);
    expect(replay.unverified).toBe(first.unverified);
    expect(replay.task.id).toBe(first.task.id);
    expect(replay.task.status).toBe("ACCEPTED");
    expect(replay.verification).toEqual(first.verification);
    expect(replay.limitations).toEqual(first.limitations);

    expect(
      listCognitiveEvents(store, { projectID: fx.projectID, type: "COORD.ACCEPTED" }).length,
    ).toBe(acceptedEventsBefore);
    expect(
      listCognitiveEvents(store, { projectID: fx.projectID, type: "COORD.VERIFIED" }).length,
    ).toBe(verifiedEventsBefore);
    expect(getCoordinationView(store, coordID).tasks.find((item) => item.id === task.id)).toEqual(taskBefore);
  });

  test("T2.6 evidência invalidada após o aceite: HALT SUCCESS não pode declarar sucesso", () => {
    const store = openStore();
    const fx = makeFixture(store, [
      {
        id: "content1",
        kind: "file_content",
        description: "flag ready ativa",
        path: "src/feature.ts",
        pattern: "ready\\s*=\\s*true",
      },
    ]);
    write(fx.dir, "src/feature.ts", "export const ready = true;\n");
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");

    expect(startPlanStep(store, fx.projectID, fx.planID, fx.sessionID).ok).toBe(true);
    const task = addTask(store, {
      coordinationID: coordID,
      title: "Tarefa aceita dependente de arquivo",
      planStepID: fx.stepID,
    });
    claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executor.id, nowMs: 1000 });
    submitTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: executor.id,
      summary: "arquivo com flag ready",
      nowMs: 1000,
    });
    const accepted = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT",
      nowMs: 2000,
    });
    expect({ accepted: accepted.accepted, status: accepted.status }).toEqual({
      accepted: true,
      status: "ACCEPTED",
    });

    // Invalida a prova após o aceite e antes do HALT (quebra o pattern do arquivo).
    write(fx.dir, "src/feature.ts", "export const ready = false;\n");
    expect(verifyStepAcceptance(store, fx.projectID, fx.stepID).ok).toBe(false);

    try {
      const halted = haltCoordination(store, {
        coordinationID: coordID,
        outcome: "SUCCESS",
        reasonCode: "tudo_aceito",
        nowMs: 7000,
      });
      const outcome = halted.view.coordination.haltOutcome;
      expect(
        outcome !== "SUCCESS"
          ? "refused"
          : `haltOutcome=${String(outcome)} state=${halted.view.coordination.state}`,
      ).toBe("refused");
    } catch (error) {
      if (!(error instanceof CognitionError)) throw error;
      // Recusa por erro de domínio é aceitável para o contrato.
    }
  });

  test("T2.7 mudança real de versão sem alteração material não invalida o aceite", () => {
    const store = openStore();
    const fx = makeFixture(store, [
      { id: "tests", kind: "test", description: "bun test v08", command: "bun test v08" },
    ]);
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");

    expect(startPlanStep(store, fx.projectID, fx.planID, fx.sessionID).ok).toBe(true);
    const evd = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test v08" },
      output: { exitCode: 0 },
    });
    const task = addTask(store, {
      coordinationID: coordID,
      title: "T2.7 versão sem alteração material",
      planStepID: fx.stepID,
    });
    claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executor.id, nowMs: 1000 });
    submitTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: executor.id,
      summary: "ok",
      evidenceRefs: [evd.id],
      nowMs: 1000,
    });
    const accepted = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT",
      nowMs: 2000,
    });
    expect({ accepted: accepted.accepted, status: accepted.status }).toEqual({
      accepted: true,
      status: "ACCEPTED",
    });

    const v0 = getCognitiveMission(store, fx.missionID)?.state_version ?? 0;
    const v1 = bumpStateVersion(store, fx.missionID);
    expect(v1).toBeGreaterThan(v0);
    expect(getCognitiveMission(store, fx.missionID)?.state_version).toBe(v1);

    const validity = acceptanceStillValid(store, {
      taskID: task.id,
      projectID: fx.projectID,
      coordinationID: coordID,
    });
    expect(validity.valid).toBe(true);
    expect(viewRecommendsSuccess(store, coordID)).toBe(true);
    const halted = haltCoordination(store, {
      coordinationID: coordID,
      outcome: "SUCCESS",
      reasonCode: "versao_irrelevante",
      nowMs: 3000,
    });
    expect(halted.view.coordination.haltOutcome).toBe("SUCCESS");
  });

  test("T2.8 alteração de critério após aceite invalida o aceite", () => {
    const store = openStore();
    const fx = makeFixture(store, [
      { id: "tests", kind: "test", description: "bun test v08", command: "bun test v08" },
    ]);
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");

    expect(startPlanStep(store, fx.projectID, fx.planID, fx.sessionID).ok).toBe(true);
    const evd = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test v08" },
      output: { exitCode: 0 },
    });
    const task = addTask(store, {
      coordinationID: coordID,
      title: "T2.8 critério alterado após aceite",
      planStepID: fx.stepID,
    });
    claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executor.id, nowMs: 1000 });
    submitTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: executor.id,
      summary: "ok",
      evidenceRefs: [evd.id],
      nowMs: 1000,
    });
    const accepted = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT",
      nowMs: 2000,
    });
    expect({ accepted: accepted.accepted, status: accepted.status }).toEqual({
      accepted: true,
      status: "ACCEPTED",
    });

    const updated = updatePlanStep(store, fx.projectID, fx.planID, fx.stepID, {
      doneWhen: [{ id: "tests", kind: "test", description: "novo critério", command: "bun test v9" }],
    });
    expect(updated?.steps[0]?.doneWhen[0]?.command).toBe("bun test v9");

    const validity = acceptanceStillValid(store, {
      taskID: task.id,
      projectID: fx.projectID,
      coordinationID: coordID,
    });
    expect(validity.valid).toBe(false);
    expect(validity.reasons).toContain("criterios_alterados");
    expect(viewRecommendsSuccess(store, coordID)).toBe(false);
    expectHaltSuccessRefused(store, coordID);
  });

  test("T2.9 alteração de arquivo relevante após aceite invalida", () => {
    const store = openStore();
    const fx = makeFixture(store, [
      { id: "tests", kind: "test", description: "bun test v08", command: "bun test v08" },
      {
        id: "content1",
        kind: "file_content",
        description: "flag ready ativa",
        path: "src/feature.ts",
        pattern: "ready\\s*=\\s*true",
      },
    ]);
    write(fx.dir, "src/feature.ts", "export const ready = true;\n");
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");

    expect(startPlanStep(store, fx.projectID, fx.planID, fx.sessionID).ok).toBe(true);
    const evd = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test v08" },
      output: { exitCode: 0 },
    });
    const task = addTask(store, {
      coordinationID: coordID,
      title: "T2.9 arquivo relevante alterado",
      planStepID: fx.stepID,
    });
    claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executor.id, nowMs: 1000 });
    submitTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: executor.id,
      summary: "ok",
      evidenceRefs: [evd.id],
      nowMs: 1000,
    });
    const accepted = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT",
      nowMs: 2000,
    });
    expect({ accepted: accepted.accepted, status: accepted.status }).toEqual({
      accepted: true,
      status: "ACCEPTED",
    });

    write(fx.dir, "src/feature.ts", "export const ready = false;\n");
    const validity = acceptanceStillValid(store, {
      taskID: task.id,
      projectID: fx.projectID,
      coordinationID: coordID,
    });
    expect(validity.valid).toBe(false);
    expect(validity.reasons).toContain("evidencia_invalidada");
    expectHaltSuccessRefused(store, coordID);
  });

  test("T2.10 alteração de arquivo irrelevante não invalida", () => {
    const store = openStore();
    const fx = makeFixture(store, [
      {
        id: "content1",
        kind: "file_content",
        description: "flag ready ativa",
        path: "src/feature.ts",
        pattern: "ready\\s*=\\s*true",
      },
    ]);
    write(fx.dir, "src/feature.ts", "export const ready = true;\n");
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");

    expect(startPlanStep(store, fx.projectID, fx.planID, fx.sessionID).ok).toBe(true);
    const task = addTask(store, {
      coordinationID: coordID,
      title: "T2.10 arquivo irrelevante alterado",
      planStepID: fx.stepID,
    });
    claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executor.id, nowMs: 1000 });
    submitTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: executor.id,
      summary: "ok",
      nowMs: 1000,
    });
    const accepted = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT",
      nowMs: 2000,
    });
    expect({ accepted: accepted.accepted, status: accepted.status }).toEqual({
      accepted: true,
      status: "ACCEPTED",
    });

    write(fx.dir, "docs/notas.md", "# notas irrelevantes\n");
    const validity = acceptanceStillValid(store, {
      taskID: task.id,
      projectID: fx.projectID,
      coordinationID: coordID,
    });
    expect(validity.valid).toBe(true);
    const halted = haltCoordination(store, {
      coordinationID: coordID,
      outcome: "SUCCESS",
      reasonCode: "arquivo_irrelevante",
      nowMs: 3000,
    });
    expect(halted.view.coordination.haltOutcome).toBe("SUCCESS");
  });

  test("T2.11 tentativa substituída por outra invalida o aceite", () => {
    const store = openStore();
    const fx = makeFixture(store, [
      { id: "tests", kind: "test", description: "bun test v08", command: "bun test v08" },
    ]);
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");

    expect(startPlanStep(store, fx.projectID, fx.planID, fx.sessionID).ok).toBe(true);
    const attempt1 = store.get<{ id: string; workspace_id: string }>(
      `SELECT id, workspace_id FROM plan_step_attempts
        WHERE project_id = ? AND step_id = ?
        ORDER BY started_at DESC, rowid DESC LIMIT 1`,
      [fx.projectID, fx.stepID],
    );
    if (!attempt1) throw new Error("fixture T2.11: tentativa inicial ausente");
    const evd = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test v08" },
      output: { exitCode: 0 },
    });
    const task = addTask(store, {
      coordinationID: coordID,
      title: "T2.11 tentativa substituída",
      planStepID: fx.stepID,
    });
    const delegation = latestTaskDelegation(store, task.id);
    expect(delegation?.kind).toBe("delegation");
    expect(delegation?.stepAttemptID).toBe(attempt1.id);
    expect(delegation?.workspaceID).toBe(attempt1.workspace_id);

    claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executor.id, nowMs: 1000 });
    submitTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: executor.id,
      summary: "ok",
      evidenceRefs: [evd.id],
      nowMs: 1000,
    });
    const accepted = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT",
      nowMs: 2000,
    });
    expect({ accepted: accepted.accepted, status: accepted.status }).toEqual({
      accepted: true,
      status: "ACCEPTED",
    });
    expect(
      acceptanceStillValid(store, { taskID: task.id, projectID: fx.projectID, coordinationID: coordID }).valid,
    ).toBe(true);

    const failed = recordPlanResult(store, fx.projectID, fx.planID, fx.stepID, {
      sessionID: fx.sessionID,
      status: "failed",
      summary: "falha controlada",
    });
    expect(failed?.run?.failedAttemptsCurrentStep).toBe(1);
    const restarted = startPlanStep(store, fx.projectID, fx.planID, fx.sessionID, fx.stepID);
    expect(restarted.ok).toBe(true);
    const attempt2 = store.get<{ id: string }>(
      `SELECT id FROM plan_step_attempts
        WHERE project_id = ? AND step_id = ?
        ORDER BY started_at DESC, rowid DESC LIMIT 1`,
      [fx.projectID, fx.stepID],
    );
    expect(attempt2?.id).not.toBe(attempt1.id);

    const validity = acceptanceStillValid(store, {
      taskID: task.id,
      projectID: fx.projectID,
      coordinationID: coordID,
    });
    expect(validity.valid).toBe(false);
    expect(validity.reasons).toContain("tentativa_substituida");
    expect(viewRecommendsSuccess(store, coordID)).toBe(false);
    expectHaltSuccessRefused(store, coordID);
  });

  test("T2.12 preservação do manifesto original após submitTask", () => {
    const store = openStore();
    const fx = makeFixture(store, [
      { id: "tests", kind: "test", description: "bun test v08", command: "bun test v08" },
    ]);
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");
    expect(startPlanStep(store, fx.projectID, fx.planID, fx.sessionID).ok).toBe(true);
    const evd = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test v08" },
      output: { exitCode: 0 },
    });
    const manifestA = composeManifest(store, fx.missionID, "software-engineer");
    expect(manifestA.promptManifestID).toMatch(/^[0-9a-f]{64}$/);

    const task = addTask(store, {
      coordinationID: coordID,
      title: "T2.12 manifesto preservado",
      planStepID: fx.stepID,
      payload: { promptManifestID: manifestA.promptManifestID },
    });
    const afterAdd = listTaskDelegations(store, task.id);
    const delegationRecords = afterAdd.filter((record) => record.kind === "delegation");
    expect(delegationRecords.length).toBe(1);
    expect(delegationRecords[0]?.manifestID).toBe(manifestA.promptManifestID);

    claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executor.id, nowMs: 1000 });
    const afterClaim = listTaskDelegations(store, task.id);
    const attemptRecords = afterClaim.filter((record) => record.kind === "attempt");
    expect(attemptRecords.length).toBe(1);
    expect(attemptRecords[0]?.manifestID).toBe(manifestA.promptManifestID);

    submitTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: executor.id,
      summary: "ok",
      evidenceRefs: [evd.id],
      payload: { promptManifestID: manifestA.promptManifestID },
      nowMs: 1000,
    });
    const afterSubmit = listTaskDelegations(store, task.id);
    expect(afterSubmit.filter((record) => record.kind === "delegation").every((record) => record.manifestID === manifestA.promptManifestID)).toBe(true);
    expect(afterSubmit.filter((record) => record.kind === "attempt").every((record) => record.manifestID === manifestA.promptManifestID)).toBe(true);

    const accepted = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT",
      nowMs: 2000,
    });
    expect({ accepted: accepted.accepted, status: accepted.status }).toEqual({
      accepted: true,
      status: "ACCEPTED",
    });

    // Subcaso negativo: manifesto da submissão diverge da delegação original.
    const storeB = openStore();
    const fxB = makeFixture(storeB, [
      { id: "tests", kind: "test", description: "bun test v08", command: "bun test v08" },
    ]);
    const coordB = makeCoord(storeB, fxB);
    const executorB = reg(storeB, coordB, "builder");
    const verifierB = reg(storeB, coordB, "planner");
    expect(startPlanStep(storeB, fxB.projectID, fxB.planID, fxB.sessionID).ok).toBe(true);
    const evdB = recordToolEvidence(storeB, {
      projectID: fxB.projectID,
      sessionID: fxB.sessionID,
      directory: fxB.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test v08" },
      output: { exitCode: 0 },
    });
    const manifestB = composeManifest(storeB, fxB.missionID, "software-engineer");
    const taskB = addTask(storeB, {
      coordinationID: coordB,
      title: "T2.12 manifesto divergente",
      planStepID: fxB.stepID,
      payload: { promptManifestID: manifestB.promptManifestID },
    });
    claimTask(storeB, { coordinationID: coordB, taskID: taskB.id, agentID: executorB.id, nowMs: 1000 });
    submitTask(storeB, {
      coordinationID: coordB,
      taskID: taskB.id,
      agentID: executorB.id,
      summary: "ok",
      evidenceRefs: [evdB.id],
      payload: { promptManifestID: "f".repeat(64) },
      nowMs: 1000,
    });
    const refused = verifyCoordinationTask(storeB, {
      coordinationID: coordB,
      taskID: taskB.id,
      verifierAgentID: verifierB.id,
      decision: "ACCEPT",
      nowMs: 2000,
    });
    expect(refused.accepted).toBe(false);
    expect(refused.status).toBe("UNVERIFIED");
    expect(refused.limitations).toContain("manifesto_submissao_divergente");
  });

  test("T2.13 manifesto omitido na submissão impede aceite", () => {
    const store = openStore();
    const fx = makeFixture(store, [
      { id: "tests", kind: "test", description: "bun test v08", command: "bun test v08" },
    ]);
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");
    expect(startPlanStep(store, fx.projectID, fx.planID, fx.sessionID).ok).toBe(true);
    const evd = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test v08" },
      output: { exitCode: 0 },
    });
    const manifestA = composeManifest(store, fx.missionID, "software-engineer");
    expect(manifestA.promptManifestID).toMatch(/^[0-9a-f]{64}$/);
    const task = addTask(store, {
      coordinationID: coordID,
      title: "T2.13 manifesto omitido",
      planStepID: fx.stepID,
      payload: { promptManifestID: manifestA.promptManifestID },
    });
    claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executor.id, nowMs: 1000 });
    submitTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: executor.id,
      summary: "sem manifesto",
      evidenceRefs: [evd.id],
      nowMs: 1000,
    });
    const result = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT",
      nowMs: 2000,
    });
    expect(result.accepted).toBe(false);
    expect(result.status).toBe("UNVERIFIED");
    expect(result.limitations).toContain("manifesto_submissao_ausente");
  });

  test("T2.14 manifesto inválido na delegação impede aceite", () => {
    const store = openStore();
    const fx = makeFixture(store, [
      { id: "tests", kind: "test", description: "bun test v08", command: "bun test v08" },
    ]);
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");
    expect(startPlanStep(store, fx.projectID, fx.planID, fx.sessionID).ok).toBe(true);
    const evd = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test v08" },
      output: { exitCode: 0 },
    });
    const task = addTask(store, {
      coordinationID: coordID,
      title: "T2.14 manifesto inválido",
      planStepID: fx.stepID,
      payload: { promptManifestID: "nao-e-sha256" },
    });
    claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executor.id, nowMs: 1000 });
    submitTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: executor.id,
      summary: "manifesto inválido",
      evidenceRefs: [evd.id],
      payload: { promptManifestID: "nao-e-sha256" },
      nowMs: 1000,
    });
    const result = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT",
      nowMs: 2000,
    });
    expect(result.accepted).toBe(false);
    expect(result.status).toBe("UNVERIFIED");
    expect(result.limitations).toContain("manifesto_invalido");
  });

  test("T2.15 registro legado sem delegação é tratado explicitamente", () => {
    const store = openStore();
    const fx = makeFixture(store, [
      { id: "tests", kind: "test", description: "bun test v08", command: "bun test v08" },
    ]);
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");
    expect(startPlanStep(store, fx.projectID, fx.planID, fx.sessionID).ok).toBe(true);
    const evd = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test v08" },
      output: { exitCode: 0 },
    });
    const task = addTask(store, {
      coordinationID: coordID,
      title: "T2.15 legado sem delegação",
      planStepID: fx.stepID,
    });
    claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executor.id, nowMs: 1000 });
    submitTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: executor.id,
      summary: "ok",
      evidenceRefs: [evd.id],
      nowMs: 1000,
    });
    // Fixture documentada: remove delegações para simular tarefa legada.
    store.run("DELETE FROM cognitive_delegations WHERE task_id = ?", [task.id]);
    const result = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT",
      nowMs: 2000,
    });
    expect({ accepted: result.accepted, status: result.status }).toEqual({
      accepted: true,
      status: "ACCEPTED",
    });
    const validity = acceptanceStillValid(store, { taskID: task.id });
    expect(validity.valid).toBe(true);
    expect(validity.delegationID).toBeNull();
    expect(validity.limitations).toContain("delegacao_ausente");
    const halted = haltCoordination(store, {
      coordinationID: coordID,
      outcome: "SUCCESS",
      reasonCode: "legado_ok",
      nowMs: 3000,
    });
    expect(halted.view.coordination.haltOutcome).toBe("SUCCESS");
  });

  test("T2.16 tentativa iniciada após claim vincula-se legitimamente (e substituição posterior invalida)", () => {
    const store = openStore();
    const fx = makeFixture(store, [
      { id: "tests", kind: "test", description: "bun test v08", command: "bun test v08" },
    ]);
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");
    const task = addTask(store, {
      coordinationID: coordID,
      title: "T2.16 tentativa após claim",
      planStepID: fx.stepID,
    });
    claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executor.id, nowMs: 1000 });
    const binding = latestAttemptBinding(store, task.id);
    expect(binding?.kind).toBe("attempt");
    expect(binding?.stepAttemptID).toBe("");

    const started = startPlanStep(store, fx.projectID, fx.planID, fx.sessionID, fx.stepID);
    expect(started.ok).toBe(true);
    const evd = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test v08" },
      output: { exitCode: 0 },
    });
    submitTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: executor.id,
      summary: "ok",
      evidenceRefs: [evd.id],
      nowMs: 1100,
    });
    const accepted = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT",
      nowMs: 2000,
    });
    expect({ accepted: accepted.accepted, status: accepted.status }).toEqual({
      accepted: true,
      status: "ACCEPTED",
    });
    expect(
      acceptanceStillValid(store, { taskID: task.id, projectID: fx.projectID, coordinationID: coordID }).valid,
    ).toBe(true);

    const failed = recordPlanResult(store, fx.projectID, fx.planID, fx.stepID, {
      sessionID: fx.sessionID,
      status: "failed",
      summary: "falha controlada",
    });
    expect(failed?.run?.failedAttemptsCurrentStep).toBe(1);
    const restarted = startPlanStep(store, fx.projectID, fx.planID, fx.sessionID, fx.stepID);
    expect(restarted.ok).toBe(true);

    const validity = acceptanceStillValid(store, {
      taskID: task.id,
      projectID: fx.projectID,
      coordinationID: coordID,
    });
    expect(validity.valid).toBe(false);
    expect(validity.reasons).toContain("tentativa_substituida");
    expect(viewRecommendsSuccess(store, coordID)).toBe(false);
    expectHaltSuccessRefused(store, coordID);
  });

  test("T2.17 atualização legítima de doneWhen antes da execução via nova revisão de delegação", () => {
    const store = openStore();
    const fx = makeFixture(store, []);
    const coordID = makeCoord(store, fx);
    const executor = reg(store, coordID, "builder");
    const verifier = reg(store, coordID, "planner");
    const task = addTask(store, {
      coordinationID: coordID,
      title: "T2.17 revisão de doneWhen",
      doneWhen: [{ id: "tests", kind: "test", description: "antigo", command: "bun test old" }],
    });
    const before = listTaskDelegations(store, task.id).filter((record) => record.kind === "delegation");
    expect(before.length).toBe(1);
    const h1 = before[0]?.criteriaHash;
    expect(typeof h1).toBe("string");

    updateTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      doneWhen: [{ id: "tests", kind: "test", description: "novo", command: "bun test new" }],
    });
    const after = listTaskDelegations(store, task.id).filter((record) => record.kind === "delegation");
    expect(after.length).toBe(2);
    expect(after[0]?.criteriaHash).toBe(h1);
    expect(after[1]?.criteriaHash).not.toBe(h1);

    const oldEvd = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test old" },
      output: { exitCode: 0 },
    });
    claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executor.id, nowMs: 1000 });
    submitTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      agentID: executor.id,
      summary: "evidência antiga",
      evidenceRefs: [oldEvd.id],
      nowMs: 1000,
    });
    const refused = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT",
      operationID: "op-v08-t217-old",
      nowMs: 2000,
    });
    expect(refused.accepted).toBe(false);
    expect(refused.status).toBe("UNVERIFIED");

    const newEvd = recordToolEvidence(store, {
      projectID: fx.projectID,
      sessionID: fx.sessionID,
      directory: fx.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test new" },
      output: { exitCode: 0 },
    });
    const accepted = verifyCoordinationTask(store, {
      coordinationID: coordID,
      taskID: task.id,
      verifierAgentID: verifier.id,
      decision: "ACCEPT",
      evidenceRefs: [newEvd.id],
      operationID: "op-v08-t217-new",
      nowMs: 3000,
    });
    expect({ accepted: accepted.accepted, status: accepted.status }).toEqual({
      accepted: true,
      status: "ACCEPTED",
    });

    const task2 = addTask(store, {
      coordinationID: coordID,
      title: "T2.17 update após claim",
      doneWhen: [{ id: "tests", kind: "test", description: "antigo", command: "bun test old" }],
    });
    claimTask(store, { coordinationID: coordID, taskID: task2.id, agentID: executor.id, nowMs: 4000 });
    let updateError: unknown = null;
    try {
      updateTask(store, {
        coordinationID: coordID,
        taskID: task2.id,
        doneWhen: [{ id: "tests", kind: "test", description: "novo", command: "bun test new" }],
      });
    } catch (caught) {
      updateError = caught;
    }
    expect(updateError).toBeInstanceOf(CognitionError);
    expect((updateError as CognitionError).code).toBe("transicao_invalida");
  });

  test("T2.18 material × progresso da missão: progresso não invalida; requisito material invalida em verify e em HALT", () => {
    const acceptWithCriteria = (store: Store, criteria: Parameters<typeof updateCognitiveMissionState>[2]["criteria"]) => {
      const fx = makeFixture(store, [
        { id: "tests", kind: "test", description: "bun test v08", command: "bun test v08" },
      ]);
      updateCognitiveMissionState(store, fx.missionID, { criteria });
      const coordID = makeCoord(store, fx);
      const executor = reg(store, coordID, "builder");
      const verifier = reg(store, coordID, "planner");
      expect(startPlanStep(store, fx.projectID, fx.planID, fx.sessionID).ok).toBe(true);
      const evd = recordToolEvidence(store, {
        projectID: fx.projectID,
        sessionID: fx.sessionID,
        directory: fx.dir,
        tool: "bash",
        status: "completed",
        input: { command: "bun test v08" },
        output: { exitCode: 0 },
      });
      const task = addTask(store, {
        coordinationID: coordID,
        title: "T2.18 missão material/progresso",
        planStepID: fx.stepID,
      });
      claimTask(store, { coordinationID: coordID, taskID: task.id, agentID: executor.id, nowMs: 1000 });
      submitTask(store, {
        coordinationID: coordID,
        taskID: task.id,
        agentID: executor.id,
        summary: "ok",
        evidenceRefs: [evd.id],
        nowMs: 1000,
      });
      return { fx, coordID, verifier, task, evd };
    };

    // 1) Progresso (status/evidenceRefs) não é material; requisito novo aberto é material.
    const store1 = openStore();
    const baseCriteria = [
      { id: "C1", condition: "requisito da missão", mandatory: true, status: "OPEN" as const, evidenceRefs: [] },
    ];
    const fx1 = makeFixture(store1, [
      { id: "tests", kind: "test", description: "bun test v08", command: "bun test v08" },
    ]);
    updateCognitiveMissionState(store1, fx1.missionID, { criteria: baseCriteria });
    const coord1 = makeCoord(store1, fx1);
    const executor1 = reg(store1, coord1, "builder");
    const verifier1 = reg(store1, coord1, "planner");
    expect(startPlanStep(store1, fx1.projectID, fx1.planID, fx1.sessionID).ok).toBe(true);
    const evd1 = recordToolEvidence(store1, {
      projectID: fx1.projectID,
      sessionID: fx1.sessionID,
      directory: fx1.dir,
      tool: "bash",
      status: "completed",
      input: { command: "bun test v08" },
      output: { exitCode: 0 },
    });
    const task1 = addTask(store1, {
      coordinationID: coord1,
      title: "T2.18 progresso",
      planStepID: fx1.stepID,
    });
    claimTask(store1, { coordinationID: coord1, taskID: task1.id, agentID: executor1.id, nowMs: 1000 });
    submitTask(store1, {
      coordinationID: coord1,
      taskID: task1.id,
      agentID: executor1.id,
      summary: "ok",
      evidenceRefs: [evd1.id],
      nowMs: 1000,
    });
    updateCognitiveMissionState(store1, fx1.missionID, {
      criteria: [
        {
          id: "C1",
          condition: "requisito da missão",
          mandatory: true,
          status: "PASS",
          evidenceRefs: [evd1.id],
        },
      ],
    });
    const accepted1 = verifyCoordinationTask(store1, {
      coordinationID: coord1,
      taskID: task1.id,
      verifierAgentID: verifier1.id,
      decision: "ACCEPT",
      nowMs: 2000,
    });
    expect({ accepted: accepted1.accepted, status: accepted1.status }).toEqual({
      accepted: true,
      status: "ACCEPTED",
    });
    updateCognitiveMissionState(store1, fx1.missionID, {
      criteria: [
        {
          id: "C1",
          condition: "requisito da missão",
          mandatory: true,
          status: "PASS",
          evidenceRefs: [evd1.id],
        },
        { id: "C2", condition: "novo requisito", mandatory: true, status: "OPEN", evidenceRefs: [] },
      ],
    });
    const validity1 = acceptanceStillValid(store1, {
      taskID: task1.id,
      projectID: fx1.projectID,
      coordinationID: coord1,
    });
    expect(validity1.valid).toBe(false);
    expect(validity1.reasons).toContain("requisitos_da_missao_alterados");
    expect(viewRecommendsSuccess(store1, coord1)).toBe(false);
    expectHaltSuccessRefused(store1, coord1);

    // 2) Definição alterada (condition) é material.
    const store2 = openStore();
    const ctx2 = acceptWithCriteria(store2, baseCriteria);
    const accepted2 = verifyCoordinationTask(store2, {
      coordinationID: ctx2.coordID,
      taskID: ctx2.task.id,
      verifierAgentID: ctx2.verifier.id,
      decision: "ACCEPT",
      nowMs: 2000,
    });
    expect({ accepted: accepted2.accepted, status: accepted2.status }).toEqual({
      accepted: true,
      status: "ACCEPTED",
    });
    updateCognitiveMissionState(store2, ctx2.fx.missionID, {
      criteria: [
        {
          id: "C1",
          condition: "requisito alterado",
          mandatory: true,
          status: "OPEN",
          evidenceRefs: [],
        },
      ],
    });
    const validity2 = acceptanceStillValid(store2, {
      taskID: ctx2.task.id,
      projectID: ctx2.fx.projectID,
      coordinationID: ctx2.coordID,
    });
    expect(validity2.valid).toBe(false);
    expect(validity2.reasons).toContain("requisitos_da_missao_alterados");
    expectHaltSuccessRefused(store2, ctx2.coordID);

    // 3) Remoção de critério existente é material.
    const store3 = openStore();
    const ctx3 = acceptWithCriteria(store3, baseCriteria);
    const accepted3 = verifyCoordinationTask(store3, {
      coordinationID: ctx3.coordID,
      taskID: ctx3.task.id,
      verifierAgentID: ctx3.verifier.id,
      decision: "ACCEPT",
      nowMs: 2000,
    });
    expect({ accepted: accepted3.accepted, status: accepted3.status }).toEqual({
      accepted: true,
      status: "ACCEPTED",
    });
    updateCognitiveMissionState(store3, ctx3.fx.missionID, { criteria: [] });
    const validity3 = acceptanceStillValid(store3, {
      taskID: ctx3.task.id,
      projectID: ctx3.fx.projectID,
      coordinationID: ctx3.coordID,
    });
    expect(validity3.valid).toBe(false);
    expect(validity3.reasons).toContain("requisitos_da_missao_alterados");
    expectHaltSuccessRefused(store3, ctx3.coordID);
  });
});
