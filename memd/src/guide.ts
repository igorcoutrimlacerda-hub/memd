import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Config } from "./config.ts";
import type { NoteRow, ProjectRow, Store } from "./db.ts";
import { assertInsideDir } from "./ledger.ts";
import { expandHome, now, sha1 } from "./util.ts";
import { segmentEpisodes } from "./core/episodes.ts";
import { buildStableBlock } from "./core/inject.ts";
import { mergeDuplicateNotes, recalcImportance } from "./core/notes.ts";
import { openTasks } from "./core/tasks.ts";
import { recordLedgerEvent } from "./ledger-events.ts";
import { maybeScheduleMapRefresh } from "./maps.ts";
import { maybeEnqueueAliasJob } from "./semantic.ts";
import { maybeEnqueueSpecializationScan } from "./core/specializations.ts";
import { maybeScheduleSnapshotRefresh } from "./snapshot-scheduler.ts";
import {
  syncDynamicAgentsBlock,
  type DynamicAgentsSyncResult,
} from "./agents-dynamic.ts";
import {
  syncAllIntermemoria,
  syncIntermemoriaGlobal,
  syncIntermemoriaProject,
  type IntermemoriaSyncResult,
} from "./intermemoria.ts";

export {
  INTERMEMORIA_BLOCK_END,
  INTERMEMORIA_BLOCK_START,
  INTERMEMORIA_FILE,
  INTERMEMORIA_LIMITS,
  INTERMEMORIA_MAX_CHARS,
  buildIntermemoriaBlock,
  collectIntermemoria,
  intermemoriaInjectionLines,
  promoteIntermemoriaLesson,
  renderIntermemoriaBlock,
  syncAllIntermemoria,
  syncIntermemoriaGlobal,
  syncIntermemoriaProject,
  type IntermemoriaData,
  type IntermemoriaNoteEntry,
  type IntermemoriaSpecializationEntry,
  type IntermemoriaStrategyEntry,
  type IntermemoriaSyncResult,
  type IntermemoriaSyncStatus,
  type PromoteIntermemoriaInput,
  type PromoteIntermemoriaResult,
} from "./intermemoria.ts";

export {
  DYNAMIC_BLOCK_END,
  DYNAMIC_BLOCK_FILE,
  DYNAMIC_BLOCK_START,
  applyDynamicAgentsBlock,
  buildDynamicAgentsBlock,
  syncAllDynamicAgentsBlocks,
  syncDynamicAgentsBlock,
  type DynamicAgentsSyncResult,
  type DynamicAgentsSyncStatus,
} from "./agents-dynamic.ts";

const START = "<!-- memoria:inicio -->";
const END = "<!-- memoria:fim -->";

export interface GuideResult {
  text: string;
  written?: string;
  dynamic?: DynamicAgentsSyncResult;
  intermemoria?: IntermemoriaSyncResult[];
}

