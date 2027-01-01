import { existsSync, readFileSync, readSync, rmSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { createApi } from "./http.ts";
import { reembedNotes } from "./core/embeddings.ts";
import { resetLLMStateIfChanged } from "./llm.ts";
import { Worker } from "./jobs.ts";
import { pipelineDiagnostics, reconcileTurnPipeline } from "./core/reconcile.ts";
import { ensureDir, memdHome, now, writeJsonAtomic } from "./util.ts";
import { sleepProject, syncAllDynamicAgentsBlocks, syncAllIntermemoria } from "./guide.ts";
import { cancelAdminConfirmation, createAdminConfirmation } from "./auth.ts";
import { reconcileSuppression, scanSuppressionResidues } from "./core/retention.ts";
import { checkDatabaseIntegrity } from "./core/schema-integrity.ts";

const VERSION = "0.3.0";

function serviceFile(): string {
  return join(memdHome(), "service.json");
}

function readService(): { pid?: number; port?: number } | undefined {
  try {
    return JSON.parse(readFileSync(serviceFile(), "utf8")) as { pid?: number; port?: number };
  } catch {
    return undefined;
  }
}

function pidAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function parseArgs(argv: string[]): { sleep: boolean; check: boolean; port?: number; noWorker: boolean } {
  const out = { sleep: false, check: false, noWorker: false } as { sleep: boolean; check: boolean; port?: number; noWorker: boolean };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--sleep") out.sleep = true;
    else if (arg === "--check") out.check = true;
    else if (arg === "--no-worker") out.noWorker = true;
    else if (arg === "--port") out.port = Number(argv[++i]);
    else if (arg === "--version") {
      console.log(VERSION);
      process.exit(0);
    }
  }
  return out;
}

function confirmAdminCli(argv: string[]): number {
  const flag = (name: string): string => {
    const idx = argv.indexOf(name);
    return idx >= 0 ? (argv[idx + 1] ?? "") : "";
  };
  const config = loadConfig();
  const store = openDb(config.db);
  try {
    const cancelID = flag("--cancel");
    const isTTY = Boolean(process.stdin.isTTY);
    if (!isTTY) {
      console.error("confirm-admin exige terminal interativo (TTY)");
      return 2;
    }
    if (cancelID) {
      const result = cancelAdminConfirmation(store, { confirmationID: cancelID });
      if (!result.ok) {
        console.error(result.error);
        return 1;
      }
      console.log(JSON.stringify({ ok: true, cancelled: result.cancelled }));
      return 0;
    }
    const projectID = flag("--project");
    const sessionID = flag("--session");
    const purpose = flag("--purpose");
    const operation = flag("--operation");
    const resourcesRaw = flag("--resources") || "[]";
    let resources: unknown;
    try {
      resources = JSON.parse(resourcesRaw);
    } catch {
      console.error("recursos_invalidos");
      return 2;
    }
    const ttlRaw = flag("--ttl-ms");
    process.stdout.write(
      `Confirmar operação administrativa (${purpose}/${operation}) no projeto ${projectID}? Digite CONFIRMAR: `,
    );
    const buffer = Buffer.alloc(64);
    const read = readSync(0, buffer, 0, buffer.length, null);
    const answer = buffer.subarray(0, read).toString("utf8").trim().toUpperCase();
    if (answer !== "CONFIRMAR") {
      console.error("confirmacao_nao_digitada");
      return 1;
    }
    const result = createAdminConfirmation({
      projectID,
      sessionID,
      purpose,
      operation,
      resources,
      ...(ttlRaw ? { ttlMs: Number(ttlRaw) } : {}),
      store,
    });
    if (!result.ok) {
      console.error(result.error);
      return 1;
    }
    console.log(
      JSON.stringify({
        ok: true,
        confirmationID: result.confirmation.id,
        expiresAt: result.confirmation.expiresAt,
        purpose: result.confirmation.purpose,
        operation: result.confirmation.operation,
        resources: result.confirmation.resources,
        singleUse: result.confirmation.singleUse,
      }),
    );
    return 0;
  } finally {
    store.close();
  }
}

