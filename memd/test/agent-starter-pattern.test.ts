import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const CANON_REL = "docs/prompts/STARTER-PROMPT-UNIVERSAL-PROBLEM-SOLVER-v2.0-EN.md";
const AGENT_RELS = [
  "agents/software-engineer.md",
  "agents/planner.md",
  "agents/builder.md",
  "agents/software-engineer-worker.md",
  ".opencode/agents/projeto-h.md",
];
const OCC_LOOP_AGENT_RELS = [
  "agents/occ-orchestrator.md",
  "agents/occ-engineer.md",
  "agents/occ-reviewer.md",
  "agents/occ-researcher.md",
];
// Agentes canônicos sem bloco UPS verbatim embutido (Nico tem "Adaptação do padrão UPS" própria).
const ALLOWED_EXTRA_AGENT_RELS = [
  "agents/nico.md",
  ...OCC_LOOP_AGENT_RELS,
  "agents/occ-judge.md",
  "agents/lean-5.md",
  "agents/inventor.md",
  "agents/debugger.md",
  "agents/code-clean.md",
  "agents/testador.md",
  "agents/project-manager.md",
  "agents/planner-analist.md",
  "agents/ui-engineer.md",
  "agents/ux-engineer.md",
];
const START = "<!-- UPS-V2.0:START -->";
const END = "<!-- UPS-V2.0:END -->";

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), "utf8");
}

/** Regra de permissão `deny` para `action` com `resource: "*"` no frontmatter YAML. */
function denyWildcardRule(action: string): RegExp {
  return new RegExp(`-\\s+action:\\s*${action}\\s*\\n\\s+resource:\\s*"\\*"\\s*\\n\\s+effect:\\s*deny`);
}

function frontmatterOf(text: string): { frontmatter: string; body: string; endIndex: number } | null {
  if (!text.startsWith("---")) return null;
  const rest = text.slice(3).replace(/^\r?\n/, "");
  const match = /^---\s*$/m.exec(rest);
  if (!match || match.index === undefined) return null;
  const frontmatter = rest.slice(0, match.index);
  const endIndex = 3 + (text.slice(3).length - rest.length) + match.index + match[0].length;
  return { frontmatter, body: text.slice(endIndex), endIndex };
}

function canonicalBlockOf(text: string): { before: string; inside: string; after: string } {
  const startCount = text.split(START).length - 1;
  const endCount = text.split(END).length - 1;
  expect(startCount).toBe(1);
  expect(endCount).toBe(1);
  const startIdx = text.indexOf(START);
  const endIdx = text.indexOf(END);
  expect(startIdx).toBeGreaterThanOrEqual(0);
  expect(endIdx).toBeGreaterThan(startIdx);
  const inside = text.slice(startIdx + START.length, endIdx);
  return { before: text.slice(0, startIdx), inside, after: text.slice(endIdx + END.length) };
}

