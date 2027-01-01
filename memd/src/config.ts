import { join } from "node:path";
import { ensureDir, expandHome, memdHome, readJson, writeJsonAtomic } from "./util.ts";
// D3/DBMA: pesos default espelham DEFAULT_WEIGHTS de core/dbma-router.ts (módulo puro, sem ciclo de import).
import { DEFAULT_WEIGHTS as DBMA_DEFAULT_WEIGHTS } from "./core/dbma-router.ts";

export interface Config {
  host: string;
  port: number;
  db: string;
  tokenFile: string;
  backupDir: string;
  locale: "pt" | "en";
  llm: {
    enabled: boolean;
    provider: "opencode" | "deepseek";
    providerID: string;
    modelID: string;
    serviceFile: string;
    timeoutMs: number;
    maxNotesPerTurn: number;
    maxInputChars: number;
    apiBase: string;
    apiKeyEnv: string;
    apiKeyFile: string;
    maxOutputTokens: number;
    semanticAliases: boolean;
    maxAuxTokensPerDay: number;
    maxAuxCallsPerDay: number;
    aliasMinImportance: number;
    aliasBatchSize: number;
    skipTrivialTurns: boolean;
    /** SEC-06: model-proposed global scope is blocked unless explicitly enabled. */
    allowGlobalScope: boolean;
  };
  sleep: {
    idleMinutes: number;
    checkEveryMinutes: number;
    maxSlotsPerRun: number;
  };
  injection: {
    stableTokens: number;
    dynamicTokens: number;
    preferenceTokens: number;
    projectTokens: number;
    taskTokens: number;
    whiteboardTokens: number;
    maxHypotheses: number;
    planTokens: number;
    /** N1.2: economia de tokens no bloco dinâmico (dedupe/envelope/métrica); default true. */
    tokenEconomy?: boolean;
  };
  git: {
    enabled: boolean;
    repoDir: string;
    commitDelayMs: number;
    authorName: string;
    authorEmail: string;
    syncFromGit: boolean;
  };
  map: {
    enabled: boolean;
    autoRefresh: boolean;
    maxFiles: number;
    maxFileBytes: number;
    refreshDelayMs: number;
    injectTokens: number;
  };
  rag: {
    enabled: boolean;
    routing: string;
    fusion: string;
    rerank: boolean;
    maxContextTokens: number;
    maxItemsPerChannel: number;
    rrfK: number;
    indexCode: boolean;
    indexDocuments: boolean;
    indexGraph: boolean;
    chunkChars: number;
    maxChunksPerFile: number;
    adaptiveFeedback: boolean;
  };
  agents: {
    adaptiveTokens: number;
    dynamicTokens: number;
    specializationTokens: number;
    strategiesTokens: number;
    /** Orçamento da seção Intermemória (aprendizados de outros projetos). */
    intermemoriaTokens?: number;
  };
  snapshot: {
    enabled: boolean;
    executiveTokens: number;
    compactTokens: number;
    refreshDebounceMs: number;
    includeInInject: boolean;
    injectWhenChanged: boolean;
    reinjectAfterTurns: number;
  };
  attention: {
    enabled: boolean;
    candidateWindow: number;
    maxSuspendedPerAgent: number;
    reassessWithoutProgress: number;
    quickTasksBeforeReassess: number;
    hysteresis: number;
    agingPerCycle: number;
    explorationBudget: number;
    peripheralErrorThreshold: number;
    peripheralWindowMinutes: number;
    suspendedForgottenHours?: number;
    peripheralSignalTtlMinutes?: number;
    neural: {
      enabled: boolean;
      modelPath: string;
      shadow: boolean;
      rl: {
        enabled: boolean;
        learningRate: number;
        maxAbsWeight: number;
        maxAdjustment: number;
      };
    };
    weights: {
      importance: number;
      urgency: number;
      impact: number;
      unblock: number;
      effort: number;
      progress: number;
      confidence: number;
      wait: number;
      switchCost: number;
      learning: number;
      neural: number;
    };
  };
  privacy: {
    restricted: boolean;
    restrictedProjects: string[];
  };
  embeddings: {
    mode: "off" | "hash" | "semantic-local";
    dim: number;
    fallback: "hash" | "off";
    provider: "ollama" | "openai-compatible";
    baseURL: string;
    model: string;
    timeoutMs: number;
  };
  reflection: { enabled: boolean };
  guide: { mode: "off" | "file" | "instructions" };
  triggers: { repeatError: number; editsWithoutTest: number };
  exclude: string[];
  /** Allow-list de agentes que podem receber capability OPERACIONAL (default: Software Engineer). */
  writerAgents: string[];
  /**
   * D3/DBMA fase 1: flag e parâmetros do roteador de utilidade e do índice de quadros.
   * Default: tudo DESLIGADO (enabled=false, router.enabled=false, index.dynamicInjection=false).
   * Configs antigas sem este bloco continuam válidas (merge com defaultConfig + normalizeDbma).
   */
  dbma?: DbmaConfig;
}

