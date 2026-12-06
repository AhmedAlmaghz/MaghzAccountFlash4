/**
 * usageLog — durable AI usage ledger writer (Phase-3).
 *
 * Until now token usage lived only in memory (`usageMeter`, lost on
 * reload) and the transports discarded provider `usage` entirely — there
 * was no per-company ledger to audit spend or enforce budgets honestly.
 * The engine now appends one row per provider round-trip (fire-and-forget
 * from recordAssistantTurn): reported tokens when present, local estimates
 * otherwise (see estimatedRawUsage). Failures never surface to the chat:
 * metering must never break a conversation.
 *
 * Adapter resolution is lazy + cached (dynamic import like fetchLiveContext
 * in chatEngine) and injectable for tests.
 */

export interface AiUsageLogEntry {
  companyId: string;
  userId: string;
  sessionId?: string | null;
  providerHost?: string | null;
  model?: string | null;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  calls?: number;
  failoverFrom?: string | null;
}

export interface UsageLogAdapter {
  query(sql: string, params: unknown[]): Promise<{ success: boolean; rows?: unknown[]; error?: string }>;
}

let cachedAdapter: UsageLogAdapter | null | undefined;

async function resolveAdapter(): Promise<UsageLogAdapter | null> {
  if (cachedAdapter !== undefined) return cachedAdapter;
  try {
    const { getDbAdapter } = await import('@/core/database/adapters');
    cachedAdapter = (await getDbAdapter()) as unknown as UsageLogAdapter;
  } catch {
    cachedAdapter = null;
  }
  return cachedAdapter;
}

/** Test hook: reset the cached adapter resolution between suites. */
export function resetUsageLogAdapterCache(): void {
  cachedAdapter = undefined;
}

function toInt(v: number | undefined): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/**
 * Append one usage row. Returns false (never throws) when identity is
 * missing, no adapter is available, or the insert fails.
 */
export async function persistUsageLog(
  entry: AiUsageLogEntry,
  adapterOverride?: UsageLogAdapter,
): Promise<boolean> {
  if (!entry.companyId || !entry.userId) return false;
  try {
    const adapter = adapterOverride ?? (await resolveAdapter());
    if (!adapter) return false;
    const prompt = toInt(entry.promptTokens);
    const completion = toInt(entry.completionTokens);
    const total = toInt(entry.totalTokens) || prompt + completion;
    const res = await adapter.query(
      `INSERT INTO ai_usage_log
         (company_id, user_id, session_id, provider_host, model, prompt_tokens, completion_tokens, total_tokens, calls, failover_from)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, $10)`,
      [
        entry.companyId,
        entry.userId,
        entry.sessionId || null,
        entry.providerHost || null,
        entry.model || null,
        prompt,
        completion,
        total,
        Math.max(1, Math.floor(entry.calls ?? 1)),
        entry.failoverFrom || null,
      ],
    );
    return res.success === true;
  } catch {
    return false;
  }
}
