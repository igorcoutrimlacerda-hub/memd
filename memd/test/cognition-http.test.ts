import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { createApi } from "../src/http.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import { createPlan } from "../src/core/plans.ts";
import { updateCognitiveMissionState } from "../src/cognition/kernel.ts";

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
  const tmp = mkdtempSync(join(tmpdir(), "memd-cognition-http-"));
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

async function readJson(response: Response): Promise<any> {
  return (await response.json()) as any;
}

interface EnvelopeBuildInput {
  agentID: string;
  missionID: string;
  operationID: string;
  expectedStateVersion: number;
  extra?: Record<string, unknown>;
  checkEvidenceRefs?: string[];
  focus?: string;
}

function buildEnvelope(input: EnvelopeBuildInput): Record<string, any> {
  const focus = input.focus ?? "Executar etapa UAO";
  return {
    header: {
      contract_version: "1.0",
      agent_id: input.agentID,
      mission_id: input.missionID,
      task_id: "T1",
      operation_id: input.operationID,
      cycle_id: 0,
      attempt_id: 1,
      prompt_manifest_id: "pm_1",
      expected_state_version: input.expectedStateVersion,
    },
    operation_outcome: "PARTIAL",
    result: null,
    evidence: [
      {
        evidence_id: "EV1",
        type: "OBSERVATION",
        claim: "evidência da operação UAO",
        source: { refs: ["arquivo.txt"] },
        epistemic_status: "FACT",
      },
    ],
    verification: {
      checks: [
        {
          check_id: "CH1",
          criterion_id: "C1",
          method: "teste",
          execution_status: "EXECUTED",
          result: "PASS",
          evidence_refs: input.checkEvidenceRefs ?? ["EV1"],
        },
      ],
      limitations: [],
    },
    state_proposal: {
      expected_version: input.expectedStateVersion,
      completed: ["C1"],
      pending: [],
      blockers: [],
      checklist_updates: [{ item_id: "I1", proposed_status: "DONE" }],
    },
    memory_candidates: [
      {
        candidate_id: "MC1",
        type: "lesson",
        statement: "candidato de memória proposto pelo UAO",
        epistemic_status: "HYPOTHESIS",
      },
    ],
    focus_proposal: {
      recommended_focus: focus,
      recommended_strategy: "deterministic-step",
      recommended_next_action: "registrar evidência",
      rationale: "próximo passo seguro",
    },
    requests: [],
    control: { recommendation: "CONTINUE", reason: "segue", halt: null },
    ...(input.extra ?? {}),
  };
}

async function setupProject(
  ctx: TestCtx,
  projectID: string,
  sessionID: string,
  directoryName = projectID,
) {
  const directory = join(ctx.tmp, directoryName);
  const project = ensureProject(ctx.store, { id: projectID, directory });
  ensureSession(ctx.store, { sessionID, projectID, directory });
  return project;
}

describe("E2 cognition HTTP — segurança", () => {
  test("403 sem capability, 403 de outro projeto/sessão e 401 sem bearer", async () => {
    const ctx = await startServer();
    const projectA = await setupProject(ctx, "prj_A", "ses_a", "projeto_a");
    await setupProject(ctx, "prj_B", "ses_b", "projeto_b");
    ensureSession(ctx.store, { sessionID: "ses_other", projectID: projectA.id, directory: projectA.directory });

    const missionBody = {
      projectID: "prj_A",
      sessionID: "ses_a",
      role: "Builder",
      problem: "Validar segurança das rotas cognitivas",
    };

    // sem bearer
    const noBearer = await ctx.get("/v1/cognition/contract", false);
    expect(noBearer.status).toBe(401);

    // sem capability
    const noCap = await ctx.post("/v1/cognition/mission", missionBody);
    expect(noCap.status).toBe(403);
    expect((await readJson(noCap)).error).toBe("escrita_nao_autorizada");

    const capA = await ctx.issue("prj_A", "ses_a");

    // capability do projeto A usada no projeto B
    const crossProject = await ctx.post(
      "/v1/cognition/mission",
      { ...missionBody, projectID: "prj_B", sessionID: "ses_b" },
      capA,
    );
    expect(crossProject.status).toBe(403);
    expect((await readJson(crossProject)).error).toBe("capability_escopo_invalido");

    // capability da sessão ses_a usada na sessão ses_other
    const crossSession = await ctx.post(
      "/v1/cognition/mission",
      { ...missionBody, sessionID: "ses_other" },
      capA,
    );
    expect(crossSession.status).toBe(403);
    expect((await readJson(crossSession)).error).toBe("capability_escopo_invalido");

    // missão legítima
    const created = await ctx.post("/v1/cognition/mission", missionBody, capA);
    expect(created.status).toBe(200);
    const createdBody = await readJson(created);
    const missionID = createdBody.mission.id as string;
    expect(typeof missionID).toBe("string");

    // apply com capability de outra sessão (corpo declara ses_other)
    const capOther = await ctx.issue("prj_A", "ses_other");
    const applyCrossSession = await ctx.post(
      "/v1/cognition/apply",
      {
        projectID: "prj_A",
        sessionID: "ses_other",
        missionID,
        operationID: "OP_SEC",
        expectedStateVersion: 0,
        envelope: {},
      },
      capA,
    );
    expect(applyCrossSession.status).toBe(403);
    expect((await readJson(applyCrossSession)).error).toBe("capability_escopo_invalido");

    // capability da sessão ses_other tentando agir como ses_a
    const capOtherAsA = await ctx.post(
      "/v1/cognition/apply",
      {
        projectID: "prj_A",
        sessionID: "ses_a",
        missionID,
        operationID: "OP_SEC2",
        expectedStateVersion: 0,
        envelope: {},
      },
      capOther,
    );
    expect(capOtherAsA.status).toBe(403);
    expect((await readJson(capOtherAsA)).error).toBe("capability_escopo_invalido");
  });
});

