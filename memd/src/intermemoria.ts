import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Config } from "./config.ts";
import type { NoteRow, ProjectRow, Store } from "./db.ts";
import { applyMarkedBlock, resolveSafeFileTarget, safeText } from "./agents-dynamic.ts";
import { sensitiveContentReason } from "./core/confidentiality.ts";
import { invalidateStable } from "./core/projects.ts";
import { recordLedgerEvent } from "./ledger-events.ts";
import { expandHome, memdHome, now } from "./util.ts";

/** Marcadores do arquivo intermemória (global e espelho por projeto). */
export const INTERMEMORIA_BLOCK_START = "<!-- memoria:intermemoria:inicio -->";
export const INTERMEMORIA_BLOCK_END = "<!-- memoria:intermemoria:fim -->";
export const INTERMEMORIA_FILE = "intermemoria.md";
export const INTERMEMORIA_MAX_CHARS = 3600;
export const INTERMEMORIA_LIMITS = { notes: 8, strategies: 4, specializations: 4 } as const;

const INTERMEMORIA_WARNING =
  "> **Aviso:** arquivo gerado automaticamente pelo memd a partir da intermemória entre projetos. " +
  "Texto fora dos marcadores é seu e fica preservado; dentro deles é sobrescrito na próxima sincronização. " +
  "É sugestão — prevalece a memória/AGENTS.md do próprio projeto. " +
  "Arquivo local à máquina: considere adicioná-lo ao .gitignore em repositórios remotos.";

const GLOBAL_TITLE = "# Intermemória — aprendizados entre projetos";
const GLOBAL_SCOPE_LINE = "Canônico da máquina — inclui aprendizados de todas as origens.";
const MIRROR_TITLE = "# Intermemória — aprendizados de outros projetos";
const MIRROR_SCOPE_LINE = "Espelho deste projeto — exclui aprendizados originados aqui.";

const EMPTY_STATE_LINE =
  "- **Intermemória:** nenhuma ainda — aprendizados entre projetos aparecerão aqui automaticamente.";

export type IntermemoriaSyncStatus = "written" | "unchanged" | "skipped" | "error";

export interface IntermemoriaSyncResult {
  /** "global" para o ledger global; id do projeto para o espelho por projeto. */
  projectID: string;
  scope: "global" | "projeto";
  status: IntermemoriaSyncStatus;
  changed: boolean;
  written?: string;
  error?: string;
}

export interface IntermemoriaNoteEntry {
  id: string;
  type: string;
  originProjectID: string;
  updatedAt: number;
  text: string;
}

export interface IntermemoriaStrategyEntry {
  id: string;
  projectID: string;
  updatedAt: number;
  text: string;
}

export interface IntermemoriaSpecializationEntry {
  id: string;
  projectID: string;
  originProjectIDs: string[];
  promotedAt: number;
  text: string;
}

export interface IntermemoriaData {
  notes: IntermemoriaNoteEntry[];
  strategies: IntermemoriaStrategyEntry[];
  specializations: IntermemoriaSpecializationEntry[];
  latestTimestamp: number;
}

interface NoteSourceRow extends NoteRow {
  project_name: string | null;
}

interface StrategySourceRow {
  id: string;
  project_id: string;
  scope: string;
  title: string;
  description: string;
  distinct_projects: number;
  confidence: number;
  updated_at: number;
}

interface SpecializationSourceRow {
  id: string;
  project_id: string;
  note_id: string;
  scope: string;
  reason: string;
  origin_project_ids: string;
  promoted_at: number;
  note_statement: string;
  note_evidence: string;
  note_conditions: string | null;
  note_project_id: string;
  note_type: string;
  note_status: string;
  note_valid: number;
  note_archived: number;
  note_evidence_type: string;
  note_valid_until: number | null;
}

