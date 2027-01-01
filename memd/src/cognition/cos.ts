/**
 * COS (Cognitive Operating System) — missões, workspace derivado, endereçamento UCA,
 * catálogo de serviços e contrato de cognição.
 * Nenhuma tabela nova: tudo é derivado de projects/sessions/project_workspaces/plans/cognitive_*.
 */
import type { Store } from "../db.ts";
import type { ChecklistItem } from "../../../shared/uao.ts";
import { getProject, getSession, ensureSession, assertSessionProject } from "../core/projects.ts";
import { getPlan } from "../core/plans.ts";
import { now, randomId } from "../util.ts";
import {
  CognitionError,
  DEFAULT_MAX_APPLICATIONS,
  DEFAULT_MAX_CYCLES,
  type CognitiveCriterion,
  type CognitiveLeaseRow,
  type CognitiveMissionRow,
} from "./types.ts";
import {
  acquireCognitiveLease,
  createCognitiveMission,
  getCognitiveLease,
  requireCognitiveMission,
} from "./kernel.ts";
import { missionToView, type CognitiveMissionView } from "./uao-adapter.ts";

// ---------------------------------------------------------------------------
// Helpers de validação
// ---------------------------------------------------------------------------

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new CognitionError("entrada_invalida", `${field} é obrigatório`, { field });
  }
  return value.trim();
}

function optionalTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

// ---------------------------------------------------------------------------
// Missões
// ---------------------------------------------------------------------------

export interface CreateMissionInput {
  projectID?: unknown;
  sessionID?: unknown;
  role?: unknown;
  problem?: unknown;
  agentId?: unknown;
  planID?: unknown;
  criteria?: unknown;
  checklist?: unknown;
  focus?: unknown;
  budget?: unknown;
  workspaceID?: unknown;
}

function normalizeCriteriaInput(raw: unknown): CognitiveCriterion[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new CognitionError("entrada_invalida", "criteria deve ser array", { field: "criteria" });
  }
  const out: CognitiveCriterion[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) {
      throw new CognitionError("entrada_invalida", "item de criteria deve ser objeto", { field: "criteria" });
    }
    const record = item as Record<string, unknown>;
    const id = requireNonEmptyString(record.id, "criteria.id");
    const condition = typeof record.condition === "string" ? record.condition : "";
    const mandatory = record.mandatory === undefined ? true : Boolean(record.mandatory);
    const status =
      typeof record.status === "string" && ["OPEN", "PASS", "BLOCKED", "FAIL"].includes(record.status)
        ? (record.status as CognitiveCriterion["status"])
        : "OPEN";
    const evidenceRefs = Array.isArray(record.evidenceRefs)
      ? record.evidenceRefs.filter((ref): ref is string => typeof ref === "string")
      : [];
    out.push({ id, condition, mandatory, status, evidenceRefs });
  }
  return out;
}

function normalizeChecklistInput(raw: unknown): ChecklistItem[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new CognitionError("entrada_invalida", "checklist deve ser array", { field: "checklist" });
  }
  const out: ChecklistItem[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) {
      throw new CognitionError("entrada_invalida", "item de checklist deve ser objeto", { field: "checklist" });
    }
    const record = item as Record<string, unknown>;
    const id = requireNonEmptyString(record.id, "checklist.id");
    const description =
      typeof record.description === "string"
        ? record.description
        : typeof record.title === "string"
          ? record.title
          : "";
    const status =
      typeof record.status === "string" && ["TODO", "DOING", "DONE", "BLOCKED"].includes(record.status)
        ? (record.status as ChecklistItem["status"])
        : "TODO";
    out.push({ id, description, status });
  }
  return out;
}

