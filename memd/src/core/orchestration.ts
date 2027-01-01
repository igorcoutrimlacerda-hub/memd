import { execFileSync } from "node:child_process";
import type { ProjectRow, Store } from "../db.ts";
import { recordLedgerEvent } from "../ledger-events.ts";
import { clip, now, randomId, redact, worktreeFingerprint } from "../util.ts";
import { resolveWorkspace } from "./projects.ts";
import {
  evaluateCriteria,
  evidenceResultFailure,
  hasPositiveSuccessSignal,
  isVerificationCommandText,
  loadEvidenceRows,
  normalizeCommandText,
  parseStoredCriteria,
  resolveStepScope,
  structuredCommandText,
  workspaceDirForAttempt,
  type AcceptanceCriterionResult,
} from "./evidence.ts";

export type { AcceptanceCriterionResult } from "./evidence.ts";

export type RunState = "planning" | "executing" | "verifying" | "blocked" | "completed";
export const MAX_STEP_ATTEMPTS = 3;
export const MAX_NO_PROGRESS_CYCLES = 5;
const DEFAULT_LEASE_MS = 15 * 60_000;

export interface PlanRunRow {
  id: string;
  project_id: string;
  plan_id: string;
  session_id: string | null;
  state: string;
  current_step_id: string | null;
  no_progress_cycles: number;
  lease_session_id: string | null;
  lease_expires_at: number | null;
  lease_acquired_at: number | null;
  last_progress_at: number;
  created_at: number;
  updated_at: number;
}

export interface PlanRunView {
  id: string;
  projectID: string;
  planID: string;
  sessionID: string | null;
  state: RunState;
  currentStepID: string | null;
  noProgressCycles: number;
  failedAttemptsCurrentStep: number;
  lease: { sessionID: string; expiresAt: number; active: boolean } | null;
  lastProgressAt: number;
  updatedAt: number;
}

function parseList(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function failedAttemptsForStep(store: Store, planID: string, stepID: string | null): number {
  if (!stepID) return 0;
  return (
    store.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM plan_step_attempts WHERE plan_id = ? AND step_id = ? AND status = 'failed'",
      [planID, stepID],
    )?.n ?? 0
  );
}

function runView(store: Store, row: PlanRunRow): PlanRunView {
  const ts = now();
  const active = Boolean(row.lease_session_id && (row.lease_expires_at ?? 0) > ts);
  return {
    id: row.id,
    projectID: row.project_id,
    planID: row.plan_id,
    sessionID: row.session_id,
    state: row.state as RunState,
    currentStepID: row.current_step_id,
    noProgressCycles: row.no_progress_cycles,
    failedAttemptsCurrentStep: failedAttemptsForStep(store, row.plan_id, row.current_step_id),
    lease:
      row.lease_session_id && row.lease_expires_at
        ? { sessionID: row.lease_session_id, expiresAt: row.lease_expires_at, active }
        : null,
    lastProgressAt: row.last_progress_at,
    updatedAt: row.updated_at,
  };
}

export function getPlanRun(store: Store, projectID: string, planID: string): PlanRunView | undefined {
  const row = store.get<PlanRunRow>("SELECT * FROM plan_runs WHERE project_id = ? AND plan_id = ?", [projectID, planID]);
  return row ? runView(store, row) : undefined;
}

export function ensurePlanRun(store: Store, projectID: string, planID: string, sessionID?: string | null): PlanRunView | undefined {
  const existing = getPlanRun(store, projectID, planID);
  if (existing) return existing;
  const plan = store.get<{ id: string; status: string; session_id: string | null; current_step_id: string | null }>(
    "SELECT id, status, session_id, current_step_id FROM plans WHERE id = ? AND project_id = ?",
    [planID, projectID],
  );
  if (!plan) return undefined;
  const counts = store.get<{ total: number; open: number }>(
    "SELECT COUNT(*) AS total, SUM(CASE WHEN status != 'concluida' THEN 1 ELSE 0 END) AS open FROM plan_steps WHERE plan_id = ?",
    [planID],
  );
  const total = counts?.total ?? 0;
  const open = counts?.open ?? 0;
  let state: RunState = total === 0 ? "planning" : open === 0 ? "completed" : "executing";
  if (plan.status === "concluido") state = "completed";
  const ts = now();
  const id = randomId("run");
  store.run(
    `INSERT INTO plan_runs(id, project_id, plan_id, session_id, state, current_step_id, no_progress_cycles,
       lease_session_id, lease_expires_at, lease_acquired_at, last_progress_at, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, ?, ?, ?)`,
    [id, projectID, planID, sessionID ?? plan.session_id ?? null, state, plan.current_step_id, ts, ts, ts],
  );
  recordLedgerEvent(store, {
    projectID,
    sessionID: sessionID ?? plan.session_id ?? undefined,
    kind: "plan.run.created",
    entityType: "plan",
    entityID: planID,
    payload: { planID, state, totalSteps: total, openSteps: open },
  });
  return getPlanRun(store, projectID, planID);
}

