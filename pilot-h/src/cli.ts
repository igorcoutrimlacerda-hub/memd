#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  appendHistory,
  applyProposal,
  createInitialState,
  loadState,
  propose,
  resumeFromCheckpoint,
  saveStateAtomic,
} from "./state.ts";
import { renderTemplateBundle } from "./templates.ts";
import type { Criterion, OfficialState } from "./types.ts";
import type { UaoValidationIssue } from "./uao.ts";
import { validateUao } from "./uao.ts";

export interface CliIo {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdin?: string;
}

const GATE_BOTH = "DIGITAR PAPEL E PROBLEMA POR FAVOR";
const MISSING_ROLE = "Informe o PAPEL (role).";
const MISSING_PROBLEM = "Informe o PROBLEMA (problem).";

const HELP_TEXT = `Uso: bun run pilot-h/src/cli.ts <comando> [opções]

Comandos:
  new [--role <texto>] [--problem <texto>] [--agent-id <id>] [--mission-id <id>] [--criteria <json>]
      Cria o estado oficial inicial. Exige papel e problema.
  status [--json]
      Mostra o estado oficial atual (somente leitura).
  resume [--json]
      Retoma a missão a partir do checkpoint sem reiniciar nem escrever.
  render [--json]
      Renderiza os 4 blocos de template do estado atual.
  propose --file <caminho|-> [--json]
      Armazena um envelope UAO como proposta (não altera o estado oficial).
  apply <proposalId> [--next-b-description <txt>] [--next-b-expected <txt>] [--next-b-verify <txt>] [--json]
      Aplica uma proposta armazenada ao estado oficial.
  halt --file <caminho|-> [--json]
      Aplica um envelope UAO com control.recommendation = "HALT".
  help
      Mostra esta ajuda.

Opções globais:
  --data-dir <dir>   Diretório de dados (ou env PILOT_H_DATA; padrão ./.pilot-h)
  --json             Saída legível por máquina
  --help             Mostra esta ajuda
`;

type FlagValues = Record<string, string | undefined>;

function formatIssues(errors: UaoValidationIssue[]): string {
  if (errors.length === 0) return "";
  return errors
    .map((issue) => {
      const rule = issue.rule !== undefined ? ` (${issue.rule})` : "";
      const path = issue.path !== undefined ? ` ${issue.path}` : "";
      return `- [${issue.code}]${rule}${path} ${issue.message}`;
    })
    .join("\n");
}

function parseFlags(
  args: string[],
  valueFlags: readonly string[],
): { ok: true; positionals: string[]; values: FlagValues } | { ok: false; error: string } {
  const positionals: string[] = [];
  const values: FlagValues = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (valueFlags.includes(arg)) {
      const value = args[i + 1];
      if (value === undefined) return { ok: false, error: `valor ausente para ${arg}` };
      values[arg] = value;
      i++;
      continue;
    }
    const eq = arg.indexOf("=");
    if (arg.startsWith("--") && eq > 0) {
      const name = arg.slice(0, eq);
      if (valueFlags.includes(name)) {
        values[name] = arg.slice(eq + 1);
        continue;
      }
      return { ok: false, error: `flag desconhecida: ${name}` };
    }
    if (arg.startsWith("-") && arg !== "-") {
      return { ok: false, error: `flag desconhecida: ${arg}` };
    }
    positionals.push(arg);
  }
  return { ok: true, positionals, values };
}

function parseCriteria(raw: string): { ok: true; criteria: Criterion[] } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "criteria inválido: JSON malformado" };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, error: "criteria inválido: deve ser um array JSON de critérios" };
  }
  const criteria: Criterion[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const rawItem: unknown = parsed[i];
    if (typeof rawItem !== "object" || rawItem === null || Array.isArray(rawItem)) {
      return { ok: false, error: `criteria inválido: item ${i} deve ser objeto` };
    }
    const item = rawItem as Record<string, unknown>;
    if (typeof item.id !== "string" || item.id.trim().length === 0) {
      return { ok: false, error: `criteria inválido: item ${i} exige id string não vazia` };
    }
    if (typeof item.condition !== "string" || item.condition.trim().length === 0) {
      return { ok: false, error: `criteria inválido: item ${i} exige condition string não vazia` };
    }
    const mandatory = item.mandatory === undefined ? true : item.mandatory;
    if (typeof mandatory !== "boolean") {
      return { ok: false, error: `criteria inválido: item ${i} mandatory deve ser booleano` };
    }
    const status = item.status === undefined ? "OPEN" : item.status;
    if (typeof status !== "string" || !["OPEN", "PASS", "BLOCKED", "FAIL"].includes(status)) {
      return { ok: false, error: `criteria inválido: item ${i} status inválido: ${String(status)}` };
    }
    const evidenceRefs = item.evidenceRefs === undefined ? [] : item.evidenceRefs;
    if (!Array.isArray(evidenceRefs) || !evidenceRefs.every((ref) => typeof ref === "string")) {
      return { ok: false, error: `criteria inválido: item ${i} evidenceRefs deve ser array de strings` };
    }
    criteria.push({
      id: item.id,
      condition: item.condition,
      mandatory,
      status: status as Criterion["status"],
      evidenceRefs: [...(evidenceRefs as string[])],
    });
  }
  return { ok: true, criteria };
}