function isoDate(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "1970-01-01";
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "1970-01-01";
  return date.toISOString().slice(0, 10);
}

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const clean = item.trim();
      if (clean && !out.includes(clean)) out.push(clean);
    }
    return out;
  } catch {
    return [];
  }
}

function isSensitiveNote(note: {
  statement?: string | null;
  evidence?: string | null;
  conditions?: string | null;
  reason?: string | null;
}): boolean {
  return Boolean(
    sensitiveContentReason([note.statement, note.evidence, note.conditions, note.reason].filter(Boolean).join("\n")),
  );
}

/**
 * Coleta as fontes cross-project elegíveis de forma determinística:
 * - notas globais confirmadas (licao/decisao/restricao), não-ferramenta, não expiradas, não sensíveis;
 * - estratégias validadas com distinct_projects >= 2 (scope agente/global);
 * - especializações promovidas scope='global' com nota válida/confirmada/não-ferramenta e >= 2 origens.
 * Exclui projetos com excluded=1 ou em config.privacy.restrictedProjects. A filtragem
 * por origem do projeto atual é feita no render/injeção.
 */
export function collectIntermemoria(store: Store, config?: Config): IntermemoriaData {
  const tsNow = now();
  const blocked = new Set<string>(
    store
      .all<{ id: string }>("SELECT id FROM projects WHERE excluded = 1")
      .map((row) => row.id),
  );
  if (config && Array.isArray(config.privacy?.restrictedProjects)) {
    for (const id of config.privacy.restrictedProjects) {
      if (typeof id === "string" && id.trim()) blocked.add(id.trim());
    }
  }

  const noteRows = store.all<NoteSourceRow>(
    `SELECT n.*, p.name AS project_name
       FROM notes n LEFT JOIN projects p ON p.id = n.project_id
      WHERE n.scope = 'global' AND n.valid = 1 AND n.archived = 0 AND n.status = 'confirmada'
        AND n.type IN ('licao','decisao','restricao') AND n.evidence_type != 'ferramenta'
        AND (n.valid_until IS NULL OR n.valid_until = 0 OR n.valid_until > ?)
        AND COALESCE(p.excluded, 0) = 0
      ORDER BY n.importance DESC, n.updated_at DESC, n.id ASC`,
    [tsNow],
  );
  const notes: IntermemoriaNoteEntry[] = [];
  for (const row of noteRows) {
    if (blocked.has(row.project_id)) continue;
    if (isSensitiveNote(row)) continue;
    const statement = safeText(row.statement, 200);
    if (!statement) continue;
    const originName = safeText(row.project_name || "projeto", 60) || "projeto";
    const updatedAt = Number(row.updated_at) || 0;
    notes.push({
      id: row.id,
      type: row.type,
      originProjectID: row.project_id,
      updatedAt,
      text: `- [${row.type}] ${statement} (origem: ${originName}, ${isoDate(updatedAt)})`,
    });
  }

  const strategyRows = store.all<StrategySourceRow>(
    `SELECT s.id, s.project_id, s.scope, s.title, s.description, s.distinct_projects, s.confidence, s.updated_at
       FROM agent_strategies s LEFT JOIN projects p ON p.id = s.project_id
      WHERE s.status = 'validada' AND s.distinct_projects >= 2 AND s.scope IN ('agente','global')
        AND COALESCE(p.excluded, 0) = 0
      ORDER BY s.confidence DESC, s.distinct_projects DESC, s.updated_at DESC, s.id ASC`,
  );
  const strategies: IntermemoriaStrategyEntry[] = [];
  for (const row of strategyRows) {
    if (blocked.has(row.project_id)) continue;
    if (sensitiveContentReason(`${row.title}\n${row.description}`)) continue;
    const title = safeText(row.title, 120) || "(sem título)";
    const description = safeText(row.description, 120);
    const distinctProjects = Math.max(0, Number(row.distinct_projects) || 0);
    const confidence = Number.isFinite(Number(row.confidence)) ? Number(row.confidence) : 0;
    const updatedAt = Number(row.updated_at) || 0;
    strategies.push({
      id: row.id,
      projectID: row.project_id,
      updatedAt,
      text: `- [estrategia] ${title}: ${description} (projetos: ${distinctProjects} · confiança: ${confidence})`,
    });
  }

  const specRows = store.all<SpecializationSourceRow>(
    `SELECT s.id, s.project_id, s.note_id, s.scope, s.reason, s.origin_project_ids, s.promoted_at,
            n.statement AS note_statement, n.evidence AS note_evidence, n.conditions AS note_conditions,
            n.project_id AS note_project_id, n.type AS note_type, n.status AS note_status,
            n.valid AS note_valid, n.archived AS note_archived, n.evidence_type AS note_evidence_type,
            n.valid_until AS note_valid_until
       FROM agent_specializations s JOIN notes n ON n.id = s.note_id
      WHERE s.scope = 'global'
      ORDER BY s.promoted_at DESC, s.id ASC`,
  );
  const specializations: IntermemoriaSpecializationEntry[] = [];
  for (const row of specRows) {
    if (row.note_valid !== 1 || row.note_archived !== 0 || row.note_status !== "confirmada") continue;
    if (row.note_evidence_type === "ferramenta") continue;
    if (row.note_valid_until !== null && row.note_valid_until !== 0 && row.note_valid_until <= tsNow) continue;
    const origins = parseStringArray(row.origin_project_ids);
    if (origins.length < 2) continue;
    if (blocked.has(row.project_id) || blocked.has(row.note_project_id)) continue;
    if (origins.some((id) => blocked.has(id))) continue;
    if (
      sensitiveContentReason(
        [row.note_statement, row.note_evidence, row.note_conditions, row.reason].filter(Boolean).join("\n"),
      )
    ) {
      continue;
    }
    const statement = safeText(row.note_statement, 150);
    if (!statement) continue;
    const promotedAt = Number(row.promoted_at) || 0;
    specializations.push({
      id: row.id,
      projectID: row.project_id,
      originProjectIDs: origins,
      promotedAt,
      text: `- [especializacao] ${statement} (origens: ${origins.length} projetos, ${isoDate(promotedAt)})`,
    });
  }

  let latestTimestamp = 0;
  for (const entry of notes) latestTimestamp = Math.max(latestTimestamp, entry.updatedAt);
  for (const entry of strategies) latestTimestamp = Math.max(latestTimestamp, entry.updatedAt);
  for (const entry of specializations) latestTimestamp = Math.max(latestTimestamp, entry.promotedAt);
  if (latestTimestamp === 0) {
    latestTimestamp = store.get<{ ts: number | null }>("SELECT MAX(created_at) AS ts FROM projects")?.ts ?? 0;
  }

  return { notes, strategies, specializations, latestTimestamp };
}

