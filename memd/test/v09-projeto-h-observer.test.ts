import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, type Config } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { createApi } from "../src/http.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import {
  buildProjetoHObservation,
  renderProjetoHObservationText,
  type ProjetoHObservation,
} from "../src/cognition/projeto-h-observer.ts";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (!fn) continue;
    try {
      await fn();
    } catch {
      // best-effort cleanup
    }
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function testConfig(overrides: Partial<Config["llm"]> = {}): Config {
  const dir = tempDir("memd-e11-config-");
  const config = defaultConfig();
  config.db = join(dir, "memoria.db");
  config.tokenFile = join(dir, "token");
  config.backupDir = join(dir, "backups");
  config.git = { ...config.git, enabled: false, repoDir: join(dir, "repos"), syncFromGit: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.snapshot = { ...config.snapshot, enabled: false };
  config.llm = { ...config.llm, enabled: false, apiKeyFile: join(dir, "deepseek.key"), ...overrides };
  config.embeddings = { ...config.embeddings, mode: "off" };
  config.guide = { mode: "off" };
  config.attention = { ...config.attention, enabled: true, neural: { ...config.attention.neural, enabled: false } };
  return config;
}

function openStore(): Store {
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  return store;
}

function seedProject(store: Store, id = "prj_e11", sessionID = "ses_e11"): { id: string; directory: string } {
  const directory = tempDir("memd-e11-project-");
  ensureProject(store, { id, directory });
  ensureSession(store, { sessionID, projectID: id, directory });
  return { id, directory };
}

function dbSnapshot(store: Store): string {
  const tables = store.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  const dump: Record<string, unknown[]> = {};
  for (const table of tables) {
    const rows = store.all<Record<string, unknown>>(`SELECT * FROM "${table.name}"`);
    dump[table.name] = rows.map((row) => JSON.stringify(row)).sort();
  }
  return createHash("sha256").update(JSON.stringify(dump)).digest("hex");
}

function insertPlan(
  store: Store,
  input: {
    id: string;
    projectID: string;
    title?: string;
    goal?: string;
    scope?: string;
    acceptance?: string;
    status?: string;
    updatedAt?: number;
  },
): void {
  store.run(
    `INSERT INTO plans(id, project_id, title, goal, scope, acceptance, status, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.id,
      input.projectID,
      input.title ?? "Plano E11",
      input.goal ?? "Objetivo do plano",
      input.scope ?? "",
      input.acceptance ?? "Aceite",
      input.status ?? "ativo",
      NOW - 10_000,
      input.updatedAt ?? NOW - 1000,
    ],
  );
}

function insertStep(
  store: Store,
  input: {
    id: string;
    planID: string;
    projectID: string;
    position?: number;
    title?: string;
    status?: string;
    doneWhen?: unknown[];
    files?: string[];
    modulePaths?: string[];
    result?: Record<string, unknown> | null;
    commitSha?: string | null;
    updatedAt?: number;
  },
): void {
  store.run(
    `INSERT INTO plan_steps(id, plan_id, project_id, position, title, description, status, acceptance, done_when,
       files_json, module_paths, result_json, commit_sha, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, '', ?, '', ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.id,
      input.planID,
      input.projectID,
      input.position ?? 0,
      input.title ?? "Etapa E11",
      input.status ?? "pendente",
      JSON.stringify(input.doneWhen ?? []),
      JSON.stringify(input.files ?? []),
      JSON.stringify(input.modulePaths ?? []),
      input.result ? JSON.stringify(input.result) : null,
      input.commitSha ?? null,
      NOW - 9000,
      input.updatedAt ?? NOW - 1000,
    ],
  );
}

function insertAttempt(
  store: Store,
  input: {
    id: string;
    projectID: string;
    planID: string;
    stepID: string;
    status: string;
    attempt?: number;
    summary?: string;
    result?: Record<string, unknown> | null;
    startedAt?: number;
    finishedAt?: number | null;
  },
): void {
  store.run(
    `INSERT INTO plan_step_attempts(id, project_id, plan_id, step_id, session_id, attempt, status, summary, result_json, started_at, finished_at)
     VALUES(?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?)`,
    [
      input.id,
      input.projectID,
      input.planID,
      input.stepID,
      input.attempt ?? 1,
      input.status,
      input.summary ?? "",
      input.result ? JSON.stringify(input.result) : null,
      input.startedAt ?? NOW - 5000,
      input.finishedAt ?? NOW - 4000,
    ],
  );
}

function insertEvidence(
  store: Store,
  input: {
    id: string;
    projectID: string;
    tool: string;
    status?: string;
    input?: unknown;
    output?: unknown;
    commitSha?: string;
    createdAt?: number;
  },
): void {
  store.run(
    `INSERT INTO tool_evidence(id, project_id, session_id, tool, status, input_json, output_json, branch, commit_sha, created_at)
     VALUES(?, ?, '', ?, ?, ?, ?, '', ?, ?)`,
    [
      input.id,
      input.projectID,
      input.tool,
      input.status ?? "completed",
      JSON.stringify(input.input ?? {}),
      JSON.stringify(input.output ?? {}),
      input.commitSha ?? "",
      input.createdAt ?? NOW - 3000,
    ],
  );
}

function insertSnapshot(
  store: Store,
  input: {
    id: string;
    projectID: string;
    planID?: string;
    stepID?: string;
    workID?: string;
    status?: string;
    freshness?: string;
    files?: string[];
    discoveries?: string[];
    hypotheses?: string[];
    title?: string;
    updatedAt?: number;
  },
): void {
  store.run(
    `INSERT INTO task_snapshots(id, project_id, session_id, agent, plan_id, step_id, work_id, title, status, freshness,
       files_json, discoveries_json, hypotheses_json, updated_at, created_at)
     VALUES(?, ?, '', 'software-engineer', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.id,
      input.projectID,
      input.planID ?? "",
      input.stepID ?? "",
      input.workID ?? `work:${input.id}`,
      input.title ?? "Snapshot",
      input.status ?? "suspenso",
      input.freshness ?? "nao_verificado",
      JSON.stringify(input.files ?? []),
      JSON.stringify(input.discoveries ?? []),
      JSON.stringify(input.hypotheses ?? []),
      input.updatedAt ?? NOW - 2000,
      input.updatedAt ?? NOW - 2000,
    ],
  );
}

function insertAttentionDecision(
  store: Store,
  input: {
    id: string;
    projectID: string;
    action: string;
    fromState?: string;
    toState?: string;
    progressDelta?: number;
    reason?: string;
    createdAt?: number;
  },
): void {
  store.run(
    `INSERT INTO attention_decisions(id, project_id, session_id, agent, from_state, to_state, action, reason, progress_delta, meta_json, created_at)
     VALUES(?, ?, 'ses_e11', 'software-engineer', ?, ?, ?, ?, ?, '{}', ?)`,
    [
      input.id,
      input.projectID,
      input.fromState ?? "OBSERVE",
      input.toState ?? "FOCUS",
      input.action,
      input.reason ?? "",
      input.progressDelta ?? 0,
      input.createdAt ?? NOW - 4000,
    ],
  );
}

function insertAttentionSignal(
  store: Store,
  input: { id: string; projectID: string; kind: string; severity: string; message?: string; status?: string },
): void {
  store.run(
    `INSERT INTO attention_signals(id, project_id, session_id, agent, kind, severity, work_id, message, status, meta_json, created_at, updated_at)
     VALUES(?, ?, '', '', ?, ?, '', ?, ?, '{}', ?, ?)`,
    [
      input.id,
      input.projectID,
      input.kind,
      input.severity,
      input.message ?? "",
      input.status ?? "pendente",
      NOW - 3000,
      NOW - 3000,
    ],
  );
}

function insertState(
  store: Store,
  input: { projectID: string; state?: string; activeWorkID?: string | null; updatedAt?: number },
): void {
  store.run(
    `INSERT INTO attention_states(project_id, session_id, agent, state, active_work_id, active_progress, created_at, updated_at)
     VALUES(?, 'ses_e11', 'software-engineer', ?, ?, 0.2, ?, ?)`,
    [
      input.projectID,
      input.state ?? "OBSERVE",
      input.activeWorkID ?? null,
      input.updatedAt ?? NOW - 2000,
      input.updatedAt ?? NOW - 2000,
    ],
  );
}

function insertRun(
  store: Store,
  input: { id: string; projectID: string; planID: string; state?: string; noProgressCycles?: number },
): void {
  store.run(
    `INSERT INTO plan_runs(id, project_id, plan_id, state, no_progress_cycles, last_progress_at, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.id,
      input.projectID,
      input.planID,
      input.state ?? "executing",
      input.noProgressCycles ?? 0,
      NOW - 5000,
      NOW - 9000,
      NOW - 1000,
    ],
  );
}

function insertModelCall(
  store: Store,
  input: {
    id: string;
    projectID: string;
    kind: string;
    ts: number;
    inputTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
    cacheRead?: number;
    costUsd?: number;
    latencyMs?: number;
  },
): void {
  store.run(
    `INSERT INTO model_calls(id, project_id, session_id, ts, kind, source, provider, model, input_tokens, output_tokens,
       reasoning_tokens, cache_read, cache_write, cost_usd, latency_ms, finish)
     VALUES(?, ?, '', ?, ?, '', 'provider', 'model', ?, ?, ?, ?, 0, ?, ?, 'stop')`,
    [
      input.id,
      input.projectID,
      input.ts,
      input.kind,
      input.inputTokens ?? 0,
      input.outputTokens ?? 0,
      input.reasoningTokens ?? 0,
      input.cacheRead ?? 0,
      input.costUsd ?? 0,
      input.latencyMs ?? 0,
    ],
  );
}

function insertRetrievalUsage(store: Store, input: { id: string; projectID: string; createdAt?: number }): void {
  store.run(
    `INSERT INTO retrieval_usage(id, project_id, session_id, slot_id, created_at, updated_at)
     VALUES(?, ?, '', ?, ?, ?)`,
    [input.id, input.projectID, input.id, input.createdAt ?? NOW - 3000, input.createdAt ?? NOW - 3000],
  );
}

function allEvidenceRefs(observation: ProjetoHObservation): string[] {
  const refs: string[] = [];
  for (const alert of observation.alerts) refs.push(...alert.evidenceRefs);
  for (const rec of observation.recommendations) refs.push(...rec.evidenceRefs);
  for (const list of Object.values(observation.reasons)) {
    for (const reason of list) refs.push(...reason.evidenceRefs);
  }
  return refs;
}

function refResolvable(store: Store, projectID: string, ref: string): boolean {
  const exists = (sql: string, params: Array<string | number>) => Boolean(store.get(sql, params));
  if (ref.startsWith("tool_evidence:")) {
    return exists("SELECT 1 AS n FROM tool_evidence WHERE id = ? AND project_id = ?", [ref.slice(14), projectID]);
  }
  if (ref.startsWith("plan_step:")) {
    return exists("SELECT 1 AS n FROM plan_steps WHERE id = ? AND project_id = ?", [ref.slice(10), projectID]);
  }
  if (ref.startsWith("plan:")) {
    return exists("SELECT 1 AS n FROM plans WHERE id = ? AND project_id = ?", [ref.slice(5), projectID]);
  }
  if (ref.startsWith("plan_attempt:")) {
    return exists("SELECT 1 AS n FROM plan_step_attempts WHERE id = ? AND project_id = ?", [ref.slice(13), projectID]);
  }
  if (ref.startsWith("plan_run:")) {
    return exists("SELECT 1 AS n FROM plan_runs WHERE id = ? AND project_id = ?", [ref.slice(9), projectID]);
  }
  if (ref.startsWith("attention_decision:")) {
    return exists("SELECT 1 AS n FROM attention_decisions WHERE id = ? AND project_id = ?", [
      ref.slice(19),
      projectID,
    ]);
  }
  if (ref.startsWith("attention_signal:")) {
    return exists("SELECT 1 AS n FROM attention_signals WHERE id = ? AND project_id = ?", [ref.slice(17), projectID]);
  }
  if (ref.startsWith("task_snapshot:")) {
    return exists("SELECT 1 AS n FROM task_snapshots WHERE id = ? AND project_id = ?", [ref.slice(14), projectID]);
  }
  if (ref.startsWith("model_call:")) {
    return exists("SELECT 1 AS n FROM model_calls WHERE id = ? AND project_id = ?", [ref.slice(11), projectID]);
  }
  if (ref.startsWith("retrieval_usage:")) {
    return exists("SELECT 1 AS n FROM retrieval_usage WHERE id = ? AND project_id = ?", [ref.slice(16), projectID]);
  }
  if (ref.startsWith("criterion:")) {
    const [, stepID, criterionID] = ref.split(":");
    if (!stepID || !criterionID) return false;
    const step = store.get<{ done_when: string }>(
      "SELECT done_when FROM plan_steps WHERE id = ? AND project_id = ?",
      [stepID, projectID],
    );
    if (!step) return false;
    try {
      const parsed = JSON.parse(step.done_when) as unknown;
      return (
        Array.isArray(parsed) &&
        parsed.some((item) => item && typeof item === "object" && (item as { id?: string }).id === criterionID)
      );
    } catch {
      return false;
    }
  }
  if (ref.startsWith("git_commit:")) {
    const sha = ref.slice(11).toLowerCase();
    const rows = store.all<{ commit_sha: string | null }>(
      "SELECT commit_sha FROM plan_steps WHERE project_id = ? AND commit_sha IS NOT NULL",
      [projectID],
    );
    return rows.some((row) => (row.commit_sha ?? "").toLowerCase().startsWith(sha));
  }
  return false;
}

function assertRefsTraceable(store: Store, projectID: string, observation: ProjetoHObservation): void {
  const refs = allEvidenceRefs(observation);
  expect(refs.length).toBeGreaterThan(0);
  for (const ref of refs) {
    expect(refResolvable(store, projectID, ref), `ref não resolvível: ${ref}`).toBe(true);
  }
  for (const alert of observation.alerts) {
    expect(alert.evidenceRefs.length, `alerta sem evidência: ${alert.id}`).toBeGreaterThan(0);
  }
  for (const rec of observation.recommendations) {
    expect(rec.evidenceRefs.length, `recomendação sem evidência: ${rec.id}`).toBeGreaterThan(0);
  }
  for (const list of Object.values(observation.reasons)) {
    for (const reason of list) {
      expect(reason.evidenceRefs.length, `razão sem evidência: ${reason.id}`).toBeGreaterThan(0);
    }
  }
}

// ---------------------------------------------------------------------------
// Observação vazia: válida, sem autoridade, sem alertas fabricados
// ---------------------------------------------------------------------------

describe("E11 observador Projeto H — observação vazia e determinismo", () => {
  test("projeto sem dados gera observação válida, authority none e zero alertas", () => {
    const store = openStore();
    const config = testConfig();
    const project = seedProject(store, "prj_empty");
    const observation = buildProjetoHObservation(store, config, { projectID: project.id, nowMs: NOW });

    expect(observation.observer.mode).toBe("observation");
    expect(observation.observer.authority).toBe("none");
    expect(observation.observer.readOnly).toBe(true);
    expect(observation.observer.applied).toBe(false);
    expect(observation.observer.writeCapable).toBe(false);
    expect(observation.observer.canChangeFocus).toBe(false);
    expect(observation.observer.canChangePlan).toBe(false);
    expect(observation.projectID).toBe(project.id);
    expect(observation.generatedAt).toBe(NOW);
    expect(observation.hash).toMatch(/^[0-9a-f]{40}$/);
    expect(observation.manifestID).toMatch(/^projeto-h-observer:[0-9a-f]{24}$/);
    expect(observation.alerts).toEqual([]);
    expect(observation.recommendations).toEqual([]);
    expect(observation.reasons.continue).toEqual([]);
    expect(observation.reasons.stop).toEqual([]);
    expect(observation.reasons.reassess).toEqual([]);
    expect(observation.signals.progress.verifiable.count).toBe(0);
    expect(observation.signals.progress.operational.count).toBe(0);
    expect(observation.signals.progress.investigative.count).toBe(0);
    expect(observation.signals.stagnation.stagnant).toBe(false);
    expect(observation.signals.repetition.unproductive).toBe(false);
    expect(observation.signals.scope.deviated).toBe(false);
    expect(observation.summary.status).toBe("no_data");

    // determinístico: mesma entrada + mesmo nowMs => mesmo hash/manifestID
    const again = buildProjetoHObservation(store, config, { projectID: project.id, nowMs: NOW });
    expect(again.hash).toBe(observation.hash);
    expect(again.manifestID).toBe(observation.manifestID);
    expect(JSON.stringify(again)).toBe(JSON.stringify(observation));
  });
});

// ---------------------------------------------------------------------------
// Classificação de progresso
// ---------------------------------------------------------------------------

describe("E11 observador Projeto H — progresso investigativo, operacional e verificável", () => {
  test("separa exploração, execução e progresso verificado com evidência real", () => {
    const store = openStore();
    const config = testConfig();
    const project = seedProject(store, "prj_progress");
    insertPlan(store, {
      id: "plan_prog",
      projectID: project.id,
      goal: "Implementar observador",
      scope: "Atuar em memd/src/cognition",
      acceptance: "Testes verdes",
    });
    insertStep(store, {
      id: "step_prog",
      planID: "plan_prog",
      projectID: project.id,
      title: "Implementar módulo",
      status: "concluida",
      modulePaths: ["memd/src/cognition"],
      doneWhen: [{ id: "crit_1", kind: "test", description: "teste passa", command: "bun test", required: true }],
      result: {
        status: "completed",
        verifiedBy: ["tool_evidence:evd_verify"],
        criteria: [{ id: "crit_1", ok: true, verifiedBy: ["tool_evidence:evd_verify"] }],
        filesChanged: ["memd/src/cognition/observer.ts"],
      },
      updatedAt: NOW - 1000,
    });

    insertEvidence(store, {
      id: "evd_read",
      projectID: project.id,
      tool: "read",
      input: { path: "memd/src/cognition/observer.ts" },
      createdAt: NOW - 4000,
    });
    insertEvidence(store, {
      id: "evd_edit",
      projectID: project.id,
      tool: "edit",
      input: { path: "memd/src/cognition/observer.ts" },
      createdAt: NOW - 3500,
    });
    insertEvidence(store, {
      id: "evd_verify",
      projectID: project.id,
      tool: "bash",
      input: { command: "bun test" },
      output: { exitCode: 0, success: true },
      createdAt: NOW - 2000,
    });
    insertAttempt(store, {
      id: "att_1",
      projectID: project.id,
      planID: "plan_prog",
      stepID: "step_prog",
      status: "completed",
      startedAt: NOW - 3000,
      finishedAt: NOW - 1000,
    });
    insertSnapshot(store, {
      id: "snap_disc",
      projectID: project.id,
      planID: "plan_prog",
      stepID: "step_prog",
      files: ["memd/src/cognition/observer.ts"],
      discoveries: ["descoberta X"],
      hypotheses: ["hipótese Y"],
    });
    insertAttentionDecision(store, {
      id: "dec_explore",
      projectID: project.id,
      action: "explore",
      createdAt: NOW - 4500,
    });
    insertRetrievalUsage(store, { id: "ru_1", projectID: project.id, createdAt: NOW - 4200 });

    const observation = buildProjetoHObservation(store, config, { projectID: project.id, nowMs: NOW });
    const progress = observation.signals.progress;

    // investigativo
    expect(progress.investigative.count).toBeGreaterThanOrEqual(4);
    expect(progress.investigative.evidenceRefs).toContain("tool_evidence:evd_read");
    expect(progress.investigative.evidenceRefs).toContain("attention_decision:dec_explore");
    expect(progress.investigative.evidenceRefs).toContain("task_snapshot:snap_disc");
    expect(progress.investigative.evidenceRefs).toContain("retrieval_usage:ru_1");

    // operacional (execução/edição/tentativa) — distinto de verificado
    expect(progress.operational.toolEvents).toBeGreaterThanOrEqual(2);
    expect(progress.operational.attemptsStarted).toBe(1);
    expect(progress.operational.evidenceRefs).toContain("tool_evidence:evd_edit");
    expect(progress.operational.evidenceRefs).toContain("tool_evidence:evd_verify");
    expect(progress.operational.evidenceRefs).toContain("plan_attempt:att_1");
    expect(progress.operational.note).toContain("não equivale a progresso verificado");

    // verificável: cita critério e evidência empírica existente
    expect(progress.verifiable.count).toBe(1);
    const verified = progress.verifiable.steps[0]!;
    expect(verified.stepID).toBe("step_prog");
    expect(verified.criteria).toEqual(["crit_1"]);
    expect(verified.verifiedBy).toEqual(["tool_evidence:evd_verify"]);
    expect(verified.evidenceRefs).toContain("plan_step:step_prog");
    expect(verified.evidenceRefs).toContain("criterion:step_prog:crit_1");
    expect(verified.evidenceRefs).toContain("tool_evidence:evd_verify");

    expect(observation.signals.stagnation.stagnant).toBe(false);
    expect(observation.signals.scope.deviated).toBe(false);
    expect(observation.reasons.continue.some((item) => item.id === "progress:verifiable")).toBe(true);
    expect(observation.recommendations.some((item) => item.id === "continue:verified_progress")).toBe(true);
    assertRefsTraceable(store, project.id, observation);

    const text = renderProjetoHObservationText(observation);
    expect(text).toContain("Progresso:");
    expect(text).toContain("autoridade nenhuma");
    expect(text).not.toContain("SEGREDO");
    expect(text.length).toBeLessThanOrEqual(260 * 4 + 40);
  });

  test("atividade operacional sem etapa verificada não vira progresso verificável", () => {
    const store = openStore();
    const config = testConfig();
    const project = seedProject(store, "prj_activity_only");
    insertEvidence(store, {
      id: "evd_a",
      projectID: project.id,
      tool: "edit",
      input: { path: "memd/src/a.ts" },
    });
    insertEvidence(store, {
      id: "evd_b",
      projectID: project.id,
      tool: "bash",
      input: { command: "bun test" },
      output: { exitCode: 0 },
    });
    insertAttempt(store, {
      id: "att_a",
      projectID: project.id,
      planID: "plan_any",
      stepID: "step_any",
      status: "started",
      finishedAt: null,
    });
    const observation = buildProjetoHObservation(store, config, { projectID: project.id, nowMs: NOW });
    expect(observation.signals.progress.operational.count).toBeGreaterThan(0);
    expect(observation.signals.progress.verifiable.count).toBe(0);
    expect(observation.summary.verificationStatus).toBe("activity_only");
    expect(observation.reasons.continue.some((item) => item.id === "progress:verifiable")).toBe(false);
    expect(observation.recommendations.some((item) => item.id === "continue:verified_progress")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Estagnação real vs inatividade; auto-declaração não é prova
// ---------------------------------------------------------------------------

describe("E11 observador Projeto H — estagnação real e auto-declaração", () => {
  test("inatividade isolada não é estagnação", () => {
    const store = openStore();
    const config = testConfig();
    const project = seedProject(store, "prj_inactive");
    insertPlan(store, { id: "plan_inactive", projectID: project.id });
    insertStep(store, { id: "step_inactive", planID: "plan_inactive", projectID: project.id, status: "pendente" });
    insertRun(store, {
      id: "run_inactive",
      projectID: project.id,
      planID: "plan_inactive",
      noProgressCycles: 3,
    });
    const observation = buildProjetoHObservation(store, config, { projectID: project.id, nowMs: NOW });
    expect(observation.signals.stagnation.activityObserved).toBe(false);
    expect(observation.signals.stagnation.stagnant).toBe(false);
    expect(observation.signals.stagnation.reason).toContain("inatividade");
    expect(observation.alerts.some((item) => item.kind === "stagnation")).toBe(false);
  });

  test("auto-declaração sem evidência empírica não conta; atividade sem progresso verificável é estagnação real", () => {
    const store = openStore();
    const config = testConfig();
    const project = seedProject(store, "prj_stagnant");
    insertPlan(store, { id: "plan_stag", projectID: project.id });
    // etapa "concluída" apenas por auto-declaração (sem criteriaResults ok nem evidência real)
    insertStep(store, {
      id: "step_self",
      planID: "plan_stag",
      projectID: project.id,
      status: "concluida",
      doneWhen: [{ id: "crit_self", kind: "test", description: "teste", command: "bun test", required: true }],
      result: { status: "completed", summary: "feito sem evidência", verifiedBy: [] },
    });
    // etapa com referência inexistente também não conta
    insertStep(store, {
      id: "step_fake",
      planID: "plan_stag",
      projectID: project.id,
      status: "concluida",
      doneWhen: [{ id: "crit_fake", kind: "test", description: "teste", command: "bun test", required: true }],
      result: {
        status: "completed",
        verifiedBy: ["tool_evidence:evd_inexistente"],
        criteria: [{ id: "crit_fake", ok: true, verifiedBy: ["tool_evidence:evd_inexistente"] }],
      },
    });
    insertAttempt(store, {
      id: "att_f1",
      projectID: project.id,
      planID: "plan_stag",
      stepID: "step_fake",
      status: "failed",
      startedAt: NOW - 7000,
      finishedAt: NOW - 6000,
    });
    insertAttempt(store, {
      id: "att_f2",
      projectID: project.id,
      planID: "plan_stag",
      stepID: "step_fake",
      status: "started",
      startedAt: NOW - 5000,
      finishedAt: null,
    });
    insertAttempt(store, {
      id: "att_f3",
      projectID: project.id,
      planID: "plan_stag",
      stepID: "step_fake",
      status: "started",
      startedAt: NOW - 4000,
      finishedAt: null,
    });
    insertEvidence(store, {
      id: "evd_ops",
      projectID: project.id,
      tool: "edit",
      input: { path: "memd/src/a.ts" },
      createdAt: NOW - 3000,
    });

    const observation = buildProjetoHObservation(store, config, { projectID: project.id, nowMs: NOW });
    expect(observation.signals.progress.verifiable.count).toBe(0);
    expect(observation.signals.stagnation.activityObserved).toBe(true);
    expect(observation.signals.stagnation.noVerifiableProgress).toBe(true);
    expect(observation.signals.stagnation.stagnant).toBe(true);
    const stagnation = observation.alerts.find((item) => item.kind === "stagnation");
    expect(stagnation).toBeDefined();
    expect(stagnation!.evidenceRefs).toContain("plan_attempt:att_f1");
    expect(observation.reasons.reassess.some((item) => item.id === "reassess:stagnation")).toBe(true);
    expect(observation.reasons.continue.some((item) => item.id === "progress:verifiable")).toBe(false);
    assertRefsTraceable(store, project.id, observation);
  });
});

// ---------------------------------------------------------------------------
// Repetição improdutiva
// ---------------------------------------------------------------------------

describe("E11 observador Projeto H — repetição improdutiva", () => {
  test("falhas repetidas, erros recorrentes e thrash geram alertas com refs reais (sem texto bruto)", () => {
    const store = openStore();
    const config = testConfig();
    const project = seedProject(store, "prj_rep");
    insertPlan(store, { id: "plan_rep", projectID: project.id });
    insertStep(store, { id: "step_rep", planID: "plan_rep", projectID: project.id, status: "fazendo" });
    insertAttempt(store, {
      id: "att_rep1",
      projectID: project.id,
      planID: "plan_rep",
      stepID: "step_rep",
      status: "failed",
      startedAt: NOW - 6000,
      finishedAt: NOW - 5500,
    });
    insertAttempt(store, {
      id: "att_rep2",
      projectID: project.id,
      planID: "plan_rep",
      stepID: "step_rep",
      status: "failed",
      startedAt: NOW - 5000,
      finishedAt: NOW - 4500,
    });
    insertEvidence(store, {
      id: "evd_err1",
      projectID: project.id,
      tool: "bash",
      status: "error",
      input: { command: "bun test" },
      output: { error: "falha idêntica X" },
      createdAt: NOW - 4000,
    });
    insertEvidence(store, {
      id: "evd_err2",
      projectID: project.id,
      tool: "bash",
      status: "error",
      input: { command: "bun test" },
      output: { error: "falha idêntica X" },
      createdAt: NOW - 3500,
    });
    insertAttentionDecision(store, {
      id: "dec_sw1",
      projectID: project.id,
      action: "switch",
      createdAt: NOW - 3000,
    });
    insertAttentionDecision(store, {
      id: "dec_sw2",
      projectID: project.id,
      action: "switch",
      createdAt: NOW - 2500,
    });

    const observation = buildProjetoHObservation(store, config, { projectID: project.id, nowMs: NOW });
    const repetition = observation.signals.repetition;
    expect(repetition.unproductive).toBe(true);
    expect(repetition.failedAttemptsByStep).toHaveLength(1);
    expect(repetition.failedAttemptsByStep[0]!.stepID).toBe("step_rep");
    expect(repetition.failedAttemptsByStep[0]!.attemptIDs).toEqual(["att_rep1", "att_rep2"]);
    expect(repetition.repeatedErrors).toHaveLength(1);
    expect(repetition.repeatedErrors[0]!.errorHash).toMatch(/^[0-9a-f]{12}$/);
    expect(repetition.repeatedErrors[0]!.evidenceRefs).toEqual(["tool_evidence:evd_err1", "tool_evidence:evd_err2"]);
    expect(repetition.thrash.unproductive).toBe(true);
    expect(repetition.thrash.decisionIDs).toEqual(["dec_sw1", "dec_sw2"]);

    const kinds = observation.alerts.map((item) => item.kind);
    expect(kinds).toContain("unproductive_repetition");
    expect(kinds).toContain("repeated_error");
    expect(kinds).toContain("thrash");
    const repAlert = observation.alerts.find((item) => item.kind === "unproductive_repetition")!;
    expect(repAlert.evidenceRefs).toContain("plan_attempt:att_rep1");
    expect(repAlert.evidenceRefs).toContain("plan_attempt:att_rep2");

    // privacidade: texto bruto do erro não aparece no output
    expect(JSON.stringify(observation)).not.toContain("falha idêntica X");
    assertRefsTraceable(store, project.id, observation);
  });

  test("terceira falha na mesma etapa gera stopReason de limite de tentativas", () => {
    const store = openStore();
    const config = testConfig();
    const project = seedProject(store, "prj_rep_limit");
    insertPlan(store, { id: "plan_limit", projectID: project.id });
    insertStep(store, { id: "step_limit", planID: "plan_limit", projectID: project.id, status: "fazendo" });
    for (const index of [1, 2, 3]) {
      insertAttempt(store, {
        id: `att_limit${index}`,
        projectID: project.id,
        planID: "plan_limit",
        stepID: "step_limit",
        status: "failed",
        attempt: index,
        startedAt: NOW - 6000 + index * 500,
        finishedAt: NOW - 5500 + index * 500,
      });
    }
    const observation = buildProjetoHObservation(store, config, { projectID: project.id, nowMs: NOW });
    const alert = observation.alerts.find((item) => item.kind === "unproductive_repetition")!;
    expect(alert.severity).toBe("high");
    expect(alert.stopReason).toBe("etapa_atingiu_limite_de_tentativas");
    expect(observation.reasons.stop.some((item) => item.id === "stop:attempts:plan_limit:step_limit")).toBe(true);
    assertRefsTraceable(store, project.id, observation);
  });
});

// ---------------------------------------------------------------------------
// Desvio de objetivo/escopo
// ---------------------------------------------------------------------------

describe("E11 observador Projeto H — desvio de objetivo/escopo", () => {
  test("caminho observado fora do escopo declarado e snapshot de outro plano geram desvio", () => {
    const store = openStore();
    const config = testConfig();
    const project = seedProject(store, "prj_scope");
    insertPlan(store, {
      id: "plan_scope",
      projectID: project.id,
      scope: "Implementar em memd/src/cognition e memd/src/http.ts",
      goal: "Observador consultivo",
    });
    insertStep(store, {
      id: "step_scope",
      planID: "plan_scope",
      projectID: project.id,
      status: "fazendo",
      modulePaths: ["memd/src/cognition"],
    });
    insertEvidence(store, {
      id: "evd_out",
      projectID: project.id,
      tool: "edit",
      input: { path: "plugin/src/fora.ts" },
      createdAt: NOW - 2000,
    });
    insertEvidence(store, {
      id: "evd_in",
      projectID: project.id,
      tool: "edit",
      input: { path: "memd/src/cognition/ok.ts" },
      createdAt: NOW - 1900,
    });
    insertSnapshot(store, {
      id: "snap_ok",
      projectID: project.id,
      planID: "plan_scope",
      files: ["memd/src/cognition/ok.ts"],
    });
    insertSnapshot(store, {
      id: "snap_other",
      projectID: project.id,
      planID: "plan_outro",
    });

    const observation = buildProjetoHObservation(store, config, { projectID: project.id, nowMs: NOW });
    const scope = observation.signals.scope;
    expect(scope.evaluated).toBe(true);
    expect(scope.declared.scopePaths).toContain("memd/src/cognition");
    expect(scope.declared.scopePaths).toContain("memd/src/http.ts");
    expect(scope.declared.modules).toContain("memd/src/cognition");
    expect(scope.deviated).toBe(true);
    const out = scope.outOfScope.find((item) => item.path === "plugin/src/fora.ts");
    expect(out).toBeDefined();
    expect(out!.evidenceRefs).toContain("tool_evidence:evd_out");
    expect(scope.outOfScope.some((item) => item.path === "memd/src/cognition/ok.ts")).toBe(false);
    expect(scope.mismatchedSnapshots).toHaveLength(1);
    expect(scope.mismatchedSnapshots[0]!.id).toBe("snap_other");
    expect(scope.mismatchedSnapshots[0]!.activePlanID).toBe("plan_scope");

    expect(observation.alerts.some((item) => item.kind === "scope_deviation" && item.id === "scope:out_of_scope")).toBe(
      true,
    );
    expect(observation.alerts.some((item) => item.id === "scope:plan_mismatch")).toBe(true);
    expect(observation.reasons.reassess.some((item) => item.id === "reassess:scope_out_of_scope")).toBe(true);
    assertRefsTraceable(store, project.id, observation);
  });

  test("sem caminhos observados ou sem escopo declarado não há desvio fabricado", () => {
    const store = openStore();
    const config = testConfig();
    const project = seedProject(store, "prj_scope_none");
    insertPlan(store, { id: "plan_none", projectID: project.id, scope: "Sem caminhos específicos" });
    insertStep(store, { id: "step_none", planID: "plan_none", projectID: project.id, status: "fazendo" });
    const observation = buildProjetoHObservation(store, config, { projectID: project.id, nowMs: NOW });
    expect(observation.signals.scope.evaluated).toBe(false);
    expect(observation.signals.scope.deviated).toBe(false);
    expect(observation.alerts.some((item) => item.kind === "scope_deviation")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Recursos
// ---------------------------------------------------------------------------

describe("E11 observador Projeto H — recursos", () => {
  test("agrega tokens, custo, latência, ferramentas e orçamento auxiliar com refs reais", () => {
    const store = openStore();
    const config = testConfig({ maxAuxTokensPerDay: 1000, maxAuxCallsPerDay: 2 });
    const project = seedProject(store, "prj_res");
    insertModelCall(store, {
      id: "m_primary",
      projectID: project.id,
      kind: "primary",
      ts: NOW - 1000,
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0.002,
      latencyMs: 100,
    });
    insertModelCall(store, {
      id: "m_aux1",
      projectID: project.id,
      kind: "aux",
      ts: NOW - 2000,
      inputTokens: 400,
      outputTokens: 100,
      costUsd: 0.001,
      latencyMs: 200,
    });
    insertModelCall(store, {
      id: "m_aux2",
      projectID: project.id,
      kind: "aux",
      ts: NOW - 1500,
      inputTokens: 300,
      outputTokens: 100,
      costUsd: 0.001,
      latencyMs: 300,
    });
    insertEvidence(store, {
      id: "evd_res_ok",
      projectID: project.id,
      tool: "bash",
      status: "completed",
      input: { command: "bun test" },
      output: { exitCode: 0 },
      createdAt: NOW - 1200,
    });

    const observation = buildProjetoHObservation(store, config, { projectID: project.id, nowMs: NOW });
    const resources = observation.signals.resources;
    expect(resources.calls).toBe(3);
    expect(resources.tokens.input).toBe(800);
    expect(resources.tokens.output).toBe(250);
    expect(resources.tokens.total).toBe(1050);
    expect(resources.costUsd).toBeCloseTo(0.004, 6);
    expect(resources.avgLatencyMs).toBe(200);
    expect(resources.byKind.primary?.calls).toBe(1);
    expect(resources.byKind.aux?.calls).toBe(2);
    expect(resources.tools.total).toBe(1);
    expect(resources.tools.completed).toBe(1);
    expect(resources.auxBudget.exceeded).toBe(true);
    expect(resources.auxBudget.warn).toBe(true);
    expect(resources.auxBudget.dayCalls).toBe(2);
    expect(resources.auxBudget.dayTokens).toBe(900);
    expect(resources.evidenceRefs).toContain("model_call:m_primary");

    const alert = observation.alerts.find((item) => item.kind === "resource_pressure");
    expect(alert).toBeDefined();
    expect(alert!.severity).toBe("high");
    expect(alert!.stopReason).toBe("orcamento_auxiliar_excedido");
    expect(alert!.evidenceRefs).toContain("model_call:m_aux1");
    expect(alert!.evidenceRefs).toContain("model_call:m_aux2");
    assertRefsTraceable(store, project.id, observation);
  });
});

// ---------------------------------------------------------------------------
// Privacidade / sanitização
// ---------------------------------------------------------------------------

describe("E11 observador Projeto H — privacidade e sanitização", () => {
  test("segredos e textos sensíveis de notas/slots/comandos/erros/sinais não aparecem no output", () => {
    const store = openStore();
    const config = testConfig();
    const project = seedProject(store, "prj_priv");
    const secret = "sk-ABCDEFGHIJKLMNOPQRSTUV1234567890";
    const sensitiveUser = "SEGREDO_USUARIO_XYZ";
    const sensitiveCommand = "SEGREDO_COMANDO_XYZ";
    const sensitiveError = "SEGREDO_ERRO_XYZ";
    const sensitiveReason = "SEGREDO_REASON_XYZ";
    const sensitiveSignal = "SEGREDO_SIGNAL_XYZ";
    const sensitiveSnapshot = "SEGREDO_SNAPSHOT_XYZ";
    const sensitiveSummary = "SEGREDO_SUMMARY_XYZ";

    store.run(
      "INSERT INTO notes(id, project_id, type, statement, created_at, updated_at) VALUES('note_priv', ?, 'fato', ?, ?, ?)",
      [project.id, `nota com ${secret} e ${sensitiveUser}`, NOW, NOW],
    );
    store.run(
      `INSERT INTO slots(id, project_id, session_id, ts, user_text, assistant_text, commands_json, created_at)
       VALUES('slot_priv', ?, 'ses_e11', ?, ?, 'resposta', ?, ?)`,
      [project.id, NOW - 1000, sensitiveUser, JSON.stringify([`echo ${secret}`]), NOW - 1000],
    );
    insertPlan(store, {
      id: "plan_priv",
      projectID: project.id,
      title: "Plano seguro",
      goal: `Objetivo com segredo ${secret}`,
      scope: "Atuar em memd/src/cognition",
      acceptance: "Aceite",
    });
    insertStep(store, {
      id: "step_priv",
      planID: "plan_priv",
      projectID: project.id,
      status: "fazendo",
      modulePaths: ["memd/src/cognition"],
      result: { status: "completed", summary: sensitiveSummary },
    });
    insertEvidence(store, {
      id: "evd_cmd",
      projectID: project.id,
      tool: "bash",
      status: "error",
      input: { command: `echo ${sensitiveCommand} ${secret}`, path: "memd/src/cognition/x.ts" },
      output: { error: `${sensitiveError} ${secret}` },
      createdAt: NOW - 3000,
    });
    insertEvidence(store, {
      id: "evd_cmd2",
      projectID: project.id,
      tool: "bash",
      status: "error",
      input: { command: `echo ${sensitiveCommand} ${secret}`, path: "memd/src/cognition/x.ts" },
      output: { error: `${sensitiveError} ${secret}` },
      createdAt: NOW - 2900,
    });
    insertAttentionDecision(store, {
      id: "dec_priv",
      projectID: project.id,
      action: "reconsider",
      reason: sensitiveReason,
      createdAt: NOW - 2800,
    });
    insertAttentionSignal(store, {
      id: "sig_priv",
      projectID: project.id,
      kind: "stalled",
      severity: "high",
      message: sensitiveSignal,
    });
    insertSnapshot(store, {
      id: "snap_priv",
      projectID: project.id,
      planID: "plan_priv",
      files: ["memd/src/cognition/x.ts"],
      title: sensitiveSnapshot,
    });

    const observation = buildProjetoHObservation(store, config, { projectID: project.id, nowMs: NOW });
    const json = JSON.stringify(observation);
    const text = renderProjetoHObservationText(observation);

    for (const needle of [
      secret,
      sensitiveUser,
      sensitiveCommand,
      sensitiveError,
      sensitiveReason,
      sensitiveSignal,
      sensitiveSnapshot,
      sensitiveSummary,
    ]) {
      expect(json).not.toContain(needle);
      expect(text).not.toContain(needle);
    }
    // segredo redigido em texto/diagnóstico, mantendo o sinal
    expect(observation.signals.scope.plan?.goal).toContain("[redigido]");
    // erro recorrente exposto apenas por hash
    expect(observation.signals.repetition.repeatedErrors).toHaveLength(1);
    expect(observation.signals.repetition.repeatedErrors[0]!.errorHash).toMatch(/^[0-9a-f]{12}$/);
    assertRefsTraceable(store, project.id, observation);
  });
});

// ---------------------------------------------------------------------------
// Somente leitura (módulo e rota)
// ---------------------------------------------------------------------------

function seedReadOnlyFixture(store: Store, projectID: string): void {
  insertPlan(store, { id: "plan_ro", projectID, scope: "memd/src/cognition" });
  insertStep(store, {
    id: "step_ro",
    planID: "plan_ro",
    projectID,
    status: "fazendo",
    modulePaths: ["memd/src/cognition"],
  });
  insertState(store, { projectID, state: "FOCUS", activeWorkID: "step:plan_ro:step_ro" });
  insertAttentionDecision(store, { id: "dec_ro1", projectID, action: "select", createdAt: NOW - 5000 });
  insertAttentionDecision(store, { id: "dec_ro2", projectID, action: "continue", progressDelta: 0.1, createdAt: NOW - 4000 });
  insertAttempt(store, {
    id: "att_ro",
    projectID,
    planID: "plan_ro",
    stepID: "step_ro",
    status: "started",
    finishedAt: null,
  });
  insertEvidence(store, {
    id: "evd_ro",
    projectID,
    tool: "edit",
    input: { path: "memd/src/cognition/x.ts" },
    createdAt: NOW - 3000,
  });
  insertModelCall(store, { id: "m_ro", projectID, kind: "primary", ts: NOW - 2000, inputTokens: 10, outputTokens: 5 });
  insertSnapshot(store, {
    id: "snap_ro",
    projectID,
    planID: "plan_ro",
    files: ["memd/src/cognition/x.ts"],
  });
  insertAttentionSignal(store, { id: "sig_ro", projectID, kind: "stalled", severity: "warn" });
}

describe("E11 observador Projeto H — somente leitura", () => {
  test("módulo não altera o banco (snapshot antes/depois idêntico)", () => {
    const store = openStore();
    const config = testConfig();
    const project = seedProject(store, "prj_ro");
    seedReadOnlyFixture(store, project.id);
    const before = dbSnapshot(store);
    const observation = buildProjetoHObservation(store, config, { projectID: project.id, nowMs: NOW });
    renderProjetoHObservationText(observation);
    buildProjetoHObservation(store, config, { projectID: project.id, nowMs: NOW + 5000 });
    const after = dbSnapshot(store);
    expect(after).toBe(before);
    expect(observation.observer.applied).toBe(false);
    expect(observation.observer.readOnly).toBe(true);
  });

  test("rota GET autenticada não altera o banco", async () => {
    const store = openStore();
    const config = testConfig();
    const server = createApi({ store, config });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    const token = readFileSync(config.tokenFile, "utf8").trim();
    const project = seedProject(store, "prj_ro_http");
    seedReadOnlyFixture(store, project.id);

    const before = dbSnapshot(store);
    const response = await fetch(
      `${base}/v1/cognition/projeto-h/observe?projectID=${encodeURIComponent(project.id)}&nowMs=${NOW}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      observation: ProjetoHObservation;
      text: string;
      tokens: number;
    };
    expect(body.observation.observer.authority).toBe("none");
    expect(body.observation.observer.applied).toBe(false);
    expect(body.tokens).toBeGreaterThan(0);
    expect(body.text).toContain("Projeto H");
    const after = dbSnapshot(store);
    expect(after).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// Rota: auth, validação e paridade com o módulo
// ---------------------------------------------------------------------------

describe("E11 observador Projeto H — rota GET /v1/cognition/projeto-h/observe", () => {
  async function startHttp() {
    const store = openStore();
    const config = testConfig();
    const server = createApi({ store, config });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    const token = readFileSync(config.tokenFile, "utf8").trim();
    const get = (path: string, withAuth = true) =>
      fetch(`${base}${path}`, withAuth ? { headers: { authorization: `Bearer ${token}` } } : undefined);
    return { store, config, get, token };
  }

  test("sem bearer retorna 401; sem projectID retorna 400; projeto inexistente 404; parâmetros inválidos 400", async () => {
    const ctx = await startHttp();
    const noAuth = await ctx.get("/v1/cognition/projeto-h/observe?projectID=prj_x", false);
    expect(noAuth.status).toBe(401);
    expect(((await noAuth.json()) as { error?: string }).error).toBe("unauthorized");

    const missing = await ctx.get("/v1/cognition/projeto-h/observe");
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error?: string }).error).toBe("projectID_obrigatorio");

    const unknown = await ctx.get("/v1/cognition/projeto-h/observe?projectID=prj_inexistente");
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error?: string }).error).toBe("projeto_inexistente");

    const project = seedProject(ctx.store, "prj_http_valid");
    const badDays = await ctx.get(
      `/v1/cognition/projeto-h/observe?projectID=${encodeURIComponent(project.id)}&days=0`,
    );
    expect(badDays.status).toBe(400);
    expect(((await badDays.json()) as { error?: string }).error).toBe("days_invalido");

    const badNow = await ctx.get(
      `/v1/cognition/projeto-h/observe?projectID=${encodeURIComponent(project.id)}&nowMs=abc`,
    );
    expect(badNow.status).toBe(400);
    expect(((await badNow.json()) as { error?: string }).error).toBe("nowMs_invalido");
  });

  test("sessão de outro projeto retorna 403; resposta coincide com o módulo e é determinística", async () => {
    const ctx = await startHttp();
    const projectA = seedProject(ctx.store, "prj_http_a", "ses_http_a");
    const projectB = seedProject(ctx.store, "prj_http_b", "ses_http_b");
    insertPlan(ctx.store, { id: "plan_http", projectID: projectA.id, scope: "memd/src/cognition" });
    insertStep(ctx.store, {
      id: "step_http",
      planID: "plan_http",
      projectID: projectA.id,
      status: "fazendo",
      modulePaths: ["memd/src/cognition"],
    });

    const mismatch = await ctx.get(
      `/v1/cognition/projeto-h/observe?projectID=${encodeURIComponent(projectA.id)}&sessionID=${encodeURIComponent("ses_http_b")}`,
    );
    expect(mismatch.status).toBe(403);
    expect(((await mismatch.json()) as { error?: string }).error).toBe("session_projeto_divergente");

    const response = await ctx.get(
      `/v1/cognition/projeto-h/observe?projectID=${encodeURIComponent(projectA.id)}&nowMs=${NOW}`,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { projectID: string; observation: ProjetoHObservation; text: string; tokens: number };
    expect(body.projectID).toBe(projectA.id);
    expect(body.observation.observer.mode).toBe("observation");
    expect(body.observation.observer.authority).toBe("none");
    expect(body.observation.observer.applied).toBe(false);

    const direct = buildProjetoHObservation(ctx.store, ctx.config, { projectID: projectA.id, nowMs: NOW });
    expect(body.observation.hash).toBe(direct.hash);
    expect(body.observation.manifestID).toBe(direct.manifestID);
    expect(JSON.stringify(body.observation)).toBe(JSON.stringify(direct));

    const again = await ctx.get(
      `/v1/cognition/projeto-h/observe?projectID=${encodeURIComponent(projectA.id)}&nowMs=${NOW}`,
    );
    const bodyAgain = (await again.json()) as { observation: ProjetoHObservation };
    expect(bodyAgain.observation.hash).toBe(body.observation.hash);

    // projeto B não é afetado por nada do projeto A
    const other = await ctx.get(
      `/v1/cognition/projeto-h/observe?projectID=${encodeURIComponent(projectB.id)}&nowMs=${NOW}`,
    );
    expect(other.status).toBe(200);
    const otherBody = (await other.json()) as { observation: ProjetoHObservation };
    expect(otherBody.observation.alerts).toEqual([]);
    expect(otherBody.observation.signals.scope.plan).toBeNull();
  });
});