export function planLeaseConflict(
  store: Store,
  projectID: string,
  planID: string,
  sessionID?: string | null,
): { leaseSessionID: string; leaseExpiresAt: number } | undefined {
  const run = ensurePlanRun(store, projectID, planID, sessionID);
  if (!run?.lease) return undefined;
  if (!sessionID) return { leaseSessionID: run.lease.sessionID, leaseExpiresAt: run.lease.expiresAt };
  if (run.lease.active && run.lease.sessionID !== sessionID) {
    return { leaseSessionID: run.lease.sessionID, leaseExpiresAt: run.lease.expiresAt };
  }
  return undefined;
}

export function acquirePlanLease(
  store: Store,
  projectID: string,
  planID: string,
  sessionID: string,
  ttlMs = DEFAULT_LEASE_MS,
): { ok: true; run: PlanRunView } | { ok: false; error: string; leaseSessionID?: string; leaseExpiresAt?: number } {
  if (!sessionID.trim()) return { ok: false, error: "sessionID_obrigatorio" };
  const plan = store.get<{ status: string }>("SELECT status FROM plans WHERE id = ? AND project_id = ?", [planID, projectID]);
  if (!plan) return { ok: false, error: "plano_inexistente" };
  if (plan.status !== "ativo") return { ok: false, error: "plano_nao_ativo" };
  const run = ensurePlanRun(store, projectID, planID, sessionID);
  if (!run) return { ok: false, error: "plano_inexistente" };
  const ts = now();
  if (run.lease && run.lease.active && run.lease.sessionID !== sessionID && run.lease.expiresAt > ts) {
    return {
      ok: false,
      error: "plano_em_uso_por_outra_sessao",
      leaseSessionID: run.lease.sessionID,
      leaseExpiresAt: run.lease.expiresAt,
    };
  }
  const safeTtl = Math.max(60_000, Math.min(ttlMs, 2 * 60 * 60_000));
  const expiresAt = ts + safeTtl;
  const row = store.get<PlanRunRow>("SELECT * FROM plan_runs WHERE plan_id = ?", [planID])!;
  const changed = row.lease_session_id !== sessionID || !(row.lease_expires_at && row.lease_expires_at > ts);
  store.run(
    `UPDATE plan_runs SET lease_session_id = ?, lease_expires_at = ?, lease_acquired_at = ?, updated_at = ? WHERE plan_id = ?`,
    [sessionID, expiresAt, changed ? ts : row.lease_acquired_at ?? ts, ts, planID],
  );
  if (changed) {
    recordLedgerEvent(store, {
      projectID,
      sessionID,
      kind: "plan.lease.acquired",
      entityType: "plan",
      entityID: planID,
      payload: { planID, sessionID, expiresAt },
    });
  }
  return { ok: true, run: getPlanRun(store, projectID, planID)! };
}

export function releasePlanLease(
  store: Store,
  projectID: string,
  planID: string,
  sessionID: string,
): { ok: true; run: PlanRunView } | { ok: false; error: string } {
  const run = ensurePlanRun(store, projectID, planID, sessionID);
  if (!run) return { ok: false, error: "plano_inexistente" };
  const ts = now();
  if (run.lease && run.lease.active && run.lease.sessionID !== sessionID && run.lease.expiresAt > ts) {
    return { ok: false, error: "lease_de_outra_sessao" };
  }
  store.run(
    "UPDATE plan_runs SET lease_session_id = NULL, lease_expires_at = NULL, lease_acquired_at = NULL, updated_at = ? WHERE plan_id = ?",
    [ts, planID],
  );
  recordLedgerEvent(store, {
    projectID,
    sessionID,
    kind: "plan.lease.released",
    entityType: "plan",
    entityID: planID,
    payload: { planID, sessionID },
  });
  return { ok: true, run: getPlanRun(store, projectID, planID)! };
}

