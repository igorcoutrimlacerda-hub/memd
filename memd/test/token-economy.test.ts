import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store, type SessionRow, type SlotRow } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { saveVerifiedNote } from "../src/core/notes.ts";
import { putBoard } from "../src/core/whiteboard.ts";
import { buildDynamicBlock, buildStableBlock } from "../src/core/inject.ts";
import { refreshProjectMap } from "../src/maps.ts";
import {
  createDedupeRegistry,
  cutAtBoundary,
  estimateSaved,
  normalizeContentKey,
} from "../src/core/token-economy.ts";
import { now, randomId } from "../src/util.ts";

describe("N1.1 token-economy (módulo puro)", () => {
  test("normalizeContentKey colapsa espaços, remove prefixo/status, reticências e sufixo de arquivos", () => {
    expect(normalizeContentKey("- [decisao] Nota  X ")).toBe(normalizeContentKey("nota x"));
    expect(normalizeContentKey("- [decisao] Nota  X ")).toBe("nota x");
    expect(normalizeContentKey("- [hipótese|fato] Usa bun (src/a.ts, src/b.ts +2)")).toBe("usa bun");
    expect(normalizeContentKey("Nota longa sobre o tema…")).toBe("nota longa sobre o tema");
    expect(normalizeContentKey("Nota longa sobre o tema...")).toBe("nota longa sobre o tema");
    expect(normalizeContentKey("Texto (com parêntese comum)")).toBe("texto (com parêntese comum)");
    expect(normalizeContentKey("   ")).toBe("");
    expect(normalizeContentKey("")).toBe("");
  });

  test("cutAtBoundary corta em fim de frase > espaço > reticência, nunca no meio de palavra", () => {
    const words = Array.from({ length: 60 }, (_, i) => `palavra${String.fromCharCode(97 + (i % 26))}${i}`);
    const text = words.join(" ");

    const cut = cutAtBoundary(text, 140);
    expect(cut.length).toBeLessThanOrEqual(140);
    expect(text.startsWith(cut)).toBe(true);
    expect(cut.endsWith("…")).toBe(false);
    // Não termina em letra solta: o próximo caractere no original é espaço/fim/pontuação.
    const nextChar = text[cut.length];
    expect(nextChar === undefined || /\s/.test(nextChar) || /[.!?;]/.test(nextChar)).toBe(true);
    const lastToken = cut.split(/\s+/).pop()!;
    expect(words).toContain(lastToken);

    // Fim de frase tem prioridade sobre o espaço.
    const withSentence = "Primeira frase completa aqui. " + words.join(" ");
    expect(cutAtBoundary(withSentence, 140)).toBe("Primeira frase completa aqui.");

    // Texto curto é devolvido intacto.
    expect(cutAtBoundary("curto", 140)).toBe("curto");

    // Sem espaço algum (token único maior que o teto): único caso de reticência.
    const giant = "x".repeat(400);
    const giantCut = cutAtBoundary(giant, 100);
    expect(giantCut.length).toBe(100);
    expect(giantCut.endsWith("…")).toBe(true);
    expect(giantCut.slice(0, -1)).toBe("x".repeat(99));

    // Varredura: nenhum corte em qualquer teto produz fragmento no meio de palavra.
    for (let max = 20; max <= 200; max += 7) {
      const out = cutAtBoundary(text, max);
      expect(out.length).toBeLessThanOrEqual(max);
      expect(text.startsWith(out)).toBe(true);
      if (!out.endsWith("…")) {
        const next = text[out.length];
        expect(next === undefined || /\s/.test(next) || /[.!?;]/.test(next)).toBe(true);
      }
    }
  });

  test("createDedupeRegistry detecta duplicatas por chave normalizada", () => {
    const registry = createDedupeRegistry();
    const first = "- [decisao] Nota  X ";
    expect(registry.seen(first)).toBe(false);
    expect(registry.seen("nota x")).toBe(true);
    expect(registry.size).toBe(1);

    const second = createDedupeRegistry();
    expect(second.add("- [fato] Usa bun  em testes ")).toBe(true);
    expect(second.add("usa bun em testes")).toBe(false);
    expect(second.seen("- [fato] Usa bun em testes ")).toBe(true);
    expect(second.size).toBe(1);
  });

  test("estimateSaved converte caracteres em tokens (ceil(chars/4))", () => {
    expect(estimateSaved(0)).toBe(0);
    expect(estimateSaved(1)).toBe(1);
    expect(estimateSaved(4)).toBe(1);
    expect(estimateSaved(5)).toBe(2);
    expect(estimateSaved(400)).toBe(100);
    expect(estimateSaved(-10)).toBe(0);
  });
});

