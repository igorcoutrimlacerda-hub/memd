/**
 * E1 (v0.8) — Testes de contrato de autenticidade e pertinência da evidência no
 * aceite de tarefas de coordenação (T1.1–T1.8).
 *
 * Os cenários descrevem o CONTRATO DESEJADO (não o comportamento atual). Falhas
 * de asserção aqui são evidência de caracterização da lacuna atual, não erro de
 * fixture. Nenhum código de produção é alterado por este arquivo.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import {
  createPlan,
  recordPlanResult,
  type AcceptanceCriterionInput,
} from "../src/core/plans.ts";
import { recordToolEvidence, startPlanStep, verifyStepAcceptance } from "../src/core/orchestration.ts";
import { createMission } from "../src/cognition/cos.ts";
import {
  addTask,
  claimTask,
  createCoordination,
  registerAgent,
  submitTask,
  verifyCoordinationTask,
  type VerifyCoordinationTaskResult,
} from "../src/cognition/coordination.ts";
import { CognitionError } from "../src/cognition/types.ts";

// ---------------------------------------------------------------------------
// Infra de teste (Store em memória + tmpdir isolado, sem rede)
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

interface ScenarioFixture {
  root: string;
  dirA: string;
  dirB: string;
  projectID: string;
  sessionA: string;
  sessionB: string;
  missionID: string;
  coordID: string;
  planID: string;
  stepID: string;
  executorID: string;
  verifierID: string;
}

/**
 * Monta projeto com duas cópias de trabalho (workspaces A e B), plano com uma
 * etapa (doneWhen parametrizado), missão, coordenação e dois agentes
 * (executor builder + verificador planner).
 */
function makeScenario(store: Store, doneWhen: AcceptanceCriterionInput[]): ScenarioFixture {
  const root = mkdtempSync(join(tmpdir(), "memd-v08-evidence-"));
  tempDirs.push(root);
  const dirA = join(root, "copy-a");
  const dirB = join(root, "copy-b");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  const projectID = "prj_v08_evidence";
  const sessionA = "ses_v08_a";
  const sessionB = "ses_v08_b";
  ensureProject(store, { id: projectID, directory: dirA });
  ensureSession(store, { sessionID: sessionA, projectID, directory: dirA });
  ensureSession(store, { sessionID: sessionB, projectID, directory: dirB });
  const plan = createPlan(store, {
    projectID,
    sessionID: sessionA,
    title: "Plano evidência v0.8",
    goal: "Validar autenticidade e pertinência da evidência",
    steps: [{ title: "Etapa", doneWhen }],
  });
  const stepID = plan.steps[0]?.id ?? "";
  if (!stepID) throw new Error("fixture: etapa do plano não criada");
  const mission = createMission(store, {
    projectID,
    sessionID: sessionA,
    role: "software-engineer",
    problem: "Autenticidade de evidência",
    planID: plan.id,
  });
  const coordination = createCoordination(store, {
    projectID,
    missionID: mission.id,
    planID: plan.id,
  });
  const executor = registerAgent(store, { coordinationID: coordination.coordination.id, role: "builder" });
  const verifier = registerAgent(store, { coordinationID: coordination.coordination.id, role: "planner" });
  return {
    root,
    dirA,
    dirB,
    projectID,
    sessionA,
    sessionB,
    missionID: mission.id,
    coordID: coordination.coordination.id,
    planID: plan.id,
    stepID,
    executorID: executor.id,
    verifierID: verifier.id,
  };
}

interface AttemptInfo {
  id: string;
  attempt: number;
  startedAt: number;
  workspaceID: string;
}

function startAttempt(store: Store, fx: ScenarioFixture): AttemptInfo {
  const started = startPlanStep(store, fx.projectID, fx.planID, fx.sessionA, fx.stepID);
  if (!started.ok) throw new Error(`fixture: startPlanStep falhou: ${started.error}`);
  const row = store.get<{ id: string; attempt: number; started_at: number; workspace_id: string }>(
    `SELECT id, attempt, started_at, workspace_id
       FROM plan_step_attempts
      WHERE project_id = ? AND plan_id = ? AND step_id = ?
      ORDER BY started_at DESC, rowid DESC LIMIT 1`,
    [fx.projectID, fx.planID, started.stepID],
  );
  if (!row) throw new Error("fixture: tentativa não registrada em plan_step_attempts");
  return { id: row.id, attempt: row.attempt, startedAt: row.started_at, workspaceID: row.workspace_id };
}

function recordEvidence(
  store: Store,
  fx: ScenarioFixture,
  input: {
    command?: string;
    sessionID?: string;
    directory?: string;
    tool?: string;
    inputExtra?: Record<string, unknown>;
    inputOverride?: Record<string, unknown>;
    output?: Record<string, unknown> | null;
  },
): { id: string; workspaceID: string } {
  return recordToolEvidence(store, {
    projectID: fx.projectID,
    sessionID: input.sessionID ?? fx.sessionA,
    ...(input.directory ? { directory: input.directory } : {}),
    tool: input.tool ?? "bash",
    status: "completed",
    input: input.inputOverride ?? {
      ...(input.command !== undefined ? { command: input.command } : {}),
      ...(input.inputExtra ?? {}),
    },
    output: input.output === undefined ? { exitCode: 0 } : input.output,
  });
}

/**
 * SQL mínimo apenas para tornar o tempo determinístico: `recordToolEvidence` e
 * `startPlanStep` usam `Date.now()` em milissegundos; sem isso a evidência e o
 * início da tentativa podem compartilhar o mesmo timestamp.
 */
function setEvidenceCreatedAt(store: Store, evidenceID: string, ts: number): void {
  store.run("UPDATE tool_evidence SET created_at = ? WHERE id = ?", [ts, evidenceID]);
}

function setAttemptStartedAt(store: Store, attemptID: string, ts: number): void {
  store.run("UPDATE plan_step_attempts SET started_at = ? WHERE id = ?", [ts, attemptID]);
}

function taskCreatedAt(store: Store, taskID: string): number {
  const row = store.get<{ created_at: number }>(
    "SELECT created_at FROM cognitive_tasks WHERE id = ?",
    [taskID],
  );
  if (!row) throw new Error("fixture: tarefa sem created_at em cognitive_tasks");
  return row.created_at;
}

function evidenceCreatedAt(store: Store, evidenceID: string): number {
  const row = store.get<{ created_at: number }>(
    "SELECT created_at FROM tool_evidence WHERE id = ?",
    [evidenceID],
  );
  if (!row) throw new Error("fixture: evidência sem created_at em tool_evidence");
  return row.created_at;
}