export function startPlanStep(
  store: Store,
  projectID: string,
  planID: string,
  sessionID: string,
  stepID?: string,
): { ok: true; run: PlanRunView; stepID: string; attempt: number } | { ok: false; error: string; leaseSessionID?: string; leaseExpiresAt?: number } {
  const lease = acquirePlanLease(store, projectID, planID, sessionID);
  if (!lease.ok) return lease;
  const plan = store.get<{ id: string; status: string; current_step_id: string | null }>(
    "SELECT id, status, current_step_id FROM plans WHERE id = ? AND project_id = ?",
    [planID, projectID],
  );
  if (!plan) return { ok: false, error: "plano_inexistente" };
  if (plan.status !== "ativo") return { ok: false, error: "plano_nao_ativo" };
  const rawSteps = store.all<{ id: string; status: string; depends_on: string; position: number; files_json: string; done_when: string }>(
    "SELECT id, status, depends_on, position, files_json, done_when FROM plan_steps WHERE plan_id = ? ORDER BY position, created_at",
    [planID],
  );
  if (rawSteps.length === 0) return { ok: false, error: "plano_sem_etapas" };
  const byID = new Map(rawSteps.map((row) => [row.id, row]));
  const ready = rawSteps.filter(
    (row) =>
      row.status === "pendente" &&
      parseList(row.depends_on).every((dep) => byID.get(dep)?.status === "concluida"),
  );
  const chosen = stepID
    ? byID.get(stepID)
    : byID.get(plan.current_step_id ?? "") && byID.get(plan.current_step_id ?? "")?.status !== "concluida"
      ? byID.get(plan.current_step_id ?? "")
      : ready[0];
  if (!chosen) {
    if (rawSteps.every((row) => row.status === "concluida")) return { ok: false, error: "plano_ja_concluido" };
    return { ok: false, error: "nenhuma_etapa_pronta" };
  }
  if (chosen.status === "concluida") return { ok: false, error: "etapa_ja_concluida" };
  const unresolvedDeps = parseList(chosen.depends_on).filter((dep) => byID.get(dep)?.status !== "concluida");
  if (unresolvedDeps.length > 0) return { ok: false, error: "dependencia_pendente" };
  const failed = failedAttemptsForStep(store, planID, chosen.id);
  if (failed >= MAX_STEP_ATTEMPTS) return { ok: false, error: "limite_tentativas_atingido" };
  const maxAttempt =
    store.get<{ n: number }>("SELECT COALESCE(MAX(attempt), 0) AS n FROM plan_step_attempts WHERE plan_id = ? AND step_id = ?", [
      planID,
      chosen.id,
    ])?.n ?? 0;
  const ts = now();
  const attempt = maxAttempt + 1;
  const workspace = resolveWorkspace(store, projectID, { sessionID });
  const relevantFiles = [
    ...parseList(chosen.files_json),
    ...parseStoredCriteria(chosen.done_when).map((criterion) => criterion.path ?? "").filter(Boolean),
  ];
  const fingerprint = worktreeFingerprint(workspace.directory, relevantFiles);
  store.tx(() => {
    store.run(
      `INSERT INTO plan_step_attempts(id, project_id, plan_id, step_id, session_id, attempt, status, summary, started_at, workspace_id, worktree_fingerprint)
       VALUES(?, ?, ?, ?, ?, ?, 'started', '', ?, ?, ?)`,
      [randomId("att"), projectID, planID, chosen.id, sessionID, attempt, ts, workspace.id, fingerprint],
    );
    store.run("UPDATE plan_steps SET status = 'fazendo', updated_at = ? WHERE id = ? AND plan_id = ?", [ts, chosen.id, planID]);
    store.run("UPDATE plans SET current_step_id = ?, updated_at = ? WHERE id = ? AND project_id = ?", [
      chosen.id,
      ts,
      planID,
      projectID,
    ]);
    store.run(
      `UPDATE plan_runs SET state = 'executing', current_step_id = ?, lease_session_id = ?, lease_expires_at = ?, updated_at = ?
       WHERE plan_id = ?`,
      [chosen.id, sessionID, ts + DEFAULT_LEASE_MS, ts, planID],
    );
  });
  recordLedgerEvent(store, {
    projectID,
    sessionID,
    kind: "plan.step.started",
    entityType: "plan",
    entityID: planID,
    payload: { planID, stepID: chosen.id, attempt, sessionID, workspaceID: workspace.id },
  });
  return { ok: true, run: getPlanRun(store, projectID, planID)!, stepID: chosen.id, attempt };
}