async function main(): Promise<void> {
  if (process.argv[2] === "confirm-admin") {
    process.exit(confirmAdminCli(process.argv.slice(3)));
  }
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  if (args.port && Number.isFinite(args.port)) config.port = args.port;
  ensureDir(memdHome());

  const store = openDb(config.db);
  reembedNotes(store, config.embeddings.mode, config.embeddings.dim);
  resetLLMStateIfChanged(store, config);
  reconcileSuppression(store, config);

  if (args.check) {
    const service = readService();
    const pending = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE state = 'pendente'")?.n ?? 0;
    console.log(
      JSON.stringify({
        version: VERSION,
        pid: process.pid,
        service,
        serviceAlive: pidAlive(service?.pid),
        db: config.db,
        pendingJobs: pending,
        pipeline: pipelineDiagnostics(store, config),
        suppressionResidues: scanSuppressionResidues(store, config),
        schemaIntegrity: checkDatabaseIntegrity(store),
        lastSleep: Number(store.metaGet("last_sleep") ?? 0) || null,
      }),
    );
    store.close();
    return;
  }

  if (args.sleep) {
    const projects = store.all<{ id: string }>("SELECT id FROM projects WHERE excluded = 0");
    const results: unknown[] = [];
    for (const project of projects) {
      try {
        results.push({ projectID: project.id, ...sleepProject(store, config, project.id) });
      } catch (error) {
        results.push({ projectID: project.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    console.log(JSON.stringify({ ok: true, results }));
    store.close();
    return;
  }

  const existing = readService();
  if (existing?.pid && existing.pid !== process.pid && pidAlive(existing.pid)) {
    console.error(`memd já está rodando (pid ${existing.pid}, porta ${existing.port})`);
    store.close();
    process.exit(3);
  }
  if (existsSync(serviceFile()) && !pidAlive(readService()?.pid)) rmSync(serviceFile(), { force: true });

  // Bloco dinâmico por projeto no AGENTS.md: atualizado no startup para todos os projetos.
  try {
    const dynamicResults = syncAllDynamicAgentsBlocks(store, config);
    for (const result of dynamicResults) {
      if (result.status === "error") {
        console.error(`[memd] bloco dinâmico do projeto ${result.projectID}: ${result.error ?? "erro"}`);
      }
    }
  } catch (error) {
    console.error(`[memd] falha ao sincronizar blocos dinâmicos: ${error instanceof Error ? error.message : String(error)}`);
  }

  // Intermemória: ledger global + espelho por projeto no startup (erros isolados por alvo).
  try {
    const intermemoriaResults = syncAllIntermemoria(store, config);
    for (const result of intermemoriaResults) {
      if (result.status === "error") {
        console.error(`[memd] intermemória ${result.projectID}: ${result.error ?? "erro"}`);
      }
    }
  } catch (error) {
    console.error(`[memd] falha ao sincronizar intermemória: ${error instanceof Error ? error.message : String(error)}`);
  }

  reconcileTurnPipeline(store, config, now());

  const worker = args.noWorker ? undefined : new Worker(store, config);
  worker?.start();
  const server = createApi({ store, config, worker });

  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      console.error(`EADDRINUSE ${config.host}:${config.port}`);
      process.exit(3);
    }
    console.error(error);
    process.exit(1);
  });

  server.listen(config.port, config.host, () => {
    writeJsonAtomic(serviceFile(), {
      url: `http://${config.host}:${config.port}`,
      host: config.host,
      port: config.port,
      pid: process.pid,
      version: VERSION,
      startedAt: now(),
      db: config.db,
    });
    console.log(JSON.stringify({ ok: true, url: `http://${config.host}:${config.port}`, pid: process.pid }));
  });

  const shutdown = () => {
    worker?.stop();
    server.close(() => {
      const current = readService();
      if (current?.pid === process.pid) rmSync(serviceFile(), { force: true });
      store.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main();
