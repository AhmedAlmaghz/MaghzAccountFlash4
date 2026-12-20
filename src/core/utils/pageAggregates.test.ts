import { describe, it, expect } from 'vitest';
import { readPageAggregates, hasAggregates } from './pageAggregates';
import { paginatedResult } from './pagination';
import { splitPagedRpcRows } from './pagedRpc';

describe('readPageAggregates', () => {
  it('collects agg_ columns and strips the prefix', () => {
    const agg = readPageAggregates({
      total: 40,
      has_row: true,
      id: 'x',
      agg_total_amount: 1250.5,
      agg_draft_count: 3,
    });
    expect(agg).toEqual({ total_amount: 1250.5, draft_count: 3 });
  });

  it('coerces numeric strings and nulls (pg numeric columns arrive as text)', () => {
    expect(readPageAggregates({ agg_total_balance: '1575.5000', agg_credit_total: null })).toEqual({
      total_balance: 1575.5,
      credit_total: 0,
    });
  });

  it('ignores non-agg columns and missing rows', () => {
    expect(readPageAggregates({ total: 9, total_count: 9 })).toEqual({});
    expect(readPageAggregates(undefined)).toEqual({});
    expect(readPageAggregates(null)).toEqual({});
  });
});

describe('hasAggregates', () => {
  it('is false for absent or empty maps, true otherwise', () => {
    expect(hasAggregates(undefined)).toBe(false);
    expect(hasAggregates(null)).toBe(false);
    expect(hasAggregates({})).toBe(false);
    expect(hasAggregates({ total_amount: 0 })).toBe(true);
  });
});

describe('paginatedResult carries aggregates', () => {
  it('keeps aggregates when provided', () => {
    const res = paginatedResult([{ id: 'a' }], 51, 2, 25, { total_amount: 900, draft_count: 4 });
    expect(res.totalPages).toBe(3);
    expect(res.aggregates).toEqual({ total_amount: 900, draft_count: 4 });
  });

  it('omits aggregates when the reader did not emit any', () => {
    const res = paginatedResult([], 0, 1, 25);
    expect('aggregates' in res).toBe(false);
  });
});

describe('splitPagedRpcRows reads aggregates from the count row', () => {
  it('drops the has_row=false sentinel but still returns the aggregates', () => {
    const out = splitPagedRpcRows([
      {
        total_count: 60,
        has_row: false,
        id: null,
        agg_total_amount: '4200.00',
        agg_draft_count: 5,
      },
    ]);
    expect(out.rows).toEqual([]);
    expect(out.total).toBe(60);
    expect(out.aggregates).toEqual({ total_amount: 4200, draft_count: 5 });
  });

  it('returns only real rows plus the same counts on a populated page', () => {
    const out = splitPagedRpcRows([
      { total_count: 2, has_row: true, id: 'a', agg_active_count: 2, agg_total_balance: 150 },
      { total_count: 2, has_row: true, id: 'b', agg_active_count: 2, agg_total_balance: 150 },
    ]);
    expect(out.rows).toHaveLength(2);
    expect(out.total).toBe(2);
    expect(out.aggregates).toEqual({ active_count: 2, total_balance: 150 });
  });

  it('handles an empty result without inventing aggregates', () => {
    expect(splitPagedRpcRows(undefined)).toEqual({ rows: [], total: 0, aggregates: {} });
  });
});