/** Bloco de configuração do DBMA (fase 1): flag geral, pesos do roteador e limites do índice. */
export interface DbmaConfig {
  enabled: boolean;
  router: {
    enabled: boolean;
    alpha: number;
    beta: number;
    gamma: number;
    delta: number;
  };
  index: {
    maxEntries: number;
    summaryChars: number;
    dynamicInjection: boolean;
  };
}

/**
 * Defaults do DBMA: desligado por padrão (opt-in explícito).
 * Pesos espelham `DEFAULT_WEIGHTS` de core/dbma-router.ts (importados acima);
 * `index.summaryChars` espelha `DEFAULT_SUMMARY_CHARS` de core/dbma-index.ts (160, duplicado
 * aqui para evitar arrastar db.ts/sqlite para o carregamento da config).
 */
export function defaultDbmaConfig(): DbmaConfig {
  return {
    enabled: false,
    router: {
      enabled: false,
      alpha: DBMA_DEFAULT_WEIGHTS.alpha,
      beta: DBMA_DEFAULT_WEIGHTS.beta,
      gamma: DBMA_DEFAULT_WEIGHTS.gamma,
      delta: DBMA_DEFAULT_WEIGHTS.delta,
    },
    index: {
      maxEntries: 8,
      summaryChars: 160,
      dynamicInjection: false,
    },
  };
}

/** Número finito (e opcionalmente >= min); caso contrário devolve o fallback. */
function finiteOr(value: unknown, fallback: number, min = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  if (value < min) return fallback;
  return value;
}

/** Booleano estrito; qualquer outro tipo cai no fallback. */
function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/**
 * Normaliza o bloco `dbma` de forma tolerante: campos ausentes herdam o default e
 * valores inválidos (NaN/Infinity, pesos negativos, maxEntries/summaryChars não finito ou < 1,
 * dynamicInjection não booleano) caem para o default. Nunca lança.
 */
export function normalizeDbma(value: unknown): DbmaConfig {
  const defaults = defaultDbmaConfig();
  const source = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const routerSource =
    source.router && typeof source.router === "object" && !Array.isArray(source.router)
      ? (source.router as Record<string, unknown>)
      : {};
  const indexSource =
    source.index && typeof source.index === "object" && !Array.isArray(source.index)
      ? (source.index as Record<string, unknown>)
      : {};
  return {
    enabled: booleanOr(source.enabled, defaults.enabled),
    router: {
      enabled: booleanOr(routerSource.enabled, defaults.router.enabled),
      alpha: finiteOr(routerSource.alpha, defaults.router.alpha),
      beta: finiteOr(routerSource.beta, defaults.router.beta),
      gamma: finiteOr(routerSource.gamma, defaults.router.gamma),
      delta: finiteOr(routerSource.delta, defaults.router.delta),
    },
    index: {
      maxEntries: finiteOr(indexSource.maxEntries, defaults.index.maxEntries, 1),
      summaryChars: finiteOr(indexSource.summaryChars, defaults.index.summaryChars, 1),
      dynamicInjection: booleanOr(indexSource.dynamicInjection, defaults.index.dynamicInjection),
    },
  };
}

