import { readFileSync, writeFileSync } from "node:fs";
import { Store } from "../../src/db.ts";
import { defaultConfig } from "../../src/config.ts";
import { startTurn, endTurn } from "../../src/core/turn.ts";
import { storedTurnIdentity, turnIdentity, type RequestMessageLike, type StoredMessageLike } from "../../../plugin/src/messages.ts";

const [dbPath, mode, inputPath, outputPath] = process.argv.slice(2);
if (!dbPath || !mode || !inputPath) {
  console.error("uso: plugin-restart-child.ts <db> <mode> <input.json> [output.json]");
  process.exit(2);
}

const input = JSON.parse(readFileSync(inputPath, "utf8")) as {
  sessionID: string;
  project: { id: string; directory: string };
  messages?: RequestMessageLike[];
  stored?: StoredMessageLike[];
  useStored?: boolean;
  text?: string;
  assistantText?: string;
  readyPath?: string;
  ts?: number;
};

const config = defaultConfig();
config.embeddings.mode = "off";
config.map.enabled = false;
config.snapshot.enabled = false;
config.llm.enabled = false;
config.git.enabled = false;
config.guide.mode = "off";
config.sleep.idleMinutes = 1_000_000;
config.sleep.checkEveryMinutes = 1_000_000;

const store = new Store(dbPath);
const messageID = input.useStored
  ? storedTurnIdentity(input.stored ?? [], input.sessionID)
  : turnIdentity(input.messages ?? [], input.sessionID);

try {
  if (mode === "start") {
    const result = startTurn(store, config, {
      project: input.project,
      sessionID: input.sessionID,
      ...(messageID ? { messageID } : {}),
      text: input.text ?? "turno reiniciado",
      ts: input.ts,
    });
    if (outputPath) writeFileSync(outputPath, JSON.stringify({ messageID, result }));
    if (input.readyPath) writeFileSync(input.readyPath, JSON.stringify({ messageID, slotID: result.slotID }));
    store.close();
    // Mantém o processo vivo até o pai enviar SIGKILL (interrupção abrupta real do plugin).
    const wait = new Int32Array(new SharedArrayBuffer(4));
    for (;;) Atomics.wait(wait, 0, 0, 1000);
  } else if (mode === "finish") {
    const result = endTurn(store, config, {
      project: input.project,
      sessionID: input.sessionID,
      ...(messageID ? { messageID } : {}),
      userText: input.text ?? "turno reiniciado",
      assistantText: input.assistantText ?? "resposta concluída",
      tools: [],
      ts: input.ts,
    });
    if (outputPath) writeFileSync(outputPath, JSON.stringify({ messageID, result }));
    store.close();
    process.exit(0);
  } else {
    throw new Error(`modo desconhecido: ${mode}`);
  }
} catch (error) {
  if (outputPath) writeFileSync(outputPath, JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  console.error(error);
  try {
    store.close();
  } catch {
    // ignore
  }
  process.exit(1);
}
