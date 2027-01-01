import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";

const [dbPath, holdMsRaw, readyPath] = process.argv.slice(2);
if (!dbPath || !holdMsRaw) {
  console.error("uso: lock-holder-child.ts <db> <holdMs> [readyPath]");
  process.exit(2);
}
const holdMs = Math.max(1, Number(holdMsRaw) || 1);
const db = new Database(dbPath);
try {
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("BEGIN IMMEDIATE;");
  db.query("UPDATE meta SET value = value WHERE key = 'schema_version'").run();
  if (readyPath) writeFileSync(readyPath, "locked");
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + holdMs;
  while (Date.now() < deadline) {
    Atomics.wait(wait, 0, 0, Math.min(50, Math.max(1, deadline - Date.now())));
  }
  db.exec("COMMIT;");
} catch (error) {
  try {
    db.exec("ROLLBACK;");
  } catch {
    // ignore
  }
  console.error(error);
  process.exit(1);
} finally {
  db.close();
}
