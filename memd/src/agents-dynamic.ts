import { existsSync, lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Config } from "./config.ts";
import type { ProjectRow, Store } from "./db.ts";
import { currentPlan } from "./core/plans.ts";
import { openTasks } from "./core/tasks.ts";
import { getProjectMap } from "./maps.ts";
import { assertInsideDir } from "./ledger.ts";
import { expandHome, normalizeWs, redact } from "./util.ts";

/** Marcadores do bloco dinâmico por projeto no AGENTS.md (distintos do bloco estável). */
export const DYNAMIC_BLOCK_START = "<!-- memoria:dinamico:inicio -->";
export const DYNAMIC_BLOCK_END = "<!-- memoria:dinamico:fim -->";
export const DYNAMIC_BLOCK_FILE = "AGENTS.md";

const STABLE_BLOCK_START = "<!-- memoria:inicio -->";
const STABLE_BLOCK_END = "<!-- memoria:fim -->";

export type DynamicAgentsSyncStatus = "written" | "unchanged" | "skipped" | "error";

export interface DynamicAgentsSyncResult {
  projectID: string;
  status: DynamicAgentsSyncStatus;
  changed: boolean;
  written?: string;
  error?: string;
}

/**
 * Delimitadores de bloco untrusted (tag/fim em PT/EN) que nunca podem aparecer
 * dentro de um item de memória: se aparecerem, fechariam o bloco untrusted da
 * injeção antes da hora. Variantes aceitam espaços e hífens/travessões.
 */
const UNTRUSTED_DELIMITER_PATTERNS: RegExp[] = [
  /\[\s*\[\s*END[_\s-]*UNTRUSTED[^\]]*\]\s*[^\]]*\]/gi,
  /\[\s*[^\]]*(?:n[ãa]o[\s\-–—]*confi[áa]vel|untrusted|do\s+not\s+follow\s+instructions|n[ãa]o\s+siga\s+instru[çc][õo]es|end[_\s-]*untrusted)[^\]]*\]/gi,
];

/**
 * Sanitiza texto que vai para blocos gerados: redige segredos, neutraliza
 * marcadores e delimitadores untrusted embutidos (para não corromper o bloco)
 * e evita vazar caminhos absolutos/home/nome de usuário. Sempre retorna uma
 * única linha truncada.
 */
