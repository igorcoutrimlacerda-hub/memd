import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db.ts";
import {
  CognitionError,
  DEFAULT_MAX_APPLICATIONS,
  DEFAULT_MAX_CYCLES,
  type CognitionErrorCode,
  type CognitiveCriterion,
} from "../src/cognition/types.ts";
import {
  canonicalJson,
  listCognitiveEvents,
  verifyCognitiveEventChain,
} from "../src/cognition/events.ts";
import {
  acquireCognitiveLease,
  assertMissionMutable,
  assertStateVersion,
  bumpStateVersion,
  consumeCognitiveBudget,
  createCognitiveCheckpoint,
  createCognitiveMission,
  getCognitiveBudget,
  getCognitiveCheckpoint,
  getCognitiveMission,
  haltCognitiveMission,
  initCognitiveBudget,
  releaseCognitiveLease,
  runIdempotentOperation,
  updateCognitiveMissionState,
  verifyCognitiveLease,
} from "../src/cognition/kernel.ts";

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
    if (store) store.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function expectCognitionError(fn: () => unknown, code: CognitionErrorCode): CognitionError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(CognitionError);
    const cognitionError = error as CognitionError;
    expect(cognitionError.code).toBe(code);
    expect(typeof cognitionError.status).toBe("number");
    return cognitionError;
  }
  throw new Error(`esperava CognitionError(${code}), mas nada foi lançado`);
}

function defaultCriteria(): CognitiveCriterion[] {
  return [
    { id: "C1", condition: "testes passam", mandatory: true, status: "OPEN", evidenceRefs: [] },
    { id: "C2", condition: "observação registrada", mandatory: false, status: "OPEN", evidenceRefs: [] },
  ];
}

describe("schema cognitivo aditivo", () => {
  test("Store(':memory:') cria todas as tabelas cognitivas sem remover as existentes", () => {
    const store = openStore();
    const names = new Set(
      store.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => row.name),
    );
    for (const table of [
      "cognitive_missions",
      "cognitive_cycles",
      "cognitive_events",
      "cognitive_operations",
      "cognitive_leases",
      "cognitive_checkpoints",
      "cognitive_budgets",
    ]) {
      expect(names.has(table)).toBe(true);
    }
    // Tabelas canônicas continuam presentes (schema apenas aditivo).
    for (const table of ["plans", "notes", "slots", "ledger_events", "attention_states"]) {
      expect(names.has(table)).toBe(true);
    }
  });

  test("abre também em arquivo temporário (mkdtemp) e persiste schema", () => {
    const dir = mkdtempSync(join(tmpdir(), "memd-cognition-"));
    tempDirs.push(dir);
    const path = join(dir, "cognition.db");
    const first = new Store(path);
    createCognitiveMission(first, { id: "M-FILE", projectID: "prj_file", role: "Builder" });
    first.close();
    const second = new Store(path);
    stores.push(second);
    expect(getCognitiveMission(second, "M-FILE")?.state).toBe("ACTIVE");
  });
});

