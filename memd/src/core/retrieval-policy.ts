import type { Config } from "../config.ts";
import type { NoteRow, Store } from "../db.ts";
import type { RagChannelName, RetrievedItem } from "../rag/types.ts";
import { norm } from "../util.ts";

export type RetrievalPolicyIntent =
  | "observe"
  | "select"
  | "focus"
  | "reassess"
  | "explore"
  | "suspend"
  | "resume"
  | "verification"
  | "completion"
  | "generic";

export interface RetrievalPolicy {
  source: "attention" | "explicit" | "generic";
  state: string | null;
  action: string | null;
  intent: RetrievalPolicyIntent;
  priorities: string[];
  channels: RagChannelName[];
  channelBoosts: Partial<Record<RagChannelName, number>>;
  typeBoosts: Record<string, number>;
  statusBoosts: Record<string, number>;
  queryExpansion: string[];
  freshnessFirst: boolean;
  evidenceStrict: boolean;
  reasons: string[];
}

export interface RetrievalPolicyInput {
  projectID: string;
  sessionID?: string | null;
  agent?: string | null;
  intent?: string | null;
  attentionAction?: string | null;
}

export interface RetrievalPolicySummary {
  source: RetrievalPolicy["source"];
  state: string | null;
  action: string | null;
  intent: RetrievalPolicyIntent;
  priorities: string[];
  channels: RagChannelName[];
  /** Termos fixos do template de política (nunca a consulta do usuário). */
  queryExpansion: string[];
  /** Alias explícito dos termos fixos de expansão; sanitizado por construção. */
  queryExpansionTerms: string[];
  /** Verdadeiro quando a consulta efetiva recebeu expansão; o texto bruto nunca é exposto. */
  queryAugmented: boolean;
  freshnessFirst: boolean;
  evidenceStrict: boolean;
  reasons: string[];
}

const VALID_CHANNELS: readonly RagChannelName[] = [
  "planning",
  "procedural",
  "semantic",
  "episodic",
  "temporal",
  "code",
  "document",
  "graph",
];

const GENERIC_POLICY: RetrievalPolicy = {
  source: "generic",
  state: null,
  action: null,
  intent: "generic",
  priorities: [],
  channels: [],
  channelBoosts: {},
  typeBoosts: {},
  statusBoosts: {},
  queryExpansion: [],
  freshnessFirst: false,
  evidenceStrict: false,
  reasons: ["sem_estado_ou_acao_afm"],
};

type PolicyTemplate = Omit<RetrievalPolicy, "source" | "state" | "action" | "intent" | "reasons">;

