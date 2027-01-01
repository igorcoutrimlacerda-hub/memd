import type { Config } from "./config.ts";
import type { NoteRow, ProjectRow, SlotRow, Store } from "./db.ts";
import { clip, jaccard, normalizeWs, now, parseJsonLoose, randomId, sha1 } from "./util.ts";
import { applyEpisodeLesson, episodeSlots } from "./core/episodes.ts";
import { saveVerifiedNote } from "./core/notes.ts";
import { upsertTask } from "./core/tasks.ts";
import type { EpisodeLesson, ExtractionResult, NoteProposal, Scope, TaskProposal } from "./core/types.ts";
import { NOTE_TYPES } from "./core/types.ts";
import { searchNotes } from "./core/search.ts";
import { extractEpisodePrompt, extractTurnPrompt, generateText, LLMError, llmBlocked, llmProviderName, markLLMBlocked, auxUsageToday, type LLMUsage } from "./llm.ts";
import { isExternalProcessingAllowed } from "./core/privacy.ts";
import { projectEligibility } from "./core/eligibility.ts";
import { locateEvidence, parseTools } from "./core/verify.ts";
import { ownsSlot } from "./core/ownership.ts";

export interface ExtractResult {
  notes: number;
  duplicates: number;
  rejected: number;
  tasks: number;
  source: "deterministico" | "modelo" | "misto";
  skipped?: boolean;
  skipReason?: string;
  suppressed?: number;
}

/**
 * High-precision patterns only. The auxiliary model is allowed to be unavailable;
 * the deterministic pass keeps explicit decisions and preferences alive.
 */
export function deterministicProposals(slot: SlotRow): NoteProposal[] {
  const text = normalizeWs(slot.user_text);
  if (text.length < 12 || text.length > 4000) return [];
  const sentences = text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length >= 12 && sentence.length <= 300);
  const out: NoteProposal[] = [];
  for (const sentence of sentences) {
    const lower = sentence.toLowerCase();
    if (/\b(lembre[- ]se|memorize|anote|guarde isso|registre isso)\b/.test(lower)) continue;
    let type: NoteProposal["type"];
    if (/\b(sempre|nunca|prefir[ao]|preferimos|evite|não use|nao use)\b/.test(lower)) {
      type = /\b(nunca|evite|não use|nao use)\b/.test(lower) ? "restricao" : "preferencia";
    } else if (/\b(decidimos|ficou definido|vamos usar|adotamos|escolhemos)\b/.test(lower)) {
      type = "decisao";
    } else if (/\b(o comando|comando é|comando e|para rodar|para testar)\b/.test(lower) && /\b(rodar|executar|testar)\b/.test(lower)) {
      type = "comando";
    } else {
      continue;
    }
    out.push({
      statement: clip(sentence, 300),
      type,
      scope: /\b(todos os projetos|qualquer projeto|globalmente)\b/i.test(sentence) ? "global" : "projeto",
      evidence: sentence,
    });
    if (out.length >= 2) break;
  }
  return out;
}

function applyProposals(
  store: Store,
  config: Config,
  project: ProjectRow,
  slot: SlotRow,
  proposals: NoteProposal[],
  source: string,
  allowScopeGlobal: boolean,
): ExtractResult {
  const result: ExtractResult = { notes: 0, duplicates: 0, rejected: 0, tasks: 0, source: "deterministico" };
  for (const proposal of proposals) {
    const location = locateEvidence(slot, proposal.evidence);
    // SEC-06: durable model/user proposals backed only by tool/file output are never trusted as global.
    const toolBacked = location.ok && location.evidenceType === "ferramenta";
    const safeProposal = toolBacked ? { ...proposal, scope: "projeto" as Scope } : proposal;
    const saved = saveVerifiedNote(
      store,
      project,
      slot,
      safeProposal,
      { source, allowScopeGlobal: allowScopeGlobal && !toolBacked },
      config.embeddings,
    );
    if (saved.note) saved.duplicate ? result.duplicates++ : result.notes++;
    else {
      result.rejected++;
      if (saved.rejected === "nota_esquecida") result.suppressed = (result.suppressed ?? 0) + 1;
    }
  }
  return result;
}

