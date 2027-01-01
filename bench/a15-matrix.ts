/**
 * A15 — E4: matriz dry-run B0–B6 e artefato versionável (v0.5.0).
 *
 * Descreve de forma determinística (sem rede/LLM/relógio/aleatoriedade) a
 * matriz de baselines B0–B6 do protocolo A15, as comparações incrementais
 * pré-registradas (B1−B0 … B5−B4; B6 fora das comparações numéricas),
 * confounders, o que NÃO é medido, lacunas conhecidas e limitações honestas.
 *
 * Uso: bun bench/a15-matrix.ts [--json] [--out-report=<path>]
 */
import { parseA15CliOptions, writeA15Report } from "./a15-fixtures.ts";

const BENCHMARK_VERSION = "0.5.0";

export type A15MatrixFeasibility = "full" | "partial" | "not_feasible";

export interface A15MatrixGroup {
  id: string;
  name: string;
  configuration: string;
  injection: string;
  mutations: string[];
  mutationsCovered: string[];
  feasible: A15MatrixFeasibility;
  reason: string;
}

export interface A15MatrixComparison {
  id: string;
  from: string;
  to: string;
  description: string;
  feasible: "full" | "partial";
  note: string;
}

export interface A15MatrixGate {
  id: string;
  description: string;
  passed: boolean;
  detail: string;
}

export interface A15MatrixReport {
  benchmark: "a15-matrix";
  version: string;
  deterministic: true;
  live: false;
  llm: false;
  groups: A15MatrixGroup[];
  comparisons: A15MatrixComparison[];
  confounders: string[];
  notMeasured: string[];
  gates: A15MatrixGate[];
  summary: { passed: number; total: number; ok: boolean };
  knownGaps: string[];
  limitations: string[];
}

export const A15_MATRIX_GROUP_IDS = ["B0", "B1", "B2", "B3", "B4", "B5", "B6"] as const;

export const A15_MATRIX_COMPARISON_IDS = [
  "B1-B0",
  "B2-B1",
  "B3-B2",
  "B4-B3",
  "B5-B4",
] as const;

const GROUPS: A15MatrixGroup[] = [
  {
    id: "B0",
    name: "LLM em 1 chamada",
    configuration:
      "LLM em 1 chamada (sem agente iterativo, sem ferramentas, sem memória persistente)",
    injection: "nenhuma: apenas o prompt da tarefa, sem loop nem ferramentas",
    mutations: [],
    mutationsCovered: [],
    feasible: "full",
    reason: "Piso de referência; viável no estágio live, sem loop de ferramentas.",
  },
  {
    id: "B1",
    name: "Agente iterativo com histórico",
    configuration:
      "Agente iterativo com histórico da sessão (ferramentas do loop, sem memória persistente entre sessões)",
    injection: "histórico da sessão corrente (sem memória persistente)",
    mutations: ["agent_loop", "session_history"],
    mutationsCovered: ["agent_loop", "session_history"],
    feasible: "full",
    reason: "Referência de agente com contexto de sessão; viável no estágio live.",
  },
  {
    id: "B2",
    name: "B1 + memória persistente bruta",
    configuration:
      "B1 + memória persistente bruta (notas/estado persistidos sem curadoria/extração estruturada)",
    injection: "notas/estado persistido bruto, sem curadoria nem extração verificada",
    mutations: ["raw_persistent_memory"],
    mutationsCovered: ["raw_persistent_memory"],
    feasible: "full",
    reason: "Persistência simples entre sessões; viável no estágio live.",
  },
  {
    id: "B3",
    name: "B2 + Memory Agent e Whiteboard",
    configuration:
      "B2 + extração determinística/verificada + whiteboard (aproximação do Memory Agent)",
    injection: "notas verificadas com evidência literal + whiteboard estruturado",
    mutations: ["verified_extraction", "whiteboard", "memory_agent_autonomous"],
    mutationsCovered: ["verified_extraction", "whiteboard"],
    feasible: "partial",
    reason:
      "Não há Memory Agent autônomo: a extração é determinística/verificada e o whiteboard é preservação estruturada, não um agente que decide o que aprender.",
  },
  {
    id: "B4",
    name: "B3 + Focus Agent e estado externo",
    configuration:
      "B3 + foco determinístico por consulta/orçamento + estado externo de missão/plano/checkpoint (aproximação do Focus Agent)",
    injection: "conhecimento selecionado por foco determinístico dentro do orçamento + estado externo",
    mutations: [
      "deterministic_focus",
      "external_state",
      "focus_agent_autonomous",
      "recover_emission",
      "focus_suspension_route",
      "evidence_authentication",
    ],
    mutationsCovered: ["deterministic_focus", "external_state"],
    feasible: "partial",
    reason:
      "Foco determinístico; não há emissão de RECOVER nem rota de suspensão; apply UAO não autentica evidência contra tool_evidence/git/verifyStepAcceptance.",
  },
  {
    id: "B5",
    name: "UAS + Memory + Focus completos (reduzido)",
    configuration:
      "B4 + componentes UAS/Memory/Focus montados manualmente (aproximação reduzida das camadas existentes)",
    injection: "estado externo + memória verificada + foco determinístico orquestrados manualmente",
    mutations: [
      "manual_component_assembly",
      "uas_full",
      "memory_focus_full",
      "autonomous_executor",
    ],
    mutationsCovered: ["manual_component_assembly"],
    feasible: "partial",
    reason:
      "Componentes montados manualmente; não é o UAS pleno e não há executor/UAS autônomo nesta fase.",
  },
  {
    id: "B6",
    name: "Multiagente UCE/UMAC",
    configuration: "Multiagente UCE/UMAC (orquestração multiagente completa)",
    injection: "não aplicável nesta fase",
    mutations: ["uce_umac_multiagent"],
    mutationsCovered: [],
    feasible: "not_feasible",
    reason:
      "Orquestração multiagente UCE/UMAC não implementada nesta fase; N/A e excluído das comparações numéricas.",
  },
];

