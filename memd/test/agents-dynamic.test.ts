import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { ensureProject } from "../src/core/projects.ts";
import { createPlan, setPlanCheckpoint, updatePlan, updatePlanStep } from "../src/core/plans.ts";
import { openTasks, updateTask, upsertTask } from "../src/core/tasks.ts";
import {
  DYNAMIC_BLOCK_END,
  DYNAMIC_BLOCK_START,
  syncAllDynamicAgentsBlocks,
  syncDynamicAgentsBlock,
} from "../src/guide.ts";
import { generateGuide, sleepProject } from "../src/guide.ts";

const STABLE_START = "<!-- memoria:inicio -->";
const STABLE_END = "<!-- memoria:fim -->";

function setup() {
  const tmp = mkdtempSync(join(tmpdir(), "memoria-agents-dynamic-"));
  const config = defaultConfig();
  config.guide = { ...config.guide, mode: "off" };
  config.embeddings = { ...config.embeddings, mode: "off" };
  const store = new Store(":memory:");
  return {
    tmp,
    config,
    store,
    cleanup: () => {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function insertMap(store: Store, projectID: string, summary: string): void {
  const modules = JSON.stringify([
    {
      modulePath: "src",
      parentPath: ".",
      title: "src",
      summary: "Módulo principal",
      filesCount: 1,
      testsCount: 0,
      imports: [],
      external: [],
      dependents: [],
    },
  ]);
  const ts = Date.now();
  store.run(
    `INSERT INTO project_maps(id, project_id, version, summary, source_commit_sha, git_dirty, status, modules_json,
       edges_json, commands_json, tests_json, files_json, fingerprint, generated_at, updated_at)
     VALUES(?, ?, 1, ?, '', 0, 'ok', ?, '[]', '[]', '[]', '[]', 'fp_dynamic', ?, ?)`,
    [`map_${projectID}`, projectID, summary, modules, ts, ts],
  );
}

describe("AGENTS.md — bloco dinâmico automático por projeto", () => {
  test("cria AGENTS.md com aviso visível e estado vazio explícito; 2ª sync é idempotente", () => {
    const { tmp, config, store, cleanup } = setup();
    try {
      const projectDir = join(tmp, "proj_vazio");
      mkdirSync(projectDir, { recursive: true });
      const project = ensureProject(store, { id: "prj_vazio", directory: projectDir });
      const file = join(projectDir, "AGENTS.md");

      const first = syncDynamicAgentsBlock(store, config, project.id);
      expect(first.status).toBe("written");
      expect(first.changed).toBe(true);
      expect(first.written).toBe(file);
      expect(existsSync(file)).toBe(true);

      const content = readFileSync(file, "utf8");
      expect(countOccurrences(content, DYNAMIC_BLOCK_START)).toBe(1);
      expect(countOccurrences(content, DYNAMIC_BLOCK_END)).toBe(1);

      // Primeira linha visível (não é comentário HTML) avisa sobre geração automática e substituição.
      const afterStart = content.slice(content.indexOf(DYNAMIC_BLOCK_START) + DYNAMIC_BLOCK_START.length).trimStart();
      const firstVisible = afterStart.split("\n")[0] ?? "";
      expect(firstVisible.startsWith(">")).toBe(true);
      expect(firstVisible).toContain("Aviso");
      expect(firstVisible).toContain("gerado automaticamente pelo memd");
      expect(firstVisible.toLowerCase()).toContain("substituídas");

      // Estado vazio é explícito, nunca bloco vazio/ausente.
      expect(content).toContain("- **Projeto:** proj_vazio (`prj_vazio`)");
      expect(content).toContain("- **Plano ativo:** nenhum");
      expect(content).toContain("- **Tarefas abertas:** nenhuma");
      expect(content).toContain("- **Mapa do projeto:** nenhum");

      const second = syncDynamicAgentsBlock(store, config, project.id);
      expect(second.status).toBe("unchanged");
      expect(second.changed).toBe(false);
      expect(readFileSync(file, "utf8")).toBe(content);
    } finally {
      cleanup();
    }
  });

  test("reflete plano/etapas/tarefas/mapa, é curto e não vaza segredo nem caminho absoluto", () => {
    const { tmp, config, store, cleanup } = setup();
    try {
      const projectDir = join(tmp, "projeto_dados");
      mkdirSync(projectDir, { recursive: true });
      const project = ensureProject(store, { id: "prj_dados", directory: projectDir });
      const file = join(projectDir, "AGENTS.md");

      const plan = createPlan(store, {
        projectID: project.id,
        title: "Plano Alpha",
        goal: `Entregar recurso seguro em ${projectDir}/src com api_key=super-secret-123456`,
        acceptance: "Testes verdes e revisão",
        steps: [
          { title: "Etapa Um", status: "fazendo", acceptance: "aceite etapa um" },
          { title: "Etapa Dois", status: "pendente" },
          { title: "Etapa Três", status: "pendente" },
        ],
      });
      setPlanCheckpoint(store, project.id, plan.id, "Checkpoint inicial");
      upsertTask(store, project.id, {
        title: `Corrigir ${projectDir}/index.ts`,
        next_steps: "Rodar bun test com password=minhasenha123",
      });
      insertMap(store, project.id, "Resumo do mapa de teste com password=segredo-mapa-999");

      const first = syncDynamicAgentsBlock(store, config, project.id);
      expect(first.status).toBe("written");
      const content = readFileSync(file, "utf8");

      expect(content).toContain("- **Projeto:** projeto_dados (`prj_dados`)");
      expect(content).toContain("- **Plano ativo:** Plano Alpha (`" + plan.id + "`) — status: ativo");
      expect(content).toContain("- **Objetivo:** Entregar recurso seguro");
      expect(content).toContain("- **Etapa atual:** [fazendo] Etapa Um");
      expect(content).toContain("- **Próxima etapa:** [pendente] Etapa Dois");
      expect(content).toContain("- **Etapas pendentes (3):** [fazendo] Etapa Um; [pendente] Etapa Dois; [pendente] Etapa Três");
      expect(content).toContain("- **Aceite:** Testes verdes e revisão");
      expect(content).toContain("- **Aceite da etapa atual:** aceite etapa um");
      expect(content).toContain("- **Checkpoint:** Checkpoint inicial");
      expect(content).toContain("- **Tarefas abertas (1):**");
      expect(content).toContain("Corrigir");
      expect(content).toContain("Rodar bun test");
      expect(content).toContain("- **Mapa do projeto:** v1 (ok) — Resumo do mapa de teste");
      expect(content).toContain("(1 módulos)");

      // Sem segredos, sem caminho absoluto/home/usuário.
      expect(content).not.toContain("super-secret-123456");
      expect(content).not.toContain("minhasenha123");
      expect(content).not.toContain("segredo-mapa-999");
      expect(content).not.toContain(projectDir);
      expect(content).not.toContain(tmp);
      expect(content).not.toContain(homedir());
      expect(content).not.toContain(basename(homedir()));
      expect(countOccurrences(content, DYNAMIC_BLOCK_START)).toBe(1);
      expect(countOccurrences(content, DYNAMIC_BLOCK_END)).toBe(1);
      // Curto: resumo + ponteiros, não uma transcrição do plano.
      expect(content.length).toBeLessThan(4000);

      // Mudança de plano/etapa/tarefa reflete na próxima sincronização.
      updatePlan(store, project.id, plan.id, {
        title: "Plano Beta",
        goal: "Novo objetivo",
        checkpoint: "Checkpoint avançado",
      });
      updatePlanStep(store, project.id, plan.id, plan.steps[0]!.id, { status: "concluida" });
      updatePlanStep(store, project.id, plan.id, plan.steps[1]!.id, { status: "fazendo" });
      const task = openTasks(store, project.id, 10)[0]!;
      updateTask(store, project.id, { id: task.id, state: "concluida" });

      const second = syncDynamicAgentsBlock(store, config, project.id);
      expect(second.status).toBe("written");
      const updated = readFileSync(file, "utf8");
      expect(updated).toContain("Plano Beta");
      expect(updated).toContain("Novo objetivo");
      expect(updated).toContain("Checkpoint avançado");
      expect(updated).toContain("- **Etapa atual:** [fazendo] Etapa Dois");
      expect(updated).toContain("- **Próxima etapa:** [pendente] Etapa Três");
      expect(updated).toContain("- **Etapas pendentes (2):** [fazendo] Etapa Dois; [pendente] Etapa Três");
      expect(updated).toContain("- **Tarefas abertas:** nenhuma");
      expect(updated).not.toContain("Plano Alpha");
      expect(updated).not.toContain("Etapa Um");
      expect(countOccurrences(updated, DYNAMIC_BLOCK_START)).toBe(1);
      expect(countOccurrences(updated, DYNAMIC_BLOCK_END)).toBe(1);
    } finally {
      cleanup();
    }
  });

  test("acrescenta bloco ao final sem marcadores e preserva texto manual e bloco estável", () => {
    const { tmp, config, store, cleanup } = setup();
    try {
      const projectDir = join(tmp, "projeto_manual");
      mkdirSync(projectDir, { recursive: true });
      const project = ensureProject(store, { id: "prj_manual", directory: projectDir });
      const file = join(projectDir, "AGENTS.md");
      const stableBlock = `${STABLE_START}\n# Guia estável\nConteúdo estável\n${STABLE_END}`;
      const initial = `# Instruções manuais\n\n${stableBlock}\n\nTexto manual final.\n`;
      writeFileSync(file, initial);

      const first = syncDynamicAgentsBlock(store, config, project.id);
      expect(first.status).toBe("written");
      const after = readFileSync(file, "utf8");

      // Conteúdo original permanece intacto como prefixo; bloco dinâmico é acrescentado ao final.
      expect(after.startsWith(initial)).toBe(true);
      expect(after).toContain(stableBlock);
      expect(after).toContain("Texto manual final.");
      expect(after).toContain(DYNAMIC_BLOCK_START);
      expect(after).toContain(DYNAMIC_BLOCK_END);
      expect(after.indexOf(DYNAMIC_BLOCK_START)).toBeGreaterThan(after.indexOf("Texto manual final."));
      expect(countOccurrences(after, DYNAMIC_BLOCK_START)).toBe(1);
      expect(countOccurrences(after, DYNAMIC_BLOCK_END)).toBe(1);
      expect(countOccurrences(after, STABLE_START)).toBe(1);
      expect(countOccurrences(after, STABLE_END)).toBe(1);

      // 2ª sincronização não altera o arquivo (idempotente).
      const second = syncDynamicAgentsBlock(store, config, project.id);
      expect(second.status).toBe("unchanged");
      expect(readFileSync(file, "utf8")).toBe(after);

      // Mudança de estado substitui só o bloco dinâmico; manual e estável continuam iguais.
      const plan = createPlan(store, { projectID: project.id, title: "Plano Manual", goal: "Objetivo manual" });
      expect(plan.title).toBe("Plano Manual");
      const third = syncDynamicAgentsBlock(store, config, project.id);
      expect(third.status).toBe("written");
      const updated = readFileSync(file, "utf8");
      expect(updated.startsWith(initial)).toBe(true);
      expect(updated).toContain(stableBlock);
      expect(updated).toContain("Texto manual final.");
      expect(updated).toContain("Plano Manual");
      expect(countOccurrences(updated, DYNAMIC_BLOCK_START)).toBe(1);
      expect(countOccurrences(updated, DYNAMIC_BLOCK_END)).toBe(1);
    } finally {
      cleanup();
    }
  });

  test("normaliza marcador órfão e blocos duplicados para um único par sem perder texto manual", () => {
    const { tmp, config, store, cleanup } = setup();
    try {
      const projectDir = join(tmp, "projeto_normaliza");
      mkdirSync(projectDir, { recursive: true });
      const project = ensureProject(store, { id: "prj_normaliza", directory: projectDir });
      const file = join(projectDir, "AGENTS.md");

      // Marcador de início órfão (sem fim): preserva todo o texto manual e normaliza.
      const orphanStart = `# Manual\n\n${STABLE_START}\n#{ESTABLE}\n${STABLE_END}\n\n${DYNAMIC_BLOCK_START}\nTexto após marcador órfão.\n`;
      writeFileSync(file, orphanStart.replace("#{ESTABLE}", "guia estável"));
      const r1 = syncDynamicAgentsBlock(store, config, project.id);
      expect(r1.status).toBe("written");
      const out1 = readFileSync(file, "utf8");
      expect(countOccurrences(out1, DYNAMIC_BLOCK_START)).toBe(1);
      expect(countOccurrences(out1, DYNAMIC_BLOCK_END)).toBe(1);
      expect(out1.indexOf(DYNAMIC_BLOCK_START)).toBeLessThan(out1.indexOf(DYNAMIC_BLOCK_END));
      expect(out1).toContain("# Manual");
      expect(out1).toContain("guia estável");
      expect(out1).toContain("Texto após marcador órfão.");
      expect(countOccurrences(out1, STABLE_START)).toBe(1);
      expect(countOccurrences(out1, STABLE_END)).toBe(1);
      expect(syncDynamicAgentsBlock(store, config, project.id).status).toBe("unchanged");

      // Marcador de fim órfão (sem início).
      writeFileSync(file, `# Manual fim\nConteúdo antes do fim órfão.\n${DYNAMIC_BLOCK_END}\n`);
      const r2 = syncDynamicAgentsBlock(store, config, project.id);
      expect(r2.status).toBe("written");
      const out2 = readFileSync(file, "utf8");
      expect(countOccurrences(out2, DYNAMIC_BLOCK_START)).toBe(1);
      expect(countOccurrences(out2, DYNAMIC_BLOCK_END)).toBe(1);
      expect(out2.indexOf(DYNAMIC_BLOCK_START)).toBeLessThan(out2.indexOf(DYNAMIC_BLOCK_END));
      expect(out2).toContain("# Manual fim");
      expect(out2).toContain("Conteúdo antes do fim órfão.");
      expect(syncDynamicAgentsBlock(store, config, project.id).status).toBe("unchanged");

      // Blocos duplicados separados por texto manual: mantém manual, remove duplicados.
      const blockA = `${DYNAMIC_BLOCK_START}\nbloco antigo A\n${DYNAMIC_BLOCK_END}`;
      const blockB = `${DYNAMIC_BLOCK_START}\nbloco antigo B\n${DYNAMIC_BLOCK_END}`;
      const dup = `# Manual topo\n\n${blockA}\n\nMeio manual preservado.\n\n${blockB}\n\nFim manual.\n`;
      writeFileSync(file, dup);
      const r3 = syncDynamicAgentsBlock(store, config, project.id);
      expect(r3.status).toBe("written");
      const out3 = readFileSync(file, "utf8");
      expect(countOccurrences(out3, DYNAMIC_BLOCK_START)).toBe(1);
      expect(countOccurrences(out3, DYNAMIC_BLOCK_END)).toBe(1);
      expect(out3).toContain("# Manual topo");
      expect(out3).toContain("Meio manual preservado.");
      expect(out3).toContain("Fim manual.");
      expect(out3).not.toContain("bloco antigo A");
      expect(out3).not.toContain("bloco antigo B");
      expect(out3).toContain("- **Plano ativo:** nenhum");
      expect(syncDynamicAgentsBlock(store, config, project.id).status).toBe("unchanged");

      // Marcadores embutidos em texto do plano/tarefa não corrompem o bloco gerado.
      createPlan(store, {
        projectID: project.id,
        title: `Título ${DYNAMIC_BLOCK_END} seguro`,
        goal: `Objetivo com ${DYNAMIC_BLOCK_START} dentro`,
      });
      const r4 = syncDynamicAgentsBlock(store, config, project.id);
      expect(r4.status).toBe("written");
      const out4 = readFileSync(file, "utf8");
      expect(countOccurrences(out4, DYNAMIC_BLOCK_START)).toBe(1);
      expect(countOccurrences(out4, DYNAMIC_BLOCK_END)).toBe(1);
      expect(out4).toContain("[marcador]");
      expect(out4).toContain("Título");
      expect(syncDynamicAgentsBlock(store, config, project.id).status).toBe("unchanged");
    } finally {
      cleanup();
    }
  });

  test("syncAll sincroniza múltiplos projetos, ignora excluídos e trata ausência de directory", () => {
    const { tmp, config, store, cleanup } = setup();
    try {
      const dirA = join(tmp, "projeto_a");
      const dirB = join(tmp, "projeto_b");
      const dirExcluded = join(tmp, "projeto_excluido");
      mkdirSync(dirA, { recursive: true });
      mkdirSync(dirB, { recursive: true });
      mkdirSync(dirExcluded, { recursive: true });
      ensureProject(store, { id: "prj_b", directory: dirB });
      ensureProject(store, { id: "prj_a", directory: dirA });
      const excluded = ensureProject(store, { id: "prj_excluido", directory: dirExcluded });
      store.run("UPDATE projects SET excluded = 1 WHERE id = ?", [excluded.id]);
      const semDir = ensureProject(store, { id: "prj_sem_dir", directory: "" });
      ensureProject(store, { id: "prj_dir_inexistente", directory: join(tmp, "nao_existe") });

      const results = syncAllDynamicAgentsBlocks(store, config);
      const byID = new Map(results.map((result) => [result.projectID, result]));
      expect(byID.get("prj_a")?.status).toBe("written");
      expect(byID.get("prj_b")?.status).toBe("written");
      expect(byID.get("prj_excluido")).toBeUndefined();
      expect(byID.get("prj_sem_dir")).toBeUndefined();
      expect(byID.get("prj_dir_inexistente")?.status).toBe("skipped");
      expect(byID.get("prj_dir_inexistente")?.error).toBe("directory_inexistente");

      expect(existsSync(join(dirA, "AGENTS.md"))).toBe(true);
      expect(existsSync(join(dirB, "AGENTS.md"))).toBe(true);
      expect(existsSync(join(dirExcluded, "AGENTS.md"))).toBe(false);
      expect(existsSync(join(tmp, "nao_existe", "AGENTS.md"))).toBe(false);

      // Casos individuais são tratados de forma controlada.
      expect(syncDynamicAgentsBlock(store, config, excluded.id).status).toBe("skipped");
      expect(syncDynamicAgentsBlock(store, config, excluded.id).error).toBe("projeto_excluido");
      expect(syncDynamicAgentsBlock(store, config, semDir.id).error).toBe("sem_directory");
      expect(syncDynamicAgentsBlock(store, config, "prj_inexistente").status).toBe("skipped");
      expect(syncDynamicAgentsBlock(store, config, "prj_inexistente").error).toBe("projeto_inexistente");

      const again = syncAllDynamicAgentsBlocks(store, config);
      expect(again.find((result) => result.projectID === "prj_a")?.status).toBe("unchanged");
      expect(again.find((result) => result.projectID === "prj_b")?.status).toBe("unchanged");
    } finally {
      cleanup();
    }
  });

  test("guide.mode off ainda atualiza o bloco dinâmico via generateGuide e sleepProject; mode file mantém bloco estável", () => {
    const { tmp, config, store, cleanup } = setup();
    try {
      const projectDir = join(tmp, "projeto_off");
      mkdirSync(projectDir, { recursive: true });
      const project = ensureProject(store, { id: "prj_off", directory: projectDir });
      const plan = createPlan(store, { projectID: project.id, title: "Plano Off", goal: "Objetivo off" });
      const file = join(projectDir, "AGENTS.md");

      const guide = generateGuide(store, config, project.id);
      expect(guide.written).toBeUndefined();
      expect(guide.dynamic?.status).toBe("written");
      expect(existsSync(file)).toBe(true);
      let content = readFileSync(file, "utf8");
      expect(content).toContain("Plano Off");
      expect(content).toContain(DYNAMIC_BLOCK_START);
      expect(content).not.toContain(STABLE_START);
      expect(content).not.toContain(STABLE_END);

      updatePlan(store, project.id, plan.id, { title: "Plano Off Atualizado" });
      const sleep = sleepProject(store, config, project.id);
      expect(sleep.guide).toBe("memória interna");
      content = readFileSync(file, "utf8");
      expect(content).toContain("Plano Off Atualizado");
      expect(content).not.toContain("Plano Off (`");
      expect(countOccurrences(content, DYNAMIC_BLOCK_START)).toBe(1);

      // guide.mode = file: bloco estável e bloco dinâmico coexistem; texto manual é preservado.
      const dirFile = join(tmp, "projeto_file");
      mkdirSync(dirFile, { recursive: true });
      const projectFile = ensureProject(store, { id: "prj_file", directory: dirFile });
      const planFile = createPlan(store, { projectID: projectFile.id, title: "Plano File", goal: "Objetivo file" });
      config.guide.mode = "file";
      const file2 = join(dirFile, "AGENTS.md");
      const g2 = generateGuide(store, config, projectFile.id);
      expect(g2.written).toBe(file2);
      expect(g2.dynamic?.status).toBe("written");
      let content2 = readFileSync(file2, "utf8");
      expect(content2).toContain(STABLE_START);
      expect(content2).toContain(STABLE_END);
      expect(content2).toContain(DYNAMIC_BLOCK_START);
      expect(content2).toContain(DYNAMIC_BLOCK_END);
      expect(content2).toContain("Plano File");

      const manual = "\nTexto manual no meio.\n";
      const splitAt = content2.indexOf(DYNAMIC_BLOCK_START);
      writeFileSync(file2, content2.slice(0, splitAt) + manual + content2.slice(splitAt));
      updatePlan(store, projectFile.id, planFile.id, { title: "Plano File Atualizado" });
      const g3 = generateGuide(store, config, projectFile.id);
      expect(g3.written).toBe(file2);
      content2 = readFileSync(file2, "utf8");
      expect(content2).toContain("Texto manual no meio.");
      expect(content2).toContain("Plano File Atualizado");
      expect(countOccurrences(content2, STABLE_START)).toBe(1);
      expect(countOccurrences(content2, STABLE_END)).toBe(1);
      expect(countOccurrences(content2, DYNAMIC_BLOCK_START)).toBe(1);
      expect(countOccurrences(content2, DYNAMIC_BLOCK_END)).toBe(1);
    } finally {
      cleanup();
    }
  });

  test("symlink para fora (inclusive quebrado) é rejeitado sem afetar arquivo externo e sem derrubar sync/sleep", () => {
    const { tmp, config, store, cleanup } = setup();
    try {
      const projectDir = join(tmp, "projeto_link");
      const outsideDir = join(tmp, "fora_do_projeto");
      mkdirSync(projectDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      const outsideFile = join(outsideDir, "AGENTS.md");
      writeFileSync(outsideFile, "conteudo externo intacto");
      symlinkSync(outsideFile, join(projectDir, "AGENTS.md"));
      const project = ensureProject(store, { id: "prj_link", directory: projectDir });

      const result = syncDynamicAgentsBlock(store, config, project.id);
      expect(result.status).toBe("error");
      expect(result.error).toBe("guide_caminho_invalido");
      expect(result.written).toBeUndefined();
      expect(readFileSync(outsideFile, "utf8")).toBe("conteudo externo intacto");

      const all = syncAllDynamicAgentsBlocks(store, config);
      expect(all.find((item) => item.projectID === project.id)?.status).toBe("error");
      expect(readFileSync(outsideFile, "utf8")).toBe("conteudo externo intacto");

      // generateGuide em mode off não lança: retorna erro dinâmico controlado.
      const guide = generateGuide(store, config, project.id);
      expect(guide.dynamic?.status).toBe("error");
      expect(guide.dynamic?.error).toBe("guide_caminho_invalido");
      expect(readFileSync(outsideFile, "utf8")).toBe("conteudo externo intacto");

      // sleepProject não derruba mesmo com guide.mode=file e AGENTS.md symlinkado para fora.
      config.guide.mode = "file";
      expect(() => sleepProject(store, config, project.id)).not.toThrow();
      expect(readFileSync(outsideFile, "utf8")).toBe("conteudo externo intacto");

      // Symlink quebrado: não deve criar arquivo no destino externo.
      const brokenDir = join(tmp, "projeto_link_quebrado");
      mkdirSync(brokenDir, { recursive: true });
      const missingOutside = join(outsideDir, "nao_criar", "AGENTS.md");
      symlinkSync(missingOutside, join(brokenDir, "AGENTS.md"));
      const broken = ensureProject(store, { id: "prj_link_quebrado", directory: brokenDir });
      const brokenResult = syncDynamicAgentsBlock(store, config, broken.id);
      expect(brokenResult.status).toBe("error");
      expect(brokenResult.error).toBe("guide_caminho_invalido");
      expect(existsSync(missingOutside)).toBe(false);
    } finally {
      cleanup();
    }
  });
});