function entriesForProject(
  data: IntermemoriaData,
  excludeProjectID?: string,
): { notes: IntermemoriaNoteEntry[]; strategies: IntermemoriaStrategyEntry[]; specializations: IntermemoriaSpecializationEntry[] } {
  if (!excludeProjectID) {
    return { notes: data.notes, strategies: data.strategies, specializations: data.specializations };
  }
  return {
    notes: data.notes.filter((entry) => entry.originProjectID !== excludeProjectID),
    strategies: data.strategies.filter((entry) => entry.projectID !== excludeProjectID),
    specializations: data.specializations.filter(
      (entry) => entry.projectID !== excludeProjectID && !entry.originProjectIDs.includes(excludeProjectID),
    ),
  };
}

function renderBlock(data: IntermemoriaData, excludeProjectID?: string): string {
  const filtered = entriesForProject(data, excludeProjectID);
  const total =
    filtered.notes.length + filtered.strategies.length + filtered.specializations.length;
  const mirror = typeof excludeProjectID === "string" && excludeProjectID.length > 0;
  const header = [
    INTERMEMORIA_BLOCK_START,
    INTERMEMORIA_WARNING,
    "",
    mirror ? MIRROR_TITLE : GLOBAL_TITLE,
    mirror ? MIRROR_SCOPE_LINE : GLOBAL_SCOPE_LINE,
    "",
  ];
  if (total === 0) {
    return [...header, EMPTY_STATE_LINE, INTERMEMORIA_BLOCK_END].join("\n");
  }
  header.push(`Aprendizado mais recente: ${isoDate(data.latestTimestamp)}`, "");

  const included = {
    notes: Math.min(filtered.notes.length, INTERMEMORIA_LIMITS.notes),
    strategies: Math.min(filtered.strategies.length, INTERMEMORIA_LIMITS.strategies),
    specializations: Math.min(filtered.specializations.length, INTERMEMORIA_LIMITS.specializations),
  };

  const build = (): string => {
    const lines: string[] = [...header];
    const addSection = (title: string, texts: string[], include: number, totalCount: number): void => {
      if (totalCount === 0) return;
      lines.push(`## ${title}`, "");
      for (let i = 0; i < include; i++) {
        const text = texts[i];
        if (text) lines.push(text);
      }
      const overflow = totalCount - include;
      if (overflow > 0) lines.push(`- … +${overflow}`);
      lines.push("");
    };
    addSection(
      "Lições e decisões globais",
      filtered.notes.map((entry) => entry.text),
      included.notes,
      filtered.notes.length,
    );
    addSection(
      "Estratégias validadas entre projetos",
      filtered.strategies.map((entry) => entry.text),
      included.strategies,
      filtered.strategies.length,
    );
    addSection(
      "Especializações promovidas (entre projetos)",
      filtered.specializations.map((entry) => entry.text),
      included.specializations,
      filtered.specializations.length,
    );
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    lines.push(INTERMEMORIA_BLOCK_END);
    return lines.join("\n");
  };

  let result = build();
  // Limite duro de 3600 chars: reduz deterministicamente (especializações → estratégias → notas).
  while (result.length > INTERMEMORIA_MAX_CHARS) {
    if (included.specializations > 0) included.specializations--;
    else if (included.strategies > 0) included.strategies--;
    else if (included.notes > 0) included.notes--;
    else break;
    result = build();
  }
  if (result.length > INTERMEMORIA_MAX_CHARS) {
    // Corte duro defensivo: nunca cortar o marcador de fechamento (mantém um único par).
    const suffix = `\n${INTERMEMORIA_BLOCK_END}`;
    const maxBody = Math.max(0, INTERMEMORIA_MAX_CHARS - suffix.length);
    let body = result.slice(0, maxBody);
    const lastNewline = body.lastIndexOf("\n");
    if (lastNewline > 0) body = body.slice(0, lastNewline);
    result = `${body.trimEnd()}${suffix}`;
  }
  return result;
}

