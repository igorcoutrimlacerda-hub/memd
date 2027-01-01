import type { Store } from "../db.ts";
import { applyStrategyOutcome } from "./strategies.ts";
import { isSyntheticSpecializationID } from "./synthetic-specializations.ts";
import { now, randomId } from "../util.ts";

function parseJsonObj(raw: string | null | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw ?? "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function cleanList(values: Array<string | undefined> | undefined): string[] {
  return [...new Set((values ?? []).filter((id): id is string => typeof id === "string" && id.length > 0))];
}

function parseList(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
  } catch {
    return [];
  }
}

export interface RetrievalStagesInput {
  retrievedNoteIDs?: string[];
  selectedNoteIDs?: string[];
  includedNoteIDs?: string[];
  deliveredNoteIDs?: string[];
  usedNoteIDs?: string[];
  retrievedChecklistIDs?: string[];
  selectedChecklistIDs?: string[];
  includedChecklistIDs?: string[];
  deliveredChecklistIDs?: string[];
  retrievedStrategyIDs?: string[];
  selectedStrategyIDs?: string[];
  includedStrategyIDs?: string[];
  deliveredStrategyIDs?: string[];
}

export interface RetrievalUsageInput {
  projectID: string;
  sessionID: string;
  slotID?: string | null;
  stepID?: string | null;
  noteIDs: string[];
  checklistIDs: string[];
  strategyIDs?: string[];
  stages?: RetrievalStagesInput;
  telemetry?: Record<string, unknown>;
  deliveryID?: string;
  deliveryStatus?: string;
  preparedAt?: number;
}