function normalizeBudgetInput(raw: unknown): { maxCycles: number; maxApplications: number } {
  const defaults = { maxCycles: DEFAULT_MAX_CYCLES, maxApplications: DEFAULT_MAX_APPLICATIONS };
  if (raw === undefined || raw === null) return defaults;
  if (typeof raw !== "object") {
    throw new CognitionError("entrada_invalida", "budget deve ser objeto", { field: "budget" });
  }
  const record = raw as Record<string, unknown>;
  const validate = (value: unknown, field: string, ceiling: number): number => {
    if (value === undefined || value === null) return ceiling;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > ceiling) {
      throw new CognitionError("entrada_invalida", `budget.${field} deve ser inteiro entre 1 e ${ceiling}`, {
        field: `budget.${field}`,
        min: 1,
        max: ceiling,
      });
    }
    return value;
  };
  return {
    maxCycles: validate(record.maxCycles, "maxCycles", defaults.maxCycles),
    maxApplications: validate(record.maxApplications, "maxApplications", defaults.maxApplications),
  };
}

export function createMission(store: Store, input: CreateMissionInput): CognitiveMissionView {
  const projectID = requireNonEmptyString(input.projectID, "projectID");
  const sessionID = requireNonEmptyString(input.sessionID, "sessionID");
  const role = requireNonEmptyString(input.role, "role");
  const problem = requireNonEmptyString(input.problem, "problem");

  // Fronteira sessão/projeto: sessão existente de outro projeto é rejeitada.
  try {
    assertSessionProject(store, sessionID, projectID);
  } catch {
    throw new CognitionError("entrada_invalida", "session_projeto_divergente", {
      field: "sessionID",
      projectID,
    });
  }

  const planID = optionalTrimmed(input.planID) ?? null;
  if (planID !== null && !getPlan(store, projectID, planID)) {
    throw new CognitionError("plano_inexistente", `plano não encontrado: ${planID}`, { projectID, planID });
  }

  let session = getSession(store, sessionID);
  if (!session) {
    const project = getProject(store, projectID);
    if (project) {
      session = ensureSession(store, { sessionID, projectID, directory: project.directory });
    }
  }
  const explicitWorkspace = optionalTrimmed(input.workspaceID);
  const workspaceID = explicitWorkspace ?? (session?.workspace_id ? session.workspace_id : `ws_${projectID}`);
  const agentID = optionalTrimmed(input.agentId) ?? randomId("agent");

  const criteria = normalizeCriteriaInput(input.criteria);
  const checklist = normalizeChecklistInput(input.checklist);
  const focus = input.focus === undefined || input.focus === null ? undefined : input.focus;
  const budget = normalizeBudgetInput(input.budget);

  const mission = createCognitiveMission(store, {
    projectID,
    sessionID,
    workspaceID,
    agentID,
    role,
    problem,
    planID,
    criteria,
    checklist,
    focus,
    maxCycles: budget.maxCycles,
    maxApplications: budget.maxApplications,
  });
  return missionToView(store, mission);
}

export function listCognitiveMissions(store: Store, projectID: string): CognitiveMissionView[] {
  const project = requireNonEmptyString(projectID, "projectID");
  const rows = store.all<CognitiveMissionRow>(
    "SELECT * FROM cognitive_missions WHERE project_id = ? ORDER BY updated_at DESC, created_at DESC LIMIT 100",
    [project],
  );
  return rows.map((row) => missionToView(store, row));
}

export function getCognitiveMissionView(
  store: Store,
  missionID: string,
  projectID?: string,
): CognitiveMissionView {
  const id = requireNonEmptyString(missionID, "missionID");
  const mission = requireCognitiveMission(store, id);
  if (projectID !== undefined) {
    const project = requireNonEmptyString(projectID, "projectID");
    if (mission.project_id !== project) {
      throw new CognitionError("missao_nao_encontrada", `missão não encontrada no projeto: ${id}`, {
        missionID: id,
        projectID: project,
      });
    }
  }
  return missionToView(store, mission);
}

// ---------------------------------------------------------------------------
// Lease helper (usado pelas rotas cognitivas)
// ---------------------------------------------------------------------------