function primaryWorkspaceID(store: Store, fx: ScenarioFixture): string {
  const row = store.get<{ workspace_id: string }>(
    "SELECT workspace_id FROM sessions WHERE id = ? AND project_id = ?",
    [fx.sessionA, fx.projectID],
  );
  if (!row?.workspace_id) throw new Error("fixture: sessão sem workspace_id");
  return row.workspace_id;
}

function addScenarioTask(
  store: Store,
  fx: ScenarioFixture,
  options: { title: string; planStepID?: string; doneWhen?: AcceptanceCriterionInput[] },
): { id: string } {
  const task = addTask(store, {
    coordinationID: fx.coordID,
    title: options.title,
    ...(options.planStepID ? { planStepID: options.planStepID } : {}),
    ...(options.doneWhen ? { doneWhen: options.doneWhen } : {}),
  });
  if (task.status !== "READY") throw new Error(`fixture: tarefa não está READY: ${task.status}`);
  return task;
}

type AcceptOutcome =
  | { ok: true; result: VerifyCoordinationTaskResult }
  | { ok: false; error: CognitionError };

/**
 * Executa claim -> submit -> verify(ACCEPT). Somente `CognitionError` no verify
 * é capturado (recusa de domínio, aceitável pelo contrato); erros de fixture ou
 * de outra natureza propagam e falham o teste como erro de teste.
 */
function submitAndAccept(
  store: Store,
  fx: ScenarioFixture,
  taskID: string,
  evidenceRefs: string[],
): AcceptOutcome {
  claimTask(store, { coordinationID: fx.coordID, taskID, agentID: fx.executorID });
  submitTask(store, {
    coordinationID: fx.coordID,
    taskID,
    agentID: fx.executorID,
    summary: "resultado",
    evidenceRefs,
  });
  try {
    const result = verifyCoordinationTask(store, {
      coordinationID: fx.coordID,
      taskID,
      verifierAgentID: fx.verifierID,
      decision: "ACCEPT",
    });
    return { ok: true, result };
  } catch (error) {
    if (error instanceof CognitionError) return { ok: false, error };
    throw error;
  }
}

// Códigos que indicariam fixture quebrada em vez de recusa de domínio.
const FIXTURE_ERROR_CODES = new Set<string>([
  "coordenacao_nao_encontrada",
  "tarefa_nao_encontrada",
  "agente_nao_encontrado",
  "missao_nao_encontrada",
  "plano_inexistente",
  "entrada_invalida",
  "verificador_invalido",
]);

/** Contrato "não pode aceitar": nunca `ACCEPTED`/`accepted: true`. */
function expectNotAccepted(outcome: AcceptOutcome): void {
  if (!outcome.ok) {
    // Recusa via CognitionError de domínio é aceitável; erro de fixture não é.
    expect(FIXTURE_ERROR_CODES.has(outcome.error.code)).toBe(false);
    return;
  }
  expect(outcome.result.accepted).toBe(false);
  expect(outcome.result.status).not.toBe("ACCEPTED");
  expect(outcome.result.task.status).not.toBe("ACCEPTED");
}

// ---------------------------------------------------------------------------
// T1.1–T1.8
// ---------------------------------------------------------------------------