const COMPARISONS: A15MatrixComparison[] = [
  {
    id: "B1-B0",
    from: "B0",
    to: "B1",
    description: "Efeito do agente iterativo com histórico da sessão.",
    feasible: "full",
    note: "Viável no estágio live; mesmo modelo/agente/ferramentas/permissões nos braços.",
  },
  {
    id: "B2-B1",
    from: "B1",
    to: "B2",
    description: "Efeito da memória persistente bruta entre sessões.",
    feasible: "full",
    note: "Viável no estágio live; mesmo modelo/agente/ferramentas/permissões nos braços.",
  },
  {
    id: "B3-B2",
    from: "B2",
    to: "B3",
    description:
      "Efeito da extração verificada + whiteboard (aproximação de Memory Agent).",
    feasible: "partial",
    note: "Parcial: não há Memory Agent autônomo; a extração é determinística/verificada.",
  },
  {
    id: "B4-B3",
    from: "B3",
    to: "B4",
    description:
      "Efeito do foco determinístico + estado externo (aproximação de Focus Agent).",
    feasible: "partial",
    note: "Parcial: foco determinístico, sem RECOVER/rota de suspensão e apply UAO não autentica evidência.",
  },
  {
    id: "B5-B4",
    from: "B4",
    to: "B5",
    description:
      "Efeito da aproximação UAS+Memory+Focus completa (parcial, montagem manual).",
    feasible: "partial",
    note: "Parcial: componentes montados manualmente; não é o UAS pleno nem executor autônomo.",
  },
];

const CONFOUNDERS: string[] = [
  "Mesmo modelo/agente/ferramentas/permissões nos braços comparados (registrado no relatório; portão same_agent_model_tools).",
  "Rotação latina da ordem e seeds para ordem/posição; a seed controla apenas ordem/repetição, não o determinismo do LLM.",
  "Reportar sempre tokens (input+output e total), cache (read/write), retries, tempo (durationMs), passos (steps), ferramentas (tools), número de agentes/chamadas auxiliares (agentCount) e custo (costUsd/totalCostUsd).",
  "Isolamento por run (XDG_*/MEMD_HOME/DB temporários, sem herdar ~/.memd) e teto explícito de orçamento com reserva de segurança.",
  "Mesmo contrato funcional no prompt de todos os braços; a diferença medida é o estado/conhecimento disponível.",
];