export interface EnsureMissionLeaseInput {
  projectID: string;
  missionID: string;
  sessionID: string;
  /** true: renova sempre (rota explícita /v1/cognition/lease). */
  renew?: boolean;
  ttlMs?: number;
}

export function ensureMissionLease(store: Store, input: EnsureMissionLeaseInput): CognitiveLeaseRow {
  const projectID = requireNonEmptyString(input.projectID, "projectID");
  const missionID = requireNonEmptyString(input.missionID, "missionID");
  const sessionID = requireNonEmptyString(input.sessionID, "sessionID");
  const mission = requireCognitiveMission(store, missionID);
  if (mission.project_id !== projectID) {
    throw new CognitionError("missao_nao_encontrada", `missão não encontrada no projeto: ${missionID}`, {
      missionID,
      projectID,
    });
  }
  if (mission.state === "HALTED") {
    throw new CognitionError("mission_halted", `missão já encerrada (HALTED): ${missionID}`, {
      missionID,
      haltOutcome: mission.halt_outcome,
    });
  }
  if (!input.renew) {
    const existing = getCognitiveLease(store, missionID);
    if (
      existing &&
      existing.project_id === mission.project_id &&
      existing.owner_session_id === sessionID &&
      existing.expires_at > now()
    ) {
      return existing;
    }
  }
  const acquired = acquireCognitiveLease(store, {
    projectID: mission.project_id,
    resourceID: missionID,
    sessionID,
    ttlMs: input.ttlMs,
  });
  if (!acquired.ok) {
    throw new CognitionError("lease_fenced", `lease da missão pertence a outra sessão: ${missionID}`, {
      missionID,
      resourceID: missionID,
      holder: {
        sessionID: acquired.holder.owner_session_id,
        projectID: acquired.holder.project_id,
        fencingToken: acquired.holder.fencing_token,
        expiresAt: acquired.holder.expires_at,
      },
    });
  }
  return acquired.lease;
}

// ---------------------------------------------------------------------------
// Workspace derivado (read-only)
// ---------------------------------------------------------------------------

export interface CosWorkspaceView {
  ok: true;
  projectID: string;
  workspaceID: string;
  source: "project_workspaces" | "session" | "derived";
  directory: string;
  workspace: { id: string; projectID: string; directory: string; remote: string } | null;
  project: { id: string; directory: string; remote: string };
  sessions: string[];
  plans: string[];
  missions: string[];
}

export function resolveCosWorkspace(
  store: Store,
  projectID: string,
  workspaceID?: string,
): CosWorkspaceView | undefined {
  if (typeof projectID !== "string" || projectID.trim().length === 0) return undefined;
  const project = getProject(store, projectID);
  if (!project) return undefined;

  const sessions = store.all<{ id: string; workspace_id: string | null }>(
    "SELECT id, workspace_id FROM sessions WHERE project_id = ? ORDER BY created_at ASC",
    [projectID],
  );
  const plans = store
    .all<{ id: string }>("SELECT id FROM plans WHERE project_id = ? ORDER BY created_at ASC", [projectID])
    .map((row) => row.id);
  const missions = store
    .all<{ id: string }>("SELECT id FROM cognitive_missions WHERE project_id = ? ORDER BY created_at ASC", [projectID])
    .map((row) => row.id);

  let workspaceRow:
    | { id: string; project_id: string; directory: string; remote: string }
    | undefined;
  let source: CosWorkspaceView["source"];
  let resolvedID: string;

  const requested = optionalTrimmed(workspaceID);
  if (requested) {
    workspaceRow = store.get(
      "SELECT id, project_id, directory, remote FROM project_workspaces WHERE id = ? AND project_id = ?",
      [requested, projectID],
    );
    if (workspaceRow) {
      source = "project_workspaces";
      resolvedID = workspaceRow.id;
    } else {
      const sessionMatch = sessions.find((session) => session.workspace_id === requested);
      if (sessionMatch) {
        source = "session";
        resolvedID = requested;
        workspaceRow = store.get(
          "SELECT id, project_id, directory, remote FROM project_workspaces WHERE id = ? AND project_id = ?",
          [requested, projectID],
        );
      } else if (requested === `ws_${projectID}`) {
        source = "derived";
        resolvedID = requested;
      } else {
        return undefined;
      }
    }
  } else {
    workspaceRow = store.get(
      "SELECT id, project_id, directory, remote FROM project_workspaces WHERE project_id = ? ORDER BY updated_at DESC, created_at DESC LIMIT 1",
      [projectID],
    );
    if (workspaceRow) {
      source = "project_workspaces";
      resolvedID = workspaceRow.id;
    } else {
      const sessionWorkspace = sessions.find(
        (session) => typeof session.workspace_id === "string" && session.workspace_id.length > 0,
      );
      if (sessionWorkspace?.workspace_id) {
        source = "session";
        resolvedID = sessionWorkspace.workspace_id;
      } else {
        source = "derived";
        resolvedID = `ws_${projectID}`;
      }
    }
  }

  const directory = workspaceRow?.directory ?? project.directory;
  return {
    ok: true,
    projectID,
    workspaceID: resolvedID,
    source,
    directory,
    workspace: workspaceRow
      ? {
          id: workspaceRow.id,
          projectID: workspaceRow.project_id,
          directory: workspaceRow.directory,
          remote: workspaceRow.remote,
        }
      : null,
    project: { id: project.id, directory: project.directory, remote: project.remote },
    sessions: sessions
      .filter((session) => !session.workspace_id || session.workspace_id === resolvedID)
      .map((session) => session.id),
    plans,
    missions,
  };
}

