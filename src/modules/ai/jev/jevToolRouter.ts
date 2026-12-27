/**
 * JEV Tool Router — probabilistic intent routing via System One Choice.
 *
 * Replaces/augments the keyword `toolRouter.ts` (256→48) with a calibrated
 * Choice over 13 intent buckets. Each user turn:
 *   1. Ask JEV: "ما نية المستخدم الرئيسية؟" → choice + probabilities + confidence
 *   2. Select every domain whose probability > THRESHOLD (multi-intent: "فاتورة مشتريات")
 *   3. Confidence-gated: high → route silently, medium → ask one clarifying line, low → fallback to legacy router
 *
 * Feature flag: ai.jev_router_enabled (requires ai.jev_enabled + apiKey).
 * Fallback: legacy routeToolsForCycle() on any JEV failure — never blocks chat.
 */

import type { LlmMessage } from '../types';
import { getVisibleTools } from '../tools/registry';
import { getJevConfig } from './jevConfig';
import { jevSystemOne } from './jevClient';
import { routeToolsForCycle as legacyRouteToolsForCycle, MAX_ADVERTISED_TOOLS, type RoutedTools } from '../engine/toolRouter';
import { jevUsageFromResult, type JevReportedUsage } from './jevMetrics';
import { stripSystemContext } from '../engine/llmParts';

// ─── Intent taxonomy — 13 buckets covering every domain ────────────────────

export const JEV_INTENT_CRITERIA = {
  sales: 'Sales invoice creation/query, customers, quotations, sales returns, accounts receivable, customer collections',
  purchases: 'Purchase invoice, suppliers, purchase orders, purchase returns, payables, paying suppliers',
  inventory: 'Stock/inventory, products/items, warehouses, stock counts, transfers, adjustments, pack units',
  hr: 'Employees, payroll runs, salaries, attendance, leaves, departments, allowances, end of service',
  crm: 'Leads, opportunities, sales pipeline, CRM tasks/activities, follow-ups, qualification',
  manufacturing: 'Manufacturing, production, work orders, BOM bill of materials, production cost',
  pos: 'Point of sale terminal, cashier, open/close shift, POS receipt, Z-report',
  settings: 'App settings, UI theme, branches, cash boxes, cost centers, global units, document numbering',
  accounting: 'Journal entries, chart of accounts, ledgers, trial balance, P&L, receipt/payment vouchers, expenses',
  tax: 'Tax country, VAT return, tax periods, FX revaluation, fixed assets, depreciation, year-end close',
  reports: 'Reports, summaries, comparisons, rankings, KPIs, financial or business analysis',
  analytics: 'Ad-hoc analytics explorer, group-by queries on views, saved analytics queries',
  navigation: 'Navigate to a page or open an app screen',
  smalltalk: 'Greeting, thanks, small talk, general help without an ERP action',
  other: 'None of the above or genuinely unclear intent',
} as const;

export type JevIntent = keyof typeof JEV_INTENT_CRITERIA;

// Domain → tool name prefixes (mirrors DOMAIN_GROUPS in toolRouter.ts).
// Search unification: `search.*` are NEVER advertised by intent — discovery
// goes through `ai.resolve_entities` / `jev.search_all`. Individual search
// tools stay reachable via adaptive expansion (called → added next cycle).
const INTENT_TO_PREFIXES: Record<JevIntent, readonly string[]> = {
  sales: ['sales.', 'jev.rank_customers_churn'],
  purchases: ['purchases.'],
  inventory: ['inventory.', 'jev.score_stock'],
  hr: ['hr.', 'read.attendance_summary', 'read.employee_payroll_history', 'read.end_of_service'],
  crm: ['crm.', 'manufacturing.check_bom_availability', 'jev.score_lead'],
  manufacturing: ['manufacturing.'],
  pos: ['pos.'],
  settings: ['settings.'],
  accounting: ['accounting.'],
  tax: ['tax.', 'accounting.'], // tax intent routes accounting close/depreciation too
  reports: ['sales.', 'purchases.', 'inventory.', 'hr.', 'crm.', 'manufacturing.', 'accounting.', 'reports.', 'read.', 'diagnose.', 'jev.'],
  analytics: ['analytics.'],
  navigation: ['app.'],
  smalltalk: [],
  other: [],
};