describe("E1 v0.8 — autenticidade e pertinência da evidência no aceite (T1.1–T1.8)", () => {
  test("T1.1 evidência de outro workspace do mesmo projeto não autentica/aprova a tarefa", () => {
    const store = openStore();
    const doneWhen: AcceptanceCriterionInput[] = [
      { id: "tests", kind: "test", description: "bun test foo passa", command: "bun test foo" },
    ];
    const fx = makeScenario(store, doneWhen);
    const attempt = startAttempt(store, fx);

    // Evidência capturada em OUTRA cópia (workspace B) do mesmo projeto.
    const evd = recordEvidence(store, fx, {
      command: "bun test foo",
      sessionID: fx.sessionB,
      directory: fx.dirB,
    });
    expect(evd.workspaceID).not.toBe(attempt.workspaceID);
    const storedWorkspace = store.get<{ workspace_id: string }>(
      "SELECT workspace_id FROM tool_evidence WHERE id = ?",
      [evd.id],
    );
    expect(storedWorkspace?.workspace_id).toBe(evd.workspaceID);
    expect(storedWorkspace?.workspace_id).not.toBe(attempt.workspaceID);
    const task = addScenarioTask(store, fx, {
      title: "T1.1 evidência de outro workspace",
      planStepID: fx.stepID,
      doneWhen,
    });
    // Evidência "atual" (após o início da tentativa e criação da tarefa): isola a dimensão workspace.
    const taskTs = taskCreatedAt(store, task.id);
    setEvidenceCreatedAt(store, evd.id, Math.max(attempt.startedAt, taskTs) + 10);
    const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
    expectNotAccepted(outcome);
  });

  test("T1.2 evidência da tentativa anterior não autentica a tentativa atual", () => {
    const store = openStore();
    const doneWhen: AcceptanceCriterionInput[] = [
      { id: "tests", kind: "test", description: "bun test foo passa", command: "bun test foo" },
    ];
    const fx = makeScenario(store, doneWhen);
    const attempt1 = startAttempt(store, fx);
    expect(attempt1.attempt).toBe(1);

    // Evidência criada durante a tentativa 1.
    const evd1 = recordEvidence(store, fx, { command: "bun test foo" });
    expect(evd1.workspaceID).toBe(attempt1.workspaceID);
    setEvidenceCreatedAt(store, evd1.id, attempt1.startedAt + 10);

    // Encerra a tentativa 1 com falha e abre a tentativa 2 da mesma etapa.
    const failed = recordPlanResult(store, fx.projectID, fx.planID, fx.stepID, {
      sessionID: fx.sessionA,
      status: "failed",
      summary: "falha controlada",
    });
    expect(failed?.run?.failedAttemptsCurrentStep).toBe(1);
    const attempt2 = startAttempt(store, fx);
    expect(attempt2.attempt).toBe(2);
    expect(attempt2.id).not.toBe(attempt1.id);
    // Separação determinística de timestamps entre tentativas.
    setAttemptStartedAt(store, attempt2.id, attempt1.startedAt + 1000);
    const refreshedAttempt2 = store.get<{ started_at: number }>(
      "SELECT started_at FROM plan_step_attempts WHERE id = ?",
      [attempt2.id],
    );
    expect(refreshedAttempt2?.started_at).toBe(attempt1.startedAt + 1000);
    expect(attempt1.startedAt + 10).toBeLessThan(refreshedAttempt2?.started_at ?? 0);

    const task = addScenarioTask(store, fx, {
      title: "T1.2 evidência de tentativa anterior",
      planStepID: fx.stepID,
      doneWhen,
    });
    const outcome = submitAndAccept(store, fx, task.id, [evd1.id]);
    expectNotAccepted(outcome);
  });

  test("T1.3 evidência anterior ao início da tentativa atual não autentica", () => {
    const store = openStore();
    const doneWhen: AcceptanceCriterionInput[] = [
      { id: "tests", kind: "test", description: "bun test foo passa", command: "bun test foo" },
    ];
    const fx = makeScenario(store, doneWhen);
    const attempt = startAttempt(store, fx);

    const evd = recordEvidence(store, fx, { command: "bun test foo" });
    expect(evd.workspaceID).toBe(attempt.workspaceID);
    // Evidência anterior ao started_at da tentativa atual.
    const oldTs = attempt.startedAt - 1000;
    setEvidenceCreatedAt(store, evd.id, oldTs);
    const stored = store.get<{ created_at: number }>(
      "SELECT created_at FROM tool_evidence WHERE id = ?",
      [evd.id],
    );
    expect(stored?.created_at).toBe(oldTs);
    expect(stored?.created_at ?? 0).toBeLessThan(attempt.startedAt);

    const task = addScenarioTask(store, fx, {
      title: "T1.3 evidência antiga",
      planStepID: fx.stepID,
      doneWhen,
    });
    const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
    expectNotAccepted(outcome);
  });

  test("T1.4 critério obrigatório pendente do doneWhen bloqueia o ACCEPT (limitations não substitui recusa)", () => {
    const store = openStore();
    const doneWhen: AcceptanceCriterionInput[] = [
      { id: "tests", kind: "test", description: "bun test foo passa", command: "bun test foo" },
      {
        id: "file_required",
        kind: "file_exists",
        description: "arquivo obrigatório presente",
        path: "src/obrigatorio.ts",
      },
    ];
    const fx = makeScenario(store, doneWhen);
    const attempt = startAttempt(store, fx);

    // Evidência válida e atual para o critério de teste; o critério de arquivo
    // obrigatório permanece pendente (arquivo não existe em dirA).
    const evd = recordEvidence(store, fx, { command: "bun test foo" });
    expect(evd.workspaceID).toBe(attempt.workspaceID);
    const task = addScenarioTask(store, fx, {
      title: "T1.4 critério obrigatório pendente",
      planStepID: fx.stepID,
      doneWhen,
    });
    setEvidenceCreatedAt(
      store,
      evd.id,
      Math.max(attempt.startedAt, taskCreatedAt(store, task.id)) + 10,
    );
    const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
    expectNotAccepted(outcome);
  });

  test("T1.5 evidência genérica não autentica tarefa com doneWhen de comando específico", () => {
    const store = openStore();
    const doneWhen: AcceptanceCriterionInput[] = [
      { id: "tests", kind: "test", description: "bun test foo passa", command: "bun test foo" },
    ];
    const fx = makeScenario(store, doneWhen);
    const attempt = startAttempt(store, fx);

    // Comando qualquer, sem relação com o comando exigido pelo doneWhen.
    const evd = recordEvidence(store, fx, { command: "echo ola" });
    expect(evd.workspaceID).toBe(attempt.workspaceID);
    const task = addScenarioTask(store, fx, {
      title: "T1.5 evidência genérica",
      planStepID: fx.stepID,
      doneWhen,
    });
    setEvidenceCreatedAt(
      store,
      evd.id,
      Math.max(attempt.startedAt, taskCreatedAt(store, task.id)) + 10,
    );
    const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
    expectNotAccepted(outcome);
  });

  test("T1.6 evidência válida e atual com todos os critérios obrigatórios atendidos resulta em ACCEPTED VERIFIED", () => {
    const store = openStore();
    const doneWhen: AcceptanceCriterionInput[] = [
      { id: "tests", kind: "test", description: "bun test foo passa", command: "bun test foo" },
    ];
    const fx = makeScenario(store, doneWhen);
    const attempt = startAttempt(store, fx);

    // Evidência no workspace da tentativa, posterior ao início da tentativa e à criação da tarefa,
    // executando exatamente o comando do doneWhen.
    const evd = recordEvidence(store, fx, { command: "bun test foo" });
    expect(evd.workspaceID).toBe(attempt.workspaceID);
    const task = addScenarioTask(store, fx, {
      title: "T1.6 evidência válida",
      planStepID: fx.stepID,
      doneWhen,
    });
    setEvidenceCreatedAt(
      store,
      evd.id,
      Math.max(attempt.startedAt, taskCreatedAt(store, task.id)) + 10,
    );
    const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
    if (!outcome.ok) {
      throw new Error(`T1.6: verify lançou CognitionError inesperado: ${outcome.error.code}`);
    }
    expect(outcome.result.accepted).toBe(true);
    expect(outcome.result.status).toBe("ACCEPTED");
    expect(outcome.result.task.status).toBe("ACCEPTED");
    expect(outcome.result.verification?.status).toBe("VERIFIED");
    const verifiedBy = outcome.result.verification?.verifiedBy;
    expect(Array.isArray(verifiedBy)).toBe(true);
    expect(verifiedBy as string[]).toContain(`tool_evidence:${evd.id}`);
  });

  test("T1.7 tarefa sem doneWhen/etapa vinculada com evidência genérica não pode resultar em ACCEPTED", () => {
    const store = openStore();
    const fx = makeScenario(store, []);
    const task = addScenarioTask(store, fx, {
      title: "T1.7 sem critério verificável",
    });
    // Evidência real, porém genérica, sem critério verificável na tarefa/etapa.
    const evd = recordEvidence(store, fx, { command: "echo ola" });
    setEvidenceCreatedAt(store, evd.id, taskCreatedAt(store, task.id) + 10);
    const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
    expectNotAccepted(outcome);
  });

  test("T1.8 critério opcional pendente com obrigatórios atendidos não bloqueia o ACCEPT", () => {
    const store = openStore();
    const doneWhen: AcceptanceCriterionInput[] = [
      { id: "tests", kind: "test", description: "bun test foo passa", command: "bun test foo" },
      {
        id: "file_optional",
        kind: "file_exists",
        description: "arquivo opcional ausente",
        path: "src/opcional.ts",
        required: false,
      },
    ];
    const fx = makeScenario(store, doneWhen);
    const attempt = startAttempt(store, fx);

    const evd = recordEvidence(store, fx, { command: "bun test foo" });
    expect(evd.workspaceID).toBe(attempt.workspaceID);
    const task = addScenarioTask(store, fx, {
      title: "T1.8 critério opcional pendente",
      planStepID: fx.stepID,
      doneWhen,
    });
    setEvidenceCreatedAt(
      store,
      evd.id,
      Math.max(attempt.startedAt, taskCreatedAt(store, task.id)) + 10,
    );
    const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
    if (!outcome.ok) {
      throw new Error(`T1.8: verify lançou CognitionError inesperado: ${outcome.error.code}`);
    }
    expect(outcome.result.accepted).toBe(true);
    expect(outcome.result.status).toBe("ACCEPTED");
    expect(outcome.result.task.status).toBe("ACCEPTED");
  });
});