// ---------------------------------------------------------------------------
// Resolução UCA (cos://<projectID>/mission/<missionID>[/focus|/workspace|/task/<taskID>])
// ---------------------------------------------------------------------------

export type UcaErrorCode = "uca_invalido" | "uca_nao_encontrado" | "uca_tipo_nao_suportado";

export type UcaResolution =
  | {
      ok: false;
      error: UcaErrorCode;
      message: string;
    }
  | {
      ok: true;
      kind: "mission";
      projectID: string;
      ref: string;
      missionID: string;
      address: string;
      mission: CognitiveMissionView;
    }
  | {
      ok: true;
      kind: "focus";
      projectID: string;
      ref: string;
      missionID: string;
      address: string;
      mission: CognitiveMissionView;
      focus: Record<string, unknown>;
    }
  | {
      ok: true;
      kind: "workspace";
      projectID: string;
      ref: string;
      missionID: string;
      address: string;
      mission: CognitiveMissionView;
      workspace: CosWorkspaceView;
    }
  | {
      ok: true;
      kind: "task";
      projectID: string;
      ref: string;
      missionID: string;
      taskID: string;
      address: string;
      mission: CognitiveMissionView;
      task: Record<string, unknown>;
    };

function invalidUca(message: string): UcaResolution {
  return { ok: false, error: "uca_invalido", message };
}

