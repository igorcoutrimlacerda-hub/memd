import type { Config } from "../config.ts";
import type { ProjectRow, Store } from "../db.ts";
import { isExcluded } from "./projects.ts";
import { isExternalProcessingAllowed } from "./privacy.ts";

export type EligibilityReason =
  | "projeto_inexistente"
  | "projeto_excluido"
  | "processamento_externo_restringido";

export interface ProjectEligibility {
  projectID: string;
  exists: boolean;
  excluded: boolean;
  restricted: boolean;
  /** Processamento automático (local ou externo) permitido. */
  autoProcessingAllowed: boolean;
  /** Chamadas externas/auxiliares (LLM, embeddings semânticos) permitidas. */
  externalAllowed: boolean;
  reason?: EligibilityReason;
}

export type ProjectRefLike = string | { id?: string | null; directory?: string | null } | null | undefined;

function refID(ref: ProjectRefLike): string {
  if (typeof ref === "string") return ref.trim();
  if (ref && typeof ref === "object" && typeof ref.id === "string") return ref.id.trim();
  return "";
}

/**
 * Regra única de elegibilidade de projeto:
 * - excluído/ausente → nenhum processamento automático (nem local nem externo);
 * - restrito (privacy global ou restrictedProjects) → processamento local permitido,
 *   chamadas externas/auxiliares bloqueadas.
 * Nunca apaga dados.
 */
export function projectEligibility(store: Store, projectIDOrRef: ProjectRefLike, config?: Config): ProjectEligibility {
  const projectID = refID(projectIDOrRef);
  const project = projectID
    ? store.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", [projectID])
    : undefined;
  const exists = Boolean(project);
  const directory =
    project?.directory ??
    (projectIDOrRef && typeof projectIDOrRef === "object" && typeof projectIDOrRef.directory === "string"
      ? projectIDOrRef.directory
      : "");
  const excluded =
    !exists ||
    project?.excluded === 1 ||
    Boolean(config && directory && isExcluded(directory, config.exclude));
  const restricted = Boolean(config && !isExternalProcessingAllowed(config, projectID));
  const autoProcessingAllowed = !excluded;
  const externalAllowed = autoProcessingAllowed && !restricted;
  const reason: EligibilityReason | undefined = !exists
    ? "projeto_inexistente"
    : excluded
      ? "projeto_excluido"
      : restricted
        ? "processamento_externo_restringido"
        : undefined;
  return {
    projectID,
    exists,
    excluded,
    restricted,
    autoProcessingAllowed,
    externalAllowed,
    ...(reason ? { reason } : {}),
  };
}

export function isProjectExcluded(store: Store, projectIDOrRef: ProjectRefLike, config?: Config): boolean {
  return projectEligibility(store, projectIDOrRef, config).excluded;
}

export function canAutoProcess(store: Store, projectIDOrRef: ProjectRefLike, config?: Config): boolean {
  return projectEligibility(store, projectIDOrRef, config).autoProcessingAllowed;
}

export function canCallExternal(store: Store, projectIDOrRef: ProjectRefLike, config?: Config): boolean {
  return projectEligibility(store, projectIDOrRef, config).externalAllowed;
}