// ---------------------------------------------------------------------------
// T1.9–T1.15
// ---------------------------------------------------------------------------

describe("E1 v0.8 — autenticidade e pertinência da evidência no aceite (T1.9–T1.15)", () => {
  test("T1.9 tarefa sem plano com doneWhen próprio satisfeito e evidência pertinente é ACCEPTED", () => {
    const store = openStore();
    const fx = makeScenario(store, []);
    const task = addScenarioTask(store, fx, {
      title: "T1.9 tarefa sem plano com doneWhen próprio",
      doneWhen: [{ id: "tests", kind: "test", description: "bun test foo passa", command: "bun test foo" }],
    });
    const createdAt = taskCreatedAt(store, task.id);
    const evd = recordEvidence(store, fx, { command: "bun test foo" });
    expect(evd.workspaceID).toBe(primaryWorkspaceID(store, fx));
    setEvidenceCreatedAt(store, evd.id, createdAt + 10);
    expect(evidenceCreatedAt(store, evd.id)).toBe(createdAt + 10);
    expect(evidenceCreatedAt(store, evd.id)).toBeGreaterThanOrEqual(createdAt);

    const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
    if (!outcome.ok) {
      throw new Error(`T1.9: verify lançou CognitionError inesperado: ${outcome.error.code}`);
    }
    expect(outcome.result.accepted).toBe(true);
    expect(outcome.result.status).toBe("ACCEPTED");
    expect(outcome.result.verification?.status).toBe("VERIFIED");
    const verifiedBy = outcome.result.verification?.verifiedBy as string[] | undefined;
    expect(verifiedBy ?? []).toContain(`tool_evidence:${evd.id}`);
    expect(outcome.result.evaluation.mode).toBe("criteria");
    expect(outcome.result.evaluation.missingRequired).toEqual([]);
  });

  test("T1.10 critérios próprios satisfeitos + critério obrigatório do plano pendente → não aceita", () => {
    const store = openStore();
    const doneWhen: AcceptanceCriterionInput[] = [
      { id: "plan_file", kind: "file_exists", description: "arquivo do plano presente", path: "src/plan_obrigatorio.ts" },
    ];
    const fx = makeScenario(store, doneWhen);
    const attempt = startAttempt(store, fx);

    const evd = recordEvidence(store, fx, { command: "bun test foo" });
    expect(evd.workspaceID).toBe(attempt.workspaceID);
    const task = addScenarioTask(store, fx, {
      title: "T1.10 critério do plano pendente",
      planStepID: fx.stepID,
      doneWhen: [{ id: "own_tests", kind: "test", description: "teste próprio", command: "bun test foo" }],
    });
    const validTs = Math.max(attempt.startedAt, taskCreatedAt(store, task.id)) + 10;
    setEvidenceCreatedAt(store, evd.id, validTs);
    expect(evidenceCreatedAt(store, evd.id)).toBe(validTs);
    expect(evidenceCreatedAt(store, evd.id)).toBeGreaterThan(attempt.startedAt);
    const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      throw new Error(`T1.10: verify lançou CognitionError inesperado: ${outcome.error.code}`);
    }
    expectNotAccepted(outcome);
    expect(outcome.result.status).toBe("UNVERIFIED");
    expect(outcome.result.evaluation.missingRequired).toContain("plan_file");
    expect(outcome.result.evaluation.missingRequired).not.toContain("own_tests");
    expect(outcome.result.limitations).toContain("criterio:plan_file");
  });

  test("T1.11 critérios do plano satisfeitos + critério obrigatório próprio da tarefa pendente → não aceita", () => {
    const store = openStore();
    const doneWhen: AcceptanceCriterionInput[] = [
      { id: "step_tests", kind: "test", description: "teste da etapa", command: "bun test foo" },
    ];
    const fx = makeScenario(store, doneWhen);
    const attempt = startAttempt(store, fx);

    const evd = recordEvidence(store, fx, { command: "bun test foo" });
    expect(evd.workspaceID).toBe(attempt.workspaceID);
    setEvidenceCreatedAt(store, evd.id, attempt.startedAt + 10);
    expect(evidenceCreatedAt(store, evd.id)).toBe(attempt.startedAt + 10);
    expect(evidenceCreatedAt(store, evd.id)).toBeGreaterThan(attempt.startedAt);

    const task = addScenarioTask(store, fx, {
      title: "T1.11 critério próprio pendente",
      planStepID: fx.stepID,
      doneWhen: [
        { id: "own_file", kind: "file_exists", description: "arquivo próprio obrigatório", path: "src/own_obrigatorio.ts" },
      ],
    });
    const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      throw new Error(`T1.11: verify lançou CognitionError inesperado: ${outcome.error.code}`);
    }
    expectNotAccepted(outcome);
    expect(outcome.result.status).toBe("UNVERIFIED");
    expect(outcome.result.evaluation.missingRequired).toContain("own_file");
    expect(outcome.result.evaluation.missingRequired).not.toContain("step_tests");
    expect(outcome.result.limitations).toContain("criterio:own_file");
  });

  test("T1.12 evidência temporalmente recente pertencente a outra tentativa ou tarefa não autentica", () => {
    // (a) outra tarefa
    const storeA = openStore();
    const fxA = makeScenario(storeA, []);
    const taskOther = addScenarioTask(storeA, fxA, { title: "T1.12 outra tarefa" });
    const taskTarget = addScenarioTask(storeA, fxA, { title: "T1.12 tarefa alvo" });
    const targetCreatedAt = taskCreatedAt(storeA, taskTarget.id);
    const evdTask = recordEvidence(storeA, fxA, {
      command: "bun test foo",
      inputExtra: { taskID: taskOther.id },
    });
    expect(evdTask.workspaceID).toBe(primaryWorkspaceID(storeA, fxA));
    setEvidenceCreatedAt(storeA, evdTask.id, targetCreatedAt + 10);
    expect(evidenceCreatedAt(storeA, evdTask.id)).toBe(targetCreatedAt + 10);
    expect(evidenceCreatedAt(storeA, evdTask.id)).toBeGreaterThanOrEqual(targetCreatedAt);

    const outcomeTask = submitAndAccept(storeA, fxA, taskTarget.id, [evdTask.id]);
    expect(outcomeTask.ok).toBe(true);
    if (!outcomeTask.ok) {
      throw new Error(`T1.12(a): verify lançou CognitionError inesperado: ${outcomeTask.error.code}`);
    }
    expectNotAccepted(outcomeTask);
    expect(outcomeTask.result.status).toBe("UNVERIFIED");
    expect(outcomeTask.result.evaluation.invalidEvidence).toContainEqual({
      ref: evdTask.id,
      reason: "pertence_a_outra_tarefa",
    });

    // (b) outra tentativa
    const storeB = openStore();
    const fxB = makeScenario(storeB, [
      { id: "tests", kind: "test", description: "bun test foo", command: "bun test foo" },
    ]);
    const attempt = startAttempt(storeB, fxB);
    const evdAttempt = recordEvidence(storeB, fxB, {
      command: "bun test foo",
      inputExtra: { attemptID: "att_outra_tentativa" },
    });
    expect(evdAttempt.workspaceID).toBe(attempt.workspaceID);
    setEvidenceCreatedAt(storeB, evdAttempt.id, attempt.startedAt + 10);
    expect(evidenceCreatedAt(storeB, evdAttempt.id)).toBe(attempt.startedAt + 10);
    expect(evidenceCreatedAt(storeB, evdAttempt.id)).toBeGreaterThan(attempt.startedAt);

    const task = addScenarioTask(storeB, fxB, {
      title: "T1.12 tarefa alvo da tentativa",
      planStepID: fxB.stepID,
    });
    const outcomeAttempt = submitAndAccept(storeB, fxB, task.id, [evdAttempt.id]);
    expect(outcomeAttempt.ok).toBe(true);
    if (!outcomeAttempt.ok) {
      throw new Error(`T1.12(b): verify lançou CognitionError inesperado: ${outcomeAttempt.error.code}`);
    }
    expectNotAccepted(outcomeAttempt);
    expect(outcomeAttempt.result.status).toBe("UNVERIFIED");
    expect(outcomeAttempt.result.evaluation.invalidEvidence).toContainEqual({
      ref: evdAttempt.id,
      reason: "pertence_a_outra_tentativa",
    });
  });

  test("T1.13 duas referências: uma irrelevante e outra suficiente → ACCEPTED", () => {
    const store = openStore();
    const fx = makeScenario(store, []);
    const task = addScenarioTask(store, fx, {
      title: "T1.13 duas referências",
      doneWhen: [{ id: "tests", kind: "test", description: "bun test foo", command: "bun test foo" }],
    });
    const createdAt = taskCreatedAt(store, task.id);

    const irrelevante = recordEvidence(store, fx, { command: "echo ola" });
    expect(irrelevante.workspaceID).toBe(primaryWorkspaceID(store, fx));
    setEvidenceCreatedAt(store, irrelevante.id, createdAt + 10);
    expect(evidenceCreatedAt(store, irrelevante.id)).toBe(createdAt + 10);

    const suficiente = recordEvidence(store, fx, { command: "bun test foo" });
    expect(suficiente.workspaceID).toBe(primaryWorkspaceID(store, fx));
    setEvidenceCreatedAt(store, suficiente.id, createdAt + 20);
    expect(evidenceCreatedAt(store, suficiente.id)).toBe(createdAt + 20);
    expect(evidenceCreatedAt(store, suficiente.id)).toBeGreaterThan(createdAt);

    const outcome = submitAndAccept(store, fx, task.id, [irrelevante.id, suficiente.id]);
    if (!outcome.ok) {
      throw new Error(`T1.13: verify lançou CognitionError inesperado: ${outcome.error.code}`);
    }
    expect(outcome.result.accepted).toBe(true);
    expect(outcome.result.status).toBe("ACCEPTED");
    const verifiedBy = outcome.result.verification?.verifiedBy as string[] | undefined;
    expect(verifiedBy ?? []).toContain(`tool_evidence:${suficiente.id}`);
    expect(verifiedBy ?? []).not.toContain(`tool_evidence:${irrelevante.id}`);
    expect(outcome.result.evaluation.invalidEvidence).toContainEqual({
      ref: irrelevante.id,
      reason: "sem_pertinencia_ao_criterio",
    });
  });

  test("T1.14 UNVERIFIED inicial seguido de nova verificação com evidência suficiente e nova operação → ACCEPTED", () => {
    const store = openStore();
    const fx = makeScenario(store, []);
    const task = addScenarioTask(store, fx, {
      title: "T1.14 reenvio após UNVERIFIED",
      doneWhen: [{ id: "tests", kind: "test", description: "bun test foo", command: "bun test foo" }],
    });
    const createdAt = taskCreatedAt(store, task.id);

    claimTask(store, { coordinationID: fx.coordID, taskID: task.id, agentID: fx.executorID });
    submitTask(store, {
      coordinationID: fx.coordID,
      taskID: task.id,
      agentID: fx.executorID,
      summary: "submissão sem evidência válida",
      evidenceRefs: ["texto solto"],
    });

    const first = verifyCoordinationTask(store, {
      coordinationID: fx.coordID,
      taskID: task.id,
      verifierAgentID: fx.verifierID,
      decision: "ACCEPT",
      operationID: "op-v08-t114-1",
    });
    expect(first.status).toBe("UNVERIFIED");
    expect(first.accepted).toBe(false);
    expect(first.task.status).toBe("SUBMITTED");

    const evd = recordEvidence(store, fx, { command: "bun test foo" });
    expect(evd.workspaceID).toBe(primaryWorkspaceID(store, fx));
    setEvidenceCreatedAt(store, evd.id, createdAt + 10);
    expect(evidenceCreatedAt(store, evd.id)).toBe(createdAt + 10);
    expect(evidenceCreatedAt(store, evd.id)).toBeGreaterThanOrEqual(createdAt);

    const second = verifyCoordinationTask(store, {
      coordinationID: fx.coordID,
      taskID: task.id,
      verifierAgentID: fx.verifierID,
      decision: "ACCEPT",
      evidenceRefs: [evd.id],
      operationID: "op-v08-t114-2",
    });
    expect(second.accepted).toBe(true);
    expect(second.status).toBe("ACCEPTED");
    expect(second.task.status).toBe("ACCEPTED");
  });

  test("T1.15 tarefa sem doneWhen com prova explicitamente vinculada à execução da própria tarefa → ACCEPTED", () => {
    const store = openStore();
    const fx = makeScenario(store, []);
    const task = addScenarioTask(store, fx, { title: "T1.15 sem doneWhen" });
    const createdAt = taskCreatedAt(store, task.id);
    const evd = recordEvidence(store, fx, {
      command: "echo concluido",
      inputExtra: { taskID: task.id },
    });
    expect(evd.workspaceID).toBe(primaryWorkspaceID(store, fx));
    setEvidenceCreatedAt(store, evd.id, createdAt + 10);
    expect(evidenceCreatedAt(store, evd.id)).toBe(createdAt + 10);
    expect(evidenceCreatedAt(store, evd.id)).toBeGreaterThanOrEqual(createdAt);

    const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
    if (!outcome.ok) {
      throw new Error(`T1.15: verify lançou CognitionError inesperado: ${outcome.error.code}`);
    }
    expect(outcome.result.accepted).toBe(true);
    expect(outcome.result.status).toBe("ACCEPTED");
    const verifiedBy = outcome.result.verification?.verifiedBy as string[] | undefined;
    expect(verifiedBy ?? []).toContain(`tool_evidence:${evd.id}`);
    expect(outcome.result.evaluation.mode).toBe("independent");
  });
});

