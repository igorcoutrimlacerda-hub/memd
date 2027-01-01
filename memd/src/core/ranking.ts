import type { NoteRow } from "../db.ts";
import { now } from "../util.ts";

/** Importância determinística da nota (fórmula estável; ts explícito para reprodutibilidade). */
export function noteImportance(note: NoteRow, ts = now()): number {
  const base: Record<string, number> = {
    decisao: 0.7,
    preferencia: 0.65,
    restricao: 0.65,
    comando: 0.6,
    licao: 0.6,
    fato: 0.55,
  };
  let value = base[note.type] ?? 0.5;
  value += 0.15 * (Math.min(note.confirmations, 2) / 2);
  value += 0.1 * (Math.min(note.times_seen, 5) / 5);
  value += 0.1 * (Math.min(note.use_count, 10) / 10);
  if (note.status === "hipotese") value -= 0.15;
  const ageDays = Math.max(0, (ts - note.updated_at) / 86_400_000);
  if (ageDays > 180 && note.use_count === 0) value -= 0.15;
  return Math.max(0.05, Math.min(1, value));
}

export type NoteFreshness = "atual" | "expirada" | "desatualizada" | "hipotese" | "nao_verificada";

export interface NoteValidityInfo {
  state: string;
  expired: boolean;
  expiresAt: number | null;
  stale: boolean;
  hypothesis: boolean;
  contested: boolean;
  conflict: boolean;
  revalidationRequired: boolean;
  freshness: NoteFreshness;
  /** Evidência suficiente para declarar sucesso (não apenas útil para investigação). */
  sufficientForSuccess: boolean;
  /** Política de validade por tipo (preferência até revogação, decisão até substituição, etc.). */
  typePolicy: string;
  ageDays: number;
}

export interface NoteRankingExplanation {
  noteID: string;
  projectID: string;
  ts: number;
  status: NoteRow["status"];
  importance: number;
  useCount: number;
  updatedAt: number;
  ageDays: number;
  validity: NoteValidityInfo;
  policyIntent?: string;
  policyBoost?: number;
  factors: {
    status: number;
    projectScope: number;
    confirmations: number;
    useCount: number;
    importance: number;
    age: number;
    validity: number;
    policy: number;
  };
  boost: number;
}

function validityTypePolicy(note: NoteRow): string {
  if (note.status === "hipotese") return "hipotese_ate_confirmar_ou_refutar";
  switch (note.type) {
    case "preferencia":
      return "preferencia_ate_revogacao";
    case "convencao":
      return "convencao_enquanto_vigente";
    case "decisao":
      return "decisao_ate_substituicao";
    case "teste":
    case "resultado_teste":
      return "resultado_teste_enquanto_condicoes_aplicaveis";
    case "estado_tarefa":
      return "estado_tarefa_ate_mudanca_significativa";
    case "licao":
    case "experiencia":
      return "experiencia_sujeita_revalidacao";
    case "restricao":
      return "restricao_enquanto_vigente";
    default:
      return "conforme_tipo";
  }
}

/** Classifica validade/freshness documental e suficiência de evidência para sucesso. */
export function noteValidity(
  note: NoteRow,
  ts = now(),
  options: { stale?: boolean } = {},
): NoteValidityInfo {
  const ageDays = Math.max(0, (ts - note.updated_at) / 86_400_000);
  const expiresAt = typeof note.valid_until === "number" ? note.valid_until : null;
  const expired = expiresAt !== null && expiresAt <= ts;
  const stale = options.stale === true;
  const toolOrigin = note.evidence_type === "ferramenta";
  const hypothesis = note.status === "hipotese";
  const contested = note.status === "contestada";
  const conflict = contested;
  const revalidationRequired = expired || stale || hypothesis || contested || toolOrigin;
  const fresh: NoteFreshness = expired
    ? "expirada"
    : hypothesis
      ? "hipotese"
      : stale || toolOrigin || contested
        ? "desatualizada"
        : note.valid_until === null || note.valid_until > ts
          ? "atual"
          : "nao_verificada";
  const sufficientForSuccess =
    note.valid === 1 &&
    note.status === "confirmada" &&
    !expired &&
    !stale &&
    !toolOrigin &&
    !hypothesis &&
    !contested;
  return {
    state: sufficientForSuccess
      ? "valida"
      : expired
        ? "expirada"
        : hypothesis
          ? "hipotese"
          : contested
            ? "contestada"
            : stale
              ? "desatualizada"
              : "investigacao",
    expired,
    expiresAt,
    stale,
    hypothesis,
    contested,
    conflict,
    revalidationRequired,
    freshness: fresh,
    sufficientForSuccess,
    typePolicy: validityTypePolicy(note),
    ageDays,
  };
}