export function resolveUcaAddress(store: Store, address: unknown): UcaResolution {
  if (typeof address !== "string") return invalidUca("address deve ser string");
  const raw = address.trim();
  if (raw.length === 0) return invalidUca("address vazio");
  if (!raw.startsWith("cos://")) return invalidUca("esquema UCA inválido (esperado cos://)");
  if (raw.includes("..") || /%2e/i.test(raw) || raw.includes("\\")) {
    return invalidUca("endereço UCA contém segmento proibido");
  }
  if (raw.includes("?") || raw.includes("#")) return invalidUca("endereço UCA não aceita query/fragmento");

  const rest = raw.slice("cos://".length);
  const slashIndex = rest.indexOf("/");
  if (slashIndex <= 0) return invalidUca("host/path vazio ou malformado");
  const hostRaw = rest.slice(0, slashIndex);
  const pathRaw = rest.slice(slashIndex + 1);
  if (!hostRaw || !pathRaw) return invalidUca("host/path vazio");
  if (hostRaw.includes("@") || hostRaw.includes(":")) return invalidUca("host UCA inválido");

  let projectID: string;
  try {
    projectID = decodeURIComponent(hostRaw);
  } catch {
    return invalidUca("host UCA malformado");
  }
  if (!projectID || /\s/.test(projectID)) return invalidUca("projectID inválido");

  const rawSegments = pathRaw.split("/");
  if (rawSegments.some((segment) => segment.length === 0)) return invalidUca("path UCA vazio");
  const segments: string[] = [];
  for (const rawSegment of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      return invalidUca("segmento UCA malformado");
    }
    if (!decoded || decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
      return invalidUca("segmento UCA proibido");
    }
    segments.push(decoded);
  }

  const type = segments[0];
  if (type !== "mission") {
    return { ok: false, error: "uca_tipo_nao_suportado", message: `tipo UCA não suportado: ${type}` };
  }
  if (segments.length < 2) return invalidUca("missionID ausente no endereço UCA");
  const missionID = segments[1]!;

  if (!getProject(store, projectID)) {
    return { ok: false, error: "uca_nao_encontrado", message: `projeto não encontrado: ${projectID}` };
  }
  const mission = store.get<CognitiveMissionRow>(
    "SELECT * FROM cognitive_missions WHERE id = ? AND project_id = ?",
    [missionID, projectID],
  );
  if (!mission) {
    return { ok: false, error: "uca_nao_encontrado", message: `missão não encontrada: ${missionID}` };
  }
  const view = missionToView(store, mission);

  if (segments.length === 2) {
    return {
      ok: true,
      kind: "mission",
      projectID,
      ref: missionID,
      missionID,
      address: raw,
      mission: view,
    };
  }
  if (segments.length === 3) {
    const suffix = segments[2];
    if (suffix === "focus") {
      return {
        ok: true,
        kind: "focus",
        projectID,
        ref: missionID,
        missionID,
        address: raw,
        mission: view,
        focus: view.focus,
      };
    }
    if (suffix === "workspace") {
      const workspace = resolveCosWorkspace(store, projectID, mission.workspace_id ?? undefined);
      if (!workspace) {
        return { ok: false, error: "uca_nao_encontrado", message: "workspace da missão não encontrado" };
      }
      return {
        ok: true,
        kind: "workspace",
        projectID,
        ref: missionID,
        missionID,
        address: raw,
        mission: view,
        workspace,
      };
    }
    if (suffix === "task") return invalidUca("taskID ausente no endereço UCA");
    return { ok: false, error: "uca_tipo_nao_suportado", message: `sufixo UCA não suportado: ${suffix}` };
  }
  if (segments.length === 4 && segments[2] === "task") {
    const taskID = segments[3]!;
    let task: Record<string, unknown> | undefined;
    if (mission.plan_id) {
      const step = store.get<{
        id: string;
        plan_id: string;
        project_id: string;
        position: number;
        title: string;
        description: string;
        status: string;
      }>(
        "SELECT id, plan_id, project_id, position, title, description, status FROM plan_steps WHERE id = ? AND plan_id = ? AND project_id = ?",
        [taskID, mission.plan_id, projectID],
      );
      if (step) {
        task = {
          id: step.id,
          kind: "plan_step",
          planID: step.plan_id,
          projectID: step.project_id,
          position: step.position,
          title: step.title,
          description: step.description,
          status: step.status,
        };
      }
    }
    if (!task) {
      const row = store.get<{
        id: string;
        project_id: string;
        title: string;
        state: string;
        next_steps: string | null;
        detail: string | null;
        source: string;
      }>("SELECT id, project_id, title, state, next_steps, detail, source FROM tasks WHERE id = ? AND project_id = ?", [
        taskID,
        projectID,
      ]);
      if (row) {
        task = {
          id: row.id,
          kind: "task",
          projectID: row.project_id,
          title: row.title,
          state: row.state,
          nextSteps: row.next_steps,
          detail: row.detail,
          source: row.source,
        };
      }
    }
    if (!task) {
      return { ok: false, error: "uca_nao_encontrado", message: `task não encontrada: ${taskID}` };
    }
    return {
      ok: true,
      kind: "task",
      projectID,
      ref: taskID,
      missionID,
      taskID,
      address: raw,
      mission: view,
      task,
    };
  }
  return { ok: false, error: "uca_tipo_nao_suportado", message: "formato UCA não suportado" };
}