function criteriaLines(state: OfficialState): string[] {
  if (state.criteria.length === 0) return ["- (nenhum critério definido)"];
  return state.criteria.map((criterion) => {
    const refs =
      criterion.evidenceRefs.length > 0 ? ` (evidências: ${criterion.evidenceRefs.join(", ")})` : "";
    const mandatory = criterion.mandatory ? "mandatory" : "optional";
    return `- ${criterion.id} [${criterion.status}] (${mandatory}): ${criterion.condition}${refs}`;
  });
}

function checklistLines(state: OfficialState): string[] {
  if (state.checklist.length === 0) return ["- (nenhum item)"];
  return state.checklist.map((item) => `- [${item.status}] ${item.id}: ${item.description}`);
}

function listOrNone(items: string[] | undefined): string {
  if (!items || items.length === 0) return "(nenhum)";
  return items.join(", ");
}

function nextBLines(state: OfficialState): string[] {
  const nextB = state.nextB;
  if (nextB === null) return ["nextB: (nenhuma próxima operação declarada)"];
  return [
    "nextB:",
    `  description: ${nextB.description}`,
    `  expectedResult: ${nextB.expectedResult}`,
    `  verificationMethod: ${nextB.verificationMethod}`,
  ];
}

function statusText(state: OfficialState): string {
  return [
    `Missão: ${state.missionId} (agente: ${state.agentId})`,
    `Papel (role): ${state.role}`,
    `Problema (problem): ${state.problem}`,
    `Fase (phase): ${state.phase}`,
    `stateVersion: ${state.stateVersion}`,
    `Foco atual (focus.current): ${state.focus.current.length > 0 ? state.focus.current : "(nenhum)"}`,
    "Critérios:",
    ...criteriaLines(state),
    "Checklist:",
    ...checklistLines(state),
    `Evidências: ${state.evidence.length}`,
    `Pending: ${listOrNone(state.pending)}`,
    `Blockers: ${listOrNone(state.blockers)}`,
    ...nextBLines(state),
    `Último resultado (lastResult): ${state.lastResult ?? "(nenhum)"}`,
    `Desfecho de parada (haltOutcome): ${state.haltOutcome ?? "(nenhum)"}`,
  ].join("\n");
}

function statusJson(state: OfficialState): Record<string, unknown> {
  return {
    ok: true,
    missionId: state.missionId,
    agentId: state.agentId,
    role: state.role,
    problem: state.problem,
    phase: state.phase,
    stateVersion: state.stateVersion,
    focus: state.focus,
    criteria: state.criteria,
    checklist: state.checklist,
    evidenceCount: state.evidence.length,
    evidence: state.evidence,
    pending: state.pending,
    blockers: state.blockers ?? [],
    nextB: state.nextB,
    lastResult: state.lastResult,
    haltOutcome: state.haltOutcome ?? null,
  };
}

function resumeText(state: OfficialState): string {
  return [
    "Checkpoint retomado — a tarefa continua a partir deste ponto (sem reiniciar).",
    `missionId: ${state.missionId}`,
    `stateVersion: ${state.stateVersion}`,
    `role: ${state.role}`,
    `problem: ${state.problem}`,
    `phase: ${state.phase}`,
    `focus.current: ${state.focus.current.length > 0 ? state.focus.current : "(nenhum)"}`,
    "criteria:",
    ...criteriaLines(state),
    `pending: ${listOrNone(state.pending)}`,
    ...nextBLines(state),
    `lastResult: ${state.lastResult ?? "(nenhum)"}`,
    `haltOutcome: ${state.haltOutcome ?? "(nenhum)"}`,
  ].join("\n");
}

