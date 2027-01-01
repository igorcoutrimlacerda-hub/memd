/**
 * Benchmark determinístico da camada cognitiva (UCE/COS/UAO) — v0.5.0.
 *
 * Sem rede e sem LLM. Usa SQLite em arquivo temporário (mkdtempSync + limpeza),
 * nunca toca ~/.memd. Emite relatório JSON reproduzível (sem IDs aleatórios,
 * timestamps ou caminhos temporários) com portões PASS/FAIL e métricas.
 *
 * Comparação com execução direta é mínima e honesta: mede apenas invariantes e
 * overhead determinístico (eventos por ciclo, aplicações, notes tocadas), sem
 * alegar ganho de inteligência ou desempenho.
 *
 * Uso: bun bench/cognition.ts
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, type Config } from "../memd/src/config.ts";
import { Store } from "../memd/src/db.ts";
import { ensureProject, ensureSession } from "../memd/src/core/projects.ts";
import { createPlan } from "../memd/src/core/plans.ts";
import {
  createMission,
  ensureMissionLease,
  getCognitiveMissionView,
  resolveUcaAddress,
} from "../memd/src/cognition/cos.ts";
import { runCognitiveCycle } from "../memd/src/cognition/uce.ts";
import { applyUaoEnvelope } from "../memd/src/cognition/uao-adapter.ts";
import {
  bumpStateVersion,
  createCognitiveCheckpoint,
  getCognitiveBudget,
  getCognitiveCheckpoint,
  haltCognitiveMission,
  updateCognitiveMissionState,
} from "../memd/src/cognition/kernel.ts";
import { canonicalJson, listCognitiveEvents, verifyCognitiveEventChain } from "../memd/src/cognition/events.ts";
import { CognitionError } from "../memd/src/cognition/types.ts";

const BENCHMARK_VERSION = "0.5.0";

const CYCLE_EVENT_TYPES = [
  "UCO.OPEN",
  "UCE.OBSERVE",
  "UCE.FOCUS",
  "UCE.PROCESS",
  "UCE.INTERPRET",
  "UCE.EVALUATE",
  "UCE.ADAPT",
  "UCE.DECIDE",
  "UCO.COMPLETED",
] as const;

const CANONICAL_TABLES = [
  "plans",
  "plan_steps",
  "plan_runs",
  "tasks",
  "notes",
  "whiteboard",
  "checklist",
  "episodes",
  "agent_strategies",
  "strategy_tracking",
  "attention_states",
  "attention_decisions",
  "attention_signals",
  "slots",
  "ledger_events",
  "retrieval_usage",
  "memory_outcomes",
] as const;

export interface CognitionGate {
  id: string;
  description: string;
  passed: boolean;
  detail: string;
}

export interface CognitionBenchmarkMetrics {
  cyclesToHalt: number;
  duplicatedApplications: number;
  staleDetected: boolean;
  budgetRespected: boolean;
  recoveryOk: boolean;
  ucaResolved: boolean;
  ucaRejected: boolean;
  eventChainOk: boolean;
  eventsCount: number;
  canonicalTablesUnchanged: boolean;
  notesTouched: number;
  cycles: number;
  applications: number;
  eventsPerCycle: number;
  directPathEvents: number;
  directPathUpdates: number;
  notesUntouched: boolean;
}

export interface CognitionBenchmarkReport {
  benchmark: "cognition";
  version: string;
  deterministic: true;
  gates: CognitionGate[];
  summary: { passed: number; total: number; ok: boolean };
  metrics: CognitionBenchmarkMetrics;
  overhead: {
    fused: { cycles: number; applications: number; eventsPerCycle: number; notesTouched: number };
    direct: { updates: number; events: number; notesTouched: number };
    note: string;
  };
}

function makeConfig(tmp: string): Config {
  const config = defaultConfig();
  config.db = join(tmp, "cognition.db");
  config.tokenFile = join(tmp, "token");
  config.backupDir = join(tmp, "backups");
  config.git = { ...config.git, enabled: false, repoDir: join(tmp, "repos"), syncFromGit: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.rag = { ...config.rag, enabled: false };
  config.snapshot = { ...config.snapshot, enabled: false };
  config.embeddings = { ...config.embeddings, mode: "off" };
  config.llm = { ...config.llm, enabled: false };
  config.guide = { mode: "off" };
  config.attention = { ...config.attention, neural: { ...config.attention.neural, enabled: false } };
  return config;
}

function canonicalSnapshot(store: Store): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const table of CANONICAL_TABLES) {
    out[table] = store.all(`SELECT * FROM ${table} ORDER BY rowid`);
  }
  return out;
}

function countMissionRows(store: Store, table: "cognitive_operations" | "cognitive_cycles" | "cognitive_events", missionID: string): number {
  return store.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE mission_id = ?`, [missionID])?.n ?? 0;
}

function captureCognitionError(fn: () => unknown): { code: string | null; status: number | null } {
  try {
    fn();
  } catch (error) {
    if (error instanceof CognitionError) return { code: error.code, status: error.status };
    return { code: "erro_inesperado", status: null };
  }
  return { code: null, status: null };
}

function cycleEventsCheck(store: Store, missionID: string, cycleID: string): { ok: boolean; count: number } {
  const events = listCognitiveEvents(store, { missionID, cycleID });
  const types = events.map((event) => event.type);
  const expected = [...CYCLE_EVENT_TYPES];
  const orderOk = types.length === expected.length && types.every((type, index) => type === expected[index]);
  const seqOk = events.every((event, index) => index === 0 || event.seq > events[index - 1]!.seq);
  return { ok: orderOk && seqOk, count: events.length };
}

interface BenchEnvelopeInput {
  agentID: string;
  missionID: string;
  operationID: string;
  expectedStateVersion: number;
  focus: string;
}

function buildBenchEnvelope(input: BenchEnvelopeInput): Record<string, unknown> {
  return {
    header: {
      contract_version: "1.0",
      agent_id: input.agentID,
      mission_id: input.missionID,
      task_id: "T1",
      operation_id: input.operationID,
      cycle_id: 0,
      attempt_id: 1,
      prompt_manifest_id: "pm_bench_1",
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
          evidence_refs: ["EV1"],
        },
      ],
      limitations: [],
    },
    state_proposal: {
      expected_version: input.expectedStateVersion,
      completed: ["C1"],
      pending: [],
      blockers: [],
      checklist_updates: [],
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
      recommended_focus: input.focus,
      recommended_strategy: "deterministic-step",
      recommended_next_action: "registrar evidência",
      rationale: "próximo passo seguro",
    },
    requests: [],
    control: { recommendation: "CONTINUE", reason: "segue", halt: null },
  };
}

/**
 * Executa o cenário sintético completo em banco temporário e devolve o relatório
 * determinístico. Exportado para testes; o CLI imprime JSON e usa o exit code.
 */
