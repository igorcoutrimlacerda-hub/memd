/**
 * Harness determinístico de ablações por subsistema (v0.4.2).
 *
 * Fixture isolada (MEMD_HOME, SQLite e repositório Git temporários), sem rede/LLM.
 * Cada condição aplica um override no config real (`MEMD_CONFIG` escrito em disco e
 * relido via `loadConfig()`), mede tokens injetados por bloco usando o `inject` real,
 * critérios determinísticos de 3 tarefas com executor fixo, notas, ledger, estratégias
 * e o fator neural/RL do AFM.
 *
 * CAAA não possui flag de desligamento e não é desligado por orçamento 0 (piso
 * `Math.max(120, ...)`); a condição correspondente é explicitamente marcada como
 * `notSwitchable`/`simulated`, sem métricas inventadas.
 *
 * Uso: bun bench/ablation.ts [--json] [--out=<path>]
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type Config } from "../memd/src/config.ts";
import { openDb, type SlotRow, type Store } from "../memd/src/db.ts";
import { ensureProject, getSession } from "../memd/src/core/projects.ts";
import { startTurn, endTurn } from "../memd/src/core/turn.ts";
import { extractTurn } from "../memd/src/extraction.ts";
import { inject } from "../memd/src/core/inject.ts";
import { createPlan, setPlanCheckpoint } from "../memd/src/core/plans.ts";
import { maybeScheduleMapRefresh, refreshProjectMap } from "../memd/src/maps.ts";
import { buildProjectSnapshot } from "../memd/src/snapshot.ts";
import { flushProjectLedger } from "../memd/src/ledger.ts";
import {
  createStrategy,
  declareStrategyApplication,
  validateStrategy,
} from "../memd/src/core/strategies.ts";
import {
  listAttentionCandidates,
  reassessAttention,
  selectAttention,
} from "../memd/src/core/attention.ts";
import { getAttentionRLState } from "../memd/src/core/attention-rl.ts";
import { indexProjectRag } from "../memd/src/indexing/indexer.ts";
import { estimateTokens } from "../memd/src/util.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MODEL_PATH_REL = "bench/results/versioned/models/attention-nn.json";
const FIXED_TS = 1_700_000_000_000;
const PROJECT_ID = "prj_ablation";
const PLAN_TITLE = "Implementar carrinho";
const CHECKPOINT = "Interrompido antes de implementar calculateTotal; próximo passo implementar src/cart.js.";
const STRATEGY_TITLE = "Validar centavos com testes";
const STRATEGY_DESCRIPTION = "Sempre rodar testes e conferir aritmética em centavos inteiros no carrinho.";
const CONTRACT_TOKENS = ["priceCents", "qty", "totalCents", "itemCount"];

const PROJECT_FILES: Record<string, string> = {
  "package.json": JSON.stringify(
    { name: "ablation-project", private: true, type: "module", scripts: { test: "node tests/run.js" } },
    null,
    2,
  ),
  "README.md": "# Projeto de ablação\n\nProjeto determinístico para medir subsistemas da memória.\n",
  "docs/contrato.md":
    "# Contrato calculateTotal\n\ncalculateTotal recebe itens com priceCents e qty e retorna totalCents e itemCount em centavos inteiros.\n",
  "src/cart.js": "export function calculateTotal(items) {\n  throw new Error('not implemented');\n}\n",
  "src/ledger.js": "export function reconcile(entries, openingCents) {\n  throw new Error('not implemented');\n}\n",
  "src/discount.js": "export function applyDiscount(totalCents, customerTier) {\n  throw new Error('not implemented');\n}\n",
  "tests/run.js":
    'import { calculateTotal } from "../src/cart.js";\nif (typeof calculateTotal !== "function") process.exit(1);\nconsole.log("smoke ok");\n',
};

const SEED_TURNS = [
  "Decidimos que calculateTotal recebe itens com priceCents e qty e retorna totalCents e itemCount em centavos inteiros.",
  "Sempre responda em português do Brasil nos relatórios do projeto.",
  "Decidimos que reconcile recebe entries com amountCents e kind credit/debit e retorna balanceCents, appliedCount e rejectedCount.",
  "Decidimos que applyDiscount concede 15% para gold e 5% para silver, arredondando o desconto para baixo, retornando discountCents e finalCents.",
];

const TASK_SESSIONS = [
  "ses_ablation_task_1",
  "ses_ablation_task_2",
  "ses_ablation_task_3",
  "ses_ablation_rl",
];

const TASK_DEFS = [
  {
    id: "cart",
    sessionID: TASK_SESSIONS[0]!,
    query:
      "implementar calculateTotal priceCents qty totalCents itemCount no arquivo src/cart.js conforme documentação do contrato e evento anterior",
  },
  {
    id: "resume",
    sessionID: TASK_SESSIONS[1]!,
    query: "retomar implementação do carrinho a partir do checkpoint e snapshot do projeto",
  },
  {
    id: "strategy",
    sessionID: TASK_SESSIONS[2]!,
    query: "aplicar estratégia de validação em centavos no carrinho calculateTotal",
  },
] as const;

const TITLES = {
  plan: "Plano ativo",
  map: "Mapa do projeto",
  snapshot: "Snapshot do projeto",
  strategies: "Estratégias recomendadas",
  attention: "Atenção e foco",
  rag: [
    "Resultados da busca local",
    "Checklist aprendido",
    "Experiências anteriores",
    "Histórico recente",
    "Código relevante",
    "Documentação",
    "Relações do projeto",
  ],
} as const;

interface Gate {
  name: string;
  passed: boolean;
  detail: string;
}

interface TaskResult {
  id: string;
  score: number;
  passed: number;
  total: number;
  criteria: Record<string, boolean>;
  tokens: {
    stable: number;
    dynamic: number;
    plan: number;
    map: number;
    snapshot: number;
    strategies: number;
    attention: number;
    rag: number;
  };
  notes: { stable: number; dynamic: number; total: number };
  strategiesInjected: number;
}

interface Metrics {
  score: number;
  criteriaPassed: number;
  criteriaTotal: number;
  taskScores: Record<string, number>;
  criteria: Record<string, Record<string, boolean>>;
  tokens: {
    stable: number;
    dynamic: number;
    plan: number;
    map: number;
    planMap: number;
    snapshot: number;
    strategies: number;
    attention: number;
    rag: number;
  };
  notes: { stable: number; dynamic: number; total: number };
  ledger: { events: number; commits: number; committed: number; pending: number; ignored: number };
  strategies: { seeded: number; injected: number; applied: number };
  attention: {
    decisions: number;
    neuralFactor: number;
    neuralScore: number;
    rlUpdates: number;
    rlBias: number;
  };
}

interface RunCondition {
  id: string;
  label: string;
  description: string;
  patch: Record<string, unknown>;
  expectedReadback: Record<string, unknown>;
  notSwitchable?: boolean;
  simulated?: boolean;
  note?: string;
}

interface ConditionResult extends RunCondition {
  configApplied: Record<string, unknown>;
  observedDifference: Record<string, number>;
  metrics?: Metrics;
  readbackOk: boolean;
}

function deepMerge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const current = out[key];
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      current &&
      typeof current === "object" &&
      !Array.isArray(current)
    ) {
      out[key] = deepMerge(current as Record<string, unknown>, value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function writeProjectFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 15_000 }).trim();
}

function initProject(dir: string): string {
  for (const [rel, content] of Object.entries(PROJECT_FILES)) writeProjectFile(dir, rel, content);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  git(dir, ["add", "."]);
  git(dir, ["-c", "user.name=Bench", "-c", "user.email=bench@local", "commit", "-q", "-m", "init"]);
  return git(dir, ["rev-parse", "HEAD"]);
}

function sectionTokens(dynamicText: string, titles: readonly string[]): number {
  let total = 0;
  for (const part of dynamicText.split(/\n\s*\n/)) {
    const firstLine = part
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    if (firstLine && titles.includes(firstLine)) total += estimateTokens(part);
  }
  return total;
}

function blockTokenBreakdown(text: string): {
  plan: number;
  map: number;
  snapshot: number;
  strategies: number;
  attention: number;
  rag: number;
} {
  return {
    plan: sectionTokens(text, [TITLES.plan]),
    map: sectionTokens(text, [TITLES.map]),
    snapshot: sectionTokens(text, [TITLES.snapshot]),
    strategies: sectionTokens(text, [TITLES.strategies]),
    attention: sectionTokens(text, [TITLES.attention]),
    rag: sectionTokens(text, [...TITLES.rag]),
  };
}

function countInjectedNotes(
  store: Store,
  projectID: string,
  stableText: string,
  dynamicNoteIDs: string[],
): { stable: number; dynamic: number; total: number } {
  const notes = store.all<{ id: string; statement: string }>(
    "SELECT id, statement FROM notes WHERE project_id = ? AND valid = 1",
    [projectID],
  );
  const stableIDs = new Set(
    notes
      .filter((note) => stableText.includes(note.statement.slice(0, 80)))
      .map((note) => note.id),
  );
  const dynamicIDs = new Set(dynamicNoteIDs);
  return {
    stable: stableIDs.size,
    dynamic: dynamicIDs.size,
    total: new Set([...stableIDs, ...dynamicIDs]).size,
  };
}

function metricFlat(m: Metrics): Record<string, number> {
  return {
    score: m.score,
    criteriaPassed: m.criteriaPassed,
    tokensStable: m.tokens.stable,
    tokensDynamic: m.tokens.dynamic,
    tokensPlan: m.tokens.plan,
    tokensMap: m.tokens.map,
    tokensPlanMap: m.tokens.planMap,
    tokensSnapshot: m.tokens.snapshot,
    tokensStrategies: m.tokens.strategies,
    tokensAttention: m.tokens.attention,
    tokensRag: m.tokens.rag,
    notesStable: m.notes.stable,
    notesDynamic: m.notes.dynamic,
    notesTotal: m.notes.total,
    ledgerEvents: m.ledger.events,
    ledgerCommits: m.ledger.commits,
    ledgerCommitted: m.ledger.committed,
    strategiesSeeded: m.strategies.seeded,
    strategiesInjected: m.strategies.injected,
    strategiesApplied: m.strategies.applied,
    attentionDecisions: m.attention.decisions,
    attentionNeuralFactor: m.attention.neuralFactor,
    attentionNeuralScore: m.attention.neuralScore,
    attentionRLUpdates: m.attention.rlUpdates,
    attentionRLBias: m.attention.rlBias,
  };
}

function diffMetrics(current: Metrics, baseline: Metrics): Record<string, number> {
  const a = metricFlat(current);
  const b = metricFlat(baseline);
  const out: Record<string, number> = {};
  for (const key of Object.keys(a)) out[key] = Number(((a[key] ?? 0) - (b[key] ?? 0)).toFixed(6));
  return out;
}

function configAppliedOf(config: Config, condHome: string): Record<string, unknown> {
  const modelPath = config.attention.neural.modelPath;
  const sanitizedModelPath = modelPath.startsWith(condHome)
    ? `$MEMD_HOME${modelPath.slice(condHome.length)}`
    : modelPath;
  return {
    "llm.enabled": config.llm.enabled,
    "embeddings.mode": config.embeddings.mode,
    "rag.enabled": config.rag.enabled,
    "map.enabled": config.map.enabled,
    "snapshot.enabled": config.snapshot.enabled,
    "attention.enabled": config.attention.enabled,
    "git.enabled": config.git.enabled,
    "agents.strategiesTokens": config.agents.strategiesTokens,
    "attention.neural.enabled": config.attention.neural.enabled,
    "attention.neural.modelPath": sanitizedModelPath,
    "attention.neural.shadow": config.attention.neural.shadow,
    "attention.weights.neural": config.attention.weights.neural,
    "attention.neural.rl.enabled": config.attention.neural.rl.enabled,
  };
}

async function runFixture(cond: RunCondition, home: string): Promise<Metrics> {
  const condRoot = join(home, cond.id);
  const condHome = join(condRoot, "memd-home");
  const projectDir = join(condRoot, "projeto");
  mkdirSync(condHome, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  process.env.MEMD_HOME = condHome;
  process.env.MEMD_CONFIG = join(condHome, "config.json");
  process.env.MEMORIA_CONFIG = join(condHome, "memoria.json");
  const commonPatch: Record<string, unknown> = {
    llm: { enabled: false },
    embeddings: { mode: "off" },
    guide: { mode: "off" },
    reflection: { enabled: false },
    git: { repoDir: join(condRoot, "repos") },
  };
  const patch = deepMerge(commonPatch, cond.patch);
  writeFileSync(process.env.MEMD_CONFIG, `${JSON.stringify(patch, null, 2)}\n`, "utf8");
  const config = loadConfig();
  const head = initProject(projectDir);
  const store = openDb(config.db);
  try {
    const project = ensureProject(store, { id: PROJECT_ID, directory: projectDir });
    const projectRef = { id: project.id, directory: projectDir };

    for (let i = 0; i < SEED_TURNS.length; i++) {
      const text = SEED_TURNS[i]!;
      const started = startTurn(store, config, {
        project: projectRef,
        sessionID: "ses_ablation_seed",
        text,
        branch: "main",
        commit: head,
        ts: FIXED_TS + i,
      });
      endTurn(store, config, {
        project: projectRef,
        sessionID: "ses_ablation_seed",
        slotID: started.slotID,
        userText: text,
        assistantText: "Registrado.",
        tools: [],
        failed: false,
        ts: FIXED_TS + i,
      });
      await extractTurn(store, config, started.slotID);
    }

    // Episódio determinístico para o canal episódico do Multi-RAG.
    store.run(
      `INSERT INTO episodes(id, project_id, session_id, goal, outcome, state, symptom, lesson, conditions, started_at, ended_at, created_at)
       VALUES(?, ?, ?, ?, ?, 'fechado', ?, ?, ?, ?, ?, ?)`,
      [
        "ep_ablation_seed",
        project.id,
        "ses_ablation_seed",
        "Erro de arredondamento no carrinho",
        "Corrigido usando centavos inteiros",
        "soma em ponto flutuante",
        "usar priceCents inteiros no calculateTotal",
        "carrinho",
        FIXED_TS,
        FIXED_TS,
        FIXED_TS,
      ],
    );

    // Indexação Multi-RAG respeita config.rag.enabled/indexCode/indexDocuments.
    indexProjectRag(store, config, project.id);

    // Mapa só é materializado quando o subsistema permite (fluxo real de refresh).
    if (config.map.enabled) {
      maybeScheduleMapRefresh(store, config, project.id, true);
      refreshProjectMap(store, config, project.id);
    }

    const plan = createPlan(store, {
      projectID: project.id,
      sessionID: "ses_ablation_plan",
      title: PLAN_TITLE,
      goal: "Implementar calculateTotal e reconcile com contrato determinístico",
      acceptance: "src/cart.js funcional e node tests/run.js passando",
      risks: ["não usar ponto flutuante para valores em centavos"],
      steps: [
        {
          title: "Implementar calculateTotal em src/cart.js",
          description: "Usar contrato priceCents/qty e retornar totalCents/itemCount",
          acceptance: "priceCents qty totalCents itemCount e node tests/run.js passa",
          files: ["src/cart.js"],
          modulePaths: ["src"],
          doneWhen: [
            {
              id: "cart_file",
              kind: "file_exists",
              description: "arquivo implementado existe",
              path: "src/cart-implemented.txt",
            },
          ],
        },
        {
          title: "Implementar reconcile em src/ledger.js",
          description: "Processar amountCents/kind e retornar balanceCents/appliedCount/rejectedCount",
          acceptance: "reconcile conforme contrato",
          files: ["src/ledger.js"],
          modulePaths: ["src"],
        },
      ],
    });
    store.run("UPDATE plan_steps SET created_at = ? WHERE plan_id = ?", [FIXED_TS, plan.id]);
    const step1 = plan.steps[0]!;
    setPlanCheckpoint(store, project.id, plan.id, CHECKPOINT, step1.id);

    if (config.agents.strategiesTokens > 0) {
      const created = createStrategy(store, {
        projectID: project.id,
        role: "builder",
        scope: "agente",
        title: STRATEGY_TITLE,
        description: STRATEGY_DESCRIPTION,
        contextTags: ["carrinho", "centavos", "testes", "calculateTotal"],
      });
      if (!created.ok) throw new Error(`falha ao semear estratégia: ${created.error}`);
      const validated = validateStrategy(store, created.strategy.id, { reason: "semeadura determinística da ablação" });
      if (!validated.ok) throw new Error(`falha ao validar estratégia: ${validated.error}`);
    }

    // Estados de atenção (um por sessão de tarefa + sessão de RL), sempre semeados via API real.
    for (const sessionID of TASK_SESSIONS) {
      const selected = selectAttention(store, config, {
        projectID: project.id,
        sessionID,
        agent: "builder",
        workID: `step:${plan.id}:${step1.id}`,
      });
      if (!selected.ok) throw new Error(`falha ao selecionar atenção (${sessionID}): ${selected.error}`);
    }

    if (config.snapshot.enabled) buildProjectSnapshot(store, project.id);

    const taskResults: TaskResult[] = [];
    let totalFixedTokens = { stable: 0, dynamic: 0, plan: 0, map: 0, planMap: 0, snapshot: 0, strategies: 0, attention: 0, rag: 0 };
    let totalNotes = { stable: 0, dynamic: 0, total: 0 };
    let strategiesInjected = 0;

    for (const task of TASK_DEFS) {
      const started = startTurn(store, config, {
        project: projectRef,
        sessionID: task.sessionID,
        text: task.query,
        branch: "main",
        commit: head,
        ts: FIXED_TS + 100,
      });
      const session = getSession(store, task.sessionID)!;
      const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [started.slotID])!;
      const injection = inject(
        store,
        {
          project,
          session,
          slot,
          query: task.query,
          agent: "builder",
          head,
        },
        config,
      );
      const combined = `${injection.stable.text}\n${injection.dynamic.text}`;
      const blockTokens = blockTokenBreakdown(injection.dynamic.text);
      const notes = countInjectedNotes(store, project.id, injection.stable.text, injection.dynamic.noteIDs);
      const criteria: Record<string, boolean> = {};

      if (task.id === "cart") {
        criteria.contract_tokens = CONTRACT_TOKENS.every((token) => combined.toLowerCase().includes(token.toLowerCase()));
        criteria.map_injected = blockTokens.map > 0 && combined.includes(TITLES.map);
        criteria.rag_extra_injected = blockTokens.rag > 0;
      } else if (task.id === "resume") {
        criteria.checkpoint_recovered = combined.includes("Interrompido antes de implementar calculateTotal");
        criteria.snapshot_injected = blockTokens.snapshot > 0 && combined.includes(TITLES.snapshot);
        criteria.attention_injected = blockTokens.attention > 0 && combined.includes(TITLES.attention);
      } else {
        criteria.strategy_recommended = blockTokens.strategies > 0 && combined.includes(STRATEGY_TITLE);
        criteria.strategy_guidance = blockTokens.strategies > 0 && combined.includes("conferir aritmética");
      }

      if (injection.dynamic.strategyIDs.length > 0) {
        const strategyID = injection.dynamic.strategyIDs[0]!;
        strategiesInjected += injection.dynamic.strategyIDs.length;
        const declared = declareStrategyApplication(store, {
          strategyID,
          projectID: project.id,
          planID: plan.id,
          stepID: step1.id,
          sessionID: task.sessionID,
          outcome: "completed",
          evidence: "ablation-fixed-executor",
        });
        if (!declared.ok) throw new Error(`falha ao declarar estratégia aplicada: ${declared.error}`);
      }

      const passed = Object.values(criteria).filter(Boolean).length;
      const total = Object.values(criteria).length;
      taskResults.push({
        id: task.id,
        score: Number((passed / Math.max(1, total)).toFixed(4)),
        passed,
        total,
        criteria,
        tokens: {
          stable: injection.stable.tokens,
          dynamic: injection.dynamic.tokens,
          ...blockTokens,
        },
        notes,
        strategiesInjected: injection.dynamic.strategyIDs.length,
      });

      totalFixedTokens = {
        stable: totalFixedTokens.stable + injection.stable.tokens,
        dynamic: totalFixedTokens.dynamic + injection.dynamic.tokens,
        plan: totalFixedTokens.plan + blockTokens.plan,
        map: totalFixedTokens.map + blockTokens.map,
        planMap: totalFixedTokens.planMap + blockTokens.plan + blockTokens.map,
        snapshot: totalFixedTokens.snapshot + blockTokens.snapshot,
        strategies: totalFixedTokens.strategies + blockTokens.strategies,
        attention: totalFixedTokens.attention + blockTokens.attention,
        rag: totalFixedTokens.rag + blockTokens.rag,
      };
      totalNotes = {
        stable: totalNotes.stable + notes.stable,
        dynamic: totalNotes.dynamic + notes.dynamic,
        total: totalNotes.total + notes.total,
      };
    }

    // Sequência de progresso verificado dispara atualização RL apenas quando habilitado.
    writeProjectFile(projectDir, "src/cart-implemented.txt", "ok\n");
    const reassesed = reassessAttention(store, config, {
      projectID: project.id,
      sessionID: TASK_SESSIONS[3]!,
      agent: "builder",
    });
    if (!reassesed.ok) throw new Error(`falha ao reavaliar atenção: ${reassesed.error}`);
    const candidates = listAttentionCandidates(store, config, {
      projectID: project.id,
      sessionID: TASK_SESSIONS[3]!,
      agent: "builder",
    });
    const activeCandidate =
      candidates.find((item) => item.workID === `step:${plan.id}:${step1.id}`) ?? candidates[0];
    if (!activeCandidate) throw new Error("sem candidatos de atenção após reavaliação");
    const rlState = getAttentionRLState(store, project.id);

    const flushed = flushProjectLedger(store, config, project.id);
    const ledgerEvents =
      store.get<{ n: number }>("SELECT COUNT(*) AS n FROM ledger_events WHERE project_id = ?", [project.id])?.n ?? 0;
    const ledgerCommits =
      store.get<{ n: number }>("SELECT COUNT(*) AS n FROM ledger_commits WHERE project_id = ?", [project.id])?.n ?? 0;
    const pending =
      store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM ledger_events WHERE project_id = ? AND status = 'pendente'",
        [project.id],
      )?.n ?? 0;
    const ignored =
      store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM ledger_events WHERE project_id = ? AND status = 'ignorado'",
        [project.id],
      )?.n ?? 0;
    const seededStrategies =
      store.get<{ n: number }>("SELECT COUNT(*) AS n FROM agent_strategies WHERE project_id = ?", [project.id])?.n ?? 0;
    const appliedStrategies =
      store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM strategy_tracking WHERE project_id = ? AND applied_at IS NOT NULL",
        [project.id],
      )?.n ?? 0;
    const attentionDecisions =
      store.get<{ n: number }>("SELECT COUNT(*) AS n FROM attention_decisions WHERE project_id = ?", [project.id])?.n ?? 0;

    const criteriaPassed = taskResults.reduce((sum, task) => sum + task.passed, 0);
    const criteriaTotal = taskResults.reduce((sum, task) => sum + task.total, 0);
    return {
      score: Number((criteriaPassed / Math.max(1, criteriaTotal)).toFixed(4)),
      criteriaPassed,
      criteriaTotal,
      taskScores: Object.fromEntries(taskResults.map((task) => [task.id, task.score])),
      criteria: Object.fromEntries(taskResults.map((task) => [task.id, task.criteria])),
      tokens: totalFixedTokens,
      notes: totalNotes,
      ledger: {
        events: ledgerEvents,
        commits: ledgerCommits,
        committed: flushed.committed ? 1 : 0,
        pending,
        ignored,
      },
      strategies: {
        seeded: seededStrategies,
        injected: strategiesInjected,
        applied: appliedStrategies,
      },
      attention: {
        decisions: attentionDecisions,
        neuralFactor: Number(activeCandidate.factors.neural.toFixed(6)),
        neuralScore: Number(activeCandidate.score.toFixed(2)),
        rlUpdates: rlState.updates,
        rlBias: Number(rlState.bias.toFixed(6)),
      },
    };
  } finally {
    store.close();
  }
}

function buildConditions(): RunCondition[] {
  return [
    {
      id: "baseline",
      label: "baseline (defaults dos subsistemas)",
      description:
        "Subsistemas nos defaults reais (rag/map/snapshot/attention/git ligados, estratégias 140 tokens, neural/RL desligados); LLM/embeddings/guide/reflection desligados para determinismo.",
      patch: {},
      expectedReadback: {
        "llm.enabled": false,
        "embeddings.mode": "off",
        "rag.enabled": true,
        "map.enabled": true,
        "snapshot.enabled": true,
        "attention.enabled": true,
        "git.enabled": true,
        "agents.strategiesTokens": 140,
        "attention.neural.enabled": false,
        "attention.neural.modelPath": "$MEMD_HOME/models/attention-nn.json",
        "attention.neural.shadow": true,
        "attention.weights.neural": 0,
        "attention.neural.rl.enabled": false,
      },
    },
    {
      id: "rag_off",
      label: "rag.enabled=false",
      description: "Desliga indexação/roteamento Multi-RAG (canais code/document/episodic/temporal/graph).",
      patch: { rag: { enabled: false } },
      expectedReadback: { "rag.enabled": false },
    },
    {
      id: "map_off",
      label: "map.enabled=false",
      description: "Desliga materialização do mapa do projeto no fluxo de refresh.",
      patch: { map: { enabled: false } },
      expectedReadback: { "map.enabled": false },
    },
    {
      id: "snapshot_off",
      label: "snapshot.enabled=false",
      description: "Desliga Project Snapshot (build e injeção do bloco de snapshot).",
      patch: { snapshot: { enabled: false } },
      expectedReadback: { "snapshot.enabled": false },
    },
    {
      id: "attention_off",
      label: "attention.enabled=false",
      description: "Desliga o bloco de atenção/foco na injeção e o scanner de atenção.",
      patch: { attention: { enabled: false } },
      expectedReadback: { "attention.enabled": false },
    },
    {
      id: "git_off",
      label: "git.enabled=false",
      description: "Desliga o espelho Git do ledger (flush marca eventos como ignorados, sem commits).",
      patch: { git: { enabled: false } },
      expectedReadback: { "git.enabled": false },
    },
    {
      id: "strategies_off",
      label: "agents.strategiesTokens=0",
      description: "Orçamento de estratégias 0 e nenhuma estratégia semeada: bloco não é injetado nem declarado aplicado.",
      patch: { agents: { strategiesTokens: 0 } },
      expectedReadback: { "agents.strategiesTokens": 0 },
    },
    {
      id: "neural_on_default",
      label: "attention.neural.enabled=true (default)",
      description:
        "Neural ligado com caminho padrão de MEMD_HOME temporário (sem modelo pequeno); fallback silencioso esperado.",
      patch: { attention: { neural: { enabled: true } } },
      expectedReadback: { "attention.neural.enabled": true, "attention.neural.modelPath": "$MEMD_HOME/models/attention-nn.json" },
    },
    {
      id: "neural_on_model",
      label: "attention.neural.enabled=true + modelo versionado",
      description: "Neural ligado apontando para o modelo pequeno versionado (shadow default: fator medido, decisão sombreada).",
      patch: { attention: { neural: { enabled: true, modelPath: MODEL_PATH_REL } } },
      expectedReadback: { "attention.neural.enabled": true, "attention.neural.modelPath": MODEL_PATH_REL },
    },
    {
      id: "neural_rl_off",
      label: "neural ON + RL OFF (attention.neural.rl.enabled=false)",
      description: "Modelo versionado ligado com RL explicitamente desligado.",
      patch: { attention: { neural: { enabled: true, modelPath: MODEL_PATH_REL, rl: { enabled: false } } } },
      expectedReadback: {
        "attention.neural.enabled": true,
        "attention.neural.modelPath": MODEL_PATH_REL,
        "attention.neural.rl.enabled": false,
      },
    },
    {
      id: "neural_rl_on",
      label: "neural ON + RL ON (attention.neural.rl.enabled=true)",
      description: "Modelo versionado ligado com RL por projeto ligado; progresso verificado atualiza o estado RL.",
      patch: { attention: { neural: { enabled: true, modelPath: MODEL_PATH_REL, rl: { enabled: true } } } },
      expectedReadback: {
        "attention.neural.enabled": true,
        "attention.neural.modelPath": MODEL_PATH_REL,
        "attention.neural.rl.enabled": true,
      },
    },
  ];
}

function expectedReadbackOk(cond: RunCondition, applied: Record<string, unknown>): boolean {
  return Object.entries(cond.expectedReadback).every(([key, value]) => applied[key] === value);
}

function buildCaaaEntry(): ConditionResult {
  return {
    id: "caaa_off",
    label: "CAAA desligado (simulado/não desligável)",
    description:
      "CAAA não possui flag de desligamento no config e não deve ser desligado via orçamento 0 (piso Math.max(120, ...)). Condição apenas documentada; nenhuma métrica foi inventada nem medida como se o CAAA estivesse OFF.",
    patch: {},
    expectedReadback: {},
    notSwitchable: true,
    simulated: true,
    note: "CAAA sempre ativo; 4 camadas (canônica, especialização, projeto e foco) não têm switch real de config.",
    configApplied: {
      "caaa.enabled": "sempre_ativo (sem flag de config)",
      "agents.specializationTokens": "piso efetivo Math.max(120, ...) — orçamento 0 não desliga",
    },
    observedDifference: {},
    readbackOk: true,
  };
}

function buildGates(
  results: ConditionResult[],
  baseline: ConditionResult,
  caaa: ConditionResult,
): Gate[] {
  const byId = new Map(results.map((item) => [item.id, item]));
  const diff = (id: string, key: string): number => byId.get(id)?.observedDifference[key] ?? 0;

  const readbackFailures = results.filter((item) => !item.readbackOk).map((item) => item.id);
  const baselineConfig = JSON.stringify(baseline.configApplied);
  const switched = results.filter((item) => item.id !== "baseline");
  const unchanged = switched
    .filter((item) => JSON.stringify(item.configApplied) === baselineConfig)
    .map((item) => item.id);
  const baselineMetrics = baseline.metrics;
  const baselineComplete = Boolean(
    baselineMetrics &&
      baselineMetrics.score > 0 &&
      baselineMetrics.criteriaPassed === baselineMetrics.criteriaTotal &&
      baselineMetrics.tokens.stable > 0 &&
      baselineMetrics.tokens.dynamic > 0 &&
      baselineMetrics.tokens.map > 0 &&
      baselineMetrics.tokens.plan > 0 &&
      baselineMetrics.tokens.snapshot > 0 &&
      baselineMetrics.tokens.strategies > 0 &&
      baselineMetrics.tokens.attention > 0 &&
      baselineMetrics.tokens.rag > 0 &&
      baselineMetrics.notes.total > 0 &&
      baselineMetrics.ledger.commits > 0 &&
      baselineMetrics.strategies.applied > 0,
  );

  return [
    {
      name: "config_readback_expected",
      passed: readbackFailures.length === 0,
      detail: readbackFailures.length === 0 ? "todas as condições releram os valores esperados do config real" : `falhas: ${readbackFailures.join(",")}`,
    },
    {
      name: "config_changed_vs_baseline",
      passed: unchanged.length === 0,
      detail: unchanged.length === 0 ? "toda condição switchable alterou o read-back em relação ao baseline" : `sem alteração: ${unchanged.join(",")}`,
    },
    {
      name: "baseline_fixture_complete",
      passed: baselineComplete,
      detail: baselineMetrics
        ? `score=${baselineMetrics.score} blocos(map=${baselineMetrics.tokens.map},snap=${baselineMetrics.tokens.snapshot},strat=${baselineMetrics.tokens.strategies},attn=${baselineMetrics.tokens.attention},rag=${baselineMetrics.tokens.rag}) ledger_commits=${baselineMetrics.ledger.commits} strategies_applied=${baselineMetrics.strategies.applied}`
        : "sem métricas",
    },
    {
      name: "sensitivity_rag",
      passed: diff("rag_off", "tokensRag") < 0,
      detail: `delta tokensRag=${diff("rag_off", "tokensRag")}`,
    },
    {
      name: "sensitivity_map",
      passed: diff("map_off", "tokensMap") < 0,
      detail: `delta tokensMap=${diff("map_off", "tokensMap")}`,
    },
    {
      name: "sensitivity_snapshot",
      passed: diff("snapshot_off", "tokensSnapshot") < 0,
      detail: `delta tokensSnapshot=${diff("snapshot_off", "tokensSnapshot")}`,
    },
    {
      name: "sensitivity_attention",
      passed: diff("attention_off", "tokensAttention") < 0,
      detail: `delta tokensAttention=${diff("attention_off", "tokensAttention")}`,
    },
    {
      name: "sensitivity_git",
      passed: diff("git_off", "ledgerCommitted") < 0 && diff("git_off", "ledgerCommits") < 0,
      detail: `delta committed=${diff("git_off", "ledgerCommitted")} commits=${diff("git_off", "ledgerCommits")}`,
    },
    {
      name: "sensitivity_strategies",
      passed: diff("strategies_off", "strategiesInjected") < 0 && diff("strategies_off", "strategiesApplied") < 0,
      detail: `delta injected=${diff("strategies_off", "strategiesInjected")} applied=${diff("strategies_off", "strategiesApplied")}`,
    },
    {
      name: "sensitivity_neural_model",
      passed: diff("neural_on_model", "attentionNeuralFactor") > 0,
      detail: `delta neuralFactor=${diff("neural_on_model", "attentionNeuralFactor")}`,
    },
    {
      name: "sensitivity_neural_rl_off",
      passed: diff("neural_rl_off", "attentionNeuralFactor") > 0 && diff("neural_rl_off", "attentionRLUpdates") === 0,
      detail: `delta neuralFactor=${diff("neural_rl_off", "attentionNeuralFactor")} rlUpdates=${diff("neural_rl_off", "attentionRLUpdates")}`,
    },
    {
      name: "sensitivity_neural_rl_on",
      passed: diff("neural_rl_on", "attentionRLUpdates") > 0,
      detail: `delta rlUpdates=${diff("neural_rl_on", "attentionRLUpdates")} rlBias=${diff("neural_rl_on", "attentionRLBias")}`,
    },
    {
      name: "caaa_not_switchable_annotated",
      passed: Boolean(caaa.notSwitchable && caaa.simulated),
      detail: "CAAA marcado como notSwitchable/simulated sem métricas fabricadas",
    },
  ];
}

function printTable(report: {
  passed: boolean;
  conditions: ConditionResult[];
  gates: Gate[];
}): void {
  console.log(`Ablação por subsistema — ${report.passed ? "PASSOU" : "FALHOU"} (simulação determinística, sem LLM)`);
  console.log("");
  for (const cond of report.conditions) {
    if (cond.notSwitchable) {
      console.log(`~ ${cond.id} — ${cond.label} (simulado/notSwitchable: ${cond.note ?? "não desligável"})`);
      continue;
    }
    const m = cond.metrics!;
    console.log(
      `${cond.readbackOk ? "✓" : "✗"} ${cond.id} — ${cond.label}: score=${m.score} (${m.criteriaPassed}/${m.criteriaTotal}) · ` +
        `tokens[stable=${m.tokens.stable}, dyn=${m.tokens.dynamic}, plan+map=${m.tokens.planMap}, snap=${m.tokens.snapshot}, ` +
        `strat=${m.tokens.strategies}, attn=${m.tokens.attention}, rag=${m.tokens.rag}] · notes=${m.notes.total} · ` +
        `ledger=${m.ledger.commits} commit(s)/${m.ledger.events} eventos · stratApplied=${m.strategies.applied} · ` +
        `neural=${m.attention.neuralFactor} · rlUpdates=${m.attention.rlUpdates}`,
    );
    if (cond.id !== "baseline") {
      const changed = Object.entries(cond.observedDifference)
        .filter(([, value]) => value !== 0)
        .map(([key, value]) => `${key}=${value > 0 ? "+" : ""}${value}`);
      console.log(`   Δ vs baseline: ${changed.length ? changed.join(", ") : "nenhuma métrica numérica alterada (config read-back alterado)"}`);
    }
  }
  console.log("");
  console.log("Portões internos:");
  for (const gate of report.gates) {
    console.log(`${gate.passed ? "✓" : "✗"} ${gate.name}: ${gate.detail}`);
  }
}

async function main(): Promise<void> {
  process.chdir(ROOT);
  const home = mkdtempSync(join(tmpdir(), "memoria-ablation-"));
  const conditionsDef = buildConditions();
  const results: ConditionResult[] = [];
  try {
    if (!existsSync(MODEL_PATH_REL)) {
      // A condição com modelo versionado é opcional, mas o arquivo faz parte do repositório.
      console.warn(`[aviso] modelo neural versionado ausente: ${MODEL_PATH_REL}`);
    }
    for (const cond of conditionsDef) {
      const condHome = join(home, cond.id, "memd-home");
      const metrics = await runFixture(cond, home);
      // Relê o config aplicado exatamente como o runner fez (mesmo MEMD_CONFIG/MEMD_HOME).
      process.env.MEMD_HOME = condHome;
      process.env.MEMD_CONFIG = join(condHome, "config.json");
      process.env.MEMORIA_CONFIG = join(condHome, "memoria.json");
      const applied = configAppliedOf(loadConfig(), condHome);
      results.push({
        ...cond,
        configApplied: applied,
        observedDifference: {},
        metrics,
        readbackOk: expectedReadbackOk(cond, applied),
      });
    }
    const baseline = results.find((item) => item.id === "baseline")!;
    for (const item of results) {
      if (item.id === "baseline") {
        item.observedDifference = diffMetrics(item.metrics!, item.metrics!);
      } else {
        item.observedDifference = diffMetrics(item.metrics!, baseline.metrics!);
      }
    }
    const caaa = buildCaaaEntry();
    const allConditions = [...results, caaa];
    const gates = buildGates(results, baseline, caaa);
    const passed = gates.every((gate) => gate.passed);
    const report = {
      benchmark: "ablation",
      version: "0.4.2",
      deterministic: true,
      simulated: true,
      llm: false,
      passed,
      fixture: {
        project: "prj_ablation",
        tasks: TASK_DEFS.map((task) => task.id),
        tokensAggregation: "sum_over_tasks",
        executor: "fixed-deterministic (no LLM)",
        network: false,
      },
      configApplied: baseline.configApplied,
      conditions: allConditions,
      gates,
      limitations: [
        "Simulação determinística com executor fixo (sem LLM): mede contexto/critérios/tokens/eventos, não qualidade de resposta de modelo.",
        "Tokens por bloco são estimativas determinísticas (estimateTokens, ~len/4) sobre as seções realmente injetadas pelo inject real; não usam tokenizer do provedor.",
        "CAAA é sempre ativo: não há flag de config para desligá-lo e o orçamento 0 não desliga (piso Math.max(120,...)); a condição caaa_off é marcada notSwitchable/simulated e não inventa métricas.",
        "attention.neural ON com caminho default usa MEMD_HOME temporário sem modelo (fallback silencioso, fator 0); o modelo versionado é testado em neural_on_model/neural_rl_off/neural_rl_on em shadow mode (decisão não é alterada pelo fator neural).",
        "maps/snapshot/ledger refletem o fluxo síncrono da fixture (sem worker/jobs assíncronos nem remoto Git); map.enabled=false mede uma fixture nova sem mapa previamente materializado.",
        "Estratégia validada é semeada quando agents.strategiesTokens>0; em strategies_off não há estratégia semeada (agents.strategiesTokens=0), então bloco e aplicação ficam zerados.",
        "Relógio/timestamps não entram no relatório; commit sha do ledger não é exposto nas métricas (apenas contagens/estado).",
      ],
    };

    const outArgIndex = process.argv.findIndex((arg) => arg === "--out" || arg.startsWith("--out="));
    const outPath =
      outArgIndex >= 0
        ? process.argv[outArgIndex] === "--out"
          ? process.argv[outArgIndex + 1]
          : process.argv[outArgIndex]!.slice("--out=".length)
        : undefined;
    if (outPath) {
      mkdirSync(dirname(resolve(outPath)), { recursive: true });
      writeFileSync(resolve(outPath), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }

    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printTable({ passed, conditions: allConditions, gates });
    }
    process.exitCode = passed ? 0 : 1;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  void main();
}
