import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, resolveContextBudget, type Config } from "../src/config.ts";
import { Store, type NoteRow, type SessionRow, type SlotRow } from "../src/db.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import { createApi } from "../src/http.ts";
import { startTurn, endTurn } from "../src/core/turn.ts";
import { inject } from "../src/core/inject.ts";
import { markNotesUsed, searchNotes } from "../src/core/search.ts";
import { explainNoteRanking, noteEvidenceSufficiency, noteImportance, noteValidity, rankBoost } from "../src/core/ranking.ts";
import { attributeStepOutcome } from "../src/core/outcomes.ts";
import { ensureQueryEmbeddingDetailed } from "../src/core/embeddings.ts";
import { agentContext } from "../src/agents.ts";
import { createPlan } from "../src/core/plans.ts";
import { retrievalPolicyForAttention } from "../src/core/retrieval-policy.ts";
import { retrieveMultiRag } from "../src/rag/orchestrator.ts";
import { now } from "../src/util.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (!fn) continue;
    try {
      await fn();
    } catch {
      // ignore
    }
  }
});

function randomIdLocal(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseConfig(dir: string): Config {
  const config = defaultConfig();
  config.db = join(dir, "memoria.db");
  config.tokenFile = join(dir, "token");
  config.backupDir = join(dir, "backups");
  config.git = { ...config.git, enabled: false, repoDir: join(dir, "repos"), syncFromGit: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
  config.llm = { ...config.llm, enabled: false, apiKeyFile: join(dir, "deepseek.key") };
  config.embeddings = { ...config.embeddings, mode: "off" };
  config.guide = { mode: "off" };
  config.attention = { ...config.attention, enabled: false };
  config.sleep = { ...config.sleep, idleMinutes: 1_000_000, checkEveryMinutes: 1_000_000 };
  config.exclude = [];
  return config;
}

function setup(prefix = "memoria-e9-", mutate?: (config: Config) => void) {
  const dir = tempDir(prefix);
  const config = baseConfig(dir);
  mutate?.(config);
  const store = new Store(config.db);
  let closed = false;
  cleanups.push(() => {
    if (closed) return;
    closed = true;
    try {
      store.close();
    } catch {
      // ignore
    }
  });
  const projectID = `prj_${Math.random().toString(16).slice(2, 10)}`;
  const sessionID = "ses_e9";
  const directory = join(dir, "projeto");
  const project = ensureProject(store, { id: projectID, directory });
  ensureSession(store, { sessionID, projectID, directory });
  return { dir, config, store, project, projectID, sessionID };
}

function insertNote(
  store: Store,
  projectID: string,
  id: string,
  statement: string,
  options: {
    ts?: number;
    importance?: number;
    type?: string;
    useCount?: number;
    status?: string;
    evidenceType?: string;
    validUntil?: number | null;
  } = {},
): NoteRow {
  const ts = options.ts ?? now();
  store.run(
    `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, confirmations, times_seen,
       importance, valid, source, valid_until, created_at, updated_at, use_count, last_used_at)
     VALUES(?, ?, 'projeto', ?, ?, ?, ?, ?, 0, 1, ?, 1, 'usuario', ?, ?, ?, ?, NULL)`,
    [
      id,
      projectID,
      options.type ?? "decisao",
      statement,
      options.status ?? "confirmada",
      statement,
      options.evidenceType ?? "usuario",
      options.importance ?? 0.8,
      options.validUntil ?? null,
      ts,
      ts,
      options.useCount ?? 0,
    ],
  );
  const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [id])!;
  store.indexNote(note);
  return note;
}

function parseList(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function parseObj(raw: string | null | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw ?? "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function slotOf(store: Store, slotID: string): SlotRow {
  return store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID])!;
}

