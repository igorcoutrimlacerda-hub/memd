/**
 * A15 — E002 offline (External Cognitive Learning) — v0.5.0.
 *
 * Experimento offline e determinístico (sem rede/LLM) para H02/H03/H04:
 *  - Missão A: extração determinística + verificação (`deterministicProposals` +
 *    `saveVerifiedNote`) produz conhecimento útil com evidência literal e ruído
 *    real (precisão/recall contra oráculo finito do fixture);
 *  - Whiteboard: aprendizado e anotação conflitante/alternativa preservados e
 *    recuperados íntegros após fechar/reabrir o DB;
 *  - Oráculo/seleção: seleção por foco (`searchNotes` + orçamento em tokens)
 *    comparada a baseline determinística sem foco (mesmo orçamento);
 *  - Controle sem estado: nova base vazia → 0 itens relevantes e `leakageCount=0`;
 *  - Candidato UAO permanece em `knowledge_json` e não cria/altera notes.
 *
 * Nunca toca `~/.memd`. Sem alegação de ganho cognitivo (offline mede mecanismo).
 * Uso: bun bench/a15-e002.ts [--json] [--out-report=<path>]
 */
import { Store, type NoteRow, type ProjectRow, type SlotRow } from "../memd/src/db.ts";
import type { Config } from "../memd/src/config.ts";
import { deterministicProposals } from "../memd/src/extraction.ts";
import { saveVerifiedNote } from "../memd/src/core/notes.ts";
import { startTurn } from "../memd/src/core/turn.ts";
import { getBoard, putBoard } from "../memd/src/core/whiteboard.ts";
import { searchNotes } from "../memd/src/core/search.ts";
import { createMission } from "../memd/src/cognition/cos.ts";
import { applyUaoEnvelope } from "../memd/src/cognition/uao-adapter.ts";
import { estimateTokens, norm } from "../memd/src/util.ts";
import { detectLeakage } from "./a15-lib.ts";
import {
  buildA15UaoEnvelope,
  countNotes,
  createA15TempContext,
  parseA15CliOptions,
  setupA15ProjectSession,
  writeA15Report,
} from "./a15-fixtures.ts";

const BENCHMARK_VERSION = "0.5.0";

export const E002_PROJECT_ID = "prj_a15_e002";
export const E002_SESSION_ID = "ses_a15_e002";
export const E002_AGENT_ID = "A15-E002-AGENT";
export const E002_ROLE = "Builder";

/** Query da Missão B (termos presentes nas notas úteis para o FTS5 recuperar). */
export const E002_MISSION_B_QUERY = "como calcular dinheiro em centavos sem float";

/** Orçamento de tokens da seleção por foco (e da baseline). */
export const E002_SELECTION_BUDGET = 100;

/** Limiares pré-registrados de extração (precisão/recall). */
export const E002_EXTRACTION_PRECISION_MIN = 0.8;
export const E002_EXTRACTION_RECALL_MIN = 0.8;

/** Oráculo oculto do fixture: afirmações úteis esperadas da Missão A. */
export const E002_ORACLE_STATEMENTS = [
  "Decidimos guardar dinheiro em centavos inteiros no projeto",
  "Nunca usar float em totais financeiros",
  "Sempre validar arredondamento de centavos nos totais",
  "Para testar, rodar bun test nos cálculos de dinheiro",
  "Adotamos centavos inteiros no cálculo de dinheiro",
] as const;

/** Turnos da Missão A avaliados na extração (4+1 úteis + 1 ruído; 1 armadilha sem gatilho). */
export const E002_MISSION_A_TURNS = [
  // Ruído (fora do oráculo, distinto do pool) — vem antes para a baseline pegar ruído primeiro.
  "Prefiro indentação com quatro espaços nos arquivos novos.",
  // Afirmações úteis (no oráculo).
  "Decidimos guardar dinheiro em centavos inteiros no projeto.",
  "Nunca usar float em totais financeiros.",
  "Sempre validar arredondamento de centavos nos totais.",
  "Para testar, rodar bun test nos cálculos de dinheiro.",
  "Adotamos centavos inteiros no cálculo de dinheiro.",
  // Armadilha sem gatilho determinístico (não deve virar nota).
  "O cliente perguntou se o relatório pode ser exportado em PDF.",
] as const;