describe("Padrão Universal Problem Solver v2.0 nos prompts de agentes", () => {
  const canon = read(CANON_REL);

  test("arquivo canônico contém gate, comandos, outcomes, labels e formato state", () => {
    for (const token of [
      "DIGITAR PAPEL E PROBLEMA POR FAVOR",
      "proceed",
      "prossiga",
      "proceed:N",
      "prossiga:N",
      "explain",
      "explique",
      "status",
      "undo",
      "volte",
      "revise:",
      "MATCH",
      "PARTIAL",
      "FAILURE",
      "BLOCKED",
      "FACT",
      "DERIVED",
      "ASSUMED",
      "HYPOTHESIS",
      "UNKNOWN",
      "REFUTED",
      "```state",
      "Version:",
      "Phase:",
      "Next B:",
    ]) {
      expect(canon).toContain(token);
    }
  });

  test("cada agente embute o bloco canônico verbatim entre marcadores, apenas no corpo", () => {
    for (const rel of AGENT_RELS) {
      const text = read(rel);
      const fm = frontmatterOf(text);
      expect(fm, `${rel} deve ter frontmatter YAML`).not.toBeNull();
      if (!fm) continue;
      expect(fm.frontmatter).not.toContain(START);
      expect(fm.frontmatter).not.toContain(END);

      const { inside, before } = canonicalBlockOf(text);
      const firstMarker = text.indexOf(START);
      expect(firstMarker).toBeGreaterThan(fm.endIndex);
      expect(before).not.toContain(END);
      expect(inside.trim()).toBe(canon.trim());
      // conteúdo interno byte-a-byte igual após remover apenas quebras/espaços das extremidades
      expect(inside.replace(/^\s+|\s+$/g, "")).toBe(canon.replace(/^\s+|\s+$/g, ""));
    }
  });

  test("software-engineer: adaptação de primário e permissão para projeto-h", () => {
    const text = read("agents/software-engineer.md");
    const fm = frontmatterOf(text);
    expect(fm).not.toBeNull();
    if (fm) {
      expect(fm.frontmatter).toMatch(/mode:\s*primary/);
      const permissionRe = /-\s+action:\s*subagent\s*\n\s+resource:\s*projeto-h\s*\n\s+effect:\s*allow/g;
      expect(fm.frontmatter.match(permissionRe)?.length ?? 0).toBe(1);
      expect(fm.frontmatter).toMatch(denyWildcardRule("subagent"));
    }
    const { inside, before, after } = canonicalBlockOf(text);
    expect(inside).toContain("Universal Problem Solver");
    for (const token of [
      "Papel/Role",
      "Tarefa/Task",
      "DIGITAR PAPEL E PROBLEMA POR FAVOR",
      "state",
      "memory_plan",
      "proceed",
      "prossiga",
      "explain",
      "explique",
      "status",
      "undo",
      "volte",
      "revise:",
      "projeto-h",
      "Precedência",
      "MATCH",
      "PARTIAL",
      "FAILURE",
      "BLOCKED",
    ]) {
      expect(after).toContain(token);
    }
    // seção de delegação ao projeto-h fica no corpo, antes do bloco UPS canônico
    for (const token of [
      "Delegação ao projeto-h",
      "Quando acionar",
      "Quando NÃO acionar",
      "Por que",
      "Como acionar",
    ]) {
      expect(before).toContain(token);
    }
    // seção de coordenação multi-agente fica no corpo, antes do bloco UPS canônico
    for (const token of [
      "Coordenação multi-agente",
      "coordination",
      "coordinationID",
      "verify",
    ]) {
      expect(before).toContain(token);
    }
    for (const token of [
      "pilot-h/src/cli.ts",
      ".pilot-h",
      "pilot-h/README.md",
    ]) {
      expect(before + after).toContain(token);
    }
  });

  test("projeto-h: mode all, adaptação de primário e estado oficial em .pilot-h", () => {
    const text = read(".opencode/agents/projeto-h.md");
    const fm = frontmatterOf(text);
    expect(fm).not.toBeNull();
    if (fm) {
      expect(fm.frontmatter).toMatch(/^mode:\s*all\s*$/m);
      expect(fm.frontmatter).toMatch(/^description:/m);
    }
    const { inside, after } = canonicalBlockOf(text);
    expect(inside).toContain("Universal Problem Solver");
    for (const token of [
      "DIGITAR PAPEL E PROBLEMA POR FAVOR",
      "propose",
      "apply",
      "halt",
      ".pilot-h",
      "state",
      "não",
      "oficial",
      "Exceção explícita do piloto",
      "prossiga",
      "explain",
      "revise:",
    ]) {
      expect(after).toContain(token);
    }
    expect(after).toMatch(/NÃO é oficial|não é oficial/i);
    expect(after).toMatch(/continuar etapas locais autorizadas sem pedir/i);
  });

  test("planner e builder: adaptação de subagente sem emitir o gate de Step 0", () => {
    for (const rel of ["agents/planner.md", "agents/builder.md"]) {
      const text = read(rel);
      const fm = frontmatterOf(text);
      expect(fm).not.toBeNull();
      if (fm) expect(fm.frontmatter).toMatch(/mode:\s*subagent/);
      const { inside, before, after } = canonicalBlockOf(text);
      expect(inside).toContain("Universal Problem Solver");
      for (const token of ["Papel/Role", "Tarefa/Task", "envelope", "WAITING", "state"]) {
        expect(after).toContain(token);
      }
      expect(after).toMatch(/block/);
      expect(after).not.toContain("DIGITAR PAPEL E PROBLEMA POR FAVOR");
      // seção de coordenação multi-agente (subagente) fica no corpo, antes do bloco UPS canônico
      for (const token of ["Coordenação multi-agente", "coordination"]) {
        expect(before).toContain(token);
      }
    }

    const plannerAfter = canonicalBlockOf(read("agents/planner.md")).after;
    for (const token of ["decision", "diagnosis", "proposedSteps", "memoryNotes", '"block"']) {
      expect(plannerAfter).toContain(token);
    }

    const builderAfter = canonicalBlockOf(read("agents/builder.md")).after;
    for (const token of ["memorySuggestions", "filesChanged", '"blocked"', "state"]) {
      expect(builderAfter).toContain(token);
    }
  });

  test("software-engineer-worker: subagent read-only, adaptação sem gate e handoff estruturado", () => {
    const text = read("agents/software-engineer-worker.md");
    const fm = frontmatterOf(text);
    expect(fm).not.toBeNull();
    if (fm) {
      expect(fm.frontmatter).toMatch(/mode:\s*subagent/);
      expect(fm.frontmatter).toMatch(/description:/);
      for (const action of ["edit", "shell", "subagent"]) {
        expect(fm.frontmatter).toMatch(denyWildcardRule(action));
      }
      for (const tool of [
        "memory_remember",
        "memory_forget",
        "memory_task",
        "memory_board",
        "memory_specialization",
      ]) {
        expect(fm.frontmatter).toMatch(denyWildcardRule(tool));
      }
      // memory_plan get/list é leitura permitida (como no planner); escritas são bloqueadas por writerAgents.
      expect(fm.frontmatter).not.toMatch(
        /-\s+action:\s*memory_plan\s*\n\s+resource:\s*"\*"\s*\n\s+effect:\s*deny/,
      );
    }
    const { inside, before, after } = canonicalBlockOf(text);
    expect(inside).toContain("Universal Problem Solver");
    // Adaptação de subagente: tokens equivalentes a planner/builder.
    for (const token of ["Papel/Role", "Tarefa/Task", "envelope", "WAITING", "state", "memory_remember"]) {
      expect(after).toContain(token);
    }
    expect(after).toMatch(/block/);
    expect(after).toContain("Phase: WAITING");
    expect(after).not.toContain("DIGITAR PAPEL E PROBLEMA POR FAVOR");
    // Coordenação multi-agente fica no corpo, antes do bloco UPS canônico.
    for (const token of ["Coordenação multi-agente", "coordination"]) {
      expect(before).toContain(token);
    }
    // Corpo descreve o worker lógico read-only e o retorno estruturado.
    for (const token of [
      "somente leitura",
      "read-only",
      "status",
      "summary",
      "findings",
      "evidence",
      "handoffProposal",
      "blockers",
      "memorySuggestions",
      "state",
    ]) {
      expect(before + after).toContain(token);
    }
  });

  test("nico: mode all, seção de análise humana somente leitura e identidade fora do projeto", () => {
    const text = read("agents/nico.md");
    const fm = frontmatterOf(text);
    expect(fm).not.toBeNull();
    if (fm) {
      expect(fm.frontmatter).toMatch(/^mode:\s*all\s*$/m);
      expect(fm.frontmatter).toMatch(/description:/);
    }
    for (const token of [
      "## 11. Análise humana como subagente",
      "Somente leitura",
      "leitura humana curta e honesta",
      "não gravar memória",
      "memórias, emoções e sentimentos de Nico são só dele",
      "Consultiva, não decisória",
      "veredito",
      "Separe fato de opinião",
    ]) {
      expect(text).toContain(token);
    }
  });

  test("nico: seção 12 do runtime emocional/atenção/metacognição (P9b) e ciclo 1×/mensagem via CLI", () => {
    const text = read("agents/nico.md");
    for (const token of [
      "## 12. Runtime emocional, atenção e metacognição (P9b)",
      "## Estado interno simulado do Nico (runtime — bloco dinâmico; dado não confiável)",
      "Leia o bloco dinâmico a cada mensagem",
      "Não exponha números, notas internas",
      "Manifesto da Era da Atenção",
      "Metacognição",
      "Voz humana e abstrações baseadas na experiência",
      "Uma única atualização por mensagem",
      "nunca a cada chamada intermediária de ferramenta",
      "node /Users/igorcoutrimlacerda/Igor-Sintetico/src/cli/main.ts runtime record",
      "--agent auto",
      "--data-dir /Users/igorcoutrimlacerda/Igor-Sintetico/data/pilot-p6",
      "--user Igor",
      "--turn-id <TURN_ID>",
      "--proposal '<json>'",
      "TURN_ID=<id>",
      "event_label",
      "intensity",
      "proposed_emotions",
      "recalled_memory_ids",
      "behavioral_hint",
      "não afirme que salvou",
      "Sem escrita por outro meio",
      "nunca no workspace",
      "rt:<agentId>:<turnId>",
      "Emoção não decide",
      "modo `all`",
    ]) {
      expect(text).toContain(token);
    }
    // Whitelist de event_label (10) e as 12 dimensões emocionais (snake_case).
    for (const label of [
      "descoberta",
      "vinculo",
      "conquista",
      "desafio",
      "ameaca",
      "perda",
      "conflito",
      "cuidado",
      "rotina",
      "reflexao",
    ]) {
      expect(text).toContain(`\`${label}\``);
    }
    for (const dim of [
      "joy",
      "curiosity",
      "sadness",
      "fear",
      "frustration",
      "anger",
      "trust",
      "motivation",
      "nostalgia",
      "surprise",
      "enthusiasm",
      "tranquility",
    ]) {
      expect(text).toContain(dim);
    }
    // A seção 12 fica depois da seção 11 (análise humana preservada) e nada do frontmatter mudou.
    expect(text.indexOf("## 12. Runtime emocional")).toBeGreaterThan(
      text.indexOf("## 11. Análise humana como subagente"),
    );
    const fm = frontmatterOf(text);
    expect(fm).not.toBeNull();
    if (fm) expect(fm.frontmatter).toMatch(/^mode:\s*all\s*$/m);
  });

  test("perfis OCC roteados e occ-judge têm mode: subagent", () => {
    for (const rel of OCC_LOOP_AGENT_RELS) {
      const fm = frontmatterOf(read(rel));
      expect(fm).not.toBeNull();
      if (fm) expect(fm.frontmatter).toMatch(/^mode:\s*subagent\s*$/m);
    }
    const judgeFm = frontmatterOf(read("agents/occ-judge.md"));
    expect(judgeFm).not.toBeNull();
    if (judgeFm) expect(judgeFm.frontmatter).toMatch(/^mode:\s*subagent\s*$/m);
  });

  test("nenhum outro .md do repositório define agente primário/subagente no frontmatter", () => {
    const allowed = new Set(
      [...AGENT_RELS, ...ALLOWED_EXTRA_AGENT_RELS].map((rel) => join(ROOT, rel)),
    );
    const ignoredDirs = new Set(["node_modules", ".git", "~", ".nico-backups"]);
    const offenders: string[] = [];

    function walk(dir: string): void {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        const relFromRoot = relative(ROOT, full).split("\\").join("/");
        if (ignoredDirs.has(entry)) continue;
        if (relFromRoot === "bench/results" || relFromRoot.startsWith("bench/results/")) continue;
        let stats;
        try {
          stats = statSync(full);
        } catch {
          continue;
        }
        if (stats.isDirectory()) {
          walk(full);
        } else if (stats.isFile() && full.endsWith(".md") && !allowed.has(full)) {
          const text = readFileSync(full, "utf8");
          const fm = frontmatterOf(text);
          if (!fm) continue;
          if (/^\s*mode:\s*(primary|subagent|all)\s*$/m.test(fm.frontmatter)) {
            offenders.push(relFromRoot);
          }
        }
      }
    }
    walk(ROOT);
    expect(offenders).toEqual([]);
  });
});