/**
 * Monta o bloco intermemória do ledger global (sem projectID) ou do espelho do
 * projeto (com projectID, excluindo entradas cuja origem é o próprio projeto).
 */
export function buildIntermemoriaBlock(
  store: Store,
  config: Config,
  options: { projectID?: string } = {},
): string {
  const data = collectIntermemoria(store, config);
  return renderBlock(data, options.projectID);
}

export function renderIntermemoriaBlock(
  store: Store,
  config: Config,
  options: { projectID?: string } = {},
): string {
  return buildIntermemoriaBlock(store, config, options);
}

/**
 * Entradas compactas para a seção de injeção do loop (buildDynamicBlock).
 * Exclui entradas cuja origem é o projeto atual, fontes sensíveis e respeita
 * o orçamento `agents.intermemoriaTokens` (4 chars/token). Sem entradas → [].
 */
export function intermemoriaInjectionLines(store: Store, config: Config, projectID: string): string[] {
  const budget = config.agents?.intermemoriaTokens ?? 100;
  if (budget <= 0) return [];
  const data = collectIntermemoria(store, config);
  const filtered = entriesForProject(data, projectID);
  const candidates: string[] = [
    ...filtered.notes.slice(0, INTERMEMORIA_LIMITS.notes).map((entry) => entry.text),
    ...filtered.strategies.slice(0, INTERMEMORIA_LIMITS.strategies).map((entry) => entry.text),
    ...filtered.specializations.slice(0, INTERMEMORIA_LIMITS.specializations).map((entry) => entry.text),
  ];
  const maxChars = Math.max(0, budget * 4);
  const lines: string[] = [];
  let used = 0;
  for (const line of candidates) {
    const cost = line.length + 1;
    if (used + cost > maxChars) continue;
    lines.push(line);
    used += cost;
  }
  return lines;
}