// ---------------------------------------------------------------------------
// T1.16–T1.21
// ---------------------------------------------------------------------------

describe("E1 v0.8 — evidência/aceite: falha de resultado, doneWhen inválido e escopo temporal (T1.16–T1.21)", () => {
  test("T1.16 evidência com falha explícita no output_json não atende critério obrigatório", () => {
    const failureOutputs: Array<Record<string, unknown>> = [{ exitCode: 1 }, { success: false }];
    for (const output of failureOutputs) {
      const store = openStore();
      const fx = makeScenario(store, [
        { id: "tests", kind: "test", description: "bun test foo", command: "bun test foo" },
      ]);
      const attempt = startAttempt(store, fx);
      const evd = recordEvidence(store, fx, { command: "bun test foo", output });
      expect(evd.workspaceID).toBe(attempt.workspaceID);
      setEvidenceCreatedAt(store, evd.id, attempt.startedAt + 10);
      expect(evidenceCreatedAt(store, evd.id)).toBe(attempt.startedAt + 10);

      const task = addScenarioTask(store, fx, {
        title: "T1.16 falha explícita no resultado",
        planStepID: fx.stepID,
      });
      const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) {
        throw new Error(`T1.16: verify lançou CognitionError inesperado: ${outcome.error.code}`);
      }
      expectNotAccepted(outcome);
      expect(outcome.result.status).toBe("UNVERIFIED");
      expect(outcome.result.evaluation.verified).toBe(false);
      expect(outcome.result.limitations).toContain("criterio:tests");
    }
  });

  test("T1.17 doneWhen malformado é fail-closed (criterio_invalido) e não cai no modo independente", () => {
    const malformed: unknown[] = ["invalido", [{ description: "sem kind" }]];
    for (const doneWhen of malformed) {
      const store = openStore();
      const fx = makeScenario(store, []);
      const task = addTask(store, {
        coordinationID: fx.coordID,
        title: "T1.17 doneWhen malformado",
        doneWhen,
      });
      if (task.status !== "READY") {
        throw new Error(`fixture T1.17: tarefa não está READY: ${task.status}`);
      }
      const createdAt = taskCreatedAt(store, task.id);
      const evd = recordEvidence(store, fx, { command: "bun test foo" });
      expect(evd.workspaceID).toBe(primaryWorkspaceID(store, fx));
      setEvidenceCreatedAt(store, evd.id, createdAt + 10);
      expect(evidenceCreatedAt(store, evd.id)).toBe(createdAt + 10);

      const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) {
        throw new Error(`T1.17: verify lançou CognitionError inesperado: ${outcome.error.code}`);
      }
      expectNotAccepted(outcome);
      expect(outcome.result.status).toBe("UNVERIFIED");
      expect(outcome.result.evaluation.verified).toBe(false);
      expect(outcome.result.evaluation.mode).toBe("criteria");
      expect(outcome.result.limitations).toContain("criterio_invalido");
    }
  });

  test("T1.18 evidência anterior à criação da tarefa não autentica no modo independente", () => {
    const store = openStore();
    const fx = makeScenario(store, []);
    const task = addScenarioTask(store, fx, { title: "T1.18 evidência anterior à tarefa" });
    const createdAt = taskCreatedAt(store, task.id);
    const evd = recordEvidence(store, fx, { command: "bun test foo" });
    expect(evd.workspaceID).toBe(primaryWorkspaceID(store, fx));
    setEvidenceCreatedAt(store, evd.id, createdAt - 1000);
    expect(evidenceCreatedAt(store, evd.id)).toBe(createdAt - 1000);
    expect(evidenceCreatedAt(store, evd.id)).toBeLessThan(createdAt);

    const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      throw new Error(`T1.18: verify lançou CognitionError inesperado: ${outcome.error.code}`);
    }
    expectNotAccepted(outcome);
    expect(outcome.result.status).toBe("UNVERIFIED");
    expect(outcome.result.evaluation.verified).toBe(false);
    expect(outcome.result.evaluation.invalidEvidence).toContainEqual({
      ref: evd.id,
      reason: "anterior_a_criacao_da_tarefa",
    });
  });

  test("T1.19 comandos não estruturados ou fora da allowlist não são evidência de verificação independente", () => {
    const commands = ["echo bun test", "bun -e test"];
    for (const command of commands) {
      const store = openStore();
      const fx = makeScenario(store, []);
      const task = addScenarioTask(store, fx, { title: `T1.19 comando não aceito: ${command}` });
      const createdAt = taskCreatedAt(store, task.id);
      const evd = recordEvidence(store, fx, { command });
      expect(evd.workspaceID).toBe(primaryWorkspaceID(store, fx));
      setEvidenceCreatedAt(store, evd.id, createdAt + 10);
      expect(evidenceCreatedAt(store, evd.id)).toBe(createdAt + 10);

      const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) {
        throw new Error(`T1.19: verify lançou CognitionError inesperado: ${outcome.error.code}`);
      }
      expectNotAccepted(outcome);
      expect(outcome.result.status).toBe("UNVERIFIED");
      expect(outcome.result.evaluation.verified).toBe(false);
      expect(outcome.result.evaluation.invalidEvidence).toContainEqual({
        ref: evd.id,
        reason: "evidencia_generica_nao_aplicavel",
      });
    }
  });

  test("T1.20 critério opcional pendente não bloqueia ACCEPT e aparece em missingOptional", () => {
    const store = openStore();
    const fx = makeScenario(store, []);
    const task = addScenarioTask(store, fx, {
      title: "T1.20 opcional pendente",
      doneWhen: [
        { id: "req", kind: "test", description: "teste obrigatório", command: "bun test foo" },
        {
          id: "opt",
          kind: "file_exists",
          description: "arquivo opcional ausente",
          path: "src/nao_existe_opcional.ts",
          required: false,
        },
      ],
    });
    const createdAt = taskCreatedAt(store, task.id);
    const evd = recordEvidence(store, fx, { command: "bun test foo" });
    expect(evd.workspaceID).toBe(primaryWorkspaceID(store, fx));
    setEvidenceCreatedAt(store, evd.id, createdAt + 10);
    expect(evidenceCreatedAt(store, evd.id)).toBe(createdAt + 10);

    const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
    if (!outcome.ok) {
      throw new Error(`T1.20: verify lançou CognitionError inesperado: ${outcome.error.code}`);
    }
    expect(outcome.result.accepted).toBe(true);
    expect(outcome.result.status).toBe("ACCEPTED");
    expect(outcome.result.evaluation.missingOptional).toContain("opt");
    expect(outcome.result.evaluation.missingRequired).toEqual([]);
    expect(outcome.result.evaluation.verified).toBe(true);
  });

  test("T1.21 critério manual exige confirmação explícita por id em nova verificação com novo operationID", () => {
    const store = openStore();
    const fx = makeScenario(store, []);
    const task = addScenarioTask(store, fx, {
      title: "T1.21 revisão manual",
      doneWhen: [{ id: "manual_review", kind: "manual", description: "revisão manual" }],
    });
    claimTask(store, { coordinationID: fx.coordID, taskID: task.id, agentID: fx.executorID });
    submitTask(store, {
      coordinationID: fx.coordID,
      taskID: task.id,
      agentID: fx.executorID,
      summary: "revisão pendente",
    });

    const first = verifyCoordinationTask(store, {
      coordinationID: fx.coordID,
      taskID: task.id,
      verifierAgentID: fx.verifierID,
      decision: "ACCEPT",
      operationID: "op-v08-t121-1",
    });
    expect(first.status).toBe("UNVERIFIED");
    expect(first.accepted).toBe(false);
    expect(first.task.status).toBe("SUBMITTED");
    expect(first.evaluation.missingRequired).toContain("manual_review");
    expect(first.limitations).toContain("criterio:manual_review");

    const second = verifyCoordinationTask(store, {
      coordinationID: fx.coordID,
      taskID: task.id,
      verifierAgentID: fx.verifierID,
      decision: "ACCEPT",
      operationID: "op-v08-t121-2",
      manualConfirmations: ["manual_review"],
    });
    expect(second.accepted).toBe(true);
    expect(second.status).toBe("ACCEPTED");
    expect(second.task.status).toBe("ACCEPTED");
  });
});

