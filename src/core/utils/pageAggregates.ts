/**
 * Page-level numeric aggregates over EVERY row matching the active filters —
 * not just the page in hand. The list cards at the top of a page read these;
 * the totals row under the table reads the visible page rows instead.
 *
 * Kept in its own dependency-free leaf module so SQL readers (pagedRpc.ts and
 * the module api.ts files) and their tests can import it without pulling in
 * the pagination helpers that some test suites mock.
 *
 * Keys are stable, snake_case names (e.g. `total_amount`, `draft_count`).
 * Both backends emit them under an `agg_` prefix (SQL columns in the count
 * query / typed RPC) so the extraction is uniform.
 */
export type PageAggregates = Record<string, number>;

/**
 * Collect `agg_*` numeric columns from a result row (count query / typed RPC
 * first row) into a PageAggregates map keyed without the prefix.
 */
export function readPageAggregates(row?: Record<string, unknown> | null): PageAggregates {
  const out: PageAggregates = {};
  if (!row) return out;
  for (const [key, value] of Object.entries(row)) {
    if (!key.startsWith('agg_')) continue;
    const n = Number(value ?? 0);
    out[key.slice(4)] = Number.isFinite(n) ? n : 0;
  }
  return out;
}

/** True when the reader actually emitted aggregates (not merely an empty map). */
export function hasAggregates(aggregates?: PageAggregates | null): aggregates is PageAggregates {
  return !!aggregates && Object.keys(aggregates).length > 0;
}