// ---------------------------------------------------------------------------
// Serviços COS + contrato de cognição
// ---------------------------------------------------------------------------

export interface CosService {
  name: string;
  state: "available" | "partial";
  description: string;
  routes: string[];
  tools: string[];
}

export const COS_SERVICES: readonly CosService[] = [
  {
    name: "mission",
    state: "available",
    description: "CRUD de missões cognitivas, estado oficial e HALT terminal.",
    routes: [
      "GET /v1/cognition/missions",
      "GET /v1/cognition/state",
      "POST /v1/cognition/mission",
      "POST /v1/cognition/resume",
      "POST /v1/cognition/halt",
    ],
    tools: ["cos.createMission", "cos.getCognitiveMissionView", "kernel.haltCognitiveMission"],
  },
  {
    name: "memory",
    state: "partial",
    description: "Leitura/escrita explícita de notas; candidatos UAO não confirmam notas automaticamente.",
    routes: ["GET /v1/notes", "POST /v1/remember", "POST /v1/search"],
    tools: ["core/notes.saveExplicit", "core/search.searchNotes"],
  },
  {
    name: "knowledge",
    state: "available",
    description: "Conhecimento recuperado/anotado em knowledge_json (nunca autoridade).",
    routes: ["GET /v1/cognition/state", "POST /v1/cognition/apply"],
    tools: ["uao-adapter.parseKnowledge"],
  },
  {
    name: "focus",
    state: "available",
    description: "Foco atual, racional e próxima ação propostos por envelope UAO.",
    routes: ["GET /v1/focus/state", "GET /v1/cognition/uca"],
    tools: ["core/attention.getAttentionState", "uao-adapter.missionToOfficialState"],
  },
  {
    name: "context",
    state: "available",
    description: "Injeção de contexto e estado de trabalho por projeto/sessão.",
    routes: ["POST /v1/inject", "GET /v1/agent/context"],
    tools: ["core/inject.inject", "agents.agentContext"],
  },
  {
    name: "resource",
    state: "available",
    description: "Lease exclusivo de missão com fencing token.",
    routes: ["POST /v1/cognition/lease", "POST /v1/cognition/release"],
    tools: ["kernel.acquireCognitiveLease", "kernel.verifyCognitiveLease", "kernel.releaseCognitiveLease"],
  },
  {
    name: "budget",
    state: "available",
    description: "Orçamento de ciclos e aplicações por missão.",
    routes: ["GET /v1/cognition/state", "POST /v1/cognition/apply"],
    tools: ["kernel.getCognitiveBudget", "kernel.consumeCognitiveBudget"],
  },
  {
    name: "event",
    state: "available",
    description: "Log append-only de eventos cognitivos com hash chain.",
    routes: ["GET /v1/cognition/events"],
    tools: ["events.appendCognitiveEvent", "events.listCognitiveEvents", "events.verifyCognitiveEventChain"],
  },
  {
    name: "recovery",
    state: "available",
    description: "Checkpoints de missão e retomada idempotente.",
    routes: ["POST /v1/cognition/checkpoint", "POST /v1/cognition/resume"],
    tools: ["kernel.createCognitiveCheckpoint", "kernel.getCognitiveCheckpoint"],
  },
  {
    name: "monitoring",
    state: "partial",
    description: "Estado da missão, orçamento e contrato; métricas dedicadas virão em etapas futuras.",
    routes: ["GET /v1/status", "GET /v1/cognition/state"],
    tools: ["cos.buildCognitionContract"],
  },
  {
    name: "governance",
    state: "partial",
    description: "Permissões memory:write, HALT terminal e validação UAO.",
    routes: ["GET /v1/cognition/contract", "POST /v1/cognition/halt", "POST /v1/cognition/apply"],
    tools: ["cos.buildCognitionContract", "shared/uao.validateUao"],
  },
  {
    name: "coordination",
    state: "available",
    description:
      "Coordenação multi-agente determinística guiada pelo UPS: agentes, tarefas, mensagens/handoffs, claim/advance, verificação independente e HALT terminal.",
    routes: [
      "GET /v1/cognition/coordination",
      "GET /v1/cognition/ups",
      "POST /v1/cognition/coordination",
      "POST /v1/cognition/coordination/agent",
      "POST /v1/cognition/coordination/task",
      "POST /v1/cognition/coordination/claim",
      "POST /v1/cognition/coordination/release",
      "POST /v1/cognition/coordination/message",
      "POST /v1/cognition/coordination/advance",
      "POST /v1/cognition/coordination/verify",
      "POST /v1/cognition/coordination/halt",
      "POST /v1/cognition/coordination/resume",
    ],
    tools: ["coordination", "coordination.core", "ups.composeUpsForMission"],
  },
];