function resumeJson(state: OfficialState): Record<string, unknown> {
  return {
    ok: true,
    missionId: state.missionId,
    agentId: state.agentId,
    stateVersion: state.stateVersion,
    role: state.role,
    problem: state.problem,
    phase: state.phase,
    focus: state.focus,
    criteria: state.criteria,
    pending: state.pending,
    blockers: state.blockers ?? [],
    nextB: state.nextB,
    lastResult: state.lastResult,
    haltOutcome: state.haltOutcome ?? null,
  };
}

function validateHaltControl(envelope: unknown): string | null {
  if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) {
    return "envelope deve ser objeto JSON";
  }
  const control = (envelope as Record<string, unknown>).control;
  if (typeof control !== "object" || control === null || Array.isArray(control)) {
    return "halt exige control.recommendation === \"HALT\"";
  }
  if ((control as Record<string, unknown>).recommendation !== "HALT") {
    return "halt exige control.recommendation === \"HALT\"";
  }
  return null;
}

export function runCli(argv: string[], io: CliIo = {}): number {
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();
  const out = io.stdout ?? ((text: string) => process.stdout.write(text));
  const err = io.stderr ?? ((text: string) => process.stderr.write(text));

  const write = (text: string): void => out(text.endsWith("\n") ? text : `${text}\n`);
  const writeErr = (text: string): void => err(text.endsWith("\n") ? text : `${text}\n`);
  const writeJson = (value: unknown): void => write(JSON.stringify(value, null, 2));
  const usage = (message: string): number => {
    writeErr(`Erro: ${message}`);
    return 2;
  };

  let dataDirFlag: string | undefined;
  let json = false;
  let help = false;
  let jsonRequested = false;
  const rest: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--data-dir") {
      const value = argv[i + 1];
      if (value === undefined || value.length === 0) return usage("valor ausente para --data-dir");
      dataDirFlag = value;
      i++;
    } else if (arg.startsWith("--data-dir=")) {
      const value = arg.slice("--data-dir=".length);
      if (value.length === 0) return usage("valor ausente para --data-dir");
      dataDirFlag = value;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else {
      rest.push(arg);
    }
  }

  if (help || rest[0] === "help") {
    write(HELP_TEXT);
    return 0;
  }

  const command = rest[0];
  if (command === undefined) {
    return usage(`comando obrigatório. Use --help para ver os comandos.`);
  }
  const args = rest.slice(1);

  const dataDirSource = dataDirFlag ?? (env.PILOT_H_DATA !== undefined && env.PILOT_H_DATA.length > 0 ? env.PILOT_H_DATA : undefined);
  const dataDir = resolve(cwd, dataDirSource ?? ".pilot-h");

  try {
    switch (command) {
      case "new": {
        const flagNames = ["--role", "--problem", "--agent-id", "--mission-id", "--criteria"] as const;
        const parsed = parseFlags(args, flagNames);
        if (!parsed.ok) return usage(parsed.error);
        if (parsed.positionals.length > 0) return usage(`argumento inesperado: ${parsed.positionals[0]}`);
        const { values } = parsed;
        const roleRaw = values["--role"];
        const problemRaw = values["--problem"];
        const hasRole = typeof roleRaw === "string" && roleRaw.trim().length > 0;
        const hasProblem = typeof problemRaw === "string" && problemRaw.trim().length > 0;

        if (!hasRole && !hasProblem) {
          write(GATE_BOTH);
          return 2;
        }
        if (!hasRole) {
          write(MISSING_ROLE);
          return 2;
        }
        if (!hasProblem) {
          write(MISSING_PROBLEM);
          return 2;
        }

        let criteria: Criterion[] | undefined;
        const criteriaRaw = values["--criteria"];
        if (criteriaRaw !== undefined) {
          const parsedCriteria = parseCriteria(criteriaRaw);
          if (!parsedCriteria.ok) return usage(parsedCriteria.error);
          criteria = parsedCriteria.criteria;
        }

        let existing: OfficialState | null;
        try {
          existing = loadState(dataDir);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (json) writeJson({ ok: false, error: "state_invalid", message });
          else write(`Erro: ${message}`);
          return 1;
        }
        if (existing !== null) {
          const lines = [
            "Estado oficial já existe neste diretório de dados; não será sobrescrito nem reiniciado.",
            `missionId: ${existing.missionId}`,
            `stateVersion: ${existing.stateVersion}`,
            `role: ${existing.role}`,
            `problem: ${existing.problem}`,
            "Use `resume` para continuar do checkpoint.",
          ].join("\n");
          if (json) {
            writeJson({
              ok: false,
              error: "state_exists",
              created: false,
              missionId: existing.missionId,
              stateVersion: existing.stateVersion,
              role: existing.role,
              problem: existing.problem,
              message: "Estado oficial já existe; use resume para continuar.",
            });
          } else {
            write(lines);
          }
          return 1;
        }

        const state = createInitialState({
          role: roleRaw as string,
          problem: problemRaw as string,
          agentId: values["--agent-id"],
          missionId: values["--mission-id"],
          criteria,
        });
        saveStateAtomic(dataDir, state);
        appendHistory(dataDir, {
          type: "task.created",
          missionId: state.missionId,
          stateVersion: state.stateVersion,
        });

        if (json) {
          writeJson({
            ok: true,
            created: true,
            missionId: state.missionId,
            agentId: state.agentId,
            stateVersion: state.stateVersion,
            role: state.role,
            problem: state.problem,
            criteria: state.criteria,
          });
        } else {
          write(
            [
              "Missão criada.",
              `missionId: ${state.missionId}`,
              `agentId: ${state.agentId}`,
              `stateVersion: ${state.stateVersion}`,
              `role: ${state.role}`,
              `problem: ${state.problem}`,
              "criteria:",
              ...criteriaLines(state),
            ].join("\n"),
          );
        }
        return 0;
      }

      case "status": {
        const parsed = parseFlags(args, []);
        if (!parsed.ok) return usage(parsed.error);
        if (parsed.positionals.length > 0) return usage(`argumento inesperado: ${parsed.positionals[0]}`);

        let state: OfficialState | null;
        try {
          state = loadState(dataDir);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (json) writeJson({ ok: false, error: "state_invalid", message });
          else write(`Erro: ${message}`);
          return 1;
        }
        if (state === null) {
          if (json) writeJson({ ok: false, error: "state_missing", message: "estado oficial ausente" });
          else write("Estado oficial ausente: nenhum checkpoint encontrado. Crie um com `new`.");
          return 1;
        }
        if (json) writeJson(statusJson(state));
        else write(statusText(state));
        return 0;
      }

      case "resume": {
        const parsed = parseFlags(args, []);
        if (!parsed.ok) return usage(parsed.error);
        if (parsed.positionals.length > 0) return usage(`argumento inesperado: ${parsed.positionals[0]}`);

        const result = resumeFromCheckpoint(dataDir);
        if (!result.ok || result.state === undefined) {
          const message = result.error ?? "estado oficial ausente: não há checkpoint para retomar";
          if (json) writeJson({ ok: false, error: "resume_failed", message });
          else write(`Não foi possível retomar: ${message}`);
          return 1;
        }
        if (json) writeJson(resumeJson(result.state));
        else write(resumeText(result.state));
        return 0;
      }

      case "render": {
        const parsed = parseFlags(args, []);
        if (!parsed.ok) return usage(parsed.error);
        if (parsed.positionals.length > 0) return usage(`argumento inesperado: ${parsed.positionals[0]}`);

        let state: OfficialState | null;
        try {
          state = loadState(dataDir);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (json) writeJson({ ok: false, error: "state_invalid", message });
          else write(`Erro: ${message}`);
          return 1;
        }
        if (state === null) {
          if (json) writeJson({ ok: false, error: "state_missing", message: "estado oficial ausente" });
          else write("Estado oficial ausente: nenhum checkpoint encontrado. Crie um com `new`.");
          return 1;
        }
        const bundle = renderTemplateBundle(state);
        if (json) {
          writeJson(bundle);
        } else {
          write(
            [
              "## SYSTEM CANONICAL",
              bundle.systemCanonical,
              "## SYSTEM DYNAMIC",
              bundle.systemDynamic,
              "## STARTER CANONICAL",
              bundle.starterCanonical,
              "## STARTER DYNAMIC",
              bundle.starterDynamic,
            ].join("\n"),
          );
        }
        return 0;
      }

      case "propose": {
        const parsed = parseFlags(args, ["--file"]);
        if (!parsed.ok) return usage(parsed.error);
        if (parsed.positionals.length > 0) return usage(`argumento inesperado: ${parsed.positionals[0]}`);
        const file = parsed.values["--file"];
        if (file === undefined) return usage("propose exige --file <caminho|->");

        let rawText: string;
        try {
          if (file === "-") {
            rawText = io.stdin !== undefined ? io.stdin : readFileSync(0, "utf8");
          } else {
            const filePath = resolve(cwd, file);
            if (!existsSync(filePath)) return usage(`arquivo não encontrado: ${file}`);
            rawText = readFileSync(filePath, "utf8");
          }
        } catch (error) {
          return usage(`não foi possível ler ${file}: ${error instanceof Error ? error.message : String(error)}`);
        }

        let envelope: unknown;
        try {
          envelope = JSON.parse(rawText);
        } catch {
          return usage("JSON inválido: não foi possível interpretar o envelope");
        }

        let state: OfficialState | null;
        try {
          state = loadState(dataDir);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (json) writeJson({ ok: false, error: "state_invalid", message });
          else write(`Erro: ${message}`);
          return 1;
        }
        if (state === null) {
          if (json) writeJson({ ok: false, error: "state_missing", message: "não é possível propor: estado oficial ausente" });
          else write("Não é possível propor: estado oficial ausente. Crie um com `new`.");
          return 1;
        }

        const record = propose(dataDir, envelope);
        if (json) {
          writeJson({
            ok: true,
            proposalId: record.proposalId,
            path: record.path,
            valid: record.validation.ok,
            errors: record.validation.errors,
            not_checked: record.validation.not_checked,
            stateAltered: false,
          });
        } else {
          const lines = [
            "Proposta armazenada.",
            `proposalId: ${record.proposalId}`,
            `path: ${record.path}`,
            `valid: ${record.validation.ok}`,
          ];
          if (!record.validation.ok) {
            lines.push("errors:", formatIssues(record.validation.errors));
            lines.push("Atenção: proposta inválida — o estado oficial NÃO foi alterado (apply irá rejeitá-la).");
          } else {
            lines.push("O estado oficial ainda não foi alterado; use `apply` para aplicar.");
          }
          write(lines.join("\n"));
        }
        return 0;
      }

      case "apply": {
        const nextBFlags = [
          "--next-b-description",
          "--next-b-expected",
          "--next-b-verify",
        ] as const;
        const parsed = parseFlags(args, nextBFlags);
        if (!parsed.ok) return usage(parsed.error);
        const proposalId = parsed.positionals[0];
        if (proposalId === undefined) return usage("apply exige <proposalId>");
        if (parsed.positionals.length > 1) return usage(`argumento inesperado: ${parsed.positionals[1]}`);

        const description = parsed.values["--next-b-description"];
        const expected = parsed.values["--next-b-expected"];
        const verify = parsed.values["--next-b-verify"];
        const anyNextB = description !== undefined || expected !== undefined || verify !== undefined;
        if (anyNextB && (description === undefined || expected === undefined || verify === undefined)) {
          return usage(
            "nextB exige --next-b-description, --next-b-expected e --next-b-verify juntos",
          );
        }

        let previousStateVersion: number | null = null;
        try {
          const existing = loadState(dataDir);
          previousStateVersion = existing === null ? null : existing.stateVersion;
        } catch {
          previousStateVersion = null;
        }

        const opts =
          anyNextB
            ? {
                nextB: {
                  description: description as string,
                  expectedResult: expected as string,
                  verificationMethod: verify as string,
                },
              }
            : {};

        let result;
        try {
          result = applyProposal(dataDir, proposalId, opts);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (json) writeJson({ ok: false, proposalId, error: "apply_error", message });
          else write(`Erro: ${message}`);
          return 1;
        }

        if (result.ok) {
          const before = previousStateVersion !== null ? previousStateVersion : Math.max(result.stateVersion - 1, 0);
          if (json) {
            writeJson({
              ok: true,
              applied: true,
              proposalId,
              previousStateVersion: before,
              stateVersion: result.stateVersion,
              phase: result.state?.phase,
              state: result.state,
            });
          } else {
            write(
              [
                "APLICADO",
                `proposalId: ${proposalId}`,
                `stateVersion: ${before} -> ${result.stateVersion}`,
                `phase: ${result.state?.phase ?? "(desconhecida)"}`,
              ].join("\n"),
            );
          }
          return 0;
        }

        if (json) {
          writeJson({
            ok: false,
            applied: false,
            proposalId,
            previousStateVersion,
            stateVersion: result.stateVersion,
            errors: result.errors,
            stateAltered: false,
          });
        } else {
          const lines = [
            "REJEITADO",
            `proposalId: ${proposalId}`,
            `stateVersion: ${result.stateVersion}`,
            "errors:",
            formatIssues(result.errors) || "- (sem detalhes)",
            "O estado oficial não foi alterado.",
          ];
          write(lines.join("\n"));
        }
        return 1;
      }

      case "halt": {
        const parsed = parseFlags(args, ["--file"]);
        if (!parsed.ok) return usage(parsed.error);
        if (parsed.positionals.length > 0) return usage(`argumento inesperado: ${parsed.positionals[0]}`);
        const file = parsed.values["--file"];
        if (file === undefined) return usage("halt exige --file <caminho|->");

        let rawText: string;
        try {
          if (file === "-") {
            rawText = io.stdin !== undefined ? io.stdin : readFileSync(0, "utf8");
          } else {
            const filePath = resolve(cwd, file);
            if (!existsSync(filePath)) return usage(`arquivo não encontrado: ${file}`);
            rawText = readFileSync(filePath, "utf8");
          }
        } catch (error) {
          return usage(`não foi possível ler ${file}: ${error instanceof Error ? error.message : String(error)}`);
        }

        let envelope: unknown;
        try {
          envelope = JSON.parse(rawText);
        } catch {
          return usage("JSON inválido: não foi possível interpretar o envelope");
        }

        const controlProblem = validateHaltControl(envelope);
        if (controlProblem !== null) return usage(controlProblem);

        let state: OfficialState | null;
        try {
          state = loadState(dataDir);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (json) writeJson({ ok: false, error: "state_invalid", message });
          else write(`Erro: ${message}`);
          return 1;
        }
        if (state === null) {
          if (json) writeJson({ ok: false, error: "state_missing", message: "estado oficial ausente" });
          else write("Não é possível aplicar HALT: estado oficial ausente. Crie um com `new`.");
          return 1;
        }

        const validation = validateUao(envelope, state);
        if (!validation.ok) {
          // Preserva a experiência como proposta inválida, sem alterar o estado oficial.
          let proposalId: string | undefined;
          let path: string | undefined;
          try {
            const record = propose(dataDir, envelope);
            proposalId = record.proposalId;
            path = record.path;
          } catch {
            // armazenamento opcional; falha não muda o veredito
          }
          if (json) {
            writeJson({
              ok: false,
              applied: false,
              proposalId,
              path,
              valid: false,
              errors: validation.errors,
              not_checked: validation.not_checked,
              stateAltered: false,
            });
          } else {
            const lines = [
              "REJEITADO",
              ...(proposalId !== undefined ? [`proposalId (proposta inválida armazenada): ${proposalId}`] : []),
              "errors:",
              formatIssues(validation.errors),
              "O estado oficial não foi alterado.",
            ];
            write(lines.join("\n"));
          }
          return 1;
        }

        let proposalId: string;
        try {
          const record = propose(dataDir, envelope);
          proposalId = record.proposalId;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (json) writeJson({ ok: false, applied: false, error: "propose_error", message });
          else write(`Erro: ${message}`);
          return 1;
        }

        const result = applyProposal(dataDir, proposalId);
        if (!result.ok) {
          if (json) {
            writeJson({
              ok: false,
              applied: false,
              proposalId,
              stateVersion: result.stateVersion,
              errors: result.errors,
              stateAltered: false,
            });
          } else {
            write(
              [
                "REJEITADO",
                `proposalId: ${proposalId}`,
                `stateVersion: ${result.stateVersion}`,
                "errors:",
                formatIssues(result.errors),
                "O estado oficial não foi alterado.",
              ].join("\n"),
            );
          }
          return 1;
        }

        const before = state.stateVersion;
        if (json) {
          writeJson({
            ok: true,
            applied: true,
            proposalId,
            outcome: result.state?.haltOutcome ?? null,
            phase: result.state?.phase,
            previousStateVersion: before,
            stateVersion: result.stateVersion,
            state: result.state,
          });
        } else {
          write(
            [
              "APLICADO (HALT)",
              `proposalId: ${proposalId}`,
              `outcome: ${result.state?.haltOutcome ?? "(nenhum)"}`,
              `phase: ${result.state?.phase ?? "(desconhecida)"}`,
              `stateVersion: ${before} -> ${result.stateVersion}`,
            ].join("\n"),
          );
        }
        return 0;
      }

      default:
        return usage(`comando desconhecido: ${command}. Use --help para ver os comandos.`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json) writeJson({ ok: false, error: "cli_error", message });
    else writeErr(`Erro: ${message}`);
    return 1;
  }
}

if (import.meta.main) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Erro: ${message}\n`);
    process.exitCode = 1;
  }
}
