import { describe, expect, test } from "bun:test";
import type { Deps } from "../src/deps.ts";
import { registerTools } from "../src/tools.ts";

type Any = Record<string, any>;
type Call = { method: string; input: unknown };

const ACTIONS = [
  "status",
  "missions",
  "state",
  "events",
  "uca",
  "contract",
  "create",
  "cycle",
  "apply",
  "checkpoint",
  "resume",
  "lease",
  "release",
  "halt",
];

const missionView = {
  id: "cms_1",
  state: "ACTIVE",
  stateVersion: 2,
  role: "builder",
  problem: "Cobrir tool cognition",
  lastResult: null,
  criteria: [
    { id: "c1", condition: "testes passam", mandatory: true, status: "PASS", evidenceRefs: ["ev_1"] },
  ],
  budget: { maxCycles: 20, maxApplications: 20, cyclesUsed: 1, applicationsUsed: 0 },
};

const contractResponse = {
  contractVersion: "1.0",
  services: [
    { name: "mission", state: "available", description: "Missões cognitivas" },
    { name: "memory", state: "partial", description: "Notas explícitas" },
  ],
  guarantees: ["HALT é terminal", "apply idempotente"],
  outOfScope: ["execução de agentes externos"],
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
    cognitionContract: async () => {
      calls.push({ method: "cognitionContract", input: undefined });
      return contractResponse;
    },
    cognitionMissions: async (projectID: string) => {
      calls.push({ method: "cognitionMissions", input: projectID });
      return {
        projectID,
        missions: [missionView],
      };
    },
    cognitionState: async (missionID: string, projectID?: string) => {
      calls.push({ method: "cognitionState", input: { missionID, projectID } });
      return {
        ...missionView,
        mission: missionView,
        budget: missionView.budget,
        checkpoint: null,
      };
    },
    cognitionEvents: async (input: unknown) => {
      calls.push({ method: "cognitionEvents", input });
      return {
        events: [{ seq: 1, type: "KERNEL.MISSION.CREATED", actor: null }],
        chain: { ok: true, checked: 1 },
      };
    },
    cognitionUca: async (address: string) => {
      calls.push({ method: "cognitionUca", input: address });
      return {
        ok: true,
        kind: "mission",
        projectID: "prj_tool",
        missionID: "cms_1",
        address,
        mission: missionView,
      };
    },
    cognitionMission: async (input: unknown) => {
      calls.push({ method: "cognitionMission", input });
      return { ...missionView, stateVersion: 0, state: "ACTIVE", mission: { ...missionView, stateVersion: 0 } };
    },
    cognitionCycle: async (input: unknown) => {
      calls.push({ method: "cognitionCycle", input });
      return {
        cycleID: "cyc_1",
        cycleNumber: 1,
        stateVersion: 3,
        recommendation: "CONTINUE",
        decision: { recommendation: "CONTINUE", reason: "próxima etapa pronta" },
        replayed: false,
      };
    },
    cognitionApply: async (input: unknown) => {
      calls.push({ method: "cognitionApply", input });
      return {
        applied: true,
        stateVersion: 3,
        replayed: false,
        counts: { evidenceAdded: 1, checksApplied: 1, checklistUpdates: 0, memoryCandidates: 1 },
      };
    },
    cognitionCheckpoint: async (input: unknown) => {
      calls.push({ method: "cognitionCheckpoint", input });
      return { checkpoint: { id: "ccp_1", kind: "GENERIC", state_version: 2 }, replayed: false };
    },
    cognitionResume: async (input: unknown) => {
      calls.push({ method: "cognitionResume", input });
      return { mission: missionView, checkpoint: { id: "ccp_1" }, replayed: false };
    },
    cognitionLease: async (input: unknown) => {
      calls.push({ method: "cognitionLease", input });
      return {
        ok: true,
        lease: { resource_id: "cms_1", fencing_token: 3, expires_at: Date.now() + 60_000 },
      };
    },
    cognitionRelease: async (input: unknown) => {
      calls.push({ method: "cognitionRelease", input });
      return { ok: true, released: true };
    },
    cognitionHalt: async (input: unknown) => {
      calls.push({ method: "cognitionHalt", input });
      return {
        mission: { ...missionView, state: "HALTED", haltOutcome: "SUCCESS" },
        halt: { outcome: "SUCCESS", reasonCode: "criterios_ok" },
        replayed: false,
      };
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

describe("tool cognition (plugin)", () => {
  test("registra a tool cognition com schema estrito e enum de ações", async () => {
    const { tools } = await makeHarness();
    const tool = tools.get("cognition");
    expect(tool).toBeTruthy();
    if (!tool) throw new Error("tool cognition não registrada");
    expect(tool.input.type).toBe("object");
    expect(tool.input.additionalProperties).toBe(false);
    expect(tool.input.required).toEqual(["action"]);
    expect(tool.input.properties.action.enum).toEqual(ACTIONS);
    expect(String(tool.description)).toContain("Software Engineer");
  });

  test("permite leitura para agente builder sem exigir capability de escrita", async () => {
    const { tools, calls } = await makeHarness({ agent: "builder", writer: false });
    const context = { sessionID: "ses_tool", agent: "builder" };
    const cognition = tools.get("cognition")!;

    const status = await cognition.execute({ action: "status" }, context);
    expect(String(status.content)).toContain("Cognição: contrato v1.0");
    expect(String(status.content)).toContain("Missões no projeto: 1 (ativas: 1)");

    const contract = await cognition.execute({ action: "contract" }, context);
    expect(String(contract.content)).toContain("Contrato de cognição v1.0");
    expect(String(contract.content)).toContain("[available] mission");

    const missions = await cognition.execute({ action: "missions" }, context);
    expect(String(missions.content)).toContain("[ACTIVE] cms_1");
    expect(String(missions.content)).toContain("builder");
    expect(String(missions.content)).toContain("Cobrir tool cognition");

    expect(calls.filter((call) => call.method === "cognitionContract")).toHaveLength(2);
    expect(calls.filter((call) => call.method === "cognitionMissions")).toHaveLength(2);
    expect(calls.every((call) => call.method !== "ensureWriterCapability")).toBe(true);
  });

  test("bloqueia escrita para agente builder, subagente com parentID e capability negada", async () => {
    const builder = await makeHarness({ agent: "builder" });
    const builderContext = { sessionID: "ses_tool", agent: "builder" };
    const deniedAgent = await builder.tools
      .get("cognition")!
      .execute({ action: "create", role: "builder", problem: "tentativa" }, builderContext);
    expect(String(deniedAgent.content)).toContain("Software Engineer");
    expect(builder.calls.some((call) => call.method === "cognitionMission")).toBe(false);
    expect(builder.calls.some((call) => call.method === "ensureWriterCapability")).toBe(false);

    const sub = await makeHarness({ agent: "software-engineer", parentID: "ses_parent" });
    const subContext = { sessionID: "ses_tool", agent: "software-engineer" };
    const deniedSub = await sub.tools.get("cognition")!.execute(
      { action: "halt", missionID: "cms_1", operationID: "op_halt", outcome: "SUCCESS", reasonCode: "ok" },
      subContext,
    );
    expect(String(deniedSub.content)).toContain("Software Engineer");
    expect(sub.calls.some((call) => call.method === "cognitionHalt")).toBe(false);
    expect(sub.calls.some((call) => call.method === "ensureWriterCapability")).toBe(false);

    const noCap = await makeHarness({ agent: "software-engineer", writer: false });
    const deniedCap = await noCap.tools
      .get("cognition")!
      .execute({ action: "release", missionID: "cms_1" }, subContext);
    expect(String(deniedCap.content)).toContain("não autorizada");
    expect(noCap.calls.some((call) => call.method === "cognitionRelease")).toBe(false);
  });

  test("permite escrita ao Software Engineer primário e envia payloads corretos", async () => {
    const { tools, calls } = await makeHarness({ agent: "software-engineer", writer: true });
    const context = { sessionID: "ses_tool", agent: "software-engineer" };
    const cognition = tools.get("cognition")!;
    const criteria = [{ id: "c1", condition: "testes passam" }];
    const checklist = [{ id: "k1", description: "rodar testes", status: "TODO" }];
    const focus = { current: "plugin" };
    const budget = { maxCycles: 5, maxApplications: 4 };

    const created = await cognition.execute(
      {
        action: "create",
        role: "software-engineer",
        problem: "Implementar E4",
        agentId: "agent_1",
        planID: "plan_1",
        criteria,
        checklist,
        focus,
        budget,
      },
      context,
    );
    expect(String(created.content)).toContain("Missão criada: cms_1");
    expect(calls.find((call) => call.method === "cognitionMission")?.input).toEqual({
      projectID: "prj_tool",
      sessionID: "ses_tool",
      role: "software-engineer",
      problem: "Implementar E4",
      agentId: "agent_1",
      planID: "plan_1",
      criteria,
      checklist,
      focus,
      budget,
    });

    const cycle = await cognition.execute(
      { action: "cycle", missionID: "cms_1", operationID: "op_cycle", actor: "builder", includeRag: true },
      context,
    );
    expect(String(cycle.content)).toContain("Recomendação: CONTINUE");
    expect(String(cycle.content)).toContain("Ciclo 1");
    expect(calls.find((call) => call.method === "cognitionCycle")?.input).toEqual({
      projectID: "prj_tool",
      sessionID: "ses_tool",
      missionID: "cms_1",
      operationID: "op_cycle",
      actor: "builder",
      includeRag: true,
    });

    const envelope = { header: { operation_id: "op_apply", expected_state_version: 2 } };
    const applied = await cognition.execute({ action: "apply", missionID: "cms_1", envelope }, context);
    expect(String(applied.content)).toContain("Envelope UAO aplicado");
    expect(String(applied.content)).toContain("estado v3");
    expect(calls.find((call) => call.method === "cognitionApply")?.input).toEqual({
      projectID: "prj_tool",
      sessionID: "ses_tool",
      missionID: "cms_1",
      operationID: "op_apply",
      expectedStateVersion: 2,
      envelope,
    });

    const serialized = {
      header: { operation_id: "op_apply2", expected_state_version: 2 },
    };
    const appliedFromString = await cognition.execute(
      {
        action: "apply",
        missionID: "cms_1",
        operationID: "op_apply2",
        expectedStateVersion: 2,
        envelope: JSON.stringify(serialized),
      },
      context,
    );
    expect(String(appliedFromString.content)).toContain("Envelope UAO aplicado");
    expect(calls.filter((call) => call.method === "cognitionApply").at(-1)?.input).toEqual({
      projectID: "prj_tool",
      sessionID: "ses_tool",
      missionID: "cms_1",
      operationID: "op_apply2",
      expectedStateVersion: 2,
      envelope: serialized,
    });

    const checkpoint = await cognition.execute(
      {
        action: "checkpoint",
        missionID: "cms_1",
        operationID: "op_cp",
        kind: "GENERIC",
        payload: { nota: "checkpoint" },
        expectedStateVersion: 2,
      },
      context,
    );
    expect(String(checkpoint.content)).toContain("Checkpoint criado: ccp_1");
    expect(calls.find((call) => call.method === "cognitionCheckpoint")?.input).toEqual({
      projectID: "prj_tool",
      sessionID: "ses_tool",
      missionID: "cms_1",
      operationID: "op_cp",
      kind: "GENERIC",
      payload: { nota: "checkpoint" },
      expectedStateVersion: 2,
    });

    const resumed = await cognition.execute(
      { action: "resume", missionID: "cms_1", operationID: "op_resume", checkpointID: "ccp_1" },
      context,
    );
    expect(String(resumed.content)).toContain("Missão retomada: cms_1");
    expect(calls.find((call) => call.method === "cognitionResume")?.input).toEqual({
      projectID: "prj_tool",
      sessionID: "ses_tool",
      missionID: "cms_1",
      operationID: "op_resume",
      checkpointID: "ccp_1",
    });

    const leased = await cognition.execute({ action: "lease", missionID: "cms_1", ttlMs: 30_000 }, context);
    expect(String(leased.content)).toContain("fencing 3");
    expect(calls.find((call) => call.method === "cognitionLease")?.input).toEqual({
      projectID: "prj_tool",
      sessionID: "ses_tool",
      missionID: "cms_1",
      ttlMs: 30_000,
    });

    const released = await cognition.execute({ action: "release", missionID: "cms_1" }, context);
    expect(String(released.content)).toContain("liberado");
    expect(calls.find((call) => call.method === "cognitionRelease")?.input).toEqual({
      projectID: "prj_tool",
      sessionID: "ses_tool",
      missionID: "cms_1",
    });

    const halted = await cognition.execute(
      {
        action: "halt",
        missionID: "cms_1",
        operationID: "op_halt",
        outcome: "SUCCESS",
        reasonCode: "criterios_ok",
        report: { nota: "ok" },
      },
      context,
    );
    expect(String(halted.content)).toContain("outcome=SUCCESS");
    expect(calls.find((call) => call.method === "cognitionHalt")?.input).toEqual({
      projectID: "prj_tool",
      sessionID: "ses_tool",
      missionID: "cms_1",
      operationID: "op_halt",
      outcome: "SUCCESS",
      reasonCode: "criterios_ok",
      report: { nota: "ok" },
    });
  });

  test("ações de leitura chamam os métodos certos com query correta", async () => {
    const { tools, calls } = await makeHarness({ agent: "builder", writer: false });
    const context = { sessionID: "ses_tool", agent: "builder" };
    const cognition = tools.get("cognition")!;

    const events = await cognition.execute(
      { action: "events", missionID: "cms_1", afterSeq: 5, limit: 10 },
      context,
    );
    expect(String(events.content)).toContain("[1] KERNEL.MISSION.CREATED");
    expect(String(events.content)).toContain("cadeia: íntegra");
    expect(calls.find((call) => call.method === "cognitionEvents")?.input).toEqual({
      missionID: "cms_1",
      projectID: "prj_tool",
      afterSeq: 5,
      limit: 10,
    });

    const uca = await cognition.execute(
      { action: "uca", address: "cos://prj_tool/mission/cms_1" },
      context,
    );
    expect(String(uca.content)).toContain("UCA: mission");
    expect(String(uca.content)).toContain("resolvido=sim");
    expect(calls.find((call) => call.method === "cognitionUca")?.input).toBe(
      "cos://prj_tool/mission/cms_1",
    );

    const state = await cognition.execute({ action: "state", missionID: "cms_1" }, context);
    expect(String(state.content)).toContain("Missão: cms_1 (ACTIVE) v2");
    expect(String(state.content)).toContain("Critérios: 1/1 PASS");
    expect(calls.find((call) => call.method === "cognitionState")?.input).toEqual({
      missionID: "cms_1",
      projectID: "prj_tool",
    });
  });

  test("valida entradas simples sem lançar exceção nem chamar o client", async () => {
    const { tools, calls } = await makeHarness({ agent: "software-engineer", writer: true });
    const context = { sessionID: "ses_tool", agent: "software-engineer" };
    const cognition = tools.get("cognition")!;

    const missingCycle = await cognition.execute({ action: "cycle", missionID: "cms_1" }, context);
    expect(String(missingCycle.content)).toContain("Informe o operationID");

    const missingCreate = await cognition.execute({ action: "create" }, context);
    expect(String(missingCreate.content)).toContain("Informe o role");

    const missingState = await cognition.execute({ action: "state" }, context);
    expect(String(missingState.content)).toContain("Informe o missionID");

    const badEnvelope = await cognition.execute(
      { action: "apply", missionID: "cms_1", envelope: "{invalido" },
      context,
    );
    expect(String(badEnvelope.content)).toContain("envelope JSON inválido");

    const missingOutcome = await cognition.execute(
      { action: "halt", missionID: "cms_1", operationID: "op_halt", reasonCode: "x" },
      context,
    );
    expect(String(missingOutcome.content)).toContain("Informe o outcome");

    expect(
      calls.some((call) =>
        [
          "cognitionCycle",
          "cognitionMission",
          "cognitionState",
          "cognitionApply",
          "cognitionHalt",
        ].includes(call.method),
      ),
    ).toBe(false);
  });
});
