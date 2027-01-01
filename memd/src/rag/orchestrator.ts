import type { Config } from "../config.ts";
import type { Store } from "../db.ts";
import { selectWithinBudget } from "./budget.ts";
import { compareRetrievedPriority, fuseChannels, itemTokens, type ChannelResult } from "./fusion.ts";
import { retrieveEpisodic } from "./episodic.ts";
import { retrievePlanning } from "./planning.ts";
import { retrieveProcedural } from "./procedural.ts";
import { routeChannels } from "./router.ts";
import { retrieveSemantic } from "./semantic.ts";
import { retrieveTemporal } from "./temporal.ts";
import { retrieveCode } from "./code.ts";
import { retrieveDocument } from "./document.ts";
import { retrieveGraph } from "./graph.ts";
import { ragFeedbackBoosts } from "./telemetry.ts";
import type { RagChannelName, RagContext, RetrievedItem } from "./types.ts";
import {
  augmentedQueryForPolicy,
  eligibleRetrievalChannels,
  retrievalPolicyForAttention,
  retrievalPolicyItemBoost,
  sanitizeRetrievalPolicy,
  type RetrievalPolicy,
  type RetrievalPolicySummary,
} from "../core/retrieval-policy.ts";

export interface RagRetrievalInput {
  projectID: string;
  projectDir: string;
  query: string;
  stableText?: string;
  head?: string;
  hybrid?: boolean;
  reflexNoteIDs?: string[];
  sessionID?: string | null;
  agent?: string | null;
  intent?: string | null;
  attentionAction?: string | null;
  policy?: RetrievalPolicy;
}

export interface ChannelStats {
  candidates: number;
  selected: number;
  tokens: number;
}

export interface RagRetrievalResult {
  routed: RagChannelName[];
  retrieved: RetrievedItem[];
  selectedByChannel: Partial<Record<RagChannelName, RetrievedItem[]>>;
  selected: RetrievedItem[];
  tokens: number;
  channels: Record<string, ChannelStats>;
  policy: RetrievalPolicy;
  policySummary: RetrievalPolicySummary;
  effectiveQuery: string;
}

const RUNNERS: Partial<Record<RagChannelName, (ctx: RagContext) => RetrievedItem[]>> = {
  semantic: retrieveSemantic,
  procedural: retrieveProcedural,
  planning: retrievePlanning,
  episodic: retrieveEpisodic,
  temporal: retrieveTemporal,
  code: retrieveCode,
  document: retrieveDocument,
  graph: retrieveGraph,
};

export function retrieveMultiRag(store: Store, config: Config, input: RagRetrievalInput): RagRetrievalResult {
  const policy =
    input.policy ??
    retrievalPolicyForAttention(store, config, {
      projectID: input.projectID,
      sessionID: input.sessionID,
      agent: input.agent,
      intent: input.intent,
      attentionAction: input.attentionAction,
    });
  const effectiveQuery = augmentedQueryForPolicy(input.query, policy);
  const policySummary = sanitizeRetrievalPolicy(policy, input.query, effectiveQuery);
  const ctx: RagContext = {
    store,
    config,
    projectID: input.projectID,
    projectDir: input.projectDir,
    query: effectiveQuery,
    stableText: input.stableText,
    head: input.head,
    hybrid: input.hybrid,
    reflexNoteIDs: input.reflexNoteIDs,
    policy,
  };
  const baseRouted = routeChannels(store, config, input.projectID, effectiveQuery);
  const policyChannels = eligibleRetrievalChannels(config, policy.channels);
  const routed = [...new Set<RagChannelName>([...policyChannels, ...baseRouted])];
  const results: ChannelResult[] = [];
  for (const channel of routed) {
    const runner = RUNNERS[channel];
    if (!runner) continue;
    try {
      const items = runner(ctx);
      if (items.length > 0) results.push({ channel, items });
    } catch {
      // a failing channel must not break memory injection
    }
  }
  const retrieved = results.flatMap((result) => result.items);
  const boosts = config.rag?.adaptiveFeedback === false ? {} : ragFeedbackBoosts(store, input.projectID);
  const fused = fuseChannels(results, config, boosts);
  const policyFused =
    policy.intent === "generic"
      ? fused
      : fused
          .map((item) => ({
            ...item,
            score: Number((item.score * retrievalPolicyItemBoost(item, policy)).toFixed(6)),
          }))
          .sort((a, b) => b.score - a.score || compareRetrievedPriority(a, b));
  const budget = selectWithinBudget(policyFused, config);
  const channels: Record<string, ChannelStats> = {};
  for (const channel of routed) {
    channels[channel] = { candidates: 0, selected: 0, tokens: 0 };
  }
  for (const result of results) {
    if (!channels[result.channel]) channels[result.channel] = { candidates: 0, selected: 0, tokens: 0 };
    channels[result.channel]!.candidates = result.items.length;
  }
  for (const item of budget.selected) {
    const stats = channels[item.channel] ?? (channels[item.channel] = { candidates: 0, selected: 0, tokens: 0 });
    stats.selected++;
    stats.tokens += itemTokens(item);
  }
  return {
    routed,
    retrieved,
    selectedByChannel: budget.selectedByChannel,
    selected: budget.selected,
    tokens: budget.tokens,
    channels,
    policy,
    policySummary,
    effectiveQuery,
  };
}