export function runCognitionBenchmark(): CognitionBenchmarkReport {
  const tmp = mkdtempSync(join(tmpdir(), "memd-cognition-bench-"));
  const dbPath = join(tmp, "cognition.db");
  const config = makeConfig(tmp);
  let store: Store = new Store(dbPath);
  const gates: CognitionGate[] = [];
  const addGate = (id: string, description: string, passed: boolean, detail: string): boolean => {
    gates.push({ id, description, passed, detail });
    return passed;
  };

  try {
    const projectID = "prj_cognition_bench";
    const sessionID = "ses_cognition_bench";
    const agentID = "A-COGNITION-BENCH";
    const projectDir = join(tmp, "projeto");
    ensureProject(store, { id: projectID, directory: projectDir });
    ensureSession(store, { sessionID, projectID, directory: projectDir });

    const plan = createPlan(store, {
      projectID,
      sessionID,
      title: "Plano cognitivo determinístico",
      goal: "Validar ciclo/UAO/UCA e invariantes de recuperação",
      steps: [{ title: "Etapa 1", acceptance: "teste passa" }],
    });
    const stepID = plan.steps[0]!.id;

    const mission = createMission(store, {
      projectID,
      sessionID,
      role: "Builder",
      problem: "Executar benchmark cognitivo determinístico",
      agentId: agentID,
      planID: plan.id,
      criteria: [{ id: "C1", condition: "testes passam", mandatory: true, status: "OPEN", evidenceRefs: [] }],
      focus: { current: "inicio" },
    });

    // Referência de imutabilidade e de notes antes de qualquer operação cognitiva.
    const canonicalBefore = canonicalSnapshot(store);
    const notesBeforeRows = store.all("SELECT * FROM notes ORDER BY rowid");
    const notesCountBefore = notesBeforeRows.length;

    // ---- Ciclo 1 -----------------------------------------------------------
    const cycle1 = runCognitiveCycle(store, config, {
      missionID: mission.id,
      operationID: "BENCH_OP_CYCLE_1",
      actor: "Builder",
      projectID,
    });
    addGate(
      "cycle1_continue",
      "Ciclo 1 determinístico recomenda CONTINUE",
      cycle1.recommendation === "CONTINUE" && cycle1.decision.recommendation === "CONTINUE",
      `recommendation=${cycle1.recommendation}`,
    );

    const cycle1Events = cycleEventsCheck(store, mission.id, cycle1.cycleID);
    addGate(
      "cycle_events_order",
      "Eventos do ciclo seguem UCO.OPEN→UCE.*→UCO.COMPLETED em ordem crescente de seq",
      cycle1Events.ok,
      `events=${cycle1Events.count} expected=${CYCLE_EVENT_TYPES.length}`,
    );

    const canonicalAfterCycle1 = canonicalSnapshot(store);
    const cycle1ReadOnly = JSON.stringify(canonicalAfterCycle1) === JSON.stringify(canonicalBefore);
    addGate(
      "cycle_readonly",
      "Ciclo não altera tabelas canônicas",
      cycle1ReadOnly,
      `tables=${CANONICAL_TABLES.length}`,
    );

    const mainCheckpoint = createCognitiveCheckpoint(store, {
      missionID: mission.id,
      cycleID: cycle1.cycleID,
      stateVersion: cycle1.stateVersion,
      kind: "PRE",
      payload: { note: "checkpoint-deterministico", cycleNumber: cycle1.cycleNumber },
    });

    // ---- Apply UAO ---------------------------------------------------------
    const viewBeforeApply = getCognitiveMissionView(store, mission.id, projectID);
    const expectedVersion = viewBeforeApply.stateVersion;
    addGate(
      "version_after_cycle1",
      "Ciclo incrementa state_version da missão (0→1)",
      expectedVersion === 1 && cycle1.stateVersion === 1,
      `stateVersion=${expectedVersion}`,
    );

    const applyOperationID = "BENCH_OP_APPLY_1";
    const envelope = buildBenchEnvelope({
      agentID: mission.agentID,
      missionID: mission.id,
      operationID: applyOperationID,
      expectedStateVersion: expectedVersion,
      focus: "Executar etapa UAO",
    });
    const notesBeforeApply = store.all("SELECT * FROM notes ORDER BY rowid");
    const applied = applyUaoEnvelope(store, {
      missionID: mission.id,
      projectID,
      operationID: applyOperationID,
      expectedStateVersion: expectedVersion,
      envelope,
    });
    const officialAfterApply = applied.mission.officialState;
    const c1AfterApply = officialAfterApply.criteria.find((criterion) => criterion.id === "C1");
    const knowledgeAfterApply = officialAfterApply.knowledge.find((item) => item.ref === "MC1");
    const evidenceAfterApply = officialAfterApply.evidence.find((item) => item.id === "EV1");

    addGate(
      "apply_uao_version",
      "Apply UAO válido aplica envelope e incrementa stateVersion em 1",
      applied.applied === true &&
        applied.replayed === false &&
        applied.stateVersion === expectedVersion + 1 &&
        applied.mission.stateVersion === expectedVersion + 1,
      `applied=${applied.applied} replayed=${applied.replayed} stateVersion=${applied.stateVersion} expected=${expectedVersion + 1}`,
    );

    addGate(
      "apply_uao_state",
      "Apply persiste C1 PASS com EV1, conhecimento MC1 HYPOTHESIS e foco proposto",
      c1AfterApply?.status === "PASS" &&
        c1AfterApply.evidenceRefs.includes("EV1") === true &&
        evidenceAfterApply?.claim === "evidência da operação UAO" &&
        knowledgeAfterApply?.epistemic === "HYPOTHESIS" &&
        knowledgeAfterApply.origin === `uao_memory_candidate:${applyOperationID}` &&
        officialAfterApply.focus.current === "Executar etapa UAO" &&
        applied.counts.evidenceAdded === 1 &&
        applied.counts.checksApplied === 1 &&
        applied.counts.memoryCandidates === 1,
      `C1=${c1AfterApply?.status ?? "null"} knowledge=${knowledgeAfterApply?.epistemic ?? "null"} focus=${String(officialAfterApply.focus.current ?? "")}`,
    );

    const notesAfterApply = store.all("SELECT * FROM notes ORDER BY rowid");
    const memoryCandidateIsKnowledgeOnly =
      notesAfterApply.length === notesCountBefore &&
      JSON.stringify(notesAfterApply) === JSON.stringify(notesBeforeApply) &&
      knowledgeAfterApply !== undefined &&
      !notesAfterApply.some((row) => JSON.stringify(row).includes("candidato de memória proposto pelo UAO"));
    addGate(
      "memory_candidate_knowledge_only",
      "Candidato de memória fica apenas em knowledge_json; notes não é tocada",
      memoryCandidateIsKnowledgeOnly,
      `notes=${notesAfterApply.length} knowledgeCandidates=${applied.counts.memoryCandidates}`,
    );

    // ---- Idempotência ------------------------------------------------------
    const opsBeforeReplay = countMissionRows(store, "cognitive_operations", mission.id);
    const cyclesBeforeReplay = countMissionRows(store, "cognitive_cycles", mission.id);
    const appsUsedBeforeReplay = getCognitiveBudget(store, mission.id)?.applications_used ?? -1;
    const replay = applyUaoEnvelope(store, {
      missionID: mission.id,
      projectID,
      operationID: applyOperationID,
      expectedStateVersion: expectedVersion,
      envelope,
    });
    const opsAfterReplay = countMissionRows(store, "cognitive_operations", mission.id);
    const cyclesAfterReplay = countMissionRows(store, "cognitive_cycles", mission.id);
    const appsUsedAfterReplay = getCognitiveBudget(store, mission.id)?.applications_used ?? -1;
    const duplicatedApplications =
      Math.max(0, opsAfterReplay - opsBeforeReplay) +
      Math.max(0, cyclesAfterReplay - cyclesBeforeReplay) +
      Math.max(0, appsUsedAfterReplay - appsUsedBeforeReplay);
    const replaySameResponse =
      replay.replayed === true &&
      replay.stateVersion === applied.stateVersion &&
      canonicalJson(replay.mission.officialState) === canonicalJson(applied.mission.officialState) &&
      canonicalJson(replay.counts) === canonicalJson(applied.counts);
    addGate(
      "idempotent_replay",
      "Replay do mesmo operation_id devolve replayed=true sem duplicar operações/cycles/budget",
      replaySameResponse && duplicatedApplications === 0,
      `replayed=${replay.replayed} duplicated=${duplicatedApplications} applicationsUsed=${appsUsedAfterReplay}`,
    );

    const divergentEnvelope = buildBenchEnvelope({
      agentID: mission.agentID,
      missionID: mission.id,
      operationID: applyOperationID,
      expectedStateVersion: expectedVersion,
      focus: "Foco divergente",
    });
    const conflict = captureCognitionError(() =>
      applyUaoEnvelope(store, {
        missionID: mission.id,
        projectID,
        operationID: applyOperationID,
        expectedStateVersion: expectedVersion,
        envelope: divergentEnvelope,
      }),
    );
    addGate(
      "operation_id_conflict",
      "Mesmo operation_id com payload divergente é rejeitado como operation_id_conflict",
      conflict.code === "operation_id_conflict" && conflict.status === 409,
      `code=${conflict.code} status=${conflict.status}`,
    );

    // ---- Estado obsoleto ---------------------------------------------------
    const stateBeforeStale = getCognitiveMissionView(store, mission.id, projectID).stateVersion;
    const appsBeforeStale = getCognitiveBudget(store, mission.id)?.applications_used ?? -1;
    const staleEnvelope = buildBenchEnvelope({
      agentID: mission.agentID,
      missionID: mission.id,
      operationID: "BENCH_OP_STALE",
      expectedStateVersion: expectedVersion,
      focus: "Executar etapa UAO",
    });
    const stale = captureCognitionError(() =>
      applyUaoEnvelope(store, {
        missionID: mission.id,
        projectID,
        operationID: "BENCH_OP_STALE",
        expectedStateVersion: expectedVersion,
        envelope: staleEnvelope,
      }),
    );
    const stateAfterStale = getCognitiveMissionView(store, mission.id, projectID).stateVersion;
    const appsAfterStale = getCognitiveBudget(store, mission.id)?.applications_used ?? -1;
    const staleDetected =
      stale.code === "stale_state" &&
      stale.status === 409 &&
      stateAfterStale === stateBeforeStale &&
      appsAfterStale === appsBeforeStale;
    addGate(
      "stale_state_detected",
      "Apply com expectedStateVersion obsoleto é rejeitado como stale_state sem mutar estado/budget",
      staleDetected,
      `code=${stale.code} status=${stale.status} stateVersion=${stateAfterStale} applicationsUsed=${appsAfterStale}`,
    );

    // ---- Ciclo 2 → HALT_RECOMMENDED / SUCCESS ------------------------------
    const cycle2 = runCognitiveCycle(store, config, {
      missionID: mission.id,
      operationID: "BENCH_OP_CYCLE_2",
      actor: "Builder",
      projectID,
    });
    const cyclesToHalt = cycle2.cycleNumber;
    addGate(
      "cycle2_halt_recommended",
      "Ciclo 2 recomenda HALT_RECOMMENDED com proposedOutcome SUCCESS",
      cycle2.recommendation === "HALT_RECOMMENDED" &&
        cycle2.decision.recommendation === "HALT_RECOMMENDED" &&
        cycle2.decision.proposedOutcome === "SUCCESS" &&
        cyclesToHalt === 2,
      `recommendation=${cycle2.recommendation} proposedOutcome=${cycle2.decision.proposedOutcome ?? "null"} cyclesToHalt=${cyclesToHalt}`,
    );
    const cycle2Events = cycleEventsCheck(store, mission.id, cycle2.cycleID);
    addGate(
      "cycle2_events_order",
      "Eventos do ciclo 2 também seguem a ordem canônica",
      cycle2Events.ok && cycle2Events.count === CYCLE_EVENT_TYPES.length,
      `events=${cycle2Events.count}`,
    );

    // ---- HALT terminal -----------------------------------------------------
    const halted = haltCognitiveMission(store, {
      missionID: mission.id,
      outcome: "SUCCESS",
      reasonCode: "DONE",
      report: { completed: ["C1"], evidence: ["EV1"] },
    });
    addGate(
      "halt_success",
      "HALT SUCCESS encerra a missão em HALTED",
      halted.state === "HALTED" && halted.halt_outcome === "SUCCESS",
      `state=${halted.state} outcome=${halted.halt_outcome ?? "null"}`,
    );

    const haltedVersion = halted.state_version;
    const afterHaltCycle = captureCognitionError(() =>
      runCognitiveCycle(store, config, {
        missionID: mission.id,
        operationID: "BENCH_OP_AFTER_HALT_CYCLE",
        actor: "Builder",
        projectID,
      }),
    );
    const afterHaltEnvelope = buildBenchEnvelope({
      agentID: mission.agentID,
      missionID: mission.id,
      operationID: "BENCH_OP_AFTER_HALT_APPLY",
      expectedStateVersion: haltedVersion,
      focus: "Executar etapa UAO",
    });
    const afterHaltApply = captureCognitionError(() =>
      applyUaoEnvelope(store, {
        missionID: mission.id,
        projectID,
        operationID: "BENCH_OP_AFTER_HALT_APPLY",
        expectedStateVersion: haltedVersion,
        envelope: afterHaltEnvelope,
      }),
    );
    const afterHaltLease = captureCognitionError(() =>
      ensureMissionLease(store, { projectID, missionID: mission.id, sessionID, renew: true }),
    );
    addGate(
      "halt_blocks_mutations",
      "Missão HALTED rejeita ciclo, apply e lease com mission_halted (HALT terminal)",
      afterHaltCycle.code === "mission_halted" &&
        afterHaltCycle.status === 409 &&
        afterHaltApply.code === "mission_halted" &&
        afterHaltApply.status === 409 &&
        afterHaltLease.code === "mission_halted" &&
        afterHaltLease.status === 409 &&
        getCognitiveMissionView(store, mission.id, projectID).state === "HALTED",
      `cycle=${afterHaltCycle.code} apply=${afterHaltApply.code} lease=${afterHaltLease.code}`,
    );

    // ---- Orçamento ---------------------------------------------------------
    const budgetMission = createMission(store, {
      projectID,
      sessionID,
      role: "Builder",
      problem: "Missão com orçamento mínimo",
      agentId: agentID,
      planID: plan.id,
      criteria: [{ id: "C1", condition: "testes passam", mandatory: true, status: "OPEN", evidenceRefs: [] }],
      focus: { current: "inicio" },
      budget: { maxCycles: 1 },
    });
    const budgetCycle1 = runCognitiveCycle(store, config, {
      missionID: budgetMission.id,
      operationID: "BENCH_OP_BUDGET_1",
      actor: "Builder",
      projectID,
    });
    const budgetSecond = captureCognitionError(() =>
      runCognitiveCycle(store, config, {
        missionID: budgetMission.id,
        operationID: "BENCH_OP_BUDGET_2",
        actor: "Builder",
        projectID,
      }),
    );
    const budgetCycleRows = countMissionRows(store, "cognitive_cycles", budgetMission.id);
    const budgetCyclesUsed = getCognitiveBudget(store, budgetMission.id)?.cycles_used ?? -1;
    const budgetRespected =
      budgetCycle1.recommendation === "CONTINUE" &&
      budgetSecond.code === "budget_exhausted" &&
      budgetSecond.status === 429 &&
      budgetCycleRows === 1 &&
      budgetCyclesUsed === 1;
    addGate(
      "budget_exhausted",
      "Orçamento maxCycles=1 bloqueia segundo ciclo com budget_exhausted sem criar linha",
      budgetRespected,
      `code=${budgetSecond.code} status=${budgetSecond.status} cycles=${budgetCycleRows} cyclesUsed=${budgetCyclesUsed}`,
    );

    // ---- Missão de continuidade + checkpoint antes do restart ---------------
    const recoveryMission = createMission(store, {
      projectID,
      sessionID,
      role: "Builder",
      problem: "Missão de continuidade pós-restart",
      agentId: agentID,
      planID: plan.id,
      criteria: [{ id: "C1", condition: "testes passam", mandatory: true, status: "OPEN", evidenceRefs: [] }],
      focus: { current: "inicio" },
    });
    const recoveryCycle1 = runCognitiveCycle(store, config, {
      missionID: recoveryMission.id,
      operationID: "BENCH_OP_RECOVERY_1",
      actor: "Builder",
      projectID,
    });
    const recoveryCheckpoint = createCognitiveCheckpoint(store, {
      missionID: recoveryMission.id,
      cycleID: recoveryCycle1.cycleID,
      stateVersion: recoveryCycle1.stateVersion,
      kind: "PRE",
      payload: { note: "checkpoint-recovery", cycleNumber: recoveryCycle1.cycleNumber },
    });

    // ---- Caminho direto (comparação mínima e honesta) ----------------------
    const directMission = createMission(store, {
      projectID,
      sessionID,
      role: "Builder",
      problem: "Caminho direto dos módulos",
      agentId: agentID,
    });
    const directEventsBefore = countMissionRows(store, "cognitive_events", directMission.id);
    const notesBeforeDirect = JSON.stringify(store.all("SELECT * FROM notes ORDER BY rowid"));
    updateCognitiveMissionState(store, directMission.id, { focus: { current: "foco direto" } });
    bumpStateVersion(store, directMission.id);
    const directEventsAfter = countMissionRows(store, "cognitive_events", directMission.id);
    const notesAfterDirect = JSON.stringify(store.all("SELECT * FROM notes ORDER BY rowid"));
    const directPathEvents = directEventsAfter - directEventsBefore;
    const directPathUpdates = 1;
    const directNotesUntouched = notesAfterDirect === notesBeforeDirect;
    addGate(
      "direct_path_overhead",
      "Caminho direto (update de estado + bump) gera 0 eventos e 0 notes tocadas",
      directPathEvents === 0 && directPathUpdates === 1 && directNotesUntouched,
      `directUpdates=${directPathUpdates} directEvents=${directPathEvents} fusedEventsPerCycle=${cycle1Events.count}`,
    );

    // ---- Snapshot pré-restart ----------------------------------------------
    const mainViewBeforeClose = getCognitiveMissionView(store, mission.id, projectID);
    const mainCyclesBeforeClose = countMissionRows(store, "cognitive_cycles", mission.id);
    const mainEventsBeforeClose = listCognitiveEvents(store, { missionID: mission.id });
    const recoveryViewBeforeClose = getCognitiveMissionView(store, recoveryMission.id, projectID);
    const recoveryCyclesBeforeClose = countMissionRows(store, "cognitive_cycles", recoveryMission.id);
    const mainCheckpointBeforeClose = getCognitiveCheckpoint(store, mainCheckpoint.id);
    const recoveryCheckpointBeforeClose = getCognitiveCheckpoint(store, recoveryCheckpoint.id);
    const chainBeforeClose = verifyCognitiveEventChain(store);

    // ---- Restart: fechar e reabrir o mesmo arquivo -------------------------
    store.close();
    store = new Store(dbPath);

    const mainViewAfterReopen = getCognitiveMissionView(store, mission.id, projectID);
    const mainCyclesAfterReopen = countMissionRows(store, "cognitive_cycles", mission.id);
    const mainCycleNumbersAfterReopen = store
      .all<{ cycle_number: number }>("SELECT cycle_number FROM cognitive_cycles WHERE mission_id = ? ORDER BY cycle_number", [
        mission.id,
      ])
      .map((row) => row.cycle_number);
    const mainEventsAfterReopen = listCognitiveEvents(store, { missionID: mission.id });
    const recoveryViewAfterReopen = getCognitiveMissionView(store, recoveryMission.id, projectID);
    const recoveryCyclesAfterReopen = countMissionRows(store, "cognitive_cycles", recoveryMission.id);
    const mainCheckpointAfterReopen = getCognitiveCheckpoint(store, mainCheckpoint.id);
    const recoveryCheckpointAfterReopen = getCognitiveCheckpoint(store, recoveryCheckpoint.id);
    const chainAfterReopen = verifyCognitiveEventChain(store);

    const persistenceOk =
      mainViewAfterReopen.state === "HALTED" &&
      mainViewAfterReopen.haltOutcome === "SUCCESS" &&
      mainViewAfterReopen.stateVersion === mainViewBeforeClose.stateVersion &&
      mainCyclesBeforeClose === 2 &&
      mainCyclesAfterReopen === 2 &&
      JSON.stringify(mainCycleNumbersAfterReopen) === JSON.stringify([1, 2]) &&
      mainEventsAfterReopen.length === mainEventsBeforeClose.length &&
      JSON.stringify(mainEventsAfterReopen.map((event) => event.type)) ===
        JSON.stringify(mainEventsBeforeClose.map((event) => event.type)) &&
      recoveryViewAfterReopen.stateVersion === recoveryViewBeforeClose.stateVersion &&
      recoveryCyclesBeforeClose === 1 &&
      recoveryCyclesAfterReopen === 1 &&
      mainCheckpointBeforeClose !== undefined &&
      mainCheckpointAfterReopen !== undefined &&
      mainCheckpointAfterReopen.id === mainCheckpointBeforeClose.id &&
      mainCheckpointAfterReopen.hash === mainCheckpointBeforeClose.hash &&
      mainCheckpointAfterReopen.state_version === mainCheckpointBeforeClose.state_version &&
      mainCheckpointAfterReopen.kind === mainCheckpointBeforeClose.kind &&
      mainCheckpointAfterReopen.payload_json === mainCheckpointBeforeClose.payload_json &&
      recoveryCheckpointBeforeClose !== undefined &&
      recoveryCheckpointAfterReopen !== undefined &&
      recoveryCheckpointAfterReopen.id === recoveryCheckpointBeforeClose.id &&
      recoveryCheckpointAfterReopen.hash === recoveryCheckpointBeforeClose.hash &&
      recoveryCheckpointAfterReopen.state_version === recoveryCheckpointBeforeClose.state_version &&
      recoveryCheckpointAfterReopen.kind === recoveryCheckpointBeforeClose.kind &&
      recoveryCheckpointAfterReopen.payload_json === recoveryCheckpointBeforeClose.payload_json &&
      chainBeforeClose.ok &&
      chainAfterReopen.ok &&
      chainAfterReopen.checked === chainBeforeClose.checked;

    const recoveryCycle2 = runCognitiveCycle(store, config, {
      missionID: recoveryMission.id,
      operationID: "BENCH_OP_RECOVERY_2",
      actor: "Builder",
      projectID,
    });
    const recoveryCycleRows = countMissionRows(store, "cognitive_cycles", recoveryMission.id);
    const recoveryOk =
      persistenceOk &&
      recoveryCycle1.recommendation === "CONTINUE" &&
      recoveryCycle2.recommendation === "CONTINUE" &&
      recoveryCycle2.cycleNumber === 2 &&
      recoveryCycle2.stateVersionBefore === 1 &&
      recoveryCycle2.stateVersionAfter === 2 &&
      recoveryCycle2.stateVersion === 2 &&
      recoveryCycleRows === 2;
    addGate(
      "recovery_after_restart",
      "Reabrir o banco preserva missão/stateVersion/cycles/eventos/hash-chain/checkpoint e a missão reaberta continua",
      recoveryOk,
      `state=${mainViewAfterReopen.state} stateVersion=${mainViewAfterReopen.stateVersion} cycles=${mainCyclesAfterReopen} events=${mainEventsAfterReopen.length} recoveryCycle=${recoveryCycle2.cycleNumber} recoveryStateVersion=${recoveryCycle2.stateVersion}`,
    );

    // ---- Hash chain final --------------------------------------------------
    const finalChain = verifyCognitiveEventChain(store);
    const eventsCount = finalChain.checked;
    const eventChainOk = chainBeforeClose.ok && chainAfterReopen.ok && finalChain.ok;
    addGate(
      "event_chain_verified",
      "Hash chain dos eventos cognitivos permanece íntegra após restart e novo ciclo",
      eventChainOk && eventsCount > 0,
      `ok=${finalChain.ok} checked=${eventsCount}`,
    );

    // ---- UCA ---------------------------------------------------------------
    const ucaMission = resolveUcaAddress(store, `cos://${projectID}/mission/${mission.id}`);
    const ucaFocus = resolveUcaAddress(store, `cos://${projectID}/mission/${mission.id}/focus`);
    const ucaResolved =
      ucaMission.ok &&
      ucaMission.kind === "mission" &&
      ucaMission.ref === mission.id &&
      ucaFocus.ok &&
      ucaFocus.kind === "focus" &&
      typeof ucaFocus.focus.current === "string";
    addGate(
      "uca_resolve",
      "Endereços UCA da missão e do foco resolvem corretamente",
      ucaResolved,
      `mission=${ucaMission.ok ? ucaMission.kind : ucaMission.error} focus=${ucaFocus.ok ? ucaFocus.kind : ucaFocus.error}`,
    );

    const ucaInvalid = resolveUcaAddress(store, "nao-e-u-ca");
    const ucaMissingMission = resolveUcaAddress(store, `cos://${projectID}/mission/cms_inexistente`);
    const ucaMissingProject = resolveUcaAddress(store, `cos://prj_inexistente/mission/${mission.id}`);
    const ucaRejected =
      !ucaInvalid.ok &&
      ucaInvalid.error === "uca_invalido" &&
      !ucaMissingMission.ok &&
      ucaMissingMission.error === "uca_nao_encontrado" &&
      !ucaMissingProject.ok &&
      ucaMissingProject.error === "uca_nao_encontrado";
    addGate(
      "uca_reject",
      "Endereços UCA inválidos e inexistentes são rejeitados",
      ucaRejected,
      `invalid=${ucaInvalid.ok ? "ok" : ucaInvalid.error} missingMission=${ucaMissingMission.ok ? "ok" : ucaMissingMission.error} missingProject=${ucaMissingProject.ok ? "ok" : ucaMissingProject.error}`,
    );

    // ---- Notes e tabelas canônicas -----------------------------------------
    const notesAfterAll = store.all("SELECT * FROM notes ORDER BY rowid");
    const notesAfterAllCount = notesAfterAll.length;
    const notesUnchanged =
      notesAfterAllCount === notesCountBefore && JSON.stringify(notesAfterAll) === JSON.stringify(notesBeforeRows);
    const notesTouched = notesUnchanged ? 0 : Math.max(1, Math.abs(notesAfterAllCount - notesCountBefore));
    addGate(
      "notes_untouched",
      "Cenário completo não cria nem altera notes",
      notesUnchanged && notesTouched === 0,
      `notesBefore=${notesCountBefore} notesAfter=${notesAfterAllCount} notesTouched=${notesTouched}`,
    );

    const canonicalFinal = canonicalSnapshot(store);
    const canonicalTablesUnchanged =
      cycle1ReadOnly && JSON.stringify(canonicalFinal) === JSON.stringify(canonicalBefore);
    addGate(
      "canonical_tables_unchanged",
      "Tabelas canônicas permanecem inalteradas durante todo o cenário",
      canonicalTablesUnchanged,
      `tables=${CANONICAL_TABLES.length} unchanged=${canonicalTablesUnchanged}`,
    );

    const applicationsUsed = mainViewAfterReopen.budget?.applicationsUsed ?? -1;
    const cyclesMain = mainCyclesAfterReopen;
    const eventsPerCycle = cycle1Events.count;
    const notesUntouched = notesUnchanged && directNotesUntouched;
    addGate(
      "fused_overhead",
      "Overhead determinístico do ciclo fusionado: 9 eventos/ciclo, 1 aplicação, 0 notes tocadas",
      eventsPerCycle === CYCLE_EVENT_TYPES.length &&
        cyclesMain === 2 &&
        applicationsUsed === 1 &&
        notesUntouched === true,
      `eventsPerCycle=${eventsPerCycle} cycles=${cyclesMain} applications=${applicationsUsed} notesTouched=${notesUntouched ? 0 : 1}`,
    );

    const passed = gates.filter((gate) => gate.passed).length;
    const total = gates.length;
    const summary = { passed, total, ok: passed === total };

    const metrics: CognitionBenchmarkMetrics = {
      cyclesToHalt,
      duplicatedApplications,
      staleDetected,
      budgetRespected,
      recoveryOk,
      ucaResolved,
      ucaRejected,
      eventChainOk,
      eventsCount,
      canonicalTablesUnchanged,
      notesTouched,
      cycles: cyclesMain,
      applications: applicationsUsed,
      eventsPerCycle,
      directPathEvents,
      directPathUpdates,
      notesUntouched,
    };

    return {
      benchmark: "cognition",
      version: BENCHMARK_VERSION,
      deterministic: true,
      gates,
      summary,
      metrics,
      overhead: {
        fused: {
          cycles: cyclesMain,
          applications: applicationsUsed,
          eventsPerCycle,
          notesTouched,
        },
        direct: {
          updates: directPathUpdates,
          events: directPathEvents,
          notesTouched: directNotesUntouched ? 0 : 1,
        },
        note: "Comparação mínima e honesta: apenas invariantes e overhead determinístico; sem alegação de ganho de inteligência ou desempenho.",
      },
    };
  } finally {
    try {
      store.close();
    } catch {
      // store já fechado em algum caminho de erro
    }
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const report = runCognitionBenchmark();
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.summary.ok ? 0 : 1;
}
