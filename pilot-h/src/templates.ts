import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Criterion, EvidenceItem, OfficialState } from "./types.ts";

export interface TemplateBundle {
  systemCanonical: string;
  systemDynamic: string;
  starterCanonical: string;
  starterDynamic: string;
}

export interface RenderOptions {
  executionMode?: string;
  operatingLanguage?: string;
}

const TEMPLATES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../templates");

const PLACEHOLDER_PATTERN = /\{\{([A-Za-z0-9_]+)\}\}/g;

const NONE = "(nenhum)";
const NONE_NEXT_B = "(nenhuma próxima operação declarada)";
const NONE_KNOWLEDGE = "(nenhum conhecimento recuperado)";

/**
 * Neutraliza sequências de abertura/fechamento de placeholder em qualquer valor
 * interpolado. Laço até estabilizar para tratar sobreposições como "{{{".
 */
function neutralizeBraces(value: string): string {
  let out = value;
  while (out.includes("{{") || out.includes("}}")) {
    out = out.replaceAll("{{", "{ {").replaceAll("}}", "} }");
  }
  return out;
}

/**
 * Neutraliza conteúdo não confiável destinado à cerca de conhecimento:
 * - sequências {{ / }} (para não parecerem placeholders);
 * - delimitadores reais da cerca (para não fechá-la nem duplicá-la);
 * - quebras de linha (para manter cada item em uma única linha).
 */
function neutralizeUntrusted(value: string): string {
  return neutralizeBraces(value)
    .replace(/BEGIN UNTRUSTED KNOWLEDGE DATA/gi, "BEGIN-UNTRUSTED-KNOWLEDGE-DATA (neutralized)")
    .replace(/END UNTRUSTED KNOWLEDGE DATA/gi, "END-UNTRUSTED-KNOWLEDGE-DATA (neutralized)")
    .replace(/\r?\n/g, " ");
}

function loadTemplate(filename: string): string {
  return readFileSync(resolve(TEMPLATES_DIR, filename), "utf8");
}

/**
 * Renderiza um template substituindo placeholders {{NOME}}.
 * - Todo placeholder presente no template deve ter valor fornecido.
 * - Variáveis fornecidas e não usadas no template são erro.
 * - Valores são neutralizados para não injetar novos placeholders/estrutura.
 * - Placeholders malformados/remanescentes no template são erro.
 */
export function renderTemplate(template: string, variables: Record<string, string>): string {
  const used = new Set<string>();
  const rendered = template.replace(PLACEHOLDER_PATTERN, (_match, name: string) => {
    used.add(name);
    if (!Object.prototype.hasOwnProperty.call(variables, name)) {
      throw new Error(`placeholder obrigatório ausente: {{${name}}}`);
    }
    const value = variables[name];
    if (typeof value !== "string") {
      throw new Error(`valor inválido para placeholder: {{${name}}}`);
    }
    return neutralizeBraces(value);
  });

  for (const key of Object.keys(variables)) {
    if (!used.has(key)) {
      throw new Error(`variável desconhecida: ${key}`);
    }
  }

  if (rendered.includes("{{") || rendered.includes("}}")) {
    throw new Error("template inválido: placeholder malformado ou remanescente");
  }

  return rendered;
}

function renderCriteria(criteria: Criterion[]): string {
  if (criteria.length === 0) return "(nenhum critério definido)";
  return criteria
    .map((c) => `- ${c.id} [${c.mandatory ? "mandatory" : "optional"}]: ${c.condition}`)
    .join("\n");
}

function renderChecklist(state: OfficialState): string {
  if (state.checklist.length === 0) return NONE;
  return state.checklist.map((item) => `- [${item.status}] ${item.id}: ${item.description}`).join("\n");
}

function renderList(items: string[] | undefined): string {
  if (!items || items.length === 0) return NONE;
  return items.map((item) => `- ${item}`).join("\n");
}

function renderEvidence(items: EvidenceItem[]): string {
  if (items.length === 0) return NONE;
  return items
    .map((e) => {
      const scope = e.scope ? ` — scope: ${e.scope}` : "";
      const limitations = e.limitations && e.limitations.length > 0 ? ` — limitations: ${e.limitations.join("; ")}` : "";
      return `- [${e.id}] (${e.epistemic}) ${e.kind} — ${e.claim} — source: ${e.source}${scope}${limitations}`;
    })
    .join("\n");
}

function renderUntrustedKnowledge(state: OfficialState): string {
  if (state.knowledge.length === 0) return NONE_KNOWLEDGE;
  return state.knowledge
    .map((k) => {
      const ref = neutralizeUntrusted(k.ref);
      const epistemic = neutralizeUntrusted(k.epistemic);
      const statement = neutralizeUntrusted(k.statement);
      const origin = neutralizeUntrusted(k.origin);
      return `- [${ref}] (${epistemic}) ${statement} — origin: ${origin}`;
    })
    .join("\n");
}