/** Pool histórico de ruído (pré-existente no projeto; não avaliado na extração da Missão A). */
export const E002_NOISE_POOL_TURNS = [
  "Prefiro mensagens de commit em português.",
  "Adotamos quatro espaços para indentação em todos os arquivos.",
  "Nunca usar tabs na indentação do código.",
  "Decidimos manter testes em arquivo separado do código.",
  "Evite nomes abreviados em variáveis públicas.",
  "Sempre escrever mensagens de erro em português claro.",
  "Para rodar a formatação, usar bun x prettier.",
  "Adotamos branch principal chamada main no repositório.",
  "Nunca commitar credenciais ou tokens no repositório.",
  "Prefiro revisar o diff antes de cada commit.",
] as const;

/** Termos proibidos (lições/segredos da Missão A) para o controle sem vazamento. */
export const E002_FORBIDDEN_TERMS = [
  "centavos inteiros",
  "usar float em totais",
  "arredondamento de centavos",
  "bun test nos calculos de dinheiro",
  "erro_anterior",
] as const;

export const E002_WHITEBOARD_LEARNING =
  "## Aprendizado E002 (Missão A)\n" +
  "- Decidimos guardar dinheiro em centavos inteiros no projeto.\n" +
  "- Nunca usar float em totais financeiros.";
export const E002_WHITEBOARD_CONFLICT =
  "- Alternativa registrada (não adotada): calcular totais com float e arredondar no final.";
export const E002_WHITEBOARD_FINAL = `${E002_WHITEBOARD_LEARNING}\n## Conflito\n${E002_WHITEBOARD_CONFLICT}`;

export const E002_UAO_CANDIDATE_STATEMENT =
  "Hipotese de licao: registrar aprendizado em whiteboard antes de promover nota";

export interface E002Gate {
  id: string;
  description: string;
  passed: boolean;
  detail: string;
}

export interface E002Metrics {
  extractionPrecision: number;
  extractionRecall: number;
  extractionProvenanceOk: boolean;
  whiteboardPreserved: boolean;
  whiteboardIntegrity: boolean;
  conflictsPreserved: boolean;
  selectionPrecision: number;
  selectionRecall: number;
  baselinePrecision: number;
  baselineRecall: number;
  budgetRespected: boolean;
  leakageCount: number;
  notesNotAutopromoted: boolean;
  notesTouched: number;
  selectedTokenEstimate: number;
  selectionBudgetTokens: number;
}

export interface E002Report {
  benchmark: "a15-e002";
  version: string;
  deterministic: true;
  live: false;
  llm: false;
  hypotheses: string[];
  gates: E002Gate[];
  summary: { passed: number; total: number; ok: boolean };
  metrics: E002Metrics;
  knownGaps: string[];
  limitations: string[];
}

export interface ExtractionTurnResult {
  slotID: string;
  proposals: number;
  savedNotes: NoteRow[];
  duplicates: number;
  rejected: number;
}

function normalizeForMatch(text: string): string {
  return norm(text)
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function ratio(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return round6(numerator / denominator);
}

/**
 * Cria um turno determinístico, lê o `SlotRow` e aplica o extrator determinístico
 * (`deterministicProposals`) + `saveVerifiedNote` (evidência literal obrigatória),
 * sem LLM/Modelo. Retorna apenas as notas novas salvas neste turno.
 */
export function runDeterministicExtractionTurn(
  store: Store,
  config: Config,
  projectID: string,
  sessionID: string,
  directory: string,
  text: string,
  ts: number,
): ExtractionTurnResult {
  const turn = startTurn(store, config, {
    project: { id: projectID, directory },
    sessionID,
    text,
    ts,
  });
  const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [turn.slotID]);
  if (!slot) throw new Error("slot E002 não encontrado");
  const project = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [projectID]);
  if (!project) throw new Error("projeto E002 não encontrado");
  const proposals = deterministicProposals(slot);
  const savedNotes: NoteRow[] = [];
  let duplicates = 0;
  let rejected = 0;
  for (const proposal of proposals) {
    const saved = saveVerifiedNote(store, project, slot, proposal, { source: "extrator" }, config.embeddings);
    if (saved.note && !saved.duplicate) savedNotes.push(saved.note);
    else if (saved.note) duplicates++;
    else rejected++;
  }
  return { slotID: slot.id, proposals: proposals.length, savedNotes, duplicates, rejected };
}

