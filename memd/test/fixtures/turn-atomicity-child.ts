import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Store } from "../../src/db.ts";
import { defaultConfig } from "../../src/config.ts";
import { endTurn, type EndTurnInput } from "../../src/core/turn.ts";

const [dbPath, mode, inputPath, outputPath] = process.argv.slice(2);
if (!dbPath || !mode || !inputPath) {
  console.error("uso: turn-atomicity-child.ts <db> <mode> <input.json> [output.json]");
  process.exit(2);
}

const input = JSON.parse(readFileSync(inputPath, "utf8")) as EndTurnInput & {
  barrierAt?: number;
  handshake?: { readyPath?: string; goPath?: string; timeoutMs?: number };
};
const config = defaultConfig();
config.embeddings.mode = "off";
config.map.enabled = false;
config.snapshot.enabled = false;
config.llm.enabled = false;
config.sleep.idleMinutes = 1_000_000;
config.sleep.checkEveryMinutes = 1_000_000;
config.git.enabled = false;
config.guide.mode = "off";

const store = new Store(dbPath);
const originalRun = store.run.bind(store);
const isSlotEndUpdate = (sql: string): boolean => /^\s*UPDATE\s+slots\b/i.test(sql) && /end_hash/i.test(sql);

if (mode === "before_slot" || mode === "after_slot" || mode === "after_job") {
  store.run = ((...args: Parameters<Store["run"]>) => {
    const sql = String(args[0] ?? "");
    if (mode === "before_slot" && isSlotEndUpdate(sql)) {
      process.kill(process.pid, "SIGKILL");
    }
    const result = originalRun(...args);
    if (mode === "after_slot" && isSlotEndUpdate(sql)) {
      process.kill(process.pid, "SIGKILL");
    }
    if (mode === "after_job" && /INSERT\s+INTO\s+jobs/i.test(sql)) {
      process.kill(process.pid, "SIGKILL");
    }
    return result;
  }) as Store["run"];
}

if (mode === "after_commit") {
  const originalTx = store.tx.bind(store);
  store.tx = (<T>(fn: () => T): T => {
    const result = originalTx(fn);
    process.kill(process.pid, "SIGKILL");
    return result;
  }) as unknown as Store["tx"];
}

if (mode === "concurrent" && input.handshake) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  if (input.handshake.readyPath) writeFileSync(input.handshake.readyPath, "ready");
  const goPath = input.handshake.goPath ?? "";
  const deadline = Date.now() + (input.handshake.timeoutMs ?? 15_000);
  while (goPath && !existsSync(goPath) && Date.now() < deadline) {
    Atomics.wait(wait, 0, 0, 10);
  }
} else if (mode === "concurrent" && typeof input.barrierAt === "number") {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < input.barrierAt) {
    const remaining = input.barrierAt - Date.now();
    Atomics.wait(wait, 0, 0, Math.max(1, Math.min(25, remaining)));
  }
}

try {
  const result = endTurn(store, config, input);
  if (outputPath) writeFileSync(outputPath, JSON.stringify(result));
  store.close();
} catch (error) {
  if (outputPath) {
    writeFileSync(outputPath, JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  }
  console.error(error);
  process.exit(1);
}