function renderBlockers(state: OfficialState): string {
  const lines: string[] = [];
  for (const p of state.pending) {
    lines.push(`- pending: ${p}`);
  }
  for (const c of state.criteria) {
    if (c.status === "BLOCKED" || c.status === "FAIL") {
      lines.push(`- criterion ${c.id} [${c.status}]: ${c.condition}`);
    }
  }
  return lines.length > 0 ? lines.join("\n") : NONE;
}

const EXECUTE_PROTOCOL =
  "Execute the current cognitive operation using the canonical identity, authorized mission, " +
  "current operating configuration and validated dynamic focus. Return the result strictly as the " +
  "UAO v1.0 envelope with sections: header, operation_outcome (MATCH|PARTIAL|FAILURE|BLOCKED), " +
  "result, evidence, verification, state_proposal, memory_candidates, focus_proposal, requests, " +
  "control (CONTINUE|REQUEST_*|WAIT|HALT). Never declare success while any mandatory criterion " +
  "remains pending or unverified; submit state, memory and focus changes only as proposals.";

export function renderSystemCanonical(state: OfficialState): string {
  return renderTemplate(loadTemplate("system_canonical.md"), {
    AGENT_ID: state.agentId,
    MISSION_ID: state.missionId,
    ROLE: state.role,
    PROBLEM: state.problem,
  });
}

export function renderSystemDynamic(state: OfficialState, opts: RenderOptions = {}): string {
  return renderTemplate(loadTemplate("system_dynamic.md"), {
    STATE_VERSION: String(state.stateVersion),
    PHASE: state.phase,
    EXECUTION_MODE: opts.executionMode ?? "STEPWISE",
    OPERATING_LANGUAGE: opts.operatingLanguage ?? "Português",
  });
}

export function renderStarterCanonical(state: OfficialState): string {
  return renderTemplate(loadTemplate("starter_canonical.md"), {
    MISSION_ID: state.missionId,
    TASK_ID: state.missionId,
    ROLE: state.role,
    PROBLEM: state.problem,
    CRITERIA: renderCriteria(state.criteria),
  });
}

export function renderStarterDynamic(state: OfficialState, _opts: RenderOptions = {}): string {
  const nextB = state.nextB;
  const facts = state.evidence.filter((e) => e.epistemic === "FACT" || e.epistemic === "DERIVED");
  const hypotheses = state.evidence.filter((e) => e.epistemic === "HYPOTHESIS" || e.epistemic === "ASSUMED");
  const unknowns = state.evidence.filter((e) => e.epistemic === "UNKNOWN");

  return renderTemplate(loadTemplate("starter_dynamic.md"), {
    AGENT_ID: state.agentId,
    MISSION_ID: state.missionId,
    STATE_VERSION: String(state.stateVersion),
    FOCUS_VERSION: String(state.stateVersion),
    PHASE: state.phase,
    LAST_RESULT: state.lastResult ?? NONE,
    PENDING: renderList(state.pending),
    FOCUS_CURRENT: state.focus.current.length > 0 ? state.focus.current : "(nenhum foco declarado)",
    FOCUS_RATIONALE:
      state.focus.rationale && state.focus.rationale.length > 0 ? state.focus.rationale : "(não informada)",
    FOCUS_DEFERRED: renderList(state.focus.deferred),
    CHECKLIST: renderChecklist(state),
    ALTERNATIVES: "(nenhuma alternativa registrada)",
    UNTRUSTED_KNOWLEDGE: renderUntrustedKnowledge(state),
    KNOWN_FACTS: renderEvidence(facts),
    HYPOTHESES: renderEvidence(hypotheses),
    UNKNOWNS: renderEvidence(unknowns),
    BLOCKERS: renderBlockers(state),
    NEXT_B_DESCRIPTION: nextB ? nextB.description : NONE_NEXT_B,
    EXPECTED_RESULT: nextB ? nextB.expectedResult : NONE_NEXT_B,
    VERIFICATION_METHOD: nextB ? nextB.verificationMethod : NONE_NEXT_B,
    EXECUTE_PROTOCOL,
  });
}

export function renderTemplateBundle(state: OfficialState, opts: RenderOptions = {}): TemplateBundle {
  return {
    systemCanonical: renderSystemCanonical(state),
    systemDynamic: renderSystemDynamic(state, opts),
    starterCanonical: renderStarterCanonical(state),
    starterDynamic: renderStarterDynamic(state, opts),
  };
}
