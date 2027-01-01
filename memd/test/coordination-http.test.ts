import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { createApi } from "../src/http.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import { createPlan } from "../src/core/plans.ts";
import { recordToolEvidence } from "../src/core/orchestration.ts";
import { createMission } from "../src/cognition/cos.ts";
import { verifyCanonicalUpsBlock } from "../src/cognition/ups.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

const CANON = readFileSync(
  resolve(import.meta.dir, "../../docs/prompts/STARTER-PROMPT-UNIVERSAL-PROBLEM-SOLVER-v2.0-EN.md"),
  "utf8",
);
const HEX64 = /^[0-9a-f]{64}$/;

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
  const tmp = mkdtempSync(join(tmpdir(), "memd-coordination-http-"));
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
    await new Promise<void>((done) => server.close(() => done()));
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  return { tmp, store, base, token, post, get, issue };
}

async function readJson(response: Response): Promise<any> {
  return (await response.json()) as any;
}

async function setupProject(ctx: TestCtx, projectID: string, sessionID: string, directoryName = projectID) {
  const directory = join(ctx.tmp, directoryName);
  const project = ensureProject(ctx.store, { id: projectID, directory });
  ensureSession(ctx.store, { sessionID, projectID, directory });
  return project;
}

describe("E3 coordenação HTTP — segurança e erros determinísticos", () => {
  test("401 sem bearer; 403 sem capability/escopo inválido/subagente; 400/404 determinísticos", async () => {
    const ctx = await startServer();
    await setupProject(ctx, "prj_A", "ses_a", "projeto_a");
    await setupProject(ctx, "prj_B", "ses_b", "projeto_b");
    const projectA = ctx.store.get<{ id: string; directory: string }>("SELECT * FROM projects WHERE id = ?", ["prj_A"])!;
    ensureSession(ctx.store, { sessionID: "ses_other", projectID: projectA.id, directory: projectA.directory });

    const mission = createMission(ctx.store, {
      projectID: "prj_A",
      sessionID: "ses_a",
      role: "software-engineer",
      problem: "Coordenação HTTP — segurança",
      agentId: "agent_lead",
    });
    const missionID = mission.id as string;

    // sem bearer
    const noBearerList = await ctx.get("/v1/cognition/coordination?projectID=prj_A", false);
    expect(noBearerList.status).toBe(401);
    const noBearerUps = await ctx.get(`/v1/cognition/ups?missionID=${encodeURIComponent(missionID)}&projectID=prj_A`, false);
    expect(noBearerUps.status).toBe(401);

    // capability exige software-engineer primário (agente e subagente negados)
    const issueBuilder = await ctx.post("/v1/capability/issue", {
      projectID: "prj_A",
      sessionID: "ses_a",
      agent: "builder",
    });
    expect(issueBuilder.status).toBe(403);
    expect((await readJson(issueBuilder)).error).toBe("agente_sem_permissao_escrita");
    const issueSubagent = await ctx.post("/v1/capability/issue", {
      projectID: "prj_A",
      sessionID: "ses_a",
      agent: "software-engineer",
      parentID: "ses_parent",
    });
    expect(issueSubagent.status).toBe(403);
    expect((await readJson(issueSubagent)).error).toBe("subagente_sem_escrita");

    const createBody = {
      projectID: "prj_A",
      sessionID: "ses_a",
      missionID,
      operationID: "op_crd",
    };

    // sem capability
    const noCap = await ctx.post("/v1/cognition/coordination", createBody);
    expect(noCap.status).toBe(403);
    expect((await readJson(noCap)).error).toBe("escrita_nao_autorizada");

    const capA = await ctx.issue("prj_A", "ses_a");

    // capability do projeto/sessão A usada no projeto/sessão B
    const crossProject = await ctx.post(
      "/v1/cognition/coordination",
      { ...createBody, projectID: "prj_B", sessionID: "ses_b" },
      capA,
    );
    expect(crossProject.status).toBe(403);
    expect((await readJson(crossProject)).error).toBe("capability_escopo_invalido");

    // capability da sessão ses_a usada na sessão ses_other (mesmo projeto)
    const crossSession = await ctx.post(
      "/v1/cognition/coordination",
      { ...createBody, sessionID: "ses_other" },
      capA,
    );
    expect(crossSession.status).toBe(403);
    expect((await readJson(crossSession)).error).toBe("capability_escopo_invalido");

    // validações
    const missingMission = await ctx.post(
      "/v1/cognition/coordination",
      { projectID: "prj_A", sessionID: "ses_a", operationID: "op_x" },
      capA,
    );
    expect(missingMission.status).toBe(400);
    const missingMissionBody = await readJson(missingMission);
    expect(missingMissionBody.error).toBe("entrada_invalida");
    expect(missingMissionBody.details.field).toBe("missionID");

    const listNoProject = await ctx.get("/v1/cognition/coordination");
    expect(listNoProject.status).toBe(400);
    expect((await readJson(listNoProject)).error).toBe("entrada_invalida");

    const listMissing = await ctx.get("/v1/cognition/coordination?coordinationID=crd_inexistente&projectID=prj_A");
    expect(listMissing.status).toBe(404);
    expect((await readJson(listMissing)).error).toBe("coordenacao_nao_encontrada");

    const upsNoMission = await ctx.get("/v1/cognition/ups");
    expect(upsNoMission.status).toBe(400);
    expect((await readJson(upsNoMission)).error).toBe("entrada_invalida");

    const upsMissingMission = await ctx.get("/v1/cognition/ups?missionID=cms_inexistente&projectID=prj_A");
    expect(upsMissingMission.status).toBe(404);
    expect((await readJson(upsMissingMission)).error).toBe("missao_nao_encontrada");

    // criação legítima
    const created = await ctx.post("/v1/cognition/coordination", createBody, capA);
    expect(created.status).toBe(200);
    const createdBody = await readJson(created);
    const coordID = createdBody.coordination.id as string;
    expect(typeof coordID).toBe("string");
    expect(createdBody.coordination.missionID).toBe(missionID);
    expect(createdBody.coordination.state).toBe("ACTIVE");

    // lista por projeto e missão
    const list = await readJson(
      await ctx.get(`/v1/cognition/coordination?projectID=prj_A&missionID=${encodeURIComponent(missionID)}`),
    );
    expect(list.projectID).toBe("prj_A");
    expect(list.coordinations.some((item: any) => item.id === coordID)).toBe(true);

    // erros de ação/validação
    const scope = { projectID: "prj_A", sessionID: "ses_a", coordinationID: coordID };
    const badTaskAction = await ctx.post(
      "/v1/cognition/coordination/task",
      { ...scope, action: "voar", operationID: "op_bad" },
      capA,
    );
    expect(badTaskAction.status).toBe(400);
    expect((await readJson(badTaskAction)).error).toBe("entrada_invalida");

    const badDecision = await ctx.post(
      "/v1/cognition/coordination/verify",
      {
        ...scope,
        taskID: "ctk_x",
        verifierAgentID: "cag_x",
        decision: "TALVEZ",
        operationID: "op_bad_decision",
      },
      capA,
    );
    expect(badDecision.status).toBe(400);
    expect((await readJson(badDecision)).error).toBe("entrada_invalida");

    const missingTask = await ctx.post(
      "/v1/cognition/coordination/claim",
      { ...scope, operationID: "op_claim_x", taskID: "ctk_inexistente", agentID: "cag_inexistente" },
      capA,
    );
    expect(missingTask.status).toBe(404);
    expect((await readJson(missingTask)).error).toBe("agente_nao_encontrado");
  });
});