/** Records which memories were actually put into the prompt for a session/turn (dedup by session+slot). */
export function recordRetrievalUsage(store: Store, input: RetrievalUsageInput): string | undefined {
  const noteIDs = cleanList(input.noteIDs);
  const checklistIDs = cleanList(input.checklistIDs);
  const strategyIDs = cleanList(input.strategyIDs ?? []);
  const stages = input.stages ?? {};
  const stageColumns: Array<{ column: string; values: string[] }> = [
    { column: "retrieved_note_ids_json", values: cleanList(stages.retrievedNoteIDs) },
    { column: "selected_note_ids_json", values: cleanList(stages.selectedNoteIDs) },
    { column: "included_note_ids_json", values: cleanList(stages.includedNoteIDs) },
    { column: "delivered_note_ids_json", values: cleanList(stages.deliveredNoteIDs) },
    { column: "used_note_ids_json", values: cleanList(stages.usedNoteIDs) },
    { column: "retrieved_checklist_ids_json", values: cleanList(stages.retrievedChecklistIDs) },
    { column: "selected_checklist_ids_json", values: cleanList(stages.selectedChecklistIDs) },
    { column: "included_checklist_ids_json", values: cleanList(stages.includedChecklistIDs) },
    { column: "delivered_checklist_ids_json", values: cleanList(stages.deliveredChecklistIDs) },
    { column: "retrieved_strategy_ids_json", values: cleanList(stages.retrievedStrategyIDs) },
    { column: "selected_strategy_ids_json", values: cleanList(stages.selectedStrategyIDs) },
    { column: "included_strategy_ids_json", values: cleanList(stages.includedStrategyIDs) },
    { column: "delivered_strategy_ids_json", values: cleanList(stages.deliveredStrategyIDs) },
  ];
  const telemetryInput = input.telemetry ?? {};
  const hasTelemetry = Object.keys(telemetryInput).length > 0;
  if (noteIDs.length === 0 && checklistIDs.length === 0 && strategyIDs.length === 0 && !hasTelemetry) {
    return undefined;
  }
  const ts = now();
  let stepID = (input.stepID ?? "").trim();
  if (!stepID) {
    const active = store.get<{ current_step_id: string | null }>(
      "SELECT current_step_id FROM plans WHERE project_id = ? AND status = 'ativo' ORDER BY updated_at DESC LIMIT 1",
      [input.projectID],
    );
    stepID = active?.current_step_id ?? "";
  }
  const slotID = input.slotID ?? "";
  const existing = store.get<Record<string, unknown>>(
    "SELECT * FROM retrieval_usage WHERE project_id = ? AND session_id = ? AND slot_id = ?",
    [input.projectID, input.sessionID, slotID],
  );
  if (existing) {
    const existingNotes = parseList(String(existing.note_ids ?? "[]"));
    const existingChecklist = parseList(String(existing.checklist_ids ?? "[]"));
    const existingStrategies = parseList(String(existing.strategy_ids ?? "[]"));
    const mergedNotes = cleanList([...existingNotes, ...noteIDs]);
    const mergedChecklist = cleanList([...existingChecklist, ...checklistIDs]);
    const mergedStrategies = cleanList([...existingStrategies, ...strategyIDs]);
    const mergedStages = stageColumns.map((stage) => {
      const prev = parseList(String(existing[stage.column] ?? "[]"));
      return cleanList([...prev, ...stage.values]);
    });
    const existingTelemetry = parseJsonObj(String(existing.telemetry_json ?? "{}"));
    const mergedTelemetry = { ...existingTelemetry, ...telemetryInput };
    const deliveryID = input.deliveryID ?? String(existing.delivery_id ?? "");
    const deliveryStatus = input.deliveryID ? (input.deliveryStatus ?? "prepared") : String(existing.delivery_status ?? "none");
    const preparedAt = input.deliveryID
      ? (input.preparedAt ?? ts)
      : typeof existing.prepared_at === "number"
        ? existing.prepared_at
        : null;
    const pluginConfirmedAt = input.deliveryID
      ? null
      : typeof existing.plugin_confirmed_at === "number"
        ? existing.plugin_confirmed_at
        : null;
    const appliedByPlugin = input.deliveryID ? "" : String(existing.applied_by_plugin ?? "");
    const sets = [
      "step_id = ?",
      "note_ids = ?",
      "checklist_ids = ?",
      "strategy_ids = ?",
      ...stageColumns.map((stage) => `${stage.column} = ?`),
      "telemetry_json = ?",
      "delivery_id = ?",
      "delivery_status = ?",
      "prepared_at = ?",
      "plugin_confirmed_at = ?",
      "applied_by_plugin = ?",
      "updated_at = ?",
    ].join(", ");
    store.run(`UPDATE retrieval_usage SET ${sets} WHERE id = ?`, [
      stepID || String(existing.step_id ?? ""),
      JSON.stringify(mergedNotes),
      JSON.stringify(mergedChecklist),
      JSON.stringify(mergedStrategies),
      ...mergedStages.map((values) => JSON.stringify(values)),
      JSON.stringify(mergedTelemetry),
      deliveryID,
      deliveryStatus,
      preparedAt,
      pluginConfirmedAt,
      appliedByPlugin,
      ts,
      String(existing.id),
    ]);
    return String(existing.id);
  }
  const id = randomId("ret");
  const columns = [
    "id",
    "project_id",
    "session_id",
    "slot_id",
    "step_id",
    "note_ids",
    "checklist_ids",
    "strategy_ids",
    ...stageColumns.map((stage) => stage.column),
    "telemetry_json",
    "delivery_id",
    "delivery_status",
    "prepared_at",
    "created_at",
    "updated_at",
  ];
  store.run(
    `INSERT INTO retrieval_usage(${columns.join(", ")}) VALUES(${columns.map(() => "?").join(", ")})`,
    [
      id,
      input.projectID,
      input.sessionID,
      slotID,
      stepID,
      JSON.stringify(noteIDs),
      JSON.stringify(checklistIDs),
      JSON.stringify(strategyIDs),
      ...stageColumns.map((stage) => JSON.stringify(stage.values)),
      JSON.stringify(telemetryInput),
      input.deliveryID ?? "",
      input.deliveryStatus ?? (input.deliveryID ? "prepared" : "none"),
      input.deliveryID ? (input.preparedAt ?? ts) : null,
      ts,
      ts,
    ],
  );
  return id;
}

