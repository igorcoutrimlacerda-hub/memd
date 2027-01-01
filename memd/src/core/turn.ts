import type { Config } from "../config.ts";
import { maybeScheduleSnapshotRefresh } from "../snapshot-scheduler.ts";
import type { JobRow, NoteRow, ProjectRow, SlotRow, Store } from "../db.ts";
import { clip, contentTerms, jaccard, norm, normalizeWs, now, randomId, redact, sha1 } from "../util.ts";
import { jobMatchesSlot, ownsSlot, SLOT_OWNERSHIP_MISMATCH, type SlotOwner } from "./ownership.ts";
import { recordApplication, recordOutcome } from "./checklist.ts";
import { findForgetCandidates, saveExplicit } from "./notes.ts";
import { isSuppressionUncertain, redactSuppressedText } from "./retention.ts";
import { markNotesUsed } from "./search.ts";
import { recordUsedNoteIDs } from "./outcomes.ts";
import { ensureProject, ensureSession, isExcluded, touchSessionTurn } from "./projects.ts";
import { getProjectMap, maybeScheduleMapRefresh } from "../maps.ts";
import { reflex } from "./search.ts";
import type { ProjectRef, ToolAction } from "./types.ts";
import { fullSlotText, wantsForget, wantsRemember } from "./verify.ts";

const OPEN_SLOT_REUSE_MS = 6 * 60 * 60 * 1000;

export interface StartTurnInput {
  project: ProjectRef;
  sessionID: string;
  slotID?: string;
  messageID?: string;
  text: string;
  branch?: string;
  commit?: string;
  ts?: number;
}

export interface StartTurnResult {
  enabled: boolean;
  slotID: string;
  reflex: { notes: Array<{ id: string; statement: string; status: string; type: string }>; slots: number };
  saved?: Array<{ id: string; statement: string; duplicate: boolean }>;
  forgot?: Array<{ id: string; statement: string }>;
  forgetCandidates?: Array<{ id: string; statement: string; type: string }>;
  rejected?: "slot_ownership_mismatch";
}

function findReusableOpenSlot(store: Store, projectID: string, sessionID: string, text: string, ts: number): SlotRow | undefined {
  const normalized = normalizeWs(redact(text));
  if (!normalized) return undefined;
  const candidate = store.get<SlotRow>(
    `SELECT * FROM slots
      WHERE project_id = ? AND session_id = ? AND end_hash IS NULL
        AND (assistant_text = '' OR assistant_text IS NULL)
        AND ts >= ?
      ORDER BY ts DESC LIMIT 1`,
    [projectID, sessionID, ts - OPEN_SLOT_REUSE_MS],
  );
  if (!candidate) return undefined;
  return normalizeWs(candidate.user_text ?? "") === normalized ? candidate : undefined;
}