const TEMPLATES: Record<Exclude<RetrievalPolicyIntent, "generic">, PolicyTemplate> = {
  observe: {
    priorities: ["objetivo", "requisito", "restricao", "contrato"],
    channels: ["planning", "semantic", "document"],
    channelBoosts: { planning: 1.15, semantic: 1.05 },
    typeBoosts: { restricao: 1.25, preferencia: 1.1, decisao: 1.05 },
    statusBoosts: { confirmada: 1.05 },
    queryExpansion: ["objetivo", "requisitos", "restricoes", "criterios"],
    freshnessFirst: false,
    evidenceStrict: false,
  },
  select: {
    priorities: ["prioridade", "dependencia", "pendencia", "passo"],
    channels: ["planning", "semantic", "procedural"],
    channelBoosts: { planning: 1.2, procedural: 1.1 },
    typeBoosts: { decisao: 1.15, restricao: 1.1, comando: 1.1 },
    statusBoosts: { confirmada: 1.05 },
    queryExpansion: ["prioridades", "dependencias", "pendencias", "proximo passo"],
    freshnessFirst: false,
    evidenceStrict: false,
  },
  focus: {
    priorities: ["hipotese", "codigo", "ultima_tentativa", "tentativa", "erro"],
    channels: ["semantic", "code", "episodic"],
    channelBoosts: { code: 1.25, episodic: 1.1 },
    typeBoosts: { decisao: 1.05, licao: 1.1 },
    statusBoosts: { hipotese: 1.1 },
    queryExpansion: ["hipotese atual", "codigo relevante", "ultima tentativa"],
    freshnessFirst: false,
    evidenceStrict: false,
  },
  reassess: {
    priorities: ["tentativa", "erro", "hipotese", "descartada", "falha"],
    channels: ["episodic", "planning", "semantic", "code"],
    channelBoosts: { episodic: 1.5, planning: 1.1 },
    typeBoosts: { licao: 1.25, fato: 1.1 },
    statusBoosts: { hipotese: 1.2 },
    queryExpansion: ["tentativas anteriores", "erros", "hipoteses descartadas", "falha"],
    freshnessFirst: false,
    evidenceStrict: false,
  },
  explore: {
    priorities: ["alternativa", "experiencia", "episodio", "abordagem"],
    channels: ["episodic", "semantic", "document"],
    channelBoosts: { episodic: 1.35, document: 1.1 },
    typeBoosts: { licao: 1.2, fato: 1.1 },
    statusBoosts: {},
    queryExpansion: ["alternativas", "experiencias semelhantes", "abordagens"],
    freshnessFirst: false,
    evidenceStrict: false,
  },
  suspend: {
    priorities: ["estado_confirmado", "trabalho_parcial", "proximo_passo", "checkpoint"],
    channels: ["planning", "semantic", "episodic"],
    channelBoosts: { planning: 1.4, episodic: 1.1 },
    typeBoosts: { decisao: 1.2, fato: 1.1 },
    statusBoosts: { confirmada: 1.1 },
    queryExpansion: ["estado confirmado", "trabalho parcial", "proximo passo"],
    freshnessFirst: false,
    evidenceStrict: false,
  },
  resume: {
    priorities: ["checkpoint", "mudanca", "freshness", "stale", "desatualizado"],
    channels: ["planning", "episodic", "semantic"],
    channelBoosts: { planning: 1.35, episodic: 1.2 },
    typeBoosts: { decisao: 1.2, licao: 1.1 },
    statusBoosts: { confirmada: 1.1 },
    queryExpansion: ["checkpoint", "mudancas durante pausa", "freshness", "stale"],
    freshnessFirst: true,
    evidenceStrict: false,
  },
  verification: {
    priorities: ["criterio", "aceite", "evidencia", "teste"],
    channels: ["planning", "procedural", "document", "semantic"],
    channelBoosts: { procedural: 1.3, planning: 1.2 },
    typeBoosts: { restricao: 1.2, decisao: 1.1 },
    statusBoosts: { confirmada: 1.15 },
    queryExpansion: ["criterios de aceite", "evidencias", "testes"],
    freshnessFirst: true,
    evidenceStrict: true,
  },
  completion: {
    priorities: ["resultado", "limitacao", "evidencia", "conclusao"],
    channels: ["planning", "document", "semantic"],
    channelBoosts: { document: 1.2, planning: 1.15 },
    typeBoosts: { decisao: 1.15, fato: 1.1 },
    statusBoosts: { confirmada: 1.1 },
    queryExpansion: ["resultados comprovados", "limitacoes", "evidencias"],
    freshnessFirst: true,
    evidenceStrict: true,
  },
};

function normalizeToken(raw: string | null | undefined): string {
  return norm(String(raw ?? ""))
    .trim()
    .replace(/[\s-]+/g, "_");
}

export function normalizeRetrievalIntent(raw: string | null | undefined): RetrievalPolicyIntent | undefined {
  const value = normalizeToken(raw);
  if (!value) return undefined;
  if (value === "observe" || value === "observar" || value === "observacao") return "observe";
  if (value === "select" || value === "selecionar" || value === "selecao" || value === "switch" || value === "trocar") {
    return "select";
  }
  if (value === "focus" || value === "foco" || value === "continue" || value === "continuar" || value === "reconcile") {
    return "focus";
  }
  if (value === "reassess" || value === "reavaliar" || value === "reconsider" || value === "reconsiderar") {
    return "reassess";
  }
  if (value === "explore" || value === "explorar" || value === "exploracao") return "explore";
  if (value === "suspend" || value === "suspender" || value === "suspensao") return "suspend";
  if (value === "resume" || value === "retomar" || value === "retomada") return "resume";
  if (
    value === "verification" ||
    value === "verify" ||
    value === "verificacao" ||
    value === "verificar" ||
    value.startsWith("verif")
  ) {
    return "verification";
  }
  if (
    value === "completion" ||
    value === "complete" ||
    value === "conclusao" ||
    value === "concluir" ||
    value === "conclusao_passo" ||
    value.startsWith("conclu")
  ) {
    return "completion";
  }
  return undefined;
}

function intentFromState(state: string | null | undefined): RetrievalPolicyIntent | undefined {
  const mapped = normalizeRetrievalIntent(state);
  return mapped === "select" ? "select" : mapped;
}