/** Registra IDs de memórias efetivamente usadas e a classificação declarado/inferido/desconhecido. */
export function recordUsedNoteIDs(
  store: Store,
  usageID: string,
  usedIDs: string[],
  ts = now(),
  meta: {
    status?: "observed" | "unknown";
    source?: string;
    classification?: "declared" | "inferred" | "unknown";
    deliveredCount?: number;
  } = {},
): string[] {
  const row = store.get<{
    used_note_ids_json: string;
    telemetry_json: string;
    declared_used_note_ids_json: string;
    inferred_used_note_ids_json: string;
  }>(
    "SELECT used_note_ids_json, telemetry_json, declared_used_note_ids_json, inferred_used_note_ids_json FROM retrieval_usage WHERE id = ?",
    [usageID],
  );
  if (!row) return [];
  const status = meta.status ?? "observed";
  const classification =
    meta.classification ??
    (meta.source === "explicit" ? "declared" : meta.source === "reference" ? "inferred" : status === "unknown" ? "unknown" : "inferred");
  const merged =
    status === "unknown"
      ? parseList(row.used_note_ids_json)
      : cleanList([...parseList(row.used_note_ids_json), ...usedIDs]);
  const declaredNext =
    classification === "declared"
      ? cleanList([...parseList(row.declared_used_note_ids_json), ...usedIDs])
      : parseList(row.declared_used_note_ids_json);
  const inferredNext =
    classification === "inferred"
      ? cleanList([...parseList(row.inferred_used_note_ids_json), ...usedIDs])
      : parseList(row.inferred_used_note_ids_json);
  const telemetry = {
    ...parseJsonObj(row.telemetry_json),
    usedCount: merged.length,
    usedAt: ts,
    usedStatus: status,
    usedSource: meta.source ?? "explicit",
    useClassification: classification,
    useClassificationCounts: {
      declared: declaredNext.length,
      inferred: inferredNext.length,
      unknown: classification === "unknown" ? Math.max(0, meta.deliveredCount ?? 0) : 0,
    },
  };
  store.run(
    `UPDATE retrieval_usage
        SET used_note_ids_json = ?, declared_used_note_ids_json = ?, inferred_used_note_ids_json = ?,
            used_status = ?, telemetry_json = ?, updated_at = ?
      WHERE id = ?`,
    [
      JSON.stringify(merged),
      JSON.stringify(declaredNext),
      JSON.stringify(inferredNext),
      classification,
      JSON.stringify(telemetry),
      ts,
      usageID,
    ],
  );
  return merged;
}
export interface OutcomeAttributionInput {
  projectID: string;
  planID: string;
  stepID: string;
  outcome: "completed" | "failed" | "blocked";
  sessionID?: string | null;
  attemptID?: string | null;
  strategyIDs?: string[];
  /** Chave de idempotência: evita creditar duas vezes o mesmo reenvio. */
  dedupeKey?: string;
}

export interface OutcomeAttributionResult {
  outcomeID: string;
  noteIDs: string[];
  checklistIDs: string[];
  strategyIDs: string[];
  declaredNoteIDs?: string[];
  inferredNoteIDs?: string[];
  retrievalEvents: number;
}

function utilityValue(helpful: number, harmful: number, neutral: number): number {
  const total = helpful + harmful + neutral;
  if (total <= 0) return 0;
  return Number(((helpful - harmful) / total).toFixed(3));
}

/**
 * Links memories retrieved during the latest attempt window of a step to its outcome
 * and updates bounded utility counters (completed=helpful, failed=harmful, blocked=neutral).
 * It records correlation evidence only; it never promotes/edits memories or canonical state.
 */