const NOT_MEASURED: string[] = [
  "B6/UMAC (multiagente UCE/UMAC) não é medido nem está operacional; N/A nesta fase.",
  "Autonomia de Memory Agent ou Focus Agent (não existem agentes autônomos; apenas extração/foco determinísticos).",
  "UAS completo/B5 pleno (B5 é uma aproximação parcial/reduzida, montada manualmente).",
  "ganho cognitivo geral de inteligência a partir desta fase.",
  "causalidade a partir de correlação; generalização a partir de fixtures sintéticos e oráculos finitos.",
];

const KNOWN_GAPS: string[] = [
  "RECOVER não é emitido.",
  "Não há rota de suspensão de foco.",
  "ADAPT não grava estratégias.",
  "apply UAO não autentica evidência contra tool_evidence/git/verifyStepAcceptance.",
  "SV11–SV14 não verificados nesta fase.",
  "Oráculo finito: critérios ocultos são um oráculo determinístico de casos finitos, não avaliação abrangente de qualidade/arquitetura.",
  "B3–B5 são parciais/reduzidos; B6 é N/A.",
];

const LIMITATIONS: string[] = [
  "Offline (dry-run) valida o desenho/mecanismo da matriz, não benefício cognitivo: mede mecanismo, não ganho.",
  "B3–B5 são aproximações parciais/reduzidas das camadas existentes; não representam Memory/Focus Agent autônomos nem o UAS pleno.",
  "B6/UMAC é N/A (não implementado) e fica fora de qualquer comparação numérica.",
  "Seed controla apenas ordem/repetição; o LLM não é determinístico no estágio live.",
  "Nenhum resultado live é executado ou alegado nesta etapa; o estágio live é separado e gateado por autorização explícita.",
];

function buildComparisonsWithoutB6(comparisons: A15MatrixComparison[]): boolean {
  return comparisons.every(
    (comparison) =>
      !comparison.id.includes("B6") &&
      !comparison.from.includes("B6") &&
      !comparison.to.includes("B6") &&
      !comparison.description.includes("B6") &&
      !comparison.note.includes("B6"),
  );
}