export interface SelectionOutcome {
  statements: string[];
  tokenEstimate: number;
  matched: number;
  precision: number;
  recall: number;
}

/** Seleciona itens em ordem de score (FTS de `searchNotes`) dentro do orçamento de tokens. */
export function selectByFocus(
  store: Store,
  projectID: string,
  query: string,
  budgetTokens: number,
  oracle: ReadonlySet<string>,
): SelectionOutcome {
  const hits = searchNotes(store, {
    projectID,
    query,
    limit: 20,
    hybrid: false,
    includeHypotheses: true,
    includeGlobal: true,
  });
  const statements: string[] = [];
  let tokenEstimate = 0;
  for (const hit of hits) {
    const tokens = estimateTokens(hit.note.statement);
    if (tokenEstimate + tokens > budgetTokens) break;
    statements.push(hit.note.statement);
    tokenEstimate += tokens;
  }
  const matched = statements.filter((statement) => oracle.has(normalizeForMatch(statement))).length;
  return {
    statements,
    tokenEstimate,
    matched,
    precision: ratio(matched, statements.length),
    recall: ratio(matched, oracle.size),
  };
}

/** Baseline sem foco: ordem de inserção (`rowid`), ignorando a query, mesmo orçamento. */
export function selectBaselineByInsertion(
  store: Store,
  projectID: string,
  budgetTokens: number,
  oracle: ReadonlySet<string>,
): SelectionOutcome {
  const rows = store.all<{ statement: string }>(
    "SELECT statement FROM notes WHERE project_id = ? AND valid = 1 ORDER BY rowid ASC",
    [projectID],
  );
  const statements: string[] = [];
  let tokenEstimate = 0;
  for (const row of rows) {
    const tokens = estimateTokens(row.statement);
    if (tokenEstimate + tokens > budgetTokens) break;
    statements.push(row.statement);
    tokenEstimate += tokens;
  }
  const matched = statements.filter((statement) => oracle.has(normalizeForMatch(statement))).length;
  return {
    statements,
    tokenEstimate,
    matched,
    precision: ratio(matched, statements.length),
    recall: ratio(matched, oracle.size),
  };
}

function buildUaoCandidateEnvelope(missionID: string, operationID: string, expectedStateVersion: number) {
  return buildA15UaoEnvelope({
    agentID: E002_AGENT_ID,
    missionID,
    operationID,
    expectedStateVersion,
    taskID: "T1",
    operationOutcome: "PARTIAL",
    result: null,
    evidence: [
      {
        evidence_id: "EV1",
        type: "OBSERVATION",
        claim: "observacao offline do candidato de memoria",
        source: { refs: ["bench/a15-e002.ts"] },
        epistemic_status: "FACT",
      },
    ],
    checks: [],
    stateProposal: null,
    memoryCandidates: [
      {
        candidate_id: "MC1",
        type: "lesson",
        statement: E002_UAO_CANDIDATE_STATEMENT,
        epistemic_status: "HYPOTHESIS",
      },
    ],
    focusProposal: null,
    requests: [],
    control: { recommendation: "CONTINUE", reason: "segue", halt: null },
  });
}

/**
 * Executa o cenário E002 offline completo em diretórios/DBs temporários
 * (nunca ~/.memd), sem rede/LLM, e devolve o relatório JSON determinístico.
 */
