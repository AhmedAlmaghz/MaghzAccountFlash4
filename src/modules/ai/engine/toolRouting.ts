/**
 * toolRouting — per-cycle tool advertisement routing (Phase-15
 * extraction from chatEngine.routeCycleToolsAsync +
 * ensurePlannedToolAdvertised).
 *
 * Tries the JEV router first (outer 8s deadline — this was the ONLY
 * preamble await with no guard; a wedged getJevConfig DB read delayed
 * the first provider byte forever), records honest routing metrics
 * (measured latency; uncached token estimate derived from the actual
 * routed text — the last user turn), and falls back to the legacy
 * keyword router on any miss/failure. Either way,
 * `ensurePlannedToolAdvertised` guarantees the planner's deterministic
 * write tool is advertised this cycle.
 *
 * Engine coupling arrives via deps and is re-read at the same points
 * the original read `this.*` (planned tool + advertised set are
 * sampled fresh for the fallback call and for the guarantee, exactly
 * as field access did). The JEV/keyword routers, registry reads, and
 * metric recorders are imported directly (mockable).
 */
import { jevRouteToolsForCycle, type JevRouteAnswer } from '../jev/jevToolRouter';
import { routeToolsForCycle } from './toolRouter';
import { recordJevMetric, recordJevRoute, estimateJevCost } from '../jev/jevMetrics';
import { estimateTokensFromText } from './usageMeter';
import { llmTextOf } from './llmParts';
import { deadlineOr } from './deadline';
import { getVisibleTools, toLlmTools } from '../tools/registry';
import { MAX_ADVERTISED_TOOLS } from './toolRouter';
import type { LlmMessage, LlmTool } from '../types';

/**
 * A1 outer bound for the per-cycle JEV tool router. The sync keyword
 * fallback costs ~0ms, so 8s is generous: any healthy JEV answer
 * (cached ~0ms, network ~0.15-2.5s) lands far below it; only a wedged
 * DB read hits the ceiling, and then the fallback serves instantly.
 * (Moved here from chatEngine with the extraction; routing was its
 * only consumer.)
 */
const ROUTER_DEADLINE_MS = 8_000;

export interface ToolRoutingDeps {
  companyId: string;
  /** Fresh read at every use (post-await reads see the current history). */
  getHistory: () => LlmMessage[];
  getPlannedWriteTool: () => string | null;
  /** Engine-owned live set; passed through or union-copied per call. */
  extraAdvertisedTools: () => ReadonlySet<string>;
  touchProgress: () => void;
  /**
   * Phase-42: single-use routing answer from this send's unified JEV
   * preamble (already charged to the 'preamble' metric). Consumed by
   * the FIRST routing call of the send; null/absent = legacy behavior.
   */
  consumePreambleRoute?: () => JevRouteAnswer | null;
}

/**
 * Guarantee the planner's write tool is advertised: if it is missing,
 * its literal REPLACES the last advertised tool (keeping the advertised
 * count bounded), or is appended when the list is empty. No-op when
 * there is no planned tool, it is already present, or it is not
 * visible to the user.
 */
export function ensurePlannedToolAdvertised(
  llmTools: LlmTool[],
  plannedWriteTool: string | null,
): LlmTool[] {
  if (!plannedWriteTool || llmTools.some((t) => t.function.name === plannedWriteTool)) {
    return llmTools;
  }
  const def = getVisibleTools().find((t) => t.name === plannedWriteTool);
  if (!def) return llmTools;
  const [lit] = toLlmTools([def]);
  if (llmTools.length === 0) return lit ? [lit] : llmTools;
  return lit ? [...llmTools.slice(0, -1), lit] : llmTools;
}