describe("E2 cognition HTTP — missões, UCA e contrato", () => {
  test("cria missão, lista, consulta estado, contrato e resolve UCA", async () => {
    const ctx = await startServer();
    const project = await setupProject(ctx, "prj_cos", "ses_cos");
    const cap = await ctx.issue(project.id, "ses_cos");

    const plan = createPlan(ctx.store, {
      projectID: project.id,
      sessionID: "ses_cos",
      title: "Plano COS",
      goal: "Validar UCA task",
      steps: [{ title: "Etapa UCA", acceptance: "task resolvida" }],
    });
    const stepID = plan.steps[0]!.id;

    const created = await ctx.post(
      "/v1/cognition/mission",
      {
        projectID: project.id,
        sessionID: "ses_cos",
        role: "Builder",
        problem: "Implementar etapa E2",
        agentId: "A-PROJETO-H",
        planID: plan.id,
        criteria: [
          { id: "C1", condition: "testes passam", mandatory: true, status: "OPEN", evidenceRefs: [] },
          { id: "C2", condition: "observação registrada", mandatory: false, status: "OPEN", evidenceRefs: [] },
        ],
        checklist: [{ id: "I1", description: "item um", status: "TODO" }],
        focus: { current: "inicio" },
      },
      cap,
    );
    expect(created.status).toBe(200);
    const createdBody = await readJson(created);
    const mission = createdBody.mission;
    const missionID = mission.id as string;
    expect(mission.state).toBe("ACTIVE");
    expect(mission.stateVersion).toBe(0);
    expect(mission.agentID).toBe("A-PROJETO-H");
    expect(mission.budget.maxCycles).toBe(20);
    expect(mission.budget.maxApplications).toBe(20);
    expect(mission.budget.applicationsUsed).toBe(0);
    expect(mission.officialState.stateVersion).toBe(0);
    expect(mission.officialState.criteria[0].id).toBe("C1");
    expect(mission.officialState.checklist[0].status).toBe("TODO");
    expect(typeof mission.workspaceID).toBe("string");
    expect((mission.workspaceID as string).length).toBeGreaterThan(0);

    // validações de entrada
    const missingProblem = await ctx.post(
      "/v1/cognition/mission",
      { projectID: project.id, sessionID: "ses_cos", role: "Builder", problem: "  " },
      cap,
    );
    expect(missingProblem.status).toBe(400);
    expect((await readJson(missingProblem)).error).toBe("entrada_invalida");

    const budgetTooHigh = await ctx.post(
      "/v1/cognition/mission",
      {
        projectID: project.id,
        sessionID: "ses_cos",
        role: "Builder",
        problem: "Budget inválido",
        budget: { maxCycles: 21 },
      },
      cap,
    );
    expect(budgetTooHigh.status).toBe(400);
    expect((await readJson(budgetTooHigh)).error).toBe("entrada_invalida");

    const missingPlan = await ctx.post(
      "/v1/cognition/mission",
      {
        projectID: project.id,
        sessionID: "ses_cos",
        role: "Builder",
        problem: "Plano inexistente",
        planID: "plan_nao_existe",
      },
      cap,
    );
    expect(missingPlan.status).toBe(404);
    expect((await readJson(missingPlan)).error).toBe("plano_inexistente");

    // lista e estado
    const list = await ctx.get(`/v1/cognition/missions?projectID=${encodeURIComponent(project.id)}`);
    expect(list.status).toBe(200);
    const listBody = await readJson(list);
    expect(listBody.missions.some((item: any) => item.id === missionID)).toBe(true);

    const state = await ctx.get(
      `/v1/cognition/state?missionID=${encodeURIComponent(missionID)}&projectID=${encodeURIComponent(project.id)}`,
    );
    expect(state.status).toBe(200);
    const stateBody = await readJson(state);
    expect(stateBody.mission.id).toBe(missionID);
    expect(stateBody.budget.maxApplications).toBe(20);
    expect(stateBody.officialState.missionId).toBe(missionID);
    expect(stateBody.checkpoint).toBeNull();

    // contrato
    const contract = await ctx.get("/v1/cognition/contract");
    expect(contract.status).toBe(200);
    const contractBody = await readJson(contract);
    expect(contractBody.contractVersion).toBe("1.0");
    expect(contractBody.protocol).toContain("UCE.OBSERVE");
    expect(contractBody.permissions).toContain("memory:write");
    const serviceNames = contractBody.services.map((service: any) => service.name);
    for (const name of [
      "mission",
      "memory",
      "knowledge",
      "focus",
      "context",
      "resource",
      "budget",
      "event",
      "recovery",
      "monitoring",
      "governance",
    ]) {
      expect(serviceNames).toContain(name);
    }
    for (const service of contractBody.services) {
      expect(["available", "partial"]).toContain(service.state);
      expect(Array.isArray(service.routes)).toBe(true);
    }
    expect(Array.isArray(contractBody.guarantees)).toBe(true);
    expect(Array.isArray(contractBody.outOfScope)).toBe(true);

    const base = `cos://${project.id}/mission/${missionID}`;
    const ucaMission = await ctx.get(`/v1/cognition/uca?address=${encodeURIComponent(base)}`);
    expect(ucaMission.status).toBe(200);
    const ucaMissionBody = await readJson(ucaMission);
    expect(ucaMissionBody.ok).toBe(true);
    expect(ucaMissionBody.kind).toBe("mission");
    expect(ucaMissionBody.ref).toBe(missionID);
    expect(ucaMissionBody.mission.id).toBe(missionID);

    const ucaFocus = await ctx.get(`/v1/cognition/uca?address=${encodeURIComponent(`${base}/focus`)}`);
    expect(ucaFocus.status).toBe(200);
    const ucaFocusBody = await readJson(ucaFocus);
    expect(ucaFocusBody.kind).toBe("focus");
    expect(ucaFocusBody.focus.current).toBe("inicio");

    const ucaWorkspace = await ctx.get(`/v1/cognition/uca?address=${encodeURIComponent(`${base}/workspace`)}`);
    expect(ucaWorkspace.status).toBe(200);
    const ucaWorkspaceBody = await readJson(ucaWorkspace);
    expect(ucaWorkspaceBody.kind).toBe("workspace");
    expect(ucaWorkspaceBody.workspace.ok).toBe(true);

    const ucaTask = await ctx.get(
      `/v1/cognition/uca?address=${encodeURIComponent(`${base}/task/${stepID}`)}`,
    );
    expect(ucaTask.status).toBe(200);
    const ucaTaskBody = await readJson(ucaTask);
    expect(ucaTaskBody.kind).toBe("task");
    expect(ucaTaskBody.task.id).toBe(stepID);

    // UCA inválida
    for (const badAddress of [
      "",
      "nao-e-u-ca",
      `cos://${project.id}/mission`,
      `cos://${project.id}/mission/${missionID}/../x`,
      "cos:///mission/M",
    ]) {
      const response = await ctx.get(`/v1/cognition/uca?address=${encodeURIComponent(badAddress)}`);
      expect(response.status).toBe(400);
      expect((await readJson(response)).error).toBe("uca_invalido");
    }

    // UCA tipo não suportado
    const unsupported = await ctx.get(
      `/v1/cognition/uca?address=${encodeURIComponent(`cos://${project.id}/artifact/X`)}`,
    );
    expect(unsupported.status).toBe(400);
    expect((await readJson(unsupported)).error).toBe("uca_tipo_nao_suportado");

    // UCA inexistente (projeto e missão)
    const missingProject = await ctx.get(
      `/v1/cognition/uca?address=${encodeURIComponent(`cos://prj_inexistente/mission/${missionID}`)}`,
    );
    expect(missingProject.status).toBe(404);
    expect((await readJson(missingProject)).error).toBe("uca_nao_encontrado");

    const missingMission = await ctx.get(
      `/v1/cognition/uca?address=${encodeURIComponent(`cos://${project.id}/mission/cms_inexistente`)}`,
    );
    expect(missingMission.status).toBe(404);
    expect((await readJson(missingMission)).error).toBe("uca_nao_encontrado");
  });
});