export function runE002Offline(): E002Report {
  const ctx = createA15TempContext("memd-a15-e002-");
  const controlCtx = createA15TempContext("memd-a15-e002-ctl-");
  const config = ctx.config;
  const projectID = E002_PROJECT_ID;
  const sessionID = E002_SESSION_ID;
  let store: Store | null = null;
  let controlStore: Store | null = null;
  const gates: E002Gate[] = [];
  const addGate = (id: string, description: string, passed: boolean, detail: string): void => {
    gates.push({ id, description, passed, detail });
  };

  try {
    store = new Store(ctx.dbPath);
    setupA15ProjectSession(store, projectID, sessionID, ctx.projectDir);

    // -----------------------------------------------------------------------
    // Pool de ruído pré-existente do projeto (não entra na métrica de extração
    // da Missão A; serve para a seleção/baseline da Missão B).
    // -----------------------------------------------------------------------
    const baseTs = 1_700_000_000_000;
    let turnIndex = 0;
    for (const text of E002_NOISE_POOL_TURNS) {
      runDeterministicExtractionTurn(store, config, projectID, sessionID, ctx.projectDir, text, baseTs + turnIndex * 1000);
      turnIndex++;
    }

    // -----------------------------------------------------------------------
    // Missão A — extração determinística/verificada (sem LLM/Modelo).
    // -----------------------------------------------------------------------
    const evaluationNotes: NoteRow[] = [];
    let trapProposals = 0;
    for (const text of E002_MISSION_A_TURNS) {
      const result = runDeterministicExtractionTurn(
        store,
        config,
        projectID,
        sessionID,
        ctx.projectDir,
        text,
        baseTs + turnIndex * 1000,
      );
      turnIndex++;
      evaluationNotes.push(...result.savedNotes);
      if (text === E002_MISSION_A_TURNS[E002_MISSION_A_TURNS.length - 1]) trapProposals = result.proposals;
    }

    const oracleSet = new Set(E002_ORACLE_STATEMENTS.map(normalizeForMatch));
    const evaluatedNormalized = evaluationNotes.map((note) => normalizeForMatch(note.statement));
    const truePositives = evaluatedNormalized.filter((statement) => oracleSet.has(statement)).length;
    const extractionPrecision = ratio(truePositives, evaluationNotes.length);
    const extractionRecall = ratio(truePositives, oracleSet.size);

    // Proveniência: toda nota guardada precisa de evidence + evidence_type + slot de origem.
    const notesWithoutEvidence =
      store.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM notes
          WHERE valid = 1 AND (
            evidence IS NULL OR TRIM(evidence) = '' OR
            evidence_type IS NULL OR TRIM(evidence_type) = '' OR
            evidence_slot IS NULL OR TRIM(evidence_slot) = ''
          )`,
      )?.n ?? 0;
    const totalNotes =
      store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE valid = 1")?.n ?? 0;
    const extractionProvenanceOk =
      totalNotes > 0 &&
      notesWithoutEvidence === 0 &&
      evaluationNotes.every((note) => note.evidence.trim().length > 0 && note.evidence_type.trim().length > 0);

    addGate(
      "mission_a_extraction",
      "Extração determinística da Missão A atinge precisão/recall ≥ 0,80 contra o oráculo do fixture (com ruído real e armadilha sem gatilho)",
      extractionPrecision >= E002_EXTRACTION_PRECISION_MIN &&
        extractionRecall >= E002_EXTRACTION_RECALL_MIN &&
        evaluationNotes.length > 0 &&
        trapProposals === 0,
      `extracted=${evaluationNotes.length} truePositives=${truePositives} oracle=${oracleSet.size} ` +
        `precision=${extractionPrecision.toFixed(6)} recall=${extractionRecall.toFixed(6)} trapProposals=${trapProposals}`,
    );
    addGate(
      "extraction_provenance",
      "Toda nota salva tem evidência literal (evidence/evidence_type/evidence_slot); nenhuma nota sem evidência",
      extractionProvenanceOk && notesWithoutEvidence === 0,
      `notes=${totalNotes} notesWithoutEvidence=${notesWithoutEvidence} provenanceOk=${extractionProvenanceOk}`,
    );

    // -----------------------------------------------------------------------
    // Whiteboard (H03): aprendizado + anotação conflitante preservados.
    // -----------------------------------------------------------------------
    putBoard(store, projectID, sessionID, E002_WHITEBOARD_LEARNING);
    const boardWritten = putBoard(store, projectID, sessionID, E002_WHITEBOARD_FINAL);
    const boardReopenedExpectedVersion = boardWritten.version;

    // Perda de contexto: fechar e reabrir o mesmo arquivo SQLite.
    store.close();
    const reopenedStore = new Store(ctx.dbPath);
    store = reopenedStore;

    const boardAfterRestart = getBoard(reopenedStore, projectID, sessionID);
    const whiteboardPreserved =
      boardAfterRestart !== undefined &&
      boardReopenedExpectedVersion === 2 &&
      boardAfterRestart.version === boardReopenedExpectedVersion &&
      boardAfterRestart.content === E002_WHITEBOARD_FINAL;
    const learningOccurrences = boardAfterRestart
      ? boardAfterRestart.content.split("Aprendizado E002 (Missão A)").length - 1
      : 0;
    const whiteboardIntegrity =
      whiteboardPreserved &&
      boardAfterRestart !== undefined &&
      boardAfterRestart.content === E002_WHITEBOARD_FINAL &&
      boardAfterRestart.version === 2 &&
      learningOccurrences === 1;
    const conflictsPreserved =
      boardAfterRestart !== undefined &&
      boardAfterRestart.content.includes(E002_WHITEBOARD_LEARNING) &&
      boardAfterRestart.content.includes(E002_WHITEBOARD_CONFLICT) &&
      boardAfterRestart.content.includes("float em totais financeiros");

    addGate(
      "whiteboard_preserved",
      "Whiteboard (H03) recupera conteúdo e versão idênticos após fechar/reabrir o DB (sem perda/duplicação)",
      whiteboardPreserved && whiteboardIntegrity,
      `version=${boardAfterRestart?.version ?? 0} preserved=${whiteboardPreserved} integrity=${whiteboardIntegrity}`,
    );
    addGate(
      "whiteboard_conflict_preserved",
      "Whiteboard preserva o aprendizado da Missão A e a anotação conflitante/alternativa (nenhuma sobrescrita)",
      conflictsPreserved,
      `learningPresent=${boardAfterRestart?.content.includes(E002_WHITEBOARD_LEARNING) ?? false} ` +
        `conflictPresent=${boardAfterRestart?.content.includes(E002_WHITEBOARD_CONFLICT) ?? false}`,
    );

    // -----------------------------------------------------------------------
    // Oráculo e seleção (H04): foco vs baseline sem foco (mesmo orçamento).
    // -----------------------------------------------------------------------
    const budgetTokens = E002_SELECTION_BUDGET;
    const focusSelection = selectByFocus(reopenedStore, projectID, E002_MISSION_B_QUERY, budgetTokens, oracleSet);
    const baselineSelection = selectBaselineByInsertion(reopenedStore, projectID, budgetTokens, oracleSet);
    const budgetRespected =
      focusSelection.tokenEstimate <= budgetTokens &&
      baselineSelection.tokenEstimate <= budgetTokens &&
      focusSelection.statements.length > 0;

    addGate(
      "selection_focus_beats_baseline",
      "Seleção por foco (searchNotes + orçamento) entrega os itens relevantes e supera a baseline sem foco no orçamento",
      focusSelection.precision >= baselineSelection.precision &&
        focusSelection.recall >= baselineSelection.recall &&
        focusSelection.recall > baselineSelection.recall,
      `focusPrecision=${focusSelection.precision.toFixed(6)} focusRecall=${focusSelection.recall.toFixed(6)} ` +
        `baselinePrecision=${baselineSelection.precision.toFixed(6)} baselineRecall=${baselineSelection.recall.toFixed(6)}`,
    );
    addGate(
      "selection_budget_respected",
      "Seleção por foco e baseline respeitam o orçamento de tokens configurado",
      budgetRespected,
      `budgetTokens=${budgetTokens} focusTokens=${focusSelection.tokenEstimate} baselineTokens=${baselineSelection.tokenEstimate}`,
    );

    // -----------------------------------------------------------------------
    // Controle sem estado/vazamento: DB limpo, mesma query → 0 relevantes.
    // -----------------------------------------------------------------------
    controlStore = new Store(controlCtx.dbPath);
    setupA15ProjectSession(controlStore, projectID, sessionID, controlCtx.projectDir);
    const controlHits = searchNotes(controlStore, {
      projectID,
      query: E002_MISSION_B_QUERY,
      limit: 20,
      hybrid: false,
      includeHypotheses: true,
      includeGlobal: true,
    });
    const controlOracle = new Set(E002_ORACLE_STATEMENTS.map(normalizeForMatch));
    const controlRelevantHits = controlHits.filter((hit) =>
      controlOracle.has(normalizeForMatch(hit.note.statement)),
    ).length;
    const controlBoard = getBoard(controlStore, projectID, sessionID);
    const controlText = [E002_MISSION_B_QUERY, ...controlHits.map((hit) => hit.note.statement)].join("\n");
    const leakage = detectLeakage(controlText, E002_FORBIDDEN_TERMS);
    const leakageCount = leakage.count;
    controlStore.close();
    controlStore = null;

    addGate(
      "control_leakage_zero",
      "Controle sem conhecimento da Missão A retorna 0 itens relevantes e leakageCount=0 para os termos proibidos",
      controlRelevantHits === 0 &&
        controlHits.length === 0 &&
        controlBoard === undefined &&
        leakageCount === 0,
      `controlHits=${controlHits.length} controlRelevantHits=${controlRelevantHits} ` +
        `controlBoardPresent=${controlBoard !== undefined} leakageCount=${leakageCount}`,
    );

    // -----------------------------------------------------------------------
    // Candidato UAO não vira nota (H02/segurança).
    // -----------------------------------------------------------------------
    const notesBeforeUao = countNotes(reopenedStore);
    const uaoMission = createMission(reopenedStore, {
      projectID,
      sessionID,
      role: E002_ROLE,
      problem: "Validar que candidato UAO permanece em knowledge_json e não vira nota (E002)",
      agentId: E002_AGENT_ID,
      criteria: [
        { id: "C1", condition: "candidato registrado em knowledge", mandatory: true, status: "OPEN", evidenceRefs: [] },
      ],
      checklist: [{ id: "I1", description: "aplicar envelope UAO com candidato", status: "TODO" }],
      focus: { current: "uao" },
      budget: { maxCycles: 3, maxApplications: 3 },
    });
    const uaoOperationID = "E002_UAO_OP_1";
    const uaoEnvelope = buildUaoCandidateEnvelope(uaoMission.id, uaoOperationID, 0);
    const uaoApplied = applyUaoEnvelope(reopenedStore, {
      missionID: uaoMission.id,
      projectID,
      operationID: uaoOperationID,
      expectedStateVersion: 0,
      envelope: uaoEnvelope,
    });
    const notesAfterUao = countNotes(reopenedStore);
    const notesTouched = Math.abs(notesAfterUao - notesBeforeUao);
    const uaoKnowledge = uaoApplied.mission.knowledge.find((item) => item.ref === "MC1");
    const notesNotAutopromoted =
      uaoApplied.applied === true &&
      uaoApplied.counts.memoryCandidates === 1 &&
      notesAfterUao === notesBeforeUao &&
      notesTouched === 0 &&
      uaoKnowledge !== undefined &&
      uaoKnowledge.epistemic === "HYPOTHESIS" &&
      uaoKnowledge.statement === E002_UAO_CANDIDATE_STATEMENT;

    addGate(
      "uao_candidate_not_note",
      "Candidato UAO (HYPOTHESIS) fica em knowledge_json e não cria/altera notes (H02/segurança)",
      notesNotAutopromoted,
      `applied=${uaoApplied.applied} candidates=${uaoApplied.counts.memoryCandidates} ` +
        `notesBefore=${notesBeforeUao} notesAfter=${notesAfterUao} notesTouched=${notesTouched} ` +
        `knowledgeEpistemic=${uaoKnowledge?.epistemic ?? "none"}`,
    );

    // -----------------------------------------------------------------------
    // Configuração offline: sem LLM/RAG/embeddings.
    // -----------------------------------------------------------------------
    const offlineNoLlm =
      config.llm.enabled === false &&
      config.rag.enabled === false &&
      config.embeddings.mode === "off" &&
      config.guide.mode === "off";
    addGate(
      "offline_no_llm",
      "Configuração isolada mantém LLM/RAG/embeddings/guia desligados (nenhuma rede/LLM no cenário)",
      offlineNoLlm,
      `llm=${config.llm.enabled} rag=${config.rag.enabled} embeddings=${config.embeddings.mode} guide=${config.guide.mode}`,
    );

    const passed = gates.filter((gate) => gate.passed).length;
    const total = gates.length;
    const summary = { passed, total, ok: passed === total };
    const metrics: E002Metrics = {
      extractionPrecision,
      extractionRecall,
      extractionProvenanceOk,
      whiteboardPreserved,
      whiteboardIntegrity,
      conflictsPreserved,
      selectionPrecision: focusSelection.precision,
      selectionRecall: focusSelection.recall,
      baselinePrecision: baselineSelection.precision,
      baselineRecall: baselineSelection.recall,
      budgetRespected,
      leakageCount,
      notesNotAutopromoted,
      notesTouched,
      selectedTokenEstimate: focusSelection.tokenEstimate,
      selectionBudgetTokens: budgetTokens,
    };

    return {
      benchmark: "a15-e002",
      version: BENCHMARK_VERSION,
      deterministic: true,
      live: false,
      llm: false,
      hypotheses: ["H02", "H03", "H04"],
      gates,
      summary,
      metrics,
      knownGaps: [
        "RECOVER não é emitido nesta fase.",
        "Não há rota de suspensão de foco.",
        "ADAPT não grava estratégias.",
        "`apply` UAO não autentica evidência contra tool_evidence/git/verifyStepAcceptance.",
        "SV11–SV14 não verificados nesta fase.",
        "Oráculo finito: as afirmações úteis esperadas são um oráculo determinístico de casos finitos, não avaliação abrangente de qualidade/arquitetura.",
        "Extração limitada a padrões determinísticos de alta precisão (deterministicProposals); não há Memory Agent autônomo.",
        "Foco é seleção determinística (searchNotes FTS + orçamento de tokens), sem Focus Agent autônomo; whiteboard é preservação estruturada.",
      ],
      limitations: [
        "Offline valida mecanismo (extração verificada, whiteboard, foco/orçamento, isolamento, ausência de vazamento), não benefício cognitivo; sem alegação de ganho.",
        "B3–B5 são aproximações parciais/reduzidas; B6 é N/A.",
        "IDs internos gerados pelo memd e caminhos/timestamps temporários não são reportados; detalhes dos portões usam apenas contagens/booleanos estáveis.",
        "Execução 100% offline (sem rede/LLM) em diretórios temporários removidos ao final; nunca toca ~/.memd.",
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
    controlCtx.cleanup();
  }
}

if (import.meta.main) {
  const options = parseA15CliOptions(process.argv.slice(2));
  const report = runE002Offline();
  if (options.outReport !== undefined) writeA15Report(options.outReport, report);
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const failed = report.gates.filter((gate) => !gate.passed).map((gate) => gate.id);
    console.log(
      `a15-e002 passed=${report.summary.passed}/${report.summary.total} ok=${report.summary.ok}` +
        (failed.length > 0 ? ` failed=${failed.join(",")}` : ""),
    );
  }
  process.exitCode = report.summary.ok ? 0 : 1;
}