/** Allow-list padrão de agentes escritores operacionais (comportamento histórico preservado). */
export const DEFAULT_WRITER_AGENTS: readonly string[] = ["software-engineer"];

/** Normaliza a allow-list de escritores; ausente/inválida/vazia → default. */
export function normalizeWriterAgents(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  const agents = raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const unique = [...new Set(agents)];
  return unique.length > 0 ? unique : [...DEFAULT_WRITER_AGENTS];
}


export interface ContextBudgetReport {
  compact: boolean;
  nominal: {
    stableTokens: number;
    dynamicTokens: number;
    ragMaxContextTokens: number;
    total: number;
    note: string;
  };
  effective: {
    stableTokens: number;
    dynamicTokens: number;
    ragMaxContextTokens: number;
    planTokens: number;
    whiteboardTokens: number;
    preferenceTokens: number;
    projectTokens: number;
    taskTokens: number;
    maxHypotheses: number;
    agents: {
      adaptiveTokens: number;
      dynamicTokens: number;
      specializationTokens: number;
      strategiesTokens: number;
      intermemoriaTokens?: number;
    };
    snapshot?: { executiveTokens: number; compactTokens: number };
    total: number;
    note: string;
  };
}

/**
 * Resolve o orçamento declarado (nominal) e o efetivo (config aplicada, com perfil compacto).
 * Auditoria do "2300": é a soma dos tetos nominais das seções dinâmicas (580 especialização/adaptação/foco
 * + 560 snapshot/estratégias + 360 plano/mapa + 800 whiteboard), distinta do teto compartilhado de 1400
 * tokens dinâmicos e do total padrão 2200 (800 estáveis + 1400 dinâmicos compartilhados). Manter esta
 * fórmula única para injeção/telemetria.
 */
