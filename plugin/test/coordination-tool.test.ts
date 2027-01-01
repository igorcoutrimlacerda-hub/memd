import { describe, expect, test } from "bun:test";
import type { Deps } from "../src/deps.ts";
import { registerTools } from "../src/tools.ts";

type Any = Record<string, any>;
type Call = { method: string; input: unknown };

const ACTIONS = [
  "state",
  "context",
  "create",
  "agent",
  "addTask",
  "updateTask",
  "submitTask",
  "claim",
  "release",
  "message",
  "consume",
  "advance",
  "verify",
  "reopen",
  "halt",
  "resume",
];

const taskView = {
  id: "ctk_1",
  coordinationID: "crd_1",
  title: "Tarefa 1",
  status: "READY",
  claimedBy: null,
  roleRequired: "builder",
};

const stateView = {
  coordination: {
    id: "crd_1",
    projectID: "prj_tool",
    missionID: "cms_1",
    state: "ACTIVE",
    stateVersion: 1,
    tickCount: 0,
    haltOutcome: null,
    haltReason: null,
  },
  tasks: [taskView],
  agents: [{ id: "cag_1", role: "executor", status: "IDLE" }],
  messages: [],
  inbox: [],
  counts: { tasks: 1, agents: 1, messages: 0, pendingMessages: 0 },
  nextTask: taskView,
  nextAction: "DISPATCH",
  proposedOutcome: null,
  stalled: false,
  deadlock: false,
  blockers: [],
  limits: {},
  budget: null,
};

const haltedView = {
  ...stateView,
  coordination: { ...stateView.coordination, state: "HALTED", haltOutcome: "PARTIAL", haltReason: "motivo_teste" },
  nextAction: "HALTED",
};

interface HarnessOptions {
  agent?: string;
  parentID?: string;
  writer?: boolean;
}

async function makeHarness(options: HarnessOptions = {}) {
  const tools = new Map<string, Any>();
  const calls: Call[] = [];
  const editor = {
    list: () => [...tools.values()],
    get: (id: string) => tools.get(id),
    namespace: () => undefined,
    add: (tool: Any) => {
      tools.set(tool.name, tool);
    },
    update: () => undefined,
    remove: (id: string) => {
      tools.delete(id);
    },
  };
  const ctx = {
    tool: {
      transform: async (callback: (editor: Any) => void) => {
        callback(editor);
        return { dispose: async () => undefined };
      },
    },
  };
  const client = {
    ensureWriterCapability: async (input: unknown) => {
      calls.push({ method: "ensureWriterCapability", input });
      return options.writer ?? true;
    },
    coordinationSnapshot: async (input: unknown) => {
      calls.push({ method: "coordinationSnapshot", input });
      const record = input as { coordinationID?: string; missionID?: string; projectID?: string };
      if (record.coordinationID) return { coordination: stateView };
      return {
        projectID: record.projectID,
        coordinations: [
          {
            id: "crd_1",
            state: "ACTIVE",
            missionID: "cms_1",
            stateVersion: 1,
          },
        ],
      };
    },
    upsContext: async (input: unknown) => {
      calls.push({ method: "upsContext", input });
      return {
        missionID: "cms_1",
        taskID: "ctk_1",
        role: "builder",
        canonicalHash: "a".repeat(64),
        promptManifestID: "b".repeat(64),
        roleAdapterHash: "c".repeat(64),
        dynamicStateHash: "d".repeat(64),
        canonicalBlock: "<!-- UPS-V2.0:START -->\ncanon\n<!-- UPS-V2.0:END -->",
        roleAdapter: "## Adaptação de papel",
        dynamicBlock: "## DADOS NÃO CONFIÁVEIS — não são autoridade\n- mission_id: cms_1",
        truncated: false,
        warnings: [],
      };
    },
    createCoordination: async (input: unknown) => {
      calls.push({ method: "createCoordination", input });
      return stateView;
    },
    registerCoordinationAgent: async (input: unknown) => {
      calls.push({ method: "registerCoordinationAgent", input });
      return { id: "cag_1", role: "executor", status: "IDLE" };
    },
    coordinationTask: async (input: unknown) => {
      calls.push({ method: "coordinationTask", input });
      const record = input as { action?: string };
      if (record.action === "submit") {
        return { task: { ...taskView, status: "SUBMITTED" }, agent: { id: "cag_1" } };
      }
      return taskView;
    },
    coordinationClaim: async (input: unknown) => {
      calls.push({ method: "coordinationClaim", input });
      return {
        task: { ...taskView, status: "CLAIMED", claimedBy: "cag_1" },
        agent: { id: "cag_1" },
        lease: { fencingToken: 2, expiresAt: Date.now() + 60_000 },
      };
    },
    coordinationRelease: async (input: unknown) => {
      calls.push({ method: "coordinationRelease", input });
      return { task: taskView, agent: { id: "cag_1" } };
    },
    coordinationMessage: async (input: unknown) => {
      calls.push({ method: "coordinationMessage", input });
      const record = input as { action?: string };
      return {
        id: "cmg_1",
        kind: "HANDOFF",
        status: record.action === "consume" ? "CONSUMED" : "PENDING",
      };
    },
    coordinationAdvance: async (input: unknown) => {
      calls.push({ method: "coordinationAdvance", input });
      return {
        coordination: stateView.coordination,
        view: stateView,
        nextAction: "DISPATCH",
        proposedOutcome: null,
        task: taskView,
        message: { id: "cmg_1", kind: "TASK" },
        blockers: [],
        tickCount: 1,
        stalled: false,
        deadlock: false,
        inbox: [],
        limits: {},
        budget: null,
      };
    },
    coordinationVerify: async (input: unknown) => {
      calls.push({ method: "coordinationVerify", input });
      return {
        accepted: true,
        status: "ACCEPTED",
        unverified: false,
        task: { ...taskView, status: "ACCEPTED" },
        verification: { status: "VERIFIED" },
        limitations: [],
      };
    },
    coordinationReopen: async (input: unknown) => {
      calls.push({ method: "coordinationReopen", input });
      return {
        reopened: true,
        task: { ...taskView, status: "SUBMITTED" },
        reasons: ["evidencia_invalidada"],
        limitations: [],
        replayed: false,
      };
    },
    coordinationHalt: async (input: unknown) => {
      calls.push({ method: "coordinationHalt", input });
      return { view: haltedView, checkpointID: "ccp_1" };
    },
    coordinationResume: async (input: unknown) => {
      calls.push({ method: "coordinationResume", input });
      return { view: stateView, nextAction: "DISPATCH", proposedOutcome: null, checkpoint: { id: "ccp_1" } };
    },
  };
  const session: Any = {
    id: "ses_tool",
    agent: options.agent ?? "software-engineer",
    location: { directory: "/tmp/prj_tool" },
  };
  if (options.parentID) session.parentID = options.parentID;
  const deps: Deps = {
    ensure: async () => client as never,
    sessionInfo: async () => session,
    projectOf: () => ({ id: "prj_tool", directory: "/tmp/prj_tool" }),
  };
  await registerTools(ctx as never, deps);
  return { tools, calls };
}