/** Sincroniza o ledger global em ~/.memd/intermemoria.md (via MEMD_HOME/home do memd). */
export function syncIntermemoriaGlobal(store: Store, config: Config): IntermemoriaSyncResult {
  const projectID = "global";
  try {
    const home = resolve(expandHome(memdHome()));
    if (!existsSync(home)) mkdirSync(home, { recursive: true, mode: 0o700 });
    if (!existsSync(home) || !statSync(home).isDirectory()) {
      return { projectID, scope: "global", status: "skipped", changed: false, error: "directory_inexistente" };
    }
    const target = resolveSafeFileTarget(home, INTERMEMORIA_FILE);
    const block = buildIntermemoriaBlock(store, config);
    const existing = existsSync(target) ? readFileSync(target, "utf8") : null;
    const next = applyMarkedBlock(existing, block, INTERMEMORIA_BLOCK_START, INTERMEMORIA_BLOCK_END);
    if (existing !== null && next === existing) {
      return { projectID, scope: "global", status: "unchanged", changed: false };
    }
    writeFileSync(target, next, "utf8");
    return { projectID, scope: "global", status: "written", changed: true, written: target };
  } catch (error) {
    return {
      projectID,
      scope: "global",
      status: "error",
      changed: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Sincroniza o espelho do projeto em <project.directory>/intermemoria.md. Nunca lança. */
export function syncIntermemoriaProject(
  store: Store,
  config: Config,
  projectID: string,
): IntermemoriaSyncResult {
  const project = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [projectID]);
  if (!project) return { projectID, scope: "projeto", status: "skipped", changed: false, error: "projeto_inexistente" };
  if (Number(project.excluded) === 1) {
    return { projectID, scope: "projeto", status: "skipped", changed: false, error: "projeto_excluido" };
  }
  if (Array.isArray(config.privacy?.restrictedProjects) && config.privacy.restrictedProjects.includes(projectID)) {
    return { projectID, scope: "projeto", status: "skipped", changed: false, error: "projeto_restrito" };
  }
  const directory = typeof project.directory === "string" ? project.directory.trim() : "";
  if (!directory) {
    return { projectID, scope: "projeto", status: "skipped", changed: false, error: "sem_directory" };
  }
  try {
    const projectRoot = resolve(expandHome(directory));
    if (!existsSync(projectRoot) || !statSync(projectRoot).isDirectory()) {
      return { projectID, scope: "projeto", status: "skipped", changed: false, error: "directory_inexistente" };
    }
    const target = resolveSafeFileTarget(projectRoot, INTERMEMORIA_FILE);
    const block = buildIntermemoriaBlock(store, config, { projectID });
    const existing = existsSync(target) ? readFileSync(target, "utf8") : null;
    const next = applyMarkedBlock(existing, block, INTERMEMORIA_BLOCK_START, INTERMEMORIA_BLOCK_END);
    if (existing !== null && next === existing) {
      return { projectID, scope: "projeto", status: "unchanged", changed: false };
    }
    writeFileSync(target, next, "utf8");
    return { projectID, scope: "projeto", status: "written", changed: true, written: target };
  } catch (error) {
    return {
      projectID,
      scope: "projeto",
      status: "error",
      changed: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Sincroniza o ledger global e o espelho de todos os projetos não excluídos com
 * directory. Erros de um alvo são isolados no resultado e não interrompem os demais.
 */
export function syncAllIntermemoria(store: Store, config: Config): IntermemoriaSyncResult[] {
  const results: IntermemoriaSyncResult[] = [];
  try {
    results.push(syncIntermemoriaGlobal(store, config));
  } catch (error) {
    results.push({
      projectID: "global",
      scope: "global",
      status: "error",
      changed: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  const projects = store.all<{ id: string }>(
    "SELECT id FROM projects WHERE excluded = 0 AND directory IS NOT NULL AND TRIM(directory) != '' ORDER BY id",
  );
  for (const project of projects) {
    try {
      results.push(syncIntermemoriaProject(store, config, project.id));
    } catch (error) {
      results.push({
        projectID: project.id,
        scope: "projeto",
        status: "error",
        changed: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return results;
}

export interface PromoteIntermemoriaInput {
  projectID: string;
  noteID: string;
  confirm?: boolean;
}

export type PromoteIntermemoriaResult =
  | { ok: true; note: NoteRow; promoted: true; sync: IntermemoriaSyncResult[] }
  | { ok: false; error: string };

/**
 * Promove uma nota do projeto a aprendizado global confirmado (intermemória).
 * Exige confirm===true, projeto permitido (não excluído/restrito), nota válida
 * de tipo licao/decisao/restricao, origem usuario/teste (nunca ferramenta) e
 * bloqueia conteúdo sinalizado por sensitiveContentReason.
 */
export function promoteIntermemoriaLesson(
  store: Store,
  config: Config,
  input: PromoteIntermemoriaInput,
): PromoteIntermemoriaResult {
  if (input.confirm !== true) return { ok: false, error: "confirmacao_obrigatoria" };
  const projectID = String(input.projectID ?? "").trim();
  const noteID = String(input.noteID ?? "").trim();
  if (!projectID) return { ok: false, error: "projectID_obrigatorio" };
  if (!noteID) return { ok: false, error: "noteID_obrigatorio" };
  const project = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [projectID]);
  if (!project) return { ok: false, error: "projeto_inexistente" };
  if (
    Number(project.excluded) === 1 ||
    (Array.isArray(config.privacy?.restrictedProjects) && config.privacy.restrictedProjects.includes(projectID))
  ) {
    return { ok: false, error: "projeto_nao_permitido" };
  }
  const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ? AND project_id = ?", [noteID, projectID]);
  if (!note) return { ok: false, error: "nota_inexistente" };
  if (note.valid !== 1 || note.archived !== 0) return { ok: false, error: "nota_invalida" };
  if (note.type !== "licao" && note.type !== "decisao" && note.type !== "restricao") {
    return { ok: false, error: "tipo_nao_permitido" };
  }
  if (note.evidence_type !== "usuario" && note.evidence_type !== "teste") {
    return { ok: false, error: "origem_nao_permitida" };
  }
  if (isSensitiveNote(note)) return { ok: false, error: "conteudo_sensivel_global" };
  const ts = now();
  store.run("UPDATE notes SET scope = 'global', status = 'confirmada', updated_at = ? WHERE id = ? AND project_id = ?", [
    ts,
    noteID,
    projectID,
  ]);
  recordLedgerEvent(store, {
    projectID,
    kind: "intermemoria.promoted",
    entityType: "note",
    entityID: noteID,
    payload: { noteID, type: note.type, scope: "global", status: "confirmada" },
  });
  try {
    invalidateStable(store, projectID);
  } catch {
    // invalidação de cache é acessória
  }
  const sync = syncAllIntermemoria(store, config);
  const updated = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [noteID])!;
  return { ok: true, note: updated, promoted: true, sync };
}