export function recordRunOutcome(
  store: Store,
  projectID: string,
  planID: string,
  stepID: string,
  input: { sessionID?: string | null; outcome: "completed" | "failed" | "blocked"; summary?: string; result?: unknown },
): PlanRunView | undefined {
  const conflict = planLeaseConflict(store, projectID, planID, input.sessionID);
  if (conflict && input.sessionID) {
    throw new Error("plano_em_uso_por_outra_sessao");
  }
  const run = ensurePlanRun(store, projectID, planID, input.sessionID);
  if (!run) return undefined;
  const row = store.get<PlanRunRow>("SELECT * FROM plan_runs WHERE plan_id = ?", [planID])!;
  const ts = now();
  const outcome = input.outcome;
  const started = store.get<{ id: string; attempt: number }>(
    "SELECT id, attempt FROM plan_step_attempts WHERE plan_id = ? AND step_id = ? AND status = 'started' ORDER BY started_at DESC LIMIT 1",
    [planID, stepID],
  );
  if (started) {
    store.run(
      "UPDATE plan_step_attempts SET status = ?, summary = ?, result_json = ?, finished_at = ? WHERE id = ?",
      [outcome, clip(redact(input.summary ?? ""), 1000), JSON.stringify(input.result ?? {}), ts, started.id],
    );
  } else {
    const maxAttempt =
      store.get<{ n: number }>("SELECT COALESCE(MAX(attempt), 0) AS n FROM plan_step_attempts WHERE plan_id = ? AND step_id = ?", [
        planID,
        stepID,
      ])?.n ?? 0;
    const workspace = resolveWorkspace(store, projectID, { sessionID: input.sessionID ?? undefined });
    store.run(
      `INSERT INTO plan_step_attempts(id, project_id, plan_id, step_id, session_id, attempt, status, summary, result_json, started_at, finished_at, workspace_id, worktree_fingerprint)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        randomId("att"),
        projectID,
        planID,
        stepID,
        input.sessionID ?? null,
        maxAttempt + 1,
        outcome,
        clip(redact(input.summary ?? ""), 1000),
        JSON.stringify(input.result ?? {}),
        ts,
        ts,
        workspace.id,
        worktreeFingerprint(workspace.directory),
      ],
    );
  }

  let noProgressCycles = row.no_progress_cycles;
  let state: RunState = row.state as RunState;
  let currentStepID = row.current_step_id;
  const failed = failedAttemptsForStep(store, planID, stepID);
  const remaining =
    store.get<{ n: number }>("SELECT COUNT(*) AS n FROM plan_steps WHERE plan_id = ? AND status != 'concluida'", [planID])?.n ?? 0;
  const planRow = store.get<{ status: string }>("SELECT status FROM plans WHERE id = ?", [planID]);

  if (outcome === "completed") {
    noProgressCycles = 0;
    if (remaining === 0) {
      state = "completed";
      currentStepID = null;
    } else {
      state = "executing";
    }
  } else {
    noProgressCycles += 1;
    if (outcome === "blocked" || failed >= MAX_STEP_ATTEMPTS || noProgressCycles >= MAX_NO_PROGRESS_CYCLES) {
      state = "blocked";
      store.run("UPDATE plan_steps SET status = 'bloqueada', updated_at = ? WHERE id = ? AND plan_id = ? AND status != 'concluida'", [
        ts,
        stepID,
        planID,
      ]);
    } else if (outcome === "failed" && failed === 2) {
      state = "planning";
    } else {
      state = "executing";
    }
  }
  const releaseLease = state === "completed" || state === "blocked";
  const leaseSession = releaseLease ? null : row.lease_session_id ?? input.sessionID ?? null;
  const leaseExpires = releaseLease ? null : Math.max(row.lease_expires_at ?? 0, ts + DEFAULT_LEASE_MS);
  store.run(
    `UPDATE plan_runs SET state = ?, current_step_id = ?, no_progress_cycles = ?, last_progress_at = ?,
       lease_session_id = ?, lease_expires_at = ?, updated_at = ? WHERE plan_id = ?`,
    [
      state,
      currentStepID,
      noProgressCycles,
      outcome === "completed" ? ts : row.last_progress_at,
      leaseSession,
      leaseExpires,
      ts,
      planID,
    ],
  );
  void planRow;
  if (state !== row.state || outcome !== "completed") {
    recordLedgerEvent(store, {
      projectID,
      sessionID: input.sessionID ?? undefined,
      kind: "plan.run.state",
      entityType: "plan",
      entityID: planID,
      payload: {
        planID,
        from: row.state,
        to: state,
        stepID,
        outcome,
        failedAttempts: failed,
        noProgressCycles,
      },
    });
  }
  return getPlanRun(store, projectID, planID);
}

export function recordToolEvidence(
  store: Store,
  input: {
    projectID: string;
    sessionID?: string;
    directory?: string;
    workspaceID?: string;
    tool?: string;
    status?: string;
    input?: unknown;
    output?: unknown;
    branch?: string;
    commitSha?: string;
    worktreeFingerprint?: string;
  },
): { id: string; workspaceID: string } {
  const id = randomId("evd");
  const safeJson = (value: unknown) => {
    try {
      return clip(redact(JSON.stringify(value ?? null)), 8000);
    } catch {
      return "null";
    }
  };
  const workspace = resolveWorkspace(store, input.projectID, {
    sessionID: input.sessionID,
    directory: input.directory,
    workspaceID: input.workspaceID,
  });
  const fingerprint = input.worktreeFingerprint ?? worktreeFingerprint(workspace.directory);
  store.run(
    `INSERT INTO tool_evidence(id, project_id, session_id, workspace_id, tool, status, input_json, output_json, branch, commit_sha, worktree_fingerprint, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.projectID,
      input.sessionID ?? "",
      workspace.id,
      clip(input.tool ?? "", 120),
      clip(input.status ?? "", 40),
      safeJson(input.input),
      safeJson(input.output),
      clip(input.branch ?? "", 120),
      clip(input.commitSha ?? "", 80),
      fingerprint,
      now(),
    ],
  );
  return { id, workspaceID: workspace.id };
}

export function verifyPlanCompletionEvidence(
  store: Store,
  projectID: string,
  stepID: string,
  input: {
    tests?: { command?: string; passed?: boolean; output?: string };
    evidence?: string | string[];
    evidenceSlotIds?: string[];
    commitSha?: string;
  },
): { ok: true; verifiedBy: string[] } | { ok: false; error: string } {
  const verifiedBy: string[] = [];
  const step = store.get<{ created_at: number; files_json: string; done_when: string }>(
    "SELECT created_at, files_json, done_when FROM plan_steps WHERE id = ?",
    [stepID],
  );
  const attempt = store.get<{ started_at: number; workspace_id: string }>(
    "SELECT started_at, workspace_id FROM plan_step_attempts WHERE project_id = ? AND step_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
    [projectID, stepID],
  );
  const project = store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [projectID]);
  const minTs = Math.max(0, attempt?.started_at ?? step?.created_at ?? 0);
  const attemptWorkspaceID = attempt?.workspace_id ?? "";
  const workspaceDir = workspaceDirForAttempt(store, projectID, attemptWorkspaceID, project?.directory ?? ".");
  const workspaceID = attemptWorkspaceID || resolveWorkspace(store, projectID, { directory: workspaceDir }).id;

  if (input.tests?.passed === false) {
    return { ok: false, error: "teste_reportado_falho" };
  }

  if (input.tests?.passed === true) {
    const wanted = normalizeCommandText(input.tests.command ?? "");
    const rows = loadEvidenceRows(store, projectID, { workspaceID, minTs });
    const matched = rows.find((row) => {
      if (row.status !== "completed") return false;
      if (!/(bash|shell|run|test|exec|terminal|command)/i.test(row.tool)) return false;
      if (evidenceResultFailure(row) !== null) return false;
      if (!hasPositiveSuccessSignal(row)) return false;
      const command = structuredCommandText(row.input_json);
      if (command === null) return false;
      if (wanted) return normalizeCommandText(command) === wanted;
      return isVerificationCommandText(command);
    });
    if (!matched) return { ok: false, error: "evidencia_de_teste_nao_verificada" };
    verifiedBy.push(`tool_evidence:${matched.id}`);
  }

  if (input.commitSha) {
    const sha = input.commitSha.trim();
    if (!/^[0-9a-fA-F]{7,40}$/.test(sha)) return { ok: false, error: "commit_sha_invalido" };
    if (!project) return { ok: false, error: "projeto_inexistente" };
    try {
      execFileSync("git", ["-C", workspaceDir, "cat-file", "-e", `${sha}^{commit}`], {
        timeout: 5000,
        stdio: "ignore",
      });
    } catch {
      return { ok: false, error: "commit_nao_verificado" };
    }
    verifiedBy.push(`git_commit:${sha.slice(0, 12)}`);
  }

  if (Array.isArray(input.evidenceSlotIds) && input.evidenceSlotIds.length > 0) {
    for (const slotID of input.evidenceSlotIds) {
      const slot = store.get<{ tools_json: string; commands_json: string }>(
        "SELECT tools_json, commands_json FROM slots WHERE id = ? AND project_id = ?",
        [slotID, projectID],
      );
      if (!slot) return { ok: false, error: "slot_de_evidencia_invalido" };
      const hasTools = parseList(slot.tools_json).length > 0 || parseList(slot.commands_json).length > 0;
      if (!hasTools) return { ok: false, error: "slot_sem_ferramenta_comprovada" };
    }
    verifiedBy.push(`slots:${input.evidenceSlotIds.length}`);
  }

  if (verifiedBy.length === 0) {
    const evidenceList = Array.isArray(input.evidence) ? input.evidence : input.evidence ? [input.evidence] : [];
    if (evidenceList.some((item) => typeof item === "string" && item.trim())) {
      return { ok: false, error: "evidencia_textual_nao_verificada" };
    }
    return { ok: false, error: "evidencia_obrigatoria" };
  }
  return { ok: true, verifiedBy };
}