export function sanitizeProposals(raw: unknown, config: Config): NoteProposal[] {
  if (!Array.isArray(raw)) return [];
  const allowGlobal = config.llm.allowGlobalScope === true;
  const out: NoteProposal[] = [];
  for (const item of raw.slice(0, Math.max(1, config.llm.maxNotesPerTurn))) {
    if (!item || typeof item !== "object") continue;
    const value = item as Record<string, unknown>;
    const statement = typeof value.statement === "string" ? value.statement : "";
    const evidence = typeof value.evidence === "string" ? value.evidence : "";
    if (statement.length < 6 || evidence.length < 6) continue;
    const type = typeof value.type === "string" && (NOTE_TYPES as string[]).includes(value.type) ? (value.type as NoteProposal["type"]) : undefined;
    // SEC-06: model-proposed global scope is blocked by default; only explicit opt-in keeps it.
    const scope: Scope | undefined =
      value.scope === "global" ? (allowGlobal ? "global" : "projeto") : value.scope === "projeto" ? "projeto" : undefined;
    const files = Array.isArray(value.files) ? value.files.filter((file): file is string => typeof file === "string") : [];
    out.push({
      statement: statement.slice(0, 300),
      type,
      scope,
      evidence: evidence.slice(0, 600),
      files,
      conditions: typeof value.conditions === "string" ? value.conditions.slice(0, 300) : undefined,
      replaces: typeof value.replaces === "string" ? value.replaces : undefined,
      roles: Array.isArray(value.roles) ? value.roles.filter((role): role is string => typeof role === "string") : undefined,
    });
  }
  return out;
}

function hasJSONItems(text: string): boolean {
  try {
    const value = JSON.parse(text) as unknown;
    return Array.isArray(value) && value.length > 0;
  } catch {
    return false;
  }
}

function isTrivialTurn(slot: SlotRow): boolean {
  if (parseTools(slot).length > 0) return false;
  if (slot.actions_text.trim().length > 0) return false;
  if (hasJSONItems(slot.files_json) || hasJSONItems(slot.commands_json) || hasJSONItems(slot.errors_json)) return false;
  return slot.user_text.trim().length < 160 && slot.assistant_text.trim().length < 600;
}

function hasEpisodeActivity(slots: SlotRow[]): boolean {
  return slots.some(
    (slot) =>
      parseTools(slot).length > 0 ||
      slot.actions_text.trim().length > 0 ||
      hasJSONItems(slot.errors_json) ||
      hasJSONItems(slot.commands_json),
  );
}

function slotContentHash(slot: SlotRow): string {
  return sha1(
    [slot.user_text, slot.assistant_text, slot.actions_text, slot.tools_json, slot.files_json, slot.commands_json, slot.errors_json].join("\n"),
  );
}

function emptyExtractResult(): ExtractResult {
  return { notes: 0, duplicates: 0, rejected: 0, tasks: 0, source: "deterministico" };
}

function skippedExtract(reason: string): ExtractResult {
  return { ...emptyExtractResult(), skipped: true, skipReason: reason };
}