export function resolveContextBudget(
  config: Config,
  compact = false,
): { config: Config; budget: ContextBudgetReport } {
  const nominalStable = config.injection.stableTokens;
  const nominalDynamic = config.injection.dynamicTokens;
  const nominalRag = config.rag?.maxContextTokens ?? config.injection.dynamicTokens;
  const nominalDynamicEffective =
    config.rag?.enabled === false ? nominalDynamic : Math.min(nominalDynamic, nominalRag);
  const nominal: ContextBudgetReport["nominal"] = {
    stableTokens: nominalStable,
    dynamicTokens: nominalDynamic,
    ragMaxContextTokens: nominalRag,
    total: nominalStable + nominalDynamicEffective,
    note: "nominal = stableTokens + (rag.enabled===false ? dynamicTokens : min(dynamicTokens, rag.maxContextTokens)) = 800+min(1400,1400)=2200; o valor histórico 2300 é a soma dos tetos nominais das seções dinâmicas (580 especialização/adaptação/foco + 560 snapshot/estratégias + 360 plano/mapa + 800 whiteboard), distinta do teto compartilhado 1400 e do total 2200",
  };
  let effectiveConfig: Config = config;
  if (compact) {
    effectiveConfig = {
      ...config,
      injection: {
        ...config.injection,
        stableTokens: Math.min(config.injection.stableTokens, 350),
        dynamicTokens: Math.min(config.injection.dynamicTokens, 450),
        planTokens: Math.min(config.injection.planTokens, 120),
        whiteboardTokens: Math.min(config.injection.whiteboardTokens, 300),
        preferenceTokens: Math.min(config.injection.preferenceTokens, 350),
        projectTokens: Math.min(config.injection.projectTokens, 350),
        taskTokens: Math.min(config.injection.taskTokens, 350),
      },
      rag: {
        ...config.rag,
        maxContextTokens: Math.min(config.rag?.maxContextTokens ?? config.injection.dynamicTokens, 450),
        maxItemsPerChannel: Math.min(config.rag?.maxItemsPerChannel ?? 4, 2),
      },
      agents: {
        adaptiveTokens: Math.min(config.agents?.adaptiveTokens ?? 220, 120),
        dynamicTokens: Math.min(config.agents?.dynamicTokens ?? 180, 100),
        specializationTokens: Math.min(config.agents?.specializationTokens ?? 180, 100),
        strategiesTokens: Math.min(config.agents?.strategiesTokens ?? 140, 100),
        intermemoriaTokens: Math.min(config.agents?.intermemoriaTokens ?? 100, 60),
      },
      snapshot: config.snapshot
        ? {
            ...config.snapshot,
            executiveTokens: Math.min(config.snapshot.executiveTokens ?? 420, 220),
            compactTokens: Math.min(config.snapshot.compactTokens ?? 220, 220),
          }
        : config.snapshot,
    };
  }
  const e = effectiveConfig;
  const effectiveRag = e.rag?.maxContextTokens ?? e.injection.dynamicTokens;
  const effectiveDynamic = e.rag?.enabled === false ? e.injection.dynamicTokens : Math.min(e.injection.dynamicTokens, effectiveRag);
  const budget: ContextBudgetReport = {
    compact,
    nominal,
    effective: {
      stableTokens: e.injection.stableTokens,
      dynamicTokens: effectiveDynamic,
      ragMaxContextTokens: effectiveRag,
      planTokens: e.injection.planTokens,
      whiteboardTokens: e.injection.whiteboardTokens,
      preferenceTokens: e.injection.preferenceTokens,
      projectTokens: e.injection.projectTokens,
      taskTokens: e.injection.taskTokens,
      maxHypotheses: Math.max(0, e.injection.maxHypotheses ?? 2),
      agents: {
        adaptiveTokens: e.agents?.adaptiveTokens ?? 220,
        dynamicTokens: e.agents?.dynamicTokens ?? 180,
        specializationTokens: e.agents?.specializationTokens ?? 180,
        strategiesTokens: e.agents?.strategiesTokens ?? 140,
        intermemoriaTokens: e.agents?.intermemoriaTokens ?? 100,
      },
      ...(e.snapshot
        ? { snapshot: { executiveTokens: e.snapshot.executiveTokens ?? 420, compactTokens: e.snapshot.compactTokens ?? 220 } }
        : {}),
      total: e.injection.stableTokens + effectiveDynamic,
      note: "efetivo = stableTokens + (rag.enabled===false ? dynamicTokens : min(dynamicTokens, rag.maxContextTokens)); perfil compacto limita stable<=350, dynamic/rag<=450, plan<=120, whiteboard<=300, agents/snapshot caps",
    },
  };
  return { config: effectiveConfig, budget };
}