export function noteEvidenceSufficiency(
  note: NoteRow,
  ts = now(),
  options: { stale?: boolean } = {},
): "sufficient" | "investigation_only" | "insufficient" {
  const validity = noteValidity(note, ts, options);
  if (validity.sufficientForSuccess) return "sufficient";
  if (validity.contested) return "investigation_only";
  if (validity.hypothesis || !validity.expired) return "investigation_only";
  return "insufficient";
}

function validityFactor(validity: NoteValidityInfo, note: NoteRow): number {
  let factor = 1;
  if (validity.expired) factor *= 0.25;
  if (validity.stale) factor *= 0.65;
  if (note.status === "hipotese") factor *= 0.8;
  else if (note.status === "contestada") factor *= 0.4;
  else if (note.status !== "confirmada") factor *= 0.6;
  if (note.evidence_type === "ferramenta") factor *= 0.7;
  return factor;
}

/**
 * Explica/reconstrói o boost de ranking de uma nota de forma determinística.
 * `boost = status × projectScope × confirmations × useCount × importance × age × validity × policy`.
 * A validade distingue memória útil para investigação de evidência suficiente para sucesso;
 * expirada/desatualizada/hipótese recebem peso menor que confirmada/válida.
 */
export function explainNoteRanking(
  note: NoteRow,
  projectID: string,
  ts = now(),
  options: { stale?: boolean; policyBoost?: number; policyIntent?: string } = {},
): NoteRankingExplanation {
  const status = note.status === "confirmada" ? 1.35 : 0.55;
  const projectScope = note.project_id === projectID ? 1.15 : 1;
  const confirmations = 1 + (0.25 * Math.min(note.confirmations, 3)) / 3;
  const useCount = 1 + (0.15 * Math.min(note.use_count, 5)) / 5;
  const importanceFactor = 0.7 + 0.6 * note.importance;
  const ageDays = Math.max(0, (ts - note.updated_at) / 86_400_000);
  const age = 0.9 + 0.3 * Math.exp(-ageDays / 120);
  const validity = noteValidity(note, ts, { stale: options.stale });
  const validityF = validityFactor(validity, note);
  const policy = options.policyBoost ?? 1;
  const boost = status * projectScope * confirmations * useCount * importanceFactor * age * validityF * policy;
  return {
    noteID: note.id,
    projectID,
    ts,
    status: note.status,
    importance: note.importance,
    useCount: note.use_count,
    updatedAt: note.updated_at,
    ageDays,
    validity,
    ...(options.policyIntent ? { policyIntent: options.policyIntent } : {}),
    ...(options.policyBoost !== undefined ? { policyBoost: options.policyBoost } : {}),
    factors: {
      status,
      projectScope,
      confirmations,
      useCount,
      importance: importanceFactor,
      age,
      validity: validityF,
      policy,
    },
    boost,
  };
}

export function rankBoost(
  note: NoteRow,
  projectID: string,
  ts = now(),
  options: { stale?: boolean; policyBoost?: number; policyIntent?: string } = {},
): number {
  return explainNoteRanking(note, projectID, ts, options).boost;
}

/** Comparador determinístico: score desc, importância desc, use_count desc, updated_at desc, id asc. */
export function compareRankedNotes(
  a: { note: NoteRow; score: number },
  b: { note: NoteRow; score: number },
): number {
  if (a.score !== b.score) return b.score - a.score;
  if (a.note.importance !== b.note.importance) return b.note.importance - a.note.importance;
  if (a.note.use_count !== b.note.use_count) return b.note.use_count - a.note.use_count;
  if (a.note.updated_at !== b.note.updated_at) return b.note.updated_at - a.note.updated_at;
  return a.note.id < b.note.id ? -1 : a.note.id > b.note.id ? 1 : 0;
}