function recordExtractionModelCall(
  store: Store,
  args: {
    callID: string;
    projectID: string;
    sessionID: string | null;
    started: number;
    config: Config;
    prompt: string;
    text: string;
    usage: LLMUsage | undefined;
    applied: boolean;
    finish: "ok" | "invalid" | "discarded" | "error";
    discardReason: string | null;
    revision: string;
    slotID: string;
    jobID?: string | null;
    usageStatus?: "known" | "unknown";
  },
): void {
  const errorCall = args.finish === "error";
  const hasUsage = Boolean(args.usage) && !errorCall;
  const inputTokens = hasUsage ? (args.usage?.inputTokens ?? 0) : 0;
  const outputTokens = hasUsage ? (args.usage?.outputTokens ?? 0) : 0;
  const costUsd = hasUsage ? (args.usage?.costUsd ?? 0) : 0;
  const usageStatus = args.usageStatus ?? (hasUsage ? "known" : "unknown");
  store.run(
    `INSERT INTO model_calls(
       id, project_id, session_id, ts, kind, source, provider, model, input_tokens, output_tokens,
       cost_usd, latency_ms, finish, applied, discard_reason, revision, slot_id, job_id, usage_status
     ) VALUES(?, ?, ?, ?, 'aux', 'extract_turn', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      args.callID,
      args.projectID,
      args.sessionID,
      args.started,
      llmProviderName(args.config),
      args.config.llm.modelID,
      inputTokens,
      outputTokens,
      costUsd,
      Math.max(0, now() - args.started),
      args.finish,
      args.applied ? 1 : 0,
      args.discardReason,
      args.revision,
      args.slotID,
      args.jobID ?? null,
      usageStatus,
    ],
  );
}

function classifyModelError(failure: LLMError): "erro_rede" | "erro_provider" {
  const message = failure.message ?? "";
  if (/falha_de_rede|fetch failed|network|timeout|aborted|ECONN|ENOTFOUND|indisponivel/i.test(message)) {
    return "erro_rede";
  }
  return "erro_provider";
}

export async function extractTurn(
  store: Store,
  config: Config,
  slotID: string,
  expectedRevision?: string,
  context?: { projectID?: string | null; sessionID?: string | null; jobID?: string | null },
): Promise<ExtractResult> {
  const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID]);
  if (!slot) return skippedExtract("slot_inexistente");
  if (context?.projectID && slot.project_id !== context.projectID) return skippedExtract("ownership_divergente");
  if (context?.sessionID && slot.session_id !== context.sessionID) return skippedExtract("ownership_divergente");
  if (expectedRevision) {
    if (!slot.end_hash) return skippedExtract("end_hash_nulo");
    if (slot.end_hash !== expectedRevision) return skippedExtract("revisao_divergente");
  }
  const project = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [slot.project_id]);
  if (!project) return skippedExtract("projeto_inexistente");
  const initialEligibility = projectEligibility(store, project.id, config);
  if (!initialEligibility.autoProcessingAllowed) return skippedExtract("projeto_excluido");
  const slotHash = slotContentHash(slot);
  if ((!expectedRevision || slot.end_hash === expectedRevision) && slot.extract_hash === slotHash && slot.extract_result) {
    try {
      return JSON.parse(slot.extract_result) as ExtractResult;
    } catch {
      // fall through and re-extract
    }
  }
  const revAtStart = slot.end_hash ?? "";
  const ownerProject = slot.project_id;
  const ownerSession = slot.session_id;
  const deterministicListAtStart = deterministicProposals(slot);
  const jobID = context?.jobID ?? null;

  const applyGuarded = (compute: (current: SlotRow) => ExtractResult, requiresExternal = false): ExtractResult => {
    let result: ExtractResult = skippedExtract("slot_inexistente");
    store.tx(() => {
      const current = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID]);
      if (!current) {
        result = skippedExtract("slot_inexistente");
        return;
      }
      if (
        !ownsSlot(current, { projectID: ownerProject, sessionID: ownerSession }) ||
        (context?.projectID && current.project_id !== context.projectID) ||
        (context?.sessionID && current.session_id !== context.sessionID)
      ) {
        result = skippedExtract("ownership_divergente");
        return;
      }
      const currentEligibility = projectEligibility(store, current.project_id, config);
      if (!currentEligibility.autoProcessingAllowed) {
        result = skippedExtract("projeto_excluido");
        return;
      }
      if (requiresExternal && !currentEligibility.externalAllowed) {
        result = skippedExtract("processamento_externo_restringido");
        return;
      }
      if (expectedRevision) {
        if (!current.end_hash) {
          result = skippedExtract("end_hash_nulo");
          return;
        }
        if (current.end_hash !== expectedRevision) {
          result = skippedExtract("revisao_divergente");
          return;
        }
      }
      if ((current.end_hash ?? "") !== revAtStart) {
        result = skippedExtract("revisao_divergente");
        return;
      }
      const currentHash = slotContentHash(current);
      if (currentHash !== slotHash) {
        result = skippedExtract("conteudo_alterado");
        return;
      }
      const computed = compute(current);
      store.run("UPDATE slots SET extract_hash = ?, extracted_at = ?, extract_result = ? WHERE id = ?", [
        currentHash,
        now(),
        JSON.stringify(computed),
        current.id,
      ]);
      result = computed;
    });
    return result;
  };

  const deterministicOnly = (current: SlotRow): ExtractResult =>
    applyProposals(store, config, project, current, deterministicProposals(current), "deterministico", true);
  const withSuppressionSkip = (result: ExtractResult): ExtractResult => {
    if (
      !result.skipped &&
      result.notes === 0 &&
      result.duplicates === 0 &&
      result.tasks === 0 &&
      (result.suppressed ?? 0) > 0
    ) {
      return { ...result, skipped: true, skipReason: "nota_esquecida" };
    }
    return result;
  };

  if (!initialEligibility.externalAllowed) return withSuppressionSkip(applyGuarded(deterministicOnly));
  const blocked = llmBlocked(store, config);
  if (!config.llm.enabled || blocked.blocked) {
    return withSuppressionSkip(
      applyGuarded((current) => {
        if (blocked.blocked) {
          store.run("INSERT INTO discard_log(id, project_id, session_id, ts, reason, payload) VALUES(?, ?, ?, ?, 'llm_bloqueado', ?)", [
            randomId("disc"),
            project.id,
            current.session_id,
            now(),
            JSON.stringify({ slotID, until: blocked.until, reason: blocked.reason }),
          ]);
        }
        return deterministicOnly(current);
      }),
    );
  }
  if (auxUsageToday(store, config).exceeded) return withSuppressionSkip(applyGuarded(deterministicOnly));
  if (config.llm.skipTrivialTurns !== false && deterministicListAtStart.length === 0 && isTrivialTurn(slot)) {
    return withSuppressionSkip(applyGuarded(deterministicOnly));
  }

  const similar = searchNotes(store, {
    projectID: project.id,
    query: `${slot.user_text}\n${slot.assistant_text}`,
    includeHypotheses: true,
    includeGlobal: true,
    limit: 8,
  }).map((hit) => hit.note);

  const callID = randomId("call");
  const started = now();
  let prompt = "";
  let text = "";
  let usage: LLMUsage | undefined;
  let parsed: ExtractionResult | null = null;
  let receivedResponse = false;
  try {
    prompt = extractTurnPrompt(config, slot, similar);
    const generated = await generateText(config, prompt, store);
    receivedResponse = true;
    text = generated.text;
    usage = generated.usage;
    parsed = parseJsonLoose<ExtractionResult>(text) ?? null;
    if (!parsed) throw new LLMError("resposta_invalida");
  } catch (error) {
    const failure = error as LLMError;
    if (failure.rateLimited) {
      const until = now() + (failure.retryAfterMs ?? 30 * 60_000);
      markLLMBlocked(store, until, failure.message, config);
    }
    const fallback = withSuppressionSkip(
      applyGuarded((current) => {
        store.run(
          "INSERT INTO discard_log(id, project_id, session_id, ts, reason, payload) VALUES(?, ?, ?, ?, 'extracao_falhou', ?)",
          [randomId("disc"), project.id, current.session_id, now(), JSON.stringify({ slotID, error: String(failure.message) })],
        );
        return deterministicOnly(current);
      }),
    );
    // Uma única linha por chamada efetiva (com desfecho final, sem duplicar em erro+fallback).
    let finish: "invalid" | "discarded" | "error";
    let discardReason: string | null;
    if (fallback.skipped) {
      finish = "discarded";
      discardReason = fallback.skipReason ?? "projeto_excluido";
    } else if (receivedResponse || failure.message === "resposta_invalida") {
      finish = "invalid";
      discardReason = "resposta_invalida";
    } else {
      finish = "error";
      discardReason = classifyModelError(failure);
    }
    recordExtractionModelCall(store, {
      callID,
      projectID: project.id,
      sessionID: slot.session_id,
      started,
      config,
      prompt,
      text,
      usage: finish === "error" ? undefined : usage,
      applied: false,
      finish,
      discardReason,
      revision: expectedRevision ?? revAtStart,
      slotID,
      jobID,
      usageStatus: finish !== "error" && usage ? "known" : "unknown",
    });
    if (failure.rateLimited) throw failure;
    return fallback;
  }

  const parsedResult = parsed;
  const proposals = sanitizeProposals(parsedResult.notes, config);
  const computedResult = applyGuarded((current) => {
    const deterministic = deterministicOnly(current);
    const model =
      proposals.length === 0
        ? ({ notes: 0, duplicates: 0, rejected: 0, tasks: 0, source: "modelo" } as ExtractResult)
        : applyProposals(store, config, project, current, proposals, "extrator", config.llm.allowGlobalScope === true);
    let tasks = 0;
    if (Array.isArray(parsedResult.tasks)) {
      for (const task of parsedResult.tasks.slice(0, 3) as TaskProposal[]) {
        if (!task || typeof task.title !== "string" || task.title.trim().length < 3) continue;
        const nextSteps = typeof task.next_steps === "string" ? task.next_steps.slice(0, 500) : undefined;
        upsertTask(store, project.id, { ...task, next_steps: nextSteps }, current.id);
        tasks++;
      }
    }
    return {
      notes: deterministic.notes + model.notes,
      duplicates: deterministic.duplicates + model.duplicates,
      rejected: deterministic.rejected + model.rejected,
      tasks,
      source: model.notes + model.duplicates > 0 ? "misto" : "deterministico",
      suppressed: (deterministic.suppressed ?? 0) + (model.suppressed ?? 0),
    };
  }, true);
  const result = withSuppressionSkip(computedResult);
  const applied = result.skipped !== true;
  recordExtractionModelCall(store, {
    callID,
    projectID: project.id,
    sessionID: slot.session_id,
    started,
    config,
    prompt,
    text,
    usage,
    applied,
    finish: applied ? "ok" : "discarded",
    discardReason: applied ? null : (result.skipReason ?? "revisao_divergente"),
    revision: expectedRevision ?? revAtStart,
    slotID,
    jobID,
    usageStatus: usage ? "known" : "unknown",
  });
  return result;
}

export async function extractEpisode(store: Store, config: Config, episodeID: string): Promise<{ updated: boolean; reason?: string }> {
  const episode = store.get<{ id: string; project_id: string }>("SELECT id, project_id FROM episodes WHERE id = ?", [episodeID]);
  if (!episode) return { updated: false, reason: "episodio_inexistente" };
  const eligibility = projectEligibility(store, episode.project_id, config);
  if (!eligibility.autoProcessingAllowed) return { updated: false, reason: "projeto_excluido" };
  if (!isExternalProcessingAllowed(config, episode.project_id)) return { updated: false, reason: "processamento_externo_restringido" };
  const blocked = llmBlocked(store, config);
  if (!config.llm.enabled || blocked.blocked) {
    if (blocked.blocked) throw new LLMError("llm_bloqueado", { rateLimited: true, retryAfterMs: Math.max(60_000, blocked.until - now()) });
    return { updated: false, reason: "llm_desativado" };
  }
  if (auxUsageToday(store, config).exceeded) return { updated: false, reason: "orcamento_auxiliar_excedido" };
  const slots = episodeSlots(store, episodeID);
  if (slots.length === 0) return { updated: false, reason: "episodio_vazio" };
  if (!hasEpisodeActivity(slots)) {
    applyEpisodeLesson(store, episodeID, {});
    return { updated: true, reason: "sem_atividade" };
  }
  const row = store.get<import("./db.ts").EpisodeRow>("SELECT * FROM episodes WHERE id = ?", [episodeID])!;
  try {
    const prompt = extractEpisodePrompt(config, row, slots);
    const started = now();
    const { text, usage } = await generateText(config, prompt, store);
    const lesson = parseJsonLoose<EpisodeLesson>(text);
    store.run(
      "INSERT INTO model_calls(id, project_id, session_id, ts, kind, source, provider, model, input_tokens, output_tokens, latency_ms, finish) VALUES(?, ?, ?, ?, 'aux', 'extract_episode', ?, ?, ?, ?, ?, ?)",
      [
        randomId("call"),
        episode.project_id,
        row.session_id,
        started,
        llmProviderName(config),
        config.llm.modelID,
        usage?.inputTokens ?? Math.ceil(prompt.length / 4),
        usage?.outputTokens ?? Math.ceil(text.length / 4),
        now() - started,
        lesson ? "ok" : "invalid",
      ],
    );
    if (!lesson) return { updated: false, reason: "resposta_invalida" };
    // Revalida elegibilidade após a chamada externa antes de aplicar.
    const after = projectEligibility(store, episode.project_id, config);
    if (!after.autoProcessingAllowed) return { updated: false, reason: "projeto_excluido" };
    if (!isExternalProcessingAllowed(config, episode.project_id)) {
      return { updated: false, reason: "processamento_externo_restringido" };
    }
    const applied = applyEpisodeLesson(store, episodeID, lesson);
    return { updated: applied.updated, reason: applied.rejected };
  } catch (error) {
    const failure = error as LLMError;
    if (failure.rateLimited) {
      markLLMBlocked(store, now() + (failure.retryAfterMs ?? 30 * 60_000), failure.message, config);
      throw failure;
    }
    return { updated: false, reason: failure.message };
  }
}

/** Notes with the same statement in different projects are worth surfacing as global candidates. */
export function suggestGlobal(store: Store, projectID: string, note: NoteRow): boolean {
  if (note.scope === "global") return false;
  const others = store.all<NoteRow>(
    "SELECT * FROM notes WHERE valid = 1 AND scope = 'projeto' AND project_id != ? AND type = ? LIMIT 200",
    [projectID, note.type],
  );
  return others.some((other) => jaccard(other.statement, note.statement) >= 0.82);
}