describe("lease / fencing", () => {
  test("lease exclusivo: outra sessão recebe holder; renovação e takeover incrementam fencing token", () => {
    const store = openStore();
    const acquired = acquireCognitiveLease(store, {
      projectID: "prj_1",
      resourceID: "mission:M1",
      sessionID: "sess-a",
      ttlMs: 1000,
      nowMs: 1000,
    });
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) throw new Error("lease deveria ter sido adquirido");
    const token1 = acquired.lease.fencing_token;
    expect(token1).toBe(1);

    // Outra sessão com lease ativo não pode adquirir.
    const contested = acquireCognitiveLease(store, {
      projectID: "prj_1",
      resourceID: "mission:M1",
      sessionID: "sess-b",
      ttlMs: 1000,
      nowMs: 1500,
    });
    expect(contested.ok).toBe(false);
    if (contested.ok) throw new Error("lease não deveria ser concedido");
    expect(contested.error).toBe("lease_held_by_other_session");
    expect(contested.holder.owner_session_id).toBe("sess-a");

    // Renovação pela mesma sessão incrementa o token.
    const renewed = acquireCognitiveLease(store, {
      projectID: "prj_1",
      resourceID: "mission:M1",
      sessionID: "sess-a",
      ttlMs: 1000,
      nowMs: 1600,
    });
    expect(renewed.ok).toBe(true);
    if (!renewed.ok) throw new Error("renovação deveria funcionar");
    const token2 = renewed.lease.fencing_token;
    expect(token2).toBeGreaterThan(token1);

    // Token antigo não valida mais.
    expectCognitionError(
      () =>
        verifyCognitiveLease(store, {
          resourceID: "mission:M1",
          projectID: "prj_1",
          sessionID: "sess-a",
          fencingToken: token1,
          nowMs: 1700,
        }),
      "lease_fenced",
    );
    const valid = verifyCognitiveLease(store, {
      resourceID: "mission:M1",
      projectID: "prj_1",
      sessionID: "sess-a",
      fencingToken: token2,
      nowMs: 1700,
    });
    expect(valid.fencing_token).toBe(token2);

    // Expirado: outra sessão pode fazer takeover; token incrementa.
    const takeover = acquireCognitiveLease(store, {
      projectID: "prj_1",
      resourceID: "mission:M1",
      sessionID: "sess-b",
      ttlMs: 1000,
      nowMs: 2600,
    });
    expect(takeover.ok).toBe(true);
    if (!takeover.ok) throw new Error("takeover após expiração deveria funcionar");
    expect(takeover.lease.fencing_token).toBeGreaterThan(token2);
    expect(takeover.lease.owner_session_id).toBe("sess-b");

    // Lease expirado não valida.
    expectCognitionError(
      () =>
        verifyCognitiveLease(store, {
          resourceID: "mission:M1",
          projectID: "prj_1",
          sessionID: "sess-b",
          nowMs: 3700,
        }),
      "lease_fenced",
    );

    // Release permite nova aquisição com token maior.
    const released = releaseCognitiveLease(store, {
      resourceID: "mission:M1",
      projectID: "prj_1",
      sessionID: "sess-b",
      fencingToken: takeover.lease.fencing_token,
    });
    expect(released).toBe(true);
    const afterRelease = acquireCognitiveLease(store, {
      projectID: "prj_1",
      resourceID: "mission:M1",
      sessionID: "sess-a",
      ttlMs: 1000,
      nowMs: 4000,
    });
    expect(afterRelease.ok).toBe(true);
    if (afterRelease.ok) {
      expect(afterRelease.lease.fencing_token).toBe(takeover.lease.fencing_token + 1);
    }
  });

  test("lease de outro projeto é rejeitado com lease_fenced", () => {
    const store = openStore();
    const first = acquireCognitiveLease(store, {
      projectID: "prj_1",
      resourceID: "res-x",
      sessionID: "sess-a",
      nowMs: 1000,
    });
    expect(first.ok).toBe(true);
    const otherProject = acquireCognitiveLease(store, {
      projectID: "prj_2",
      resourceID: "res-x",
      sessionID: "sess-b",
      nowMs: 1100,
    });
    expect(otherProject.ok).toBe(false);
    if (!otherProject.ok) expect(otherProject.error).toBe("lease_fenced");
  });
});