export function buildCognitionContract(): {
  contractVersion: "1.0";
  protocol: string[];
  operations: string[];
  events: string[];
  permissions: string[];
  services: readonly CosService[];
  guarantees: string[];
  outOfScope: string[];
} {
  return {
    contractVersion: "1.0",
    protocol: ["UCE.OBSERVE", "UCE.FOCUS", "UCE.PROCESS", "UCE.EVALUATE", "UCE.ADAPT", "UCE.DECIDE", "UCE.APPLY"],
    operations: [
      "mission.create",
      "mission.list",
      "mission.state",
      "uao.apply",
      "checkpoint.create",
      "mission.resume",
      "mission.halt",
      "lease.acquire",
      "lease.release",
      "cycle.run",
      "coordination.create",
      "coordination.agent",
      "coordination.task",
      "coordination.claim",
      "coordination.release",
      "coordination.message",
      "coordination.advance",
      "coordination.verify",
      "coordination.halt",
      "coordination.resume",
      "ups.compose",
    ],
    events: [
      "KERNEL.MISSION.CREATED",
      "KERNEL.LEASE.ACQUIRED",
      "KERNEL.LEASE.RELEASED",
      "KERNEL.BUDGET.EXHAUSTED",
      "KERNEL.CHECKPOINT",
      "KERNEL.HALT",
      "UCE.APPLY",
      "UCE.MEMORY.CANDIDATE",
      "UCE.RESUME",
      "COORD.CREATED",
      "COORD.AGENT.REGISTERED",
      "COORD.TASK.ADDED",
      "COORD.TASK.UPDATED",
      "COORD.CLAIMED",
      "COORD.RELEASED",
      "COORD.SUBMITTED",
      "COORD.MESSAGE.SENT",
      "COORD.MESSAGE.CONSUMED",
      "COORD.LEASE.EXPIRED",
      "COORD.STALLED",
      "COORD.DEADLOCK",
      "COORD.ADVANCED",
      "COORD.REJECTED",
      "COORD.UNVERIFIED",
      "COORD.VERIFIED",
      "COORD.ACCEPTED",
      "COORD.HALTED",
      "COORD.RESUMED",
    ],
    permissions: ["memory:write"],
    services: COS_SERVICES,
    guarantees: [
      "state_version é monotônico e verificado em cada apply",
      "apply de envelope UAO é idempotente por (mission_id, operation_id)",
      "candidatos de memória são persistidos apenas em knowledge_json e nunca confirmam notes",
      "HALT é terminal e SUCCESS exige critérios obrigatórios PASS com evidência",
    ],
    outOfScope: [
      "execução de ferramentas ou agentes externos",
      "confirmação automática de notas na memória principal",
      "artefatos e endereços UCA além de mission/focus/workspace/task",
    ],
  };
}
