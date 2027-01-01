import type { MemdClient } from "./client.ts";
import { DEFAULT_WRITER_AGENTS } from "./config.ts";
import type { ProjectRef } from "./identity.ts";

export interface SessionLite {
  id?: string;
  parentID?: string;
  title?: string;
  agent?: string;
  location?: { directory?: string };
}

export interface Deps {
  ensure(): Promise<MemdClient | undefined>;
  sessionInfo(sessionID: string): Promise<SessionLite | undefined>;
  projectOf(session: SessionLite): ProjectRef | undefined;
  /** Allow-list de agentes com escrita operacional (omitida → ['software-engineer']). */
  writerAgents?: readonly string[];
}

/** Allow-list efetiva de escritores (default preserva comportamento histórico). */
export function writerAgentsOf(deps?: { writerAgents?: readonly string[] }): readonly string[] {
  const list = Array.isArray(deps?.writerAgents) ? deps.writerAgents : [];
  const valid = list.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  return valid.length > 0 ? valid : DEFAULT_WRITER_AGENTS;
}

/** Sessão primária (sem parentID) de agente presente na allow-list pode escrever. */
export function isWriterSession(
  session: { parentID?: string; agent?: string } | undefined,
  writerAgents?: readonly string[],
): boolean {
  if (!session || session.parentID) return false;
  if (typeof session.agent !== "string" || !session.agent) return false;
  const allowed = Array.isArray(writerAgents) && writerAgents.length > 0 ? writerAgents : DEFAULT_WRITER_AGENTS;
  return allowed.includes(session.agent);
}

export async function projectForSession(deps: Deps, sessionID: string): Promise<ProjectRef | undefined> {
  const session = await deps.sessionInfo(sessionID);
  return session ? deps.projectOf(session) : undefined;
}