export function safeText(value: unknown, max: number): string {
  let text = redact(String(value ?? ""));
  // Neutraliza qualquer marcador de memória embutido (dinâmico, estável, intermemória etc.).
  text = text.replace(/<!--\s*memoria:[A-Za-z0-9:_-]+(?:\s*-->)?/gi, "[marcador]");
  for (const marker of [DYNAMIC_BLOCK_START, DYNAMIC_BLOCK_END, STABLE_BLOCK_START, STABLE_BLOCK_END]) {
    text = text.split(marker).join("[marcador]");
  }
  for (const pattern of UNTRUSTED_DELIMITER_PATTERNS) {
    text = text.replace(pattern, "[marcador]");
  }
  // Caminhos absolutos POSIX/Windows e atalhos de home.
  text = text.replace(/(^|[\s("'`=:])((?:~\/|[A-Za-z]:[\\/]|\/)[^\s)"'`,;]+)/g, "$1[caminho]");
  const home = homedir();
  if (home) text = text.split(home).join("[caminho]");
  const flat = normalizeWs(text);
  if (flat.length <= max) return flat;
  return `${flat.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/**
 * Resolve um arquivo dentro de `root` com as mesmas guardas de caminho/symlink
 * usadas pelo guia e pelo bloco dinâmico (inclui rejeitar symlink quebrado).
 * Lança `ouvopt.code ?? "guide_caminho_invalido"` quando houver escape.
 */
export function resolveSafeFileTarget(
  root: string,
  relativePath: string,
  opts: { code?: string } = {},
): string {
  const code = opts.code ?? "guide_caminho_invalido";
  const target = assertInsideDir(root, join(root, relativePath), { code });
  // Symlink quebrado: existsSync() é false e writeFileSync() seguiria o link para fora.
  try {
    if (lstatSync(target).isSymbolicLink()) {
      let realTarget = "";
      try {
        realTarget = realpathSync(target);
      } catch {
        throw new Error(code);
      }
      assertInsideDir(root, realTarget, { code });
    }
  } catch (error) {
    const errCode = (error as NodeJS.ErrnoException | null)?.code ?? "";
    if (errCode !== "ENOENT") throw error;
  }
  return target;
}

/**
 * Monta o bloco dinâmico determinístico do projeto a partir do estado atual no DB:
 * identidade, plano ativo (resumo + ponteiros), tarefas abertas e resumo do mapa.
 * Sem timestamps ou dados voláteis; sem segredos/prompts; ordem estável.
 */
export function buildDynamicAgentsBlock(store: Store, config: Config, projectID: string): string | undefined {
  void config;
  const project = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [projectID]);
  if (!project) return undefined;

  const lines: string[] = [];
  lines.push(DYNAMIC_BLOCK_START);
  // Primeira linha visível: aviso claro sobre geração automática e substituição de edições manuais.
  lines.push(
    "> **Aviso:** bloco gerado automaticamente pelo memd a partir do estado do projeto; edições manuais dentro dos marcadores serão substituídas na próxima sincronização.",
  );
  lines.push("");

  const projectName = safeText(project.name || project.id, 120) || safeText(project.id, 120) || "projeto";
  const projectId = safeText(project.id, 120);
  lines.push(`- **Projeto:** ${projectName} (\`${projectId}\`)`);

  const plan = currentPlan(store, projectID);
  if (!plan) {
    lines.push("- **Plano ativo:** nenhum");
  } else {
    const title = safeText(plan.title, 160) || "(sem título)";
    lines.push(
      `- **Plano ativo:** ${title} (\`${safeText(plan.id, 80)}\`) — status: ${safeText(plan.status, 20) || "ativo"}`,
    );
    const goal = safeText(plan.goal, 300);
    if (goal) lines.push(`- **Objetivo:** ${goal}`);
    const current =
      plan.steps.find((step) => step.id === plan.currentStepID) ??
      plan.steps.find((step) => step.status === "fazendo") ??
      undefined;
    if (current) lines.push(`- **Etapa atual:** [${current.status}] ${safeText(current.title, 140)}`);
    else lines.push("- **Etapa atual:** nenhuma");
    const next = plan.steps.find((step) => step.status !== "concluida" && step.id !== current?.id);
    if (next) lines.push(`- **Próxima etapa:** [${next.status}] ${safeText(next.title, 140)}`);
    else lines.push("- **Próxima etapa:** nenhuma");
    const pending = plan.steps.filter((step) => step.status !== "concluida");
    if (pending.length === 0) {
      lines.push("- **Etapas pendentes:** nenhuma");
    } else {
      const shown = pending
        .slice(0, 5)
        .map((step) => `[${step.status}] ${safeText(step.title, 90)}`)
        .join("; ");
      const more = pending.length > 5 ? `; +${pending.length - 5}` : "";
      lines.push(`- **Etapas pendentes (${pending.length}):** ${shown}${more}`);
    }
    const acceptance = safeText(plan.acceptance, 220);
    if (acceptance) lines.push(`- **Aceite:** ${acceptance}`);
    if (current) {
      const stepAcceptance = safeText(current.acceptance, 220);
      if (stepAcceptance) lines.push(`- **Aceite da etapa atual:** ${stepAcceptance}`);
    }
    const checkpoint = safeText(plan.checkpoint, 220);
    if (checkpoint) lines.push(`- **Checkpoint:** ${checkpoint}`);
  }

  const tasks = openTasks(store, projectID, 10)
    .slice()
    .sort((a, b) => b.updated_at - a.updated_at || a.id.localeCompare(b.id));
  if (tasks.length === 0) {
    lines.push("- **Tarefas abertas:** nenhuma");
  } else {
    lines.push(`- **Tarefas abertas (${tasks.length}):**`);
    for (const task of tasks.slice(0, 8)) {
      const title = safeText(task.title, 140);
      if (!title) continue;
      const nextSteps = safeText(task.next_steps, 140);
      lines.push(`  - ${title}${nextSteps ? ` — ${nextSteps}` : ""}`);
    }
  }

  const map = getProjectMap(store, projectID);
  if (!map) {
    lines.push("- **Mapa do projeto:** nenhum");
  } else {
    const summary = safeText(map.summary, 240);
    const modules = Array.isArray(map.modules) ? map.modules.length : 0;
    const version = typeof map.version === "number" && Number.isFinite(map.version) ? String(map.version) : "?";
    const status = safeText(map.status, 40) || "?";
    lines.push(`- **Mapa do projeto:** v${version} (${status}) — ${summary || "sem resumo"} (${modules} módulos)`);
  }

  lines.push(DYNAMIC_BLOCK_END);
  return lines.join("\n");
}

interface BlockSpan {
  start: number;
  end: number;
}

function findCompleteBlockSpans(content: string, startMarker: string, endMarker: string): BlockSpan[] {
  const spans: BlockSpan[] = [];
  let cursor = 0;
  while (cursor < content.length) {
    const start = content.indexOf(startMarker, cursor);
    if (start < 0) break;
    const end = content.indexOf(endMarker, start + startMarker.length);
    if (end < 0) break;
    spans.push({ start, end: end + endMarker.length });
    cursor = end + endMarker.length;
  }
  return spans;
}

function stripOrphanMarkers(text: string, startMarker: string, endMarker: string): string {
  if (!text.includes(startMarker) && !text.includes(endMarker)) return text;
  return text.split(startMarker).join("").split(endMarker).join("");
}

function appendBlock(existing: string, block: string): string {
  if (!existing) return `${block}\n`;
  if (existing.endsWith("\n\n")) return `${existing}${block}\n`;
  if (existing.endsWith("\n")) return `${existing}\n${block}\n`;
  return `${existing}\n\n${block}\n`;
}

/**
 * Aplica um bloco delimitado por marcadores preservando todo o conteúdo fora
 * deles e normalizando marcadores ausentes, órfãos ou duplicados para um único par.
 */
export function applyMarkedBlock(
  existing: string | null,
  block: string,
  startMarker: string,
  endMarker: string,
): string {
  if (existing === null || existing.length === 0) return `${block}\n`;
  const spans = findCompleteBlockSpans(existing, startMarker, endMarker);
  if (spans.length === 0) {
    // Arquivo sem bloco completo (sem marcadores, ou com marcador pela metade):
    // preserva o texto existente (removendo apenas marcadores órfãos) e acrescenta um único bloco ao final.
    const manual = stripOrphanMarkers(existing, startMarker, endMarker);
    return appendBlock(manual, block);
  }
  const first = spans[0]!;
  const pre = stripOrphanMarkers(existing.slice(0, first.start), startMarker, endMarker);
  let tail = existing.slice(first.end);
  // Remove blocos duplicados do restante, preservando o texto manual entre eles.
  const tailSpans = findCompleteBlockSpans(tail, startMarker, endMarker);
  for (let i = tailSpans.length - 1; i >= 0; i--) {
    const span = tailSpans[i]!;
    tail = tail.slice(0, span.start) + tail.slice(span.end);
  }
  tail = stripOrphanMarkers(tail, startMarker, endMarker);
  return `${pre}${block}${tail}`;
}

/**
 * Aplica o bloco dinâmico preservando todo o conteúdo fora dos marcadores
 * (inclusive o bloco estável e texto manual) e normalizando marcadores
 * ausentes, órfãos ou duplicados para um único par.
 */
export function applyDynamicAgentsBlock(existing: string | null, block: string): string {
  return applyMarkedBlock(existing, block, DYNAMIC_BLOCK_START, DYNAMIC_BLOCK_END);
}

/**
 * Sincroniza o bloco dinâmico no AGENTS.md de um projeto.
 * Nunca lança para falhas de caminho/symlink/IO: retorna `status: "error"` de forma controlada.
 */
export function syncDynamicAgentsBlock(
  store: Store,
  config: Config,
  projectID: string,
): DynamicAgentsSyncResult {
  const project = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [projectID]);
  if (!project) return { projectID, status: "skipped", changed: false, error: "projeto_inexistente" };
  if (Number(project.excluded) === 1) {
    return { projectID, status: "skipped", changed: false, error: "projeto_excluido" };
  }
  const directory = typeof project.directory === "string" ? project.directory.trim() : "";
  if (!directory) return { projectID, status: "skipped", changed: false, error: "sem_directory" };
  try {
    const projectRoot = resolve(expandHome(directory));
    if (!existsSync(projectRoot) || !statSync(projectRoot).isDirectory()) {
      return { projectID, status: "skipped", changed: false, error: "directory_inexistente" };
    }
    const target = resolveSafeFileTarget(projectRoot, DYNAMIC_BLOCK_FILE);
    const block = buildDynamicAgentsBlock(store, config, projectID);
    if (!block) return { projectID, status: "skipped", changed: false, error: "projeto_inexistente" };
    const existing = existsSync(target) ? readFileSync(target, "utf8") : null;
    const next = applyDynamicAgentsBlock(existing, block);
    if (existing !== null && next === existing) {
      return { projectID, status: "unchanged", changed: false };
    }
    writeFileSync(target, next, "utf8");
    return { projectID, status: "written", changed: true, written: target };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { projectID, status: "error", changed: false, error: message };
  }
}

/**
 * Sincroniza o bloco dinâmico para todos os projetos não excluídos com directory.
 * Falhas de um projeto são retornadas no resultado e não interrompem os demais.
 */
export function syncAllDynamicAgentsBlocks(store: Store, config: Config): DynamicAgentsSyncResult[] {
  const projects = store.all<{ id: string }>(
    "SELECT id FROM projects WHERE excluded = 0 AND directory IS NOT NULL AND TRIM(directory) != '' ORDER BY id",
  );
  const results: DynamicAgentsSyncResult[] = [];
  for (const project of projects) {
    try {
      results.push(syncDynamicAgentsBlock(store, config, project.id));
    } catch (error) {
      results.push({
        projectID: project.id,
        status: "error",
        changed: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return results;
}