describe("orçamento", () => {
  test("consome até o limite e estoura sem incremento extra", () => {
    const store = openStore();
    const mission = createCognitiveMission(store, {
      projectID: "prj_budget",
      role: "Builder",
      maxCycles: 2,
      maxApplications: 1,
    });
    expect(getCognitiveBudget(store, mission.id)?.max_cycles).toBe(2);
    expect(consumeCognitiveBudget(store, mission.id, "cycle").cycles_used).toBe(1);
    expect(consumeCognitiveBudget(store, mission.id, "cycle").cycles_used).toBe(2);
    expectCognitionError(() => consumeCognitiveBudget(store, mission.id, "cycle"), "budget_exhausted");
    expect(getCognitiveBudget(store, mission.id)?.cycles_used).toBe(2);

    expect(consumeCognitiveBudget(store, mission.id, "application").applications_used).toBe(1);
    expectCognitionError(() => consumeCognitiveBudget(store, mission.id, "application"), "budget_exhausted");
    expect(getCognitiveBudget(store, mission.id)?.applications_used).toBe(1);

    const events = listCognitiveEvents(store, { missionID: mission.id, type: "KERNEL.BUDGET.EXHAUSTED" });
    expect(events.length).toBe(2);
  });

  test("defaults de orçamento são 20/20 e initCognitiveBudget atualiza limites", () => {
    expect(DEFAULT_MAX_CYCLES).toBe(20);
    expect(DEFAULT_MAX_APPLICATIONS).toBe(20);
    const store = openStore();
    const mission = createCognitiveMission(store, { projectID: "prj_def", role: "Builder" });
    const budget = getCognitiveBudget(store, mission.id);
    expect(budget?.max_cycles).toBe(20);
    expect(budget?.max_applications).toBe(20);
    consumeCognitiveBudget(store, mission.id, "cycle");
    const updated = initCognitiveBudget(store, mission.id, { maxCycles: 5, maxApplications: 3 });
    expect(updated.max_cycles).toBe(5);
    expect(updated.max_applications).toBe(3);
    expect(updated.cycles_used).toBe(1);
  });
});

describe("idempotência de operações", () => {
  test("replay devolve resposta persistida sem reexecutar fn; request divergente conflita", () => {
    const store = openStore();
    const mission = createCognitiveMission(store, { projectID: "prj_idem", role: "Builder" });
    let calls = 0;

    const first = runIdempotentOperation(
      store,
      { missionID: mission.id, operationID: "op-1", request: { b: 2, a: 1 } },
      () => {
        calls += 1;
        return { value: 42, nested: { z: 1, y: 2 } };
      },
    );
    expect(first.replayed).toBe(false);
    expect(first.response as unknown).toEqual({ value: 42, nested: { z: 1, y: 2 } });
    expect(calls).toBe(1);

    // Mesmo request com ordem de chaves diferente → replay.
    const replay = runIdempotentOperation(
      store,
      { missionID: mission.id, operationID: "op-1", request: { a: 1, b: 2 } },
      () => {
        calls += 1;
        return { value: 99 };
      },
    );
    expect(replay.replayed).toBe(true);
    expect(replay.response as unknown).toEqual({ value: 42, nested: { z: 1, y: 2 } });
    expect(calls).toBe(1);

    expectCognitionError(
      () =>
        runIdempotentOperation(store, { missionID: mission.id, operationID: "op-1", request: { a: 2, b: 2 } }, () => {
          calls += 1;
          return { value: 7 };
        }),
      "operation_id_conflict",
    );
    expect(calls).toBe(1);
  });

  test("fn que lança não persiste operação (transação reverte)", () => {
    const store = openStore();
    const mission = createCognitiveMission(store, { projectID: "prj_idem2", role: "Builder" });
    expect(() =>
      runIdempotentOperation(store, { missionID: mission.id, operationID: "op-fail", request: { x: 1 } }, () => {
        throw new Error("falhou");
      }),
    ).toThrow("falhou");

    const retry = runIdempotentOperation(
      store,
      { missionID: mission.id, operationID: "op-fail", request: { x: 1 } },
      () => ({ ok: true }),
    );
    expect(retry.replayed).toBe(false);
    expect(retry.response).toEqual({ ok: true });
  });
});

