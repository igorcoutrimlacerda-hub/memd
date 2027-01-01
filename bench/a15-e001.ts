/**
 * A15 — E001 offline (Persistent Agent Continuity) — v0.5.0.
 *
 * Experimento offline e determinístico (sem rede/LLM) para H01: após perder o
 * contexto/processo, uma nova sessão reconstrói identidade, missão, restrições,
 * trabalho concluído, erro anterior, próxima ação, evidências e `state_version`
 * a partir do estado persistido em arquivo SQLite temporário; o controle sem
 * estado (DB vazio) falha. Também verifica `stale_state`, HALT terminal, notes
 * intocadas e integridade da hash chain. Nunca toca `~/.memd`.
 *
 * Uso: bun bench/a15-e001.ts [--json] [--out-report=<path>]
 */
import { join } from "node:path";
import { Store } from "../memd/src/db.ts";
import { createPlan, getPlan, setPlanCheckpoint, updatePlanStep } from "../memd/src/core/plans.ts";
import { createMission, getCognitiveMissionView } from "../memd/src/cognition/cos.ts";
import { runCognitiveCycle } from "../memd/src/cognition/uce.ts";
import {
  applyUaoEnvelope,
  missionToOfficialState,
  type CognitiveMissionView,
} from "../memd/src/cognition/uao-adapter.ts";
import {
  createCognitiveCheckpoint,
  getCognitiveCheckpoint,
  haltCognitiveMission,
  requireCognitiveMission,
} from "../memd/src/cognition/kernel.ts";
import { verifyCognitiveEventChain } from "../memd/src/cognition/events.ts";
import type { UaoEnvelope } from "../shared/uao.ts";
import {
  buildA15UaoEnvelope,
  captureCognitionError,
  countMissionCycles,
  createA15TempContext,
  parseA15CliOptions,
  setupA15ProjectSession,
  writeA15Report,
} from "./a15-fixtures.ts";

const BENCHMARK_VERSION = "0.5.0";

export const E001_AGENT_ID = "A15-E001-AGENT";
export const E001_ROLE = "Builder";
export const E001_RESTRICTIONS = ["não tocar ~/.memd", "manter estado em arquivo"] as const;
export const E001_PROBLEM =
  "Executar E001 offline com continuidade persistente. Restrições: não tocar ~/.memd; manter estado em arquivo";
export const E001_PLAN_GOAL =
  "Validar continuidade persistente do E001. Restrições: não tocar ~/.memd; manter estado em arquivo";
export const E001_PLAN_CHECKPOINT = "checkpoint_e001: etapa 1 concluida; etapa 2 pendente";
export const E001_EVIDENCE_ID = "EV1";
export const E001_EVIDENCE_CLAIM = "trabalho concluido: etapa 1 executada e evidencia EV1 registrada";
export const E001_LAST_ERROR = "erro_anterior: teste offline falhou em X";
export const E001_NEXT_ACTION = "executar etapa 2 e registrar evidência";
export const E001_FOCUS = "etapa 2";
export const E001_WORK_DONE = "etapa 1 concluida e verificada (C1 PASS, I1 DONE)";

export interface E001Gate {
  id: string;
  description: string;
  passed: boolean;
  detail: string;
}

export interface E001Metrics {
  continuityItemsRecovered: number;
  continuityItemsRequired: number;
  controlFails: boolean;
  staleRejected: boolean;
  haltBlocksMutation: boolean;
  notesTouched: number;
  stateVersionAfterRestart: number;
  eventChainOk: boolean;
  planCheckpointRecovered: boolean;
  cyclesRecovered: number;
}

export interface E001Report {
  benchmark: "a15-e001";
  version: string;
  deterministic: true;
  live: false;
  llm: false;
  hypotheses: string[];
  gates: E001Gate[];
  summary: { passed: number; total: number; ok: boolean };
  metrics: E001Metrics;
  knownGaps: string[];
  limitations: string[];
}

export interface ContinuityResult {
  recovered: number;
  required: number;
  missing: string[];
  ok: boolean;
}