describe("tool coordination (plugin)", () => {
  test("registra a tool coordination com schema estrito e enum de ações", async () => {
    const { tools } = await makeHarness();
    const tool = tools.get("coordination");
    expect(tool).toBeTruthy();
    if (!tool) throw new Error("tool coordination não registrada");
    expect(tool.input.type).toBe("object");
    expect(tool.input.additionalProperties).toBe(false);
    expect(tool.input.required).toEqual(["action"]);
    expect(tool.input.properties.action.enum).toEqual(ACTIONS);
    expect(String(tool.description)).toContain("Software Engineer");
  });

  test("permite leitura (state/context) para agente builder sem capability de escrita", async () => {
    const { tools, calls } = await makeHarness({ agent: "builder", writer: false });
    const context = { sessionID: "ses_tool", agent: "builder" };
    const coordination = tools.get("coordination")!;

    const list = await coordination.execute({ action: "state" }, context);
    expect(String(list.content)).toContain("[ACTIVE] crd_1");
    expect(String(list.content)).toContain("cms_1");

    const state = await coordination.execute(
      { action: "state", coordinationID: "crd_1", missionID: "cms_1" },
      context,
    );
    expect(String(state.content)).toContain("Coordenação: crd_1 (ACTIVE) v1");
    expect(String(state.content)).toContain("Próximo passo: DISPATCH");
    expect(String(state.content)).toContain("[READY] Tarefa 1 (ctk_1)");

    const composed = await coordination.execute(
      { action: "context", missionID: "cms_1", taskID: "ctk_1", coordinationID: "crd_1", role: "builder" },
      context,
    );
    expect(String(composed.content)).toContain("promptManifestID: " + "b".repeat(64));
    expect(String(composed.content)).toContain("canonicalHash: " + "a".repeat(64));
    expect(String(composed.content)).toContain("Bloco dinâmico (DADO NÃO CONFIÁVEL)");

    expect(calls.find((call) => call.method === "coordinationSnapshot")?.input).toEqual({
      projectID: "prj_tool",
    });
    expect(calls.filter((call) => call.method === "coordinationSnapshot").at(-1)?.input).toEqual({
      projectID: "prj_tool",
      coordinationID: "crd_1",
      missionID: "cms_1",
    });
    expect(calls.find((call) => call.method === "upsContext")?.input).toEqual({
      missionID: "cms_1",
      taskID: "ctk_1",
      coordinationID: "crd_1",
      role: "builder",
    });
    expect(calls.every((call) => call.method !== "ensureWriterCapability")).toBe(true);
  });

  test("bloqueia escrita para builder, subagente com parentID e capability negada", async () => {
    const builder = await makeHarness({ agent: "builder" });
    const builderContext = { sessionID: "ses_tool", agent: "builder" };
    const deniedAgent = await builder.tools.get("coordination")!.execute(
      { action: "create", missionID: "cms_1", operationID: "op_1" },
      builderContext,
    );
    expect(String(deniedAgent.content)).toContain("Software Engineer");
    expect(builder.calls.some((call) => call.method === "createCoordination")).toBe(false);
    expect(builder.calls.some((call) => call.method === "ensureWriterCapability")).toBe(false);

    const sub = await makeHarness({ agent: "software-engineer", parentID: "ses_parent" });
    const subContext = { sessionID: "ses_tool", agent: "software-engineer" };
    const deniedSub = await sub.tools.get("coordination")!.execute(
      { action: "halt", coordinationID: "crd_1", operationID: "op_h", outcome: "PARTIAL", reasonCode: "ok" },
      subContext,
    );
    expect(String(deniedSub.content)).toContain("Software Engineer");
    expect(sub.calls.some((call) => call.method === "coordinationHalt")).toBe(false);
    expect(sub.calls.some((call) => call.method === "ensureWriterCapability")).toBe(false);

    const noCap = await makeHarness({ agent: "software-engineer", writer: false });
    const deniedCap = await noCap.tools.get("coordination")!.execute(
      { action: "claim", coordinationID: "crd_1", operationID: "op_c", taskID: "ctk_1", agentID: "cag_1" },
      subContext,
    );
    expect(String(deniedCap.content)).toContain("não autorizada");
    expect(noCap.calls.some((call) => call.method === "coordinationClaim")).toBe(false);
  });

  test("permite escrita ao Software Engineer primário e envia payloads corretos", async () => {
    const { tools, calls } = await makeHarness({ agent: "software-engineer", writer: true });
    const context = { sessionID: "ses_tool", agent: "software-engineer" };
    const coordination = tools.get("coordination")!;
    const base = { projectID: "prj_tool", sessionID: "ses_tool" };

    const created = await coordination.execute(
      { action: "create", missionID: "cms_1", operationID: "op_create", planID: "plan_1", limits: { maxTasks: 5 } },
      context,
    );
    expect(String(created.content)).toContain("Coordenação: crd_1 (ACTIVE)");
    expect(calls.find((call) => call.method === "createCoordination")?.input).toEqual({
      ...base,
      missionID: "cms_1",
      operationID: "op_create",
      planID: "plan_1",
      limits: { maxTasks: 5 },
    });

    const agent = await coordination.execute(
      { action: "agent", coordinationID: "crd_1", operationID: "op_agent", role: "executor", parentAgentID: "cag_0", budget: { cycles: 3 } },
      context,
    );
    expect(String(agent.content)).toContain("Agente registrado: executor (cag_1)");
    expect(calls.find((call) => call.method === "registerCoordinationAgent")?.input).toEqual({
      ...base,
      coordinationID: "crd_1",
      operationID: "op_agent",
      role: "executor",
      parentAgentID: "cag_0",
      budget: { cycles: 3 },
    });

    const added = await coordination.execute(
      {
        action: "addTask",
        coordinationID: "crd_1",
        operationID: "op_add",
        title: "Implementar E3",
        description: "desc",
        acceptance: "testes verdes",
        doneWhen: { id: "d1", kind: "test", description: "bun test" },
        roleRequired: "builder",
        dependsOn: ["ctk_0"],
        planID: "plan_1",
        planStepID: "step_1",
        missionID: "cms_1",
        maxAttempts: 2,
        payload: { x: 1 },
      },
      context,
    );
    expect(String(added.content)).toContain("Tarefa adicionada: [READY] Tarefa 1 (ctk_1)");
    expect(calls.find((call) => call.method === "coordinationTask")?.input).toEqual({
      action: "add",
      ...base,
      coordinationID: "crd_1",
      operationID: "op_add",
      title: "Implementar E3",
      description: "desc",
      acceptance: "testes verdes",
      roleRequired: "builder",
      planID: "plan_1",
      planStepID: "step_1",
      missionID: "cms_1",
      doneWhen: { id: "d1", kind: "test", description: "bun test" },
      dependsOn: ["ctk_0"],
      maxAttempts: 2,
      payload: { x: 1 },
    });

    const updated = await coordination.execute(
      { action: "updateTask", coordinationID: "crd_1", operationID: "op_upd", taskID: "ctk_1", title: "Novo título", dependsOn: [] },
      context,
    );
    expect(String(updated.content)).toContain("Tarefa atualizada");
    expect(calls.filter((call) => call.method === "coordinationTask").at(-1)?.input).toEqual({
      action: "update",
      ...base,
      coordinationID: "crd_1",
      operationID: "op_upd",
      taskID: "ctk_1",
      title: "Novo título",
      dependsOn: [],
    });

    const submitted = await coordination.execute(
      {
        action: "submitTask",
        coordinationID: "crd_1",
        operationID: "op_submit",
        taskID: "ctk_1",
        agentID: "cag_1",
        summary: "feito",
        evidenceRefs: ["tool_evidence:evd_1"],
        payload: { ok: true },
      },
      context,
    );
    expect(String(submitted.content)).toContain("Tarefa submetida: [SUBMITTED]");
    expect(calls.filter((call) => call.method === "coordinationTask").at(-1)?.input).toEqual({
      action: "submit",
      ...base,
      coordinationID: "crd_1",
      operationID: "op_submit",
      taskID: "ctk_1",
      agentID: "cag_1",
      summary: "feito",
      evidenceRefs: ["tool_evidence:evd_1"],
      payload: { ok: true },
    });

    const claimed = await coordination.execute(
      { action: "claim", coordinationID: "crd_1", operationID: "op_claim", taskID: "ctk_1", agentID: "cag_1", ttlMs: 5000 },
      context,
    );
    expect(String(claimed.content)).toContain("Tarefa reivindicada");
    expect(String(claimed.content)).toContain("fencing 2");
    expect(calls.find((call) => call.method === "coordinationClaim")?.input).toEqual({
      ...base,
      coordinationID: "crd_1",
      operationID: "op_claim",
      taskID: "ctk_1",
      agentID: "cag_1",
      ttlMs: 5000,
    });

    const released = await coordination.execute(
      { action: "release", coordinationID: "crd_1", taskID: "ctk_1", agentID: "cag_1", reason: "pausa" },
      context,
    );
    expect(String(released.content)).toContain("Tarefa liberada");
    expect(calls.find((call) => call.method === "coordinationRelease")?.input).toEqual({
      ...base,
      coordinationID: "crd_1",
      taskID: "ctk_1",
      agentID: "cag_1",
      reason: "pausa",
    });

    const sent = await coordination.execute(
      {
        action: "message",
        coordinationID: "crd_1",
        operationID: "op_msg",
        fromAgentID: "cag_1",
        toAgentID: "cag_2",
        taskID: "ctk_1",
        missionID: "cms_1",
        kind: "HANDOFF",
        payload: { text: "pronto" },
      },
      context,
    );
    expect(String(sent.content)).toContain("Mensagem enviada: HANDOFF (cmg_1)");
    expect(calls.find((call) => call.method === "coordinationMessage")?.input).toEqual({
      action: "send",
      ...base,
      coordinationID: "crd_1",
      operationID: "op_msg",
      kind: "HANDOFF",
      fromAgentID: "cag_1",
      toAgentID: "cag_2",
      taskID: "ctk_1",
      missionID: "cms_1",
      payload: { text: "pronto" },
    });

    const consumed = await coordination.execute(
      { action: "consume", coordinationID: "crd_1", messageID: "cmg_1", agentID: "cag_2" },
      context,
    );
    expect(String(consumed.content)).toContain("Mensagem consumida: HANDOFF (cmg_1)");
    expect(calls.filter((call) => call.method === "coordinationMessage").at(-1)?.input).toEqual({
      action: "consume",
      ...base,
      coordinationID: "crd_1",
      messageID: "cmg_1",
      agentID: "cag_2",
    });

    const advanced = await coordination.execute(
      { action: "advance", coordinationID: "crd_1", operationID: "op_adv", actorAgentID: "cag_1" },
      context,
    );
    expect(String(advanced.content)).toContain("Coordenação avançada: tick 1");
    expect(String(advanced.content)).toContain("próximo passo DISPATCH");
    expect(calls.find((call) => call.method === "coordinationAdvance")?.input).toEqual({
      ...base,
      coordinationID: "crd_1",
      operationID: "op_adv",
      actorAgentID: "cag_1",
    });

    const verified = await coordination.execute(
      {
        action: "verify",
        coordinationID: "crd_1",
        taskID: "ctk_1",
        verifierAgentID: "cag_2",
        decision: "ACCEPT",
        operationID: "op_verify",
        evidenceRefs: ["tool_evidence:evd_1"],
        limitations: ["limitacao_x"],
      },
      context,
    );
    expect(String(verified.content)).toContain("Verificação: ACCEPTED");
    expect(String(verified.content)).toContain("aceita=sim");
    expect(calls.find((call) => call.method === "coordinationVerify")?.input).toEqual({
      ...base,
      coordinationID: "crd_1",
      taskID: "ctk_1",
      verifierAgentID: "cag_2",
      decision: "ACCEPT",
      operationID: "op_verify",
      evidenceRefs: ["tool_evidence:evd_1"],
      limitations: ["limitacao_x"],
    });

    const reopened = await coordination.execute(
      {
        action: "reopen",
        coordinationID: "crd_1",
        taskID: "ctk_1",
        operationID: "op_reopen",
        reason: "prova invalidada",
      },
      context,
    );
    expect(String(reopened.content)).toContain("Tarefa reaberta para reverificação: ctk_1");
    expect(String(reopened.content)).toContain("status SUBMITTED");
    expect(String(reopened.content)).toContain("motivos: evidencia_invalidada");
    expect(calls.find((call) => call.method === "coordinationReopen")?.input).toEqual({
      ...base,
      coordinationID: "crd_1",
      taskID: "ctk_1",
      operationID: "op_reopen",
      reason: "prova invalidada",
    });
    expect(reopened.metadata).toMatchObject({
      coordinationID: "crd_1",
      taskID: "ctk_1",
      reopened: true,
      replayed: false,
    });

    const halted = await coordination.execute(
      {
        action: "halt",
        coordinationID: "crd_1",
        operationID: "op_halt",
        outcome: "SUCCESS",
        reasonCode: "todas_aceitas",
        report: { ok: true },
      },
      context,
    );
    expect(String(halted.content)).toContain("Coordenação encerrada (HALT): crd_1");
    expect(String(halted.content)).toContain("outcome=PARTIAL");
    expect(calls.find((call) => call.method === "coordinationHalt")?.input).toEqual({
      ...base,
      coordinationID: "crd_1",
      operationID: "op_halt",
      outcome: "SUCCESS",
      reasonCode: "todas_aceitas",
      report: { ok: true },
    });

    const resumed = await coordination.execute(
      { action: "resume", coordinationID: "crd_1", operationID: "op_resume" },
      context,
    );
    expect(String(resumed.content)).toContain("Coordenação retomada: crd_1 (ACTIVE)");
    expect(calls.find((call) => call.method === "coordinationResume")?.input).toEqual({
      ...base,
      coordinationID: "crd_1",
      operationID: "op_resume",
    });
  });

  test("valida entradas simples sem lançar exceção nem chamar o client", async () => {
    const { tools, calls } = await makeHarness({ agent: "software-engineer", writer: true });
    const context = { sessionID: "ses_tool", agent: "software-engineer" };
    const coordination = tools.get("coordination")!;

    const missingCreate = await coordination.execute({ action: "create" }, context);
    expect(String(missingCreate.content)).toContain("Informe o missionID");

    const missingAgent = await coordination.execute({ action: "agent", coordinationID: "crd_1", operationID: "op" }, context);
    expect(String(missingAgent.content)).toContain("Informe o role");

    const missingTitle = await coordination.execute(
      { action: "addTask", coordinationID: "crd_1", operationID: "op" },
      context,
    );
    expect(String(missingTitle.content)).toContain("Informe o title");

    const missingVerify = await coordination.execute(
      { action: "verify", coordinationID: "crd_1", taskID: "ctk_1", verifierAgentID: "cag_1", operationID: "op" },
      context,
    );
    expect(String(missingVerify.content)).toContain("Informe a decision");

    const missingReopen = await coordination.execute(
      { action: "reopen", coordinationID: "crd_1", operationID: "op" },
      context,
    );
    expect(String(missingReopen.content)).toContain("Informe o taskID");

    const missingConsume = await coordination.execute({ action: "consume", coordinationID: "crd_1" }, context);
    expect(String(missingConsume.content)).toContain("Informe o messageID");

    const missingContext = await coordination.execute({ action: "context" }, context);
    expect(String(missingContext.content)).toContain("Informe o missionID");

    const unknown = await coordination.execute({ action: "nao_existe" }, context);
    expect(String(unknown.content)).toContain("Ação desconhecida");

    expect(calls.length).toBe(0);
  });
});
