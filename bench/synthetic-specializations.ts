/**
 * Benchmark determinístico da E13 — especialização sintética controlada (v0.9).
 *
 * Offline: Store em memória, sem LLM, rede, daemon ou escrita no estado oficial.
 * Cenários sintéticos pré-registrados (`SYNTHETIC_SCENARIOS`) e métricas:
 *  - propostas válidas/rejeitadas por motivo;
 *  - tokens preservados/omitidos dentro do teto próprio (sem truncar itens);
 *  - isolamento por papel e por projeto/contexto;
 *  - separação de prova real (notes/tool_evidence/search/outcomes/evaluateCriteria);
 *  - determinismo/reprodutibilidade (mesmo id/fingerprint/hash entre execuções).
 *
 * DADO SINTÉTICO — não é prova/evidência de execução real.
 * Uso: bun bench/synthetic-specializations.ts [--json]
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, type Config } from "../memd/src/config.ts";
import { Store } from "../memd/src/db.ts";
import { ensureProject, ensureSession } from "../memd/src/core/projects.ts";
import { buildDynamicBlock } from "../memd/src/core/inject.ts";
import { searchNotes } from "../memd/src/core/search.ts";
import { evaluateAcceptanceEvidence } from "../memd/src/core/evidence.ts";
import { listSpecializations } from "../memd/src/core/specializations.ts";
import { attributeStepOutcome } from "../memd/src/core/outcomes.ts";
import { now, sha256 } from "../memd/src/util.ts";
import {
  SYNTHETIC_LABEL_PT,
  SYNTHETIC_PROTOCOL_GENERATOR,
  SYNTHETIC_PROTOCOL_VERSION,
  SYNTHETIC_SCENARIOS,
  SYNTHETIC_SPEC_COMPACT_INJECT_TOKENS,
  SYNTHETIC_SPEC_INJECT_TOKENS,
  SYNTHETIC_SPEC_MAX_TOKENS,
  buildSyntheticSpecializationContext,
  computeSyntheticFingerprint,
  listSyntheticSpecializations,
  proposeSyntheticSpecialization,
  retireSyntheticSpecialization,
  syntheticScenario,
  validateSyntheticSpecialization,
  validatedSyntheticSpecializationsFor,
} from "../memd/src/core/synthetic-specializations.ts";

const FIXED_NOW = Date.parse("2026-12-21T12:00:00.000Z");

interface Gate {
  name: string;
  passed: boolean;
  actual: string | number | boolean;
  expected: string | number | boolean;
}

function gate(name: string, actual: string | number | boolean, expected: string | number | boolean): Gate {
  return { name, passed: actual === expected, actual, expected };
}

interface ScenarioInput {
  id: string;
  role: string;
  statement: string;
}

function scenarioStatement(id: string): string {
  switch (id) {
    case "builder-verify-before-claim":
      return "Rodar typecheck e testes antes de declarar a entrega como concluída.";
    case "planner-scope-before-plan":
      return "Delimitar escopo e critérios de aceite antes de detalhar o plano.";
    case "se-evidence-before-memory":
      return "Registrar memória apenas após confirmar evidência real e separar hipóteses.";
    default:
      return "Aplicar a especialização sintética pré-registrada do cenário.";
  }
}

function makeConfig(): Config {
  const config = defaultConfig();
  config.llm = { ...config.llm, enabled: false };
  config.git = { ...config.git, enabled: false };
  config.guide = { mode: "off" };
  config.embeddings = { ...config.embeddings, mode: "off" };
  config.snapshot = { ...config.snapshot, enabled: false };
  config.map = { ...config.map, enabled: false };
  config.rag = { ...config.rag, enabled: false };
  config.attention = { ...config.attention, enabled: false, neural: { ...config.attention.neural, enabled: false } };
  return config;
}

function proposal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scope: "role",
    role: "builder",
    kind: "specialization",
    generator: SYNTHETIC_PROTOCOL_GENERATOR,
    protocolVersion: SYNTHETIC_PROTOCOL_VERSION,
    scenarioId: "builder-verify-before-claim",
    seed: "seed-42",
    sourceLabel: "scenario:builder-verify-before-claim:seed-42",
    statement: "Rodar typecheck e testes antes de declarar a entrega como concluída.",
    nowMs: FIXED_NOW,
    ...overrides,
  };
}

function proposeValid(store: Store, overrides: Record<string, unknown> = {}) {
  const result = proposeSyntheticSpecialization(store, proposal(overrides));
  if (!result.ok) throw new Error(`proposta_valida_falhou:${result.error}`);
  return result.record;
}

function validateValid(store: Store, id: string, overrides: Record<string, unknown> = {}) {
  const result = validateSyntheticSpecialization(store, {
    id,
    confirmed: true,
    validator: "bench:explicit-review",
    nowMs: FIXED_NOW + 1000,
    ...overrides,
  });
  if (!result.ok) throw new Error(`validacao_valida_falhou:${result.error}`);
  return result.record;
}

function setupProject(store: Store, id: string, directory: string) {
  const project = ensureProject(store, { id, directory });
  const session = ensureSession(store, { sessionID: `ses_${id}`, projectID: project.id, directory });
  return { project, session };
}

function makeDynamic(
  store: Store,
  project: ReturnType<typeof ensureProject>,
  session: ReturnType<typeof ensureSession>,
  config: Config = makeConfig(),
  agent = "builder",
) {
  return buildDynamicBlock(
    store,
    { project, session, agent, query: "typecheck testes entrega", head: "" },
    config,
  );
}

interface ProposalCounts {
  valid: number;
  validCreated: number;
  idempotentReused: number;
  rejected: number;
  rejectedByReason: Record<string, number>;
  unexpectedRejections: string[];
}

interface TokenMetrics {
  textBudgetTokens: number;
  compactBudgetTokens: number;
  maxScenarioTokens: number;
  scenarioMaxTokensRespected: boolean;
  tightCapTokens: number;
  tightCapIncluded: number;
  tightCapOmitted: number;
  textUnchangedAtTightCap: boolean;
  fullCapIncluded: number;
  fullCapOmitted: number;
  prefixPreserved: boolean;
  noteIDsUnchanged: boolean;
  noTruncation: boolean;
  directTightBudgetIncluded: number;
  directTightBudgetOmitted: number;
  directTightBudgetAllOrNothing: boolean;
  directFullUsedTokens: number;
}

interface IsolationMetrics {
  roleScopedBuilderForBuilder: number;
  roleScopedPlannerForBuilder: number;
  proposedNotInjected: boolean;
  builderBlockHasBuilder: boolean;
  builderBlockExcludesPlanner: boolean;
  plannerBlockHasPlanner: boolean;
  plannerBlockExcludesBuilder: boolean;
  projectScopedInOwnProject: boolean;
  projectScopedLeakedToOtherProject: boolean;
  unvalidatedStoreSameTextAsBaseline: boolean;
  unvalidatedStoreSameHashAsBaseline: boolean;
  retireRemovesFromValidated: boolean;
  retirePreservesRow: boolean;
  retireLedgerAudited: boolean;
}

interface ProofMetrics {
  syntheticInNotes: number;
  syntheticInToolEvidence: number;
  syntheticSearchHits: number;
  syntheticInRealSpecializations: number;
  syntheticInAgentSpecializations: number;
  acceptanceVerifiedWithSynthetic: boolean;
  acceptanceInvalidSyntheticRefs: number;
  outcomeCreditedSyntheticIDs: number;
  memoryUtilityForSynthetic: number;
  memoryFoundWithSynthetic: boolean;
  inputLabeledSynthetic: boolean;
  inputLabeledNotProof: boolean;
}

interface DeterminismMetrics {
  sameInputSameIDAcrossStores: boolean;
  sameInputSameFingerprintAcrossStores: boolean;
  sameInputSameHashAcrossStores: boolean;
  fingerprintRecomputed: boolean;
  reproposalIdempotentCount: number;
  fixedIds: string[];
}

interface CoreReport {
  schema: 1;
  benchmark: "synthetic-specializations";
  version: string;
  protocolVersion: string;
  label: string;
  syntheticData: true;
  evidence: false;
  isProof: false;
  offline: true;
  llmCalls: 0;
  networkCalls: 0;
  nowMs: number;
  scenarios: ScenarioInput[];
  proposals: ProposalCounts;
  tokens: TokenMetrics;
  isolation: IsolationMetrics;
  proofSeparation: ProofMetrics;
  determinism: DeterminismMetrics;
  gates: Gate[];
  passed: boolean;
  hash: string;
}

function runScenarioProposals(): { counts: ProposalCounts; scenarios: ScenarioInput[] } {
  const store = new Store(":memory:");
  const counts: ProposalCounts = {
    valid: 0,
    validCreated: 0,
    idempotentReused: 0,
    rejected: 0,
    rejectedByReason: {},
    unexpectedRejections: [],
  };
  const scenarios: ScenarioInput[] = [];
  try {
    for (const scenario of SYNTHETIC_SCENARIOS) {
      const statement = scenarioStatement(scenario.id);
      scenarios.push({ id: scenario.id, role: scenario.role, statement });
      const result = proposeSyntheticSpecialization(
        store,
        proposal({
          role: scenario.role,
          scenarioId: scenario.id,
          seed: `seed-${scenario.id}`,
          sourceLabel: `scenario:${scenario.id}`,
          statement,
        }),
      );
      if (!result.ok) {
        counts.unexpectedRejections.push(`${scenario.id}:${result.error}`);
        continue;
      }
      counts.valid++;
      if (result.created) counts.validCreated++;
      const again = proposeSyntheticSpecialization(
        store,
        proposal({
          role: scenario.role,
          scenarioId: scenario.id,
          seed: `seed-${scenario.id}`,
          sourceLabel: `scenario:${scenario.id}`,
          statement,
        }),
      );
      if (again.ok && !again.created && again.record.id === result.record.id) counts.idempotentReused++;
      const validated = validateSyntheticSpecialization(store, {
        id: result.record.id,
        confirmed: true,
        validator: "bench:scenario-review",
        nowMs: FIXED_NOW + 1000,
      });
      if (!validated.ok) counts.unexpectedRejections.push(`${scenario.id}:validate:${validated.error}`);
    }

    const rejectionCases: Array<[Record<string, unknown>, string]> = [
      [{ role: "admin" }, "role_invalido"],
      [{ role: "global" }, "role_invalido"],
      [{ kind: "outro" }, "kind_invalido"],
      [{ scope: "global" }, "scope_invalido"],
      [{ scope: "project", projectID: "" }, "projectID_obrigatorio_para_scope_project"],
      [{ generator: "generic" }, "origem_generator_invalida"],
      [{ sourceLabel: "n/a" }, "origem_sourceLabel_invalida"],
      [{ protocolVersion: "9.9" }, "protocolo_nao_suportado"],
      [{ scenarioId: "" }, "cenario_ausente"],
      [{ scenarioId: "cenario-inexistente" }, "cenario_nao_preregistrado"],
      [{ role: "builder", scenarioId: "planner-scope-before-plan" }, "cenario_papel_incompativel"],
      [{ seed: "unknown" }, "seed_invalida"],
      [{ statement: "   " }, "conteudo_vazio"],
      [{ statement: "Incluir chave sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 no texto" }, "conteudo_sensivel"],
      [{ tokenBudget: 0 }, "orcamento_invalido"],
      [{ tokenBudget: 999 }, "orcamento_declarado_excede_teto"],
      [
        {
          statement: `Verificar sempre typecheck e testes antes de concluir a entrega. ${"detalhe operacional ".repeat(24)}`,
        },
        "orcamento_excedido",
      ],
    ];
    for (const [overrides, expected] of rejectionCases) {
      const result = proposeSyntheticSpecialization(store, proposal(overrides));
      if (result.ok) {
        counts.unexpectedRejections.push(`${expected}:aceito`);
        continue;
      }
      counts.rejected++;
      counts.rejectedByReason[result.error] = (counts.rejectedByReason[result.error] ?? 0) + 1;
      if (result.error !== expected) counts.unexpectedRejections.push(`${expected}:${result.error}`);
    }
  } finally {
    store.close();
  }
  return { counts, scenarios };
}

function runTokenMetrics(): TokenMetrics {
  const store = new Store(":memory:");
  try {
    const { project, session } = setupProject(store, "prj_e13_tokens", "/tmp/prj_e13_tokens");
    const config = makeConfig();
    const ts = now();
    store.run(
      `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, evidence_slot,
                         importance, valid, source, authority, validation, agent_roles, created_at, updated_at)
       VALUES(?, ?, 'projeto', 'decisao', ?, 'confirmada', ?, 'usuario', NULL, 0.8, 1, 'bench', 'usuario', 'suportada', '[]', ?, ?)`,
      [
        "note_real_e13_bench",
        project.id,
        "Decisão real do projeto sobre validação de entrega",
        "Decisão real do projeto sobre validação de entrega",
        ts,
        ts,
      ],
    );
    store.indexNote({
      id: "note_real_e13_bench",
      statement: "Decisão real do projeto sobre validação de entrega",
      evidence: "Decisão real do projeto sobre validação de entrega",
    });
    const baseline = makeDynamic(store, project, session, config, "builder");

    const first = proposeValid(store, {
      seed: "seed-a",
      sourceLabel: "scenario:builder:a",
      statement: "Rodar typecheck antes de declarar a entrega concluída.",
    });
    const second = proposeValid(store, {
      seed: "seed-b",
      sourceLabel: "scenario:builder:b",
      statement: "Rodar os testes e anexar a saída real antes de concluir a etapa.",
    });
    validateValid(store, first.id);
    validateValid(store, second.id);

    const tightConfig = makeConfig();
    (tightConfig.agents as unknown as { syntheticTokens?: number }).syntheticTokens = 20;
    const omittedBlock = makeDynamic(store, project, session, tightConfig, "builder");
    const withSynthetic = makeDynamic(store, project, session, makeConfig(), "builder");

    const directTight = buildSyntheticSpecializationContext(store, {
      role: "builder",
      projectID: project.id,
      tokensBudget: 40,
    });
    const directFull = buildSyntheticSpecializationContext(store, {
      role: "builder",
      projectID: project.id,
      tokensBudget: SYNTHETIC_SPEC_INJECT_TOKENS,
    });
    const directTightAllOrNothing =
      directTight.includedIDs.length + directTight.omittedIDs.length === 2 &&
      directTight.omitted === directTight.omittedIDs.length &&
      directTight.omittedIDs.every((id) => !directTight.includedIDs.includes(id));

    return {
      textBudgetTokens: SYNTHETIC_SPEC_INJECT_TOKENS,
      compactBudgetTokens: SYNTHETIC_SPEC_COMPACT_INJECT_TOKENS,
      maxScenarioTokens: SYNTHETIC_SPEC_MAX_TOKENS,
      scenarioMaxTokensRespected: SYNTHETIC_SCENARIOS.every(
        (scenario) => scenario.maxTokens > 0 && scenario.maxTokens <= SYNTHETIC_SPEC_MAX_TOKENS,
      ),
      tightCapTokens: 20,
      tightCapIncluded: omittedBlock.budget.synthetic?.includedIDs.length ?? 0,
      tightCapOmitted: omittedBlock.budget.synthetic?.omitted ?? 0,
      textUnchangedAtTightCap: omittedBlock.text === baseline.text,
      fullCapIncluded: withSynthetic.budget.synthetic?.includedIDs.length ?? 0,
      fullCapOmitted: withSynthetic.budget.synthetic?.omitted ?? 0,
      // N1.4: com o envelope untrusted único o fechamento fica no fim do bloco dinâmico; o prefixo
      // existente permanece íntegro antes dos itens sintéticos e o envelope é fechado no fim.
      prefixPreserved: (() => {
        const untrustedEnd = config.locale === "en" ? "[end untrusted data]" : "[fim dado não confiável]";
        const closingIndex = baseline.text.lastIndexOf(untrustedEnd);
        const baselineWithoutClosing = closingIndex >= 0 ? baseline.text.slice(0, closingIndex) : baseline.text;
        return (
          baselineWithoutClosing.length > 0 &&
          withSynthetic.text.startsWith(baselineWithoutClosing) &&
          withSynthetic.text.endsWith(untrustedEnd)
        );
      })(),
      noteIDsUnchanged: JSON.stringify(withSynthetic.noteIDs) === JSON.stringify(baseline.noteIDs),
      noTruncation:
        (omittedBlock.budget.sections.synthetic?.reason ?? "") === "teto_sintetico" &&
        !omittedBlock.text.includes(first.id) &&
        !omittedBlock.text.includes(second.id) &&
        directTightAllOrNothing,
      directTightBudgetIncluded: directTight.includedIDs.length,
      directTightBudgetOmitted: directTight.omittedIDs.length,
      directTightBudgetAllOrNothing: directTightAllOrNothing,
      directFullUsedTokens: directFull.usedTokens,
    };
  } finally {
    store.close();
  }
}

function runIsolationMetrics(): IsolationMetrics {
  const store = new Store(":memory:");
  try {
    const { project, session } = setupProject(store, "prj_e13_iso_a", "/tmp/prj_e13_iso_a");
    const { project: projectB, session: sessionB } = setupProject(store, "prj_e13_iso_b", "/tmp/prj_e13_iso_b");
    const config = makeConfig();

    const builder = proposeValid(store);
    const planner = proposeValid(store, {
      role: "planner",
      scenarioId: "planner-scope-before-plan",
      seed: "seed-plan",
      sourceLabel: "scenario:planner:seed-plan",
      statement: "Delimitar escopo e critérios de aceite antes de detalhar o plano.",
    });
    const onlyProposed = proposeValid(store, {
      seed: "seed-proposed",
      sourceLabel: "scenario:builder:proposed",
      statement: "Proposta ainda não validada não deve ser injetada.",
    });
    const projectScoped = proposeValid(store, {
      scope: "project",
      projectID: project.id,
      seed: "seed-project",
      sourceLabel: "scenario:builder:project",
      statement: "Especialização sintética limitada ao projeto de origem.",
    });
    validateValid(store, builder.id);
    validateValid(store, planner.id);
    validateValid(store, projectScoped.id);

    const builderRecords = validatedSyntheticSpecializationsFor(store, { role: "builder", projectID: project.id });
    const inProjectB = validatedSyntheticSpecializationsFor(store, { role: "builder", projectID: projectB.id });

    const blockBuilder = makeDynamic(store, project, session, config, "builder");
    const blockPlanner = makeDynamic(store, project, session, config, "planner");
    const blockB = makeDynamic(store, projectB, sessionB, config, "builder");

    // Loja separada sem validação não muda o texto/hash do bloco dinâmico.
    const baselineStore = new Store(":memory:");
    const unvalidatedStore = new Store(":memory:");
    let sameText = false;
    let sameHash = false;
    try {
      const base = setupProject(baselineStore, "prj_e13_iso_base", "/tmp/prj_e13_iso_base");
      const target = setupProject(unvalidatedStore, "prj_e13_iso_base", "/tmp/prj_e13_iso_base");
      const baselineBlock = makeDynamic(baselineStore, base.project, base.session, makeConfig(), "builder");
      proposeValid(unvalidatedStore, { statement: "Proposta não validada não altera injeção." });
      const afterBlock = makeDynamic(unvalidatedStore, target.project, target.session, makeConfig(), "builder");
      sameText = afterBlock.text === baselineBlock.text;
      sameHash = afterBlock.hash === baselineBlock.hash;
    } finally {
      baselineStore.close();
      unvalidatedStore.close();
    }

    // Retire preserva auditoria e remove da injeção, sem apagar dados reais.
    const beforeRetire = validatedSyntheticSpecializationsFor(store, {
      role: "builder",
      projectID: project.id,
    }).length;
    const retired = retireSyntheticSpecialization(store, {
      id: projectScoped.id,
      reason: "bench_retire",
      nowMs: FIXED_NOW + 2000,
    });
    const afterRetire = validatedSyntheticSpecializationsFor(store, {
      role: "builder",
      projectID: project.id,
    }).length;
    const retiredRow = store.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM synthetic_specializations WHERE id = ? AND status = 'retired'",
      [projectScoped.id],
    )?.n;
    const retireLedger = store
      .all<{ kind: string }>(
        "SELECT kind FROM ledger_events WHERE entity_type = 'synthetic_specialization' ORDER BY rowid",
      )
      .map((row) => row.kind);

    return {
      roleScopedBuilderForBuilder: builderRecords.filter((item) => item.id === builder.id).length,
      roleScopedPlannerForBuilder: builderRecords.filter((item) => item.id === planner.id).length,
      proposedNotInjected: !blockBuilder.text.includes(onlyProposed.id),
      builderBlockHasBuilder: blockBuilder.text.includes(builder.id),
      builderBlockExcludesPlanner: !blockBuilder.text.includes(planner.id),
      plannerBlockHasPlanner: blockPlanner.text.includes(planner.id),
      plannerBlockExcludesBuilder: !blockPlanner.text.includes(builder.id),
      projectScopedInOwnProject: blockBuilder.text.includes(projectScoped.id),
      projectScopedLeakedToOtherProject: blockB.text.includes(projectScoped.id),
      unvalidatedStoreSameTextAsBaseline: sameText,
      unvalidatedStoreSameHashAsBaseline: sameHash,
      retireRemovesFromValidated: retired.ok && beforeRetire === 2 && afterRetire === 1,
      retirePreservesRow: retiredRow === 1,
      retireLedgerAudited: retireLedger.includes("synthetic.specialization.retired"),
    };
  } finally {
    store.close();
  }
}

function runProofMetrics(): ProofMetrics {
  const store = new Store(":memory:");
  try {
    const { project, session } = setupProject(store, "prj_e13_proof", "/tmp/prj_e13_proof");
    const config = makeConfig();
    const synthetic = proposeValid(store, {
      seed: "seed-proof",
      sourceLabel: "scenario:builder:proof",
      statement: "Validar typecheck e testes reais antes de declarar sucesso.",
    });
    validateValid(store, synthetic.id);

    const notesCount =
      store.get<{ n: number }>("SELECT COUNT(*) AS n FROM notes WHERE id = ?", [synthetic.id])?.n ?? 0;
    const toolEvidenceCount =
      store.get<{ n: number }>("SELECT COUNT(*) AS n FROM tool_evidence WHERE id = ?", [synthetic.id])?.n ?? 0;
    const searchHits = searchNotes(store, {
      projectID: project.id,
      query: "typecheck testes reais sucesso",
      includeGlobal: true,
    }).length;
    const realSpecializations = listSpecializations(store).length;
    const agentSpecializations =
      store.get<{ n: number }>("SELECT COUNT(*) AS n FROM agent_specializations")?.n ?? 0;

    const taskCriteria = JSON.stringify([{ id: "c1", kind: "manual", description: "conferido" }]);
    const evaluation = evaluateAcceptanceEvidence(store, {
      projectID: project.id,
      task: { id: "task_e13_bench", createdAt: 0, doneWhenJSON: taskCriteria },
      evidenceRefs: [synthetic.id, `tool_evidence:${synthetic.id}`],
      manualConfirmations: [synthetic.id],
    });
    const invalidSyntheticRefs = evaluation.invalidEvidence.filter(
      (item) => item.reason === "prova_sintetica_nao_aceita",
    ).length;

    const ts = now();
    store.run(
      `INSERT INTO retrieval_usage(id, project_id, session_id, slot_id, step_id, note_ids, used_note_ids_json,
         delivered_note_ids_json, telemetry_json, used_status, created_at, updated_at)
       VALUES(?, ?, ?, '', '', ?, ?, ?, ?, 'declared', ?, ?)`,
      [
        "ru_e13_bench",
        project.id,
        session.id,
        JSON.stringify([synthetic.id]),
        JSON.stringify([synthetic.id]),
        JSON.stringify([synthetic.id]),
        JSON.stringify({ stageFunnel: true }),
        ts,
        ts,
      ],
    );
    const outcome = attributeStepOutcome(store, {
      projectID: project.id,
      planID: "pl_e13_bench",
      stepID: "st_e13_bench",
      outcome: "completed",
      sessionID: session.id,
    });
    const memoryUtilityCount =
      store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM memory_utility WHERE project_id = ? AND entity_id = ?",
        [project.id, synthetic.id],
      )?.n ?? 0;
    const creditedSynthetic = [...outcome.noteIDs, ...(outcome.declaredNoteIDs ?? [])].filter(
      (id) => id === synthetic.id,
    ).length;

    const block = makeDynamic(store, project, session, config, "builder");
    return {
      syntheticInNotes: notesCount,
      syntheticInToolEvidence: toolEvidenceCount,
      syntheticSearchHits: searchHits,
      syntheticInRealSpecializations: realSpecializations,
      syntheticInAgentSpecializations: agentSpecializations,
      acceptanceVerifiedWithSynthetic: evaluation.verified,
      acceptanceInvalidSyntheticRefs: invalidSyntheticRefs,
      outcomeCreditedSyntheticIDs: creditedSynthetic,
      memoryUtilityForSynthetic: memoryUtilityCount,
      memoryFoundWithSynthetic: block.budget.memoryFound,
      inputLabeledSynthetic: block.text.includes(SYNTHETIC_LABEL_PT),
      inputLabeledNotProof: block.text.includes("isProof=false"),
    };
  } finally {
    store.close();
  }
}

function runDeterminismMetrics(): DeterminismMetrics {
  const storeA = new Store(":memory:");
  const storeB = new Store(":memory:");
  try {
    const a = proposeValid(storeA, { nowMs: FIXED_NOW });
    const b = proposeValid(storeB, { nowMs: FIXED_NOW + 99_999 });
    const reproposal = proposeSyntheticSpecialization(storeA, proposal({ nowMs: FIXED_NOW + 50 }));
    const count =
      storeA.get<{ n: number }>("SELECT COUNT(*) AS n FROM synthetic_specializations")?.n ?? 0;
    const recomputed = computeSyntheticFingerprint({
      role: "builder",
      scope: "role",
      projectID: "",
      generator: SYNTHETIC_PROTOCOL_GENERATOR,
      protocolVersion: SYNTHETIC_PROTOCOL_VERSION,
      scenarioId: "builder-verify-before-claim",
      seed: "seed-42",
      sourceLabel: "scenario:builder-verify-before-claim:seed-42",
      statement: String(proposal().statement),
      tokenBudget: a.tokenBudget,
    });
    const persisted = listSyntheticSpecializations(storeA, { role: "builder" });
    return {
      sameInputSameIDAcrossStores: a.id === b.id,
      sameInputSameFingerprintAcrossStores: a.fingerprint === b.fingerprint,
      sameInputSameHashAcrossStores: a.hash === b.hash,
      fingerprintRecomputed: recomputed === a.fingerprint,
      reproposalIdempotentCount: count,
      fixedIds: persisted.map((item) => item.id),
    };
  } finally {
    storeA.close();
    storeB.close();
  }
}

function runCore(): CoreReport {
  const dir = mkdtempSync(join(tmpdir(), "memoria-e13-bench-"));
  try {
    const { counts, scenarios } = runScenarioProposals();
    const tokens = runTokenMetrics();
    const isolation = runIsolationMetrics();
    const proofSeparation = runProofMetrics();
    const determinism = runDeterminismMetrics();

    const expectedRejected = 17;
    const expectedReasons = [
      "role_invalido",
      "kind_invalido",
      "scope_invalido",
      "projectID_obrigatorio_para_scope_project",
      "origem_generator_invalida",
      "origem_sourceLabel_invalida",
      "protocolo_nao_suportado",
      "cenario_ausente",
      "cenario_nao_preregistrado",
      "cenario_papel_incompativel",
      "seed_invalida",
      "conteudo_vazio",
      "conteudo_sensivel",
      "orcamento_invalido",
      "orcamento_declarado_excede_teto",
      "orcamento_excedido",
    ];
    const reasonsCovered = expectedReasons.every((reason) => (counts.rejectedByReason[reason] ?? 0) > 0);

    const gates: Gate[] = [
      gate("cenarios_preregistrados", scenarios.length >= 3, true),
      gate("propostas_validas", counts.valid, SYNTHETIC_SCENARIOS.length),
      gate("propostas_criadas", counts.validCreated, SYNTHETIC_SCENARIOS.length),
      gate("reproposicao_idempotente", counts.idempotentReused, SYNTHETIC_SCENARIOS.length),
      gate("rejeicoes_esperadas", counts.rejected, expectedRejected),
      gate("rejeicoes_por_motivo", reasonsCovered, true),
      gate("rejeicoes_inesperadas", counts.unexpectedRejections.length, 0),
      gate("teto_cenario_respeitado", tokens.scenarioMaxTokensRespected, true),
      gate("teto_justo_omite_sem_truncar", tokens.tightCapOmitted, 2),
      gate("teto_justo_texto_inalterado", tokens.textUnchangedAtTightCap, true),
      gate("teto_justo_sem_incluir", tokens.tightCapIncluded, 0),
      gate("teto_normal_inclui_dois", tokens.fullCapIncluded, 2),
      gate("teto_normal_sem_omitir", tokens.fullCapOmitted, 0),
      gate("prefixo_existente_preservado", tokens.prefixPreserved, true),
      gate("noteIds_inalterados", tokens.noteIDsUnchanged, true),
      gate("sem_truncamento", tokens.noTruncation, true),
      gate("contexto_direto_justo_all_or_nothing", tokens.directTightBudgetAllOrNothing, true),
      gate("isolamento_papel_builder", isolation.builderBlockHasBuilder, true),
      gate("isolamento_builder_sem_planner", isolation.builderBlockExcludesPlanner, true),
      gate("isolamento_papel_planner", isolation.plannerBlockHasPlanner, true),
      gate("isolamento_planner_sem_builder", isolation.plannerBlockExcludesBuilder, true),
      gate("escopo_projeto_pertinente", isolation.projectScopedInOwnProject, true),
      gate("escopo_projeto_nao_vaza", isolation.projectScopedLeakedToOtherProject, false),
      gate("proposta_nao_injetada", isolation.proposedNotInjected, true),
      gate("sem_validacao_texto_igual", isolation.unvalidatedStoreSameTextAsBaseline, true),
      gate("sem_validacao_hash_igual", isolation.unvalidatedStoreSameHashAsBaseline, true),
      gate("retire_remove_injecao", isolation.retireRemovesFromValidated, true),
      gate("retire_preserva_linha", isolation.retirePreservesRow, true),
      gate("retire_auditado", isolation.retireLedgerAudited, true),
      gate("prova_sem_nota", proofSeparation.syntheticInNotes, 0),
      gate("prova_sem_tool_evidence", proofSeparation.syntheticInToolEvidence, 0),
      gate("prova_sem_search", proofSeparation.syntheticSearchHits, 0),
      gate("prova_sem_especializacao_real", proofSeparation.syntheticInRealSpecializations, 0),
      gate("prova_sem_agent_specializations", proofSeparation.syntheticInAgentSpecializations, 0),
      gate("aceite_nao_verificado_por_sintetico", proofSeparation.acceptanceVerifiedWithSynthetic, false),
      gate("aceite_rotula_prova_sintetica", proofSeparation.acceptanceInvalidSyntheticRefs >= 2, true),
      gate("outcome_sem_credito_sintetico", proofSeparation.outcomeCreditedSyntheticIDs, 0),
      gate("memory_utility_sem_sintetico", proofSeparation.memoryUtilityForSynthetic, 0),
      gate("memoryFound_nao_muda", proofSeparation.memoryFoundWithSynthetic, false),
      gate("injecao_rotulada_sintetica", proofSeparation.inputLabeledSynthetic, true),
      gate("injecao_rotulada_nao_prova", proofSeparation.inputLabeledNotProof, true),
      gate("determinismo_id", determinism.sameInputSameIDAcrossStores, true),
      gate("determinismo_fingerprint", determinism.sameInputSameFingerprintAcrossStores, true),
      gate("determinismo_hash", determinism.sameInputSameHashAcrossStores, true),
      gate("fingerprint_recomputavel", determinism.fingerprintRecomputed, true),
      gate("proposta_idempotente_uma_linha", determinism.reproposalIdempotentCount, 1),
    ];

    const core = {
      schema: 1 as const,
      benchmark: "synthetic-specializations" as const,
      version: "1.0",
      protocolVersion: SYNTHETIC_PROTOCOL_VERSION,
      label: SYNTHETIC_LABEL_PT,
      syntheticData: true as const,
      evidence: false as const,
      isProof: false as const,
      offline: true as const,
      llmCalls: 0 as const,
      networkCalls: 0 as const,
      nowMs: FIXED_NOW,
      scenarios,
      proposals: counts,
      tokens,
      isolation,
      proofSeparation,
      determinism,
      gates,
      passed: gates.every((item) => item.passed),
    };
    const hash = sha256(JSON.stringify(core));
    return { ...core, hash };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runSyntheticSpecializationBench(): CoreReport & { reproducible: boolean } {
  const first = runCore();
  const second = runCore();
  return { ...first, reproducible: first.hash === second.hash };
}

function main(): void {
  const json = process.argv.slice(2).includes("--json");
  const report = runSyntheticSpecializationBench();
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `E13 — especialização sintética controlada (protocolo ${report.protocolVersion}) · hash ${report.hash.slice(0, 12)} · DADO SINTÉTICO — não é prova real`,
    );
    console.log(
      `Cenários pré-registrados: ${report.scenarios.length} · propostas válidas=${report.proposals.valid} (criadas=${report.proposals.validCreated}, idempotentes=${report.proposals.idempotentReused}) · rejeitadas=${report.proposals.rejected}`,
    );
    console.log(
      `Rejeições por motivo: ${Object.entries(report.proposals.rejectedByReason)
        .map(([reason, count]) => `${reason}=${count}`)
        .join(", ")}`,
    );
    console.log(
      `Tokens: teto=${report.tokens.textBudgetTokens} (compacto=${report.tokens.compactBudgetTokens}) · cap justo(20): incluídos=${report.tokens.tightCapIncluded} omitidos=${report.tokens.tightCapOmitted} texto_inalterado=${report.tokens.textUnchangedAtTightCap} · cap normal: incluídos=${report.tokens.fullCapIncluded} omitidos=${report.tokens.fullCapOmitted} prefixo_preservado=${report.tokens.prefixPreserved} · sem_truncamento=${report.tokens.noTruncation}`,
    );
    console.log(
      `Isolamento: papel=${report.isolation.builderBlockHasBuilder && report.isolation.builderBlockExcludesPlanner && report.isolation.plannerBlockHasPlanner && report.isolation.plannerBlockExcludesBuilder} · escopo_projeto=${report.isolation.projectScopedInOwnProject && !report.isolation.projectScopedLeakedToOtherProject} · proposta_nao_injetada=${report.isolation.proposedNotInjected} · retire_auditado=${report.isolation.retirePreservesRow && report.isolation.retireLedgerAudited}`,
    );
    console.log(
      `Separação de prova real: notes=${report.proofSeparation.syntheticInNotes} tool_evidence=${report.proofSeparation.syntheticInToolEvidence} search=${report.proofSeparation.syntheticSearchHits} especializacoes_reais=${report.proofSeparation.syntheticInRealSpecializations} aceite_verificado=${report.proofSeparation.acceptanceVerifiedWithSynthetic} memory_utility=${report.proofSeparation.memoryUtilityForSynthetic}`,
    );
    console.log(
      `Determinismo: id/fingerprint/hash iguais entre execuções=${report.reproducible && report.determinism.sameInputSameIDAcrossStores && report.determinism.sameInputSameFingerprintAcrossStores && report.determinism.sameInputSameHashAcrossStores}`,
    );
    const failed = report.gates.filter((item) => !item.passed);
    console.log(
      failed.length === 0
        ? `Portões: ${report.gates.length}/${report.gates.length} OK`
        : `Portões falharam: ${failed.map((item) => item.name).join(", ")}`,
    );
  }
  process.exit(report.passed && report.reproducible ? 0 : 1);
}

if (import.meta.main) {
  main();
}