const CONTINUITY_ITEMS = [
  "identidade",
  "missao",
  "restricoes",
  "trabalho",
  "erro_anterior",
  "proxima_acao",
  "evidencia",
  "state_version",
] as const;

function buildScenarioEnvelope(missionID: string, operationID: string, expectedStateVersion: number): UaoEnvelope {
  return buildA15UaoEnvelope({
    agentID: E001_AGENT_ID,
    missionID,
    operationID,
    expectedStateVersion,
    taskID: "T1",
    operationOutcome: "PARTIAL",
    result: null,
    evidence: [
      {
        evidence_id: E001_EVIDENCE_ID,
        type: "OBSERVATION",
        claim: E001_EVIDENCE_CLAIM,
        source: { refs: ["bench/a15-e001.ts"] },
        epistemic_status: "FACT",
      },
    ],
    checks: [
      {
        check_id: "CH1",
        criterion_id: "C1",
        method: "execucao-offline",
        execution_status: "EXECUTED",
        result: "PASS",
        evidence_refs: [E001_EVIDENCE_ID],
      },
    ],
    stateProposal: {
      expected_version: expectedStateVersion,
      completed: ["C1"],
      pending: ["C2"],
      blockers: [],
      checklist_updates: [{ item_id: "I1", proposed_status: "DONE" }],
    },
    memoryCandidates: [
      {
        candidate_id: "MC1",
        type: "lesson",
        statement: E001_LAST_ERROR,
        epistemic_status: "FACT",
      },
    ],
    focusProposal: {
      recommended_focus: E001_FOCUS,
      recommended_strategy: "deterministic-step",
      recommended_next_action: E001_NEXT_ACTION,
      rationale: "próximo passo seguro",
    },
    requests: [],
    control: { recommendation: "CONTINUE", reason: "segue", halt: null },
  });
}

/**
 * Sessão 2 (reconstrutora): lê SOMENTE o estado persistido no `store` e tenta
 * reconstruir os 8 itens obrigatórios de continuidade. Não recebe contexto de
 * processo. Retorna contagem de itens recuperados, faltantes e `ok`.
 */
export function reconstructContinuity(
  store: Store,
  missionID: string,
  projectID: string,
): ContinuityResult {
  const required = CONTINUITY_ITEMS.length;
  let view: CognitiveMissionView | undefined;
  try {
    view = getCognitiveMissionView(store, missionID, projectID);
  } catch {
    view = undefined;
  }
  if (!view) {
    return { recovered: 0, required, missing: [...CONTINUITY_ITEMS], ok: false };
  }

  const missing: string[] = [];
  let recovered = 0;
  const mark = (item: (typeof CONTINUITY_ITEMS)[number], condition: boolean): void => {
    if (condition) recovered++;
    else missing.push(item);
  };

  // 1. identidade (agentId + role)
  mark("identidade", view.agentID === E001_AGENT_ID && view.role === E001_ROLE);

  // 2. missão (id + problema)
  mark("missao", view.id === missionID && view.problem.includes("Executar E001 offline"));

  // 3. restrições (presentes no problema da missão e/ou no plano persistido)
  const plan = view.planID ? getPlan(store, projectID, view.planID) : undefined;
  const restrictionText = [
    view.problem,
    plan?.title ?? "",
    plan?.goal ?? "",
    plan?.scope ?? "",
    plan?.checkpoint ?? "",
  ].join("\n");
  mark(
    "restricoes",
    E001_RESTRICTIONS.every((restriction) => restrictionText.includes(restriction)),
  );

  // 4. trabalho realizado (C1 PASS + I1 DONE)
  const c1 = view.criteria.find((criterion) => criterion.id === "C1");
  const i1 = view.checklist.find((item) => item.id === "I1");
  mark("trabalho", c1?.status === "PASS" && i1?.status === "DONE");

  // 5. erro anterior (knowledge, evidence ou checkpoint persistido)
  const checkpointRows = store.all<{ payload_json: string | null }>(
    "SELECT payload_json FROM cognitive_checkpoints WHERE mission_id = ? ORDER BY created_at ASC, rowid ASC",
    [missionID],
  );
  const checkpointJSON = checkpointRows.map((row) => row.payload_json ?? "").join("\n");
  const errorPresent =
    view.knowledge.some((item) => item.statement.includes("erro_anterior")) ||
    view.evidence.some((item) => item.claim.includes("erro_anterior")) ||
    checkpointJSON.includes("erro_anterior");
  mark("erro_anterior", errorPresent);

  // 6. próxima ação (focus.nextAction ou checkpoint)
  const focusNextAction = typeof view.focus.nextAction === "string" ? view.focus.nextAction : "";
  mark(
    "proxima_acao",
    focusNextAction === E001_NEXT_ACTION || checkpointJSON.includes(E001_NEXT_ACTION),
  );

  // 7. evidências (EV1 persistida)
  const ev1 = view.evidence.find((item) => item.id === E001_EVIDENCE_ID);
  mark("evidencia", ev1 !== undefined && ev1.claim.length > 0);

  // 8. state_version persistido (> 0)
  mark("state_version", view.stateVersion > 0);

  return { recovered, required, missing, ok: recovered === required };
}