/** Sincroniza o bloco dinâmico sem deixar falhas (ex.: symlink/IO) escaparem do guia. */
function syncDynamicSafe(store: Store, config: Config, projectID: string): DynamicAgentsSyncResult {
  try {
    return syncDynamicAgentsBlock(store, config, projectID);
  } catch (error) {
    return {
      projectID,
      status: "error",
      changed: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Sincroniza global + todos os espelhos (usado em generateGuide/sleep) sem derrubar o fluxo. */
function syncIntermemoriaAllSafe(store: Store, config: Config): IntermemoriaSyncResult[] {
  try {
    return syncAllIntermemoria(store, config);
  } catch (error) {
    return [
      {
        projectID: "global",
        scope: "global",
        status: "error",
        changed: false,
        error: error instanceof Error ? error.message : String(error),
      },
    ];
  }
}

export function generateGuide(store: Store, config: Config, projectID: string): GuideResult {
  const project = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [projectID]);
  if (!project) return { text: "" };
  const notes = store.all<NoteRow>(
    "SELECT * FROM notes WHERE project_id = ? AND valid = 1 AND status = 'confirmada' ORDER BY type, importance DESC LIMIT 120",
    [projectID],
  );
  const tasks = openTasks(store, projectID, 10);
  const lines: string[] = [];
  lines.push(`# ${project.name || "Projeto"} — guia de memória`, "");
  lines.push("Gerado pelo memd. Mantenha edições manuais fora dos marcadores.", "");
  const groups: Record<string, NoteRow[]> = {};
  for (const note of notes) (groups[note.type] ??= []).push(note);
  const titles: Record<string, string> = {
    comando: "Comandos",
    decisao: "Decisões",
    preferencia: "Preferências",
    restricao: "Restrições",
    fato: "Fatos do projeto",
    licao: "Lições",
  };
  for (const type of ["comando", "decisao", "preferencia", "restricao", "fato", "licao"]) {
    const items = groups[type];
    if (!items?.length) continue;
    lines.push(`## ${titles[type] ?? type}`, "");
    for (const note of items) lines.push(`- ${note.statement}`);
    lines.push("");
  }
  if (tasks.length) {
    lines.push("## Tarefas abertas", "");
    for (const task of tasks) lines.push(`- ${task.title}${task.next_steps ? ` — ${task.next_steps}` : ""}`);
    lines.push("");
  }
  lines.push("## Contexto fixo (resumo)", "", buildStableBlock(store, project, config), "");
  const text = lines.join("\n");
  store.run("UPDATE projects SET guide_text = ?, guide_hash = ?, guide_updated_at = ? WHERE id = ?", [
    text,
    sha1(text),
    now(),
    projectID,
  ]);

  if (config.guide.mode !== "file") {
    // O bloco estável continua governado por guide.mode; o bloco dinâmico é sempre atualizado.
    return {
      text,
      dynamic: syncDynamicSafe(store, config, projectID),
      intermemoria: syncIntermemoriaAllSafe(store, config),
    };
  }
  if (!project.directory) throw new Error("guide_caminho_invalido");
  const projectRoot = resolve(expandHome(project.directory));
  const target = assertInsideDir(projectRoot, join(projectRoot, "AGENTS.md"), {
    code: "guide_caminho_invalido",
  });
  const block = `${START}\n${text}\n${END}\n`;
  try {
    if (existsSync(target)) {
      const existing = readFileSync(target, "utf8");
      if (!existing.includes(START) || !existing.includes(END)) {
        const fallback = assertInsideDir(projectRoot, join(projectRoot, ".memd", "AGENTS.md"), {
          code: "guide_caminho_invalido",
        });
        mkdirSync(dirname(fallback), { recursive: true });
        writeFileSync(fallback, block);
        return {
          text,
          written: fallback,
          dynamic: syncDynamicSafe(store, config, projectID),
          intermemoria: syncIntermemoriaAllSafe(store, config),
        };
      }
      const next = existing.replace(new RegExp(`${START}[\\s\\S]*?${END}`), `${START}\n${text}\n${END}`);
      writeFileSync(target, next);
      return {
        text,
        written: target,
        dynamic: syncDynamicSafe(store, config, projectID),
        intermemoria: syncIntermemoriaAllSafe(store, config),
      };
    }
    writeFileSync(target, block);
    return {
      text,
      written: target,
      dynamic: syncDynamicSafe(store, config, projectID),
      intermemoria: syncIntermemoriaAllSafe(store, config),
    };
  } catch (error) {
    if (error instanceof Error && error.message === "guide_caminho_invalido") throw error;
    return {
      text,
      dynamic: syncDynamicSafe(store, config, projectID),
      intermemoria: syncIntermemoriaAllSafe(store, config),
    };
  }
}

export function sleepProject(
  store: Store,
  config: Config,
  projectID: string,
): {
  episodes: number;
  merged: number;
  guide: string;
  queuedEpisodes: number;
  intermemoria?: IntermemoriaSyncResult[];
} {
  const episodes = segmentEpisodes(store, projectID, config.sleep.maxSlotsPerRun);
  const merged = mergeDuplicateNotes(store, projectID);
  for (const note of store.all<NoteRow>("SELECT * FROM notes WHERE project_id = ? AND valid = 1", [projectID])) {
    recalcImportance(store, note);
  }
  const pending = store.all<{ id: string }>(
    "SELECT id FROM episodes WHERE project_id = ? AND state != 'consolidado' ORDER BY started_at LIMIT 10",
    [projectID],
  );
  for (const episode of pending) {
    store.enqueue({ kind: "extract_episode", projectID, payload: { episodeID: episode.id }, runAfter: now() + 500 });
  }
  let guideWritten: string | undefined;
  let intermemoria: IntermemoriaSyncResult[] | undefined;
  try {
    const guideResult = generateGuide(store, config, projectID);
    guideWritten = guideResult.written;
    intermemoria = guideResult.intermemoria;
  } catch {
    // Falha do guia estável (ex.: AGENTS.md symlinkado) não deve derrubar o sleep.
  }
  // O bloco dinâmico é sincronizado de forma controlada mesmo se o guia estável falhou.
  syncDynamicSafe(store, config, projectID);
  // generateGuide já sincroniza a intermemória; só repete se o guia falhou antes de sincronizar.
  if (!intermemoria) intermemoria = syncIntermemoriaAllSafe(store, config);
  // Aliases are generated in batches during consolidation/manual reindex, not after every turn.
  maybeEnqueueAliasJob(store, config, projectID);
  maybeScheduleMapRefresh(store, config, projectID);
  maybeEnqueueSpecializationScan(store, projectID);
  maybeScheduleSnapshotRefresh(store, projectID, config, 500);
  store.metaSet("last_sleep", String(now()));
  recordLedgerEvent(store, {
    projectID,
    kind: "sleep.completed",
    entityType: "project",
    entityID: projectID,
    payload: { episodes, merged, queuedEpisodes: pending.length },
  });
  return {
    episodes,
    merged,
    guide: guideWritten ?? "memória interna",
    queuedEpisodes: pending.length,
    intermemoria,
  };
}
