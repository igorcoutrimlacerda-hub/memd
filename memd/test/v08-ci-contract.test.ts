import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_BENCHMARKS, runBenchGate, type SpawnOutcome } from "../../scripts/bench-ci.ts";
import { checkVersionedResults, scanSecrets } from "../../scripts/versioned-results.ts";
import { defaultConfig, type Config } from "../src/config.ts";
import { Store, type NoteRow, type SessionRow, type SlotRow } from "../src/db.ts";
import { ensureProject, ensureSession } from "../src/core/projects.ts";
import {
  evaluateAcceptanceEvidence,
  evaluateCriteria,
  evidenceExitCode,
  evidenceResultFailure,
  hasPositiveSuccessSignal,
  isVerificationCommandText,
  type EvidenceRow,
} from "../src/core/evidence.ts";
import { recordToolEvidence } from "../src/core/orchestration.ts";
import { inject, workingState } from "../src/core/inject.ts";
import { startTurn, endTurn } from "../src/core/turn.ts";
import { attributeStepOutcome } from "../src/core/outcomes.ts";
import { createApi } from "../src/http.ts";
import { searchNotes } from "../src/core/search.ts";
import { noteEvidenceSufficiency, noteValidity, rankBoost } from "../src/core/ranking.ts";
import { createPlan, setPlanCheckpoint } from "../src/core/plans.ts";
import { retrievalPolicyForAttention } from "../src/core/retrieval-policy.ts";
import { retrieveMultiRag } from "../src/rag/orchestrator.ts";
import { ensureQueryEmbeddingDetailed } from "../src/core/embeddings.ts";
import { buildProjectSnapshot, renderSnapshotCompact } from "../src/snapshot.ts";
import { now } from "../src/util.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (!fn) continue;
    try {
      await fn();
    } catch {
      // ignore
    }
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseConfig(dir: string): Config {
  const config = defaultConfig();
  config.db = join(dir, "memoria.db");
  config.tokenFile = join(dir, "token");
  config.backupDir = join(dir, "backups");
  config.git = { ...config.git, enabled: false, repoDir: join(dir, "repos"), syncFromGit: false };
  config.map = { ...config.map, enabled: false, autoRefresh: false };
  config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
  config.llm = { ...config.llm, enabled: false, apiKeyFile: join(dir, "deepseek.key") };
  config.embeddings = { ...config.embeddings, mode: "off" };
  config.guide = { mode: "off" };
  config.attention = { ...config.attention, enabled: false };
  config.sleep = { ...config.sleep, idleMinutes: 1_000_000, checkEveryMinutes: 1_000_000 };
  config.exclude = [];
  return config;
}

function setup(prefix = "memoria-e10-", mutate?: (config: Config) => void) {
  const dir = tempDir(prefix);
  const config = baseConfig(dir);
  mutate?.(config);
  const store = new Store(config.db);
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
  const projectID = `prj_${Math.random().toString(16).slice(2, 10)}`;
  const sessionID = "ses_e10";
  const directory = join(dir, "projeto");
  const project = ensureProject(store, { id: projectID, directory });
  ensureSession(store, { sessionID, projectID, directory });
  return { dir, config, store, project, projectID, sessionID };
}

function insertNote(
  store: Store,
  projectID: string,
  id: string,
  statement: string,
  options: {
    ts?: number;
    importance?: number;
    type?: string;
    useCount?: number;
    status?: string;
    evidenceType?: string;
    validUntil?: number | null;
  } = {},
): NoteRow {
  const ts = options.ts ?? now();
  store.run(
    `INSERT INTO notes(id, project_id, scope, type, statement, status, evidence, evidence_type, confirmations, times_seen,
       importance, valid, source, valid_until, created_at, updated_at, use_count, last_used_at)
     VALUES(?, ?, 'projeto', ?, ?, ?, ?, ?, 0, 1, ?, 1, 'usuario', ?, ?, ?, ?, NULL)`,
    [
      id,
      projectID,
      options.type ?? "decisao",
      statement,
      options.status ?? "confirmada",
      statement,
      options.evidenceType ?? "usuario",
      options.importance ?? 0.8,
      options.validUntil ?? null,
      ts,
      ts,
      options.useCount ?? 0,
    ],
  );
  const note = store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [id])!;
  store.indexNote(note);
  return note;
}

function slotOf(store: Store, slotID: string): SlotRow {
  return store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID])!;
}

function parseList(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function parseObj(raw: string | null | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw ?? "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function evidenceRow(command: string, output: Record<string, unknown>, id = "evd_1"): EvidenceRow {
  return {
    id,
    project_id: "prj",
    session_id: "ses",
    workspace_id: "ws",
    tool: "bash",
    status: "completed",
    input_json: JSON.stringify({ command }),
    output_json: JSON.stringify(output),
    branch: "",
    commit_sha: "",
    worktree_fingerprint: "",
    created_at: now(),
  };
}

function runScriptCli(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: result.status,
    signal: result.signal ?? null,
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
    error: result.error,
  };
}

interface TmpArtifactSpec {
  rel: string;
  content: string;
  writeContent?: boolean;
  manifestPath?: string;
  manifestBytes?: number;
  manifestSha?: string;
}

function makeVersionedRoot(
  artifacts: TmpArtifactSpec[],
  options: {
    schema?: unknown;
    manifestRaw?: string | null;
    policy?: Record<string, unknown>;
    datasets?: unknown[];
  } = {},
) {
  const root = tempDir("memoria-e10-versioned-");
  const vdir = join(root, "bench", "results", "versioned");
  mkdirSync(vdir, { recursive: true });
  const entries: Array<Record<string, unknown>> = [];
  for (const artifact of artifacts) {
    const buf = Buffer.from(artifact.content, "utf8");
    if (artifact.writeContent !== false) {
      const abs = join(vdir, artifact.rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, buf);
    }
    entries.push({
      path: artifact.manifestPath ?? artifact.rel,
      sha256: artifact.manifestSha ?? createHash("sha256").update(buf).digest("hex"),
      bytes: artifact.manifestBytes ?? buf.length,
      kind: "report",
      sourceKind: "deterministic",
      model: null,
      commit: "0".repeat(40),
      command: "bun test fixture",
      args: null,
      date: null,
      budgetUsd: null,
      spentUsd: null,
      source: "test",
    });
  }
  const manifestPath = join(vdir, "manifest.json");
  if (options.manifestRaw !== null) {
    const raw =
      options.manifestRaw ??
      JSON.stringify(
        {
          schema: options.schema ?? 1,
          generatedBy: "test",
          commit: "0".repeat(40),
          policy: options.policy ?? {
            maxFileBytes: 262144,
            maxTotalBytes: 2097152,
            excludedNames: ["calls.jsonl", "projects.jsonl", "state.json"],
            excludedExtensions: [".err", ".exit"],
          },
          artifacts: entries,
          datasets: options.datasets ?? [],
        },
        null,
        2,
      );
    writeFileSync(manifestPath, raw, "utf8");
  }
  return { root, vdir, manifestPath, entries };
}

function snapshotTree(dir: string): string {
  const lines: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const abs = join(current, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) {
        const digest = createHash("sha256").update(readFileSync(abs)).digest("hex");
        lines.push(`${abs.slice(dir.length)}:${digest}`);
      }
    }
  };
  walk(dir);
  return lines.sort().join("\n");
}

function benchOutcome(overrides: Partial<SpawnOutcome>): SpawnOutcome {
  return { status: 0, signal: null, error: null, timedOut: false, ...overrides };
}