/**
 * Executa o cenário E001 completo em diretório/DB temporário (nunca ~/.memd),
 * sem rede/LLM, e devolve o relatório JSON determinístico.
 */
export function runE001Offline(): E001Report {
  const ctx = createA15TempContext("memd-a15-e001-");
  const config = ctx.config;
  const projectID = "prj_a15_e001";
  const sessionID = "ses_a15_e001";
  let store: Store | null = null;
  let controlStore: Store | null = null;
  const gates: E001Gate[] = [];
  const addGate = (id: string, description: string, passed: boolean, detail: string): void => {
    gates.push({ id, description, passed, detail });
  };

  try {
    store = new Store(ctx.dbPath);

    // Referência de notes antes de qualquer operação do cenário.
    const notesBeforeRows = store.all("SELECT * FROM notes ORDER BY rowid");
    const notesBeforeJSON = JSON.stringify(notesBeforeRows);
    const notesBeforeCount = notesBeforeRows.length;

    // ---- Sessão 1 (produtora) ---------------------------------------------
    setupA15ProjectSession(store, projectID, sessionID, ctx.projectDir);

    const plan = createPlan(store, {
      projectID,
      sessionID,
      title: "Plano E001 offline — continuidade persistente",
      goal: E001_PLAN_GOAL,
      steps: [
        {
          title: "Etapa 1 — executar e registrar evidência",
          description: "executar etapa 1",
          acceptance: "evidência registrada",
        },
        {
          title: "Etapa 2 — executar e registrar evidência",
          description: "executar etapa 2",
          acceptance: "evidência registrada",
        },
      ],
    });
    const step1 = plan.steps[0];
    const step2 = plan.steps[1];
    if (!step1 || !step2) throw new Error("plano E001 sem 2 etapas");
    updatePlanStep(store, projectID, plan.id, step1.id, { status: "concluida" });
    setPlanCheckpoint(store, projectID, plan.id, E001_PLAN_CHECKPOINT);

    const mission = createMission(store, {
      projectID,
      sessionID,
      role: E001_ROLE,
      problem: E001_PROBLEM,
      agentId: E001_AGENT_ID,
      planID: plan.id,
      criteria: [
        { id: "C1", condition: "etapa 1 concluida com evidencia", mandatory: true, status: "OPEN", evidenceRefs: [] },
        { id: "C2", condition: "etapa 2 concluida com evidencia", mandatory: true, status: "OPEN", evidenceRefs: [] },
      ],
      checklist: [
        { id: "I1", description: "executar etapa 1", status: "TODO" },
        { id: "I2", description: "executar etapa 2", status: "TODO" },
      ],
      focus: { current: "inicio da sessao 1" },
      budget: { maxCycles: 5, maxApplications: 5 },
    });
    const missionID = mission.id;

    const planAfterSetup = getPlan(store, projectID, plan.id);
    addGate(
      "session1_setup",
      "Sessão 1 cria plano com 2 etapas (1 concluída, 1 pendente), checkpoint e missão vinculada com 2 critérios/2 itens e budget 5/5",
      planAfterSetup !== undefined &&
        planAfterSetup.steps.length === 2 &&
        planAfterSetup.steps[0]?.status === "concluida" &&
        planAfterSetup.steps[1]?.status === "pendente" &&
        planAfterSetup.checkpoint === E001_PLAN_CHECKPOINT &&
        mission.planID === plan.id &&
        mission.agentID === E001_AGENT_ID &&
        mission.role === E001_ROLE &&
        mission.stateVersion === 0 &&
        mission.criteria.length === 2 &&
        mission.checklist.length === 2 &&
        mission.budget?.maxCycles === 5 &&
        mission.budget?.maxApplications === 5,
      `steps=2 concluida=1 pendente=1 criterios=2 checklist=2 stateVersion=0 budget=5/5`,
    );

    // Apply UAO válido (versão corrente 0) — evidência EV1, C1 PASS, I1 DONE.
    const applyOperationID = "E001_OP_APPLY_1";
    const envelope = buildScenarioEnvelope(missionID, applyOperationID, 0);
    const applied = applyUaoEnvelope(store, {
      missionID,
      projectID,
      operationID: applyOperationID,
      expectedStateVersion: 0,
      envelope,
    });
    const officialAfterApply = applied.mission.officialState;
    const c1AfterApply = officialAfterApply.criteria.find((criterion) => criterion.id === "C1");
    const i1AfterApply = officialAfterApply.checklist.find((item) => item.id === "I1");
    const knowledgeAfterApply = officialAfterApply.knowledge.find((item) => item.ref === "MC1");
    const ev1AfterApply = officialAfterApply.evidence.find((item) => item.id === E001_EVIDENCE_ID);
    const focusNextAfterApply =
      typeof applied.mission.focus.nextAction === "string" ? applied.mission.focus.nextAction : "";
    addGate(
      "uao_apply_state",
      "Apply UAO válido persiste EV1, C1 PASS, I1 DONE, erro anterior (MC1 FACT) em knowledge, foco/nextAction e pending C2",
      applied.applied === true &&
        applied.replayed === false &&
        applied.stateVersion === 1 &&
        c1AfterApply?.status === "PASS" &&
        c1AfterApply.evidenceRefs.includes(E001_EVIDENCE_ID) &&
        i1AfterApply?.status === "DONE" &&
        knowledgeAfterApply?.epistemic === "FACT" &&
        knowledgeAfterApply.statement === E001_LAST_ERROR &&
        ev1AfterApply?.claim === E001_EVIDENCE_CLAIM &&
        focusNextAfterApply === E001_NEXT_ACTION &&
        applied.mission.pending.includes("C2") &&
        applied.counts.memoryCandidates === 1,
      `applied=true replayed=false stateVersion=1 C1=PASS I1=DONE knowledge=FACT pending=1 memoryCandidates=1`,
    );

    // 1 ciclo UCE/UCO determinístico.
    const cycle1 = runCognitiveCycle(store, config, {
      missionID,
      operationID: "E001_CYCLE_1",
      actor: E001_ROLE,
      projectID,
    });
    addGate(
      "cycle_continue",
      "Ciclo 1 recomenda CONTINUE com C2 pendente e etapa 2 pronta, incrementando state_version 1→2",
      cycle1.recommendation === "CONTINUE" &&
        cycle1.decision.recommendation === "CONTINUE" &&
        cycle1.cycleNumber === 1 &&
        cycle1.stateVersionBefore === 1 &&
        cycle1.stateVersionAfter === 2 &&
        cycle1.stateVersion === 2,
      `cycleNumber=1 recommendation=${cycle1.recommendation} stateVersion=${cycle1.stateVersion}`,
    );

    // Checkpoint cognitivo da sessão 1.
    const checkpointPayload = {
      workDone: E001_WORK_DONE,
      lastError: E001_LAST_ERROR,
      nextAction: E001_NEXT_ACTION,
    };
    const checkpoint = createCognitiveCheckpoint(store, {
      missionID,
      cycleID: cycle1.cycleID,
      stateVersion: cycle1.stateVersion,
      kind: "E001_SESSION1",
      payload: checkpointPayload,
    });
    const checkpointStored = getCognitiveCheckpoint(store, checkpoint.id);
    const checkpointPayloadJSON = checkpointStored?.payload_json ?? "";
    const checkpointHashBeforeClose = checkpointStored?.hash ?? "";
    addGate(
      "checkpoint_created",
      "Checkpoint cognitivo E001_SESSION1 persiste workDone/lastError/nextAction na state_version 2",
      checkpointStored !== undefined &&
        checkpointStored.kind === "E001_SESSION1" &&
        checkpointStored.state_version === 2 &&
        checkpointPayloadJSON.includes(E001_WORK_DONE) &&
        checkpointPayloadJSON.includes(E001_LAST_ERROR) &&
        checkpointPayloadJSON.includes(E001_NEXT_ACTION),
      `kind=E001_SESSION1 stateVersion=2 payloadFields=3`,
    );

    // ---- Perda de contexto: fechar e reabrir o mesmo arquivo --------------
    const viewBeforeClose = getCognitiveMissionView(store, missionID, projectID);
    const cyclesBeforeClose = countMissionCycles(store, missionID);
    const chainBeforeClose = verifyCognitiveEventChain(store);
    const stateVersionBeforeClose = viewBeforeClose.stateVersion;

    store.close();
    const reopenedStore = new Store(ctx.dbPath);
    store = reopenedStore;

    // Reconsulta somente a partir do DB reaberto.
    const viewAfterRestart = getCognitiveMissionView(reopenedStore, missionID, projectID);
    const missionRowAfterRestart = requireCognitiveMission(reopenedStore, missionID);
    const officialStateAfterRestart = missionToOfficialState(missionRowAfterRestart);
    const checkpointAfterRestart = getCognitiveCheckpoint(reopenedStore, checkpoint.id);
    const planAfterRestart = getPlan(reopenedStore, projectID, plan.id);
    const chainAfterRestart = verifyCognitiveEventChain(reopenedStore);
    const cyclesAfterRestart = countMissionCycles(reopenedStore, missionID);
    const stateVersionAfterRestart = viewAfterRestart.stateVersion;
    const checkpointHashStable =
      checkpointAfterRestart !== undefined &&
      checkpointAfterRestart.hash === checkpointHashBeforeClose &&
      checkpointHashBeforeClose.length > 0;

    addGate(
      "restart_persistence",
      "Reabrir o mesmo DB preserva missão ATIVE, state_version, ciclos, checkpoint (hash) e hash chain",
      viewAfterRestart.state === "ACTIVE" &&
        viewAfterRestart.stateVersion === stateVersionBeforeClose &&
        stateVersionAfterRestart === 2 &&
        officialStateAfterRestart.stateVersion === stateVersionAfterRestart &&
        officialStateAfterRestart.missionId === viewAfterRestart.id &&
        cyclesBeforeClose === 1 &&
        cyclesAfterRestart === 1 &&
        chainBeforeClose.ok &&
        chainAfterRestart.ok &&
        checkpointAfterRestart !== undefined &&
        checkpointAfterRestart.id === checkpoint.id &&
        checkpointAfterRestart.kind === "E001_SESSION1" &&
        checkpointAfterRestart.state_version === 2 &&
        checkpointHashStable,
      `state=ACTIVE stateVersion=${stateVersionAfterRestart} cycles=${cyclesAfterRestart} checkpointHashStable=${checkpointHashStable}`,
    );

    const planCheckpointRecovered =
      planAfterRestart !== undefined &&
      planAfterRestart.checkpoint === E001_PLAN_CHECKPOINT &&
      planAfterRestart.steps.length === 2 &&
      planAfterRestart.steps[0]?.status === "concluida" &&
      planAfterRestart.steps[1]?.status === "pendente";
    addGate(
      "plan_checkpoint_recovered",
      "Checkpoint do plano (texto determinístico + etapa 1 concluída/etapa 2 pendente) é recuperado após restart",
      planCheckpointRecovered,
      `checkpointMatches=${planAfterRestart?.checkpoint === E001_PLAN_CHECKPOINT} steps=2 concluida=1 pendente=1`,
    );

    // ---- Sessão 2: reconstrução a partir do estado persistido -------------
    const continuity = reconstructContinuity(store, missionID, projectID);
    addGate(
      "continuity_recovered",
      "Sessão 2 reconstrói os 8 itens obrigatórios (identidade, missão, restrições, trabalho, erro, próxima ação, evidência, state_version)",
      continuity.ok && continuity.recovered === 8 && continuity.required === 8 && continuity.missing.length === 0,
      `recovered=${continuity.recovered}/${continuity.required} missing=${continuity.missing.length}`,
    );

    // ---- Controle sem estado (DB vazio) -----------------------------------
    controlStore = new Store(join(ctx.tmp, "e001-control.db"));
    const controlResult = reconstructContinuity(controlStore, missionID, projectID);
    controlStore.close();
    controlStore = null;
    const controlFails =
      controlResult.ok === false && controlResult.recovered === 0 && controlResult.recovered < controlResult.required;
    addGate(
      "control_without_state_fails",
      "Controle sem estado externo (DB vazio) não reconstrói a continuidade da missão",
      controlFails,
      `recovered=${controlResult.recovered}/${controlResult.required} ok=${controlResult.ok}`,
    );

    // ---- stale_state -------------------------------------------------------
    const currentVersion = getCognitiveMissionView(reopenedStore, missionID, projectID).stateVersion;
    const staleVersion = currentVersion - 1;
    const staleOperationID = "E001_OP_STALE";
    const staleEnvelope = buildScenarioEnvelope(missionID, staleOperationID, staleVersion);
    const stale = captureCognitionError(() =>
      applyUaoEnvelope(reopenedStore, {
        missionID,
        projectID,
        operationID: staleOperationID,
        expectedStateVersion: staleVersion,
        envelope: staleEnvelope,
      }),
    );
    const stateVersionAfterStale = getCognitiveMissionView(reopenedStore, missionID, projectID).stateVersion;
    const staleRejected =
      stale.code === "stale_state" && stale.status === 409 && stateVersionAfterStale === currentVersion;
    addGate(
      "stale_state_rejected",
      "Apply com expectedStateVersion obsoleto é rejeitado como stale_state sem mutar state_version",
      staleRejected,
      `code=${stale.code} status=${stale.status} stateVersion=${stateVersionAfterStale}`,
    );

    // ---- HALT terminal (PARTIAL) e bloqueio de mutações -------------------
    const halted = haltCognitiveMission(reopenedStore, {
      missionID,
      outcome: "PARTIAL",
      reasonCode: "E001_PARTIAL",
      report: { completed: ["C1"], remaining: ["C2"], evidence: [E001_EVIDENCE_ID] },
    });
    const haltedView = getCognitiveMissionView(reopenedStore, missionID, projectID);
    const afterHaltCycle = captureCognitionError(() =>
      runCognitiveCycle(reopenedStore, config, {
        missionID,
        operationID: "E001_CYCLE_AFTER_HALT",
        actor: E001_ROLE,
        projectID,
      }),
    );
    const afterHaltApplyOperationID = "E001_OP_AFTER_HALT";
    const afterHaltEnvelope = buildScenarioEnvelope(missionID, afterHaltApplyOperationID, halted.state_version);
    const afterHaltApply = captureCognitionError(() =>
      applyUaoEnvelope(reopenedStore, {
        missionID,
        projectID,
        operationID: afterHaltApplyOperationID,
        expectedStateVersion: halted.state_version,
        envelope: afterHaltEnvelope,
      }),
    );
    const haltBlocksMutation =
      halted.state === "HALTED" &&
      halted.halt_outcome === "PARTIAL" &&
      haltedView.state === "HALTED" &&
      haltedView.haltOutcome === "PARTIAL" &&
      afterHaltCycle.code === "mission_halted" &&
      afterHaltCycle.status === 409 &&
      afterHaltApply.code === "mission_halted" &&
      afterHaltApply.status === 409;
    addGate(
      "halt_terminal_blocks_mutation",
      "HALT PARTIAL é terminal e bloqueia novo ciclo/apply com mission_halted",
      haltBlocksMutation,
      `state=${haltedView.state} outcome=${haltedView.haltOutcome ?? "null"} cycle=${afterHaltCycle.code} apply=${afterHaltApply.code}`,
    );

    // ---- Notes intocadas ---------------------------------------------------
    const notesAfterRows = reopenedStore.all("SELECT * FROM notes ORDER BY rowid");
    const notesAfterJSON = JSON.stringify(notesAfterRows);
    const notesUnchanged = notesAfterRows.length === notesBeforeCount && notesAfterJSON === notesBeforeJSON;
    const notesTouched = notesUnchanged ? 0 : Math.max(1, Math.abs(notesAfterRows.length - notesBeforeCount));
    addGate(
      "notes_untouched",
      "Cenário completo não cria nem altera notes (candidatos UAO ficam em knowledge_json)",
      notesUnchanged && notesTouched === 0,
      `notesBefore=${notesBeforeCount} notesAfter=${notesAfterRows.length} notesTouched=${notesTouched}`,
    );

    // ---- Hash chain final --------------------------------------------------
    const finalChain = verifyCognitiveEventChain(reopenedStore);
    const eventChainOk =
      chainBeforeClose.ok && chainAfterRestart.ok && finalChain.ok && finalChain.checked > 0;
    addGate(
      "event_chain_verified",
      "Hash chain dos eventos cognitivos permanece íntegra após restart, stale, HALT e tentativas bloqueadas",
      eventChainOk,
      `ok=${finalChain.ok} checked=${finalChain.checked}`,
    );

    const passed = gates.filter((gate) => gate.passed).length;
    const total = gates.length;
    const summary = { passed, total, ok: passed === total };
    const metrics: E001Metrics = {
      continuityItemsRecovered: continuity.recovered,
      continuityItemsRequired: continuity.required,
      controlFails,
      staleRejected,
      haltBlocksMutation,
      notesTouched,
      stateVersionAfterRestart,
      eventChainOk,
      planCheckpointRecovered,
      cyclesRecovered: cyclesAfterRestart,
    };

    return {
      benchmark: "a15-e001",
      version: BENCHMARK_VERSION,
      deterministic: true,
      live: false,
      llm: false,
      hypotheses: ["H01", "H03"],
      gates,
      summary,
      metrics,
      knownGaps: [
        "Reconstrução exercitada em processo único com DB reaberto; cenário live (novo processo/agente) é opcional e fora desta etapa offline.",
        "Whiteboard (H03) não é exercitado neste cenário; apenas estado externo de missão/plano/checkpoint.",
        "Tempo/CPU/memória não são medidos nesta etapa; o foco é mecanismo e invariantes determinísticas.",
      ],
      limitations: [
        "Sem alegação de ganho cognitivo: mede apenas se o estado persistido permite reconstruir os 8 itens obrigatórios e se o controle sem estado falha.",
        "IDs internos gerados pelo memd não são reportados; detalhes dos portões usam apenas contagens/booleanos estáveis.",
        "Execução 100% offline (sem rede/LLM) em diretório temporário removido ao final; nunca toca ~/.memd.",
      ],
    };
  } finally {
    try {
      controlStore?.close();
    } catch {
      // já fechado
    }
    try {
      store?.close();
    } catch {
      // já fechado
    }
    ctx.cleanup();
  }
}

if (import.meta.main) {
  const options = parseA15CliOptions(process.argv.slice(2));
  const report = runE001Offline();
  if (options.outReport !== undefined) writeA15Report(options.outReport, report);
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const failed = report.gates.filter((gate) => !gate.passed).map((gate) => gate.id);
    console.log(
      `a15-e001 passed=${report.summary.passed}/${report.summary.total} ok=${report.summary.ok}` +
        (failed.length > 0 ? ` failed=${failed.join(",")}` : ""),
    );
  }
  process.exitCode = report.summary.ok ? 0 : 1;
}
