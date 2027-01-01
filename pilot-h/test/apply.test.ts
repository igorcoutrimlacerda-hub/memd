import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyProposal,
  createInitialState,
  dataPaths,
  loadProposal,
  loadState,
  propose,
  resumeFromCheckpoint,
  saveStateAtomic,
} from "../src/state.ts";
import type { OfficialState } from "../src/types.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pilot-h-apply-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function readHistory(dir: string): Array<Record<string, unknown>> {
  const { history } = dataPaths(dir);
  if (!existsSync(history)) return [];
  return readFileSync(history, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function makeEnvelope(state: OfficialState, operationId = "op-apply-1"): any {
  return {
    header: {
      contract_version: "1.0",
      agent_id: state.agentId,
      mission_id: state.missionId,
      task_id: state.missionId,
      operation_id: operationId,
      cycle_id: 1,
      attempt_id: 1,
      prompt_manifest_id: "pm-apply-1",
      expected_state_version: state.stateVersion,
    },
    operation_outcome: "MATCH",
    result: {
      type: "RESULT",
      schema_version: "1.0",
      summary: "operação concluída",
      payload: { ok: true },
    },
    evidence: [
      {
        evidence_id: "EV1",
        type: "TEST_RESULT",
        claim: "bun test passou",
        source: { refs: ["test:apply"] },
        epistemic_status: "FACT",
      },
    ],
    verification: {
      checks: [
        {
          check_id: "CHK1",
          criterion_id: "C1",
          method: "bun test",
          execution_status: "EXECUTED",
          result: "PASS",
          evidence_refs: ["EV1"],
        },
      ],
      limitations: [],
    },
    state_proposal: {
      expected_version: state.stateVersion,
      completed: [],
      pending: [],
      blockers: [],
      checklist_updates: [],
    },
    memory_candidates: [],
    focus_proposal: {
      recommended_focus: "Foco inicial",
      recommended_strategy: "Validar",
      recommended_next_action: "Aplicar",
      rationale: "Critério C1 verificado",
    },
    requests: [],
    control: { recommendation: "CONTINUE", reason: "tudo ok", halt: null },
  };
}

function setup(extra?: (state: OfficialState) => void): { dir: string; state: OfficialState } {
  const dir = makeTempDir();
  const state = createInitialState({
    role: "Builder",
    problem: "Implementar piloto H",
    agentId: "A-PROJETO-H",
    missionId: "M-APPLY-1",
  });
  if (extra) extra(state);
  saveStateAtomic(dir, state);
  return { dir, state };
}

describe("E4 — store de estado oficial, propostas, apply e checkpoint", () => {
  test("1. createInitialState exige role/problem e cria v0 com C1 obrigatório OPEN", () => {
    expect(() => createInitialState({ role: "   ", problem: "problema" })).toThrow();
    expect(() => createInitialState({ role: "Builder", problem: "  " })).toThrow();

    const state = createInitialState({
      role: "Builder",
      problem: "Resolver o piloto",
      agentId: "A-PROJETO-H",
      missionId: "M-1",
    });
    expect(state.stateVersion).toBe(0);
    expect(state.agentId).toBe("A-PROJETO-H");
    expect(state.missionId).toBe("M-1");
    expect(state.phase).toBe("ACTIVE");
    expect(state.criteria).toHaveLength(1);
    expect(state.criteria[0]).toMatchObject({
      id: "C1",
      mandatory: true,
      status: "OPEN",
      evidenceRefs: [],
    });
    expect(state.focus.current).toBe("");
    expect(state.checklist).toEqual([]);
    expect(state.evidence).toEqual([]);
    expect(state.knowledge).toEqual([]);
    expect(state.pending).toEqual([]);
    expect(state.nextB).toBeNull();
    expect(state.lastResult).toBeNull();
    expect(state.haltOutcome).toBeNull();
    expect(state.haltReport).toBeNull();

    const defaults = createInitialState({ role: "Builder", problem: "Problema" });
    expect(defaults.agentId).toBe("A-PROJETO-H");
    expect(defaults.missionId.startsWith("M-")).toBe(true);
  });

  test("2. propose não altera current.json e grava proposta com relatório de validação", () => {
    const { dir, state } = setup();
    const before = readFileSync(dataPaths(dir).current);
    const env = makeEnvelope(state);
    const record = propose(dir, env);

    expect(readFileSync(dataPaths(dir).current).equals(before)).toBe(true);
    expect(existsSync(record.path)).toBe(true);
    expect(record.validation.ok).toBe(true);
    expect(record.validation.errors).toEqual([]);
    expect(record.validation.not_checked).toEqual(["SV11", "SV12", "SV13", "SV14"]);

    const loaded = loadProposal(dir, record.proposalId);
    expect(loaded).not.toBeNull();
    expect(loaded?.validation.ok).toBe(true);
    expect(loaded?.envelope).toEqual(env);

    const stored = JSON.parse(readFileSync(record.path, "utf8")) as Record<string, unknown>;
    expect(stored.proposalId).toBe(record.proposalId);
    expect(stored.validation).toBeDefined();

    const history = readHistory(dir);
    expect(history.some((event) => event.type === "proposal.stored" && event.valid === true)).toBe(true);
  });

  test("3. apply válido incrementa versão, marca C1 PASS, anexa evidência, atualiza foco e checklist, preserva missão", () => {
    const { dir, state } = setup((s) => {
      s.checklist = [{ id: "T1", description: "tarefa 1", status: "TODO" }];
    });
    const env = makeEnvelope(state);
    env.state_proposal.checklist_updates = [
      { item_id: "T1", proposed_status: "DOING", evidence_refs: ["EV1"] },
    ];
    env.state_proposal.completed = ["T1"];
    env.focus_proposal.recommended_focus = "Novo foco";
    env.focus_proposal.rationale = "Nova razão";
    state.focus.deferred = ["adiado-1"];
    saveStateAtomic(dir, state);

    const record = propose(dir, env);
    expect(record.validation.ok).toBe(true);

    const result = applyProposal(dir, record.proposalId);
    expect(result.ok).toBe(true);
    expect(result.stateVersion).toBe(1);
    expect(result.errors).toEqual([]);
    expect(result.proposalId).toBe(record.proposalId);

    const persisted = loadState(dir);
    expect(persisted).not.toBeNull();
    expect(persisted!.stateVersion).toBe(1);
    expect(persisted!.criteria[0]!.status).toBe("PASS");
    expect(persisted!.criteria[0]!.evidenceRefs).toContain("EV1");
    expect(persisted!.evidence).toHaveLength(1);
    expect(persisted!.evidence[0]).toMatchObject({
      id: "EV1",
      kind: "TEST_RESULT",
      claim: "bun test passou",
      epistemic: "FACT",
    });
    expect(persisted!.focus.current).toBe("Novo foco");
    expect(persisted!.focus.rationale).toBe("Nova razão");
    expect(persisted!.focus.deferred).toEqual(["adiado-1"]);
    expect(persisted!.checklist.find((item) => item.id === "T1")?.status).toBe("DONE");
    expect(persisted!.lastResult).toBe("operação concluída");

    // missão e identidade imutáveis
    expect(persisted!.role).toBe(state.role);
    expect(persisted!.problem).toBe(state.problem);
    expect(persisted!.missionId).toBe(state.missionId);
    expect(persisted!.agentId).toBe(state.agentId);
    expect(persisted!.createdAt).toBe(state.createdAt);

    const history = readHistory(dir);
    const committed = history.filter(
      (event) => event.type === "apply.committed" && event.proposalId === record.proposalId,
    );
    expect(committed).toHaveLength(1);
    expect(committed[0]!.stateVersion).toBe(1);
  });

  test("4. reaplicar a mesma proposta é rejeitado por SV06 e mantém current.json byte-idêntico", () => {
    const { dir, state } = setup();
    const env = makeEnvelope(state);
    const record = propose(dir, env);
    const first = applyProposal(dir, record.proposalId);
    expect(first.ok).toBe(true);
    expect(first.stateVersion).toBe(1);

    const before = readFileSync(dataPaths(dir).current);
    const second = applyProposal(dir, record.proposalId);
    expect(second.ok).toBe(false);
    expect(second.errors.some((issue) => issue.rule === "SV06")).toBe(true);
    expect(second.stateVersion).toBe(1);
    expect(readFileSync(dataPaths(dir).current).equals(before)).toBe(true);

    const history = readHistory(dir);
    const rejected = history.filter(
      (event) => event.type === "apply.rejected" && event.proposalId === record.proposalId,
    );
    expect(rejected.length).toBeGreaterThanOrEqual(1);
    expect(rejected[rejected.length - 1]!.stateVersion).toBe(1);
  });

  test("5. proposta com expected_state_version antigo após avanço de versão é rejeitada e estado fica intacto", () => {
    const { dir, state } = setup();
    const env1 = makeEnvelope(state, "op-apply-a");
    const rec1 = propose(dir, env1);
    const applied = applyProposal(dir, rec1.proposalId);
    expect(applied.ok).toBe(true);
    expect(applied.stateVersion).toBe(1);

    const before = readFileSync(dataPaths(dir).current);
    const staleEnv = makeEnvelope(state, "op-apply-stale");
    staleEnv.evidence = [
      {
        evidence_id: "EV2",
        type: "OBSERVATION",
        claim: "evidência de proposta antiga",
        source: "manual",
        epistemic_status: "FACT",
      },
    ];
    staleEnv.verification.checks[0].evidence_refs = ["EV2"];
    const staleRec = propose(dir, staleEnv);
    expect(staleRec.validation.ok).toBe(false);
    expect(staleRec.validation.errors.some((issue) => issue.rule === "SV06")).toBe(true);

    const rejected = applyProposal(dir, staleRec.proposalId);
    expect(rejected.ok).toBe(false);
    expect(rejected.errors.some((issue) => issue.rule === "SV06")).toBe(true);
    expect(readFileSync(dataPaths(dir).current).equals(before)).toBe(true);
    expect(loadState(dir)!.stateVersion).toBe(1);
  });

  test("6. envelopes inválidos (campo extra, sem control, JSON malformado) são rejeitados sem alterar current.json", () => {
    const { dir, state } = setup();
    const before = readFileSync(dataPaths(dir).current);

    // (a) campo extra no topo
    const withExtra = makeEnvelope(state, "op-extra");
    withExtra.grant_admin_permission = true;
    const recExtra = propose(dir, withExtra);
    expect(recExtra.validation.ok).toBe(false);
    const resExtra = applyProposal(dir, recExtra.proposalId);
    expect(resExtra.ok).toBe(false);
    expect(resExtra.errors.length).toBeGreaterThan(0);
    expect(readFileSync(dataPaths(dir).current).equals(before)).toBe(true);

    // (b) falta control
    const missingControl = makeEnvelope(state, "op-no-control");
    delete missingControl.control;
    const recNoControl = propose(dir, missingControl);
    expect(recNoControl.validation.ok).toBe(false);
    const resNoControl = applyProposal(dir, recNoControl.proposalId);
    expect(resNoControl.ok).toBe(false);
    expect(resNoControl.errors.length).toBeGreaterThan(0);
    expect(readFileSync(dataPaths(dir).current).equals(before)).toBe(true);

    // (c) JSON malformado
    const recMalformed = propose(dir, "{ isto não é json");
    expect(recMalformed.validation.ok).toBe(false);
    expect(recMalformed.validation.errors[0]!.code).toBe("E001");
    const resMalformed = applyProposal(dir, recMalformed.proposalId);
    expect(resMalformed.ok).toBe(false);
    expect(resMalformed.errors.length).toBeGreaterThan(0);
    expect(readFileSync(dataPaths(dir).current).equals(before)).toBe(true);

    // (d) JSON malformado por string que parece JSON mas está inválido
    const recMalformed2 = propose(dir, "{\"header\": ");
    const resMalformed2 = applyProposal(dir, recMalformed2.proposalId);
    expect(resMalformed2.ok).toBe(false);
    expect(readFileSync(dataPaths(dir).current).equals(before)).toBe(true);
  });

  test("7. criterion_id, checklist_updates.item_id e evidence_refs desconhecidos são rejeitados (SV09)", () => {
    const { dir, state } = setup((s) => {
      s.checklist = [{ id: "T1", description: "tarefa", status: "TODO" }];
    });
    const before = readFileSync(dataPaths(dir).current);

    // criterion_id desconhecido
    const badCriterion = makeEnvelope(state, "op-bad-criterion");
    badCriterion.verification.checks[0].criterion_id = "C9";
    const recCriterion = propose(dir, badCriterion);
    expect(recCriterion.validation.ok).toBe(false);
    expect(recCriterion.validation.errors.some((issue) => issue.rule === "SV09")).toBe(true);
    const resCriterion = applyProposal(dir, recCriterion.proposalId);
    expect(resCriterion.ok).toBe(false);
    expect(resCriterion.errors.some((issue) => issue.rule === "SV09")).toBe(true);
    expect(readFileSync(dataPaths(dir).current).equals(before)).toBe(true);

    // checklist_updates.item_id desconhecido
    const badChecklist = makeEnvelope(state, "op-bad-checklist");
    badChecklist.state_proposal.checklist_updates = [{ item_id: "NOPE", proposed_status: "DONE" }];
    const recChecklist = propose(dir, badChecklist);
    expect(recChecklist.validation.ok).toBe(false);
    expect(recChecklist.validation.errors.some((issue) => issue.rule === "SV09")).toBe(true);
    const resChecklist = applyProposal(dir, recChecklist.proposalId);
    expect(resChecklist.ok).toBe(false);
    expect(resChecklist.errors.some((issue) => issue.rule === "SV09")).toBe(true);
    expect(readFileSync(dataPaths(dir).current).equals(before)).toBe(true);

    // evidence_ref inexistente
    const badEvidenceRef = makeEnvelope(state, "op-bad-evref");
    badEvidenceRef.verification.checks[0].evidence_refs = ["EVX"];
    const recEvRef = propose(dir, badEvidenceRef);
    expect(recEvRef.validation.ok).toBe(false);
    expect(recEvRef.validation.errors.some((issue) => issue.rule === "SV09")).toBe(true);
    const resEvRef = applyProposal(dir, recEvRef.proposalId);
    expect(resEvRef.ok).toBe(false);
    expect(resEvRef.errors.some((issue) => issue.rule === "SV09")).toBe(true);
    expect(readFileSync(dataPaths(dir).current).equals(before)).toBe(true);
  });

  test("8. header.mission_id divergente é rejeitado e estado fica intacto", () => {
    const { dir, state } = setup();
    const before = readFileSync(dataPaths(dir).current);
    const env = makeEnvelope(state, "op-bad-mission");
    env.header.mission_id = "M-OUTRA-MISSAO";
    const rec = propose(dir, env);
    expect(rec.validation.ok).toBe(false);
    expect(rec.validation.errors.some((issue) => issue.rule === "SV06")).toBe(true);
    const res = applyProposal(dir, rec.proposalId);
    expect(res.ok).toBe(false);
    expect(res.errors.some((issue) => issue.rule === "SV06")).toBe(true);
    expect(readFileSync(dataPaths(dir).current).equals(before)).toBe(true);
    expect(loadState(dir)!.missionId).toBe(state.missionId);
  });

  test("9. tentativa de alterar missão via campo extra em state_proposal é rejeitada por schema estrito", () => {
    const { dir, state } = setup();
    const before = readFileSync(dataPaths(dir).current);
    const env = makeEnvelope(state, "op-extra-sp");
    env.state_proposal.role = "admin";
    const rec = propose(dir, env);
    expect(rec.validation.ok).toBe(false);
    expect(rec.validation.errors.length).toBeGreaterThan(0);
    const res = applyProposal(dir, rec.proposalId);
    expect(res.ok).toBe(false);
    expect(res.errors.length).toBeGreaterThan(0);
    expect(readFileSync(dataPaths(dir).current).equals(before)).toBe(true);
    expect(loadState(dir)!.role).toBe("Builder");
  });

  test("10. dois applies válidos consecutivos (v0→v1→v2) e resumeFromCheckpoint devolve v2 sem alterar", () => {
    const { dir, state } = setup();
    const env1 = makeEnvelope(state, "op-seq-1");
    const rec1 = propose(dir, env1);
    const res1 = applyProposal(dir, rec1.proposalId);
    expect(res1.ok).toBe(true);
    expect(res1.stateVersion).toBe(1);

    const stateV1 = loadState(dir)!;
    const env2 = makeEnvelope(stateV1, "op-seq-2");
    env2.evidence = [
      {
        evidence_id: "EV2",
        type: "TEST_RESULT",
        claim: "segundo teste passou",
        source: "bun test apply.test.ts",
        epistemic_status: "FACT",
      },
    ];
    env2.verification.checks = [
      {
        check_id: "CHK2",
        criterion_id: "C1",
        method: "bun test",
        execution_status: "EXECUTED",
        result: "PASS",
        evidence_refs: ["EV2"],
      },
    ];
    env2.result.summary = "segunda operação";
    const rec2 = propose(dir, env2);
    expect(rec2.validation.ok).toBe(true);
    const res2 = applyProposal(dir, rec2.proposalId);
    expect(res2.ok).toBe(true);
    expect(res2.stateVersion).toBe(2);

    const before = readFileSync(dataPaths(dir).current);
    const resumed = resumeFromCheckpoint(dir);
    expect(resumed.ok).toBe(true);
    expect(resumed.state?.stateVersion).toBe(2);
    expect(resumed.state?.evidence.map((ev) => ev.id).sort()).toEqual(["EV1", "EV2"]);
    expect(resumed.state?.criteria[0]?.status).toBe("PASS");
    expect(readFileSync(dataPaths(dir).current).equals(before)).toBe(true);

    const history = readHistory(dir);
    expect(history.filter((event) => event.type === "apply.committed")).toHaveLength(2);
  });

  test("bônus: opts.nextB atualiza nextB (incluindo null) e resumeFromCheckpoint falha sem estado", () => {
    const dir = makeTempDir();
    // resume sem estado
    const noState = resumeFromCheckpoint(dir);
    expect(noState.ok).toBe(false);
    expect(noState.error).toBeTruthy();

    const state = createInitialState({ role: "Builder", problem: "Problema", missionId: "M-NEXTB" });
    saveStateAtomic(dir, state);
    const env = makeEnvelope(state, "op-nextb");
    const rec = propose(dir, env);
    const res = applyProposal(dir, rec.proposalId, {
      nextB: {
        description: "próximo passo",
        expectedResult: "resultado",
        verificationMethod: "teste",
      },
    });
    expect(res.ok).toBe(true);
    expect(loadState(dir)!.nextB?.description).toBe("próximo passo");
  });
});