describe("E10 — autenticidade, entrega, uso, política e continuidade (T10)", () => {
  test("E10.1 evidência: allowlist runner×ação, comandos encadeados/mascarados recusados e exit code real", () => {
    const accepted = [
      'BUN_BE_BUN=1 "/Applications/OpenCode.app/Contents/Resources/opencode-cli" test memd/test/v08-ci-contract.test.ts',
      "bun test foo",
      "bun run typecheck",
      "opencode-cli run bench:artifacts:check",
      "node tests/run.js",
      "npm test",
      "cargo test",
      // Aspas simples são literais no shell: `$()`/backtick não executam.
      "bun test '$(echo ok)'",
      'bun test \'`echo ok`\'',
    ];
    for (const command of accepted) expect(isVerificationCommandText(command)).toBe(true);
    const rejected = [
      "bun test && echo ok",
      "bun test || true",
      "bun test; exit 0",
      "bun test | tee out",
      "bun test &",
      "bun test > out",
      "bun test 2>&1",
      "$(bun test)",
      "`bun test`",
      // Substituição dentro de aspas duplas executa no shell real: sempre recusar.
      'bun test "$(echo ok)"',
      'bun test "`echo ok`"',
      'bun test "$(bun test)"',
      'bun test "$((1+1))"',
      'bun test "${HOME}"',
      'bun test "\\`echo ok\\`"',
      'bun test "\\$(echo ok)"',
      "bun test 'x'$(echo ok)",
      "bun test 'x'`echo ok`",
      'sh -c "bun test"',
      'bash -c "bun test"',
      "env bun test",
      "echo bun test",
      "bun -e test",
      "exit",
      "true",
      "false",
      "bun test\necho ok",
    ];
    for (const command of rejected) expect(isVerificationCommandText(command)).toBe(false);

    const failure = (output: Record<string, unknown>) =>
      evidenceResultFailure({ output_json: JSON.stringify(output) });
    expect(failure({ exitCode: 1, success: true, status: "completed" })).toBe("resultado_com_falha");
    expect(failure({ exit_code: 2, ok: true })).toBe("resultado_com_falha");
    expect(failure({ exitCode: 0, success: true })).toBeNull();
    expect(hasPositiveSuccessSignal({ output_json: JSON.stringify({ exitCode: 1, success: true }) })).toBe(false);
    expect(hasPositiveSuccessSignal({ output_json: JSON.stringify({ exit_code: 1, passed: true }) })).toBe(false);
    expect(hasPositiveSuccessSignal({ output_json: JSON.stringify({ exitCode: 0 }) })).toBe(true);
    expect(hasPositiveSuccessSignal({ output_json: JSON.stringify({ exitCode: 0, success: false }) })).toBe(false);
    expect(hasPositiveSuccessSignal({ output_json: JSON.stringify({ success: true }) })).toBe(true);

    const criteria = [
      { id: "tests", kind: "test", description: "bun test foo", command: "bun test foo", required: true },
    ];
    const masked = evaluateCriteria({
      projectID: "prj",
      workspaceDir: ".",
      criteria,
      evidenceRows: [evidenceRow("bun test foo", { exitCode: 1, success: true, status: "completed" })],
    });
    expect(masked.ok).toBe(false);
    const good = evaluateCriteria({
      projectID: "prj",
      workspaceDir: ".",
      criteria,
      evidenceRows: [evidenceRow("bun test foo", { exitCode: 0 })],
    });
    expect(good.ok).toBe(true);
    const chained = evaluateCriteria({
      projectID: "prj",
      workspaceDir: ".",
      criteria: [{ ...criteria[0]!, command: "bun test foo && echo ok" }],
      evidenceRows: [evidenceRow("bun test foo && echo ok", { exitCode: 0 })],
    });
    expect(chained.ok).toBe(false);
  });

  test("E10.2 entrega/ack: inject prepara deliveryID; ack confirma com ownership/idempotência; preparada sem ack permanece prepared", async () => {
    const ctx = setup("memoria-e10-delivery-");
    insertNote(ctx.store, ctx.projectID, "note_delivery_1", "REGRA_ENTREGA contrato ack plugin", {
      evidenceType: "ferramenta",
    });
    const server = createApi({ store: ctx.store, config: ctx.config });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    cleanups.push(() => new Promise<void>((done) => server.close(() => done())));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    const token = readFileSync(ctx.config.tokenFile, "utf8").trim();
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const post = (path: string, body: Record<string, unknown>) =>
      fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });

    const inject1 = await post("/v1/inject", {
      project: { id: ctx.projectID, directory: ctx.project.directory },
      sessionID: ctx.sessionID,
      query: "REGRA_ENTREGA contrato ack",
    });
    expect(inject1.status).toBe(200);
    const body1 = (await inject1.json()) as {
      deliveryID?: string;
      deliveryStatus?: string;
      pluginDeliveryConfirmed?: boolean;
    };
    expect(body1.deliveryID).toBeTruthy();
    expect(body1.deliveryStatus).toBe("prepared");
    expect(body1.pluginDeliveryConfirmed).toBe(false);
    const deliveryID = body1.deliveryID!;
    const rowPrepared = ctx.store.get<{ delivery_status: string; plugin_confirmed_at: number | null; delivery_id: string }>(
      "SELECT delivery_id, delivery_status, plugin_confirmed_at FROM retrieval_usage WHERE delivery_id = ?",
      [deliveryID],
    )!;
    expect(rowPrepared.delivery_status).toBe("prepared");
    expect(rowPrepared.plugin_confirmed_at).toBeNull();

    const ack1 = await post("/v1/inject/ack", {
      projectID: ctx.projectID,
      sessionID: ctx.sessionID,
      deliveryID,
    });
    expect(ack1.status).toBe(200);
    const ackBody1 = (await ack1.json()) as { ok?: boolean; deliveryStatus?: string; idempotent?: boolean };
    expect(ackBody1.ok).toBe(true);
    expect(ackBody1.deliveryStatus).toBe("applied");
    const rowApplied = ctx.store.get<{ delivery_status: string; plugin_confirmed_at: number | null; applied_by_plugin: string }>(
      "SELECT delivery_status, plugin_confirmed_at, applied_by_plugin FROM retrieval_usage WHERE delivery_id = ?",
      [deliveryID],
    )!;
    expect(rowApplied.delivery_status).toBe("applied");
    expect(rowApplied.plugin_confirmed_at).toBeNumber();
    expect(rowApplied.applied_by_plugin).toBeTruthy();
    const ack2 = await post("/v1/inject/ack", { projectID: ctx.projectID, sessionID: ctx.sessionID, deliveryID });
    expect(((await ack2.json()) as { idempotent?: boolean }).idempotent).toBe(true);
    const wrongSession = await post("/v1/inject/ack", { projectID: ctx.projectID, sessionID: "ses_outra", deliveryID });
    expect(wrongSession.status).toBe(403);
    const unknown = await post("/v1/inject/ack", { projectID: ctx.projectID, sessionID: ctx.sessionID, deliveryID: "inj_desconhecida" });
    expect(unknown.status).toBe(404);

    // Preparada e não aplicada pelo plugin: nenhuma confirmação de entrega.
    const inject2 = await post("/v1/inject", {
      project: { id: ctx.projectID, directory: ctx.project.directory },
      sessionID: ctx.sessionID,
      query: "REGRA_ENTREGA contrato ack plugin",
    });
    const body2 = (await inject2.json()) as { deliveryID?: string };
    expect(body2.deliveryID).toBeTruthy();
    expect(body2.deliveryID).not.toBe(deliveryID);
    const rowPrepared2 = ctx.store.get<{ delivery_status: string; plugin_confirmed_at: number | null }>(
      "SELECT delivery_status, plugin_confirmed_at FROM retrieval_usage WHERE delivery_id = ?",
      [body2.deliveryID!],
    )!;
    expect(rowPrepared2.delivery_status).toBe("prepared");
    expect(rowPrepared2.plugin_confirmed_at).toBeNull();
  });

  test("E10.3 uso declarado/inferido/desconhecido separado: menção genérica coincidente não credita", () => {
    const ctx = setup("memoria-e10-use-", (config) => {
      config.injection.dynamicTokens = 500;
      config.rag = { ...config.rag, enabled: true, maxContextTokens: 500, maxItemsPerChannel: 4 };
      config.agents = { adaptiveTokens: 0, dynamicTokens: 0, specializationTokens: 0, strategiesTokens: 0 };
    });
    insertNote(ctx.store, ctx.projectID, "note_coincide", "autenticação", { evidenceType: "ferramenta" });
    insertNote(
      ctx.store,
      ctx.projectID,
      "note_use_class",
      "Configurar cache redis dedicado com TTL curto no modulo de faturas E10",
      { evidenceType: "ferramenta" },
    );

    // Coincidência com termo genérico: unknown, sem crédito.
    startTurn(ctx.store, ctx.config, { project: ctx.project, sessionID: ctx.sessionID, slotID: "slot_coin", text: "autenticação" });
    const session = ctx.store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [ctx.sessionID])!;
    const injectedCoin = inject(
      ctx.store,
      {
        project: ctx.project,
        session,
        slot: slotOf(ctx.store, "slot_coin"),
        query: "autenticação",
        agent: "software-engineer",
        hybrid: false,
        head: "",
      },
      ctx.config,
    );
    expect(injectedCoin.dynamic.stages.deliveredNoteIDs).toContain("note_coincide");
    const endedCoin = endTurn(ctx.store, ctx.config, {
      project: ctx.project,
      sessionID: ctx.sessionID,
      slotID: "slot_coin",
      userText: "autenticação",
      assistantText: "Falei sobre autenticação no projeto",
      ts: now(),
    });
    expect(endedCoin.usedStatus).toBe("unknown");
    expect(endedCoin.useClassification).toBe("unknown");
    expect(ctx.store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = 'note_coincide'")?.use_count).toBe(0);
    const usageCoin = ctx.store.get<{ used_note_ids_json: string; used_status: string; telemetry_json: string }>(
      "SELECT used_note_ids_json, used_status, telemetry_json FROM retrieval_usage WHERE project_id = ? AND session_id = ? AND slot_id = ?",
      [ctx.projectID, ctx.sessionID, "slot_coin"],
    )!;
    expect(parseList(usageCoin.used_note_ids_json)).toEqual([]);
    expect(usageCoin.used_status).toBe("unknown");
    const telemetryCoin = parseObj(usageCoin.telemetry_json);
    expect(telemetryCoin.useClassification).toBe("unknown");
    expect((telemetryCoin.useClassificationCounts as Record<string, unknown>).declared).toBe(0);

    // Declarado: usedNoteIDs explícito.
    const query = "cache redis dedicado TTL faturas";
    startTurn(ctx.store, ctx.config, { project: ctx.project, sessionID: ctx.sessionID, slotID: "slot_decl", text: query });
    const injectedDecl = inject(
      ctx.store,
      {
        project: ctx.project,
        session: session,
        slot: slotOf(ctx.store, "slot_decl"),
        query,
        agent: "software-engineer",
        hybrid: false,
        head: "",
      },
      ctx.config,
    );
    expect(injectedDecl.dynamic.stages.deliveredNoteIDs).toContain("note_use_class");
    const endedDecl = endTurn(ctx.store, ctx.config, {
      project: ctx.project,
      sessionID: ctx.sessionID,
      slotID: "slot_decl",
      userText: query,
      assistantText: "ok",
      usedNoteIDs: ["note_use_class"],
      ts: now(),
    });
    expect(endedDecl.useClassification).toBe("declared");
    expect(ctx.store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = 'note_use_class'")?.use_count).toBe(1);
    const usageDecl = ctx.store.get<{ declared_used_note_ids_json: string; telemetry_json: string }>(
      "SELECT declared_used_note_ids_json, telemetry_json FROM retrieval_usage WHERE project_id = ? AND session_id = ? AND slot_id = ?",
      [ctx.projectID, ctx.sessionID, "slot_decl"],
    )!;
    expect(parseList(usageDecl.declared_used_note_ids_json)).toEqual(["note_use_class"]);
    expect(parseObj(usageDecl.telemetry_json).useClassification).toBe("declared");

    // Inferido: referência distintiva inequívoca (statement completo).
    startTurn(ctx.store, ctx.config, { project: ctx.project, sessionID: ctx.sessionID, slotID: "slot_inf", text: query });
    inject(
      ctx.store,
      {
        project: ctx.project,
        session: session,
        slot: slotOf(ctx.store, "slot_inf"),
        query,
        agent: "software-engineer",
        hybrid: false,
        head: "",
      },
      ctx.config,
    );
    const statement = ctx.store.get<{ statement: string }>("SELECT statement FROM notes WHERE id = 'note_use_class'")!.statement;
    const endedInf = endTurn(ctx.store, ctx.config, {
      project: ctx.project,
      sessionID: ctx.sessionID,
      slotID: "slot_inf",
      userText: query,
      assistantText: `Aplicado conforme a memória: ${statement}`,
      ts: now(),
    });
    expect(endedInf.useClassification).toBe("inferred");
    expect(endedInf.usedStatus).toBe("observed");
    expect(ctx.store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = 'note_use_class'")?.use_count).toBe(2);
    const usageInf = ctx.store.get<{ inferred_used_note_ids_json: string; telemetry_json: string }>(
      "SELECT inferred_used_note_ids_json, telemetry_json FROM retrieval_usage WHERE project_id = ? AND session_id = ? AND slot_id = ?",
      [ctx.projectID, ctx.sessionID, "slot_inf"],
    )!;
    expect(parseList(usageInf.inferred_used_note_ids_json)).toEqual(["note_use_class"]);
    const telemetryInf = parseObj(usageInf.telemetry_json);
    expect(telemetryInf.useClassification).toBe("inferred");
    expect((telemetryInf.useClassificationCounts as Record<string, unknown>).inferred).toBe(1);
  });

  test("E10.4 memória cortada por orçamento não credita e outcome separa declarado/inferido", () => {
    const ctx = setup("memoria-e10-cut-", (config) => {
      config.injection.dynamicTokens = 120;
      config.rag = { ...config.rag, enabled: true, maxContextTokens: 120, maxItemsPerChannel: 4 };
      config.agents = { adaptiveTokens: 0, dynamicTokens: 0, specializationTokens: 0, strategiesTokens: 0 };
    });
    const plan = createPlan(ctx.store, {
      projectID: ctx.projectID,
      sessionID: ctx.sessionID,
      title: "Plano E10 corte",
      goal: "Não creditar cortada",
      steps: [{ title: "Etapa E10 corte" }],
    });
    const step = plan.steps[0]!;
    ctx.store.run("UPDATE plans SET current_step_id = ? WHERE id = ?", [step.id, plan.id]);
    for (let i = 0; i < 8; i++) {
      insertNote(
        ctx.store,
        ctx.projectID,
        `note_cut_${i}`,
        `REGRA_CORTE_${i} contrato orçamento memória crédito corte ${"detalhe ".repeat(5)}`,
        { evidenceType: "ferramenta" },
      );
    }
    const query = "REGRA_CORTE contrato orçamento memória crédito corte";
    startTurn(ctx.store, ctx.config, { project: ctx.project, sessionID: ctx.sessionID, slotID: "slot_cut", text: query });
    const injected = inject(
      ctx.store,
      {
        project: ctx.project,
        session: ctx.store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [ctx.sessionID])!,
        slot: slotOf(ctx.store, "slot_cut"),
        query,
        agent: "software-engineer",
        hybrid: false,
        head: "",
      },
      ctx.config,
    );
    const delivered = injected.dynamic.stages.deliveredNoteIDs;
    expect(delivered.length).toBeGreaterThan(0);
    const deliveredSet = new Set(delivered);
    const cut = injected.dynamic.stages.retrievedNoteIDs.find((id) => !deliveredSet.has(id));
    expect(cut).toBeDefined();
    endTurn(ctx.store, ctx.config, {
      project: ctx.project,
      sessionID: ctx.sessionID,
      slotID: "slot_cut",
      userText: query,
      assistantText: "ok",
      usedNoteIDs: [...delivered, cut!],
      ts: now(),
    });
    expect(ctx.store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = ?", [cut!])?.use_count ?? 0).toBe(0);
    const deliveredID = delivered[0]!;
    expect(ctx.store.get<{ use_count: number }>("SELECT use_count FROM notes WHERE id = ?", [deliveredID])?.use_count ?? 0).toBe(1);
    const outcome = attributeStepOutcome(ctx.store, {
      projectID: ctx.projectID,
      planID: plan.id,
      stepID: step.id,
      outcome: "completed",
      sessionID: ctx.sessionID,
      dedupeKey: "e10-cut",
    });
    expect(outcome.noteIDs).toContain(deliveredID);
    expect(outcome.noteIDs).not.toContain(cut!);
    expect(outcome.declaredNoteIDs).toContain(deliveredID);
    expect(outcome.inferredNoteIDs ?? []).not.toContain(deliveredID);
    expect(
      ctx.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM memory_utility WHERE project_id = ? AND entity_type = 'note' AND entity_id = ?", [
        ctx.projectID,
        cut!,
      ])?.n ?? 0,
    ).toBe(0);
  });

  test("E10.5 política AFM: decisão antiga/inconsistente não interfere; ação recente consistente orienta (read-only)", () => {
    const ctx = setup("memoria-e10-afm-", (config) => {
      config.attention = { ...config.attention, enabled: true };
      config.injection.dynamicTokens = 420;
      config.rag = { ...config.rag, enabled: true, maxContextTokens: 420, maxItemsPerChannel: 4 };
      config.agents = { adaptiveTokens: 0, dynamicTokens: 0, specializationTokens: 0, strategiesTokens: 0 };
    });
    insertNote(
      ctx.store,
      ctx.projectID,
      "note_afm_reassess",
      "tentativas anteriores falharam com erros e hipoteses descartadas",
      { evidenceType: "ferramenta", status: "hipotese", type: "licao" },
    );
    const ts = now();
    ctx.store.run(
      `INSERT OR REPLACE INTO attention_states(project_id, session_id, agent, state, active_work_id, active_progress,
         exploration_count, reassess_without_progress, quick_tasks_streak, last_progress_at, last_decision_at, created_at, updated_at)
       VALUES(?, ?, ?, 'FOCUS', NULL, 0, 0, 0, 0, NULL, ?, ?, ?)`,
      [ctx.projectID, ctx.sessionID, "software-engineer", ts, ts, ts],
    );
    const seedDecision = (id: string, action: string, createdAt: number) =>
      ctx.store.run(
        `INSERT INTO attention_decisions(id, project_id, session_id, agent, from_state, to_state, from_work_id, to_work_id,
           action, reason, score, switch_cost, progress_delta, meta_json, created_at)
         VALUES(?, ?, ?, ?, 'FOCUS', 'FOCUS', NULL, NULL, ?, 'teste', 0, 0, 0, '{}', ?)`,
        [id, ctx.projectID, ctx.sessionID, "software-engineer", action, createdAt],
      );
    const snapshot = () =>
      JSON.stringify({
        states: ctx.store.all("SELECT * FROM attention_states WHERE project_id = ? ORDER BY session_id, agent", [ctx.projectID]),
        decisions: ctx.store.all("SELECT * FROM attention_decisions WHERE project_id = ? ORDER BY id", [ctx.projectID]),
        snapshots: ctx.store.all("SELECT * FROM task_snapshots WHERE project_id = ? ORDER BY id", [ctx.projectID]),
        plans: ctx.store.all("SELECT * FROM plans WHERE project_id = ? ORDER BY id", [ctx.projectID]),
      });

    seedDecision("dec_old", "reconsider", ts - 10_000);
    const before = snapshot();
    const policyOld = retrievalPolicyForAttention(ctx.store, ctx.config, {
      projectID: ctx.projectID,
      sessionID: ctx.sessionID,
      agent: "software-engineer",
    });
    expect(policyOld.intent).toBe("focus");
    expect(policyOld.action).toBeNull();
    expect(policyOld.reasons).toContain("acao_afm_antiga_ignorada");
    const ragOld = retrieveMultiRag(ctx.store, ctx.config, {
      projectID: ctx.projectID,
      projectDir: ctx.project.directory,
      query: "investigacao problema",
      sessionID: ctx.sessionID,
      agent: "software-engineer",
    });
    expect(ragOld.policy.intent).toBe("focus");
    expect(snapshot()).toBe(before);

    seedDecision("dec_recent", "resume", ts);
    const beforeRecent = snapshot();
    const policyRecent = retrievalPolicyForAttention(ctx.store, ctx.config, {
      projectID: ctx.projectID,
      sessionID: ctx.sessionID,
      agent: "software-engineer",
    });
    expect(policyRecent.intent).toBe("resume");
    expect(policyRecent.action).toBe("resume");
    expect(policyRecent.freshnessFirst).toBe(true);
    expect(snapshot()).toBe(beforeRecent);
  });

  test("E10.6 ausência de memória: telemetria/resultado indicam ausência e nenhuma memória é fabricada", () => {
    const ctx = setup("memoria-e10-absent-");
    startTurn(ctx.store, ctx.config, {
      project: ctx.project,
      sessionID: ctx.sessionID,
      slotID: "slot_absent",
      text: "assunto inexistente xyz sem memoria",
    });
    const result = inject(
      ctx.store,
      {
        project: ctx.project,
        session: ctx.store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [ctx.sessionID])!,
        slot: slotOf(ctx.store, "slot_absent"),
        query: "assunto inexistente xyz sem memoria",
        agent: "software-engineer",
        hybrid: false,
        head: "",
      },
      ctx.config,
    );
    expect(result.memoryFound).toBe(false);
    expect(result.memoryAbsence).toBe("no_relevant_memory");
    expect(result.contextBudget.memoryFound).toBe(false);
    expect(result.dynamic.noteIDs).toEqual([]);
    expect(result.dynamic.stages.includedNoteIDs).toEqual([]);
    expect(result.dynamic.stages.deliveredNoteIDs).toEqual([]);
    expect(result.dynamic.text).toContain("Nenhuma memória relevante encontrada");
    expect(searchNotes(ctx.store, { projectID: ctx.projectID, query: "assunto inexistente xyz", limit: 10 })).toEqual([]);
    const usage = ctx.store.get<{ telemetry_json: string }>(
      "SELECT telemetry_json FROM retrieval_usage WHERE project_id = ? AND session_id = ? AND slot_id = ?",
      [ctx.projectID, ctx.sessionID, "slot_absent"],
    )!;
    const telemetry = parseObj(usage.telemetry_json);
    expect(telemetry.memoryFound).toBe(false);
    expect(telemetry.memoryAbsence).toBe("no_relevant_memory");
    const ended = endTurn(ctx.store, ctx.config, {
      project: ctx.project,
      sessionID: ctx.sessionID,
      slotID: "slot_absent",
      userText: "assunto inexistente xyz",
      assistantText: "Não há memória sobre isso.",
      ts: now(),
    });
    expect(ended.usedStatus).toBe("unknown");
  });

  test("E10.7 evidência de revisão anterior: expirada/stale exige revalidação e evidência atualizada volta a valer", () => {
    const ctx = setup("memoria-e10-reval-");
    const fixedTs = 1_700_000_000_000;
    const note = insertNote(
      ctx.store,
      ctx.projectID,
      "note_reval",
      "Evidência de revisão anterior sobre contrato de pagamento",
      { ts: fixedTs, status: "confirmada", validUntil: fixedTs - 1_000 },
    );
    const oldValidity = noteValidity(note, fixedTs);
    expect(oldValidity.expired).toBe(true);
    expect(oldValidity.revalidationRequired).toBe(true);
    expect(oldValidity.sufficientForSuccess).toBe(false);
    expect(noteEvidenceSufficiency(note, fixedTs)).not.toBe("sufficient");
    const staleValidity = noteValidity(note, fixedTs, { stale: true });
    expect(staleValidity.revalidationRequired).toBe(true);
    expect(staleValidity.sufficientForSuccess).toBe(false);
    const oldBoost = rankBoost(note, ctx.projectID, fixedTs);

    // Revalidação: validade atualizada torna a evidência suficiente novamente.
    ctx.store.run("UPDATE notes SET valid_until = ?, updated_at = ? WHERE id = ?", [fixedTs + 100_000, fixedTs, note.id]);
    const revalidated = ctx.store.get<NoteRow>("SELECT * FROM notes WHERE id = ?", [note.id])!;
    const newValidity = noteValidity(revalidated, fixedTs);
    expect(newValidity.expired).toBe(false);
    expect(newValidity.revalidationRequired).toBe(false);
    expect(newValidity.sufficientForSuccess).toBe(true);
    expect(noteEvidenceSufficiency(revalidated, fixedTs)).toBe("sufficient");
    expect(rankBoost(revalidated, ctx.projectID, fixedTs)).toBeGreaterThan(oldBoost);
  });

  test("E10.8 memórias contraditórias: conflito identificado e não tratadas como evidência suficiente", () => {
    const ctx = setup("memoria-e10-conflict-");
    const fixedTs = 1_700_000_000_000;
    const a = insertNote(ctx.store, ctx.projectID, "note_conf_a", "Ativar cache redis no módulo de pedidos", {
      ts: fixedTs,
      status: "contestada",
      evidenceType: "ferramenta",
    });
    const b = insertNote(ctx.store, ctx.projectID, "note_conf_b", "Desativar cache redis no módulo de pedidos", {
      ts: fixedTs,
      status: "contestada",
      evidenceType: "ferramenta",
    });
    for (const note of [a, b]) {
      const validity = noteValidity(note, fixedTs);
      expect(validity.contested).toBe(true);
      expect(validity.conflict).toBe(true);
      expect(validity.revalidationRequired).toBe(true);
      expect(validity.sufficientForSuccess).toBe(false);
      expect(noteEvidenceSufficiency(note, fixedTs)).not.toBe("sufficient");
    }
    startTurn(ctx.store, ctx.config, {
      project: ctx.project,
      sessionID: ctx.sessionID,
      slotID: "slot_conf",
      text: "cache redis pedidos",
    });
    const injected = inject(
      ctx.store,
      {
        project: ctx.project,
        session: ctx.store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [ctx.sessionID])!,
        slot: slotOf(ctx.store, "slot_conf"),
        query: "cache redis pedidos",
        agent: "software-engineer",
        hybrid: false,
        head: "",
      },
      ctx.config,
    );
    const flagged = injected.contextBudget.deliveredValidity.find(
      (item) => item.noteID === "note_conf_a" || item.noteID === "note_conf_b",
    );
    expect(flagged?.conflict).toBe(true);
    expect(flagged?.sufficientForSuccess).toBe(false);
  });

  test("E10.9 retomada entre sessões preserva objetivo/restrições/checkpoint (snapshot/workingState/inject)", () => {
    const ctx = setup("memoria-e10-resume-", (config) => {
      config.snapshot = { ...config.snapshot, enabled: true, includeInInject: true, injectWhenChanged: true };
    });
    const plan = createPlan(ctx.store, {
      projectID: ctx.projectID,
      sessionID: ctx.sessionID,
      title: "Retomada E10",
      goal: "OBJETIVO_E10_PRESERVADO",
      acceptance: "ACEITE_E10_PRESERVADO",
      risks: ["RESTRICAO_E10_PRESERVADA"],
      steps: [{ title: "Etapa retomada E10", acceptance: "aceite etapa E10" }],
    });
    const step = plan.steps[0]!;
    setPlanCheckpoint(ctx.store, ctx.projectID, plan.id, "CHECKPOINT_E10_PRESERVADO", step.id);
    const snapshot = buildProjectSnapshot(ctx.store, ctx.projectID)!.snapshot;
    const compact = renderSnapshotCompact(snapshot, "planner", 420);
    expect(compact).toContain("OBJETIVO_E10_PRESERVADO");
    expect(compact).toContain("RESTRICAO_E10_PRESERVADA");
    const working = workingState(ctx.store, ctx.projectID, ctx.sessionID);
    expect(working).toContain("Retomada E10");
    expect(working).toContain("CHECKPOINT_E10_PRESERVADO");

    const newSessionID = "ses_e10_nova";
    ensureSession(ctx.store, { sessionID: newSessionID, projectID: ctx.projectID, directory: ctx.project.directory });
    startTurn(ctx.store, ctx.config, {
      project: ctx.project,
      sessionID: newSessionID,
      slotID: "slot_resume_new",
      text: "continuar o trabalho",
    });
    const injected = inject(
      ctx.store,
      {
        project: ctx.project,
        session: ctx.store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [newSessionID])!,
        slot: slotOf(ctx.store, "slot_resume_new"),
        query: "continuar o trabalho",
        agent: "software-engineer",
        hybrid: false,
        head: "",
      },
      ctx.config,
    );
    expect(injected.dynamic.text).toContain("CHECKPOINT_E10_PRESERVADO");
    expect(injected.dynamic.text).toContain("OBJETIVO_E10_PRESERVADO");
  });

  test("E10.10 provedor semântico indisponível local degrada para fallback local dentro do prazo, sem query embedding inválido", async () => {
    const dir = tempDir("memoria-e10-semantic-");
    const config = baseConfig(dir);
    let calls = 0;
    const failing = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        calls++;
        return new Response("falha local", { status: 500 });
      },
    });
    cleanups.push(() => failing.stop(true));
    config.embeddings = {
      ...config.embeddings,
      mode: "semantic-local",
      provider: "openai-compatible",
      baseURL: `http://127.0.0.1:${failing.port}`,
      model: "local-fake",
      timeoutMs: 150,
    };
    const store = new Store(config.db);
    cleanups.push(() => store.close());
    const project = ensureProject(store, { id: "prj_e10_sem", directory: join(dir, "proj") });
    const sessionID = "ses_e10_sem";
    ensureSession(store, { sessionID, projectID: project.id, directory: join(dir, "proj") });
    insertNote(store, project.id, "note_sem_local", "REGRA_SEMANTICA fallback lexical local dentro do prazo", {
      evidenceType: "ferramenta",
    });
    const started = Date.now();
    const status = await ensureQueryEmbeddingDetailed(store, config, "REGRA_SEMANTICA fallback lexical", project.id);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(2000);
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(status.ok).toBe(false);
    expect(status.degraded).toBe(true);
    expect(status.status).toBe("unavailable");
    expect(status.fallback).toBe("local");
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM query_embeddings")?.n ?? 0).toBe(0);
    const localHits = searchNotes(store, {
      projectID: project.id,
      query: "REGRA_SEMANTICA fallback lexical",
      limit: 10,
      hybrid: true,
    });
    expect(localHits.some((hit) => hit.note.id === "note_sem_local")).toBe(true);
  });

  test("E10.11 CI: workflow executa typecheck, testes, benchmark determinístico e check de manifesto, sem segredos/publicação/mascaramento", () => {
    const workflow = readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
    // Critério E10_ci: arquivo casa bench|versioned-results.
    expect(workflow).toMatch(/bench|versioned-results/);
    expect(workflow).toContain("bun run typecheck");
    expect(workflow).toContain("bun test memd/test");
    expect(workflow).toContain("bun test plugin/test");
    expect(workflow).toContain("bun run bench:ci");
    expect(workflow).toContain("bun run bench:artifacts:check");
    expect(workflow).toMatch(/permissions:\s*\n\s+contents:\s*read/);
    // Ordem: benchmark e artifacts check após os testes.
    expect(workflow.indexOf("bun run bench:ci")).toBeGreaterThan(workflow.indexOf("bun test plugin/test"));
    expect(workflow.indexOf("bun run bench:artifacts:check")).toBeGreaterThan(workflow.indexOf("bun run bench:ci"));
    // Sem segredos/release/publicação/push automáticos no workflow.
    expect(workflow).not.toMatch(/\bsecrets\./);
    expect(workflow).not.toMatch(/sk-[A-Za-z0-9_-]{16,}/);
    expect(workflow).not.toMatch(/Bearer\s+[A-Za-z0-9._-]{10,}/);
    expect(workflow).not.toMatch(/\bgh release\b|\bnpm publish\b|\btwine upload\b|\bgit push\b/);
    // Env de API vazio (sem segredo hardcoded).
    for (const line of workflow.split("\n").filter((l) => l.includes("DEEPSEEK_API_KEY"))) {
      expect(line.trim()).toBe('DEEPSEEK_API_KEY: ""');
    }
    // Passos de benchmark/artefatos não mascaram falhas.
    const lines = workflow.split("\n");
    const stepLines = lines.filter(
      (line) => line.includes("run: bun run bench:ci") || line.includes("run: bun run bench:artifacts:check"),
    );
    expect(stepLines.length).toBeGreaterThanOrEqual(2);
    for (const line of stepLines) {
      expect(line).not.toContain("||");
      expect(line).not.toContain("exit 0");
      expect(line).not.toContain(";");
      expect(line).not.toContain("|");
      expect(line).not.toContain("&&");
    }
  });

  test("E10.12 package.json: scripts typecheck/test/bench:ci/bench:artifacts:check apontam para runners reais", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    const scripts = pkg.scripts ?? {};
    expect(scripts.typecheck).toBe("tsc --noEmit -p tsconfig.json");
    expect(scripts.test).toBe("bun test");
    expect(scripts["bench:ci"]).toBe("bun scripts/bench-ci.ts");
    expect(scripts["bench:artifacts:check"]).toBe("bun scripts/versioned-results.ts --check");
    expect(scripts["bench:artifacts:collect"]).toBe("bun scripts/versioned-results.ts --collect");
  });

  test("E10.13 bench:artifacts:check real: offline/somente leitura, baseline do repo OK e fonte sem rede", () => {
    const source = readFileSync(join(REPO_ROOT, "scripts", "versioned-results.ts"), "utf8");
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/node:https?\b|node:net\b|node:dgram\b|node:dns\b/);
    expect(source).not.toMatch(/https?:\/\//);
    const missingHome = join(tempDir("memoria-e10-home-"), "sem-memd");
    const result = runScriptCli(["scripts/versioned-results.ts", "--check"], {
      HOME: missingHome,
      MEMD_HOME: missingHome,
      DEEPSEEK_API_KEY: "",
    });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("OK: 37 artefatos verificados (494033 bytes), 9 datasets referenciados");
    expect(result.stderr).toBe("");
  });

  test("E10.14 manifesto/artefatos: falhas controladas em tmpdir (schema/path/segredo/proibido/limites/extra) com exit real e sem mutação", () => {
    const env = { HOME: join(tempDir("memoria-e10-home-"), "sem-memd"), DEEPSEEK_API_KEY: "" };

    // Válido + somente leitura.
    const valid = makeVersionedRoot([{ rel: "report.json", content: '{"ok":true}' }]);
    const before = snapshotTree(valid.root);
    const okResult = checkVersionedResults(valid.root);
    expect(okResult.ok).toBe(true);
    expect(okResult.exitCode).toBe(0);
    expect(okResult.divergences).toEqual([]);
    expect(okResult.message).toContain("OK: 1 artefatos verificados");
    expect(snapshotTree(valid.root)).toBe(before);
    const cliOk = runScriptCli(["scripts/versioned-results.ts", "--check", "--root", valid.root], env);
    expect(cliOk.status).toBe(0);
    expect(cliOk.stdout).toContain("OK: 1 artefatos verificados");
    expect(snapshotTree(valid.root)).toBe(before);

    // Artefato alterado (bytes/sha divergentes).
    const tampered = makeVersionedRoot([{ rel: "report.json", content: '{"ok":true}' }]);
    writeFileSync(join(tampered.vdir, "report.json"), '{"ok":false,"changed":true}', "utf8");
    const tamperedBefore = snapshotTree(tampered.root);
    const tamperedResult = checkVersionedResults(tampered.root);
    expect(tamperedResult.ok).toBe(false);
    expect(tamperedResult.exitCode).toBe(1);
    expect(tamperedResult.divergences.some((d) => d.includes("bytes divergentes"))).toBe(true);
    expect(tamperedResult.divergences.some((d) => d.includes("sha256 divergente"))).toBe(true);
    expect(snapshotTree(tampered.root)).toBe(tamperedBefore);
    const cliTampered = runScriptCli(["scripts/versioned-results.ts", "--check", "--root", tampered.root], env);
    expect(cliTampered.status).toBe(1);
    expect(cliTampered.stderr).toContain("[divergência]");

    // Sha divergente com mesmos bytes.
    const badSha = checkVersionedResults(
      makeVersionedRoot([{ rel: "report.json", content: '{"ok":true}', manifestSha: "0".repeat(64) }]).root,
    );
    expect(badSha.ok).toBe(false);
    expect(badSha.divergences.some((d) => d.includes("sha256 divergente"))).toBe(true);

    // Ausente.
    const missing = checkVersionedResults(
      makeVersionedRoot([{ rel: "report.json", content: '{"ok":true}', writeContent: false }]).root,
    );
    expect(missing.ok).toBe(false);
    expect(missing.divergences.some((d) => d.includes("ausente: report.json"))).toBe(true);

    // Extra não listado.
    const extraRoot = makeVersionedRoot([{ rel: "report.json", content: '{"ok":true}' }]);
    writeFileSync(join(extraRoot.vdir, "extra.json"), "{}", "utf8");
    const extra = checkVersionedResults(extraRoot.root);
    expect(extra.ok).toBe(false);
    expect(extra.divergences.some((d) => d.includes("não listado no manifesto: extra.json"))).toBe(true);

    // Manifesto ausente.
    const missingManifest = checkVersionedResults(
      makeVersionedRoot([{ rel: "report.json", content: "{}" }], { manifestRaw: null }).root,
    );
    expect(missingManifest.ok).toBe(false);
    expect(missingManifest.errors.join(" ")).toContain("manifesto ausente");

    // Manifesto inválido (JSON) e schema desconhecido.
    const invalidJson = checkVersionedResults(
      makeVersionedRoot([{ rel: "report.json", content: "{}" }], { manifestRaw: "{nao-json" }).root,
    );
    expect(invalidJson.ok).toBe(false);
    expect(invalidJson.errors.join(" ")).toContain("manifesto inválido");
    const invalidSchema = checkVersionedResults(
      makeVersionedRoot([{ rel: "report.json", content: "{}" }], { schema: 2 }).root,
    );
    expect(invalidSchema.ok).toBe(false);
    expect(invalidSchema.errors.join(" ")).toContain("esquema de manifesto não reconhecido");
    const cliNoManifest = runScriptCli(
      [
        "scripts/versioned-results.ts",
        "--check",
        "--root",
        makeVersionedRoot([{ rel: "report.json", content: "{}" }], { manifestRaw: null }).root,
      ],
      env,
    );
    expect(cliNoManifest.status).toBe(1);
    expect(cliNoManifest.stderr).toContain("[erro] manifesto ausente");

    // Segredo sintético.
    const secret = checkVersionedResults(
      makeVersionedRoot([{ rel: "report.json", content: '{"key":"sk-abcdefghijklmnop1234"}' }]).root,
    );
    expect(secret.ok).toBe(false);
    expect(secret.divergences.some((d) => d.includes("possível segredo (sk-key)"))).toBe(true);

    // Nome/extensão proibidos (constantes e política do manifesto).
    const forbiddenName = checkVersionedResults(
      makeVersionedRoot([{ rel: "state.json", content: "{}" }]).root,
    );
    expect(forbiddenName.ok).toBe(false);
    expect(forbiddenName.divergences.some((d) => d.includes("nome proibido (state.json)"))).toBe(true);
    const forbiddenExt = checkVersionedResults(
      makeVersionedRoot([{ rel: "log.err", content: "erro" }]).root,
    );
    expect(forbiddenExt.ok).toBe(false);
    expect(forbiddenExt.divergences.some((d) => d.includes("extensão proibida (.err)"))).toBe(true);
    const forbiddenPolicy = checkVersionedResults(
      makeVersionedRoot([{ rel: "custom.json", content: "{}" }], {
        policy: {
          maxFileBytes: 262144,
          maxTotalBytes: 2097152,
          excludedNames: ["custom.json"],
          excludedExtensions: [],
        },
      }).root,
    );
    expect(forbiddenPolicy.ok).toBe(false);
    expect(forbiddenPolicy.divergences.some((d) => d.includes("nome proibido (custom.json)"))).toBe(true);

    // Path traversal.
    const traversal = checkVersionedResults(
      makeVersionedRoot([{ rel: "report.json", content: "{}", manifestPath: "../fora.json" }]).root,
    );
    expect(traversal.ok).toBe(false);
    expect(traversal.divergences.some((d) => d.includes("caminho inválido no manifesto"))).toBe(true);

    // Arquivo grande (> 256 KB).
    const bigContent = `{"data":"${"a ".repeat(131073)}"}`;
    expect(Buffer.byteLength(bigContent)).toBeGreaterThan(256 * 1024);
    const big = checkVersionedResults(makeVersionedRoot([{ rel: "big.json", content: bigContent }]).root);
    expect(big.ok).toBe(false);
    expect(big.divergences.some((d) => d.includes("acima do limite de 256 KB"))).toBe(true);

    // Total acima de 2 MB (9 arquivos de 240 KB, cada um abaixo de 256 KB).
    const medium = `{"data":"${"a ".repeat(119980)}"}`;
    expect(Buffer.byteLength(medium)).toBeLessThan(256 * 1024);
    const manyArtifacts = Array.from({ length: 9 }, (_, i) => ({
      rel: `part${i}.json`,
      content: medium,
    }));
    const total = checkVersionedResults(makeVersionedRoot(manyArtifacts).root);
    expect(total.ok).toBe(false);
    expect(total.divergences.some((d) => d.includes("total acima do teto de 2 MB"))).toBe(true);
  });

  test("E10.15 runner bench:ci: ok/falha/timeout/sinal/erro de spawn propagam exit code real sem mascarar", () => {
    const commands = [
      { benchmark: "ok", script: "bench/ok.ts" },
      { benchmark: "fail", script: "bench/fail.ts" },
      { benchmark: "timeout", script: "bench/timeout.ts" },
      { benchmark: "signal", script: "bench/signal.ts" },
      { benchmark: "spawn-error", script: "bench/spawn.ts" },
    ];
    const logs: string[] = [];
    const gate = runBenchGate({
      commands,
      log: (line) => logs.push(line),
      spawn: (command): SpawnOutcome => {
        switch (command.benchmark) {
          case "ok":
            return benchOutcome({ status: 0 });
          case "fail":
            return benchOutcome({ status: 3 });
          case "timeout":
            return benchOutcome({ status: null, timedOut: true, error: { code: "ETIMEDOUT" } });
          case "signal":
            return benchOutcome({ status: null, signal: "SIGTERM" });
          default:
            return benchOutcome({ status: null, error: { code: "ENOENT" } });
        }
      },
    });
    expect(gate.ok).toBe(false);
    expect(gate.exitCode).toBe(3);
    expect(gate.failed).toEqual(["fail", "timeout", "signal", "spawn-error"]);
    const byName = new Map(gate.results.map((result) => [result.benchmark, result]));
    expect(byName.get("ok")).toMatchObject({ exitCode: 0, passed: true });
    expect(byName.get("fail")).toMatchObject({ exitCode: 3, passed: false });
    expect(byName.get("timeout")).toMatchObject({ exitCode: 124, passed: false, timedOut: true });
    expect(byName.get("signal")).toMatchObject({ exitCode: 143, passed: false, signal: "SIGTERM" });
    expect(byName.get("spawn-error")).toMatchObject({ exitCode: 127, passed: false, error: "ENOENT" });
    expect(logs).toContain("[ok] ok (exit 0)");
    expect(logs.some((line) => line.includes("[falha] fail") && line.includes("exitCode=3"))).toBe(true);
    expect(logs.some((line) => line.includes("[falha] timeout") && line.includes("timedOut"))).toBe(true);
    expect(gate.summary).toContain("FALHOU: 1/5");

    // Todos OK: exit 0 e estrutura por benchmark.
    const okOnly = runBenchGate({
      commands: [{ benchmark: "ok", script: "bench/ok.ts" }],
      spawn: () => benchOutcome({ status: 0 }),
    });
    expect(okOnly.ok).toBe(true);
    expect(okOnly.exitCode).toBe(0);
    expect(okOnly.failed).toEqual([]);
    expect(okOnly.results[0]).toMatchObject({ benchmark: "ok", exitCode: 0, passed: true });

    // Lista padrão é offline/determinística e não usa --live.
    const names = DEFAULT_BENCHMARKS.map((command) => command.benchmark);
    expect(names).toEqual([
      "run",
      "strategies",
      "experience",
      "attention",
      "attention-sim",
      "coordination",
      "cognition",
      "continuity",
      "caaa",
      "snapshot",
      "alias-recall",
    ]);
    for (const command of DEFAULT_BENCHMARKS) {
      expect(command.args ?? []).not.toContain("--live");
    }
  });

  test("E10.16 runner bench:ci real: exit code de processo filho é propagado (sem shell/mascaramento)", () => {
    const dir = tempDir("memoria-e10-bench-runner-");
    const okScript = join(dir, "ok.js");
    const failScript = join(dir, "fail.js");
    const signalScript = join(dir, "signal.js");
    const timeoutScript = join(dir, "timeout.js");
    writeFileSync(okScript, "process.exit(0);\n", "utf8");
    writeFileSync(failScript, "process.exit(7);\n", "utf8");
    writeFileSync(signalScript, 'process.kill(process.pid, "SIGTERM");\n', "utf8");
    writeFileSync(timeoutScript, "await new Promise((resolve) => setTimeout(resolve, 5000));\n", "utf8");
    const logs: string[] = [];
    const gate = runBenchGate({
      commands: [
        { benchmark: "real-ok", script: okScript },
        { benchmark: "real-fail", script: failScript },
        { benchmark: "real-signal", script: signalScript },
        { benchmark: "real-timeout", script: timeoutScript },
      ],
      timeoutMs: 400,
      log: (line) => logs.push(line),
      cwd: REPO_ROOT,
    });
    expect(gate.ok).toBe(false);
    const byName = new Map(gate.results.map((result) => [result.benchmark, result]));
    expect(byName.get("real-ok")).toMatchObject({ exitCode: 0, passed: true });
    expect(byName.get("real-fail")).toMatchObject({ exitCode: 7, passed: false });
    expect(byName.get("real-signal")).toMatchObject({ passed: false, signal: "SIGTERM" });
    expect(byName.get("real-signal")?.exitCode).toBe(143);
    expect(byName.get("real-timeout")).toMatchObject({ exitCode: 124, passed: false, timedOut: true });
    expect(gate.exitCode).toBe(7);
    expect(logs.some((line) => line.includes("[falha] real-fail") && line.includes("exitCode=7"))).toBe(true);
  });

  test("E10.17 alias-recall fixture congelada: default determinístico sem banco real; --live é explícito", () => {
    const fixtureText = readFileSync(join(REPO_ROOT, "bench", "fixtures", "alias-recall.json"), "utf8");
    expect(scanSecrets(fixtureText)).toBeNull();
    const fixture = JSON.parse(fixtureText) as { schema: number; notes: Array<{ id: string; aliases: string }> };
    expect(fixture.schema).toBe(1);
    expect(fixture.notes.length).toBe(8);
    expect(fixture.notes.every((note) => note.id.startsWith("fx_note_") && note.aliases.length > 0)).toBe(true);

    const env = {
      HOME: join(tempDir("memoria-e10-alias-home-"), "sem-memd"),
      MEMD_DB: join(tempDir("memoria-e10-alias-db-"), "nao-existe.db"),
      DEEPSEEK_API_KEY: "",
    };
    const first = runScriptCli(["bench/alias-recall.ts", "--json"], env);
    const second = runScriptCli(["bench/alias-recall.ts", "--json"], env);
    expect(first.error).toBeUndefined();
    expect(first.status).toBe(0);
    expect(second.status).toBe(0);
    expect(first.stdout).toBe(second.stdout);
    const report = JSON.parse(first.stdout) as {
      benchmark: string;
      mode: string;
      deterministic: boolean;
      source: string;
      notes: number;
      aliasQueries: number;
      statementQueries: number;
      alias: { withAliases: number; withoutAliases: number; hitsWith: number; hitsWithout: number };
      statement: { withAliases: number; withoutAliases: number; hitsWith: number; hitsWithout: number };
    };
    expect(report.benchmark).toBe("alias-recall");
    expect(report.mode).toBe("frozen");
    expect(report.deterministic).toBe(true);
    expect(report.source).toBe("fixture:alias-recall-frozen-e10");
    expect(report.notes).toBe(8);
    expect(report.aliasQueries).toBe(28);
    expect(report.statementQueries).toBe(8);
    expect(report.alias.hitsWith).toBe(28);
    expect(report.alias.hitsWithout).toBe(0);
    expect(report.alias.withAliases).toBeGreaterThan(report.alias.withoutAliases);
    expect(report.statement.hitsWith).toBe(8);
    expect(report.statement.hitsWithout).toBe(8);
    expect(first.stdout).not.toContain(env.HOME);
    expect(first.stdout).not.toContain("memoria-alias-recall");

    // --live é opt-in explícito; banco inexistente falha sem cair silenciosamente na fixture.
    const live = runScriptCli(["bench/alias-recall.ts", "--live", "--json"], env);
    expect(live.status).toBe(1);
    expect(live.stderr).toContain("--live");
  });

  test("E10.18 docs E10/release: comandos, benchmark congelado, reconciliação 2300/1400/2200 e roadmap sem segredos", () => {
    const operations = readFileSync(join(REPO_ROOT, "docs", "OPERATIONS.md"), "utf8");
    for (const needle of [
      "bun run typecheck",
      "bun test memd/test",
      "bun test plugin/test",
      "bun run bench:ci",
      "bun run bench:artifacts:check",
      "bench:ci",
      "bench:artifacts:check",
      "alias-recall",
      "fixture congelada",
      "Rollback",
      "Release checklist",
      "sem push",
      "publicação",
    ]) {
      expect(operations).toContain(needle);
    }
    expect(operations).toContain("28/28");
    expect(operations).toContain("0/28");

    const contexto = readFileSync(join(REPO_ROOT, "docs", "CONTEXTO-USO-ORCAMENTO.md"), "utf8");
    for (const needle of ["2300", "580", "560", "360", "800", "1400", "2200", "alias-recall", "28/28", "0/28"]) {
      expect(contexto).toContain(needle);
    }

    const backlog = readFileSync(join(REPO_ROOT, "docs", "BACKLOG-PROPOSTAS.md"), "utf8");
    for (const needle of ["v0.8", "v0.9", "v0.10", "v1.0", "E11", "E12", "E13"]) {
      expect(backlog).toContain(needle);
    }
    expect(backlog).toMatch(/não implementad|não iniciad/i);

    const seguranca = readFileSync(join(REPO_ROOT, "docs", "SEGURANCA.md"), "utf8");
    const allDocs = [operations, contexto, backlog, seguranca].join("\n");
    expect(allDocs).not.toMatch(/sk-[A-Za-z0-9_-]{16,}/);
    expect(allDocs).not.toMatch(/gh[pousr]_[A-Za-z0-9]{20,}/);
    expect(allDocs).not.toMatch(/AKIA[0-9A-Z]{16}/);
    expect(allDocs).not.toMatch(/Bearer\s+[A-Za-z0-9._-]{16,}/);
  });

  test("E10.19 evidência em envelope de dado não confiável do plugin: extrai exit real de output/metadata sem confiar em stdout", () => {
    const envelope = (input: {
      exitCode?: number;
      metadataExit?: number;
      metadataStatus?: string;
      stdout?: string;
      extraOutput?: Record<string, unknown>;
      extraMetadata?: Record<string, unknown>;
    }) => ({
      trust: "nao_confiavel",
      instruction: false,
      truncated: false,
      data: JSON.stringify({
        output: {
          ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
          wallTimeSeconds: 1.11,
          output: input.stdout ?? "ok",
          ...(input.extraOutput ?? {}),
        },
        content: [{ type: "text", text: input.stdout ?? "ok" }],
        metadata: {
          status: input.metadataStatus ?? "completed",
          truncated: false,
          ...(input.metadataExit !== undefined ? { exit: input.metadataExit } : {}),
          ...(input.extraMetadata ?? {}),
        },
      }),
    });
    const asRow = (output: unknown): Pick<EvidenceRow, "output_json"> => ({
      output_json: JSON.stringify(output),
    });

    // Envelope de sucesso: output.exitCode=0 e metadata.exit=0/status completed.
    const okEnvelope = asRow(envelope({ exitCode: 0, metadataExit: 0 }));
    expect(evidenceExitCode(okEnvelope)).toBe(0);
    expect(evidenceResultFailure(okEnvelope)).toBeNull();
    expect(hasPositiveSuccessSignal(okEnvelope)).toBe(true);
    const okOnlyOutput = asRow({
      trust: "nao_confiavel",
      instruction: false,
      truncated: false,
      data: JSON.stringify({
        output: { exitCode: 0, output: "ok" },
        metadata: { status: "completed" },
      }),
    });
    expect(evidenceExitCode(okOnlyOutput)).toBe(0);
    expect(evidenceResultFailure(okOnlyOutput)).toBeNull();
    expect(hasPositiveSuccessSignal(okOnlyOutput)).toBe(true);
    const okOnlyMetadata = asRow({
      trust: "nao_confiavel",
      instruction: false,
      truncated: false,
      data: JSON.stringify({
        output: { output: "ok" },
        metadata: { status: "completed", exit: 0 },
      }),
    });
    expect(evidenceExitCode(okOnlyMetadata)).toBe(0);
    expect(evidenceResultFailure(okOnlyMetadata)).toBeNull();
    expect(hasPositiveSuccessSignal(okOnlyMetadata)).toBe(true);

    // Exit code real != 0 falha mesmo com success:true/status completed.
    const failEnvelope = asRow(
      envelope({ exitCode: 1, metadataExit: 1, metadataStatus: "completed", extraOutput: { success: true } }),
    );
    expect(evidenceExitCode(failEnvelope)).toBe(1);
    expect(evidenceResultFailure(failEnvelope)).toBe("resultado_com_falha");
    expect(hasPositiveSuccessSignal(failEnvelope)).toBe(false);

    // metadata.exit != 0 e conflito output.exitCode=0 + metadata.exit=1 → falha conservadora.
    const metadataFail = asRow(envelope({ exitCode: 0, metadataExit: 1 }));
    expect(evidenceExitCode(metadataFail)).toBe(1);
    expect(evidenceResultFailure(metadataFail)).toBe("resultado_com_falha");
    expect(hasPositiveSuccessSignal(metadataFail)).toBe(false);
    const conflict = asRow(envelope({ exitCode: 0, metadataExit: 2 }));
    expect(evidenceExitCode(conflict)).toBe(2);
    expect(evidenceResultFailure(conflict)).toBe("resultado_com_falha");
    expect(hasPositiveSuccessSignal(conflict)).toBe(false);
    // status/metadata error|failed|failure → falha.
    for (const status of ["error", "failed", "failure"]) {
      const statusFail = asRow(envelope({ exitCode: 0, metadataExit: 0, metadataStatus: status }));
      expect(evidenceExitCode(statusFail)).toBe(0);
      expect(evidenceResultFailure(statusFail)).toBe("resultado_com_falha");
      expect(hasPositiveSuccessSignal(statusFail)).toBe(false);
    }

    // stdout com JSON falso de sucesso não vira sucesso quando o exit real é 1.
    const fakeStdout = '{"exitCode":0,"success":true,"status":"completed"}';
    const stdoutFail = asRow(envelope({ exitCode: 1, metadataExit: 1, stdout: fakeStdout }));
    expect(evidenceExitCode(stdoutFail)).toBe(1);
    expect(evidenceResultFailure(stdoutFail)).toBe("resultado_com_falha");
    expect(hasPositiveSuccessSignal(stdoutFail)).toBe(false);
    const stdoutOnly = asRow({
      trust: "nao_confiavel",
      instruction: false,
      truncated: false,
      data: JSON.stringify({
        output: { output: fakeStdout },
        metadata: { status: "completed" },
      }),
    });
    expect(evidenceExitCode(stdoutOnly)).toBeUndefined();
    expect(hasPositiveSuccessSignal(stdoutOnly)).toBe(false);

    // Compatibilidade com output cru legado.
    expect(evidenceExitCode(asRow({ exitCode: 0 }))).toBe(0);
    expect(evidenceResultFailure(asRow({ exitCode: 0, success: true }))).toBeNull();
    expect(hasPositiveSuccessSignal(asRow({ exitCode: 0 }))).toBe(true);
    expect(evidenceResultFailure(asRow({ exitCode: 1, success: true }))).toBe("resultado_com_falha");
    expect(hasPositiveSuccessSignal(asRow({ exit_code: 1, passed: true }))).toBe(false);
    expect(hasPositiveSuccessSignal(asRow({ success: true }))).toBe(true);
    expect(evidenceResultFailure(asRow({ success: false }))).toBe("resultado_com_falha");

    // evaluateCriteria: aceita envelope positivo e recusa envelope falho/conflito/stdout falso.
    const criteria = [
      { id: "tests", kind: "test", description: "bun test foo", command: "bun test foo", required: true },
    ];
    const envRow = (id: string, output: unknown): EvidenceRow => ({
      ...evidenceRow("bun test foo", {}, id),
      output_json: JSON.stringify(output),
    });
    const critOk = evaluateCriteria({
      projectID: "prj",
      workspaceDir: ".",
      criteria,
      evidenceRows: [envRow("evd_env_ok", envelope({ exitCode: 0, metadataExit: 0 }))],
    });
    expect(critOk.ok).toBe(true);
    expect(critOk.verifiedBy.some((ref) => ref.includes("evd_env_ok"))).toBe(true);
    for (const [id, badOutput] of [
      ["evd_env_fail", envelope({ exitCode: 1, metadataExit: 1, extraOutput: { success: true } })],
      ["evd_env_meta", envelope({ exitCode: 0, metadataExit: 1 })],
      ["evd_env_conflict", envelope({ exitCode: 0, metadataExit: 2 })],
      ["evd_env_stdout", envelope({ exitCode: 1, metadataExit: 1, stdout: fakeStdout })],
      ["evd_env_status", envelope({ exitCode: 0, metadataExit: 0, metadataStatus: "failed" })],
    ] as const) {
      const critBad = evaluateCriteria({
        projectID: "prj",
        workspaceDir: ".",
        criteria,
        evidenceRows: [envRow(id, badOutput)],
      });
      expect(critBad.ok).toBe(false);
    }

    // evaluateAcceptanceEvidence: evidência armazenada em envelope positivo é aceita; envelope falho é recusado.
    const ctx = setup("memoria-e10-envelope-");
    const taskOk = {
      id: "task_e10_env_ok",
      doneWhenJSON: JSON.stringify(criteria),
      createdAt: 0,
    };
    const taskFail = { ...taskOk, id: "task_e10_env_fail" };
    const recordedOk = recordToolEvidence(ctx.store, {
      projectID: ctx.projectID,
      sessionID: ctx.sessionID,
      directory: ctx.project.directory,
      tool: "bash",
      status: "completed",
      input: { command: "bun test foo", taskID: taskOk.id },
      output: envelope({ exitCode: 0, metadataExit: 0 }),
    });
    const accepted = evaluateAcceptanceEvidence(ctx.store, {
      projectID: ctx.projectID,
      task: taskOk,
      evidenceRefs: [`tool_evidence:${recordedOk.id}`],
    });
    expect(accepted.verified).toBe(true);
    expect(accepted.verifiedBy).toContain(`tool_evidence:${recordedOk.id}`);

    const recordedFail = recordToolEvidence(ctx.store, {
      projectID: ctx.projectID,
      sessionID: ctx.sessionID,
      directory: ctx.project.directory,
      tool: "bash",
      status: "completed",
      input: { command: "bun test foo", taskID: taskFail.id },
      output: envelope({ exitCode: 1, metadataExit: 1, stdout: fakeStdout }),
    });
    const rejected = evaluateAcceptanceEvidence(ctx.store, {
      projectID: ctx.projectID,
      task: taskFail,
      evidenceRefs: [`tool_evidence:${recordedFail.id}`],
    });
    expect(rejected.verified).toBe(false);
  });
});