function readAttentionRowReadOnly(
  store: Store,
  input: RetrievalPolicyInput,
): { state: string; activeWorkID: string | null; updatedAt: number } | undefined {
  try {
    if (input.sessionID || input.agent) {
      const row = store.get<{ state: string; active_work_id: string | null; updated_at: number }>(
        `SELECT state, active_work_id, updated_at FROM attention_states
          WHERE project_id = ? AND session_id = ? AND agent = ?
          LIMIT 1`,
        [input.projectID, input.sessionID ?? "", input.agent ?? "software-engineer"],
      );
      if (row) return { state: row.state, activeWorkID: row.active_work_id, updatedAt: row.updated_at };
      return undefined;
    }
    const row = store.get<{ state: string; active_work_id: string | null; updated_at: number }>(
      "SELECT state, active_work_id, updated_at FROM attention_states WHERE project_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1",
      [input.projectID],
    );
    return row ? { state: row.state, activeWorkID: row.active_work_id, updatedAt: row.updated_at } : undefined;
  } catch {
    return undefined;
  }
}

function readLatestDecisionReadOnly(
  store: Store,
  input: RetrievalPolicyInput,
): { action: string; createdAt: number } | undefined {
  try {
    const row =
      input.sessionID || input.agent
        ? store.get<{ action: string; created_at: number }>(
            `SELECT action, created_at FROM attention_decisions
              WHERE project_id = ? AND session_id = ? AND agent = ?
              ORDER BY created_at DESC, rowid DESC LIMIT 1`,
            [input.projectID, input.sessionID ?? "", input.agent ?? "software-engineer"],
          )
        : store.get<{ action: string; created_at: number }>(
            "SELECT action, created_at FROM attention_decisions WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
            [input.projectID],
          );
    return row ? { action: row.action, createdAt: row.created_at } : undefined;
  } catch {
    return undefined;
  }
}

function actionTargetState(action: string): string | undefined {
  const normalized = normalizeToken(action);
  if (normalized === "observe" || normalized === "reconcile") return "OBSERVE";
  if (normalized === "select" || normalized === "switch" || normalized === "continue" || normalized === "resume") return "FOCUS";
  if (normalized === "reconsider" || normalized === "reassess") return "REASSESS";
  if (normalized === "suspend") return "SUSPEND";
  if (normalized === "explore") return "EXPLORE";
  return undefined;
}

function genericPolicy(reason: string): RetrievalPolicy {
  return { ...GENERIC_POLICY, reasons: [reason] };
}

/**
 * E9/AFM: deriva uma política determinística de recuperação a partir do estado/ação do AFM.
 * Somente leitura: nunca insere/atualiza attention_states, task_snapshots, planos ou decisões.
 */
export function retrievalPolicyForAttention(
  store: Store,
  config: Config,
  input: RetrievalPolicyInput,
): RetrievalPolicy {
  if (config.attention?.enabled === false) {
    return genericPolicy("atencao_desabilitada");
  }
  const explicitIntent = normalizeRetrievalIntent(input.intent) ?? normalizeRetrievalIntent(input.attentionAction);
  const attentionRow = readAttentionRowReadOnly(store, input);
  const latestDecision = readLatestDecisionReadOnly(store, input);
  const actionCompatible = Boolean(
    attentionRow &&
      latestDecision &&
      latestDecision.createdAt >= attentionRow.updatedAt &&
      actionTargetState(latestDecision.action) === attentionRow.state,
  );
  const latestAction = actionCompatible ? latestDecision?.action : undefined;
  const staleActionIgnored = Boolean(latestDecision && !actionCompatible);
  const actionIntent = normalizeRetrievalIntent(latestAction);
  const stateIntent = intentFromState(attentionRow?.state);
  const intent = explicitIntent ?? actionIntent ?? stateIntent;
  if (!intent || intent === "generic") {
    return genericPolicy(attentionRow ? "estado_afm_sem_politica" : "sem_estado_afm");
  }
  const template = TEMPLATES[intent];
  const source: RetrievalPolicy["source"] = explicitIntent ? "explicit" : "attention";
  const reasons: string[] = [];
  if (explicitIntent) reasons.push("intencao_explicita");
  else if (actionIntent) reasons.push("acao_afm");
  else reasons.push("estado_afm");
  if (attentionRow?.state) reasons.push(`estado=${attentionRow.state}`);
  if (latestAction) reasons.push(`acao=${latestAction}`);
  if (staleActionIgnored) reasons.push("acao_afm_antiga_ignorada");
  return {
    source,
    state: attentionRow?.state ?? null,
    action: latestAction ?? null,
    intent,
    priorities: [...template.priorities],
    channels: [...template.channels],
    channelBoosts: { ...template.channelBoosts },
    typeBoosts: { ...template.typeBoosts },
    statusBoosts: { ...template.statusBoosts },
    queryExpansion: [...template.queryExpansion],
    freshnessFirst: template.freshnessFirst,
    evidenceStrict: template.evidenceStrict,
    reasons,
  };
}