const ALWAYS_ON = [
  'app.list_pages', 'app.navigate',
  // Tool discovery — mirrors toolRouter.ts (see its comment).
  'app.find_tools',
  'core.get_company_info',
  'ai.batch_status', 'ai.classify_document', 'ai.enqueue_batch', 'ai.preview_batch',
  // Long-list draft protocol — mirrors toolRouter.ts ALWAYS_ON_TOOLS.
  'ai.plan_batch', 'ai.append_batch', 'ai.commit_batch',
  'ai.resume_batch', 'ai.clear_queue',
  'ai.remember_fact', 'ai.recall_facts', 'ai.forget_fact',
  // Utility lookups the write rules depend on (never entity discovery).
  'search.cash_boxes', 'search.product_units', 'search.units', 'search.accounts',
  // Unified resolution is the ONLY always-on discovery path (mirrors
  // toolRouter.ts). Individual search.* stay reachable via adaptive expansion.
  'jev.search_all',
  'ai.resolve_entities',
] as const;

const PROB_THRESHOLD = 0.22; // multi-intent: "فاتورة مشتريات" → sales 0.48 + purchases 0.51
const HIGH_CONFIDENCE = 0.85;
const LOW_CONFIDENCE = 0.50;

export interface JevRouteResult extends RoutedTools {
  /** JEV intent that drove the routing (or 'fallback'). */
  intent: JevIntent | 'fallback';
  /** Full probability distribution from JEV (null when fallback). */
  probabilities: Record<string, number> | null;
  /** Confidence of the winning intent. */
  confidence: number;
  /** Whether JEV was consulted (false = disabled / no key / timeout). */
  jevUsed: boolean;
  /** True when this result came from the per-send cache (no new JEV call). */
  cached?: boolean;
  /** Provider-reported usage of the routing call (Phase-2); absent on fallback. */
  usage?: JevReportedUsage;
}

/**
 * Raw intent answer, decoupled from tool selection (Phase-42). The unified
 * JEV preamble asks the routing Choice together with the guard/post
 * questions in ONE call and hands this answer to `jevRouteToolsForCycle`
 * as a prefetched answer — selection, tiering, capping and caching all
 * stay here, applied against the CURRENT history/visibility at route time.
 */
export interface JevRouteAnswer {
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
  usage?: JevReportedUsage;
}

/**
 * Per-send router cache: iterations 2..N of one send() share the same user
 * text, so re-asking JEV every loop turn burns ~150ms × 9 for an identical
 * answer. Key = normalized user text + sorted adaptive extras (expansion
 * invalidates naturally). TTL 60s, capped — a new user message misses.
 */
const ROUTE_CACHE_TTL_MS = 60_000;
const ROUTE_CACHE_MAX = 50;
const routeCache = new Map<string, { at: number; result: JevRouteResult }>();