describe("N1.6 corte em fronteira de palavra na injeção", () => {
  const words = Array.from({ length: 80 }, (_, i) => `palavra${String.fromCharCode(97 + (i % 26))}${i}`);

  test("nota longa no bloco estável não termina em reticência nem corta palavra", () => {
    const store = new Store(":memory:");
    try {
      const config = defaultConfig();
      config.git = { ...config.git, enabled: false };
      config.map = { ...config.map, enabled: false, autoRefresh: false };
      config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
      const project = ensureProject(store, { id: "prj_cut_stable", directory: "/tmp/prj_cut_stable" });
      // ~220 chars: acima do teto de shorten (160) e dentro dos limites de evidência (600) / nota (300).
      const shortWords = words.slice(0, 20);
      const statement = shortWords.join(" ");
      const slotID = randomId("slot");
      const ts = now();
      store.run(
        "INSERT INTO slots(id, project_id, session_id, ts, user_text, assistant_text, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
        [slotID, project.id, "ses_cut", ts, statement, "", ts],
      );
      const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [slotID])!;
      const saved = saveVerifiedNote(
        store,
        project,
        slot,
        { statement, type: "fato", evidence: statement },
        { source: "test" },
      );
      expect(saved.note).toBeDefined();

      const stable = buildStableBlock(store, project, config);
      const line = stable.split("\n").find((item) => item.includes("palavra"));
      expect(line).toBeDefined();
      expect(line!.endsWith("…")).toBe(false);
      const body = line!.replace(/^\s*-\s*/, "").replace(/^\[[^\]]*\]\s*/, "");
      const emitted = body.trim().split(/\s+/);
      const lastToken = emitted[emitted.length - 1]!;
      expect(shortWords).toContain(lastToken);
    } finally {
      store.close();
    }
  });

  test("slice do quadro branco e corte do mapa respeitam fronteira de palavra", () => {
    const dir = mkdtempSync(join(tmpdir(), "memoria-cut-"));
    const store = new Store(":memory:");
    try {
      mkdirSync(join(dir, "src/core"), { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
      for (let i = 0; i < 30; i++) {
        writeFileSync(
          join(dir, `src/core/modulo${i}.ts`),
          `export function funcaoModulo${i}() { return ${i}; }\nexport const valorModulo${i} = ${i};\n`,
        );
      }
      const config = defaultConfig();
      config.git = { ...config.git, enabled: false };
      config.llm = { ...config.llm, enabled: false };
      config.rag = { ...config.rag, enabled: false };
      config.snapshot = { ...config.snapshot, enabled: false, includeInInject: false };
      config.attention = { ...config.attention, enabled: false };
      config.map = { ...config.map, enabled: true, autoRefresh: false, injectTokens: 60 };
      config.injection.whiteboardTokens = 24;
      config.injection.dynamicTokens = 1400;

      const project = ensureProject(store, { id: "prj_cut_dyn", directory: dir });
      refreshProjectMap(store, config, project.id);

      const sessionID = "ses_cut_dyn";
      const ts = now();
      store.run("INSERT INTO sessions(id, project_id, directory, created_at) VALUES(?, ?, ?, ?)", [
        sessionID,
        project.id,
        dir,
        ts,
      ]);
      const session = store.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", [sessionID])!;
      putBoard(store, project.id, sessionID, words.join(" "));

      const dynamic = buildDynamicBlock(
        store,
        { project, session, query: "modulo funcao", reflexNoteIDs: [], head: "" },
        config,
      );
      const lines = dynamic.text.split("\n");

      // Quadro branco do ciclo (N2.3): o título traz o nome do quadro selecionado
      // ('Quadro branco do ciclo: <board>') e o conteúdo vem na linha imediatamente seguinte.
      const boardIdx = lines.findIndex((line) => line.startsWith("Quadro branco do ciclo:"));
      expect(boardIdx).toBeGreaterThanOrEqual(0);
      const boardLine = lines.slice(boardIdx + 1).find((line) => line.trim().length > 0 && !line.startsWith("["));
      expect(boardLine).toBeDefined();
      expect(boardLine!.endsWith("…")).toBe(false);
      const boardTokens = boardLine!.trim().split(/\s+/);
      expect(words).toContain(boardTokens[boardTokens.length - 1]!);

      // Mapa: nenhuma linha do bloco do mapa termina em reticência por corte.
      const mapIdx = lines.findIndex((line) => line.includes("Mapa do projeto"));
      expect(mapIdx).toBeGreaterThanOrEqual(0);
      const mapTail = lines.slice(mapIdx + 1);
      for (const line of mapTail) {
        if (line.startsWith("[")) break;
        expect(line.endsWith("…")).toBe(false);
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