describe("E2 cognition HTTP — apply UAO, idempotência, stale e validação", () => {
  test("apply válido persiste estado/evidência/knowledge sem tocar notes; replay e conflito", async () => {
    const ctx = await startServer();
    const project = await setupProject(ctx, "prj_uao", "ses_uao");
    const cap = await ctx.issue(project.id, "ses_uao");

    // nota existente que não pode ser alterada pelo apply
    const remember = await ctx.post(
      "/v1/remember",
      {
        project: { id: project.id, directory: project.directory },
        sessionID: "ses_uao",
        text: "Nota existente que deve permanecer intacta",
      },
      cap,
    );
    expect(remember.status).toBe(200);
    const notesBefore = JSON.stringify(
      ctx.store.all("SELECT id, statement, status, valid, updated_at FROM notes ORDER BY id"),
    );

    const created = await ctx.post(
      "/v1/cognition/mission",
      {
        projectID: project.id,
        sessionID: "ses_uao",
        role: "Builder",
        problem: "Aplicar envelope UAO",
        agentId: "A-PROJETO-H",
        criteria: [
          { id: "C1", condition: "testes passam", mandatory: true, status: "OPEN", evidenceRefs: [] },
          { id: "C2", condition: "opcional", mandatory: false, status: "OPEN", evidenceRefs: [] },
        ],
        checklist: [{ id: "I1", description: "item um", status: "TODO" }],
        focus: { current: "inicio" },
      },
      cap,
    );
    expect(created.status).toBe(200);
    const mission = (await readJson(created)).mission;
    const missionID = mission.id as string;
    const agentID = mission.agentID as string;

    const envelope = buildEnvelope({
      agentID,
      missionID,
      operationID: "OP1",
      expectedStateVersion: 0,
    });
    const applyBody = {
      projectID: project.id,
      sessionID: "ses_uao",
      missionID,
      operationID: "OP1",
      expectedStateVersion: 0,
      envelope,
    };
    const applied = await ctx.post("/v1/cognition/apply", applyBody, cap);
    expect(applied.status).toBe(200);
    const appliedBody = await readJson(applied);
    expect(appliedBody.applied).toBe(true);
    expect(appliedBody.replayed).toBe(false);
    expect(appliedBody.stateVersion).toBe(1);
    expect(appliedBody.mission.stateVersion).toBe(1);

    const official = appliedBody.mission.officialState;
    const c1 = official.criteria.find((criterion: any) => criterion.id === "C1");
    expect(c1.status).toBe("PASS");
    expect(c1.evidenceRefs).toContain("EV1");
    const i1 = official.checklist.find((item: any) => item.id === "I1");
    expect(i1.status).toBe("DONE");
    expect(official.evidence.some((ev: any) => ev.id === "EV1")).toBe(true);
    expect(official.evidence.find((ev: any) => ev.id === "EV1").claim).toBe("evidência da operação UAO");
    const knowledge = official.knowledge.find((item: any) => item.ref === "MC1");
    expect(knowledge).toBeTruthy();
    expect(knowledge.statement).toBe("candidato de memória proposto pelo UAO");
    expect(knowledge.epistemic).toBe("HYPOTHESIS");
    expect(knowledge.origin).toBe("uao_memory_candidate:OP1");
    expect(official.focus.current).toBe("Executar etapa UAO");
    expect(official.focus.rationale).toBe("próximo passo seguro");

    // notes intactas
    const notesAfter = JSON.stringify(
      ctx.store.all("SELECT id, statement, status, valid, updated_at FROM notes ORDER BY id"),
    );
    expect(notesAfter).toBe(notesBefore);
    const noteCount = ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes")?.n ?? 0;
    expect(noteCount).toBe(1);

    // budget consumido uma vez
    const stateAfter = await readJson(
      await ctx.get(`/v1/cognition/state?missionID=${encodeURIComponent(missionID)}&projectID=${encodeURIComponent(project.id)}`),
    );
    expect(stateAfter.stateVersion).toBe(1);
    expect(stateAfter.budget.applicationsUsed).toBe(1);
    expect(stateAfter.budget.cyclesUsed).toBe(0);

    // eventos
    const eventsFirst = await readJson(
      await ctx.get(`/v1/cognition/events?missionID=${encodeURIComponent(missionID)}&projectID=${encodeURIComponent(project.id)}`),
    );
    const typesFirst = eventsFirst.events.map((event: any) => event.type);
    expect(typesFirst).toContain("UCE.APPLY");
    expect(typesFirst).toContain("UCE.MEMORY.CANDIDATE");
    const eventCountFirst = eventsFirst.events.length;
    expect(typesFirst.filter((type: string) => type === "UCE.APPLY").length).toBe(1);
    expect(typesFirst.filter((type: string) => type === "UCE.MEMORY.CANDIDATE").length).toBe(1);

    // replay idempotente: mesma resposta, sem nova mutação/budget/evento
    const replay = await ctx.post("/v1/cognition/apply", applyBody, cap);
    expect(replay.status).toBe(200);
    const replayBody = await readJson(replay);
    expect(replayBody.replayed).toBe(true);
    expect(replayBody.stateVersion).toBe(1);
    expect(replayBody.mission.stateVersion).toBe(1);
    expect(replayBody.mission.officialState.criteria.find((c: any) => c.id === "C1").status).toBe("PASS");
    expect(replayBody.mission.officialState.checklist.find((i: any) => i.id === "I1").status).toBe("DONE");

    const stateReplay = await readJson(
      await ctx.get(`/v1/cognition/state?missionID=${encodeURIComponent(missionID)}&projectID=${encodeURIComponent(project.id)}`),
    );
    expect(stateReplay.stateVersion).toBe(1);
    expect(stateReplay.budget.applicationsUsed).toBe(1);
    const eventsReplay = await readJson(
      await ctx.get(`/v1/cognition/events?missionID=${encodeURIComponent(missionID)}&projectID=${encodeURIComponent(project.id)}`),
    );
    expect(eventsReplay.events.length).toBe(eventCountFirst);
    expect(eventsReplay.events.filter((event: any) => event.type === "UCE.APPLY").length).toBe(1);
    expect(eventsReplay.events.filter((event: any) => event.type === "UCE.MEMORY.CANDIDATE").length).toBe(1);

    const notesAfterReplay = JSON.stringify(
      ctx.store.all("SELECT id, statement, status, valid, updated_at FROM notes ORDER BY id"),
    );
    expect(notesAfterReplay).toBe(notesBefore);

    // mesmo operationID com payload divergente -> conflict
    const divergentEnvelope = buildEnvelope({
      agentID,
      missionID,
      operationID: "OP1",
      expectedStateVersion: 1,
      focus: "Foco divergente",
    });
    const conflict = await ctx.post(
      "/v1/cognition/apply",
      {
        projectID: project.id,
        sessionID: "ses_uao",
        missionID,
        operationID: "OP1",
        expectedStateVersion: 1,
        envelope: divergentEnvelope,
      },
      cap,
    );
    expect(conflict.status).toBe(409);
    expect((await readJson(conflict)).error).toBe("operation_id_conflict");

    // envelope aplicado como string JSON também funciona (nova operação, estado atual 1)
    // e versão obsoleta -> stale_state (antes de mutar)
    const staleEnvelope = buildEnvelope({
      agentID,
      missionID,
      operationID: "OP2",
      expectedStateVersion: 0,
    });
    const stale = await ctx.post(
      "/v1/cognition/apply",
      {
        projectID: project.id,
        sessionID: "ses_uao",
        missionID,
        operationID: "OP2",
        expectedStateVersion: 0,
        envelope: staleEnvelope,
      },
      cap,
    );
    expect(stale.status).toBe(409);
    expect((await readJson(stale)).error).toBe("stale_state");
    const stateAfterStale = await readJson(
      await ctx.get(`/v1/cognition/state?missionID=${encodeURIComponent(missionID)}&projectID=${encodeURIComponent(project.id)}`),
    );
    expect(stateAfterStale.stateVersion).toBe(1);
    expect(stateAfterStale.budget.applicationsUsed).toBe(1);

    // envelope inválido: campo extra
    const extraEnvelope = buildEnvelope({
      agentID,
      missionID,
      operationID: "OP3",
      expectedStateVersion: 1,
      extra: { campo_extra: true },
    });
    const invalidExtra = await ctx.post(
      "/v1/cognition/apply",
      {
        projectID: project.id,
        sessionID: "ses_uao",
        missionID,
        operationID: "OP3",
        expectedStateVersion: 1,
        envelope: extraEnvelope,
      },
      cap,
    );
    expect(invalidExtra.status).toBe(422);
    const invalidExtraBody = await readJson(invalidExtra);
    expect(invalidExtraBody.error).toBe("uao_invalido");
    expect(Array.isArray(invalidExtraBody.details.issues)).toBe(true);
    expect(invalidExtraBody.details.issues.length).toBeGreaterThan(0);

    // envelope inválido: check PASS sem evidence_refs
    const noRefsEnvelope = buildEnvelope({
      agentID,
      missionID,
      operationID: "OP4",
      expectedStateVersion: 1,
      checkEvidenceRefs: [],
    });
    const invalidNoRefs = await ctx.post(
      "/v1/cognition/apply",
      {
        projectID: project.id,
        sessionID: "ses_uao",
        missionID,
        operationID: "OP4",
        expectedStateVersion: 1,
        envelope: noRefsEnvelope,
      },
      cap,
    );
    expect(invalidNoRefs.status).toBe(422);
    const invalidNoRefsBody = await readJson(invalidNoRefs);
    expect(invalidNoRefsBody.error).toBe("uao_invalido");
    expect(invalidNoRefsBody.details.issues.some((issue: any) => issue.rule === "SV05")).toBe(true);

    // budget não foi consumido nos erros
    const stateFinal = await readJson(
      await ctx.get(`/v1/cognition/state?missionID=${encodeURIComponent(missionID)}&projectID=${encodeURIComponent(project.id)}`),
    );
    expect(stateFinal.stateVersion).toBe(1);
    expect(stateFinal.budget.applicationsUsed).toBe(1);

    // envelope como string JSON (content-type/body) em nova operação válida com result summary
    const stringEnvelope = buildEnvelope({
      agentID,
      missionID,
      operationID: "OP5",
      expectedStateVersion: 1,
      focus: "Foco via string",
    });
    stringEnvelope.result = {
      type: "result",
      schema_version: "1.0",
      summary: "resumo final da operação",
      payload: {},
    };
    // SV01: operation_outcome MATCH exige result; PARTIAL com result também é aceito.
    const applyString = await ctx.post(
      "/v1/cognition/apply",
      {
        projectID: project.id,
        sessionID: "ses_uao",
        missionID,
        operationID: "OP5",
        expectedStateVersion: 1,
        envelope: JSON.stringify(stringEnvelope),
      },
      cap,
    );
    expect(applyString.status).toBe(200);
    const applyStringBody = await readJson(applyString);
    expect(applyStringBody.stateVersion).toBe(2);
    expect(applyStringBody.mission.lastResult).toBe("resumo final da operação");
    expect(applyStringBody.mission.officialState.lastResult).toBe("resumo final da operação");
    expect(applyStringBody.mission.officialState.focus.current).toBe("Foco via string");
    expect(applyStringBody.mission.budget.applicationsUsed).toBe(2);
  });
});

