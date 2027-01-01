import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, type Config } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import { createPlan, updatePlanStep } from "../src/core/plans.ts";
import { upsertTask } from "../src/core/tasks.ts";
import {
  ackAttentionSignal,
  canTransition,
  exploreAttention,
  getAttentionMetrics,
  getAttentionState,
  listAttentionSignals,
  scanAttentionSignals,
  listAttentionCandidates,
  listAttentionDecisions,
  listTaskSnapshots,
  observeAttention,
  reassessAttention,
  reconcileAttentionState,
  resumeAttention,
  selectAttention,
  suspendAttention,
} from "../src/core/attention.ts";
import { createMission } from "../src/cognition/cos.ts";
import { runCognitiveCycle } from "../src/cognition/uce.ts";
import { checkDatabaseIntegrity } from "../src/core/schema-integrity.ts";
import { backupDatabase, verifyBackup } from "../src/core/backup.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (!fn) continue;
    try {
      fn();
    } catch {
      // ignore
    }
  }
});

function gitInit(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "init\n");
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@local", "commit", "-q", "-m", "init"]);
}

function commitFile(dir: string, name: string, content = "change\n"): void {
  writeFileSync(join(dir, name), content);
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@local", "commit", "-q", "-m", `add ${name}`]);
}

function baseConfig(): Config {
  const config = defaultConfig();
  config.attention = {
    ...config.attention,
    neural: { ...config.attention.neural, enabled: false, shadow: true, rl: { ...config.attention.neural.rl, enabled: false } },
  };
  config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
  config.rag = { ...config.rag, enabled: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.llm = { ...config.llm, enabled: false };
  config.git = { ...config.git, enabled: false };
  config.embeddings = { ...config.embeddings, mode: "off" };
  return config;
}

interface StepSpec {
  title: string;
  files?: string[];
  doneWhen?: Array<{ id: string; kind: "file_exists"; description: string; path: string }>;
}

function setup(options: {
  prefix?: string;
  projectID?: string;
  sessionID?: string;
  dbPath?: string;
  steps?: StepSpec[];
  directory?: string;
} = {}) {
  const tmp = mkdtempSync(join(tmpdir(), options.prefix ?? "memoria-e8-"));
  cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
  const directory = options.directory ?? tmp;
  mkdirSync(directory, { recursive: true });
  if (directory === tmp) gitInit(tmp);
  const config = baseConfig();
  const dbPath = options.dbPath ?? ":memory:";
  const store = new Store(dbPath);
  let closed = false;
  cleanups.push(() => {
    if (closed) return;
    closed = true;
    try {
      store.close();
    } catch {
      // ignore
    }
  });
  const projectID = options.projectID ?? `prj_${Math.random().toString(16).slice(2, 10)}`;
  const sessionID = options.sessionID ?? "ses_e8";
  const agent = "software-engineer";
  const project = ensureProject(store, { id: projectID, directory });
  ensureSession(store, { sessionID, projectID, directory });
  const steps = options.steps ?? [{ title: "Etapa A" }, { title: "Etapa B" }, { title: "Etapa C" }];
  const plan = createPlan(store, {
    projectID,
    sessionID,
    title: "Plano E8",
    goal: "Validar integridade da atenção",
    steps: steps.map((step) => ({
      title: step.title,
      ...(step.files ? { files: step.files } : {}),
      ...(step.doneWhen ? { doneWhen: step.doneWhen } : {}),
    })),
  });
  const work = (index: number): string => `step:${plan.id}:${plan.steps[index]!.id}`;
  const session = { projectID, sessionID, agent };
  return { tmp, directory, config, store, dbPath, project, plan, sessionID, agent, session, work };
}

describe("E8 Rodada A — integridade da atenção (T8.1–T8.22, T8.25–T8.30, T8.37–T8.40)", () => {
  test("T8.1 estado inicial OBSERVE sem foco/decision e guard canTransition", () => {
    const ctx = setup();
    const info = getAttentionState(ctx.store, ctx.config, ctx.session);
    expect(info.state.state).toBe("OBSERVE");
    expect(info.state.activeWorkID).toBeNull();
    expect(info.state.explorationCount).toBe(0);
    expect(listAttentionDecisions(ctx.store, ctx.project.id)).toEqual([]);
    expect(canTransition("OBSERVE", "select")).toBe(true);
    expect(canTransition("SUSPEND", "resume")).toBe(true);
    expect(canTransition("OBSERVE", "continue")).toBe(false);
    expect(canTransition("REASSESS", "select")).toBe(true);
  });

  test("T8.2 seleção válida de candidato executável", () => {
    const ctx = setup();
    const candidates = listAttentionCandidates(ctx.store, ctx.config, ctx.session);
    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates.every((item) => typeof item.executable === "boolean")).toBe(true);
    const res = selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.state.state).toBe("FOCUS");
    expect(res.state.activeWorkID).toBe(ctx.work(0));
    expect(res.candidate.executable).toBe(true);
    expect(res.candidate.eligibility).toBe("executavel");
    const decisions = listAttentionDecisions(ctx.store, ctx.project.id);
    expect(decisions[0]?.action).toBe("select");
    expect(decisions[0]?.toState).toBe("FOCUS");
  });

  test("T8.3 candidato inexistente/fora da janela rejeitado sem mutação", () => {
    const ctx = setup();
    const res = selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: `step:${ctx.plan.id}:nao_existe` });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("trabalho_inexistente_ou_fora_da_janela");
    expect(getAttentionState(ctx.store, ctx.config, ctx.session).state.state).toBe("OBSERVE");
    expect(listAttentionDecisions(ctx.store, ctx.project.id)).toEqual([]);
  });

  test("T8.4 dependência pendente não é executável; seleção automática escolhe executável; bloqueada crítica requer investigação", () => {
    const ctx = setup();
    const [a, b] = ctx.plan.steps;
    updatePlanStep(ctx.store, ctx.project.id, ctx.plan.id, a!.id, { dependsOn: [b!.id] });
    const candidates = listAttentionCandidates(ctx.store, ctx.config, ctx.session);
    const candA = candidates.find((item) => item.workID === ctx.work(0))!;
    expect(candA.eligibility).toBe("aguardando_dependencia");
    expect(candA.executable).toBe(false);
    const blocked = selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error).toBe("trabalho_nao_executavel");
    const auto = selectAttention(ctx.store, ctx.config, ctx.session);
    expect(auto.ok).toBe(true);
    if (auto.ok) expect(auto.candidate.workID).toBe(ctx.work(1));

    const criticalStep = ctx.plan.steps[2]!;
    updatePlanStep(ctx.store, ctx.project.id, ctx.plan.id, criticalStep.id, {
      title: "Corrigir perda de dados crítica",
      status: "bloqueada",
    });
    const critWork = ctx.work(2);
    const critCand = listAttentionCandidates(ctx.store, ctx.config, ctx.session).find(
      (item) => item.workID === critWork,
    );
    expect(critCand).toBeDefined();
    expect(critCand!.executable).toBe(false);
    expect(critCand!.eligibility).toBe("requer_investigacao");
  });

  test("T8.5 suspensão válida persiste snapshot/contexto/checkpoint e decision", () => {
    const ctx = setup();
    expect(selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) }).ok).toBe(true);
    const res = suspendAttention(ctx.store, ctx.config, {
      ...ctx.session,
      checkpoint: "ck principal",
      reason: "priorizar dependência",
      resumeWhen: ["dependência concluída"],
      nextAction: "retomar etapa A",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.state.state).toBe("SUSPEND");
    expect(res.state.activeWorkID).toBeNull();
    expect(res.snapshot.status).toBe("suspenso");
    expect(res.snapshot.nextAction).toBe("retomar etapa A");
    expect(res.snapshot.pauseReason).toBe("priorizar dependência");
    expect(res.snapshot.resumeWhen).toEqual(["dependência concluída"]);
    expect(res.snapshot.context.objective).toBeTruthy();
    expect(ctx.store.get<{ checkpoint: string }>("SELECT checkpoint FROM plans WHERE id = ?", [ctx.plan.id])?.checkpoint).toBe("ck principal");
    const decisions = listAttentionDecisions(ctx.store, ctx.project.id);
    expect(decisions[0]?.action).toBe("suspend");
    expect(decisions[0]?.toState).toBe("SUSPEND");
  });

  test("T8.6 suspensão sem checkpoint rejeitada sem mutação parcial", () => {
    const ctx = setup();
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    const decisionsBefore = listAttentionDecisions(ctx.store, ctx.project.id).length;
    const res = suspendAttention(ctx.store, ctx.config, { ...ctx.session, reason: "sem ck" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("checkpoint_obrigatorio");
    const state = getAttentionState(ctx.store, ctx.config, ctx.session).state;
    expect(state.state).toBe("FOCUS");
    expect(state.activeWorkID).toBe(ctx.work(0));
    expect(listTaskSnapshots(ctx.store, ctx.project.id, { status: "suspenso" })).toEqual([]);
    expect(listAttentionDecisions(ctx.store, ctx.project.id).length).toBe(decisionsBefore);
    expect(ctx.store.get<{ checkpoint: string }>("SELECT checkpoint FROM plans WHERE id = ?", [ctx.plan.id])?.checkpoint ?? "").toBe("");
  });

  test("T8.7 limite de suspensões rejeita sem alterar checkpoint/estado/snapshot/decisions/RL", () => {
    const ctx = setup();
    const limited = { ...ctx.config, attention: { ...ctx.config.attention, maxSuspendedPerAgent: 1 } };
    selectAttention(ctx.store, limited, { ...ctx.session, workID: ctx.work(0) });
    expect(suspendAttention(ctx.store, limited, { ...ctx.session, checkpoint: "ck1", reason: "pausa 1" }).ok).toBe(true);
    expect(selectAttention(ctx.store, limited, { ...ctx.session, workID: ctx.work(1) }).ok).toBe(true);
    const decisionsBefore = listAttentionDecisions(ctx.store, ctx.project.id).length;
    const rlBefore = JSON.stringify(ctx.store.all("SELECT * FROM attention_rl_state"));
    const res = suspendAttention(ctx.store, limited, { ...ctx.session, checkpoint: "ck2", reason: "pausa 2" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("limite_tarefas_suspensas");
    const state = getAttentionState(ctx.store, limited, ctx.session).state;
    expect(state.state).toBe("FOCUS");
    expect(state.activeWorkID).toBe(ctx.work(1));
    expect(ctx.store.get<{ checkpoint: string }>("SELECT checkpoint FROM plans WHERE id = ?", [ctx.plan.id])?.checkpoint).toBe("ck1");
    expect(listTaskSnapshots(ctx.store, ctx.project.id, { status: "suspenso", sessionID: ctx.sessionID, agent: ctx.agent })).toHaveLength(1);
    expect(listAttentionDecisions(ctx.store, ctx.project.id).length).toBe(decisionsBefore);
    expect(JSON.stringify(ctx.store.all("SELECT * FROM attention_rl_state"))).toBe(rlBefore);
  });

  test("T8.8 retomada válida restaura FOCUS/snapshot retomado/freshness atual", () => {
    const ctx = setup();
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    suspendAttention(ctx.store, ctx.config, { ...ctx.session, checkpoint: "ck", reason: "pausa" });
    const res = resumeAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.state.state).toBe("FOCUS");
    expect(res.state.activeWorkID).toBe(ctx.work(0));
    expect(res.snapshot.status).toBe("retomado");
    expect(res.stale).toBe(false);
    expect(res.freshness).toBe("atual");
    const decisions = listAttentionDecisions(ctx.store, ctx.project.id);
    expect(decisions[0]?.action).toBe("resume");
    expect(decisions[0]?.fromState).toBe("SUSPEND");
    expect(decisions[0]?.toState).toBe("FOCUS");
  });

  test("T8.9 retomada inexistente falha sem alterar estado/snapshot", () => {
    const ctx = setup();
    const none = resumeAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.error).toBe("nenhuma_tarefa_suspensa");
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    suspendAttention(ctx.store, ctx.config, { ...ctx.session, checkpoint: "ck", reason: "pausa" });
    const decisionsBefore = listAttentionDecisions(ctx.store, ctx.project.id).length;
    const missing = resumeAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(1) });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toBe("nenhuma_tarefa_suspensa");
    const state = getAttentionState(ctx.store, ctx.config, ctx.session).state;
    expect(state.state).toBe("SUSPEND");
    expect(listTaskSnapshots(ctx.store, ctx.project.id, { status: "suspenso", workID: ctx.work(0), sessionID: ctx.sessionID, agent: ctx.agent })).toHaveLength(1);
    expect(listAttentionDecisions(ctx.store, ctx.project.id).length).toBe(decisionsBefore);
  });

  test("T8.10 retomada com commit alterado fica stale/desatualizado", () => {
    const ctx = setup();
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    suspendAttention(ctx.store, ctx.config, { ...ctx.session, checkpoint: "ck", reason: "pausa" });
    commitFile(ctx.directory, "changed.txt");
    const res = resumeAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.stale).toBe(true);
    expect(res.freshness).toBe("desatualizado");
    expect(res.snapshot.freshness).toBe("desatualizado");
  });

  test("T8.11 retomada com alteração local sem novo commit fica stale/desatualizado", () => {
    const ctx = setup({ steps: [{ title: "Etapa com arquivo", files: ["src/a.ts"] }] });
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    suspendAttention(ctx.store, ctx.config, { ...ctx.session, checkpoint: "ck", reason: "pausa" });
    mkdirSync(join(ctx.directory, "src"), { recursive: true });
    writeFileSync(join(ctx.directory, "src", "a.ts"), "local change\n");
    const res = resumeAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.stale).toBe(true);
    expect(res.freshness).toBe("desatualizado");
  });

  test("T8.12 troca abaixo da histerese mantém foco ativo", () => {
    const ctx = setup();
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    const res = selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(1) });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.switched).toBe(false);
    expect(res.candidate.workID).toBe(ctx.work(0));
    expect(getAttentionState(ctx.store, ctx.config, ctx.session).state.activeWorkID).toBe(ctx.work(0));
  });

  test("T8.13 troca acima da histerese exige checkpoint e cria snapshot do antigo", () => {
    const ctx = setup({
      steps: [
        { title: "Etapa ativa" },
        { title: "Etapa alternativa" },
        { title: "Dep 1" },
        { title: "Dep 2" },
        { title: "Dep 3" },
      ],
    });
    const alt = ctx.plan.steps[1]!;
    for (const index of [2, 3, 4]) {
      updatePlanStep(ctx.store, ctx.project.id, ctx.plan.id, ctx.plan.steps[index]!.id, { dependsOn: [alt.id] });
    }
    const cfg = { ...ctx.config, attention: { ...ctx.config.attention, hysteresis: 5 } };
    selectAttention(ctx.store, cfg, { ...ctx.session, workID: ctx.work(0) });
    const noCk = selectAttention(ctx.store, cfg, { ...ctx.session, workID: ctx.work(1) });
    expect(noCk.ok).toBe(false);
    if (!noCk.ok) expect(noCk.error).toBe("checkpoint_obrigatorio");
    const switched = selectAttention(ctx.store, cfg, { ...ctx.session, workID: ctx.work(1), checkpoint: "troca produtiva" });
    expect(switched.ok).toBe(true);
    if (!switched.ok) return;
    expect(switched.switched).toBe(true);
    expect(switched.candidate.workID).toBe(ctx.work(1));
    expect(switched.state.state).toBe("FOCUS");
    const snapshots = listTaskSnapshots(ctx.store, ctx.project.id, { status: "suspenso", sessionID: ctx.sessionID, agent: ctx.agent });
    expect(snapshots.some((item) => item.workID === ctx.work(0) && item.pauseReason === "troca de foco")).toBe(true);
  });

  test("T8.14 interrupção crítica sobrepõe histerese; crítica bloqueada não é executável", () => {
    const ctx = setup({
      steps: [{ title: "Etapa normal" }, { title: "Corrigir perda de dados crítica" }],
    });
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    const switched = selectAttention(ctx.store, ctx.config, {
      ...ctx.session,
      workID: ctx.work(1),
      checkpoint: "interrupção crítica",
    });
    expect(switched.ok).toBe(true);
    if (switched.ok) {
      expect(switched.candidate.critical).toBe(true);
      expect(switched.candidate.workID).toBe(ctx.work(1));
    }
    const blockedPlan = createPlan(ctx.store, {
      projectID: ctx.project.id,
      sessionID: ctx.sessionID,
      title: "Plano bloqueado",
      goal: "Crítico bloqueado",
      steps: [{ title: "Corrigir perda de dados crítica" }],
    });
    const blockedStep = blockedPlan.steps[0]!;
    updatePlanStep(ctx.store, ctx.project.id, blockedPlan.id, blockedStep.id, { status: "bloqueada" });
    // O plano ativo mais recente passa a ser o bloqueado.
    const candidates = listAttentionCandidates(ctx.store, ctx.config, ctx.session);
    const blockedCand = candidates.find((item) => item.workID === `step:${blockedPlan.id}:${blockedStep.id}`);
    expect(blockedCand).toBeDefined();
    expect(blockedCand!.executable).toBe(false);
    expect(["requer_investigacao", "bloqueado"]).toContain(blockedCand!.eligibility);
    const rejected = selectAttention(ctx.store, ctx.config, {
      ...ctx.session,
      workID: `step:${blockedPlan.id}:${blockedStep.id}`,
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error).toBe("trabalho_nao_executavel");
  });

  test("T8.15 troca sem checkpoint rejeitada sem snapshot/estado parcial", () => {
    const ctx = setup();
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    const decisionsBefore = listAttentionDecisions(ctx.store, ctx.project.id).length;
    const res = selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(1), force: true });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("checkpoint_obrigatorio");
    const state = getAttentionState(ctx.store, ctx.config, ctx.session).state;
    expect(state.state).toBe("FOCUS");
    expect(state.activeWorkID).toBe(ctx.work(0));
    expect(listTaskSnapshots(ctx.store, ctx.project.id, { status: "suspenso" })).toEqual([]);
    expect(listAttentionDecisions(ctx.store, ctx.project.id).length).toBe(decisionsBefore);
  });

  test("T8.16 alternância repetitiva mantém estado consistente e sem duplicar snapshots", () => {
    const ctx = setup();
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    for (let i = 0; i < 4; i++) {
      const target = ctx.work((i + 1) % 2);
      const res = selectAttention(ctx.store, ctx.config, {
        ...ctx.session,
        workID: target,
        checkpoint: `troca ${i}`,
        force: true,
      });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.state.activeWorkID).toBe(target);
    }
    const state = getAttentionState(ctx.store, ctx.config, ctx.session).state;
    expect(state.state).toBe("FOCUS");
    expect(state.activeWorkID).toBe(ctx.work(0));
    const snapshots = listTaskSnapshots(ctx.store, ctx.project.id, { sessionID: ctx.sessionID, agent: ctx.agent });
    expect(snapshots.filter((item) => item.workID === ctx.work(0)).length).toBeLessThanOrEqual(1);
    expect(snapshots.filter((item) => item.workID === ctx.work(1)).length).toBeLessThanOrEqual(1);
    const decisions = listAttentionDecisions(ctx.store, ctx.project.id);
    expect(decisions.filter((item) => item.action === "switch").length).toBe(4);
  });

  test("T8.17 progresso verificado mantém FOCUS/continue e zera contador", () => {
    const ctx = setup({
      steps: [{ title: "Criar artefato", doneWhen: [{ id: "out", kind: "file_exists", description: "out existe", path: "out.txt" }] }],
    });
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    writeFileSync(join(ctx.directory, "out.txt"), "ok\n");
    const res = reassessAttention(ctx.store, ctx.config, ctx.session);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.progressDelta).toBeGreaterThan(0.9);
    expect(res.decision).toBe("continue");
    expect(res.state.state).toBe("FOCUS");
    expect(res.state.reassessWithoutProgress).toBe(0);
  });

  test("T8.18 ausência de progresso leva a reconsider/REASSESS após ciclos configurados", () => {
    const ctx = setup();
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    const r1 = reassessAttention(ctx.store, ctx.config, ctx.session);
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.decision).toBe("continue");
      expect(r1.state.reassessWithoutProgress).toBe(1);
    }
    const r2 = reassessAttention(ctx.store, ctx.config, ctx.session);
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.decision).toBe("reconsider");
      expect(r2.state.state).toBe("REASSESS");
      expect(r2.state.reassessWithoutProgress).toBe(2);
    }
  });

  test("T8.19 reavaliação após tentativas sem progresso registra continue/reconsider e bloqueia reavaliar em REASSESS", () => {
    const ctx = setup();
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    reassessAttention(ctx.store, ctx.config, ctx.session);
    reassessAttention(ctx.store, ctx.config, ctx.session);
    const blocked = reassessAttention(ctx.store, ctx.config, ctx.session);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error).toBe("estado_invalido_para_reavaliar");
    const actions = listAttentionDecisions(ctx.store, ctx.project.id).map((item) => item.action);
    expect(actions).toContain("continue");
    expect(actions).toContain("reconsider");
    expect(getAttentionState(ctx.store, ctx.config, ctx.session).state.state).toBe("REASSESS");
  });

  test("T8.20 exploração válida incrementa orçamento e estado EXPLORE", () => {
    const ctx = setup();
    const res = exploreAttention(ctx.store, ctx.config, ctx.session);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.state.state).toBe("EXPLORE");
    expect(res.explorationCount).toBe(1);
    expect(res.budget).toBe(ctx.config.attention.explorationBudget);
    expect(listAttentionDecisions(ctx.store, ctx.project.id).some((d) => d.action === "explore")).toBe(true);
  });

  test("T8.21 orçamento de exploração esgotado rejeita sem incrementar", () => {
    const ctx = setup();
    const cfg = { ...ctx.config, attention: { ...ctx.config.attention, explorationBudget: 2 } };
    expect(exploreAttention(ctx.store, cfg, ctx.session).ok).toBe(true);
    expect(exploreAttention(ctx.store, cfg, ctx.session).ok).toBe(true);
    const res = exploreAttention(ctx.store, cfg, ctx.session);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("orcamento_exploracao_excedido");
    const state = getAttentionState(ctx.store, cfg, ctx.session).state;
    expect(state.state).toBe("EXPLORE");
    expect(state.explorationCount).toBe(2);
  });

  test("T8.22 exploração preserva foco anterior (activeWorkID/progresso)", () => {
    const ctx = setup();
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    const before = getAttentionState(ctx.store, ctx.config, ctx.session).state;
    const res = exploreAttention(ctx.store, ctx.config, ctx.session);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.state.state).toBe("EXPLORE");
    expect(res.state.activeWorkID).toBe(before.activeWorkID);
    expect(res.state.activeProgress).toBe(before.activeProgress);
  });

  test("T8.25 isolamento entre sessões (snapshots/estados não vazam)", () => {
    const ctx = setup();
    ensureSession(ctx.store, { sessionID: "ses_outra", projectID: ctx.project.id, directory: ctx.directory });
    const other = { projectID: ctx.project.id, sessionID: "ses_outra", agent: ctx.agent };
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    suspendAttention(ctx.store, ctx.config, { ...ctx.session, checkpoint: "ck", reason: "pausa" });
    expect(listTaskSnapshots(ctx.store, ctx.project.id, { status: "suspenso", sessionID: other.sessionID, agent: other.agent })).toEqual([]);
    const none = resumeAttention(ctx.store, ctx.config, { ...other, workID: ctx.work(0) });
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.error).toBe("nenhuma_tarefa_suspensa");
    expect(getAttentionState(ctx.store, ctx.config, ctx.session).state.state).toBe("SUSPEND");
    expect(selectAttention(ctx.store, ctx.config, { ...other, workID: ctx.work(0) }).ok).toBe(true);
    expect(getAttentionState(ctx.store, ctx.config, ctx.session).state.state).toBe("SUSPEND");
  });

  test("T8.26 isolamento entre projetos", () => {
    const ctx = setup();
    const otherDir = mkdtempSync(join(tmpdir(), "memoria-e8-other-"));
    cleanups.push(() => rmSync(otherDir, { recursive: true, force: true }));
    gitInit(otherDir);
    const projectB = ensureProject(ctx.store, { id: "prj_e8_outro", directory: otherDir });
    ensureSession(ctx.store, { sessionID: "ses_outro_proj", projectID: projectB.id, directory: otherDir });
    const planB = createPlan(ctx.store, {
      projectID: projectB.id,
      sessionID: "ses_outro_proj",
      title: "Plano B",
      goal: "Outro projeto",
      steps: [{ title: "Etapa B" }],
    });
    const workB = `step:${planB.id}:${planB.steps[0]!.id}`;
    const sessionB = { projectID: projectB.id, sessionID: "ses_outro_proj", agent: ctx.agent };
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    suspendAttention(ctx.store, ctx.config, { ...ctx.session, checkpoint: "ck", reason: "pausa" });
    expect(listTaskSnapshots(ctx.store, projectB.id, { status: "suspenso" })).toEqual([]);
    const none = resumeAttention(ctx.store, ctx.config, { ...sessionB, workID: ctx.work(0) });
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.error).toBe("nenhuma_tarefa_suspensa");
    expect(selectAttention(ctx.store, ctx.config, { ...sessionB, workID: workB }).ok).toBe(true);
    expect(getAttentionState(ctx.store, ctx.config, ctx.session).state.state).toBe("SUSPEND");
  });

  test("T8.27 isolamento entre workspaces (mesmo workID em sessões/workspaces distintos coexiste sem sobrescrever)", () => {
    const ctx = setup();
    const dir1 = join(ctx.tmp, "ws1");
    const dir2 = join(ctx.tmp, "ws2");
    mkdirSync(dir1, { recursive: true });
    mkdirSync(dir2, { recursive: true });
    ensureSession(ctx.store, { sessionID: "ses_ws1", projectID: ctx.project.id, directory: dir1 });
    ensureSession(ctx.store, { sessionID: "ses_ws2", projectID: ctx.project.id, directory: dir2 });
    const s1 = { projectID: ctx.project.id, sessionID: "ses_ws1", agent: ctx.agent };
    const s2 = { projectID: ctx.project.id, sessionID: "ses_ws2", agent: ctx.agent };
    for (const session of [s1, s2]) {
      expect(selectAttention(ctx.store, ctx.config, { ...session, workID: ctx.work(0) }).ok).toBe(true);
      expect(
        suspendAttention(ctx.store, ctx.config, { ...session, checkpoint: `ck-${session.sessionID}`, reason: "pausa" }).ok,
      ).toBe(true);
    }
    const suspended = listTaskSnapshots(ctx.store, ctx.project.id, { status: "suspenso", workID: ctx.work(0) });
    expect(suspended).toHaveLength(2);
    expect(new Set(suspended.map((item) => item.sessionID))).toEqual(new Set(["ses_ws1", "ses_ws2"]));
    expect(new Set(suspended.map((item) => item.workspaceID)).size).toBe(2);
    const resumed = resumeAttention(ctx.store, ctx.config, { ...s2, workID: ctx.work(0) });
    expect(resumed.ok).toBe(true);
    if (resumed.ok) expect(resumed.snapshot.sessionID).toBe("ses_ws2");
    expect(getAttentionState(ctx.store, ctx.config, s1).state.state).toBe("SUSPEND");
  });

  test("T8.28 recuperação após reinicialização e reconciliação de active_work_id inválido sem retomada silenciosa", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-e8-restart-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    gitInit(tmp);
    const dbPath = join(tmp, "memoria.db");
    const ctx = setup({ prefix: "memoria-e8-restart-setup-", dbPath, directory: tmp });
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    suspendAttention(ctx.store, ctx.config, { ...ctx.session, checkpoint: "ck persistente", reason: "pausa" });
    ctx.store.close();
    const reopened = new Store(dbPath);
    cleanups.push(() => reopened.close());
    const rec = reconcileAttentionState(reopened, { projectID: ctx.project.id });
    expect(rec.reconciled).toBe(0);
    expect(getAttentionState(reopened, ctx.config, ctx.session).state.state).toBe("SUSPEND");
    const resumed = resumeAttention(reopened, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    expect(resumed.ok).toBe(true);

    reopened.run(
      "UPDATE attention_states SET state = 'FOCUS', active_work_id = 'step:missing:missing' WHERE project_id = ? AND session_id = ? AND agent = ?",
      [ctx.project.id, ctx.sessionID, ctx.agent],
    );
    const repaired = reconcileAttentionState(reopened, { projectID: ctx.project.id });
    expect(repaired.reconciled).toBeGreaterThanOrEqual(1);
    const state = getAttentionState(reopened, ctx.config, ctx.session).state;
    expect(state.state).toBe("OBSERVE");
    expect(state.activeWorkID).toBeNull();
    expect(listAttentionDecisions(reopened, ctx.project.id).some((d) => d.action === "reconcile")).toBe(true);
  });

  test("T8.29 falha intermediária de transação faz rollback integral e retry funciona", () => {
    const ctx = setup();
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    ctx.store.run("CREATE TRIGGER falha_e8 BEFORE INSERT ON task_snapshots BEGIN SELECT RAISE(ABORT, 'falha_e8'); END");
    const decisionsBefore = listAttentionDecisions(ctx.store, ctx.project.id).length;
    expect(() => suspendAttention(ctx.store, ctx.config, { ...ctx.session, checkpoint: "ck falha", reason: "pausa" })).toThrow();
    const state = getAttentionState(ctx.store, ctx.config, ctx.session).state;
    expect(state.state).toBe("FOCUS");
    expect(state.activeWorkID).toBe(ctx.work(0));
    expect(ctx.store.get<{ checkpoint: string }>("SELECT checkpoint FROM plans WHERE id = ?", [ctx.plan.id])?.checkpoint ?? "").toBe("");
    expect(listTaskSnapshots(ctx.store, ctx.project.id, { status: "suspenso" })).toEqual([]);
    expect(listAttentionDecisions(ctx.store, ctx.project.id).length).toBe(decisionsBefore);
    ctx.store.run("DROP TRIGGER falha_e8");
    const retry = suspendAttention(ctx.store, ctx.config, { ...ctx.session, checkpoint: "ck retry", reason: "pausa" });
    expect(retry.ok).toBe(true);
    expect(getAttentionState(ctx.store, ctx.config, ctx.session).state.state).toBe("SUSPEND");
  });

  test("T8.30 operações concorrentes em dois Stores não excedem limite nem corrompem estado", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-e8-concurrent-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    gitInit(tmp);
    const dbPath = join(tmp, "memoria.db");
    const ctx = setup({ prefix: "memoria-e8-concurrent-setup-", dbPath, directory: tmp });
    const limited = { ...ctx.config, attention: { ...ctx.config.attention, maxSuspendedPerAgent: 1 } };
    const store2 = new Store(dbPath);
    cleanups.push(() => store2.close());
    selectAttention(ctx.store, limited, { ...ctx.session, workID: ctx.work(0) });
    suspendAttention(ctx.store, limited, { ...ctx.session, checkpoint: "ck1", reason: "pausa 1" });
    expect(selectAttention(store2, limited, { ...ctx.session, workID: ctx.work(1) }).ok).toBe(true);
    const blocked = suspendAttention(store2, limited, { ...ctx.session, checkpoint: "ck2", reason: "pausa 2" });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error).toBe("limite_tarefas_suspensas");
    expect(listTaskSnapshots(ctx.store, ctx.project.id, { status: "suspenso", sessionID: ctx.sessionID, agent: ctx.agent })).toHaveLength(1);
    const state = getAttentionState(ctx.store, limited, ctx.session).state;
    expect(state.state).toBe("FOCUS");
    expect(state.activeWorkID).toBe(ctx.work(1));
    expect(
      ctx.store.get<{ checkpoint: string }>("SELECT checkpoint FROM plans WHERE id = ?", [ctx.plan.id])?.checkpoint,
    ).toBe("ck1");
    expect(listAttentionDecisions(ctx.store, ctx.project.id).filter((d) => d.action === "suspend").length).toBe(1);
  });

  test("T8.37 snapshot inconsistente (JSON/campos corrompidos) não derruba a retomada", () => {
    const ctx = setup();
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    suspendAttention(ctx.store, ctx.config, { ...ctx.session, checkpoint: "ck", reason: "pausa" });
    ctx.store.run(
      "UPDATE task_snapshots SET progress_json = '{bad', context_json = '{bad', work_fingerprint = '', source_commit = '' WHERE work_id = ? AND session_id = ? AND agent = ?",
      [ctx.work(0), ctx.sessionID, ctx.agent],
    );
    const res = resumeAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.freshness).toBe("nao_verificado");
    expect(res.stale).toBe(false);
    expect(res.snapshot.progress).toEqual({});
    expect(res.snapshot.context).toEqual({});
    expect(res.state.state).toBe("FOCUS");
  });

  test("T8.38 tarefa excluída durante suspensão é recusada sem corromper estado/snapshot", () => {
    const ctx = setup();
    const task = upsertTask(ctx.store, ctx.project.id, { title: "Tarefa suspensa E8", detail: "detalhe" });
    const workID = `task:${task.id}`;
    expect(selectAttention(ctx.store, ctx.config, { ...ctx.session, workID }).ok).toBe(true);
    expect(suspendAttention(ctx.store, ctx.config, { ...ctx.session, checkpoint: "ck", reason: "pausa" }).ok).toBe(true);
    ctx.store.run("DELETE FROM tasks WHERE id = ?", [task.id]);
    const decisionsBefore = listAttentionDecisions(ctx.store, ctx.project.id).length;
    const res = resumeAttention(ctx.store, ctx.config, { ...ctx.session, workID });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("trabalho_inexistente");
    expect(getAttentionState(ctx.store, ctx.config, ctx.session).state.state).toBe("SUSPEND");
    const snap = listTaskSnapshots(ctx.store, ctx.project.id, { status: "suspenso", workID, sessionID: ctx.sessionID, agent: ctx.agent });
    expect(snap).toHaveLength(1);
    expect(listAttentionDecisions(ctx.store, ctx.project.id).length).toBe(decisionsBefore);
  });

  test("T8.39 consistência AFM × planos × UCE (leitura UCE não altera atenção/checkpoint)", () => {
    const ctx = setup();
    const mission = createMission(ctx.store, {
      projectID: ctx.project.id,
      sessionID: ctx.sessionID,
      role: ctx.agent,
      problem: "Consistência AFM/UCE",
    });
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    suspendAttention(ctx.store, ctx.config, { ...ctx.session, checkpoint: "ck uce", reason: "pausa" });
    const stateBefore = getAttentionState(ctx.store, ctx.config, ctx.session).state;
    const decisionsBefore = listAttentionDecisions(ctx.store, ctx.project.id).length;
    const snapshotsBefore = JSON.stringify(ctx.store.all("SELECT * FROM task_snapshots WHERE project_id = ?", [ctx.project.id]));
    const checkpointBefore = ctx.store.get<{ checkpoint: string }>("SELECT checkpoint FROM plans WHERE id = ?", [ctx.plan.id])?.checkpoint;
    const cycle = runCognitiveCycle(ctx.store, ctx.config, {
      missionID: mission.id as string,
      operationID: "op_e8_uce",
      projectID: ctx.project.id,
    });
    expect(cycle).toBeDefined();
    const stateAfter = getAttentionState(ctx.store, ctx.config, ctx.session).state;
    expect(stateAfter.state).toBe(stateBefore.state);
    expect(stateAfter.activeWorkID).toBe(stateBefore.activeWorkID);
    expect(listAttentionDecisions(ctx.store, ctx.project.id).length).toBe(decisionsBefore);
    expect(JSON.stringify(ctx.store.all("SELECT * FROM task_snapshots WHERE project_id = ?", [ctx.project.id]))).toBe(snapshotsBefore);
    expect(ctx.store.get<{ checkpoint: string }>("SELECT checkpoint FROM plans WHERE id = ?", [ctx.plan.id])?.checkpoint).toBe(checkpointBefore);
  });

  test("T8.40 recuperação/reinício preserva checkpoint, próximo passo, condições e contexto sem perda", () => {
    const tmp = mkdtempSync(join(tmpdir(), "memoria-e8-recover-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    gitInit(tmp);
    const dbPath = join(tmp, "memoria.db");
    const ctx = setup({ prefix: "memoria-e8-recover-setup-", dbPath, directory: tmp });
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    const suspended = suspendAttention(ctx.store, ctx.config, {
      ...ctx.session,
      checkpoint: "ck recuperar",
      reason: "aguardando dependência",
      resumeWhen: ["dependência concluída"],
      nextAction: "retomar validação",
    });
    expect(suspended.ok).toBe(true);
    if (!suspended.ok) return;
    const snapshotID = suspended.snapshot.id;
    ctx.store.close();
    const reopened = new Store(dbPath);
    cleanups.push(() => reopened.close());
    reconcileAttentionState(reopened, { projectID: ctx.project.id });
    const beforeResume = listTaskSnapshots(reopened, ctx.project.id, { status: "suspenso", workID: ctx.work(0), sessionID: ctx.sessionID, agent: ctx.agent })[0];
    expect(beforeResume).toBeDefined();
    expect(beforeResume!.id).toBe(snapshotID);
    expect(beforeResume!.nextAction).toBe("retomar validação");
    expect(beforeResume!.resumeWhen).toEqual(["dependência concluída"]);
    expect(beforeResume!.context.objective).toBeTruthy();
    expect(reopened.get<{ checkpoint: string }>("SELECT checkpoint FROM plans WHERE id = ?", [ctx.plan.id])?.checkpoint).toBe("ck recuperar");
    const resumed = resumeAttention(reopened, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    expect(resumed.ok).toBe(true);
    if (resumed.ok) {
      expect(resumed.snapshot.nextAction).toBe("retomar validação");
      expect(resumed.snapshot.resumeWhen).toEqual(["dependência concluída"]);
      expect(resumed.snapshot.pauseReason).toBe("aguardando dependência");
      expect(resumed.state.state).toBe("FOCUS");
    }
  });
  test("T8.23 erros periféricos recorrentes (tool_errors e failing_tests) com limiar/janela", () => {
    const ctx = setup();
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    const cfg = { ...ctx.config, attention: { ...ctx.config.attention, peripheralErrorThreshold: 2, peripheralWindowMinutes: 15 } };
    const ts = Date.now();
    for (let i = 0; i < 3; i++) {
      ctx.store.run(
        `INSERT INTO tool_evidence(id, project_id, session_id, tool, status, input_json, output_json, branch, commit_sha, created_at)
         VALUES(?, ?, ?, 'bash', 'error', ?, ?, '', '', ?)`,
        [`te_e8_${i}`, ctx.project.id, ctx.sessionID, JSON.stringify({ command: "bun test" }), JSON.stringify({ error: "fail" }), ts],
      );
    }
    const scan = scanAttentionSignals(ctx.store, cfg, ctx.project.id);
    expect(scan.created).toBeGreaterThanOrEqual(2);
    const toolSignals = listAttentionSignals(ctx.store, ctx.project.id, { status: "pendente", kind: "tool_errors" });
    expect(toolSignals.length).toBeGreaterThanOrEqual(1);
    expect(toolSignals[0]!.severity).toBe("warn");
    expect((toolSignals[0]!.meta as { recentErrors?: number }).recentErrors).toBeGreaterThanOrEqual(2);
    const failing = listAttentionSignals(ctx.store, ctx.project.id, { status: "pendente", kind: "failing_tests" });
    expect(failing.length).toBeGreaterThanOrEqual(1);
    expect(failing[0]!.severity).toBe("high");
    const repeat = scanAttentionSignals(ctx.store, cfg, ctx.project.id);
    expect(repeat.created).toBe(0);
    expect(listAttentionSignals(ctx.store, ctx.project.id, { status: "pendente", kind: "failing_tests" }).length).toBe(1);
  });

  test("T8.24 deduplicação de sinais, escopo, ack/histórico e ausência de trocas automáticas", () => {
    const ctx = setup();
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    upsertTask(ctx.store, ctx.project.id, { title: "Corrigir perda de dados crítica", detail: "crítico" });
    const stateBefore = JSON.stringify(ctx.store.all("SELECT * FROM attention_states WHERE project_id = ?", [ctx.project.id]));
    const decisionsBefore = listAttentionDecisions(ctx.store, ctx.project.id).length;
    const snapshotsBefore = JSON.stringify(ctx.store.all("SELECT * FROM task_snapshots WHERE project_id = ?", [ctx.project.id]));
    const first = scanAttentionSignals(ctx.store, ctx.config, ctx.project.id);
    expect(first.created).toBeGreaterThanOrEqual(1);
    const sigs = listAttentionSignals(ctx.store, ctx.project.id, { status: "pendente", kind: "critical_task" });
    expect(sigs).toHaveLength(1);
    const signalID = sigs[0]!.id;
    const second = scanAttentionSignals(ctx.store, ctx.config, ctx.project.id);
    expect(second.created).toBe(0);
    const again = listAttentionSignals(ctx.store, ctx.project.id, { status: "pendente", kind: "critical_task" });
    expect(again).toHaveLength(1);
    expect(again[0]!.id).toBe(signalID);
    expect(JSON.stringify(ctx.store.all("SELECT * FROM attention_states WHERE project_id = ?", [ctx.project.id]))).toBe(stateBefore);
    expect(listAttentionDecisions(ctx.store, ctx.project.id).length).toBe(decisionsBefore);
    expect(JSON.stringify(ctx.store.all("SELECT * FROM task_snapshots WHERE project_id = ?", [ctx.project.id]))).toBe(snapshotsBefore);
    const ack = ackAttentionSignal(ctx.store, { projectID: ctx.project.id, id: signalID });
    expect(ack.ok).toBe(true);
    if (ack.ok) expect(ack.acknowledged).toBe(1);
    expect(listAttentionSignals(ctx.store, ctx.project.id, { status: "pendente", kind: "critical_task" })).toHaveLength(0);
    const history = listAttentionSignals(ctx.store, ctx.project.id, { kind: "critical_task" });
    expect(history.some((item) => item.id === signalID && item.status === "reconhecido")).toBe(true);
  });

  test("T8.31 tarefa antiga sem atendimento recebe aging/métrica sem alterar elegibilidade nem score padrão", () => {
    const ctx = setup();
    const oldTs = Date.now() - 72 * 3_600_000;
    ctx.store.run("UPDATE plan_steps SET created_at = ? WHERE id = ?", [oldTs, ctx.plan.steps[0]!.id]);
    const candidates = listAttentionCandidates(ctx.store, ctx.config, ctx.session);
    const old = candidates.find((item) => item.workID === ctx.work(0))!;
    expect(old.aging).toBeGreaterThanOrEqual(0.9);
    expect(old.executable).toBe(true);
    expect(old.eligibility).toBe("executavel");
    const metrics = getAttentionMetrics(ctx.store, ctx.config, {
      projectID: ctx.project.id,
      sessionID: ctx.sessionID,
      agent: ctx.agent,
    });
    expect(metrics.agingPerCycle).toBe(ctx.config.attention.agingPerCycle);
    expect(metrics.tasksUnattended).toBeGreaterThanOrEqual(1);
    // Elegibilidade continua soberana: antigo bloqueado não vira executável.
    updatePlanStep(ctx.store, ctx.project.id, ctx.plan.id, ctx.plan.steps[0]!.id, { status: "bloqueada" });
    const blockedOld = listAttentionCandidates(ctx.store, ctx.config, ctx.session).find((item) => item.workID === ctx.work(0))!;
    expect(blockedOld.executable).toBe(false);
  });

  test("T8.32 neural em shadow calcula/audita fator sem alterar score/ordem (ranking determinístico)", () => {
    const ctx = setup();
    const modelPath = join(ctx.tmp, "attention-nn.json");
    writeFileSync(
      modelPath,
      JSON.stringify({
        version: 1,
        features: ["importance", "urgency", "impact", "unblock", "effort", "progress", "confidence", "wait", "switchCost", "learning"],
        mean: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        std: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
        hiddenActivation: "tanh",
        outputActivation: "sigmoid",
        layers: [
          { weights: [[2, 0, 0, 0, 0, 0, 0, 0, 0, 0]], bias: [0] },
          { weights: [[3]], bias: [-1.5] },
        ],
      }),
    );
    const base = listAttentionCandidates(ctx.store, ctx.config, ctx.session);
    const shadowCfg = {
      ...ctx.config,
      attention: {
        ...ctx.config.attention,
        neural: { ...ctx.config.attention.neural, enabled: true, modelPath, shadow: true },
        weights: { ...ctx.config.attention.weights, neural: 1.5 },
      },
    };
    const shadow = listAttentionCandidates(ctx.store, shadowCfg, ctx.session);
    expect(shadow.some((item) => item.factors.neural > 0)).toBe(true);
    expect(shadow.map((item) => item.workID)).toEqual(base.map((item) => item.workID));
    for (const item of shadow) {
      const ref = base.find((candidate) => candidate.workID === item.workID)!;
      expect(item.score).toBeCloseTo(ref.score, 5);
    }
  });

  test("T8.33 modelo neural indisponível/inválido → neural=0 sem crash e ranking igual ao desabilitado", () => {
    const ctx = setup();
    const invalidPath = join(ctx.tmp, "invalid-nn.json");
    writeFileSync(invalidPath, "{modelo-invalido");
    const base = listAttentionCandidates(ctx.store, ctx.config, ctx.session);
    for (const modelPath of [join(ctx.tmp, "missing-nn.json"), invalidPath]) {
      const cfg = {
        ...ctx.config,
        attention: {
          ...ctx.config.attention,
          neural: { ...ctx.config.attention.neural, enabled: true, modelPath, shadow: false },
          weights: { ...ctx.config.attention.weights, neural: 1.5 },
        },
      };
      const candidates = listAttentionCandidates(ctx.store, cfg, ctx.session);
      expect(candidates.every((item) => item.factors.neural === 0)).toBe(true);
      expect(candidates.map((item) => item.workID)).toEqual(base.map((item) => item.workID));
      for (const item of candidates) {
        const ref = base.find((candidate) => candidate.workID === item.workID)!;
        expect(item.score).toBeCloseTo(ref.score, 5);
      }
    }
  });

  test("T8.34 RL desativado não aprende nem cria/altera attention_rl_state no reassess", () => {
    const ctx = setup();
    expect(ctx.config.attention.neural.rl.enabled).toBe(false);
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    reassessAttention(ctx.store, ctx.config, ctx.session);
    reassessAttention(ctx.store, ctx.config, ctx.session);
    expect(ctx.store.all("SELECT * FROM attention_rl_state WHERE project_id = ?", [ctx.project.id])).toEqual([]);
    const metrics = getAttentionMetrics(ctx.store, ctx.config, { projectID: ctx.project.id });
    expect(metrics.transitionFailures.total).toBe(0);
  });

  test("T8.B1 periferia adicional: blocked_dependencies, unverified_changes, workspace_conflict, forgotten_suspended e sem troca automática", () => {
    const ctx = setup({
      steps: [
        { title: "Etapa dependente" },
        { title: "Etapa bloqueada" },
        { title: "Etapa ativa" },
      ],
    });
    const [dependent, blocked] = ctx.plan.steps;
    updatePlanStep(ctx.store, ctx.project.id, ctx.plan.id, dependent!.id, { dependsOn: [blocked!.id] });
    updatePlanStep(ctx.store, ctx.project.id, ctx.plan.id, blocked!.id, { status: "bloqueada" });
    writeFileSync(join(ctx.directory, "dirty.txt"), "uncommitted\n");
    const ts = Date.now();
    for (let i = 0; i < 2; i++) {
      ctx.store.run(
        `INSERT INTO plan_step_attempts(id, project_id, plan_id, step_id, session_id, attempt, status, summary, started_at, workspace_id, worktree_fingerprint)
         VALUES(?, ?, ?, ?, ?, ?, 'started', '', ?, ?, '')`,
        [`att_e8_${i}`, ctx.project.id, ctx.plan.id, dependent!.id, ctx.sessionID, i + 1, ts, `ws_${i}`],
      );
    }
    expect(selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(2) }).ok).toBe(true);
    expect(suspendAttention(ctx.store, ctx.config, { ...ctx.session, checkpoint: "ck antigo", reason: "pausa" }).ok).toBe(true);
    ctx.store.run("UPDATE task_snapshots SET updated_at = ? WHERE work_id = ? AND session_id = ? AND agent = ?", [
      ts - 48 * 3_600_000,
      ctx.work(2),
      ctx.sessionID,
      ctx.agent,
    ]);
    const cfg = { ...ctx.config, attention: { ...ctx.config.attention, suspendedForgottenHours: 1 } };
    const stateBefore = JSON.stringify(ctx.store.all("SELECT * FROM attention_states WHERE project_id = ?", [ctx.project.id]));
    const scan = scanAttentionSignals(ctx.store, cfg, ctx.project.id);
    expect(scan.created).toBeGreaterThanOrEqual(4);
    const pending = listAttentionSignals(ctx.store, ctx.project.id, { status: "pendente" });
    expect(pending.some((s) => s.kind === "blocked_dependencies")).toBe(true);
    expect(pending.some((s) => s.kind === "unverified_changes")).toBe(true);
    expect(pending.some((s) => s.kind === "workspace_conflict")).toBe(true);
    expect(pending.some((s) => s.kind === "forgotten_suspended")).toBe(true);
    expect(JSON.stringify(ctx.store.all("SELECT * FROM attention_states WHERE project_id = ?", [ctx.project.id]))).toBe(stateBefore);
  });

  test("T8.B1 TTL de sinais: pendente antigo sem recorrência vira expirado preservando histórico/ack", () => {
    const ctx = setup();
    const old = Date.now() - 3 * 3_600_000;
    ctx.store.run(
      `INSERT INTO attention_signals(id, project_id, session_id, agent, kind, severity, work_id, message, status, meta_json, created_at, updated_at)
       VALUES('asig_old_e8', ?, ?, ?, 'critical_task', 'high', 'task:old', 'sinal antigo', 'pendente', '{}', ?, ?)`,
      [ctx.project.id, ctx.sessionID, ctx.agent, old, old],
    );
    const cfg = { ...ctx.config, attention: { ...ctx.config.attention, peripheralSignalTtlMinutes: 60 } };
    const scan = scanAttentionSignals(ctx.store, cfg, ctx.project.id);
    expect(scan.expired).toBeGreaterThanOrEqual(1);
    const history = listAttentionSignals(ctx.store, ctx.project.id, { kind: "critical_task" });
    const oldSignal = history.find((item) => item.id === "asig_old_e8");
    expect(oldSignal?.status).toBe("expirado");
    const ack = ackAttentionSignal(ctx.store, { projectID: ctx.project.id, id: "asig_old_e8" });
    expect(ack.ok).toBe(false);
  });

  test("T8.B1 observabilidade: getAttentionMetrics agrega decisões/sinais/freshness/falhas de guarda sanitizadas", () => {
    const ctx = setup();
    selectAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) });
    suspendAttention(ctx.store, ctx.config, { ...ctx.session, checkpoint: "ck", reason: "pausa" });
    expect(resumeAttention(ctx.store, ctx.config, { ...ctx.session, workID: ctx.work(0) }).ok).toBe(true);
    // Guarda inválida registra falha sanitizada (fora de FOCUS, reassess em estado errado após explore).
    exploreAttention(ctx.store, ctx.config, ctx.session);
    const failed = reassessAttention(ctx.store, ctx.config, ctx.session);
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error).toBe("estado_invalido_para_reavaliar");
    upsertTask(ctx.store, ctx.project.id, { title: "Corrigir perda de dados crítica", detail: "crítico" });
    scanAttentionSignals(ctx.store, ctx.config, ctx.project.id);
    const metrics = getAttentionMetrics(ctx.store, ctx.config, {
      projectID: ctx.project.id,
      sessionID: ctx.sessionID,
      agent: ctx.agent,
    });
    expect(metrics.decisions).toBeGreaterThanOrEqual(4);
    expect(metrics.suspensions).toBe(1);
    expect(metrics.resumes).toBe(1);
    expect(metrics.explorationsConsumed).toBe(1);
    expect(metrics.switches).toBe(0);
    expect(metrics.verifiedProgress).toBe(0);
    expect(metrics.peripheralSignals.total).toBeGreaterThanOrEqual(1);
    expect(metrics.peripheralSignals.pending).toBeGreaterThanOrEqual(1);
    expect(metrics.peripheralSignals.byKind.critical_task).toBeGreaterThanOrEqual(1);
    expect(metrics.transitionFailures.total).toBeGreaterThanOrEqual(1);
    expect(metrics.transitionFailures.byError.estado_invalido_para_reavaliar).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(metrics)).not.toContain("Corrigir perda de dados crítica");
  });

  test("T8.35 integridade referencial: FKs de atenção, diagnóstico sanitizado, JSON refs quebradas e quarentena", () => {
    const ctx = setup();
    const initial = checkDatabaseIntegrity(ctx.store);
    expect(initial.ok).toBe(true);
    expect(initial.schemaVersion).toBe("2");
    expect(initial.migrations.map((item) => item.version)).toEqual([1, 2]);
    expect(initial.foreignKeyCheck.ok).toBe(true);
    expect(initial.foreignKeyCheck.violations).toBe(0);
    expect(initial.uniqueIndexes.ok).toBe(true);
    expect(initial.uniqueIndexes.missing).toEqual([]);

    // FK impede projeto inexistente em tabela de atenção e permite projeto válido.
    expect(() =>
      ctx.store.run("INSERT INTO attention_rl_state(project_id, weights_json, updated_at) VALUES(?, '[]', ?)", [
        "prj_inexistente_e8",
        Date.now(),
      ]),
    ).toThrow();
    ctx.store.run("INSERT INTO attention_rl_state(project_id, weights_json, updated_at) VALUES(?, '[]', ?)", [
      ctx.project.id,
      Date.now(),
    ]);
    expect(ctx.store.get("SELECT 1 AS n FROM attention_rl_state WHERE project_id = ?", [ctx.project.id])).toBeDefined();

    // Referências JSON quebradas são reportadas sem apagar dados nem vazar conteúdo.
    const ts = Date.now();
    ctx.store.run(
      `INSERT INTO plan_steps(id, plan_id, project_id, title, position, depends_on, note_ids, created_at, updated_at)
       VALUES('step_t835', ?, ?, 'SEGREDO_T835_TITULO', 98, '["dep_inexistente"]', '["note_inexistente"]', ?, ?)`,
      [ctx.plan.id, ctx.project.id, ts, ts],
    );
    const report = checkDatabaseIntegrity(ctx.store);
    expect(report.ok).toBe(false);
    expect(report.foreignKeyCheck.ok).toBe(true);
    expect(report.jsonReferences.ok).toBe(false);
    expect(report.jsonReferences.broken["plan_steps.depends_on"]).toBeGreaterThanOrEqual(1);
    expect(report.jsonReferences.broken["plan_steps.note_ids"]).toBeGreaterThanOrEqual(1);
    expect(report.issues).toContain("broken_json_references");
    expect(JSON.stringify(report)).not.toContain("SEGREDO_T835_TITULO");
    expect(ctx.store.get("SELECT 1 AS n FROM plan_steps WHERE id = 'step_t835'")).toBeDefined();

    // Quarentena legada é contabilizada sem tornar violação FK atual.
    ctx.store.run(
      "INSERT OR IGNORE INTO legacy_orphans(table_name, row_id, payload_json, reason, created_at) VALUES('attention_states', 'orphan_t835', '{}', 'teste', ?)",
      [ts],
    );
    const withOrphan = checkDatabaseIntegrity(ctx.store);
    expect(withOrphan.orphans.quarantineTable).toBe("legacy_orphans");
    expect(withOrphan.orphans.total).toBeGreaterThanOrEqual(1);
    expect(withOrphan.orphans.byTable.attention_states).toBeGreaterThanOrEqual(1);
    expect(withOrphan.issues).toContain("legacy_orphans_quarantined");
  });

  test("T8.36 banco legado: migração versionada v1→v2, FKs, quarentena de órfãos, idempotência e backup/restore", () => {
    const root = mkdtempSync(join(tmpdir(), "memoria-e8-legacy-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dbPath = join(root, "legacy.db");
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY, directory TEXT NOT NULL DEFAULT '', remote TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL DEFAULT '', guide_text TEXT, guide_hash TEXT, guide_updated_at INTEGER,
        excluded INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE attention_states (
        project_id TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '', agent TEXT NOT NULL DEFAULT 'software-engineer',
        state TEXT NOT NULL DEFAULT 'OBSERVE', active_work_id TEXT, active_progress REAL NOT NULL DEFAULT 0,
        exploration_count INTEGER NOT NULL DEFAULT 0, reassess_without_progress INTEGER NOT NULL DEFAULT 0,
        quick_tasks_streak INTEGER NOT NULL DEFAULT 0, last_progress_at INTEGER, last_decision_at INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (project_id, session_id, agent)
      );
      CREATE TABLE task_snapshots (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, plan_id TEXT NOT NULL DEFAULT '', step_id TEXT NOT NULL DEFAULT '',
        task_id TEXT NOT NULL DEFAULT '', work_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'suspenso', progress_json TEXT NOT NULL DEFAULT '{}', files_json TEXT NOT NULL DEFAULT '[]',
        discoveries_json TEXT NOT NULL DEFAULT '[]', hypotheses_json TEXT NOT NULL DEFAULT '[]', attempts_json TEXT NOT NULL DEFAULT '[]',
        next_action TEXT NOT NULL DEFAULT '', pause_reason TEXT NOT NULL DEFAULT '', resume_when_json TEXT NOT NULL DEFAULT '[]',
        source_commit TEXT NOT NULL DEFAULT '', hash TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, UNIQUE(project_id, work_id)
      );
      CREATE TABLE attention_decisions (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '', agent TEXT NOT NULL DEFAULT '',
        from_state TEXT NOT NULL DEFAULT '', to_state TEXT NOT NULL DEFAULT '', from_work_id TEXT, to_work_id TEXT,
        action TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '', score REAL NOT NULL DEFAULT 0,
        switch_cost REAL NOT NULL DEFAULT 0, progress_delta REAL NOT NULL DEFAULT 0,
        meta_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL
      );
      CREATE TABLE attention_signals (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '', agent TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL, severity TEXT NOT NULL DEFAULT 'info', work_id TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pendente',
        meta_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE attention_rl_state (
        project_id TEXT PRIMARY KEY, weights_json TEXT NOT NULL DEFAULT '[]', bias REAL NOT NULL DEFAULT 0,
        baseline REAL NOT NULL DEFAULT 0, updates INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS attention_decisions_project ON attention_decisions(project_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS attention_signals_project ON attention_signals(project_id, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS attention_signals_dedup ON attention_signals(project_id, session_id, agent, kind, work_id, status);
    `);
    const ts = Date.now();
    raw.query("INSERT INTO projects(id, directory, created_at) VALUES('prj_legado', ?, ?)").run(root, ts);
    raw.query("INSERT INTO attention_states(project_id, session_id, agent, state, active_work_id, created_at, updated_at) VALUES('prj_legado','ses_l','software-engineer','FOCUS','work_l',?,?)").run(ts, ts);
    raw.query("INSERT INTO attention_states(project_id, session_id, agent, state, created_at, updated_at) VALUES('prj_orfao','ses_l','software-engineer','SUSPEND',?,?)").run(ts, ts);
    raw.query("INSERT INTO task_snapshots(id, project_id, work_id, title, status, progress_json, source_commit, hash, created_at, updated_at) VALUES('snap_legado','prj_legado','work_l','Titulo legado','suspenso','{\"progressScore\":0.5}','abc','h',?,?)").run(ts, ts);
    raw.query("INSERT INTO task_snapshots(id, project_id, work_id, title, status, created_at, updated_at) VALUES('snap_orfao','prj_orfao','work_l','Orfao','suspenso',?,?)").run(ts, ts);
    raw.query("INSERT INTO attention_decisions(id, project_id, session_id, agent, from_state, to_state, action, created_at) VALUES('dec_legado','prj_legado','ses_l','software-engineer','OBSERVE','FOCUS','select',?)").run(ts);
    raw.query("INSERT INTO attention_decisions(id, project_id, session_id, agent, from_state, to_state, action, created_at) VALUES('dec_orfao','prj_orfao','ses_l','software-engineer','OBSERVE','FOCUS','select',?)").run(ts);
    raw.query("INSERT INTO attention_signals(id, project_id, session_id, agent, kind, severity, work_id, message, created_at, updated_at) VALUES('sig_legado','prj_legado','ses_l','software-engineer','stalled','warn','work_l','legado',?,?)").run(ts, ts);
    raw.query("INSERT INTO attention_signals(id, project_id, session_id, agent, kind, severity, created_at, updated_at) VALUES('sig_orfao','prj_orfao','ses_l','software-engineer','stalled','warn',?,?)").run(ts, ts);
    raw.query("INSERT INTO attention_rl_state(project_id, weights_json, bias, baseline, updates, updated_at) VALUES('prj_legado','[0.1]',0,0,2,?)").run(ts);
    raw.query("INSERT INTO attention_rl_state(project_id, weights_json, bias, baseline, updates, updated_at) VALUES('prj_orfao','[0.2]',0,0,1,?)").run(ts);
    raw.close();

    const store = new Store(dbPath);
    cleanups.push(() => store.close());
    const report = checkDatabaseIntegrity(store);
    expect(report.schemaVersion).toBe("2");
    expect(report.migrations.map((item) => item.version)).toEqual([1, 2]);
    expect(report.foreignKeyCheck.ok).toBe(true);
    expect(report.foreignKeyCheck.violations).toBe(0);
    expect(report.orphans.total).toBe(5);
    expect(report.orphans.byTable.attention_states).toBe(1);
    expect(report.orphans.byTable.task_snapshots).toBe(1);
    expect(report.orphans.byTable.attention_decisions).toBe(1);
    expect(report.orphans.byTable.attention_signals).toBe(1);
    expect(report.orphans.byTable.attention_rl_state).toBe(1);
    expect(report.ok).toBe(true);

    const state = store.get<{ state: string; active_work_id: string }>(
      "SELECT state, active_work_id FROM attention_states WHERE project_id = 'prj_legado'",
    );
    expect(state).toEqual({ state: "FOCUS", active_work_id: "work_l" });
    const snap = store.get<Record<string, unknown>>("SELECT * FROM task_snapshots WHERE id = 'snap_legado'");
    expect(snap?.title).toBe("Titulo legado");
    expect(snap?.progress_json).toBe('{"progressScore":0.5}');
    expect(snap?.session_id).toBe("");
    expect(snap?.workspace_id).toBe("");
    expect(snap?.context_json).toBe("{}");
    expect(snap?.freshness).toBe("nao_verificado");
    const rl = store.get<{ weights_json: string; updates: number }>(
      "SELECT weights_json, updates FROM attention_rl_state WHERE project_id = 'prj_legado'",
    );
    expect(rl).toEqual({ weights_json: "[0.1]", updates: 2 });
    expect(store.get("SELECT 1 AS n FROM attention_states WHERE project_id = 'prj_orfao'")).toBeUndefined();
    expect(store.get("SELECT 1 AS n FROM legacy_orphans WHERE table_name = 'attention_states' AND row_id LIKE 'prj_orfao%'")).toBeDefined();
    expect(() =>
      store.run("INSERT INTO attention_signals(id, project_id, kind, created_at, updated_at) VALUES('sig_bad', 'prj_inexistente', 'x', ?, ?)", [ts, ts]),
    ).toThrow();

    store.close();
    const store2 = new Store(dbPath);
    cleanups.push(() => store2.close());
    expect(store2.get<{ n: number }>("SELECT COUNT(*) AS n FROM schema_migrations")?.n).toBe(2);
    expect(store2.get<{ n: number }>("SELECT COUNT(*) AS n FROM legacy_orphans")?.n).toBe(5);
    expect(store2.get<{ n: number }>("SELECT COUNT(*) AS n FROM attention_states WHERE project_id = 'prj_legado'")?.n).toBe(1);
    expect(checkDatabaseIntegrity(store2).ok).toBe(true);

    const config = baseConfig();
    config.db = dbPath;
    config.backupDir = join(root, "backups");
    config.tokenFile = join(root, "token");
    const backup = backupDatabase(store2, config, { destinationDir: join(config.backupDir, "manual") });
    expect(backup.ok).toBe(true);
    const verified = verifyBackup({ backupPath: backup.backupPath, sourceDb: dbPath, config });
    expect(verified.ok).toBe(true);
    expect(verified.integrity).toBe("ok");
    expect(verified.checks.schemaVersion).toBe("2");
    expect(verified.checks.foreignKeyCheck).toEqual({ ok: true, violations: 0 });
  });

});