export interface StepAcceptanceInput {
  tests?: { command?: string; passed?: boolean; output?: string };
  evidence?: string | string[];
  evidenceSlotIds?: string[];
  commitSha?: string;
  manualConfirmations?: string[];
}

export function verifyStepAcceptance(
  store: Store,
  projectID: string,
  stepID: string,
  input: StepAcceptanceInput = {},
): { ok: boolean; results: AcceptanceCriterionResult[]; verifiedBy: string[]; missing: string[] } {
  const step = resolveStepScope(store, projectID, stepID);
  if (!step.found) return { ok: false, results: [], verifiedBy: [], missing: ["etapa_inexistente"] };
  if (step.criteriaInvalid) return { ok: false, results: [], verifiedBy: [], missing: ["criterio_invalido"] };
  if (step.criteria.length === 0) return { ok: true, results: [], verifiedBy: [], missing: [] };
  const evidenceRows = loadEvidenceRows(store, projectID, {
    workspaceID: step.scope.workspaceID,
    minTs: step.scope.minTs,
  });
  const evaluation = evaluateCriteria({
    projectID,
    workspaceDir: step.scope.workspaceDir,
    evidenceRows,
    criteria: step.criteria,
    ...(input.tests !== undefined ? { tests: input.tests } : {}),
    ...(input.commitSha !== undefined ? { commitSha: input.commitSha } : {}),
    ...(input.manualConfirmations !== undefined ? { manualConfirmations: input.manualConfirmations } : {}),
  });
  return {
    ok: evaluation.ok,
    results: evaluation.results,
    verifiedBy: evaluation.verifiedBy,
    missing: evaluation.missing,
  };
}