describe("E2 cognition HTTP — HALT, checkpoint, resume e lease", () => {
  test("HALT SUCCESS pendente rejeita; PARTIAL encerra; missão haltada bloqueia mutações", async () => {
    const ctx = await startServer();
    const project = await setupProject(ctx, "prj_halt", "ses_halt");
    const cap = await ctx.issue(project.id, "ses_halt");

    const created = await ctx.post(
      "/v1/cognition/mission",
      {
        projectID: project.id,
        sessionID: "ses_halt",
        role: "Builder",
        problem: "Validar HALT",
        agentId: "A-PROJETO-H",
        criteria: [{ id: "C1", condition: "testes passam", mandatory: true, status: "OPEN", evidenceRefs: [] }],
        checklist: [{ id: "I1", description: "item", status: "TODO" }],
      },
      cap,
    );
    expect(created.status).toBe(200);
    const missionID = (await readJson(created)).mission.id as string;

    const successAttempt = await ctx.post(
      "/v1/cognition/halt",
      {
        projectID: project.id,
        sessionID: "ses_halt",
        missionID,
        operationID: "HALT_SUCCESS",
        outcome: "SUCCESS",
        reasonCode: "DONE",
      },
      cap,
    );
    expect(successAttempt.status).toBe(409);
    expect((await readJson(successAttempt)).error).toBe("criterio_obrigatorio_pendente");

    const stillActive = await readJson(
      await ctx.get(`/v1/cognition/state?missionID=${encodeURIComponent(missionID)}&projectID=${encodeURIComponent(project.id)}`),
    );
    expect(stillActive.state).toBe("ACTIVE");

    const partial = await ctx.post(
      "/v1/cognition/halt",
      {
        projectID: project.id,
        sessionID: "ses_halt",
        missionID,
        operationID: "HALT_PARTIAL",
        outcome: "PARTIAL",
        reasonCode: "PARCIAL",
        report: { missing: ["C1"] },
      },
      cap,
    );
    expect(partial.status).toBe(200);
    const partialBody = await readJson(partial);
    expect(partialBody.mission.state).toBe("HALTED");
    expect(partialBody.mission.haltOutcome).toBe("PARTIAL");
    expect(partialBody.halt.outcome).toBe("PARTIAL");

    // replay do mesmo HALT é idempotente
    const partialReplay = await ctx.post(
      "/v1/cognition/halt",
      {
        projectID: project.id,
        sessionID: "ses_halt",
        missionID,
        operationID: "HALT_PARTIAL",
        outcome: "PARTIAL",
        reasonCode: "PARCIAL",
        report: { missing: ["C1"] },
      },
      cap,
    );
    expect(partialReplay.status).toBe(200);
    expect((await readJson(partialReplay)).replayed).toBe(true);

    // após HALT: apply/checkpoint/resume/lease -> 409 mission_halted
    const applyAfter = await ctx.post(
      "/v1/cognition/apply",
      {
        projectID: project.id,
        sessionID: "ses_halt",
        missionID,
        operationID: "OP_AFTER",
        expectedStateVersion: 0,
        envelope: {},
      },
      cap,
    );
    expect(applyAfter.status).toBe(409);
    expect((await readJson(applyAfter)).error).toBe("mission_halted");

    const checkpointAfter = await ctx.post(
      "/v1/cognition/checkpoint",
      {
        projectID: project.id,
        sessionID: "ses_halt",
        missionID,
        operationID: "CP_AFTER",
        kind: "PRE",
        payload: {},
      },
      cap,
    );
    expect(checkpointAfter.status).toBe(409);
    expect((await readJson(checkpointAfter)).error).toBe("mission_halted");

    const leaseAfter = await ctx.post(
      "/v1/cognition/lease",
      { projectID: project.id, sessionID: "ses_halt", missionID },
      cap,
    );
    expect(leaseAfter.status).toBe(409);
    expect((await readJson(leaseAfter)).error).toBe("mission_halted");

    const resumeAfter = await ctx.post(
      "/v1/cognition/resume",
      {
        projectID: project.id,
        sessionID: "ses_halt",
        missionID,
        operationID: "RS_AFTER",
      },
      cap,
    );
    expect(resumeAfter.status).toBe(409);
    expect((await readJson(resumeAfter)).error).toBe("mission_halted");

    const haltAgain = await ctx.post(
      "/v1/cognition/halt",
      {
        projectID: project.id,
        sessionID: "ses_halt",
        missionID,
        operationID: "HALT_AGAIN",
        outcome: "PARTIAL",
        reasonCode: "AGAIN",
      },
      cap,
    );
    expect(haltAgain.status).toBe(409);
    const haltAgainBody = await readJson(haltAgain);
    expect(["misao_ja_haltada", "missao_ja_haltada", "mission_halted"]).toContain(haltAgainBody.error);

    const finalState = await readJson(
      await ctx.get(`/v1/cognition/state?missionID=${encodeURIComponent(missionID)}&projectID=${encodeURIComponent(project.id)}`),
    );
    expect(finalState.state).toBe("HALTED");
    expect(finalState.haltOutcome).toBe("PARTIAL");
  });

  test("checkpoint, resume (SUSPENDED->ACTIVE) e lease exclusivo entre sessões", async () => {
    const ctx = await startServer();
    const project = await setupProject(ctx, "prj_cp", "ses_a");
    ensureSession(ctx.store, { sessionID: "ses_b", projectID: project.id, directory: project.directory });
    const capA = await ctx.issue(project.id, "ses_a");
    const capB = await ctx.issue(project.id, "ses_b");

    const created = await ctx.post(
      "/v1/cognition/mission",
      {
        projectID: project.id,
        sessionID: "ses_a",
        role: "Builder",
        problem: "Validar checkpoint/resume/lease",
        agentId: "A-PROJETO-H",
        criteria: [{ id: "C1", condition: "testes passam", mandatory: true, status: "OPEN", evidenceRefs: [] }],
        checklist: [{ id: "I1", description: "item", status: "TODO" }],
      },
      capA,
    );
    expect(created.status).toBe(200);
    const missionID = (await readJson(created)).mission.id as string;

    const checkpointResponse = await ctx.post(
      "/v1/cognition/checkpoint",
      {
        projectID: project.id,
        sessionID: "ses_a",
        missionID,
        operationID: "CP1",
        kind: "PRE",
        payload: { note: "checkpoint", pending: [] },
        expectedStateVersion: 0,
      },
      capA,
    );
    expect(checkpointResponse.status).toBe(200);
    const checkpointBody = await readJson(checkpointResponse);
    const checkpointID = checkpointBody.checkpoint.id as string;
    expect(checkpointBody.checkpoint.mission_id).toBe(missionID);
    expect(checkpointBody.checkpoint.state_version).toBe(0);

    // replay do checkpoint não duplica
    const checkpointReplay = await ctx.post(
      "/v1/cognition/checkpoint",
      {
        projectID: project.id,
        sessionID: "ses_a",
        missionID,
        operationID: "CP1",
        kind: "PRE",
        payload: { note: "checkpoint", pending: [] },
        expectedStateVersion: 0,
      },
      capA,
    );
    expect(checkpointReplay.status).toBe(200);
    const checkpointReplayBody = await readJson(checkpointReplay);
    expect(checkpointReplayBody.replayed).toBe(true);
    expect(checkpointReplayBody.checkpoint.id).toBe(checkpointID);
    const checkpointCount =
      ctx.store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM cognitive_checkpoints WHERE mission_id = ?",
        [missionID],
      )?.n ?? 0;
    expect(checkpointCount).toBe(1);

    // GET state inclui checkpoint mais recente
    const stateWithCheckpoint = await readJson(
      await ctx.get(
        `/v1/cognition/state?missionID=${encodeURIComponent(missionID)}&projectID=${encodeURIComponent(project.id)}`,
      ),
    );
    expect(stateWithCheckpoint.checkpoint).toBeTruthy();
    expect(stateWithCheckpoint.checkpoint.id).toBe(checkpointID);
    expect(stateWithCheckpoint.checkpoint.payload.note).toBe("checkpoint");

    // resume com checkpoint
    const resume = await ctx.post(
      "/v1/cognition/resume",
      {
        projectID: project.id,
        sessionID: "ses_a",
        missionID,
        operationID: "RS1",
        checkpointID,
      },
      capA,
    );
    expect(resume.status).toBe(200);
    const resumeBody = await readJson(resume);
    expect(resumeBody.mission.state).toBe("ACTIVE");
    expect(resumeBody.checkpoint.id).toBe(checkpointID);
    expect(resumeBody.events.some((event: any) => event.type === "UCE.RESUME")).toBe(true);

    // resume com checkpoint inexistente -> 404
    const resumeMissing = await ctx.post(
      "/v1/cognition/resume",
      {
        projectID: project.id,
        sessionID: "ses_a",
        missionID,
        operationID: "RS_MISSING",
        checkpointID: "ccp_inexistente",
      },
      capA,
    );
    expect(resumeMissing.status).toBe(404);
    expect((await readJson(resumeMissing)).error).toBe("checkpoint_nao_encontrado");

    // resume em SUSPENDED -> ACTIVE
    updateCognitiveMissionState(ctx.store, missionID, { state: "SUSPENDED" });
    const resumeSuspended = await ctx.post(
      "/v1/cognition/resume",
      {
        projectID: project.id,
        sessionID: "ses_a",
        missionID,
        operationID: "RS2",
        checkpointID,
      },
      capA,
    );
    expect(resumeSuspended.status).toBe(200);
    expect((await readJson(resumeSuspended)).mission.state).toBe("ACTIVE");

    // lease exclusivo
    const leaseA = await ctx.post(
      "/v1/cognition/lease",
      { projectID: project.id, sessionID: "ses_a", missionID },
      capA,
    );
    expect(leaseA.status).toBe(200);
    expect((await readJson(leaseA)).lease.owner_session_id).toBe("ses_a");

    const leaseB = await ctx.post(
      "/v1/cognition/lease",
      { projectID: project.id, sessionID: "ses_b", missionID },
      capB,
    );
    expect(leaseB.status).toBe(409);
    const leaseBBody = await readJson(leaseB);
    expect(leaseBBody.error).toBe("lease_fenced");
    expect(leaseBBody.details.holder.sessionID).toBe("ses_a");

    // sessão B não pode criar checkpoint sobre lease de A
    const checkpointB = await ctx.post(
      "/v1/cognition/checkpoint",
      {
        projectID: project.id,
        sessionID: "ses_b",
        missionID,
        operationID: "CP_B",
        kind: "PRE",
        payload: {},
      },
      capB,
    );
    expect(checkpointB.status).toBe(409);
    expect((await readJson(checkpointB)).error).toBe("lease_fenced");

    // sessão B não pode liberar lease de A
    const releaseB = await ctx.post(
      "/v1/cognition/release",
      { projectID: project.id, sessionID: "ses_b", missionID },
      capB,
    );
    expect(releaseB.status).toBe(409);
    expect((await readJson(releaseB)).error).toBe("lease_fenced");

    // sessão A libera
    const releaseA = await ctx.post(
      "/v1/cognition/release",
      { projectID: project.id, sessionID: "ses_a", missionID },
      capA,
    );
    expect(releaseA.status).toBe(200);
    expect((await readJson(releaseA)).released).toBe(true);

    // agora B pode adquirir
    const leaseBAfter = await ctx.post(
      "/v1/cognition/lease",
      { projectID: project.id, sessionID: "ses_b", missionID },
      capB,
    );
    expect(leaseBAfter.status).toBe(200);
    expect((await readJson(leaseBAfter)).lease.owner_session_id).toBe("ses_b");
  });
});
