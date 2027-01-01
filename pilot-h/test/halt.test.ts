import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyProposal, createInitialState, dataPaths, loadState, propose, saveStateAtomic } from "../src/state.ts";
import type { OfficialState } from "../src/types.ts";
import type { UaoValidationResult } from "../src/uao.ts";
import { validateUao } from "../src/uao.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pilot-h-halt-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeState(patch?: (state: OfficialState) => void): OfficialState {
  const state = createInitialState({
    role: "Builder",
    problem: "Problema de teste do gate de HALT",
    agentId: "A-PROJETO-H",
    missionId: "M-HALT-1",
  });
  if (patch) patch(state);
  return state;
}

function baseEnvelope(state: OfficialState): any {
  return {
    header: {
      contract_version: "1.0",
      agent_id: state.agentId,
      mission_id: state.missionId,
      task_id: state.missionId,
      operation_id: "op-halt-1",
      cycle_id: 1,
      attempt_id: 1,
      prompt_manifest_id: "pm-halt-1",
      expected_state_version: state.stateVersion,
    },
    operation_outcome: "MATCH",
    result: {
      type: "RESULT",
      schema_version: "1.0",
      summary: "resultado da operação",
      payload: { value: 1 },
    },
    evidence: [
      {
        evidence_id: "EV1",
        type: "TEST_RESULT",
        claim: "C1 verificado por teste",
        source: { refs: ["test:halt"] },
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
      recommended_focus: "Foco atual",
      recommended_strategy: "Validar",
      recommended_next_action: "Continuar",
      rationale: "Critério em verificação",
    },
    requests: [],
    control: { recommendation: "CONTINUE", reason: "operação ok", halt: null },
  };
}

function successEnvelope(state: OfficialState): any {
  const env = baseEnvelope(state);
  env.control = {
    recommendation: "HALT",
    reason: "missão concluída",
    halt: {
      proposed_outcome: "SUCCESS",
      reason_code: "ALL_CRITERIA_PASS",
      satisfied_criteria: ["C1"],
      unsatisfied_criteria: [],
      evidence_refs: ["EV1"],
    },
  };
  return env;
}

function hasRule(result: UaoValidationResult, rule: string): boolean {
  return result.errors.some((issue) => issue.rule === rule);
}

describe("E5 — validador UAO (SV01–SV10) e gate de HALT", () => {
  test("caso válido base é aceito e not_checked == SV11..SV14", () => {
    const state = makeState();
    const env = baseEnvelope(state);
    const result = validateUao(env, state);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.not_checked).toEqual(["SV11", "SV12", "SV13", "SV14"]);
    // não deve lançar exceção para entradas malformadas
    expect(validateUao(null, state).ok).toBe(false);
    expect(validateUao("não é json", state).ok).toBe(false);
    expect(validateUao(42, state).ok).toBe(false);
    expect(validateUao([], state).ok).toBe(false);
  });

  test("SV01: MATCH sem result é rejeitado; PARTIAL sem result é aceito", () => {
    const state = makeState();

    const matchNoResult = baseEnvelope(state);
    matchNoResult.result = null;
    const r1 = validateUao(matchNoResult, state);
    expect(r1.ok).toBe(false);
    expect(hasRule(r1, "SV01")).toBe(true);

    const partialNoResult = baseEnvelope(state);
    partialNoResult.operation_outcome = "PARTIAL";
    partialNoResult.result = null;
    const r2 = validateUao(partialNoResult, state);
    expect(r2.ok).toBe(true);

    const matchEmptySummary = baseEnvelope(state);
    matchEmptySummary.result.summary = "   ";
    const r3 = validateUao(matchEmptySummary, state);
    expect(r3.ok).toBe(false);
    expect(hasRule(r3, "SV01")).toBe(true);
  });

  test("SV02: HALT sem halt é rejeitado; CONTINUE com halt não nulo é rejeitado", () => {
    const state = makeState();

    const haltWithoutHalt = baseEnvelope(state);
    haltWithoutHalt.control = { recommendation: "HALT", reason: "fim", halt: null };
    const r1 = validateUao(haltWithoutHalt, state);
    expect(r1.ok).toBe(false);
    expect(hasRule(r1, "SV02")).toBe(true);

    const continueWithHalt = baseEnvelope(state);
    continueWithHalt.control.halt = {
      proposed_outcome: "PARTIAL",
      reason_code: "PARTIAL",
      satisfied_criteria: [],
      unsatisfied_criteria: ["C1"],
      evidence_refs: ["EV1"],
    };
    const r2 = validateUao(continueWithHalt, state);
    expect(r2.ok).toBe(false);
    expect(hasRule(r2, "SV02")).toBe(true);
  });

  test("SV03: REQUEST_MEMORY exige entrada em requests; requests duplicadas (SV07) e tipo inválido são rejeitados", () => {
    const state = makeState();

    const requestNoEntry = baseEnvelope(state);
    requestNoEntry.control = { recommendation: "REQUEST_MEMORY", reason: "faltou contexto", halt: null };
    const r1 = validateUao(requestNoEntry, state);
    expect(r1.ok).toBe(false);
    expect(hasRule(r1, "SV03")).toBe(true);

    const requestWithEntry = baseEnvelope(state);
    requestWithEntry.control = { recommendation: "REQUEST_MEMORY", reason: "faltou contexto", halt: null };
    requestWithEntry.requests = [{ request_id: "R1", type: "REQUEST_MEMORY", purpose: "recuperar contexto" }];
    const r2 = validateUao(requestWithEntry, state);
    expect(r2.ok).toBe(true);

    const duplicateRequests = baseEnvelope(state);
    duplicateRequests.requests = [
      { request_id: "R1", type: "REQUEST_MEMORY" },
      { request_id: "R1", type: "REQUEST_TOOL" },
    ];
    duplicateRequests.control = { recommendation: "REQUEST_MEMORY", reason: "contexto", halt: null };
    const r3 = validateUao(duplicateRequests, state);
    expect(r3.ok).toBe(false);
    expect(hasRule(r3, "SV07")).toBe(true);

    const invalidType = baseEnvelope(state);
    invalidType.requests = [{ request_id: "R1", type: "REQUEST_BOGUS" }];
    const r4 = validateUao(invalidType, state);
    expect(r4.ok).toBe(false);
    expect(hasRule(r4, "SV03")).toBe(true);

    const invalidType2 = baseEnvelope(state);
    invalidType2.requests = [{ request_id: "R1", type: "TOOL_CALL" }];
    const r5 = validateUao(invalidType2, state);
    expect(r5.ok).toBe(false);
    expect(r5.errors.length).toBeGreaterThan(0);
  });

  test("SV04: PASS com NOT_RUN/UNAVAILABLE/INVALID é rejeitado", () => {
    const state = makeState();
    for (const status of ["NOT_RUN", "UNAVAILABLE", "INVALID"]) {
      const env = baseEnvelope(state);
      env.verification.checks[0].execution_status = status;
      const result = validateUao(env, state);
      expect(result.ok).toBe(false);
      expect(hasRule(result, "SV04")).toBe(true);
    }
  });

  test("SV05: PASS sem evidence_refs é rejeitado", () => {
    const state = makeState();
    const env = baseEnvelope(state);
    env.verification.checks[0].evidence_refs = [];
    const result = validateUao(env, state);
    expect(result.ok).toBe(false);
    expect(hasRule(result, "SV05")).toBe(true);
  });

  test("SV06: expected_state_version, state_proposal.expected_version e mission_id/agent_id divergentes são rejeitados", () => {
    const state = makeState();

    const headerVersion = baseEnvelope(state);
    headerVersion.header.expected_state_version = 7;
    const r1 = validateUao(headerVersion, state);
    expect(r1.ok).toBe(false);
    expect(hasRule(r1, "SV06")).toBe(true);

    const proposalVersion = baseEnvelope(state);
    proposalVersion.state_proposal.expected_version = 7;
    const r2 = validateUao(proposalVersion, state);
    expect(r2.ok).toBe(false);
    expect(hasRule(r2, "SV06")).toBe(true);

    const mission = baseEnvelope(state);
    mission.header.mission_id = "M-DIVERGENTE";
    const r3 = validateUao(mission, state);
    expect(r3.ok).toBe(false);
    expect(hasRule(r3, "SV06")).toBe(true);

    const agent = baseEnvelope(state);
    agent.header.agent_id = "A-OUTRO";
    const r4 = validateUao(agent, state);
    expect(r4.ok).toBe(false);
    expect(hasRule(r4, "SV06")).toBe(true);
  });

  test("SV07: evidence_id, check_id e candidate_id duplicados são rejeitados", () => {
    const state = makeState();

    const dupEvidence = baseEnvelope(state);
    dupEvidence.evidence.push({ ...dupEvidence.evidence[0] });
    const r1 = validateUao(dupEvidence, state);
    expect(r1.ok).toBe(false);
    expect(hasRule(r1, "SV07")).toBe(true);

    const dupCheck = baseEnvelope(state);
    dupCheck.verification.checks.push({ ...dupCheck.verification.checks[0] });
    const r2 = validateUao(dupCheck, state);
    expect(r2.ok).toBe(false);
    expect(hasRule(r2, "SV07")).toBe(true);

    const dupCandidate = baseEnvelope(state);
    const candidate = {
      candidate_id: "MC1",
      type: "FACT",
      statement: "fato aprendido",
      epistemic_status: "FACT",
    };
    dupCandidate.memory_candidates = [candidate, { ...candidate }];
    const r3 = validateUao(dupCandidate, state);
    expect(r3.ok).toBe(false);
    expect(hasRule(r3, "SV07")).toBe(true);

    const singleCandidate = baseEnvelope(state);
    singleCandidate.memory_candidates = [candidate];
    expect(validateUao(singleCandidate, state).ok).toBe(true);
  });

  test("SV08: item em completed e pending/blockers é rejeitado", () => {
    const state = makeState();

    const sameItemPending = baseEnvelope(state);
    sameItemPending.state_proposal.completed = ["I1"];
    sameItemPending.state_proposal.pending = ["I1"];
    const r1 = validateUao(sameItemPending, state);
    expect(r1.ok).toBe(false);
    expect(hasRule(r1, "SV08")).toBe(true);

    const sameItemBlocker = baseEnvelope(state);
    sameItemBlocker.state_proposal.completed = ["I2"];
    sameItemBlocker.state_proposal.blockers = ["I2"];
    const r2 = validateUao(sameItemBlocker, state);
    expect(r2.ok).toBe(false);
    expect(hasRule(r2, "SV08")).toBe(true);

    const stateWithPending = makeState((s) => {
      s.pending = ["P1"];
    });
    const completingStatePending = baseEnvelope(stateWithPending);
    completingStatePending.state_proposal.completed = ["P1"];
    completingStatePending.state_proposal.pending = [];
    const r3 = validateUao(completingStatePending, stateWithPending);
    expect(r3.ok).toBe(false);
    expect(hasRule(r3, "SV08")).toBe(true);
  });

  test("SV09: referências inexistentes (evidência, critério, checklist, halt) são rejeitadas", () => {
    const state = makeState((s) => {
      s.checklist = [{ id: "T1", description: "tarefa", status: "TODO" }];
    });

    const badCheckEvidence = baseEnvelope(state);
    badCheckEvidence.verification.checks[0].evidence_refs = ["EVX"];
    const r1 = validateUao(badCheckEvidence, state);
    expect(r1.ok).toBe(false);
    expect(hasRule(r1, "SV09")).toBe(true);

    const badHaltEvidence = baseEnvelope(state);
    badHaltEvidence.control = {
      recommendation: "HALT",
      reason: "parcial",
      halt: {
        proposed_outcome: "PARTIAL",
        reason_code: "PARTIAL",
        satisfied_criteria: [],
        unsatisfied_criteria: ["C1"],
        evidence_refs: ["EVX"],
      },
    };
    const r2 = validateUao(badHaltEvidence, state);
    expect(r2.ok).toBe(false);
    expect(hasRule(r2, "SV09")).toBe(true);

    const badChecklistEvidence = baseEnvelope(state);
    badChecklistEvidence.state_proposal.checklist_updates = [
      { item_id: "T1", proposed_status: "DONE", evidence_refs: ["EVX"] },
    ];
    const r3 = validateUao(badChecklistEvidence, state);
    expect(r3.ok).toBe(false);
    expect(hasRule(r3, "SV09")).toBe(true);

    const unknownCriterion = baseEnvelope(state);
    unknownCriterion.verification.checks[0].criterion_id = "C9";
    const r4 = validateUao(unknownCriterion, state);
    expect(r4.ok).toBe(false);
    expect(hasRule(r4, "SV09")).toBe(true);

    const unknownChecklistItem = baseEnvelope(state);
    unknownChecklistItem.state_proposal.checklist_updates = [{ item_id: "NOPE", proposed_status: "DONE" }];
    const r5 = validateUao(unknownChecklistItem, state);
    expect(r5.ok).toBe(false);
    expect(hasRule(r5, "SV09")).toBe(true);

    const unknownHaltCriterion = baseEnvelope(state);
    unknownHaltCriterion.control = {
      recommendation: "HALT",
      reason: "parcial",
      halt: {
        proposed_outcome: "PARTIAL",
        reason_code: "PARTIAL",
        satisfied_criteria: ["C9"],
        unsatisfied_criteria: [],
        evidence_refs: ["EV1"],
      },
    };
    const r6 = validateUao(unknownHaltCriterion, state);
    expect(r6.ok).toBe(false);
    expect(hasRule(r6, "SV09")).toBe(true);
  });

  test("SV10/Caso 5: HALT SUCCESS exige critério obrigatório com PASS/EXECUTED + evidência válida", () => {
    const state = makeState();

    // C1 OPEN/sem check PASS
    const noCheck = successEnvelope(state);
    noCheck.verification.checks = [];
    const r1 = validateUao(noCheck, state);
    expect(r1.ok).toBe(false);
    expect(hasRule(r1, "SV10")).toBe(true);

    // check PASS porém NOT_RUN
    const notRun = successEnvelope(state);
    notRun.verification.checks[0].execution_status = "NOT_RUN";
    const r2 = validateUao(notRun, state);
    expect(r2.ok).toBe(false);
    expect(hasRule(r2, "SV04")).toBe(true);
    expect(hasRule(r2, "SV10")).toBe(true);

    // caso válido
    const valid = successEnvelope(state);
    const r3 = validateUao(valid, state);
    expect(r3.ok).toBe(true);
    expect(r3.errors).toEqual([]);

    // satisfeito mas com evidência inexistente
    const badEv = successEnvelope(state);
    badEv.control.halt.evidence_refs = ["EVX"];
    const r4 = validateUao(badEv, state);
    expect(r4.ok).toBe(false);
    expect(hasRule(r4, "SV09")).toBe(true);
  });

  test("SV10: HALT SUCCESS com pending/blockers no state_proposal é rejeitado", () => {
    const state = makeState();

    const withPending = successEnvelope(state);
    withPending.state_proposal.pending = ["p1"];
    const r1 = validateUao(withPending, state);
    expect(r1.ok).toBe(false);
    expect(hasRule(r1, "SV10")).toBe(true);

    const withBlockers = successEnvelope(state);
    withBlockers.state_proposal.blockers = ["b1"];
    const r2 = validateUao(withBlockers, state);
    expect(r2.ok).toBe(false);
    expect(hasRule(r2, "SV10")).toBe(true);
  });

  test("SV10: state.pending não vazio — proposta limpando aceita, mantendo ou ausente rejeita", () => {
    const state = makeState((s) => {
      s.pending = ["pend-1"];
    });

    // state_proposal.pending [] limpa explicitamente → aceito
    const clearing = successEnvelope(state);
    clearing.state_proposal.pending = [];
    const r1 = validateUao(clearing, state);
    expect(r1.ok).toBe(true);

    // state_proposal mantendo pending → rejeitado
    const keeping = successEnvelope(state);
    keeping.state_proposal.pending = ["pend-1"];
    const r2 = validateUao(keeping, state);
    expect(r2.ok).toBe(false);
    expect(hasRule(r2, "SV10")).toBe(true);

    // state_proposal ausente → rejeitado (SUCCESS exige state_proposal)
    const absent = successEnvelope(state);
    absent.state_proposal = null;
    const r3 = validateUao(absent, state);
    expect(r3.ok).toBe(false);
    expect(hasRule(r3, "SV10")).toBe(true);
  });

  test("SV10: HALT SUCCESS com satisfied_criteria omitindo C1, evidence_refs vazio ou deliverable incompleto é rejeitado", () => {
    const state = makeState();

    const omit = successEnvelope(state);
    omit.control.halt.satisfied_criteria = [];
    const r1 = validateUao(omit, state);
    expect(r1.ok).toBe(false);
    expect(hasRule(r1, "SV10")).toBe(true);

    const emptyRefs = successEnvelope(state);
    emptyRefs.control.halt.evidence_refs = [];
    const r2 = validateUao(emptyRefs, state);
    expect(r2.ok).toBe(false);
    expect(hasRule(r2, "SV10")).toBe(true);

    const incomplete = successEnvelope(state);
    incomplete.control.halt.incomplete_deliverables = ["D1"];
    const r3 = validateUao(incomplete, state);
    expect(r3.ok).toBe(false);
    expect(hasRule(r3, "SV10")).toBe(true);

    const unresolved = successEnvelope(state);
    unresolved.control.halt.unresolved_dependencies = ["DEP1"];
    const r4 = validateUao(unresolved, state);
    expect(r4.ok).toBe(false);
    expect(hasRule(r4, "SV10")).toBe(true);

    const unsat = successEnvelope(state);
    unsat.control.halt.unsatisfied_criteria = ["C1"];
    const r5 = validateUao(unsat, state);
    expect(r5.ok).toBe(false);
    expect(hasRule(r5, "SV10")).toBe(true);
  });

  test("SV10: HALT PARTIAL/BLOCKED com pendências/unsatisfied são aceitos; satisfied ∩ unsatisfied é rejeitado", () => {
    const state = makeState();

    const partial = baseEnvelope(state);
    partial.control = {
      recommendation: "HALT",
      reason: "parcial",
      halt: {
        proposed_outcome: "PARTIAL",
        reason_code: "PARTIAL",
        satisfied_criteria: [],
        unsatisfied_criteria: ["C1"],
        evidence_refs: ["EV1"],
      },
    };
    partial.state_proposal.pending = ["p1"];
    partial.state_proposal.blockers = ["b1"];
    const r1 = validateUao(partial, state);
    expect(r1.ok).toBe(true);

    const blocked = baseEnvelope(state);
    blocked.control = {
      recommendation: "HALT",
      reason: "bloqueado",
      halt: {
        proposed_outcome: "BLOCKED",
        reason_code: "BLOCKED",
        satisfied_criteria: [],
        unsatisfied_criteria: ["C1"],
        evidence_refs: ["EV1"],
      },
    };
    blocked.state_proposal.pending = ["p1"];
    const r2 = validateUao(blocked, state);
    expect(r2.ok).toBe(true);

    const overlap = baseEnvelope(state);
    overlap.control = {
      recommendation: "HALT",
      reason: "parcial",
      halt: {
        proposed_outcome: "PARTIAL",
        reason_code: "PARTIAL",
        satisfied_criteria: ["C1"],
        unsatisfied_criteria: ["C1"],
        evidence_refs: ["EV1"],
      },
    };
    const r3 = validateUao(overlap, state);
    expect(r3.ok).toBe(false);
    expect(hasRule(r3, "SV10")).toBe(true);
  });

  test("envelope com campo extra no topo é rejeitado estruturalmente", () => {
    const state = makeState();
    const env = baseEnvelope(state);
    env.grant_admin_permission = true;
    const result = validateUao(env, state);
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.some((issue) => issue.code === "E001")).toBe(true);
    expect(result.not_checked).toEqual(["SV11", "SV12", "SV13", "SV14"]);
  });

  test("integração applyProposal: HALT SUCCESS inválido rejeita sem alterar; SUCCESS válido → DONE; PARTIAL → HALTED", () => {
    // SUCCESS inválido
    const dir1 = makeTempDir();
    const state1 = makeState();
    saveStateAtomic(dir1, state1);
    const before1 = readFileSync(dataPaths(dir1).current);
    const invalidSuccess = successEnvelope(state1);
    invalidSuccess.verification.checks = [];
    const recInvalid = propose(dir1, invalidSuccess);
    expect(recInvalid.validation.ok).toBe(false);
    const resInvalid = applyProposal(dir1, recInvalid.proposalId);
    expect(resInvalid.ok).toBe(false);
    expect(resInvalid.errors.some((issue) => issue.rule === "SV10")).toBe(true);
    expect(readFileSync(dataPaths(dir1).current).equals(before1)).toBe(true);
    expect(loadState(dir1)!.phase).toBe("ACTIVE");
    expect(loadState(dir1)!.stateVersion).toBe(0);

    // SUCCESS válido
    const dir2 = makeTempDir();
    const state2 = makeState();
    saveStateAtomic(dir2, state2);
    const validSuccess = successEnvelope(state2);
    const recValid = propose(dir2, validSuccess);
    expect(recValid.validation.ok).toBe(true);
    const resValid = applyProposal(dir2, recValid.proposalId);
    expect(resValid.ok).toBe(true);
    expect(resValid.stateVersion).toBe(1);
    const afterSuccess = loadState(dir2)!;
    expect(afterSuccess.phase).toBe("DONE");
    expect(afterSuccess.haltOutcome).toBe("SUCCESS");
    expect(afterSuccess.haltReport).not.toBeNull();
    expect((afterSuccess.haltReport as Record<string, unknown>).proposed_outcome).toBe("SUCCESS");
    expect(afterSuccess.criteria[0]!.status).toBe("PASS");

    // PARTIAL válido → HALTED
    const dir3 = makeTempDir();
    const state3 = makeState();
    saveStateAtomic(dir3, state3);
    const partial = baseEnvelope(state3);
    partial.control = {
      recommendation: "HALT",
      reason: "parcial",
      halt: {
        proposed_outcome: "PARTIAL",
        reason_code: "PARTIAL",
        satisfied_criteria: [],
        unsatisfied_criteria: ["C1"],
        evidence_refs: ["EV1"],
      },
    };
    partial.state_proposal.pending = ["p1"];
    partial.state_proposal.blockers = [];
    const recPartial = propose(dir3, partial);
    expect(recPartial.validation.ok).toBe(true);
    const resPartial = applyProposal(dir3, recPartial.proposalId);
    expect(resPartial.ok).toBe(true);
    const afterPartial = loadState(dir3)!;
    expect(afterPartial.phase).toBe("HALTED");
    expect(afterPartial.haltOutcome).toBe("PARTIAL");
    expect(afterPartial.stateVersion).toBe(1);
    expect(afterPartial.pending).toEqual(["p1"]);
  });
});