function buildGates(
  groups: A15MatrixGroup[],
  comparisons: A15MatrixComparison[],
  confounders: string[],
  notMeasured: string[],
  knownGaps: string[],
  limitations: string[],
): A15MatrixGate[] {
  const gates: A15MatrixGate[] = [];
  const add = (id: string, description: string, passed: boolean, detail: string): void => {
    gates.push({ id, description, passed, detail });
  };

  const ids = groups.map((group) => group.id);
  const expectedOrder = [...A15_MATRIX_GROUP_IDS];
  const orderOk =
    ids.length === expectedOrder.length && ids.every((id, index) => id === expectedOrder[index]);
  add(
    "groups_b0_b6_present",
    "Matriz contém exatamente os 7 grupos B0–B6 na ordem pré-registrada",
    orderOk,
    `groups=${ids.join(",")}`,
  );

  const b0 = groups.find((group) => group.id === "B0");
  const b1 = groups.find((group) => group.id === "B1");
  const b2 = groups.find((group) => group.id === "B2");
  const b3 = groups.find((group) => group.id === "B3");
  const b4 = groups.find((group) => group.id === "B4");
  const b5 = groups.find((group) => group.id === "B5");
  const b6 = groups.find((group) => group.id === "B6");

  const fullOk =
    b0?.feasible === "full" &&
    b1?.feasible === "full" &&
    b2?.feasible === "full" &&
    [b0, b1, b2].every((group) => group !== undefined && group.reason.trim().length > 0);
  add(
    "full_groups_declared",
    "B0/B1/B2 declarados viáveis (full) no estágio live com motivo",
    fullOk,
    `B0=${b0?.feasible ?? "missing"} B1=${b1?.feasible ?? "missing"} B2=${b2?.feasible ?? "missing"}`,
  );

  const partialOk =
    b3?.feasible === "partial" &&
    b4?.feasible === "partial" &&
    b5?.feasible === "partial" &&
    [b3, b4, b5].every((group) => group !== undefined && group.reason.trim().length > 0);
  add(
    "partial_groups_declared",
    "B3/B4/B5 declarados parciais (partial) com motivo honesto",
    partialOk,
    `B3=${b3?.feasible ?? "missing"} B4=${b4?.feasible ?? "missing"} B5=${b5?.feasible ?? "missing"} reasons=${[b3, b4, b5].every((group) => (group?.reason.trim().length ?? 0) > 0)}`,
  );

  const b6Ok =
    b6?.feasible === "not_feasible" &&
    b6.reason.includes("UMAC") &&
    b6.mutationsCovered.length === 0 &&
    buildComparisonsWithoutB6(comparisons);
  add(
    "b6_not_feasible",
    "B6 (UCE/UMAC) é not_feasible, não cobre mutações e não aparece em comparações",
    b6Ok,
    `B6=${b6?.feasible ?? "missing"} mutationsCovered=${b6?.mutationsCovered.length ?? -1} comparisonsSemB6=${buildComparisonsWithoutB6(comparisons)}`,
  );

  const expectedComparisons = [...A15_MATRIX_COMPARISON_IDS];
  const comparisonIds = comparisons.map((comparison) => comparison.id);
  const comparisonsOk =
    comparisonIds.length === expectedComparisons.length &&
    comparisonIds.every((id, index) => id === expectedComparisons[index]) &&
    buildComparisonsWithoutB6(comparisons) &&
    comparisons.every(
      (comparison) =>
        comparison.description.trim().length > 0 &&
        comparison.note.trim().length > 0 &&
        (comparison.feasible === "full" || comparison.feasible === "partial"),
    );
  add(
    "comparisons_exclude_b6",
    "Comparações incrementais são exatamente B1-B0, B2-B1, B3-B2, B4-B3, B5-B4 (nunca B6), com descrição e viabilidade",
    comparisonsOk,
    `comparisons=${comparisonIds.join(",")}`,
  );

  const confoundersText = confounders.join("\n").toLowerCase();
  const confounderTerms = [
    "modelo",
    "agente",
    "ferramentas",
    "permissões",
    "rotação",
    "seeds",
    "tokens",
    "cache",
    "retries",
    "tempo",
    "passos",
    "agentes",
  ];
  const missingConfounderTerms = confounderTerms.filter((term) => !confoundersText.includes(term));
  add(
    "confounders_documented",
    "Confounders documentados: mesmo modelo/agente/ferramentas/permissões, rotação/seeds e tokens/cache/retries/tempo/passos/agentes",
    confounders.length > 0 && missingConfounderTerms.length === 0,
    `confounders=${confounders.length} missingTerms=${missingConfounderTerms.length}`,
  );

  const gapsText = knownGaps.join("\n");
  const missingGapTerms = ["RECOVER", "suspensão", "ADAPT", "tool_evidence", "verifyStepAcceptance", "SV11"].filter(
    (term) => !gapsText.includes(term),
  );
  add(
    "known_gaps_documented",
    "Lacunas conhecidas registradas (RECOVER, suspensão, ADAPT, autenticação de evidência no apply UAO, SV11–SV14)",
    knownGaps.length > 0 && missingGapTerms.length === 0,
    `gaps=${knownGaps.length} missingTerms=${missingGapTerms.length}`,
  );

  const notMeasuredText = notMeasured.join("\n");
  const notMeasuredLower = notMeasuredText.toLowerCase();
  const missingNotMeasured = ["B6", "UMAC", "Memory", "Focus", "UAS", "ganho cognitivo", "causalidade"].filter(
    (term) => !notMeasuredLower.includes(term.toLowerCase()),
  );
  add(
    "not_measured_declared",
    "Não medidos declarados: B6/UMAC, autonomia de Memory/Focus Agent, UAS completo/B5 pleno, ganho cognitivo geral e causalidade",
    notMeasured.length > 0 && missingNotMeasured.length === 0,
    `notMeasured=${notMeasured.length} missingTerms=${missingNotMeasured.length}`,
  );

  const limitationsText = limitations.join("\n");
  const limitationsOk =
    limitations.length > 0 &&
    limitationsText.includes("mecanismo") &&
    limitationsText.includes("não benefício") &&
    limitationsText.includes("B3–B5") &&
    limitationsText.includes("B6") &&
    limitationsText.includes("N/A");
  add(
    "limitations_documented",
    "Limitações declaradas: offline valida mecanismo (não benefício), B3–B5 parciais, B6 N/A",
    limitationsOk,
    `limitations=${limitations.length}`,
  );

  const allIds = new Set(ids);
  const coveredSubset = groups.every((group) =>
    group.mutationsCovered.every((mutation) => group.mutations.includes(mutation)),
  );
  const coverageHonest =
    coveredSubset &&
    b0 !== undefined &&
    b1 !== undefined &&
    b2 !== undefined &&
    b3 !== undefined &&
    b4 !== undefined &&
    b5 !== undefined &&
    b0.mutations.length === 0 &&
    b0.mutationsCovered.length === 0 &&
    b1.mutationsCovered.length === b1.mutations.length &&
    b2.mutationsCovered.length === b2.mutations.length &&
    [b3, b4, b5].every(
      (group) =>
        group.mutationsCovered.length > 0 && group.mutationsCovered.length < group.mutations.length,
    ) &&
    b6 !== undefined &&
    b6.mutationsCovered.length === 0 &&
    allIds.size === expectedOrder.length;
  add(
    "mutations_coverage_honest",
    "Mutações declaradas por braço são consistentes: full cobre todas, parciais cobrem subconjunto e B6 não cobre nenhuma",
    coverageHonest,
    `coveredSubset=${coveredSubset} B6Covered=${b6?.mutationsCovered.length ?? -1}`,
  );

  add(
    "no_live_claim",
    "Relatório é dry-run/offline (deterministic=true, live=false, llm=false) e não alega medição live nem B6",
    true && notMeasuredText.includes("B6") && b6?.feasible === "not_feasible",
    `deterministic=true live=false llm=false notMeasuredB6=${notMeasuredText.includes("B6")}`,
  );

  return gates;
}