describe("missão, stale_state e HALT", () => {
  test("state_version obsoleto lança stale_state e bump incrementa", () => {
    const store = openStore();
    const mission = createCognitiveMission(store, { projectID: "prj_ver", role: "Builder" });
    expect(mission.state_version).toBe(0);
    expect(assertStateVersion(store, mission.id, 0).id).toBe(mission.id);
    expect(bumpStateVersion(store, mission.id)).toBe(1);
    expectCognitionError(() => assertStateVersion(store, mission.id, 0), "stale_state");
    expect(assertStateVersion(store, mission.id, 1).state_version).toBe(1);
  });

  test("missão inexistente lança missao_nao_encontrada", () => {
    const store = openStore();
    expectCognitionError(() => assertMissionMutable(store, "M-NAO-EXISTE"), "missao_nao_encontrada");
  });

  test("HALT SUCCESS rejeitado com critério obrigatório OPEN ou sem evidenceRefs; missão segue mutável", () => {
    const store = openStore();
    const mission = createCognitiveMission(store, {
      projectID: "prj_halt",
      role: "Builder",
      criteria: defaultCriteria(),
    });

    // C1 (obrigatório) ainda OPEN.
    expectCognitionError(
      () => haltCognitiveMission(store, { missionID: mission.id, outcome: "SUCCESS", reasonCode: "DONE" }),
      "criterio_obrigatorio_pendente",
    );
    expect(getCognitiveMission(store, mission.id)?.state).toBe("ACTIVE");

    // C1 PASS, porém sem evidência.
    updateCognitiveMissionState(store, mission.id, {
      criteria: [
        { id: "C1", condition: "testes passam", mandatory: true, status: "PASS", evidenceRefs: [] },
        { id: "C2", condition: "observação registrada", mandatory: false, status: "OPEN", evidenceRefs: [] },
      ],
    });
    expectCognitionError(
      () => haltCognitiveMission(store, { missionID: mission.id, outcome: "SUCCESS", reasonCode: "DONE" }),
      "criterio_obrigatorio_pendente",
    );
    expect(getCognitiveMission(store, mission.id)?.state).toBe("ACTIVE");

    // Missão continua mutável após rejeições.
    const updated = updateCognitiveMissionState(store, mission.id, {
      criteria: [
        { id: "C1", condition: "testes passam", mandatory: true, status: "PASS", evidenceRefs: ["ev-1"] },
        { id: "C2", condition: "observação registrada", mandatory: false, status: "OPEN", evidenceRefs: [] },
      ],
      pending: ["resto"],
    });
    expect(updated.pending_json).toBe(canonicalJson(["resto"]));

    // Agora SUCCESS é aceito; HALTED é terminal e bloqueia mutações.
    const halted = haltCognitiveMission(store, {
      missionID: mission.id,
      outcome: "SUCCESS",
      reasonCode: "DONE",
      report: { summary: "ok" },
    });
    expect(halted.state).toBe("HALTED");
    expect(halted.halt_outcome).toBe("SUCCESS");
    expect(typeof halted.halted_at).toBe("number");
    expect(halted.halt_report_json).toBe(canonicalJson({ summary: "ok" }));

    expectCognitionError(
      () => updateCognitiveMissionState(store, mission.id, { pending: [] }),
      "mission_halted",
    );
    expectCognitionError(() => bumpStateVersion(store, mission.id), "mission_halted");
    expectCognitionError(() => assertMissionMutable(store, mission.id), "mission_halted");
    expectCognitionError(
      () => haltCognitiveMission(store, { missionID: mission.id, outcome: "FAILURE", reasonCode: "X" }),
      "missao_ja_haltada",
    );

    const haltEvents = listCognitiveEvents(store, { missionID: mission.id, type: "KERNEL.HALT" });
    expect(haltEvents.length).toBe(1);
  });

  test("HALT PARTIAL aceito e critério com mandatory ausente conta como obrigatório", () => {
    const store = openStore();
    const mission = createCognitiveMission(store, {
      projectID: "prj_halt2",
      role: "Builder",
      criteria: [
        // mandatory ausente → obrigatório (mandatory !== false)
        { id: "C1", condition: "obrigatório implícito", status: "OPEN", evidenceRefs: [] },
      ],
    });
    expectCognitionError(
      () => haltCognitiveMission(store, { missionID: mission.id, outcome: "SUCCESS", reasonCode: "DONE" }),
      "criterio_obrigatorio_pendente",
    );

    const halted = haltCognitiveMission(store, {
      missionID: mission.id,
      outcome: "PARTIAL",
      reasonCode: "PARCIAL",
      report: { missing: ["C1"] },
    });
    expect(halted.state).toBe("HALTED");
    expect(halted.halt_outcome).toBe("PARTIAL");

    // HALT inválido em missão nova.
    const other = createCognitiveMission(store, { projectID: "prj_halt3", role: "Builder" });
    expectCognitionError(
      () =>
        haltCognitiveMission(store, {
          missionID: other.id,
          outcome: "INVALIDO" as never,
          reasonCode: "X",
        }),
      "halt_invalido",
    );
    expect(getCognitiveMission(store, other.id)?.state).toBe("ACTIVE");
  });
});