describe("E3 coordenação HTTP — fluxo completo, UPS, advance idempotente e HALT", () => {
  test("coordenação ponta a ponta com agentes, tarefas, verificação independente, mensagens, ups e HALT", async () => {
    const ctx = await startServer();
    const project = await setupProject(ctx, "prj_flow", "ses_flow", "projeto_flow");
    const cap = await ctx.issue(project.id, "ses_flow");
    const scope = { projectID: project.id, sessionID: "ses_flow" };

    const mission = createMission(ctx.store, {
      projectID: project.id,
      sessionID: "ses_flow",
      role: "software-engineer",
      problem: "Fluxo completo de coordenação HTTP",
      agentId: "agent_lead",
      criteria: [{ id: "C1", condition: "testes passam", mandatory: true, status: "OPEN", evidenceRefs: [] }],
      checklist: [{ id: "I1", description: "item um", status: "TODO" }],
      focus: { current: "executar E3" },
    });
    const missionID = mission.id as string;

    // criar coordenação
    const created = await ctx.post(
      "/v1/cognition/coordination",
      { ...scope, missionID, operationID: "op_crd" },
      cap,
    );
    expect(created.status).toBe(200);
    const coordID = (await readJson(created)).coordination.id as string;

    // registrar agentes (executor, executor2, verificador)
    const executorRes = await ctx.post(
      "/v1/cognition/coordination/agent",
      { ...scope, coordinationID: coordID, operationID: "op_ag_exec", role: "executor" },
      cap,
    );
    expect(executorRes.status).toBe(200);
    const executorID = (await readJson(executorRes)).id as string;
    const executor2Res = await ctx.post(
      "/v1/cognition/coordination/agent",
      { ...scope, coordinationID: coordID, operationID: "op_ag_exec2", role: "executor" },
      cap,
    );
    expect(executor2Res.status).toBe(200);
    const executor2ID = (await readJson(executor2Res)).id as string;
    const verifierRes = await ctx.post(
      "/v1/cognition/coordination/agent",
      { ...scope, coordinationID: coordID, operationID: "op_ag_verifier", role: "verifier" },
      cap,
    );
    expect(verifierRes.status).toBe(200);
    const verifierID = (await readJson(verifierRes)).id as string;

    // tarefa 1: READY -> CLAIMED -> conflito -> SUBMITTED -> auto_verificacao -> UNVERIFIED
    const task1Res = await ctx.post(
      "/v1/cognition/coordination/task",
      {
        ...scope,
        action: "add",
        coordinationID: coordID,
        operationID: "op_t1",
        title: "Tarefa 1",
        description: "implementar",
        acceptance: "aceite",
        roleRequired: "executor",
        payload: { step: 1 },
      },
      cap,
    );
    expect(task1Res.status).toBe(200);
    const task1 = await readJson(task1Res);
    expect(task1.status).toBe("READY");
    const task1ID = task1.id as string;

    const claim1 = await ctx.post(
      "/v1/cognition/coordination/claim",
      { ...scope, coordinationID: coordID, operationID: "op_claim1", taskID: task1ID, agentID: executorID, ttlMs: 60_000 },
      cap,
    );
    expect(claim1.status).toBe(200);
    const claim1Body = await readJson(claim1);
    expect(claim1Body.task.status).toBe("CLAIMED");
    expect(claim1Body.lease.fencingToken).toBeGreaterThan(0);

    const claim2 = await ctx.post(
      "/v1/cognition/coordination/claim",
      { ...scope, coordinationID: coordID, operationID: "op_claim2", taskID: task1ID, agentID: executor2ID },
      cap,
    );
    expect(claim2.status).toBe(409);
    expect((await readJson(claim2)).error).toBe("tarefa_em_uso");

    const submit1 = await ctx.post(
      "/v1/cognition/coordination/task",
      {
        ...scope,
        action: "submit",
        coordinationID: coordID,
        operationID: "op_submit1",
        taskID: task1ID,
        agentID: executorID,
        summary: "sem evidências",
      },
      cap,
    );
    expect(submit1.status).toBe(200);
    expect((await readJson(submit1)).task.status).toBe("SUBMITTED");

    const selfVerify = await ctx.post(
      "/v1/cognition/coordination/verify",
      {
        ...scope,
        coordinationID: coordID,
        taskID: task1ID,
        verifierAgentID: executorID,
        decision: "ACCEPT",
        operationID: "op_verify_self",
      },
      cap,
    );
    expect(selfVerify.status).toBe(409);
    expect((await readJson(selfVerify)).error).toBe("auto_verificacao");

    const unverifiedRes = await ctx.post(
      "/v1/cognition/coordination/verify",
      {
        ...scope,
        coordinationID: coordID,
        taskID: task1ID,
        verifierAgentID: verifierID,
        decision: "ACCEPT",
        operationID: "op_verify_unverified",
      },
      cap,
    );
    expect(unverifiedRes.status).toBe(200);
    const unverified = await readJson(unverifiedRes);
    expect(unverified.accepted).toBe(false);
    expect(unverified.status).toBe("UNVERIFIED");
    expect(unverified.unverified).toBe(true);
    expect(unverified.limitations).toContain("evidencia_nao_autenticavel");

    // tarefa 2: evidência real + verificação independente ACCEPT -> ACCEPTED
    const task2Res = await ctx.post(
      "/v1/cognition/coordination/task",
      {
        ...scope,
        action: "add",
        coordinationID: coordID,
        operationID: "op_t2",
        title: "Tarefa verificável",
        roleRequired: "executor",
        acceptance: "evidência autenticável",
      },
      cap,
    );
    expect(task2Res.status).toBe(200);
    const task2ID = (await readJson(task2Res)).id as string;

    const evidence = recordToolEvidence(ctx.store, {
      projectID: project.id,
      sessionID: "ses_flow",
      directory: project.directory,
      tool: "bash",
      status: "completed",
      input: { command: "bun test" },
      output: { exitCode: 0 },
    });
    expect(evidence.id).toBeTruthy();

    const claimTask2 = await ctx.post(
      "/v1/cognition/coordination/claim",
      { ...scope, coordinationID: coordID, operationID: "op_claim_t2", taskID: task2ID, agentID: executorID },
      cap,
    );
    expect(claimTask2.status).toBe(200);

    const submit2 = await ctx.post(
      "/v1/cognition/coordination/task",
      {
        ...scope,
        action: "submit",
        coordinationID: coordID,
        operationID: "op_submit2",
        taskID: task2ID,
        agentID: executorID,
        summary: "com evidência",
        evidenceRefs: [evidence.id],
      },
      cap,
    );
    expect(submit2.status).toBe(200);
    expect((await readJson(submit2)).task.status).toBe("SUBMITTED");

    const verify2 = await ctx.post(
      "/v1/cognition/coordination/verify",
      {
        ...scope,
        coordinationID: coordID,
        taskID: task2ID,
        verifierAgentID: verifierID,
        decision: "ACCEPT",
        operationID: "op_verify_ok",
      },
      cap,
    );
    expect(verify2.status).toBe(200);
    const verify2Body = await readJson(verify2);
    expect(verify2Body.accepted).toBe(true);
    expect(verify2Body.status).toBe("ACCEPTED");
    expect(verify2Body.unverified).toBe(false);
    expect(verify2Body.task.status).toBe("ACCEPTED");
    expect(verify2Body.verification.verifiedBy).toContain(`tool_evidence:${evidence.id}`);

    // tarefa 3: update + submit + reject? apenas update de campo
    const task3Res = await ctx.post(
      "/v1/cognition/coordination/task",
      {
        ...scope,
        action: "add",
        coordinationID: coordID,
        operationID: "op_t3",
        title: "Tarefa 3",
      },
      cap,
    );
    expect(task3Res.status).toBe(200);
    const task3ID = (await readJson(task3Res)).id as string;
    const task3Update = await ctx.post(
      "/v1/cognition/coordination/task",
      {
        ...scope,
        action: "update",
        coordinationID: coordID,
        operationID: "op_t3_update",
        taskID: task3ID,
        title: "Tarefa 3 atualizada",
        roleRequired: "executor",
      },
      cap,
    );
    expect(task3Update.status).toBe(200);
    const task3Updated = await readJson(task3Update);
    expect(task3Updated.title).toBe("Tarefa 3 atualizada");
    expect(task3Updated.roleRequired).toBe("executor");

    // claim + release
    const claim3 = await ctx.post(
      "/v1/cognition/coordination/claim",
      { ...scope, coordinationID: coordID, operationID: "op_claim3", taskID: task3ID, agentID: executorID },
      cap,
    );
    expect(claim3.status).toBe(200);
    const release3 = await ctx.post(
      "/v1/cognition/coordination/release",
      {
        ...scope,
        coordinationID: coordID,
        operationID: "op_release3",
        taskID: task3ID,
        agentID: executorID,
        reason: "pausa",
      },
      cap,
    );
    expect(release3.status).toBe(200);
    expect((await readJson(release3)).task.status).toBe("READY");

    // mensagens send/consume via HTTP
    const msg1Res = await ctx.post(
      "/v1/cognition/coordination/message",
      {
        ...scope,
        action: "send",
        coordinationID: coordID,
        operationID: "op_msg1",
        fromAgentID: executorID,
        toAgentID: verifierID,
        taskID: task1ID,
        kind: "HANDOFF",
        payload: { note: "handoff" },
      },
      cap,
    );
    expect(msg1Res.status).toBe(200);
    const msg1 = await readJson(msg1Res);
    expect(msg1.status).toBe("PENDING");
    const message1ID = msg1.id as string;

    const consumeWrong = await ctx.post(
      "/v1/cognition/coordination/message",
      {
        ...scope,
        action: "consume",
        coordinationID: coordID,
        operationID: "op_consume_wrong",
        messageID: message1ID,
        agentID: executor2ID,
      },
      cap,
    );
    expect(consumeWrong.status).toBe(403);
    expect((await readJson(consumeWrong)).error).toBe("papel_incompativel");

    const consume1 = await ctx.post(
      "/v1/cognition/coordination/message",
      {
        ...scope,
        action: "consume",
        coordinationID: coordID,
        operationID: "op_consume1",
        messageID: message1ID,
        agentID: verifierID,
      },
      cap,
    );
    expect(consume1.status).toBe(200);
    expect((await readJson(consume1)).status).toBe("CONSUMED");

    const consumeAgain = await ctx.post(
      "/v1/cognition/coordination/message",
      {
        ...scope,
        action: "consume",
        coordinationID: coordID,
        operationID: "op_consume1_again",
        messageID: message1ID,
        agentID: verifierID,
      },
      cap,
    );
    expect(consumeAgain.status).toBe(409);
    expect((await readJson(consumeAgain)).error).toBe("transicao_invalida");

    const msg2Res = await ctx.post(
      "/v1/cognition/coordination/message",
      {
        ...scope,
        action: "send",
        coordinationID: coordID,
        operationID: "op_msg2",
        fromAgentID: executorID,
        toAgentID: verifierID,
        kind: "NOTICE",
        payload: { note: "inbox_ups" },
      },
      cap,
    );
    expect(msg2Res.status).toBe(200);
    const message2ID = (await readJson(msg2Res)).id as string;

    // GET UPS com tarefa, inbox e papel
    const upsTask = await ctx.get(
      `/v1/cognition/ups?missionID=${encodeURIComponent(missionID)}&projectID=${encodeURIComponent(project.id)}&taskID=${encodeURIComponent(task1ID)}&coordinationID=${encodeURIComponent(coordID)}&role=builder`,
    );
    expect(upsTask.status).toBe(200);
    const upsTaskBody = await readJson(upsTask);
    expect(upsTaskBody.missionID).toBe(missionID);
    expect(upsTaskBody.taskID).toBe(task1ID);
    expect(upsTaskBody.role).toBe("builder");
    expect(upsTaskBody.canonicalHash).toMatch(HEX64);
    expect(upsTaskBody.promptManifestID).toMatch(HEX64);
    expect(upsTaskBody.canonicalBlock).toContain("<!-- UPS-V2.0:START -->");
    expect(upsTaskBody.canonicalBlock).toContain("<!-- UPS-V2.0:END -->");
    expect(verifyCanonicalUpsBlock(upsTaskBody.canonicalBlock, CANON).ok).toBe(true);
    expect(verifyCanonicalUpsBlock(upsTaskBody.canonicalBlock, CANON).canonicalHash).toBe(
      upsTaskBody.canonicalHash,
    );
    expect(upsTaskBody.dynamicBlock).toContain("DADOS NÃO CONFIÁVEIS");
    expect(upsTaskBody.dynamicBlock).toContain("Tarefa 1");
    expect(upsTaskBody.dynamicBlock).toContain(message2ID);
    expect(upsTaskBody.roleAdapter).toContain("builder");

    const upsPlain = await ctx.get(`/v1/cognition/ups?missionID=${encodeURIComponent(missionID)}&projectID=${encodeURIComponent(project.id)}`);
    expect(upsPlain.status).toBe(200);
    const upsPlainBody = await readJson(upsPlain);
    expect(upsPlainBody.role).toBe("software-engineer");
    expect(upsPlainBody.taskID).toBeNull();
    expect(upsPlainBody.dynamicBlock).toContain("DADOS NÃO CONFIÁVEIS");
    expect(upsPlainBody.promptManifestID).toMatch(HEX64);

    const upsMissingTask = await ctx.get(
      `/v1/cognition/ups?missionID=${encodeURIComponent(missionID)}&projectID=${encodeURIComponent(project.id)}&coordinationID=${encodeURIComponent(coordID)}&taskID=ctk_inexistente`,
    );
    expect(upsMissingTask.status).toBe(404);
    expect((await readJson(upsMissingTask)).error).toBe("tarefa_nao_encontrada");

    // resume em ACTIVE
    const resumeActive = await ctx.post(
      "/v1/cognition/coordination/resume",
      { ...scope, coordinationID: coordID, operationID: "op_resume_active" },
      cap,
    );
    expect(resumeActive.status).toBe(200);
    const resumeActiveBody = await readJson(resumeActive);
    expect(resumeActiveBody.view.coordination.state).toBe("ACTIVE");
    expect(resumeActiveBody.nextAction).toBe("DISPATCH");

    // advance idempotente (mesmo operationID -> mesmo tick sem duplicar evento)
    const advanceBody = { ...scope, coordinationID: coordID, operationID: "op_adv1" };
    const adv1 = await ctx.post("/v1/cognition/coordination/advance", advanceBody, cap);
    expect(adv1.status).toBe(200);
    const adv1Body = await readJson(adv1);
    expect(adv1Body.tickCount).toBe(1);
    expect(adv1Body.nextAction).toBe("DISPATCH");

    const eventsBefore = await readJson(
      await ctx.get(`/v1/cognition/events?missionID=${encodeURIComponent(missionID)}&projectID=${encodeURIComponent(project.id)}`),
    );
    const advancedBefore = eventsBefore.events.filter((event: any) => event.type === "COORD.ADVANCED").length;
    expect(advancedBefore).toBe(1);

    const adv2 = await ctx.post("/v1/cognition/coordination/advance", advanceBody, cap);
    expect(adv2.status).toBe(200);
    const adv2Body = await readJson(adv2);
    expect(adv2Body.tickCount).toBe(adv1Body.tickCount);
    expect(adv2Body.nextAction).toBe(adv1Body.nextAction);

    const eventsAfter = await readJson(
      await ctx.get(`/v1/cognition/events?missionID=${encodeURIComponent(missionID)}&projectID=${encodeURIComponent(project.id)}`),
    );
    expect(eventsAfter.events.filter((event: any) => event.type === "COORD.ADVANCED").length).toBe(1);
    expect(eventsAfter.chain.ok).toBe(true);

    // HALT SUCCESS rejeitado com pendências; PARTIAL encerra
    const haltSuccess = await ctx.post(
      "/v1/cognition/coordination/halt",
      { ...scope, coordinationID: coordID, operationID: "op_halt_success", outcome: "SUCCESS", reasonCode: "todas" },
      cap,
    );
    expect(haltSuccess.status).toBe(409);
    expect((await readJson(haltSuccess)).error).toBe("tarefas_pendentes");

    const haltPartial = await ctx.post(
      "/v1/cognition/coordination/halt",
      {
        ...scope,
        coordinationID: coordID,
        operationID: "op_halt_partial",
        outcome: "PARTIAL",
        reasonCode: "parcial",
        report: { missing: [task1ID] },
      },
      cap,
    );
    expect(haltPartial.status).toBe(200);
    const haltPartialBody = await readJson(haltPartial);
    expect(haltPartialBody.view.coordination.state).toBe("HALTED");
    expect(haltPartialBody.view.coordination.haltOutcome).toBe("PARTIAL");
    expect(typeof haltPartialBody.checkpointID).toBe("string");

    // mutações bloqueadas em HALTED
    const agentAfter = await ctx.post(
      "/v1/cognition/coordination/agent",
      { ...scope, coordinationID: coordID, operationID: "op_after_halt_agent", role: "executor" },
      cap,
    );
    expect(agentAfter.status).toBe(409);
    expect((await readJson(agentAfter)).error).toBe("coordenacao_haltada");

    const advanceAfter = await ctx.post(
      "/v1/cognition/coordination/advance",
      { ...scope, coordinationID: coordID, operationID: "op_after_halt_adv" },
      cap,
    );
    expect(advanceAfter.status).toBe(409);
    expect((await readJson(advanceAfter)).error).toBe("coordenacao_haltada");

    const haltAgain = await ctx.post(
      "/v1/cognition/coordination/halt",
      { ...scope, coordinationID: coordID, operationID: "op_halt_again", outcome: "PARTIAL", reasonCode: "again" },
      cap,
    );
    expect(haltAgain.status).toBe(409);
    expect((await readJson(haltAgain)).error).toBe("coordenacao_ja_haltada");

    const resumeHalted = await ctx.post(
      "/v1/cognition/coordination/resume",
      { ...scope, coordinationID: coordID, operationID: "op_resume_halted" },
      cap,
    );
    expect(resumeHalted.status).toBe(409);
    expect((await readJson(resumeHalted)).error).toBe("coordenacao_haltada");

    // GET coordination por ID e lista
    const viewById = await readJson(
      await ctx.get(`/v1/cognition/coordination?coordinationID=${encodeURIComponent(coordID)}&projectID=${encodeURIComponent(project.id)}`),
    );
    expect(viewById.coordination.coordination.id).toBe(coordID);
    expect(viewById.coordination.coordination.state).toBe("HALTED");
    expect(viewById.coordination.counts.tasks).toBe(3);

    const list = await readJson(
      await ctx.get(`/v1/cognition/coordination?projectID=${encodeURIComponent(project.id)}`),
    );
    expect(list.coordinations.some((item: any) => item.id === coordID)).toBe(true);
  });
});