export function eligibleRetrievalChannels(config: Config, channels: RagChannelName[]): RagChannelName[] {
  const out: RagChannelName[] = [];
  for (const channel of channels) {
    if (!VALID_CHANNELS.includes(channel)) continue;
    if (config.rag?.enabled === false) {
      if (channel !== "semantic" && channel !== "planning" && channel !== "procedural") continue;
    } else {
      if (channel === "code" && config.rag?.indexCode === false) continue;
      if (channel === "document" && config.rag?.indexDocuments === false) continue;
      if (channel === "graph" && config.rag?.indexGraph === false) continue;
    }
    if (!out.includes(channel)) out.push(channel);
  }
  return out;
}

export function augmentedQueryForPolicy(query: string, policy: RetrievalPolicy): string {
  if (policy.queryExpansion.length === 0) return query;
  const terms = policy.queryExpansion.join(" ");
  return query.trim() ? `${query.trim()} ${terms}` : terms;
}

function priorityMatch(text: string, priorities: string[]): boolean {
  if (priorities.length === 0) return false;
  const haystack = norm(text);
  return priorities.some((priority) => {
    const needle = norm(priority.replace(/_/g, " ")).trim();
    return needle.length >= 3 && haystack.includes(needle);
  });
}

/** Ajuste determinístico de peso para itens do Multi-RAG (canais, tipo, status, freshness, evidência). */
export function retrievalPolicyItemBoost(item: RetrievedItem, policy: RetrievalPolicy): number {
  if (policy.intent === "generic") return 1;
  let value = policy.channelBoosts[item.channel] ?? 1;
  const type = typeof item.metadata?.type === "string" ? item.metadata.type : "";
  if (type && policy.typeBoosts[type]) value *= policy.typeBoosts[type]!;
  if (item.status && policy.statusBoosts[item.status]) value *= policy.statusBoosts[item.status]!;
  if (priorityMatch(`${item.title} ${item.text}`, policy.priorities)) value *= 1.1;
  if (policy.freshnessFirst && item.stale) value *= 0.65;
  if (policy.evidenceStrict) {
    const validity = item.metadata?.validity as { expired?: boolean; sufficientForSuccess?: boolean } | undefined;
    if (item.status === "hipotese" || item.stale || validity?.expired || validity?.sufficientForSuccess === false) {
      value *= 0.65;
    }
  }
  return value;
}

/** Ajuste determinístico de peso para notas no ranking de busca. */
export function retrievalPolicyNoteBoost(note: NoteRow, policy: RetrievalPolicy, ts = Date.now()): number {
  if (policy.intent === "generic") return 1;
  let value = policy.typeBoosts[note.type] ?? 1;
  if (policy.statusBoosts[note.status]) value *= policy.statusBoosts[note.status]!;
  if (priorityMatch(note.statement, policy.priorities)) value *= 1.1;
  const expired = note.valid_until !== null && note.valid_until <= ts;
  if (policy.freshnessFirst) {
    if (expired) value *= 0.6;
    else value *= 1.05;
    if (note.updated_at > 0) {
      const ageDays = Math.max(0, (ts - note.updated_at) / 86_400_000);
      if (ageDays <= 7) value *= 1.05;
      else if (ageDays > 90) value *= 0.9;
    }
  }
  if (policy.evidenceStrict && (note.status !== "confirmada" || expired || note.evidence_type === "ferramenta")) {
    value *= 0.65;
  }
  return value;
}

export function sanitizeRetrievalPolicy(
  policy: RetrievalPolicy,
  originalQuery: string,
  effectiveQuery: string,
): RetrievalPolicySummary {
  const expansionTerms = [...policy.queryExpansion];
  return {
    source: policy.source,
    state: policy.state,
    action: policy.action,
    intent: policy.intent,
    priorities: [...policy.priorities],
    channels: [...policy.channels],
    queryExpansion: [...expansionTerms],
    queryExpansionTerms: [...expansionTerms],
    queryAugmented: effectiveQuery !== originalQuery,
    freshnessFirst: policy.freshnessFirst,
    evidenceStrict: policy.evidenceStrict,
    reasons: [...policy.reasons],
  };
}