function ensureSlot(store: Store, project: ProjectRow, input: StartTurnInput): SlotRow {
  const explicitID = input.slotID ?? (input.messageID ? `slot_${input.messageID}` : undefined);
  const ts = input.ts ?? now();
  if (explicitID) {
    const existing = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [explicitID]);
    if (existing) {
      store.run("UPDATE slots SET user_text = ?, branch = ?, commit_sha = ?, ts = ? WHERE id = ?", [
        redact(input.text),
        input.branch ?? existing.branch,
        input.commit ?? existing.commit_sha,
        ts,
        explicitID,
      ]);
      return store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [explicitID])!;
    }
  } else {
    const reusable = findReusableOpenSlot(store, project.id, input.sessionID, input.text, ts);
    if (reusable) {
      store.run("UPDATE slots SET user_text = ?, branch = ?, commit_sha = ?, ts = ? WHERE id = ?", [
        redact(input.text),
        input.branch ?? reusable.branch,
        input.commit ?? reusable.commit_sha,
        ts,
        reusable.id,
      ]);
      return store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [reusable.id])!;
    }
  }
  const id = explicitID ?? randomId("slot");
  const count = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM slots WHERE session_id = ?", [input.sessionID])?.n ?? 0;
  store.run(
    `INSERT INTO slots(id, project_id, session_id, message_id, turn_index, ts, branch, commit_sha, user_text, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      project.id,
      input.sessionID,
      input.messageID ?? null,
      count + 1,
      ts,
      input.branch ?? "",
      input.commit ?? "",
      redact(input.text),
      ts,
    ],
  );
  return store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [id])!;
}

export function startTurn(store: Store, config: Config, input: StartTurnInput): StartTurnResult {
  const project = ensureProject(store, input.project);
  if (isExcluded(project.directory, config.exclude) || project.excluded === 1) {
    return { enabled: false, slotID: "", reflex: { notes: [], slots: 0 } };
  }
  ensureSession(store, { sessionID: input.sessionID, projectID: project.id, directory: project.directory });
  const explicitID = input.slotID ?? (input.messageID ? `slot_${input.messageID}` : undefined);
  let rejected = false;
  let slot: SlotRow | undefined;
  let reflexResult: ReturnType<typeof reflex> | undefined;
  store.tx(() => {
    if (explicitID) {
      const existing = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [explicitID]);
      if (existing && !ownsSlot(existing, { projectID: project.id, sessionID: input.sessionID })) {
        rejected = true;
        return;
      }
    }
    slot = ensureSlot(store, project, input);
    store.run("UPDATE slots SET user_text = ? WHERE id = ?", [redact(input.text), slot.id]);
    slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slot.id])!;
    reflexResult = reflex(store, project.id, input.text, config.embeddings.mode === "hash");
    const ids = reflexResult.notes.map((hit) => hit.note.id);
    store.run("UPDATE slots SET reflex_json = ? WHERE id = ?", [JSON.stringify(ids), slot.id]);
  });
  if (rejected || !slot || !reflexResult) {
    return { enabled: false, slotID: "", reflex: { notes: [], slots: 0 }, rejected: SLOT_OWNERSHIP_MISMATCH };
  }
  const existingMap = getProjectMap(store, project.id);
  if (!existingMap || (input.commit && existingMap.sourceCommitSha && input.commit !== existingMap.sourceCommitSha)) {
    maybeScheduleMapRefresh(store, config, project.id);
    maybeScheduleSnapshotRefresh(store, project.id, config);
  }
  const result = reflexResult;

  const saved: NonNullable<StartTurnResult["saved"]> = [];
  if (wantsRemember(input.text)) {
    const save = saveExplicit(store, project, slot, input.text, undefined, config.embeddings);
    if (save.note) saved.push({ id: save.note.id, statement: save.note.statement, duplicate: Boolean(save.duplicate) });
    else if (save.rejected) {
      store.run("INSERT INTO discard_log(id, project_id, session_id, ts, reason, payload) VALUES(?, ?, ?, ?, ?, ?)", [
        randomId("disc"),
        project.id,
        input.sessionID,
        now(),
        `pedido_explicito:${save.rejected}`,
        JSON.stringify({ text: clip(input.text, 500) }),
      ]);
    }
  }

  const forgot: NonNullable<StartTurnResult["forgot"]> = [];
  const forgetCandidates: NonNullable<StartTurnResult["forgetCandidates"]> = [];
  if (wantsForget(input.text)) {
    // Pedido em linguagem natural é apenas pré-visualização: preserva notas e quadro até confirmação por ID.
    const candidates = findForgetCandidates(store, project.id, input.text, 5);
    for (const note of candidates) forgetCandidates.push({ id: note.id, statement: note.statement, type: note.type });
  }

  return {
    enabled: true,
    slotID: slot.id,
    reflex: {
      notes: result.notes.slice(0, 8).map((hit) => ({
        id: hit.note.id,
        statement: hit.note.statement,
        status: hit.note.status,
        type: hit.note.type,
      })),
      slots: result.slots.length,
    },
    saved,
    forgot,
    ...(forgetCandidates.length > 0 ? { forgetCandidates } : {}),
  };
}

export interface EndTurnInput {
  project: ProjectRef;
  sessionID: string;
  slotID?: string;
  messageID?: string;
  userText?: string;
  assistantText?: string;
  tools?: ToolAction[];
  branch?: string;
  commit?: string;
  ts?: number;
  checklistIDs?: string[];
  failed?: boolean;
  /** Opcional: IDs efetivamente usados (intersectados com os entregues na injeção). */
  usedNoteIDs?: string[];
}

function pathsFromTools(tools: ToolAction[]): string[] {
  const files = new Set<string>();
  for (const tool of tools) {
    const input = tool.input ?? {};
    for (const key of ["filePath", "path", "file", "filename"]) {
      const value = input[key];
      if (typeof value !== "string" || !value) continue;
      if (value.length > 260 || value.includes("\n")) continue;
      files.add(value);
    }
  }
  return [...files].slice(0, 40);
}

/**
 * E9/AFM: uso efetivo observável e conservador. Só credita nota entregue quando há referência
 * determinística no texto/ações/evidências do turno (ID, statement, alias ou termos suficientes).
 * Sem referência -> used permanece desconhecido (não incrementa use_count nem credita outcome).
 */
const GENERIC_USE_TERMS = new Set([
  "autenticacao",
  "usuario",
  "usuarios",
  "projeto",
  "projetos",
  "sistema",
  "sessao",
  "sessoes",
  "teste",
  "testes",
  "erro",
  "erros",
  "problema",
  "problemas",
  "memoria",
  "memorias",
  "arquivo",
  "arquivos",
  "codigo",
  "contexto",
  "config",
  "configuracao",
  "banco",
  "dados",
  "resposta",
  "resultado",
  "resultados",
  "regra",
  "regras",
  "contrato",
  "orcamento",
  "uso",
  "entregue",
  "detalhe",
  "funcao",
  "login",
  "token",
  "rota",
  "modulo",
  "sistema",
]);

function observableUsedNoteIDs(store: Store, deliveredIDs: string[], observableText: string): string[] {
  const haystack = norm(observableText);
  if (!haystack.trim() || deliveredIDs.length === 0) return [];
  const hayTokens = new Set(haystack.match(/[a-z0-9_]{3,}/g) ?? []);
  const direct: string[] = [];
  const termMatches: Array<{ id: string; matches: number }> = [];
  for (const id of deliveredIDs) {
    const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ? AND valid = 1", [id]);
    if (!note) continue;
    const idNorm = norm(note.id);
    const statementNorm = norm(normalizeWs(note.statement));
    let hit = idNorm.length >= 4 && (hayTokens.has(idNorm) || haystack.includes(idNorm));
    if (!hit && statementNorm.length >= 24 && haystack.includes(statementNorm)) hit = true;
    if (!hit) {
      const aliasRow = store.get<{ aliases: string }>("SELECT aliases FROM note_aliases WHERE note_id = ?", [note.id]);
      if (aliasRow?.aliases) {
        let aliasList: string[] = [];
        try {
          const parsed = JSON.parse(aliasRow.aliases) as unknown;
          if (Array.isArray(parsed)) aliasList = parsed.filter((item): item is string => typeof item === "string");
        } catch {
          aliasList = [];
        }
        if (aliasList.length === 0) aliasList = aliasRow.aliases.split(/[,;\n]+/);
        for (const alias of aliasList) {
          const aliasNorm = norm(alias.trim());
          if (aliasNorm.length >= 4 && (hayTokens.has(aliasNorm) || haystack.includes(aliasNorm))) {
            hit = true;
            break;
          }
        }
      }
    }
    if (hit) {
      direct.push(note.id);
      continue;
    }
    const terms = contentTerms(note.statement, 16)
      .map(norm)
      .filter((term) => term.length >= 5 && !GENERIC_USE_TERMS.has(term));
    const uniqueTerms = [...new Set(terms)];
    const matches = uniqueTerms.filter((term) => hayTokens.has(term)).length;
    // E10: exige múltiplos termos distintivos (coincidência com termo genérico único nunca credita).
    const enough =
      uniqueTerms.length >= 2 && matches >= Math.max(2, Math.ceil(uniqueTerms.length * 0.75));
    if (enough) termMatches.push({ id: note.id, matches });
  }
  if (direct.length > 0) return direct;
  if (termMatches.length === 0) return [];
  const max = Math.max(...termMatches.map((entry) => entry.matches));
  const best = termMatches.filter((entry) => entry.matches === max);
  // Conservador: termos só creditam quando há um único candidato inequívoco.
  return best.length === 1 ? [best[0]!.id] : [];
}

function endHashFor(input: {
  userText: string;
  assistantText: string;
  actions: string[];
  tools: unknown[];
  files: string[];
  commands: string[];
  errors: string[];
  checklistIDs: string[];
  failed: boolean;
}): string {
  return sha1(
    JSON.stringify({
      userText: input.userText,
      assistantText: input.assistantText,
      actions: input.actions,
      tools: input.tools,
      files: input.files,
      commands: input.commands,
      errors: input.errors,
      checklistIDs: [...input.checklistIDs].sort(),
      failed: Boolean(input.failed),
    }),
  );
}

export interface EndTurnResult {
  slotID: string;
  queued: boolean;
  reused?: boolean;
  idempotent?: boolean;
  repaired?: boolean;
  jobID?: string;
  rejected?: "slot_ownership_mismatch";
  usedNoteIDs?: string[];
  usedStatus?: "observed" | "unknown";
  useClassification?: "declared" | "inferred" | "unknown";
}

function isBusyDbError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: string } | null)?.code ?? "";
  return /busy|locked|SQLITE_BUSY/i.test(`${message} ${code}`);
}

function sleepSyncMs(ms: number): void {
  const buffer = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buffer, 0, 0, ms);
}

function runTurnTransaction<T>(store: Store, fn: () => T): T {
  const budget = Math.max(50, Number(process.env.MEMD_SQLITE_WAIT_BUDGET_MS ?? 2500) || 2500);
  const deadline = Date.now() + budget;
  let lastError: unknown;
  let attempt = 0;
  try {
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      const wait = Math.max(1, Math.min(500, remaining));
      try {
        store.db.exec(`PRAGMA busy_timeout = ${wait};`);
        return store.tx(fn);
      } catch (error) {
        lastError = error;
        if (!isBusyDbError(error)) throw error;
        const left = deadline - Date.now();
        if (left <= 0) break;
        sleepSyncMs(Math.min(5 + (attempt % 2) * 5, left));
        attempt++;
      }
    }
  } finally {
    try {
      store.db.exec("PRAGMA busy_timeout = 5000;");
    } catch {
      // restauração best-effort
    }
  }
  void lastError;
  const error = new Error("banco_ocupado") as Error & { code?: string };
  error.code = "banco_ocupado";
  throw error;
}

export function hasEligiblePendingExtraction(store: Store, slotID: string, ts = now()): boolean {
  const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID]);
  if (!slot || !slot.end_hash) return false;
  const jobs = store.all<Pick<JobRow, "id" | "project_id" | "session_id" | "payload" | "dedupe_key">>(
    "SELECT id, project_id, session_id, payload, dedupe_key FROM jobs WHERE kind = 'extract_turn' AND state = 'pendente' AND run_after <= ? ORDER BY rowid ASC",
    [ts],
  );
  for (const job of jobs) {
    if (!jobMatchesSlot(job, slot)) continue;
    if (job.dedupe_key === `extract_turn:${slotID}:${slot.end_hash}`) return true;
    try {
      const payload = JSON.parse(job.payload) as { slotID?: unknown; revision?: unknown };
      if (!payload || typeof payload !== "object") continue;
      if (payload.slotID !== slotID) continue;
      if (typeof payload.revision === "string" && payload.revision !== slot.end_hash) continue;
      return true;
    } catch {
      // payload legado inválido
    }
  }
  return false;
}

function findExtractJobForRevision(
  store: Store,
  slotID: string,
  revision: string,
): { id: string; state: string } | undefined {
  const byDedupe = store.get<{ id: string; state: string }>(
    "SELECT id, state FROM jobs WHERE kind = 'extract_turn' AND dedupe_key = ? ORDER BY rowid ASC LIMIT 1",
    [`extract_turn:${slotID}:${revision}`],
  );
  if (byDedupe) return byDedupe;
  const jobs = store.all<{ id: string; state: string; payload: string }>(
    "SELECT id, state, payload FROM jobs WHERE kind = 'extract_turn' ORDER BY rowid ASC",
  );
  for (const job of jobs) {
    try {
      const parsed = JSON.parse(job.payload) as { slotID?: unknown; revision?: unknown };
      if (!parsed || typeof parsed !== "object") continue;
      if (parsed.slotID !== slotID) continue;
      if (typeof parsed.revision === "string" && parsed.revision !== revision) continue;
      return { id: job.id, state: job.state };
    } catch {
      // payload legado inválido: ignora
    }
  }
  return undefined;
}

export function endTurn(store: Store, config: Config, input: EndTurnInput): EndTurnResult {
  const project = ensureProject(store, input.project);
  if (isExcluded(project.directory, config.exclude) || project.excluded === 1) return { slotID: "", queued: false };
  ensureSession(store, { sessionID: input.sessionID, projectID: project.id, directory: project.directory });
  const id = input.slotID ?? (input.messageID ? `slot_${input.messageID}` : randomId("slot"));
  const ts = input.ts ?? now();
  const tools = (input.tools ?? []).slice(0, 60).map((tool) => ({
    name: tool.name,
    input: tool.input ?? {},
    status: tool.status ?? "completed",
    error: tool.error ? redact(clip(tool.error, 2000)) : undefined,
    content: tool.content ? redact(clip(tool.content, 2000)) : undefined,
    metadata: tool.metadata,
  }));
  const actions = tools.map((tool) => {
    const command = typeof tool.input.command === "string" ? tool.input.command : "";
    return `${tool.name} ${tool.status}${command ? ` ${command}` : ""}${tool.error ? ` erro: ${tool.error.slice(0, 160)}` : ""}`;
  });
  const commands = tools
    .map((tool) => (typeof tool.input.command === "string" ? tool.input.command : ""))
    .filter(Boolean)
    .slice(0, 40);
  const errors = tools
    .filter((tool) => tool.status === "error" || tool.error)
    .map((tool) => redact(clip(tool.error ?? tool.content ?? "", 2000)))
    .filter(Boolean)
    .slice(0, 20);
  const files = pathsFromTools(tools);
  const assistantText = redact(clip(input.assistantText ?? "", 20_000));
  const checklistIDs = (input.checklistIDs ?? []).filter((item): item is string => typeof item === "string");

  type TxOutcome =
    | { kind: "replay" }
    | { kind: "ownership" }
    | { kind: "repaired" }
    | { kind: "done"; queued: boolean; jobID: string };
  let appliedUsedNoteIDs: string[] = [];
  let appliedUsedStatus: "observed" | "unknown" | undefined;
  let appliedUsedClassification: "declared" | "inferred" | "unknown" | undefined;
  const outcome = runTurnTransaction(store, (): TxOutcome => {
    const current = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [id]);
    if (current && !ownsSlot(current, { projectID: project.id, sessionID: input.sessionID })) {
      return { kind: "ownership" };
    }
    const userText = redact(input.userText ?? current?.user_text ?? "");
    const endHash = endHashFor({
      userText: userText || current?.user_text || "",
      assistantText,
      actions,
      tools,
      files,
      commands,
      errors,
      checklistIDs,
      failed: Boolean(input.failed),
    });

    if (current?.end_hash && current.end_hash === endHash) {
      const existingRevision = store.get<{ id: string }>(
        "SELECT id FROM turn_revisions WHERE slot_id = ? AND revision = ?",
        [id, endHash],
      );
      const existingJob = findExtractJobForRevision(store, id, endHash);
      if (existingRevision || existingJob) {
        return { kind: "replay" };
      }
      // Reparo de legado: slot já encerrado sem obrigação persistente.
      const maxSeq =
        store.get<{ max_seq: number }>(
          "SELECT COALESCE(MAX(revision_seq), 0) AS max_seq FROM turn_revisions WHERE slot_id = ?",
          [id],
        )?.max_seq ?? 0;
      const jobID = store.enqueue({
        kind: "extract_turn",
        projectID: project.id,
        sessionID: input.sessionID,
        payload: { slotID: id, revision: endHash },
        dedupeKey: `extract_turn:${id}:${endHash}`,
      });
      store.run(
        `INSERT INTO turn_revisions(id, slot_id, project_id, session_id, revision, revision_seq, effects_applied, job_id, created_at)
         VALUES(?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        [randomId("trv"), id, project.id, input.sessionID, endHash, maxSeq + 1, jobID, ts],
      );
      return { kind: "repaired" };
    }

    if (current && (current.project_id !== project.id || (current.session_id && current.session_id !== input.sessionID))) {
      return { kind: "ownership" };
    }

    if (current) {
      store.run(
        `UPDATE slots SET message_id = COALESCE(?, message_id), ts = ?, branch = ?,
                          commit_sha = ?, user_text = ?, assistant_text = ?, actions_text = ?, tools_json = ?,
                          files_json = ?, commands_json = ?, errors_json = ?, updated_at = ?, end_hash = ?,
                          extract_hash = NULL, extract_result = NULL, extracted_at = NULL WHERE id = ?`,
        [
          input.messageID ?? null,
          ts,
          input.branch ?? current.branch,
          input.commit ?? current.commit_sha,
          userText || current.user_text,
          assistantText,
          actions.join("\n"),
          JSON.stringify(tools),
          JSON.stringify(files),
          JSON.stringify(commands),
          JSON.stringify(errors),
          ts,
          endHash,
          id,
        ],
      );
    } else {
      store.run(
        `INSERT INTO slots(id, project_id, session_id, message_id, turn_index, ts, branch, commit_sha, user_text,
                           assistant_text, actions_text, tools_json, files_json, commands_json, errors_json,
                           updated_at, end_hash, extract_hash, extract_result, extracted_at, created_at)
         VALUES(?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)`,
        [
          id,
          project.id,
          input.sessionID,
          input.messageID ?? null,
          ts,
          input.branch ?? "",
          input.commit ?? "",
          userText,
          assistantText,
          actions.join("\n"),
          JSON.stringify(tools),
          JSON.stringify(files),
          JSON.stringify(commands),
          JSON.stringify(errors),
          ts,
          endHash,
          ts,
        ],
      );
    }
    const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [id])!;
    store.indexSlot(slot);

    const existingRevision = store.get<{ id: string }>(
      "SELECT id FROM turn_revisions WHERE slot_id = ? AND revision = ?",
      [id, endHash],
    );
    if (!existingRevision) {
      const usage = store.get<{
        id: string;
        delivered_note_ids_json: string;
        telemetry_json: string;
      }>(
        "SELECT id, delivered_note_ids_json, telemetry_json FROM retrieval_usage WHERE project_id = ? AND session_id = ? AND slot_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1",
        [project.id, input.sessionID, id],
      );
      let usageTelemetry: Record<string, unknown> = {};
      try {
        usageTelemetry = JSON.parse(usage?.telemetry_json ?? "{}") as Record<string, unknown>;
      } catch {
        usageTelemetry = {};
      }
      const hasStageTelemetry = Boolean(usage && usageTelemetry.stageFunnel === true);
      let usedIDs: string[] = [];
      let usedStatus: "observed" | "unknown" = "unknown";
      let usedSource = "unknown";
      let usedClassification: "declared" | "inferred" | "unknown" = "unknown";
      let deliveredCount = 0;
      if (hasStageTelemetry && usage) {
        try {
          const delivered = JSON.parse(usage.delivered_note_ids_json || "[]") as unknown;
          const deliveredIDs = Array.isArray(delivered)
            ? delivered.filter((value): value is string => typeof value === "string" && value.length > 0)
            : [];
          deliveredCount = deliveredIDs.length;
          if (Array.isArray(input.usedNoteIDs)) {
            usedIDs = [
              ...new Set(
                input.usedNoteIDs.filter(
                  (value): value is string => typeof value === "string" && deliveredIDs.includes(value),
                ),
              ),
            ];
            usedStatus = "observed";
            usedSource = "explicit";
            usedClassification = "declared";
          } else {
            const observableText = [
              assistantText,
              actions.join("\n"),
              JSON.stringify(tools),
              JSON.stringify(files),
              JSON.stringify(commands),
              JSON.stringify(errors),
            ].join("\n");
            usedIDs = observableUsedNoteIDs(store, deliveredIDs, observableText);
            usedStatus = usedIDs.length > 0 ? "observed" : "unknown";
            usedSource = usedIDs.length > 0 ? "reference" : "unknown";
            usedClassification = usedIDs.length > 0 ? "inferred" : "unknown";
          }
        } catch {
          usedIDs = [];
          usedStatus = "unknown";
          usedSource = "unknown";
          usedClassification = "unknown";
        }
      } else {
        // Compatibilidade legada: sem telemetria de injeção para o slot, mantém o contrato reflex_json.
        let reflexIDs: string[] = [];
        try {
          reflexIDs = JSON.parse((current?.reflex_json ?? slot.reflex_json) || "[]") as string[];
        } catch {
          reflexIDs = [];
        }
        usedIDs = reflexIDs.filter((noteID): noteID is string => typeof noteID === "string");
        usedStatus = "observed";
        usedSource = "legacy_reflex";
        usedClassification = "inferred";
      }
      touchSessionTurn(store, input.sessionID, ts);
      const appliedUsed = markNotesUsed(store, usedIDs, ts);
      if (hasStageTelemetry && usage) {
        recordUsedNoteIDs(store, usage.id, appliedUsed, ts, {
          status: usedStatus,
          source: usedSource,
          classification: usedClassification,
          deliveredCount,
        });
      }
      appliedUsedNoteIDs = appliedUsed;
      appliedUsedStatus = usedStatus;
      appliedUsedClassification = usedClassification;
      if (checklistIDs.length) {
        recordApplication(store, checklistIDs);
        recordOutcome(store, project.id, checklistIDs, Boolean(input.failed));
      }
      const maxSeq =
        store.get<{ max_seq: number }>(
          "SELECT COALESCE(MAX(revision_seq), 0) AS max_seq FROM turn_revisions WHERE slot_id = ?",
          [id],
        )?.max_seq ?? 0;
      store.run(
        `INSERT INTO turn_revisions(id, slot_id, project_id, session_id, revision, revision_seq, effects_applied, job_id, created_at)
         VALUES(?, ?, ?, ?, ?, ?, 1, NULL, ?)`,
        [randomId("trv"), id, project.id, input.sessionID, endHash, maxSeq + 1, ts],
      );
    }

    const dedupeKey = `extract_turn:${id}:${endHash}`;
    const existingDedupeJob = store.get<{ id: string; state: string }>(
      "SELECT id, state FROM jobs WHERE kind = 'extract_turn' AND dedupe_key = ? ORDER BY rowid ASC LIMIT 1",
      [dedupeKey],
    );
    let jobID = "";
    let queued = false;
    if (existingDedupeJob) {
      jobID = existingDedupeJob.id;
      queued = existingDedupeJob.state === "pendente";
    } else {
      const pendingJobs = store.all<{ id: string; payload: string }>(
        "SELECT id, payload FROM jobs WHERE kind = 'extract_turn' AND project_id = ? AND state = 'pendente' ORDER BY rowid ASC",
        [project.id],
      );
      const target = pendingJobs.find((job) => {
        try {
          const parsed = JSON.parse(job.payload) as { slotID?: unknown };
          return Boolean(parsed) && typeof parsed === "object" && parsed.slotID === id;
        } catch {
          return false;
        }
      });
      if (target) {
        // Retarget preserva backoff futuro: run_after = MAX(run_after existente, ts).
        store.run(
          "UPDATE jobs SET payload = ?, dedupe_key = ?, updated_at = ?, run_after = CASE WHEN run_after > ? THEN run_after ELSE ? END WHERE id = ? AND state = 'pendente'",
          [JSON.stringify({ slotID: id, revision: endHash }), dedupeKey, ts, ts, ts, target.id],
        );
        store.run("UPDATE turn_revisions SET job_id = NULL WHERE slot_id = ? AND job_id = ? AND revision <> ?", [
          id,
          target.id,
          endHash,
        ]);
        jobID = target.id;
        queued = true;
      } else {
        jobID = store.enqueue({
          kind: "extract_turn",
          projectID: project.id,
          sessionID: input.sessionID,
          payload: { slotID: id, revision: endHash },
          dedupeKey,
        });
        queued = true;
      }
    }
    store.run("UPDATE turn_revisions SET job_id = ? WHERE slot_id = ? AND revision = ?", [jobID, id, endHash]);
    return { kind: "done", queued, jobID };
  });

  if (outcome.kind === "replay") return { slotID: id, queued: false, reused: true, idempotent: true };
  if (outcome.kind === "ownership") {
    return { slotID: id, queued: false, rejected: SLOT_OWNERSHIP_MISMATCH };
  }
  if (outcome.kind === "repaired") {
    return { slotID: id, queued: true, reused: true, idempotent: true, repaired: true };
  }

  // Debounced idempotent refresh: catches shell/bash edits too, without creating commits when nothing changed.
  maybeScheduleMapRefresh(store, config, project.id);
  maybeScheduleSnapshotRefresh(store, project.id, config);
  return {
    slotID: id,
    queued: outcome.queued,
    idempotent: false,
    ...(outcome.jobID ? { jobID: outcome.jobID } : {}),
    ...(appliedUsedNoteIDs.length > 0 ? { usedNoteIDs: appliedUsedNoteIDs } : {}),
    ...(appliedUsedStatus ? { usedStatus: appliedUsedStatus } : {}),
    ...(appliedUsedClassification ? { useClassification: appliedUsedClassification } : {}),
  };
}