describe("hash chain de eventos", () => {
  test("cadeia válida e adulteração detectada", () => {
    const store = openStore();
    const mission = createCognitiveMission(store, { projectID: "prj_chain", role: "Builder" });
    acquireCognitiveLease(store, {
      projectID: "prj_chain",
      resourceID: `mission:${mission.id}`,
      sessionID: "sess-a",
      nowMs: 1000,
    });
    createCognitiveCheckpoint(store, {
      missionID: mission.id,
      stateVersion: 0,
      kind: "PRE",
      payload: { note: "checkpoint" },
    });
    haltCognitiveMission(store, { missionID: mission.id, outcome: "PARTIAL", reasonCode: "STOP" });

    const events = listCognitiveEvents(store, { projectID: "prj_chain" });
    expect(events.length).toBeGreaterThanOrEqual(4);
    expect(events[0]?.prev_hash).toBe("genesis");
    for (let i = 1; i < events.length; i++) {
      expect(events[i]?.prev_hash).toBe(events[i - 1]?.hash);
    }
    const chain = verifyCognitiveEventChain(store);
    expect(chain.ok).toBe(true);
    expect(chain.checked).toBe(events.length);

    // Filtros por missão/tipo e ordem crescente de seq.
    const filtered = listCognitiveEvents(store, { missionID: mission.id, type: "KERNEL.HALT" });
    expect(filtered.length).toBe(1);
    expect(filtered[0]?.payload_json).toBe(canonicalJson({ outcome: "PARTIAL", reasonCode: "STOP", stateVersion: 0 }));
    expect(filtered[0]?.seq).toBeGreaterThan(0);

    // Adulteração de payload quebra a cadeia no seq afetado.
    const target = events[1]!;
    store.run("UPDATE cognitive_events SET payload_json = ? WHERE seq = ?", ['{"tampered":true}', target.seq]);
    const broken = verifyCognitiveEventChain(store);
    expect(broken.ok).toBe(false);
    expect(broken.brokenAtSeq).toBe(target.seq);
    expect(listCognitiveEvents(store, { projectID: "prj_chain" }).length).toBe(events.length);
  });

  test("payload canônico ordena chaves recursivamente", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 0, y: 1 }], c: null } })).toBe(
      '{"a":{"c":null,"d":[2,{"y":1,"z":0}]},"b":1}',
    );
  });
});

describe("checkpoints", () => {
  test("checkpoint persiste e recupera com hash determinístico e evento", () => {
    const store = openStore();
    const mission = createCognitiveMission(store, { projectID: "prj_cp", role: "Builder" });
    const checkpoint = createCognitiveCheckpoint(store, {
      missionID: mission.id,
      cycleID: "cyc_1",
      stateVersion: 2,
      kind: "POST_CYCLE",
      payload: { pending: [], focus: "next" },
    });
    expect(checkpoint.id).toMatch(/^ccp_/);
    expect(checkpoint.payload_json).toBe(canonicalJson({ focus: "next", pending: [] }));
    expect(checkpoint.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(checkpoint.state_version).toBe(2);
    expect(checkpoint.kind).toBe("POST_CYCLE");

    const loaded = getCognitiveCheckpoint(store, checkpoint.id);
    expect(loaded).toEqual(checkpoint);

    const events = listCognitiveEvents(store, { missionID: mission.id, type: "KERNEL.CHECKPOINT" });
    expect(events.length).toBe(1);
    expect(JSON.parse(events[0]!.payload_json ?? "{}")).toMatchObject({
      checkpointId: checkpoint.id,
      kind: "POST_CYCLE",
      stateVersion: 2,
      hash: checkpoint.hash,
    });
  });
});