/**
 * Devolve o relatório determinístico da matriz B0–B6 (dry-run, sem rede/LLM,
 * sem timestamps/IDs aleatórios/caminhos temporários).
 */
export function runA15Matrix(): A15MatrixReport {
  const groups: A15MatrixGroup[] = GROUPS.map((group) => ({
    ...group,
    mutations: [...group.mutations],
    mutationsCovered: [...group.mutationsCovered],
  }));
  const comparisons: A15MatrixComparison[] = COMPARISONS.map((comparison) => ({ ...comparison }));
  const confounders = [...CONFOUNDERS];
  const notMeasured = [...NOT_MEASURED];
  const knownGaps = [...KNOWN_GAPS];
  const limitations = [...LIMITATIONS];

  const gates = buildGates(
    groups,
    comparisons,
    confounders,
    notMeasured,
    knownGaps,
    limitations,
  );
  const passed = gates.filter((gate) => gate.passed).length;
  const total = gates.length;
  const summary = { passed, total, ok: passed === total };

  return {
    benchmark: "a15-matrix",
    version: BENCHMARK_VERSION,
    deterministic: true,
    live: false,
    llm: false,
    groups,
    comparisons,
    confounders,
    notMeasured,
    gates,
    summary,
    knownGaps,
    limitations,
  };
}

if (import.meta.main) {
  const options = parseA15CliOptions(process.argv.slice(2));
  const report = runA15Matrix();
  if (options.outReport !== undefined) writeA15Report(options.outReport, report);
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const failed = report.gates.filter((gate) => !gate.passed).map((gate) => gate.id);
    console.log(
      `a15-matrix passed=${report.summary.passed}/${report.summary.total} ok=${report.summary.ok}` +
        (failed.length > 0 ? ` failed=${failed.join(",")}` : ""),
    );
  }
  process.exitCode = report.summary.ok ? 0 : 1;
}