export async function routeCycleTools(deps: ToolRoutingDeps): Promise<LlmTool[]> {
  const start = Date.now();
  deps.touchProgress();
  let jevIntent: string | null = null;
  let jevConfidence: number | undefined;
  // Sampled fresh at each router invocation, mirroring field reads.
  const advertisedSet = (): ReadonlySet<string> => {
    const planned = deps.getPlannedWriteTool();
    return planned
      ? new Set([...deps.extraAdvertisedTools(), planned])
      : deps.extraAdvertisedTools();
  };
  try {
    const prefetchedRoute = deps.consumePreambleRoute?.() ?? null;
    const jevRouted = await deadlineOr(
      jevRouteToolsForCycle(deps.companyId, deps.getHistory(), advertisedSet(), prefetchedRoute),
      ROUTER_DEADLINE_MS,
      null,
      'jev-router',
    );
    if (jevRouted && jevRouted.jevUsed) {
      jevIntent = String(jevRouted.intent);
      jevConfidence = jevRouted.confidence;
      const latencyMs = Date.now() - start;
      // Cached hits cost zero tokens — record honestly (no phantom
      // cost); uncached estimates derive from the actual routed text.
      const lastUserMsg = [...deps.getHistory()].reverse().find((m) => m.role === 'user');
      // Phase-2: provider-reported usage wins; cached hits stay honestly
      // zero. Phase-42 prefetched answers were already charged once to
      // the 'preamble' metric — zero here so the same call never bills
      // twice.
      const fromPreamble = prefetchedRoute !== null;
      const reported = jevRouted.cached || fromPreamble ? undefined : jevRouted.usage;
      const estTokens = jevRouted.cached || fromPreamble
        ? 0
        : reported?.inputTokens ?? estimateTokensFromText(lastUserMsg ? llmTextOf(lastUserMsg.content) : '');
      recordJevMetric({
        at: Date.now(),
        label: fromPreamble ? 'router-preamble' : jevRouted.cached ? 'router-cached' : 'router',
        latencyMs,
        inputTokens: estTokens,
        outputTokens: jevRouted.cached || fromPreamble ? 0 : (reported?.outputTokens ?? 0),
        costUsd: jevRouted.cached || fromPreamble ? 0 : (reported?.costUsd ?? estimateJevCost(estTokens)),
        confidence: jevConfidence,
        intent: jevIntent,
        jevUsed: true,
      });
      if (jevIntent) recordJevRoute(jevIntent, jevConfidence ?? 0, latencyMs);
      if (jevRouted.dropped > 0) {
        console.warn(
          `[ai][jev] router dropped ${jevRouted.dropped} tools ` +
          `(intent=${jevRouted.intent} conf=${jevRouted.confidence.toFixed(2)}); advertised=${jevRouted.tools.length}`,
        );
      }
      // Hybrid merge (never let a 13-bucket probabilistic classifier amputate
      // keyword-matched domain tools): union keyword-routed core+relevance set
      // with JEV's extra routed tools, capped at MAX_ADVERTISED_TOOLS via the
      // planned-tool guarantee. Keyword core/adaptive tools rank first; JEV
      // fills additional domain coverage.
      const keywordRouted = routeToolsForCycle(deps.getHistory(), advertisedSet());
      const seenNames = new Set(keywordRouted.tools.map((t) => t.name));
      const mergedTools = [...keywordRouted.tools];
      for (const jt of jevRouted.tools) {
        if (!seenNames.has(jt.name) && mergedTools.length < MAX_ADVERTISED_TOOLS) {
          seenNames.add(jt.name);
          mergedTools.push(jt);
        }
      }
      return ensurePlannedToolAdvertised(toLlmTools(mergedTools), deps.getPlannedWriteTool());
    }
  } catch (e) {
    console.warn('[ai][jev] router failed, falling back to keyword router', e);
  }
  // Fallback — legacy keyword router (always succeeds)
  const routed = routeToolsForCycle(deps.getHistory(), advertisedSet());
  const latencyMs = Date.now() - start;
  recordJevMetric({
    at: Date.now(),
    label: 'router-fallback',
    latencyMs,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    jevUsed: false,
  });
  if (routed.dropped > 0) {
    console.warn(
      `[ai] tool-router (fallback) dropped ${routed.dropped} tools this cycle ` +
      `(routedByIntent=${routed.routedByIntent}); advertised=${routed.tools.length}`,
    );
  }
  return ensurePlannedToolAdvertised(toLlmTools(routed.tools), deps.getPlannedWriteTool());
}