describe("E9 — uso, relevância e orçamento de contexto", () => {
  test("E9.1 funil retrieved ≥ selected ≥ included ≥ delivered sob orçamento apertado; retrieval_usage/telemetria", () => {
    const ctx = setup("memoria-e9-funnel-", (config) => {
      config.injection.dynamicTokens = 130;
      config.injection.maxHypotheses = 2;
      config.agents = { adaptiveTokens: 0, dynamicTokens: 0, specializationTokens: 0, strategiesTokens: 0 };
      config.rag = { ...config.rag, enabled: true, maxContextTokens: 130, maxItemsPerChannel: 4 };
    });
    for (let i = 0; i < 10; i++) {
      insertNote(
        ctx.store,
        ctx.projectID,
        `note_funnel_${i}`,
        `REGRA_FUNIL_${i} contrato orçamento memória contexto seleção ${"detalhe ".repeat(6)}`,
        { evidenceType: "ferramenta" },
      );
    }
    const query = "REGRA_FUNIL contrato orçamento memória contexto";
    const started = startTurn(ctx.store, ctx.config, {
      project: ctx.project,
      sessionID: ctx.sessionID,
      slotID: "slot_funnel",
      text: query,
    });
    expect(started.enabled).toBe(true);
    const session = ctx.store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [ctx.sessionID])!;
    const slot = slotOf(ctx.store, "slot_funnel");
    const result = inject(
      ctx.store,
      { project: ctx.project, session, slot, query, agent: "software-engineer", hybrid: false, head: "" },
      ctx.config,
    );
    const stages = result.dynamic.stages;
    expect(stages.retrievedNoteIDs.length).toBeGreaterThanOrEqual(stages.selectedNoteIDs.length);
    expect(stages.selectedNoteIDs.length).toBeGreaterThanOrEqual(stages.includedNoteIDs.length);
    expect(stages.includedNoteIDs.length).toBeGreaterThanOrEqual(stages.deliveredNoteIDs.length);
    expect(stages.retrievedNoteIDs.length).toBeGreaterThan(stages.includedNoteIDs.length);
    expect(stages.includedNoteIDs.length).toBeGreaterThan(0);
    const selected = new Set(stages.selectedNoteIDs);
    const included = new Set(stages.includedNoteIDs);
    const delivered = new Set(stages.deliveredNoteIDs);
    const retrieved = new Set(stages.retrievedNoteIDs);
    for (const id of stages.deliveredNoteIDs) expect(included.has(id)).toBe(true);
    for (const id of stages.includedNoteIDs) expect(selected.has(id)).toBe(true);
    for (const id of stages.selectedNoteIDs) expect(retrieved.has(id)).toBe(true);
    expect(delivered.size).toBeGreaterThan(0);
    for (const id of delivered) {
      const note = ctx.store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [id])!;
      expect(result.dynamic.text).toContain(note.statement.slice(0, 24));
    }
    expect(result.dynamic.noteIDs.sort()).toEqual([...stages.includedNoteIDs].sort());

    // Relatório de orçamento/seções/truncamentos/desperdício.
    expect(result.contextBudget.effective.dynamicTokens).toBe(130);
    expect(result.contextBudget.nominal.stableTokens).toBe(800);
    expect(result.contextBudget.used.dynamicTokens).toBe(result.dynamic.tokens);
    expect(result.contextBudget.used.dynamicTokens).toBeLessThanOrEqual(result.contextBudget.effective.dynamicTokens);
    expect(result.contextBudget.wasted.dynamicTokens).toBeGreaterThanOrEqual(0);
    expect(result.contextBudget.used.dynamicTokens + result.contextBudget.wasted.dynamicTokens).toBe(
      result.contextBudget.effective.dynamicTokens,
    );
    expect(result.contextBudget.truncated).toBe(true);
    expect(result.contextBudget.omittedCandidates).toBeGreaterThan(0);
    expect(result.contextBudget.sections.semantic).toBeDefined();
    expect(result.contextBudget.sections.semantic!.usedTokens).toBeGreaterThan(0);
    expect(result.contextBudget.sections.stable).toBeDefined();
    expect(result.budget).toEqual(result.contextBudget);
    expect(result.contextBudget.rag.candidates).toBeGreaterThanOrEqual(result.contextBudget.rag.selected);

    const usage = ctx.store.get<Record<string, unknown>>(
      "SELECT * FROM retrieval_usage WHERE project_id = ? AND session_id = ? AND slot_id = ?",
      [ctx.projectID, ctx.sessionID, "slot_funnel"],
    );
    expect(usage).toBeTruthy();
    expect(parseList(String(usage!.note_ids))).toEqual([...stages.includedNoteIDs].sort());
    expect(parseList(String(usage!.retrieved_note_ids_json)).sort()).toEqual([...stages.retrievedNoteIDs].sort());
    expect(parseList(String(usage!.selected_note_ids_json)).sort()).toEqual([...stages.selectedNoteIDs].sort());
    expect(parseList(String(usage!.included_note_ids_json)).sort()).toEqual([...stages.includedNoteIDs].sort());
    expect(parseList(String(usage!.delivered_note_ids_json)).sort()).toEqual([...stages.deliveredNoteIDs].sort());
    const telemetry = parseObj(String(usage!.telemetry_json));
    expect(telemetry.stageFunnel).toBe(true);
    expect((telemetry.budget as Record<string, unknown>).truncated).toBe(true);
    expect((telemetry.stages as Record<string, unknown>).deliveredNotes).toBe(stages.deliveredNoteIDs.length);
  });

  test("E9.2 uso observável/desconhecido: delivered sem uso = unknown sem crédito; referência e explícito creditam; cortados não; replay; fallback legado", () => {
    const ctx = setup("memoria-e9-use-", (config) => {
      config.injection.dynamicTokens = 120;
      config.rag = { ...config.rag, enabled: true, maxContextTokens: 120, maxItemsPerChannel: 4 };
      config.agents = { adaptiveTokens: 0, dynamicTokens: 0, specializationTokens: 0, strategiesTokens: 0 };
    });
    for (let i = 0; i < 8; i++) {
      insertNote(
        ctx.store,
        ctx.projectID,
        `note_use_${i}`,
        `REGRA_USO_${i} contrato orçamento memória uso entregue ${"detalhe ".repeat(5)}`,
        { evidenceType: "ferramenta" },
      );
    }
    const query = "REGRA_USO contrato orçamento memória uso";
    startTurn(ctx.store, ctx.config, { project: ctx.project, sessionID: ctx.sessionID, slotID: "slot_use_1", text: query });
    const session = ctx.store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [ctx.sessionID])!;
    const slot1 = slotOf(ctx.store, "slot_use_1");
    const injected = inject(
      ctx.store,
      { project: ctx.project, session, slot: slot1, query, agent: "software-engineer", hybrid: false, head: "" },
      ctx.config,
    );
    const delivered = injected.dynamic.stages.deliveredNoteIDs;
    const deliveredSet = new Set(delivered);
    const notDelivered = injected.dynamic.stages.selectedNoteIDs.filter((id) => !deliveredSet.has(id));
    const retrievedButNotIncluded = injected.dynamic.stages.retrievedNoteIDs.filter(
      (id) => !injected.dynamic.stages.includedNoteIDs.includes(id),
    );
    expect(delivered.length).toBeGreaterThan(0);
    const allOther = [...new Set([...notDelivered, ...retrievedButNotIncluded])].filter((id) => !deliveredSet.has(id));
    expect(allOther.length).toBeGreaterThan(0);

    // Entregue sem uso observável: used=unknown, use_count não cresce e nada é creditado.
    const ended = endTurn(ctx.store, ctx.config, {
      project: ctx.project,
      sessionID: ctx.sessionID,
      slotID: "slot_use_1",
      userText: query,
      assistantText: "ok",
      ts: now(),
    });
    expect(ended.rejected).toBeUndefined();
    expect(ended.usedStatus).toBe("unknown");
    expect(ended.usedNoteIDs).toBeUndefined();
    for (const id of delivered) {
      const row = ctx.store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [id])!;
      expect(row.use_count).toBe(0);
      expect(row.last_used_at).toBeNull();
    }
    for (const id of allOther) {
      expect(ctx.store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = ?", [id])?.use_count).toBe(0);
    }
    const usage1 = ctx.store.get<{ used_note_ids_json: string; telemetry_json: string }>(
      "SELECT used_note_ids_json, telemetry_json FROM retrieval_usage WHERE project_id = ? AND session_id = ? AND slot_id = ?",
      [ctx.projectID, ctx.sessionID, "slot_use_1"],
    )!;
    expect(parseList(usage1.used_note_ids_json)).toEqual([]);
    expect(parseObj(usage1.telemetry_json).usedStatus).toBe("unknown");
    expect(parseObj(usage1.telemetry_json).usedCount).toBe(0);

    // Replay idempotente não reavalia nem duplica uso.
    const replay = endTurn(ctx.store, ctx.config, {
      project: ctx.project,
      sessionID: ctx.sessionID,
      slotID: "slot_use_1",
      userText: query,
      assistantText: "ok",
      ts: now(),
    });
    expect(replay.idempotent).toBe(true);
    for (const id of delivered) {
      expect(ctx.store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = ?", [id])?.use_count).toBe(0);
    }

    // Uso observável por referência determinística (statement) credita apenas a nota referenciada.
    startTurn(ctx.store, ctx.config, { project: ctx.project, sessionID: ctx.sessionID, slotID: "slot_use_ref", text: query });
    const slotRef = slotOf(ctx.store, "slot_use_ref");
    const injectedRef = inject(
      ctx.store,
      {
        project: ctx.project,
        session: ctx.store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [ctx.sessionID])!,
        slot: slotRef,
        query,
        agent: "software-engineer",
        hybrid: false,
        head: "",
      },
      ctx.config,
    );
    const deliveredRef = injectedRef.dynamic.stages.deliveredNoteIDs;
    expect(deliveredRef.length).toBeGreaterThan(0);
    const refID = deliveredRef[0]!;
    const refStatement = ctx.store.get<{ statement: string }>("SELECT statement FROM notes WHERE id = ?", [refID])!.statement;
    const endedRef = endTurn(ctx.store, ctx.config, {
      project: ctx.project,
      sessionID: ctx.sessionID,
      slotID: "slot_use_ref",
      userText: query,
      assistantText: `Apliquei a orientação: ${refStatement}`,
      ts: now(),
    });
    expect(endedRef.usedStatus).toBe("observed");
    expect(endedRef.usedNoteIDs).toEqual([refID]);
    const usageRef = ctx.store.get<{ used_note_ids_json: string; telemetry_json: string }>(
      "SELECT used_note_ids_json, telemetry_json FROM retrieval_usage WHERE project_id = ? AND session_id = ? AND slot_id = ?",
      [ctx.projectID, ctx.sessionID, "slot_use_ref"],
    )!;
    expect(parseList(usageRef.used_note_ids_json)).toEqual([refID]);
    expect(parseObj(usageRef.telemetry_json).usedStatus).toBe("observed");
    expect(parseObj(usageRef.telemetry_json).usedSource).toBe("reference");
    const refRow = ctx.store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [refID])!;
    expect(refRow.use_count).toBe(1);
    expect(refRow.importance).toBeCloseTo(noteImportance({ ...refRow }, refRow.last_used_at ?? now()), 8);
    for (const id of deliveredRef.filter((value) => value !== refID)) {
      expect(ctx.store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = ?", [id])?.use_count).toBe(0);
    }
    for (const id of allOther) {
      expect(ctx.store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = ?", [id])?.use_count).toBe(0);
    }

    // Uso explícito (usedNoteIDs): delivered > used não incrementa; não entregue é ignorado.
    startTurn(ctx.store, ctx.config, { project: ctx.project, sessionID: ctx.sessionID, slotID: "slot_use_2", text: query });
    const slot2 = slotOf(ctx.store, "slot_use_2");
    const injected2 = inject(
      ctx.store,
      { project: ctx.project, session: ctx.store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [ctx.sessionID])!, slot: slot2, query, agent: "software-engineer", hybrid: false, head: "" },
      ctx.config,
    );
    const delivered2 = injected2.dynamic.stages.deliveredNoteIDs;
    expect(delivered2.length).toBeGreaterThan(0);
    const delivered2Set = new Set(delivered2);
    const notDeliveredID =
      injected2.dynamic.stages.retrievedNoteIDs.find((id) => !delivered2Set.has(id)) ??
      allOther.find((id) => !delivered2Set.has(id));
    expect(notDeliveredID).toBeDefined();
    const usedExplicit = [delivered2[0]!, notDeliveredID!];
    const beforeChosen =
      ctx.store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = ?", [delivered2[0]!])?.use_count ?? 0;
    const beforeOther =
      delivered2[1]
        ? ctx.store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = ?", [delivered2[1]])?.use_count ?? 0
        : 0;
    const beforeNotDelivered =
      ctx.store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = ?", [notDeliveredID!])?.use_count ?? 0;
    endTurn(ctx.store, ctx.config, {
      project: ctx.project,
      sessionID: ctx.sessionID,
      slotID: "slot_use_2",
      userText: query,
      assistantText: "ok",
      usedNoteIDs: usedExplicit,
      ts: now(),
    });
    expect(ctx.store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = ?", [delivered2[0]!])?.use_count).toBe(
      beforeChosen + 1,
    );
    if (delivered2[1]) {
      expect(ctx.store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = ?", [delivered2[1]])?.use_count).toBe(
        beforeOther,
      );
    }
    expect(ctx.store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = ?", [notDeliveredID!])?.use_count ?? 0).toBe(
      beforeNotDelivered,
    );
    const usage2 = ctx.store.get<{ telemetry_json: string }>(
      "SELECT telemetry_json FROM retrieval_usage WHERE project_id = ? AND session_id = ? AND slot_id = ?",
      [ctx.projectID, ctx.sessionID, "slot_use_2"],
    )!;
    expect(parseObj(usage2.telemetry_json).usedSource).toBe("explicit");

    // Fallback legado: somente sem telemetria de injeção para o slot (startTurn+endTurn sem inject).
    const ctxLegacy = setup("memoria-e9-legacy-");
    insertNote(ctxLegacy.store, ctxLegacy.projectID, "note_legacy_use", "REGRA_LEGADO uso sem inject no turno");
    startTurn(ctxLegacy.store, ctxLegacy.config, {
      project: ctxLegacy.project,
      sessionID: ctxLegacy.sessionID,
      slotID: "slot_legacy_use",
      text: "REGRA_LEGADO uso sem inject",
    });
    endTurn(ctxLegacy.store, ctxLegacy.config, {
      project: ctxLegacy.project,
      sessionID: ctxLegacy.sessionID,
      slotID: "slot_legacy_use",
      userText: "REGRA_LEGADO uso sem inject",
      assistantText: "ok",
      ts: now(),
    });
    expect(ctxLegacy.store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = 'note_legacy_use'")?.use_count).toBe(1);
  });

  test("E9.3 outcome: delivered sem uso observável não credita; uso observável referenciado credita só a usada", () => {
    const ctx = setup("memoria-e9-outcome-", (config) => {
      config.injection.dynamicTokens = 130;
      config.rag = { ...config.rag, enabled: true, maxContextTokens: 130, maxItemsPerChannel: 4 };
      config.agents = { adaptiveTokens: 0, dynamicTokens: 0, specializationTokens: 0, strategiesTokens: 0 };
    });
    const plan = createPlan(ctx.store, {
      projectID: ctx.projectID,
      sessionID: ctx.sessionID,
      title: "Plano E9 outcome",
      goal: "Creditar apenas uso observável",
      steps: [{ title: "Etapa E9 outcome" }],
    });
    const step = plan.steps[0]!;
    ctx.store.run("UPDATE plans SET current_step_id = ? WHERE id = ?", [step.id, plan.id]);
    for (let i = 0; i < 8; i++) {
      insertNote(
        ctx.store,
        ctx.projectID,
        `note_out_${i}`,
        `REGRA_OUTCOME_${i} contrato orçamento memória crédito ${"detalhe ".repeat(5)}`,
        { evidenceType: "ferramenta" },
      );
    }
    const query = "REGRA_OUTCOME contrato orçamento memória crédito";
    startTurn(ctx.store, ctx.config, { project: ctx.project, sessionID: ctx.sessionID, slotID: "slot_out", text: query });
    const slot = slotOf(ctx.store, "slot_out");
    const injected = inject(
      ctx.store,
      {
        project: ctx.project,
        session: ctx.store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [ctx.sessionID])!,
        slot,
        query,
        agent: "software-engineer",
        hybrid: false,
        head: "",
      },
      ctx.config,
    );
    const delivered = injected.dynamic.stages.deliveredNoteIDs;
    expect(delivered.length).toBeGreaterThan(0);

    // Entregue sem uso observável: outcome não credita nada.
    const endedUnknown = endTurn(ctx.store, ctx.config, {
      project: ctx.project,
      sessionID: ctx.sessionID,
      slotID: "slot_out",
      userText: query,
      assistantText: "ok",
      ts: now(),
    });
    expect(endedUnknown.usedStatus).toBe("unknown");
    const outcomeWithoutUse = attributeStepOutcome(ctx.store, {
      projectID: ctx.projectID,
      planID: plan.id,
      stepID: step.id,
      outcome: "completed",
      sessionID: ctx.sessionID,
      dedupeKey: "e9-out-no-use",
    });
    expect(outcomeWithoutUse.noteIDs).toEqual([]);
    for (const id of delivered) {
      expect(
        ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM memory_utility WHERE project_id = ? AND entity_type = 'note' AND entity_id = ?", [
          ctx.projectID,
          id,
        ])?.n ?? 0,
      ).toBe(0);
    }

    // Uso observável por referência em outro slot do mesmo passo: credita apenas a nota usada.
    startTurn(ctx.store, ctx.config, { project: ctx.project, sessionID: ctx.sessionID, slotID: "slot_out_used", text: query });
    const slotUsed = slotOf(ctx.store, "slot_out_used");
    const injectedUsed = inject(
      ctx.store,
      {
        project: ctx.project,
        session: ctx.store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [ctx.sessionID])!,
        slot: slotUsed,
        query,
        agent: "software-engineer",
        hybrid: false,
        head: "",
      },
      ctx.config,
    );
    const delivered2 = injectedUsed.dynamic.stages.deliveredNoteIDs;
    expect(delivered2.length).toBeGreaterThan(0);
    const usedID = delivered2[0]!;
    const usedStatement = ctx.store.get<{ statement: string }>("SELECT statement FROM notes WHERE id = ?", [usedID])!.statement;
    const endedUsed = endTurn(ctx.store, ctx.config, {
      project: ctx.project,
      sessionID: ctx.sessionID,
      slotID: "slot_out_used",
      userText: query,
      assistantText: `Evidência aplicada: ${usedStatement}`,
      ts: now(),
    });
    expect(endedUsed.usedStatus).toBe("observed");
    expect(endedUsed.usedNoteIDs).toEqual([usedID]);
    const outcome = attributeStepOutcome(ctx.store, {
      projectID: ctx.projectID,
      planID: plan.id,
      stepID: step.id,
      outcome: "completed",
      sessionID: ctx.sessionID,
      dedupeKey: "e9-out-used",
    });
    expect(outcome.noteIDs).toEqual([usedID]);
    const stored = ctx.store.get<{ note_ids: string }>("SELECT note_ids FROM memory_outcomes WHERE id = ?", [outcome.outcomeID])!;
    expect(parseList(stored.note_ids)).toEqual([usedID]);
    const deliveredSet = new Set(delivered);
    const notDelivered = injected.dynamic.stages.retrievedNoteIDs.filter((id) => !deliveredSet.has(id));
    const otherDelivered = [...new Set([...delivered, ...delivered2])].filter((id) => id !== usedID);
    for (const id of [...notDelivered, ...otherDelivered]) {
      expect(
        ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM memory_utility WHERE project_id = ? AND entity_type = 'note' AND entity_id = ?", [
          ctx.projectID,
          id,
        ])?.n ?? 0,
      ).toBe(0);
    }
    expect(
      ctx.store.get<{ helpful: number }>("SELECT helpful FROM memory_utility WHERE project_id = ? AND entity_type = 'note' AND entity_id = ?", [
        ctx.projectID,
        usedID,
      ])?.helpful,
    ).toBe(1);
  });

  test("E9.4 ranking determinístico, explicação reconstrói boost e importance determinística com use_count", () => {
    const make = (order: number[]) => {
      const ctx = setup("memoria-e9-rank-");
      const fixedTs = 1_700_000_000_000;
      const specs = [
        { id: "note_r_a", statement: "REGRA_RANKING termo comum alfa" },
        { id: "note_r_b", statement: "REGRA_RANKING termo comum beta" },
        { id: "note_r_c", statement: "REGRA_RANKING termo comum gama" },
      ];
      for (const index of order) {
        const spec = specs[index]!;
        insertNote(ctx.store, ctx.projectID, spec.id, spec.statement, { ts: fixedTs, importance: 0.7 });
      }
      const hits1 = searchNotes(ctx.store, { projectID: ctx.projectID, query: "REGRA_RANKING termo comum", limit: 10 });
      const hits2 = searchNotes(ctx.store, { projectID: ctx.projectID, query: "REGRA_RANKING termo comum", limit: 10 });
      expect(hits1.map((hit) => hit.note.id)).toEqual(hits2.map((hit) => hit.note.id));
      for (const hit of hits1) {
        expect(hit.explanation).toBeDefined();
        const exp = hit.explanation!;
        const product =
          exp.factors.status *
          exp.factors.projectScope *
          exp.factors.confirmations *
          exp.factors.useCount *
          exp.factors.importance *
          exp.factors.age;
        expect(exp.boost).toBeCloseTo(product, 10);
        expect(exp.boost).toBeCloseTo(explainNoteRanking(hit.note, ctx.projectID, exp.ts).boost, 10);
      }
      const stable = noteImportance(hits1[0]!.note, fixedTs);
      expect(noteImportance(hits1[0]!.note, fixedTs)).toBe(stable);
      return { ctx, ids: hits1.map((hit) => hit.note.id), fixedTs };
    };
    const forward = make([0, 1, 2]);
    const reverse = make([2, 1, 0]);
    expect(forward.ids).toEqual(reverse.ids);

    const note = forward.ctx.store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [forward.ids[0]!])!;
    const fixedTs = forward.fixedTs;
    const applied = markNotesUsed(forward.ctx.store, [note.id], fixedTs);
    expect(applied).toEqual([note.id]);
    const updated = forward.ctx.store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [note.id])!;
    expect(updated.use_count).toBe(1);
    expect(updated.last_used_at).toBe(fixedTs);
    expect(updated.importance).toBeCloseTo(noteImportance(updated, fixedTs), 10);
    // Nota inválida não incrementa.
    forward.ctx.store.run("UPDATE notes SET valid = 0 WHERE id = ?", [note.id]);
    expect(markNotesUsed(forward.ctx.store, [note.id], fixedTs)).toEqual([]);
    expect(forward.ctx.store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = ?", [note.id])?.use_count).toBe(1);
  });

  test("E9.5 orçamento nominal×efetivo e compacto; agents zero não fura teto; relatório de injeção", () => {
    const ctx = setup("memoria-e9-budget-");
    const resolvedDefault = resolveContextBudget(ctx.config, false);
    expect(resolvedDefault.budget.nominal.stableTokens).toBe(800);
    expect(resolvedDefault.budget.nominal.dynamicTokens).toBe(1400);
    expect(resolvedDefault.budget.nominal.ragMaxContextTokens).toBe(1400);
    expect(resolvedDefault.budget.nominal.total).toBe(2200);
    expect(resolvedDefault.budget.nominal.note).toContain("2300");
    expect(resolvedDefault.budget.effective.stableTokens).toBe(800);
    expect(resolvedDefault.budget.effective.dynamicTokens).toBe(1400);
    expect(resolvedDefault.budget.effective.total).toBe(2200);

    const resolvedCompact = resolveContextBudget(ctx.config, true);
    expect(resolvedCompact.budget.compact).toBe(true);
    expect(resolvedCompact.budget.effective.stableTokens).toBeLessThanOrEqual(350);
    expect(resolvedCompact.budget.effective.dynamicTokens).toBeLessThanOrEqual(450);
    expect(resolvedCompact.budget.effective.ragMaxContextTokens).toBeLessThanOrEqual(450);
    expect(resolvedCompact.budget.effective.planTokens).toBeLessThanOrEqual(120);
    expect(resolvedCompact.budget.effective.whiteboardTokens).toBeLessThanOrEqual(300);
    expect(resolvedCompact.budget.effective.agents.adaptiveTokens).toBeLessThanOrEqual(120);
    expect(resolvedCompact.budget.effective.agents.dynamicTokens).toBeLessThanOrEqual(100);
    expect(resolvedCompact.budget.effective.snapshot?.executiveTokens ?? 0).toBeLessThanOrEqual(220);
    expect(resolvedCompact.budget.effective.snapshot?.compactTokens ?? 0).toBeLessThanOrEqual(220);

    const ragOff = setup("memoria-e9-budget-ragoff-", (config) => {
      config.rag = { ...config.rag, enabled: false };
    });
    const compactRagOff = resolveContextBudget(ragOff.config, true);
    expect(compactRagOff.budget.effective.dynamicTokens).toBeLessThanOrEqual(450);
    insertNote(ragOff.store, ragOff.projectID, "note_budget_1", "REGRA_BUDGET contrato compacto off");
    startTurn(ragOff.store, ragOff.config, {
      project: ragOff.project,
      sessionID: ragOff.sessionID,
      slotID: "slot_budget_off",
      text: "REGRA_BUDGET contrato compacto off",
    });
    const slot = slotOf(ragOff.store, "slot_budget_off");
    const compactInject = inject(
      ragOff.store,
      {
        project: ragOff.project,
        session: ragOff.store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [ragOff.sessionID])!,
        slot,
        query: "REGRA_BUDGET contrato compacto off",
        compact: true,
        agent: "software-engineer",
        head: "",
      },
      ragOff.config,
    );
    expect(compactInject.contextBudget.compact).toBe(true);
    expect(compactInject.contextBudget.effective.dynamicTokens).toBeLessThanOrEqual(450);
    expect(compactInject.dynamic.tokens).toBeLessThanOrEqual(compactInject.contextBudget.effective.dynamicTokens);
    expect(compactInject.stable.tokens).toBeLessThanOrEqual(compactInject.contextBudget.effective.stableTokens);
    expect(compactInject.contextBudget.used.total).toBe(compactInject.stable.tokens + compactInject.dynamic.tokens);
    expect(compactInject.contextBudget.used.total + compactInject.contextBudget.wasted.total).toBe(
      compactInject.contextBudget.effective.total,
    );

    // Orçamento zero de agentes não força mínimo oculto (Math.max(120,...) removido).
    const zeroAgents = {
      ...ragOff.config,
      agents: { adaptiveTokens: 0, dynamicTokens: 0, specializationTokens: 0, strategiesTokens: 0 },
      attention: { ...ragOff.config.attention, enabled: false },
    };
    const agent = agentContext(ragOff.store, zeroAgents, {
      projectID: ragOff.projectID,
      sessionID: ragOff.sessionID,
      agent: "builder",
      query: "teste",
    });
    expect(agent.specialization).toBe("");
    expect(agent.adaptive).toBe("");
    expect(agent.dynamic.text).toBe("");
  });

  test("E9.6 distribuição/truncamentos/desperdício: IDs omitidos não entram em included/delivered/usage/credit", () => {
    const ctx = setup("memoria-e9-dist-", (config) => {
      config.injection.dynamicTokens = 150;
      config.rag = { ...config.rag, enabled: true, maxContextTokens: 150, maxItemsPerChannel: 4 };
      config.agents = { adaptiveTokens: 0, dynamicTokens: 0, specializationTokens: 0, strategiesTokens: 0 };
    });
    for (let i = 0; i < 12; i++) {
      insertNote(
        ctx.store,
        ctx.projectID,
        `note_dist_${i}`,
        `REGRA_DIST_${i} distribuição truncamento desperdício orçamento ${"conteúdo ".repeat(6)}`,
        { evidenceType: "ferramenta" },
      );
    }
    const query = "REGRA_DIST distribuição truncamento desperdício orçamento";
    startTurn(ctx.store, ctx.config, {
      project: ctx.project,
      sessionID: ctx.sessionID,
      slotID: "slot_dist",
      text: query,
    });
    const slot = slotOf(ctx.store, "slot_dist");
    const result = inject(
      ctx.store,
      {
        project: ctx.project,
        session: ctx.store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [ctx.sessionID])!,
        slot,
        query,
        agent: "software-engineer",
        hybrid: false,
        head: "",
      },
      ctx.config,
    );
    const included = new Set(result.dynamic.stages.includedNoteIDs);
    const delivered = new Set(result.dynamic.stages.deliveredNoteIDs);
    const omitted = result.dynamic.stages.retrievedNoteIDs.filter((id) => !included.has(id));
    expect(omitted.length).toBeGreaterThan(0);
    expect(result.contextBudget.truncated).toBe(true);
    expect(result.contextBudget.omittedCandidates).toBeGreaterThanOrEqual(omitted.length);
    expect(result.contextBudget.sections.semantic?.omitted ?? 0).toBeGreaterThanOrEqual(0);
    const usage = ctx.store.get<{ note_ids: string; delivered_note_ids_json: string; telemetry_json: string }>(
      "SELECT note_ids, delivered_note_ids_json, telemetry_json FROM retrieval_usage WHERE project_id = ? AND session_id = ? AND slot_id = ?",
      [ctx.projectID, ctx.sessionID, "slot_dist"],
    )!;
    const usageNotes = new Set(parseList(usage.note_ids));
    const usageDelivered = new Set(parseList(usage.delivered_note_ids_json));
    for (const id of omitted) {
      expect(usageNotes.has(id)).toBe(false);
      expect(usageDelivered.has(id)).toBe(false);
      expect(delivered.has(id)).toBe(false);
    }
    for (const id of delivered) expect(usageDelivered.has(id)).toBe(true);
    const telemetry = parseObj(usage.telemetry_json);
    expect((telemetry.budget as Record<string, unknown>).truncated).toBe(true);
  });

  test("E9.7 degradação semântica: provider indisponível/restrito faz fallback lexical local sem gravar query embedding inválido", async () => {
    const dir = tempDir("memoria-e9-sem-");
    const config = baseConfig(dir);
    config.rag = { ...config.rag, enabled: true, maxContextTokens: 700 };
    let failCalls = 0;
    const failing = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        failCalls++;
        return new Response("falha simulada", { status: 500 });
      },
    });
    cleanups.push(() => failing.stop(true));
    config.embeddings = {
      ...config.embeddings,
      mode: "semantic-local",
      provider: "openai-compatible",
      baseURL: `http://127.0.0.1:${failing.port}`,
      model: "local-fake",
      timeoutMs: 150,
    };
    const store = new Store(config.db);
    let closed = false;
    cleanups.push(() => {
      if (closed) return;
      closed = true;
      try {
        store.close();
      } catch {
        // ignore
      }
    });
    const project = ensureProject(store, { id: "prj_e9_sem", directory: join(dir, "proj") });
    const sessionID = "ses_e9_sem";
    ensureSession(store, { sessionID, projectID: project.id, directory: join(dir, "proj") });
    insertNote(store, project.id, "note_sem_1", "REGRA_SEMANTICA fallback lexical local orçamento contexto", {
      evidenceType: "ferramenta",
    });

    const status = await ensureQueryEmbeddingDetailed(store, config, "REGRA_SEMANTICA fallback lexical", project.id);
    expect(status.ok).toBe(false);
    expect(status.degraded).toBe(true);
    expect(status.status).toBe("unavailable");
    expect(status.fallback).toBe("local");
    expect(failCalls).toBeGreaterThanOrEqual(1);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM query_embeddings")?.n ?? 0).toBe(0);

    const restrictedCallsBefore = failCalls;
    const restricted = { ...config, privacy: { ...config.privacy, restricted: true } };
    const restrictedStatus = await ensureQueryEmbeddingDetailed(
      store,
      restricted,
      "REGRA_SEMANTICA restrita",
      project.id,
    );
    expect(restrictedStatus.status).toBe("restricted");
    expect(restrictedStatus.degraded).toBe(true);
    expect(restrictedStatus.reason).toBe("privacidade_restrita");
    expect(failCalls).toBe(restrictedCallsBefore);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM query_embeddings")?.n ?? 0).toBe(0);

    // Rotas HTTP: /v1/inject e /v1/rag/retrieve degradam com diagnóstico e fallback lexical sem crash.
    const server = createApi({ store, config });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    cleanups.push(() => new Promise<void>((done) => server.close(() => done())));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    const token = readFileSync(config.tokenFile, "utf8").trim();
    const authHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const capRes = await fetch(`${base}/v1/capability/issue`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ projectID: project.id, sessionID, agent: "software-engineer" }),
    });
    expect(capRes.status).toBe(200);
    const capability = ((await capRes.json()) as { capability: string }).capability;

    const injectRes = await fetch(`${base}/v1/inject`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        project: { id: project.id, directory: project.directory },
        sessionID,
        query: "REGRA_SEMANTICA fallback lexical local",
        hybrid: true,
      }),
    });
    expect(injectRes.status).toBe(200);
    const injectBody = (await injectRes.json()) as {
      semanticProvider?: string;
      degradation?: { degraded?: boolean; status?: string };
      contextBudget?: Record<string, unknown>;
      dynamic?: { text?: string };
    };
    expect(injectBody.semanticProvider).toBe("unavailable");
    expect(injectBody.degradation?.degraded).toBe(true);
    expect(injectBody.contextBudget).toBeTruthy();
    expect(injectBody.dynamic?.text ?? "").toContain("REGRA_SEMANTICA");

    const ragRes = await fetch(`${base}/v1/rag/retrieve`, {
      method: "POST",
      headers: { ...authHeaders, "x-memd-capability": capability, "x-memd-agent": "software-engineer" },
      body: JSON.stringify({ projectID: project.id, sessionID, query: "REGRA_SEMANTICA fallback lexical local", hybrid: true }),
    });
    expect(ragRes.status).toBe(200);
    const ragBody = (await ragRes.json()) as {
      semanticProvider?: string;
      degradation?: { degraded?: boolean; status?: string };
      retrieved?: number;
      channels?: Record<string, unknown>;
      items?: unknown[];
    };
    expect(ragBody.semanticProvider).toBe("unavailable");
    expect(ragBody.degradation?.degraded).toBe(true);
    expect(ragBody.retrieved).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(ragBody.items)).toBe(true);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM query_embeddings")?.n ?? 0).toBe(0);
  });

  test("E9.9 seis momentos (stored → retrieved → selected → included → delivered → used); memória cortada não recebe crédito", () => {
    const ctx = setup("memoria-e9-funnel6-", (config) => {
      config.injection.dynamicTokens = 115;
      config.rag = { ...config.rag, enabled: true, maxContextTokens: 115, maxItemsPerChannel: 4 };
      config.agents = { adaptiveTokens: 0, dynamicTokens: 0, specializationTokens: 0, strategiesTokens: 0 };
    });
    for (let i = 0; i < 10; i++) {
      insertNote(
        ctx.store,
        ctx.projectID,
        `note_six_${i}`,
        `REGRA_SEIS_${i} funil armazenada recuperada selecionada incluida entregue utilizada ${"detalhe ".repeat(5)}`,
        { evidenceType: "ferramenta" },
      );
    }
    // Nota inválida não entra em stored.
    insertNote(ctx.store, ctx.projectID, "note_six_invalid", "REGRA_SEIS invalida fora do funil", { evidenceType: "ferramenta" });
    ctx.store.run("UPDATE notes SET valid = 0 WHERE id = 'note_six_invalid'");
    const query = "REGRA_SEIS funil armazenada recuperada selecionada incluida entregue utilizada";
    startTurn(ctx.store, ctx.config, { project: ctx.project, sessionID: ctx.sessionID, slotID: "slot_six", text: query });
    const injected = inject(
      ctx.store,
      {
        project: ctx.project,
        session: ctx.store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [ctx.sessionID])!,
        slot: slotOf(ctx.store, "slot_six"),
        query,
        agent: "software-engineer",
        hybrid: false,
        head: "",
      },
      ctx.config,
    );
    const funnel = injected.contextBudget.funnel;
    expect(funnel.stored).toBe(10);
    expect(injected.contextBudget.storedNotes).toBe(10);
    expect(funnel.stored).toBeGreaterThanOrEqual(funnel.retrieved);
    expect(funnel.retrieved).toBeGreaterThanOrEqual(funnel.selected);
    expect(funnel.selected).toBeGreaterThanOrEqual(funnel.included);
    expect(funnel.included).toBeGreaterThanOrEqual(funnel.delivered);
    expect(funnel.retrieved).toBeGreaterThan(funnel.delivered);
    expect(funnel.delivered).toBeGreaterThan(0);
    expect(funnel.used).toBe("unknown");
    expect(injected.dynamic.budget.funnel).toEqual(funnel);
    const usage = ctx.store.get<{ delivered_note_ids_json: string; telemetry_json: string }>(
      "SELECT delivered_note_ids_json, telemetry_json FROM retrieval_usage WHERE project_id = ? AND session_id = ? AND slot_id = ?",
      [ctx.projectID, ctx.sessionID, "slot_six"],
    )!;
    const telemetry = parseObj(usage.telemetry_json);
    expect((telemetry.stages as Record<string, unknown>).storedNotes).toBe(10);
    expect((telemetry.funnel as Record<string, unknown>).stored).toBe(10);
    expect((telemetry.funnel as Record<string, unknown>).used).toBe("unknown");
    // Memória recuperada e cortada pelo orçamento não recebe crédito no fim do turno sem uso observável.
    const delivered = new Set(parseList(usage.delivered_note_ids_json));
    const cut = injected.dynamic.stages.retrievedNoteIDs.filter((id) => !delivered.has(id));
    expect(cut.length).toBeGreaterThan(0);
    const ended = endTurn(ctx.store, ctx.config, {
      project: ctx.project,
      sessionID: ctx.sessionID,
      slotID: "slot_six",
      userText: query,
      assistantText: "ok",
      ts: now(),
    });
    expect(ended.usedStatus).toBe("unknown");
    for (const id of cut) {
      expect(ctx.store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = ?", [id])?.use_count).toBe(0);
    }
    for (const id of delivered) {
      expect(ctx.store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = ?", [id])?.use_count).toBe(0);
    }
  });

  test("E9.10 política de recuperação por estado/ação do AFM (REASSESS/RESUME/verificação) é read-only e tem fallback genérico", () => {
    const ctx = setup("memoria-e9-policy-", (config) => {
      config.attention = { ...config.attention, enabled: true };
      config.injection.dynamicTokens = 420;
      config.rag = { ...config.rag, enabled: true, maxContextTokens: 420, maxItemsPerChannel: 4 };
      config.agents = { adaptiveTokens: 0, dynamicTokens: 0, specializationTokens: 0, strategiesTokens: 0 };
    });
    insertNote(
      ctx.store,
      ctx.projectID,
      "note_reassess_errors",
      "tentativas anteriores falharam com erros e hipoteses descartadas no conector",
      { type: "licao", status: "hipotese", evidenceType: "ferramenta" },
    );
    insertNote(
      ctx.store,
      ctx.projectID,
      "note_resume_checkpoint",
      "checkpoint atualizado e mudancas durante pausa freshness stale",
      { type: "decisao", status: "confirmada", evidenceType: "ferramenta" },
    );
    insertNote(
      ctx.store,
      ctx.projectID,
      "note_verify_criteria",
      "criterios de aceite evidencias de teste validas",
      { type: "restricao", status: "confirmada", evidenceType: "ferramenta" },
    );
    insertNote(ctx.store, ctx.projectID, "note_policy_generic", "problema investigacao geral do projeto", {
      type: "fato",
      status: "confirmada",
      evidenceType: "ferramenta",
    });
    const seedState = (state: string) => {
      const ts = now();
      ctx.store.run(
        `INSERT OR REPLACE INTO attention_states(project_id, session_id, agent, state, active_work_id, active_progress,
           exploration_count, reassess_without_progress, quick_tasks_streak, last_progress_at, last_decision_at, created_at, updated_at)
         VALUES(?, ?, ?, ?, NULL, 0, 0, 0, 0, NULL, ?, ?, ?)`,
        [ctx.projectID, ctx.sessionID, "software-engineer", state, ts, ts, ts],
      );
    };
    const seedDecision = (action: string, fromState: string, toState: string) => {
      ctx.store.run(
        `INSERT INTO attention_decisions(id, project_id, session_id, agent, from_state, to_state, from_work_id, to_work_id,
           action, reason, score, switch_cost, progress_delta, meta_json, created_at)
         VALUES(?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, 0, 0, 0, '{}', ?)`,
        [randomIdLocal("adec"), ctx.projectID, ctx.sessionID, "software-engineer", fromState, toState, action, "teste", now()],
      );
    };
    const afmSnapshot = () =>
      JSON.stringify({
        states: ctx.store.all("SELECT * FROM attention_states WHERE project_id = ? ORDER BY session_id, agent", [ctx.projectID]),
        decisions: ctx.store.all("SELECT * FROM attention_decisions WHERE project_id = ? ORDER BY id", [ctx.projectID]),
        snapshots: ctx.store.all("SELECT * FROM task_snapshots WHERE project_id = ? ORDER BY id", [ctx.projectID]),
        plans: ctx.store.all("SELECT * FROM plans WHERE project_id = ? ORDER BY id", [ctx.projectID]),
      });
    const query = "investigacao problema";
    const idsOf = (result: ReturnType<typeof retrieveMultiRag>) => result.selected.map((item) => item.entityID);

    // Fallback genérico sem estado AFM: sem expansão/canais extras.
    const generic = retrieveMultiRag(ctx.store, ctx.config, {
      projectID: ctx.projectID,
      projectDir: ctx.project.directory,
      query,
      sessionID: ctx.sessionID,
      agent: "software-engineer",
    });
    expect(generic.policy.intent).toBe("generic");
    expect(generic.policy.source).toBe("generic");
    expect(generic.policySummary.queryAugmented).toBe(false);
    expect(generic.policySummary.queryExpansionTerms).toEqual([]);
    expect(JSON.stringify(generic.policySummary)).not.toContain(query);
    expect(idsOf(generic)).not.toContain("note_reassess_errors");

    // REASSESS: prioriza tentativas/erros/hipóteses descartadas; não muta AFM.
    seedState("REASSESS");
    const snapshotReassess = afmSnapshot();
    const policyReassess = retrievalPolicyForAttention(ctx.store, ctx.config, {
      projectID: ctx.projectID,
      sessionID: ctx.sessionID,
      agent: "software-engineer",
    });
    expect(policyReassess.intent).toBe("reassess");
    expect(policyReassess.state).toBe("REASSESS");
    expect(policyReassess.priorities).toContain("tentativa");
    expect(policyReassess.priorities).toContain("hipotese");
    expect(policyReassess.channels).toContain("episodic");
    const ragReassess = retrieveMultiRag(ctx.store, ctx.config, {
      projectID: ctx.projectID,
      projectDir: ctx.project.directory,
      query,
      sessionID: ctx.sessionID,
      agent: "software-engineer",
    });
    expect(ragReassess.policy.intent).toBe("reassess");
    expect(ragReassess.policySummary.queryAugmented).toBe(true);
    expect(ragReassess.policySummary.queryExpansionTerms).toContain("tentativas anteriores");
    expect(JSON.stringify(ragReassess.policySummary)).not.toContain(query);
    expect(idsOf(ragReassess)).toContain("note_reassess_errors");
    expect(ragReassess.tokens).toBeLessThanOrEqual(420);
    expect(afmSnapshot()).toBe(snapshotReassess);

    // RESUME via ação persistida (state FOCUS): prioriza checkpoint/freshness.
    seedState("FOCUS");
    seedDecision("resume", "SUSPEND", "FOCUS");
    const snapshotResume = afmSnapshot();
    const policyResume = retrievalPolicyForAttention(ctx.store, ctx.config, {
      projectID: ctx.projectID,
      sessionID: ctx.sessionID,
      agent: "software-engineer",
    });
    expect(policyResume.intent).toBe("resume");
    expect(policyResume.action).toBe("resume");
    expect(policyResume.freshnessFirst).toBe(true);
    expect(policyResume.priorities).toEqual(expect.arrayContaining(["checkpoint", "mudanca", "freshness"]));
    const ragResume = retrieveMultiRag(ctx.store, ctx.config, {
      projectID: ctx.projectID,
      projectDir: ctx.project.directory,
      query,
      sessionID: ctx.sessionID,
      agent: "software-engineer",
    });
    expect(ragResume.policy.intent).toBe("resume");
    expect(ragResume.policySummary.queryAugmented).toBe(true);
    expect(ragResume.policySummary.queryExpansionTerms).toContain("checkpoint");
    expect(JSON.stringify(ragResume.policySummary)).not.toContain(query);
    expect(idsOf(ragResume)).toContain("note_resume_checkpoint");
    expect(afmSnapshot()).toBe(snapshotResume);

    // Verificação explícita: critérios/aceite/evidências, política estrita de evidência.
    const snapshotVerify = afmSnapshot();
    const policyVerify = retrievalPolicyForAttention(ctx.store, ctx.config, {
      projectID: ctx.projectID,
      sessionID: ctx.sessionID,
      agent: "software-engineer",
      intent: "verification",
    });
    expect(policyVerify.intent).toBe("verification");
    expect(policyVerify.evidenceStrict).toBe(true);
    expect(policyVerify.priorities).toEqual(expect.arrayContaining(["criterio", "aceite", "evidencia"]));
    const ragVerify = retrieveMultiRag(ctx.store, ctx.config, {
      projectID: ctx.projectID,
      projectDir: ctx.project.directory,
      query,
      sessionID: ctx.sessionID,
      agent: "software-engineer",
      intent: "verification",
    });
    expect(ragVerify.policy.intent).toBe("verification");
    expect(ragVerify.policySummary.queryAugmented).toBe(true);
    expect(ragVerify.policySummary.queryExpansionTerms).toContain("criterios de aceite");
    expect(JSON.stringify(ragVerify.policySummary)).not.toContain(query);
    expect(idsOf(ragVerify)).toContain("note_verify_criteria");
    expect(afmSnapshot()).toBe(snapshotVerify);

    // Fallback genérico quando atenção está desabilitada, mesmo com estado persistido.
    const snapshotDisabled = afmSnapshot();
    const disabledConfig = { ...ctx.config, attention: { ...ctx.config.attention, enabled: false } };
    const policyDisabled = retrievalPolicyForAttention(ctx.store, disabledConfig, {
      projectID: ctx.projectID,
      sessionID: ctx.sessionID,
      agent: "software-engineer",
    });
    expect(policyDisabled.intent).toBe("generic");
    expect(policyDisabled.source).toBe("generic");
    expect(policyDisabled.reasons).toContain("atencao_desabilitada");
    const ragDisabled = retrieveMultiRag(ctx.store, disabledConfig, {
      projectID: ctx.projectID,
      projectDir: ctx.project.directory,
      query,
      sessionID: ctx.sessionID,
      agent: "software-engineer",
      intent: "verification",
    });
    expect(ragDisabled.policy.intent).toBe("generic");
    expect(ragDisabled.policySummary.source).toBe("generic");
    expect(afmSnapshot()).toBe(snapshotDisabled);
  });

  test("E9.11 validade/freshness: expirada/hipótese/desatualizada não igualam confirmada/válida nem são evidência suficiente; telemetria expõe validade", () => {
    const ctx = setup("memoria-e9-validity-");
    const fixedTs = 1_700_000_000_000;
    const valid = insertNote(
      ctx.store,
      ctx.projectID,
      "note_val_valid",
      "REGRA_VALIDADE contrato confirmado vigente valido",
      { ts: fixedTs, status: "confirmada", validUntil: 2_000_000_000_000, importance: 0.7 },
    );
    const expired = insertNote(
      ctx.store,
      ctx.projectID,
      "note_val_expired",
      "REGRA_VALIDADE contrato confirmado expirado vencido",
      { ts: fixedTs, status: "confirmada", validUntil: fixedTs - 1_000, importance: 0.7 },
    );
    const hypothesis = insertNote(
      ctx.store,
      ctx.projectID,
      "note_val_hypothesis",
      "REGRA_VALIDADE contrato hipotese investigacao",
      { ts: fixedTs, status: "hipotese", importance: 0.7 },
    );
    const preference = insertNote(
      ctx.store,
      ctx.projectID,
      "note_val_pref",
      "REGRA_VALIDADE preferencia formato codigo",
      { ts: fixedTs, type: "preferencia", status: "confirmada", importance: 0.7 },
    );

    const validInfo = noteValidity(valid, fixedTs);
    expect(validInfo.expired).toBe(false);
    expect(validInfo.freshness).toBe("atual");
    expect(validInfo.sufficientForSuccess).toBe(true);
    expect(validInfo.typePolicy).toBe("decisao_ate_substituicao");
    expect(noteEvidenceSufficiency(valid, fixedTs)).toBe("sufficient");

    const expiredInfo = noteValidity(expired, fixedTs);
    expect(expiredInfo.expired).toBe(true);
    expect(expiredInfo.freshness).toBe("expirada");
    expect(expiredInfo.sufficientForSuccess).toBe(false);
    expect(noteEvidenceSufficiency(expired, fixedTs)).toBe("insufficient");

    const hypothesisInfo = noteValidity(hypothesis, fixedTs);
    expect(hypothesisInfo.hypothesis).toBe(true);
    expect(hypothesisInfo.freshness).toBe("hipotese");
    expect(hypothesisInfo.sufficientForSuccess).toBe(false);
    expect(hypothesisInfo.typePolicy).toBe("hipotese_ate_confirmar_ou_refutar");
    expect(noteEvidenceSufficiency(hypothesis, fixedTs)).toBe("investigation_only");

    const staleInfo = noteValidity(valid, fixedTs, { stale: true });
    expect(staleInfo.stale).toBe(true);
    expect(staleInfo.freshness).toBe("desatualizada");
    expect(staleInfo.sufficientForSuccess).toBe(false);
    expect(noteValidity(preference, fixedTs).typePolicy).toBe("preferencia_ate_revogacao");

    const validBoost = rankBoost(valid, ctx.projectID, fixedTs);
    const expiredBoost = rankBoost(expired, ctx.projectID, fixedTs);
    const hypothesisBoost = rankBoost(hypothesis, ctx.projectID, fixedTs);
    const staleBoost = rankBoost(valid, ctx.projectID, fixedTs, { stale: true });
    expect(validBoost).toBeGreaterThan(expiredBoost);
    expect(validBoost).toBeGreaterThan(hypothesisBoost);
    expect(validBoost).toBeGreaterThan(staleBoost);
    const validExp = explainNoteRanking(valid, ctx.projectID, fixedTs);
    const expiredExp = explainNoteRanking(expired, ctx.projectID, fixedTs);
    expect(validExp.factors.validity).toBe(1);
    expect(expiredExp.factors.validity).toBeLessThan(1);
    expect(validExp.factors.validity).toBeGreaterThan(expiredExp.factors.validity);
    expect(validExp.validity.freshness).toBe("atual");
    expect(expiredExp.validity.freshness).toBe("expirada");

    const hits = searchNotes(ctx.store, {
      projectID: ctx.projectID,
      query: "REGRA_VALIDADE contrato confirmado",
      includeHypotheses: true,
      includeGlobal: true,
      limit: 10,
    });
    const hitValid = hits.find((hit) => hit.note.id === "note_val_valid");
    const hitExpired = hits.find((hit) => hit.note.id === "note_val_expired");
    expect(hitValid?.explanation?.validity.sufficientForSuccess).toBe(true);
    expect(hitValid?.explanation?.validity.freshness).toBe("atual");
    expect(hitExpired?.explanation?.validity.sufficientForSuccess).toBe(false);
    expect(hitExpired?.explanation?.validity.freshness).toBe("expirada");
    expect(hits[0]?.note.id).toBe("note_val_valid");

    // Telemetria de injeção expõe evidência/freshness dos entregues.
    insertNote(
      ctx.store,
      ctx.projectID,
      "note_val_inject",
      "REGRA_VALIDADE_TEL contrato telemetria validade expirada",
      {
        ts: fixedTs,
        status: "confirmada",
        evidenceType: "ferramenta",
        validUntil: fixedTs - 1_000,
      },
    );
    const query = "REGRA_VALIDADE_TEL contrato telemetria validade";
    startTurn(ctx.store, ctx.config, { project: ctx.project, sessionID: ctx.sessionID, slotID: "slot_val_tel", text: query });
    const injected = inject(
      ctx.store,
      {
        project: ctx.project,
        session: ctx.store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [ctx.sessionID])!,
        slot: slotOf(ctx.store, "slot_val_tel"),
        query,
        agent: "software-engineer",
        hybrid: false,
        head: "",
      },
      ctx.config,
    );
    expect(injected.dynamic.stages.deliveredNoteIDs).toContain("note_val_inject");
    const validityItem = injected.contextBudget.deliveredValidity.find((item) => item.noteID === "note_val_inject");
    expect(validityItem).toBeDefined();
    expect(validityItem!.expired).toBe(true);
    expect(validityItem!.freshness).toBe("expirada");
    expect(validityItem!.sufficientForSuccess).toBe(false);
    expect(injected.contextBudget.evidence.insufficient + injected.contextBudget.evidence.investigationOnly).toBeGreaterThanOrEqual(1);
    const usage = ctx.store.get<{ telemetry_json: string }>(
      "SELECT telemetry_json FROM retrieval_usage WHERE project_id = ? AND session_id = ? AND slot_id = ?",
      [ctx.projectID, ctx.sessionID, "slot_val_tel"],
    )!;
    const telemetry = parseObj(usage.telemetry_json);
    expect(telemetry.evidence).toBeTruthy();
    expect(Array.isArray(telemetry.deliveredValidity)).toBe(true);
  });

  test("E9.8 neural shadow/RL defaults e pesos de atenção inalterados", () => {
    const config = defaultConfig();
    expect(config.attention.neural.enabled).toBe(false);
    expect(config.attention.neural.shadow).toBe(true);
    expect(config.attention.neural.rl.enabled).toBe(false);
    expect(config.attention.weights).toEqual({
      importance: 1.0,
      urgency: 0.8,
      impact: 0.7,
      unblock: 0.8,
      effort: -0.4,
      progress: 0.6,
      confidence: 0.6,
      wait: 0.5,
      switchCost: -0.7,
      learning: 0.4,
      neural: 0.0,
    });
  });
});