/** Cheap stable fingerprint of the visible tool set (permission changes bust the cache). */
function visibleToolsSignature(): string {
  const names = getVisibleTools().map((t) => t.name).join(',');
  let hash = 5381;
  for (let i = 0; i < names.length; i++) {
    hash = ((hash * 33) ^ names.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

function routeCacheKey(companyId: string, userText: string, extraToolNames: ReadonlySet<string>): string {
  const norm = userText.trim().replace(/\s+/g, ' ').slice(0, 2000);
  const extras = [...extraToolNames].sort().join(',');
  // Phase-42 re-keying: company + visible-tool signature join the text.
  // The old text-only key could serve one company's/user's routed tool
  // definitions to another when the same words were sent there.
  return `${companyId}‖${norm}‖${extras}‖${visibleToolsSignature()}`;
}

function getCachedRoute(key: string): JevRouteResult | null {
  const entry = routeCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > ROUTE_CACHE_TTL_MS) {
    routeCache.delete(key);
    return null;
  }
  return { ...entry.result, cached: true };
}

function setCachedRoute(key: string, result: JevRouteResult): void {
  if (routeCache.size >= ROUTE_CACHE_MAX) {
    const oldest = routeCache.keys().next().value;
    if (oldest !== undefined) routeCache.delete(oldest);
  }
  routeCache.set(key, { at: Date.now(), result: { ...result, cached: false } });
}

export function clearRouterCache(): void {
  routeCache.clear();
}

function recentUserText(messages: LlmMessage[], lookback = 2): string {
  const texts: string[] = [];
  for (let i = messages.length - 1; i >= 0 && texts.length < lookback; i--) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    const c = m.content;
    const raw = typeof c === 'string' ? c
      : Array.isArray(c) ? c.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map((p) => p.text).join(' ') : '';
    const clean = stripSystemContext(raw);
    if (clean) texts.push(clean);
  }
  return texts.join(' ').slice(0, 2000);
}

function recentCalledToolNames(messages: LlmMessage[], lookback = 6): string[] {
  const out: string[] = [];
  for (let i = messages.length - 1; i >= 0 && out.length < lookback; i--) {
    const m = messages[i];
    if (m.role !== 'assistant') continue;
    const calls = (m as { tool_calls?: Array<{ function?: { name?: string }; name?: string }> }).tool_calls;
    if (!Array.isArray(calls)) continue;
    for (const tc of calls) {
      const name = typeof tc?.function?.name === 'string' && tc.function.name ? tc.function.name : typeof tc?.name === 'string' ? tc.name : '';
      if (name && !out.includes(name)) out.push(name);
    }
  }
  return out;
}

/**
 * JEV-powered routing. Falls back to legacy keyword router on any failure.
 * With `prefetchedAnswer` (Phase-42 unified preamble) the network call and
 * config gate are skipped — selection/caching below is unchanged.
 */
export async function jevRouteToolsForCycle(
  companyId: string,
  messages: LlmMessage[],
  extraToolNames: ReadonlySet<string> = new Set(),
  prefetchedAnswer?: JevRouteAnswer | null,
): Promise<JevRouteResult> {
  const userText = recentUserText(messages, 2);
  if (!userText.trim()) {
    const legacy = legacyRouteToolsForCycle(messages, extraToolNames);
    return { ...legacy, intent: 'fallback', probabilities: null, confidence: 0, jevUsed: false };
  }

  // Phase-42: a prefetched answer (from the unified preamble) already
  // passed this company's feature gate moments ago — skip the config
  // read, the cache lookup and the second network call entirely, and
  // run selection against the CURRENT messages/visibility below.
  const cacheKey = routeCacheKey(companyId, userText, extraToolNames);
  let answer: { choice: string; confidence: number; probabilities: Record<string, number> };
  let usage: JevReportedUsage | undefined;

  if (prefetchedAnswer) {
    answer = {
      choice: prefetchedAnswer.choice,
      confidence: prefetchedAnswer.confidence ?? 0,
      probabilities: prefetchedAnswer.probabilities ?? {},
    };
    usage = prefetchedAnswer.usage;
  } else {
    const config = await getJevConfig(companyId).catch(() => null);
    const jevEnabled = !!config?.enabled && !!config.apiKey && !!config.routerEnabled;

    if (!jevEnabled) {
      const legacy = legacyRouteToolsForCycle(messages, extraToolNames);
      return { ...legacy, intent: 'fallback', probabilities: null, confidence: 0, jevUsed: false };
    }

    // Per-send cache hit → zero-cost reuse (adaptive extras are part of the key).
    const cached = getCachedRoute(cacheKey);
    if (cached) return cached;

    const result = await jevSystemOne(
      companyId,
      {
        state: { userText },
        questions: {
          intent: {
            type: 'choice',
            instructions: 'Classify the user\'s main intent in this message (any language: Arabic, English, French, Spanish…). Pick the closest category key.',
            criteria: JEV_INTENT_CRITERIA as unknown as Record<string, string>,
          },
        },
      },
      { timeoutMs: 1800, label: 'jev-router' },
    );

    if (!result || !result.answers?.intent) {
      const legacy = legacyRouteToolsForCycle(messages, extraToolNames);
      const out: JevRouteResult = { ...legacy, intent: 'fallback', probabilities: null, confidence: 0, jevUsed: false };
      setCachedRoute(cacheKey, out);
      return out;
    }

    answer = result.answers.intent as { choice: string; confidence: number; probabilities: Record<string, number> };
    usage = jevUsageFromResult(result, { userText });
  }

  const winner = answer.choice as JevIntent;
  const confidence = answer.confidence ?? 0;
  const probs = answer.probabilities ?? {};

  // Low confidence → fall back to legacy router (don't guess intent)
  if (confidence < LOW_CONFIDENCE) {
    const legacy = legacyRouteToolsForCycle(messages, extraToolNames);
    const out: JevRouteResult = { ...legacy, intent: winner, probabilities: probs, confidence, jevUsed: true, usage };
    setCachedRoute(cacheKey, out);
    return out;
  }

  // Build routed set from probabilities > threshold (multi-intent)
  const visible = getVisibleTools();
  const visibleByName = new Map(visible.map((t) => [t.name, t]));
  const selected = new Set<string>();

  for (const name of ALWAYS_ON) if (visibleByName.has(name)) selected.add(name);

  // Winner always routed (even if prob just under threshold due to spread)
  const intentsToRoute = new Set<JevIntent>();
  intentsToRoute.add(winner);
  for (const [intent, prob] of Object.entries(probs)) {
    if ((prob as number) >= PROB_THRESHOLD && intent in INTENT_TO_PREFIXES) {
      intentsToRoute.add(intent as JevIntent);
    }
  }

  for (const intent of intentsToRoute) {
    const prefixes = INTENT_TO_PREFIXES[intent];
    if (!prefixes || prefixes.length === 0) continue;
    for (const t of visible) {
      if (prefixes.some((p) => t.name.startsWith(p) || t.name === p)) selected.add(t.name);
    }
  }

  // Workflow continuity (C1) — keep domains of recently called tools
  for (const called of recentCalledToolNames(messages, 6)) {
    if (visibleByName.has(called)) selected.add(called);
    for (const [intent, prefixes] of Object.entries(INTENT_TO_PREFIXES)) {
      if (intentsToRoute.has(intent as JevIntent)) continue;
      if (!prefixes.some((p) => called.startsWith(p))) continue;
      // Don't drag the expensive 'reports' mega-group via continuity
      if (intent === 'reports') continue;
      intentsToRoute.add(intent as JevIntent);
      for (const t of visible) {
        if (prefixes.some((p) => t.name.startsWith(p) || t.name === p)) selected.add(t.name);
      }
    }
  }

  for (const name of extraToolNames) if (visibleByName.has(name)) selected.add(name);

  // Relevance-ordered slicing — tier 0 ALWAYS_ON, tier 1 matched, tier 2 adaptive
  const inAlwaysOn = (name: string): boolean => (ALWAYS_ON as readonly string[]).includes(name);
  const inMatched = (name: string): boolean => {
    for (const intent of intentsToRoute) {
      const prefs = INTENT_TO_PREFIXES[intent];
      if (prefs?.some((p) => name.startsWith(p) || name === p)) return true;
    }
    return false;
  };
  const tierOf = (name: string): number => {
    if (inAlwaysOn(name)) return 0;
    if (inMatched(name)) return 1;
    return 2;
  };

  // Phase-2 round-robin parity with engine/toolRouter: tier-1 position is
  // counted PER INTENT DOMAIN (declaration order), not one shared 'matched'
  // bucket — the shared bucket silently reintroduced the registry-order
  // slicing bug (first domains eat the cap) that toolRouter fixed long ago.
  const domainTierOf = (name: string): number => {
    const entries = Object.entries(INTENT_TO_PREFIXES);
    for (let i = 0; i < entries.length; i++) {
      const [intent, prefixes] = entries[i];
      if (!intentsToRoute.has(intent as JevIntent)) continue;
      if (prefixes.some((p) => name.startsWith(p) || name === p)) return i;
    }
    return -1;
  };
  const posInTier = new Map<string, number>();
  {
    const counters = new Map<string, number>();
    for (const t of visible) {
      if (!selected.has(t.name)) continue;
      const tier = tierOf(t.name);
      const key = tier === 0 ? 'core' : tier === 1 ? `d${domainTierOf(t.name)}` : 'adaptive';
      const n = counters.get(key) ?? 0;
      counters.set(key, n + 1);
      posInTier.set(t.name, n);
    }
  }

  const ordered = visible
    .filter((t) => selected.has(t.name))
    .map((t, idx) => ({ t, tier: tierOf(t.name), pos: posInTier.get(t.name) ?? idx, idx }))
    .sort((a, b) => a.tier - b.tier || (a.tier === 1 ? a.pos - b.pos || a.idx - b.idx : a.idx - b.idx))
    .map((x) => x.t);

  const capped = ordered.length > MAX_ADVERTISED_TOOLS ? ordered.slice(0, MAX_ADVERTISED_TOOLS) : ordered;
  const dropped = ordered.length - capped.length;

  const out: JevRouteResult = {
    tools: capped,
    dropped,
    routedByIntent: intentsToRoute.size > 0,
    intent: winner,
    probabilities: probs,
    confidence,
    jevUsed: true,
    usage,
  };
  setCachedRoute(cacheKey, out);
  return out;
}

/** Whether JEV routing is active for this company (for metrics/UI). */
export function isJevRouterActive(config: { enabled: boolean; routerEnabled: boolean; apiKey: string | null } | null): boolean {
  return !!config?.enabled && !!config.routerEnabled && !!config?.apiKey;
}

export { HIGH_CONFIDENCE, LOW_CONFIDENCE, PROB_THRESHOLD };