export function attributeStepOutcome(store: Store, input: OutcomeAttributionInput): OutcomeAttributionResult {
  const ts = now();
  // Reenvio idempotente: o crédito já foi concedido, apenas restitui a atribuição anterior.
  if (input.dedupeKey) {
    const prior = store.get<{
      id: string;
      note_ids: string;
      checklist_ids: string;
      strategy_ids: string;
      declared_note_ids: string;
      inferred_note_ids: string;
    }>(
      "SELECT id, note_ids, checklist_ids, strategy_ids, declared_note_ids, inferred_note_ids FROM memory_outcomes WHERE project_id = ? AND plan_id = ? AND step_id = ? AND dedupe_key = ? LIMIT 1",
      [input.projectID, input.planID, input.stepID, input.dedupeKey],
    );
    if (prior) {
      return {
        outcomeID: prior.id,
        noteIDs: parseList(prior.note_ids),
        checklistIDs: parseList(prior.checklist_ids),
        strategyIDs: parseList(prior.strategy_ids),
        declaredNoteIDs: parseList(prior.declared_note_ids),
        inferredNoteIDs: parseList(prior.inferred_note_ids),
        retrievalEvents: 0,
      };
    }
  }
  const step = store.get<{ created_at: number }>("SELECT created_at FROM plan_steps WHERE id = ? AND project_id = ?", [
    input.stepID,
    input.projectID,
  ]);
  const attempt = store.get<{ id: string; started_at: number }>(
    "SELECT id, started_at FROM plan_step_attempts WHERE project_id = ? AND plan_id = ? AND step_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
    [input.projectID, input.planID, input.stepID],
  );
  const attemptID = (input.attemptID ?? attempt?.id ?? "").trim();
  const minTs = Math.max(0, attempt?.started_at ?? step?.created_at ?? 0);
  const events = store.all<{
    note_ids: string;
    checklist_ids: string;
    used_note_ids_json: string;
    declared_used_note_ids_json: string;
    inferred_used_note_ids_json: string;
    delivered_checklist_ids_json: string;
    telemetry_json: string;
  }>(
    `SELECT note_ids, checklist_ids, used_note_ids_json, declared_used_note_ids_json, inferred_used_note_ids_json, delivered_checklist_ids_json, telemetry_json FROM retrieval_usage
      WHERE project_id = ? AND created_at >= ? AND (step_id = ? OR step_id = '' OR step_id IS NULL)
      ORDER BY created_at DESC LIMIT 200`,
    [input.projectID, minTs, input.stepID],
  );
  const noteIDs = new Set<string>();
  const declaredNoteIDs = new Set<string>();
  const inferredNoteIDs = new Set<string>();
  const checklistIDs = new Set<string>();
  for (const event of events) {
    const telemetry = parseJsonObj(event.telemetry_json);
    const staged = telemetry.stageFunnel === true;
    // E9/E10: em fluxo com injeção, apenas uso observável credita; declarado/inferido ficam separados.
    const notes = staged ? parseList(event.used_note_ids_json) : parseList(event.note_ids);
    const declared = staged ? parseList(event.declared_used_note_ids_json) : [];
    const inferred = staged ? parseList(event.inferred_used_note_ids_json) : [];
    const checklists = staged ? parseList(event.delivered_checklist_ids_json) : parseList(event.checklist_ids);
    for (const id of notes) noteIDs.add(id);
    for (const id of declared) declaredNoteIDs.add(id);
    for (const id of inferred) inferredNoteIDs.add(id);
    for (const id of checklists) checklistIDs.add(id);
  }
  const declaredList = [...declaredNoteIDs].filter((id) => !isSyntheticSpecializationID(id));
  const inferredList = [...inferredNoteIDs].filter((id) => !isSyntheticSpecializationID(id));
  const outcomeID = randomId("out");
  // E13: IDs sintéticos (`synspec_...`) jamais recebem crédito de uso/desfecho real.
  const noteList = [...noteIDs].filter((id) => !isSyntheticSpecializationID(id));
  const checklistList = [...checklistIDs].filter((id) => !isSyntheticSpecializationID(id));
  // Apenas estratégias declaradas como efetivamente aplicadas recebem crédito (nunca recomendações por si sós).
  const strategyList = [
    ...new Set(
      (input.strategyIDs ?? []).filter(
        (id): id is string => typeof id === "string" && id.length > 0 && !isSyntheticSpecializationID(id),
      ),
    ),
  ];
  store.tx(() => {
    store.run(
      `INSERT INTO memory_outcomes(id, project_id, plan_id, step_id, session_id, outcome, note_ids, checklist_ids, strategy_ids, declared_note_ids, inferred_note_ids, dedupe_key, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        outcomeID,
        input.projectID,
        input.planID,
        input.stepID,
        input.sessionID ?? null,
        input.outcome,
        JSON.stringify(noteList),
        JSON.stringify(checklistList),
        JSON.stringify(strategyList),
        JSON.stringify(declaredList),
        JSON.stringify(inferredList),
        input.dedupeKey ?? null,
        ts,
      ],
    );
    const bump = (entityType: string, entityID: string) => {
      const existing = store.get<{ helpful: number; harmful: number; neutral: number }>(
        "SELECT helpful, harmful, neutral FROM memory_utility WHERE project_id = ? AND entity_type = ? AND entity_id = ?",
        [input.projectID, entityType, entityID],
      );
      const helpful = (existing?.helpful ?? 0) + (input.outcome === "completed" ? 1 : 0);
      const harmful = (existing?.harmful ?? 0) + (input.outcome === "failed" ? 1 : 0);
      const neutral = (existing?.neutral ?? 0) + (input.outcome === "blocked" ? 1 : 0);
      const score = utilityValue(helpful, harmful, neutral);
      store.run(
        `INSERT INTO memory_utility(project_id, entity_type, entity_id, helpful, harmful, neutral, score, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, entity_type, entity_id) DO UPDATE SET
           helpful = excluded.helpful, harmful = excluded.harmful, neutral = excluded.neutral,
           score = excluded.score, updated_at = excluded.updated_at`,
        [input.projectID, entityType, entityID, helpful, harmful, neutral, score, ts],
      );
    };
    for (const id of noteList) bump("note", id);
    for (const id of checklistList) bump("checklist", id);
  });
  for (const strategyID of strategyList) {
    applyStrategyOutcome(store, {
      strategyID,
      projectID: input.projectID,
      planID: input.planID,
      stepID: input.stepID,
      attemptID: attemptID || null,
      outcome: input.outcome,
      evidence: `${input.outcome}:${outcomeID}`,
      measured: true,
    });
  }
  return {
    outcomeID,
    noteIDs: noteList,
    checklistIDs: checklistList,
    strategyIDs: strategyList,
    declaredNoteIDs: declaredList,
    inferredNoteIDs: inferredList,
    retrievalEvents: events.length,
  };
}

export interface MemoryUtilityView {
  entityType: string;
  entityID: string;
  helpful: number;
  harmful: number;
  neutral: number;
  score: number;
  updatedAt: number;
  statement?: string;
  type?: string;
  status?: string;
}

export function listMemoryUtility(store: Store, projectID: string, limit = 50): MemoryUtilityView[] {
  const rows = store.all<{
    entity_type: string;
    entity_id: string;
    helpful: number;
    harmful: number;
    neutral: number;
    score: number;
    updated_at: number;
    statement: string | null;
    type: string | null;
    status: string | null;
  }>(
    `SELECT u.entity_type, u.entity_id, u.helpful, u.harmful, u.neutral, u.score, u.updated_at,
            n.statement AS statement, n.type AS type, n.status AS status
       FROM memory_utility u LEFT JOIN notes n ON n.id = u.entity_id AND u.entity_type = 'note' AND n.valid = 1
      WHERE u.project_id = ?
      ORDER BY ABS(u.score) DESC, u.helpful DESC, u.harmful DESC, u.entity_id
      LIMIT ?`,
    [projectID, Math.max(1, Math.min(200, limit))],
  );
  return rows.map((row) => ({
    entityType: row.entity_type,
    entityID: row.entity_id,
    helpful: row.helpful,
    harmful: row.harmful,
    neutral: row.neutral,
    score: row.score,
    updatedAt: row.updated_at,
    ...(row.statement ? { statement: row.statement } : {}),
    ...(row.type ? { type: row.type } : {}),
    ...(row.status ? { status: row.status } : {}),
  }));
}

export function listMemoryOutcomes(store: Store, projectID: string, limit = 50): Array<Record<string, unknown>> {
  return store
    .all<{
      id: string;
      plan_id: string;
      step_id: string;
      session_id: string | null;
      outcome: string;
      note_ids: string;
      checklist_ids: string;
      strategy_ids: string;
      created_at: number;
    }>(
      "SELECT id, plan_id, step_id, session_id, outcome, note_ids, checklist_ids, strategy_ids, created_at FROM memory_outcomes WHERE project_id = ? ORDER BY created_at DESC LIMIT ?",
      [projectID, Math.max(1, Math.min(200, limit))],
    )
    .map((row) => ({
      id: row.id,
      planID: row.plan_id,
      stepID: row.step_id,
      sessionID: row.session_id,
      outcome: row.outcome,
      noteIDs: parseList(row.note_ids),
      checklistIDs: parseList(row.checklist_ids),
      strategyIDs: parseList(row.strategy_ids),
      createdAt: row.created_at,
    }));
}