// ---------------------------------------------------------------------------
// T1.22–T1.30
// ---------------------------------------------------------------------------

describe("E1 v0.8 — comando estruturado, colisão, temporalidade e resultado (T1.22–T1.30)", () => {
  test("T1.22 criteria não autentica por description/campos JSON irrelevantes", () => {
    const store = openStore();
    const fx = makeScenario(store, []);
    const task = addScenarioTask(store, fx, {
      title: "T1.22 description irrelevante",
      doneWhen: [{ id: "tests", kind: "test", description: "teste", command: "bun test foo" }],
    });
    const createdAt = taskCreatedAt(store, task.id);
    const evd = recordEvidence(store, fx, { inputOverride: { description: "bun test foo" } });
    expect(evd.workspaceID).toBe(primaryWorkspaceID(store, fx));
    setEvidenceCreatedAt(store, evd.id, createdAt + 10);
    const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      throw new Error(`T1.22: verify lançou CognitionError inesperado: ${outcome.error.code}`);
    }
    expectNotAccepted(outcome);
    expect(outcome.result.status).toBe("UNVERIFIED");
    expect(outcome.result.evaluation.missingRequired).toContain("tests");
  });

  test("T1.23 comando com substring não casa critério", () => {
    const store = openStore();
    const fx = makeScenario(store, []);
    const task = addScenarioTask(store, fx, {
      title: "T1.23 substring não casa",
      doneWhen: [{ id: "tests", kind: "test", description: "teste", command: "bun test foo" }],
    });
    const createdAt = taskCreatedAt(store, task.id);
    const evd = recordEvidence(store, fx, { command: "echo bun test foo" });
    expect(evd.workspaceID).toBe(primaryWorkspaceID(store, fx));
    setEvidenceCreatedAt(store, evd.id, createdAt + 10);
    const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      throw new Error(`T1.23: verify lançou CognitionError inesperado: ${outcome.error.code}`);
    }
    expectNotAccepted(outcome);
    expect(outcome.result.status).toBe("UNVERIFIED");
    expect(outcome.result.evaluation.missingRequired).toContain("tests");
  });

  test("T1.24 teste completed sem resultado positivo não comprova", () => {
    const store = openStore();
    const fx = makeScenario(store, []);
    const task = addScenarioTask(store, fx, {
      title: "T1.24 sem resultado positivo",
      doneWhen: [{ id: "tests", kind: "test", description: "teste", command: "bun test foo" }],
    });
    const createdAt = taskCreatedAt(store, task.id);
    const evd = recordEvidence(store, fx, { command: "bun test foo", output: null });
    expect(evd.workspaceID).toBe(primaryWorkspaceID(store, fx));
    setEvidenceCreatedAt(store, evd.id, createdAt + 10);
    const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      throw new Error(`T1.24: verify lançou CognitionError inesperado: ${outcome.error.code}`);
    }
    expectNotAccepted(outcome);
    expect(outcome.result.status).toBe("UNVERIFIED");
    expect(outcome.result.limitations).toContain("criterio:tests");
  });

  test("T1.25 criteriaInvalid propagado em verifyStepAcceptance", () => {
    const store = openStore();
    const fx = makeScenario(store, [
      { id: "tests", kind: "test", description: "teste", command: "bun test" },
    ]);
    store.run("UPDATE plan_steps SET done_when = ? WHERE id = ?", ['"invalido"', fx.stepID]);
    const result = verifyStepAcceptance(store, fx.projectID, fx.stepID);
    expect(result.ok).toBe(false);
    expect(result.missing).toContain("criterio_invalido");
  });

  test("T1.26 colisão de ID tarefa×etapa", () => {
    const store = openStore();
    const fx = makeScenario(store, [
      { id: "tests", kind: "test", description: "teste step", command: "bun test step" },
    ]);
    const attempt = startAttempt(store, fx);
    const task = addScenarioTask(store, fx, {
      title: "T1.26 colisão de IDs",
      planStepID: fx.stepID,
      doneWhen: [{ id: "tests", kind: "test", description: "teste task", command: "bun test task" }],
    });
    const evd = recordEvidence(store, fx, { command: "bun test task" });
    expect(evd.workspaceID).toBe(attempt.workspaceID);
    setEvidenceCreatedAt(
      store,
      evd.id,
      Math.max(attempt.startedAt, taskCreatedAt(store, task.id)) + 10,
    );
    const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      throw new Error(`T1.26: verify lançou CognitionError inesperado: ${outcome.error.code}`);
    }
    expectNotAccepted(outcome);
    expect(outcome.result.status).toBe("UNVERIFIED");
    expect(outcome.result.evaluation.missingRequired).toContain("step:tests");
    expect(outcome.result.evaluation.missingRequired).not.toContain("tests");
    expect(
      outcome.result.evaluation.results.some(
        (result) => result.source === "task" && result.id === "tests" && result.ok === true,
      ),
    ).toBe(true);
    expect(
      outcome.result.evaluation.results.some(
        (result) => result.source === "step" && result.id === "tests" && result.ok === false,
      ),
    ).toBe(true);
  });

  test("T1.27 temporalidade considera tarefa E tentativa (critérios próprios)", () => {
    const prepare = (store: Store) => {
      const fx = makeScenario(store, [
        { id: "step", kind: "test", description: "teste step", command: "bun test step" },
      ]);
      const attempt = startAttempt(store, fx);
      const task = addScenarioTask(store, fx, {
        title: "T1.27 temporalidade tarefa+tentativa",
        planStepID: fx.stepID,
        doneWhen: [{ id: "own", kind: "test", description: "teste own", command: "bun test own" }],
      });
      const ownEvd = recordEvidence(store, fx, { command: "bun test own" });
      const stepEvd = recordEvidence(store, fx, { command: "bun test step" });
      expect(ownEvd.workspaceID).toBe(attempt.workspaceID);
      expect(stepEvd.workspaceID).toBe(attempt.workspaceID);
      setEvidenceCreatedAt(store, ownEvd.id, attempt.startedAt + 10);
      setEvidenceCreatedAt(store, stepEvd.id, attempt.startedAt + 10);
      expect(evidenceCreatedAt(store, ownEvd.id)).toBe(attempt.startedAt + 10);
      expect(evidenceCreatedAt(store, stepEvd.id)).toBe(attempt.startedAt + 10);
      return { fx, attempt, task, ownEvd, stepEvd };
    };

    const store = openStore();
    const negative = prepare(store);
    store.run("UPDATE cognitive_tasks SET created_at = ? WHERE id = ?", [
      negative.attempt.startedAt + 100,
      negative.task.id,
    ]);
    expect(taskCreatedAt(store, negative.task.id)).toBe(negative.attempt.startedAt + 100);
    const outcome = submitAndAccept(store, negative.fx, negative.task.id, [
      negative.ownEvd.id,
      negative.stepEvd.id,
    ]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      throw new Error(`T1.27: verify lançou CognitionError inesperado: ${outcome.error.code}`);
    }
    expectNotAccepted(outcome);
    expect(outcome.result.status).toBe("UNVERIFIED");
    expect(outcome.result.evaluation.missingRequired).toContain("own");
    expect(outcome.result.evaluation.missingRequired).not.toContain("step");

    const storeB = openStore();
    const positive = prepare(storeB);
    storeB.run("UPDATE cognitive_tasks SET created_at = ? WHERE id = ?", [
      positive.attempt.startedAt,
      positive.task.id,
    ]);
    expect(taskCreatedAt(storeB, positive.task.id)).toBe(positive.attempt.startedAt);
    const outcomeB = submitAndAccept(storeB, positive.fx, positive.task.id, [
      positive.ownEvd.id,
      positive.stepEvd.id,
    ]);
    if (!outcomeB.ok) {
      throw new Error(`T1.27 positivo: verify lançou CognitionError inesperado: ${outcomeB.error.code}`);
    }
    expect(outcomeB.result.accepted).toBe(true);
    expect(outcomeB.result.status).toBe("ACCEPTED");
  });

  test("T1.28 marcador só em output_json não vincula à tarefa", () => {
    const store = openStore();
    const fx = makeScenario(store, []);
    const task = addScenarioTask(store, fx, { title: "T1.28 marcador em output" });
    const createdAt = taskCreatedAt(store, task.id);
    const evd = recordEvidence(store, fx, {
      command: "echo x",
      output: { exitCode: 0, taskID: task.id },
    });
    expect(evd.workspaceID).toBe(primaryWorkspaceID(store, fx));
    setEvidenceCreatedAt(store, evd.id, createdAt + 10);
    const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      throw new Error(`T1.28: verify lançou CognitionError inesperado: ${outcome.error.code}`);
    }
    expectNotAccepted(outcome);
    expect(outcome.result.status).toBe("UNVERIFIED");
    expect(outcome.result.evaluation.invalidEvidence).toContainEqual({
      ref: evd.id,
      reason: "evidencia_generica_nao_aplicavel",
    });
  });

  test("T1.29 verificação independente sem sinal positivo → resultado_nao_comprovado", () => {
    const store = openStore();
    const fx = makeScenario(store, []);
    const task = addScenarioTask(store, fx, { title: "T1.29 sem sinal positivo" });
    const createdAt = taskCreatedAt(store, task.id);
    const evd = recordEvidence(store, fx, { command: "bun test foo", output: null });
    expect(evd.workspaceID).toBe(primaryWorkspaceID(store, fx));
    setEvidenceCreatedAt(store, evd.id, createdAt + 10);
    const outcome = submitAndAccept(store, fx, task.id, [evd.id]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      throw new Error(`T1.29: verify lançou CognitionError inesperado: ${outcome.error.code}`);
    }
    expectNotAccepted(outcome);
    expect(outcome.result.status).toBe("UNVERIFIED");
    expect(outcome.result.evaluation.invalidEvidence).toContainEqual({
      ref: evd.id,
      reason: "resultado_nao_comprovado",
    });
  });

  test("T1.30 tests.passed declarado não supre evidência", () => {
    const store = openStore();
    const fx = makeScenario(store, []);
    const task = addScenarioTask(store, fx, {
      title: "T1.30 tests.passed não supre",
      doneWhen: [{ id: "tests", kind: "test", description: "teste", command: "bun test foo" }],
    });
    claimTask(store, { coordinationID: fx.coordID, taskID: task.id, agentID: fx.executorID });
    submitTask(store, {
      coordinationID: fx.coordID,
      taskID: task.id,
      agentID: fx.executorID,
      summary: "sem evidência",
      evidenceRefs: [],
    });
    const result = verifyCoordinationTask(store, {
      coordinationID: fx.coordID,
      taskID: task.id,
      verifierAgentID: fx.verifierID,
      decision: "ACCEPT",
      tests: { command: "bun test foo", passed: true },
    });
    expect(result.status).toBe("UNVERIFIED");
    expect(result.accepted).toBe(false);
  });
});