export interface AttentionInput {
  project: ProjectRef;
  sessionID: string;
  signal: string;
  query: string;
}

export function attention(
  store: Store,
  config: Config,
  input: AttentionInput,
): { ids: string[]; text: string } {
  const project = ensureProject(store, input.project);
  ensureSession(store, { sessionID: input.sessionID, projectID: project.id, directory: project.directory });
  const hits = reflex(store, project.id, input.query, config.embeddings.mode === "hash").notes.slice(0, 5);
  const ids = hits.map((hit) => hit.note.id);
  store.run(
    "INSERT INTO trigger_events(id, project_id, session_id, ts, signal, query, action, outcome, note_ids, created_at) VALUES(?, ?, ?, ?, ?, ?, 'injete', 'pendente', ?, ?)",
    [randomId("trg"), project.id, input.sessionID, now(), input.signal, clip(input.query, 400), JSON.stringify(ids), now()],
  );
  const text = hits
    .map((hit) => {
      const note = hit.note;
      const status = note.status === "confirmada" ? "confirmada" : "hipótese";
      return `- [${status}|${note.type}] ${note.statement}`;
    })
    .join("\n");
  return { ids, text };
}

/**
 * Contexto textual do slot, sempre condicionado ao dono (projeto+sessão).
 * Slot ausente ou de dono incompatível retorna "" (isolamento de leitura).
 */
export function slotContext(store: Store, slotID: string, owner: SlotOwner): string {
  const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID]);
  if (!slot || !ownsSlot(slot, owner)) return "";
  if (isSuppressionUncertain(store, slot.project_id)) return "";
  return redactSuppressedText(store, slot.project_id, fullSlotText(slot));
}

export function noteSummary(note: NoteRow): string {
  const status = note.status === "confirmada" ? "confirmada" : "hipótese";
  return `[${status}|${note.type}] ${normalizeWs(note.statement)}`;
}