export function defaultConfig(): Config {
  const home = memdHome();
  return {
    host: "127.0.0.1",
    port: 7099,
    db: join(home, "memoria.db"),
    tokenFile: join(home, "token"),
    backupDir: join(home, "backups"),
    locale: "pt",
    llm: {
      enabled: true,
      provider: "opencode",
      providerID: "opencode",
      modelID: "deepseek-v4.1-flash-free",
      serviceFile: "~/.local/state/opencode/service.json",
      timeoutMs: 60_000,
      maxNotesPerTurn: 3,
      maxInputChars: 12_000,
      apiBase: "https://api.deepseek.com",
      apiKeyEnv: "DEEPSEEK_API_KEY",
      apiKeyFile: join(home, "deepseek.key"),
      maxOutputTokens: 800,
      semanticAliases: true,
      maxAuxTokensPerDay: 200_000,
      maxAuxCallsPerDay: 400,
      aliasMinImportance: 0.45,
      aliasBatchSize: 24,
      skipTrivialTurns: true,
      allowGlobalScope: false,
    },
    sleep: { idleMinutes: 30, checkEveryMinutes: 5, maxSlotsPerRun: 200 },
    injection: {
      stableTokens: 800,
      dynamicTokens: 1400,
      preferenceTokens: 220,
      projectTokens: 420,
      taskTokens: 140,
      whiteboardTokens: 800,
      maxHypotheses: 2,
      planTokens: 180,
      tokenEconomy: true,
    },
    git: {
      enabled: true,
      repoDir: join(home, "repos"),
      commitDelayMs: 2000,
      authorName: "Memória Estendida",
      authorEmail: "memoria@local",
      syncFromGit: true,
    },
    map: {
      enabled: true,
      autoRefresh: true,
      maxFiles: 5000,
      maxFileBytes: 512_000,
      refreshDelayMs: 3000,
      injectTokens: 180,
    },
    rag: {
      enabled: true,
      routing: "deterministic",
      fusion: "rrf",
      rerank: true,
      maxContextTokens: 1400,
      maxItemsPerChannel: 4,
      rrfK: 60,
      indexCode: true,
      indexDocuments: true,
      indexGraph: true,
      chunkChars: 1200,
      maxChunksPerFile: 200,
      adaptiveFeedback: true,
    },
    agents: { adaptiveTokens: 220, dynamicTokens: 180, specializationTokens: 180, strategiesTokens: 140, intermemoriaTokens: 100 },
    snapshot: {
      enabled: true,
      executiveTokens: 420,
      compactTokens: 220,
      refreshDebounceMs: 2000,
      includeInInject: true,
      injectWhenChanged: true,
      reinjectAfterTurns: 25,
    },
    attention: {
      enabled: true,
      candidateWindow: 6,
      maxSuspendedPerAgent: 3,
      reassessWithoutProgress: 2,
      quickTasksBeforeReassess: 2,
      hysteresis: 12,
      agingPerCycle: 2,
      explorationBudget: 3,
      peripheralErrorThreshold: 3,
      peripheralWindowMinutes: 15,
      suspendedForgottenHours: 24,
      peripheralSignalTtlMinutes: 60,
      neural: {
        enabled: false,
        modelPath: join(home, "models/attention-nn.json"),
        shadow: true,
        rl: {
          enabled: false,
          learningRate: 0.05,
          maxAbsWeight: 0.5,
          maxAdjustment: 0.25,
        },
      },
      weights: {
        importance: 1.0,
        urgency: 0.8,
        impact: 0.7,
        unblock: 0.8,
        effort: -0.4,
        progress: 0.6,
        confidence: 0.6,
        wait: 0.5,
        switchCost: -0.7,
        learning: 0.4,
        neural: 0.0,
      },
    },
    privacy: {
      restricted: false,
      restrictedProjects: [],
    },
    embeddings: {
      mode: "hash",
      dim: 512,
      fallback: "hash",
      provider: "ollama",
      baseURL: "http://127.0.0.1:11434",
      model: "nomic-embed-text",
      timeoutMs: 15_000,
    },
    reflection: { enabled: false },
    guide: { mode: "off" },
    triggers: { repeatError: 2, editsWithoutTest: 3 },
    exclude: [],
    writerAgents: [...DEFAULT_WRITER_AGENTS],
    dbma: defaultDbmaConfig(),
  };
}

export function configPath(): string {
  return expandHome(process.env.MEMD_CONFIG ?? join(memdHome(), "config.json"));
}

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

function merge<T>(base: T, patch: DeepPartial<T> | undefined): T {
  if (!patch || typeof patch !== "object") return base;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (value === undefined) continue;
    const current = out[key];
    if (value && typeof value === "object" && !Array.isArray(value) && current && typeof current === "object" && !Array.isArray(current)) {
      out[key] = merge(current, value as DeepPartial<unknown>);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

export function loadConfig(): Config {
  const path = configPath();
  const existing = readJson<DeepPartial<Config>>(path);
  const config = merge(defaultConfig(), existing);
  config.writerAgents = normalizeWriterAgents(config.writerAgents);
  config.dbma = normalizeDbma(config.dbma);
  if (!existing) {
    ensureDir(expandHome("~/.memd"));
    writeJsonAtomic(path, config);
  }
  return config;
}