describe("E3.1 coordenação HTTP — reopen", () => {
  test("E3.1 reopen via HTTP: escopo/capability, idempotência, histórico e terminalidade", async () => {
    const ctx = await startServer();
    const project = await setupProject(ctx, "prj_reopen", "ses_e31", "projeto_reopen");
    const cap = await ctx.issue(project.id, "ses_e31");
    const scope = { projectID: project.id, sessionID: "ses_e31" };
    mkdirSync(join(project.directory, "src"), { recursive: true });
    writeFileSync(join(project.directory, "src/feature.ts"), "export const ready = true;\n");

    const plan = createPlan(ctx.store, {
      projectID: project.id,
      sessionID: "ses_e31",
      title: "Plano reopen HTTP",
      goal: "E3.1 reopen",
      steps: [
        {
          title: "Etapa reopen",
          doneWhen: [
            {
              id: "content1",
              kind: "file_content",
              description: "flag ready ativa",
              path: "src/feature.ts",
              pattern: "ready\\s*=\\s*true",
            },
          ],
        },
      ],
    });
    const stepID = plan.steps[0]?.id ?? "";
    if (!stepID) throw new Error("fixture E3.1: etapa do plano ausente");
    const mission = createMission(ctx.store, {
      projectID: project.id,
      sessionID: "ses_e31",
      role: "software-engineer",
      problem: "E3.1 reopen HTTP",
      planID: plan.id,
    });
    const missionID = mission.id as string;

    const createdRes = await ctx.post(
      "/v1/cognition/coordination",
      { ...scope, missionID, operationID: "op_e31_crd" },
      cap,
    );
    expect(createdRes.status).toBe(200);
    const coordID = (await readJson(createdRes)).coordination.id as string;

    const executorRes = await ctx.post(
      "/v1/cognition/coordination/agent",
      { ...scope, coordinationID: coordID, operationID: "op_e31_agent_exec", role: "builder" },
      cap,
    );
    expect(executorRes.status).toBe(200);
    const executorID = (await readJson(executorRes)).id as string;
    const verifierRes = await ctx.post(
      "/v1/cognition/coordination/agent",
      { ...scope, coordinationID: coordID, operationID: "op_e31_agent_ver", role: "planner" },
      cap,
    );
    expect(verifierRes.status).toBe(200);
    const verifierID = (await readJson(verifierRes)).id as string;

    const taskRes = await ctx.post(
      "/v1/cognition/coordination/task",
      {
        ...scope,
        action: "add",
        coordinationID: coordID,
        operationID: "op_e31_task",
        title: "Tarefa reopen HTTP",
        planStepID: stepID,
        roleRequired: "builder",
      },
      cap,
    );
    expect(taskRes.status).toBe(200);
    const taskID = (await readJson(taskRes)).id as string;

    const claimRes = await ctx.post(
      "/v1/cognition/coordination/claim",
      { ...scope, coordinationID: coordID, operationID: "op_e31_claim", taskID, agentID: executorID },
      cap,
    );
    expect(claimRes.status).toBe(200);
    const submitRes = await ctx.post(
      "/v1/cognition/coordination/task",
      {
        ...scope,
        action: "submit",
        coordinationID: coordID,
        operationID: "op_e31_submit",
        taskID,
        agentID: executorID,
        summary: "arquivo ok",
      },
      cap,
    );
    expect(submitRes.status).toBe(200);
    expect((await readJson(submitRes)).task.status).toBe("SUBMITTED");

    const verifyRes = await ctx.post(
      "/v1/cognition/coordination/verify",
      {
        ...scope,
        coordinationID: coordID,
        taskID,
        verifierAgentID: verifierID,
        decision: "ACCEPT",
        operationID: "op_e31_verify",
      },
      cap,
    );
    expect(verifyRes.status).toBe(200);
    const verified = await readJson(verifyRes);
    expect({ accepted: verified.accepted, status: verified.status }).toEqual({
      accepted: true,
      status: "ACCEPTED",
    });

    // Aceite ainda válido não pode ser reaberto.
    const reopenValidRes = await ctx.post(
      "/v1/cognition/coordination/reopen",
      { ...scope, coordinationID: coordID, taskID, operationID: "op_e31_reopen_valid", reason: "cedo" },
      cap,
    );
    expect(reopenValidRes.status).toBe(409);
    expect((await readJson(reopenValidRes)).error).toBe("reabertura_invalida");

    // Escopo/capability: sessão diferente é negada pela política central.
    ensureSession(ctx.store, { sessionID: "ses_outra", projectID: project.id, directory: project.directory });
    const wrongScopeRes = await ctx.post(
      "/v1/cognition/coordination/reopen",
      {
        ...scope,
        sessionID: "ses_outra",
        coordinationID: coordID,
        taskID,
        operationID: "op_e31_reopen_scope",
      },
      cap,
    );
    expect(wrongScopeRes.status).toBe(403);
    expect((await readJson(wrongScopeRes)).error).toBe("capability_escopo_invalido");

    // Sem capability.
    const noCapRes = await ctx.post("/v1/cognition/coordination/reopen", {
      ...scope,
      coordinationID: coordID,
      taskID,
      operationID: "op_e31_reopen_nocap",
    });
    expect(noCapRes.status).toBe(403);
    expect((await readJson(noCapRes)).error).toBe("escrita_nao_autorizada");

    // Invalida a prova e reabre.
    writeFileSync(join(project.directory, "src/feature.ts"), "export const ready = false;\n");
    const reopenBody = {
      ...scope,
      coordinationID: coordID,
      taskID,
      operationID: "op_e31_reopen",
      reason: "prova invalidada",
    };
    const reopenRes = await ctx.post("/v1/cognition/coordination/reopen", reopenBody, cap);
    expect(reopenRes.status).toBe(200);
    const reopened = await readJson(reopenRes);
    expect(reopened.reopened).toBe(true);
    expect(reopened.task.status).toBe("SUBMITTED");
    expect(reopened.previousVerification?.status).toBe("VERIFIED");
    expect(reopened.reasons).toContain("evidencia_invalidada");
    expect(Array.isArray(reopened.task.payload?.approvalHistory)).toBe(true);
    expect(reopened.task.payload.approvalHistory.length).toBe(1);
    expect(reopened.task.payload.verification).toBeNull();
    const reopenedEventsBefore =
      ctx.store.get<{ c: number }>(
        "SELECT COUNT(*) AS c FROM cognitive_events WHERE project_id = ? AND type = 'COORD.REOPENED'",
        [project.id],
      )?.c ?? 0;
    expect(reopenedEventsBefore).toBe(1);

    // Replay idempotente: mesmo resultado e sem novo evento.
    const replayRes = await ctx.post("/v1/cognition/coordination/reopen", reopenBody, cap);
    expect(replayRes.status).toBe(200);
    const replayed = await readJson(replayRes);
    expect(replayed.reopened).toBe(true);
    expect(replayed.task.id).toBe(reopened.task.id);
    expect(replayed.task.status).toBe("SUBMITTED");
    expect(replayed.previousVerification?.status).toBe("VERIFIED");
    const reopenedEventsAfter =
      ctx.store.get<{ c: number }>(
        "SELECT COUNT(*) AS c FROM cognitive_events WHERE project_id = ? AND type = 'COORD.REOPENED'",
        [project.id],
      )?.c ?? 0;
    expect(reopenedEventsAfter).toBe(1);

    // Reabrir tarefa não ACCEPTED (já SUBMITTED) → reabertura_invalida.
    const notAcceptedRes = await ctx.post(
      "/v1/cognition/coordination/reopen",
      { ...scope, coordinationID: coordID, taskID, operationID: "op_e31_reopen_submitted" },
      cap,
    );
    expect(notAcceptedRes.status).toBe(409);
    expect((await readJson(notAcceptedRes)).error).toBe("reabertura_invalida");

    // Coordenação HALTED é terminal para reopen.
    const haltRes = await ctx.post(
      "/v1/cognition/coordination/halt",
      { ...scope, coordinationID: coordID, operationID: "op_e31_halt", outcome: "PARTIAL", reasonCode: "fim" },
      cap,
    );
    expect(haltRes.status).toBe(200);
    const haltedReopenRes = await ctx.post(
      "/v1/cognition/coordination/reopen",
      { ...scope, coordinationID: coordID, taskID, operationID: "op_e31_reopen_halted" },
      cap,
    );
    expect(haltedReopenRes.status).toBe(409);
    expect((await readJson(haltedReopenRes)).error).toBe("coordenacao_haltada");
  });
});
