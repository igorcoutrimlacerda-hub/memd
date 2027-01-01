import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), "utf8");
}

describe("planner-analist (slot 18) — contrato de texto dos agentes", () => {
  test("planner devolve árvore recursiva (## Decomposição recursiva + treeVersion)", () => {
    const planner = read("agents/planner.md");
    expect(planner).toContain("## Decomposição recursiva");
    expect(planner).toContain("treeVersion");
  });

  test("software-engineer cita planner-analist, Ronda dos 20, NEXUS-TREE v1 e o semáforo green/yellow/red", () => {
    const se = read("agents/software-engineer.md");
    expect(se).toContain("planner-analist");
    expect(se).toContain("Ronda dos 20");
    expect(se).toContain("NEXUS-TREE v1");
    expect(se).toContain("green");
    expect(se).toContain("yellow");
    expect(se).toContain("red");
    // slot 18 na ronda + árvore recursiva persistida
    expect(se).toContain("18. **planner-analist**");
    expect(se).toContain("Árvore recursiva e semáforo do planner-analist");
    expect(se).toContain("treeVersion");
  });

  test("planner-analist tem Semáforo, Metacognição e permissões deny", () => {
    const pa = read("agents/planner-analist.md");
    expect(pa).toContain("Semáforo");
    expect(pa).toContain("Metacognição");
    expect(pa).toContain("effect: deny");
  });

  test("nenhum agente instalado em ~/.config/opencode/agents menciona a Ronda dos 17", () => {
    const dir = join(homedir(), ".config", "opencode", "agents");
    if (!existsSync(dir)) return; // ambientes sem config local: nada a verificar
    const files = readdirSync(dir).filter((f) => f.endsWith(".md"));
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.filter((f) => readFileSync(join(dir, f), "utf8").includes("Ronda dos 17"));
    expect(offenders).toEqual([]);
  });
});
