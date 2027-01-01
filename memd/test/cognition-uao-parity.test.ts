import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { validateUao as validateShared, type OfficialState } from "../../shared/uao.ts";
import { validateUao as validatePilot } from "../../pilot-h/src/uao.ts";
import type { OfficialState as PilotOfficialState } from "../../pilot-h/src/types.ts";

function makeState(patch?: (state: OfficialState) => void): OfficialState {
  const state: OfficialState = {
    stateVersion: 3,
    missionId: "M-PARITY-1",
    agentId: "A-PROJETO-H",
    role: "Builder",
    problem: "Testar paridade do contrato UAO",
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    phase: "ACTIVE",
    criteria: [
      { id: "C1", condition: "testes passam", mandatory: true, status: "OPEN", evidenceRefs: [] },
      { id: "C2", condition: "observação registrada", mandatory: false, status: "OPEN", evidenceRefs: [] },
    ],
    focus: { current: "inicio" },
    checklist: [{ id: "K1", description: "item", status: "DOING" }],
    evidence: [
      {
        id: "EV0",
        kind: "OBSERVATION",
        claim: "evidência base",
        source: "teste",
        epistemic: "FACT",
      },
    ],
    knowledge: [],
    pending: [],
    blockers: [],
    nextB: null,
    lastResult: null,
    haltOutcome: null,
    haltReport: null,
  };
  patch?.(state);
  return state;
}

function makeEnvelope(state: OfficialState): Record<string, unknown> {
  return {
    header: {
      contract_version: "1.0",
      agent_id: state.agentId,
      mission_id: state.missionId,
      task_id: "T1",
      operation_id: "OP1",
      cycle_id: 1,
      attempt_id: 1,
      prompt_manifest_id: "PM1",
      expected_state_version: state.stateVersion,
    },
    operation_outcome: "MATCH",
    result: { type: "result", schema_version: "1.0", summary: "ok", payload: {} },
    evidence: [
      {
        evidence_id: "EV1",
        type: "OBSERVATION",
        claim: "evidência da operação",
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
          evidence_refs: ["EV1"],
        },
      ],
      limitations: [],
    },
    state_proposal: null,
    memory_candidates: [],
    focus_proposal: null,
    requests: [],
    control: { recommendation: "CONTINUE", reason: "segue", halt: null },
  };
}

function assertParity(input: unknown, state: OfficialState): { ok: boolean } {
  const shared = validateShared(input, state);
  const pilot = validatePilot(input, state as PilotOfficialState);
  expect(shared).toEqual(pilot);
  return { ok: shared.ok };
}

describe("paridade UAO compartilhado x pilot-h", () => {
  test("envelope válido", () => {
    const state = makeState();
    const result = assertParity(makeEnvelope(state), state);
    expect(result.ok).toBe(true);
  });

  test("sem evidência / ref inexistente", () => {
    const state = makeState();
    const envelope = makeEnvelope(state);
    envelope.evidence = [];
    const verification = envelope.verification as { checks: Array<Record<string, unknown>> };
    verification.checks[0] = { ...verification.checks[0], evidence_refs: ["EV-NAO-EXISTE"] };
    const result = assertParity(envelope, state);
    expect(result.ok).toBe(false);
  });

  test("estado obsoleto (expected_state_version divergente)", () => {
    const state = makeState();
    const envelope = makeEnvelope(state);
    (envelope.header as Record<string, unknown>).expected_state_version = state.stateVersion + 1;
    const result = assertParity(envelope, state);
    expect(result.ok).toBe(false);
  });

  test("HALT SUCCESS com critério obrigatório pendente", () => {
    const state = makeState();
    const envelope = makeEnvelope(state);
    envelope.state_proposal = {
      expected_version: state.stateVersion,
      completed: [],
      pending: [],
      blockers: [],
      checklist_updates: [],
    };
    envelope.control = {
      recommendation: "HALT",
      reason: "tentar encerrar",
      halt: {
        proposed_outcome: "SUCCESS",
        reason_code: "DONE",
        satisfied_criteria: [],
        unsatisfied_criteria: [],
        evidence_refs: ["EV1"],
      },
    };
    const result = assertParity(envelope, state);
    expect(result.ok).toBe(false);
  });

  test("campo extra é rejeitado de forma idêntica", () => {
    const state = makeState();
    const envelope = makeEnvelope(state);
    envelope.campo_extra = true;
    const result = assertParity(envelope, state);
    expect(result.ok).toBe(false);
  });

  test("shared/uao.ts é puro (sem fs/rede/pilot-h)", () => {
    const source = readFileSync(resolve(import.meta.dir, "../../shared/uao.ts"), "utf8");
    expect(source).not.toMatch(/from\s+["']node:/);
    expect(source).not.toMatch(/from\s+["'](?:\.\.\/)?pilot-h/);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/\bimport\b[^;]*from\s+["']\.\//);
    expect(source).toContain("export function validateUao(");
  });
});
