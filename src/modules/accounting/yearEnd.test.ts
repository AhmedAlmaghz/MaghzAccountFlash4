import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(),
  // The adapter module also exports isElectronPg (transport selection).
  // These tests drive the adapter fallback, so it answers false.
  isElectronPg: vi.fn(() => false),
}));

import { getDbAdapter, isElectronPg } from '@/core/database/adapters';
import {
  getFiscalYearBounds,
  assertAccountingPeriodOpen,
  openAccountingPeriod,
  previewFiscalClose,
  closeFiscalYear,
  generateSubPeriods,
  closeAccountingPeriod,
  reopenAccountingPeriod,
  reopenAccountingPeriodById,
  getFiscalCloseChecklist,
} from './yearEnd';

// Real zod validation runs here (not mocked) — Zod 4 strict UUIDs need a
// version (1-8) and variant (8/9/a/b) nibble, so no all-zeros UUID.
const COMPANY_ID = '11111111-2222-4333-8444-555555555555';

type Row = Record<string, unknown>;
type Impl = (sql: string, params: unknown[]) => Promise<{ success: boolean; rows?: Row[]; error?: string }>;

function mockDb(impl: Impl) {
  const tx: Array<{ sql: string; params?: unknown[] }> = [];
  const adapter = {
    query: vi.fn(impl),
    transaction: vi.fn(async (queries: Array<{ sql: string; params?: unknown[] }>) => {
      for (const q of queries) {
        const r = await impl(q.sql, q.params || []);
        if (!r.success) return { success: false, error: r.error };
        tx.push(q);
      }
      return { success: true, results: [] };
    }),
  };
  vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
  return { adapter, tx };
}

describe('getFiscalYearBounds', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('defaults to the calendar year when the company has no fiscal start', async () => {
    mockDb(async () => ({ success: true, rows: [] }));
    const b = await getFiscalYearBounds(COMPANY_ID, 2025);
    expect(b).toEqual({ year: 2025, startDate: '2025-01-01', endDate: '2025-12-31' });
  });

  it('honors a mid-year fiscal start (April year)', async () => {
    mockDb(async (sql) => {
      if (sql.includes('FROM companies')) return { success: true, rows: [{ fiscal_year_start: '2024-04-01' }] };
      return { success: true, rows: [] };
    });
    const b = await getFiscalYearBounds(COMPANY_ID, 2025);
    expect(b).toEqual({ year: 2025, startDate: '2025-04-01', endDate: '2026-03-31' });
  });
});

describe('assertAccountingPeriodOpen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('is open when no period covers the date (legacy data posts freely)', async () => {
    mockDb(async () => ({ success: true, rows: [] }));
    expect(await assertAccountingPeriodOpen(COMPANY_ID, '2025-06-01')).toEqual({ open: true });
  });

  it('refuses dates inside a closed period', async () => {
    mockDb(async () => ({
      success: true,
      rows: [{ id: 'p1', company_id: COMPANY_ID, year: 2024, start_date: '2024-01-01', end_date: '2024-12-31', status: 'closed', closed_at: '2025-01-05' }],
    }));
    const res = await assertAccountingPeriodOpen(COMPANY_ID, '2024-06-01');
    expect(res.open).toBe(false);
    if (!res.open) expect(res.period.year).toBe(2024);
  });

  it('allows dates inside an open period', async () => {
    mockDb(async () => ({
      success: true,
      rows: [{ id: 'p1', company_id: COMPANY_ID, year: 2025, start_date: '2025-01-01', end_date: '2025-12-31', status: 'open', closed_at: null }],
    }));
    expect(await assertAccountingPeriodOpen(COMPANY_ID, '2025-06-01')).toEqual({ open: true });
  });

  it('reads covering periods through typed RPC on desktop', async () => {
    vi.mocked(isElectronPg).mockReturnValue(true);
    const coveringPeriods = vi.fn(async () => ({
      success: true,
      rows: [{ id: 'pY', company_id: COMPANY_ID, year: 2025, period_type: 'annual', start_date: '2025-01-01', end_date: '2025-12-31', status: 'closed', closed_at: null }],
    }));
    (window as unknown as Record<string, unknown>).electronDB = { accounting: { coveringPeriods } };
    try {
      const res = await assertAccountingPeriodOpen(COMPANY_ID, '2025-01-15');
      expect(res.open).toBe(false);
      if (!res.open) expect(res.period.year).toBe(2025);
      expect(coveringPeriods).toHaveBeenCalledWith({ date: '2025-01-15' });
    } finally {
      vi.mocked(isElectronPg).mockReturnValue(false);
      delete (window as unknown as Record<string, unknown>).electronDB;
    }
  });

  it('fails closed for malformed dates', async () => {
    const { adapter } = mockDb(async () => ({ success: true, rows: [] }));
    const result = await assertAccountingPeriodOpen(COMPANY_ID, 'not-a-date');
    expect(result.open).toBe(false);
    if (!result.open) expect(result.error).toBe('Posting date is required');
    expect(adapter.query).not.toHaveBeenCalled();
  });
});

describe('openAccountingPeriod', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects absurd years', async () => {
    mockDb(async () => ({ success: true, rows: [] }));
    expect((await openAccountingPeriod(COMPANY_ID, 1999)).success).toBe(false);
    expect((await openAccountingPeriod(COMPANY_ID, 2200)).success).toBe(false);
  });

  it('creates the row with fiscal bounds', async () => {
    const { adapter } = mockDb(async (sql) => {
      if (sql.includes('FROM companies')) return { success: true, rows: [] };
      if (sql.startsWith('INSERT INTO accounting_periods')) {
        return { success: true, rows: [{ id: 'p1', company_id: COMPANY_ID, year: 2025, start_date: '2025-01-01', end_date: '2025-12-31', status: 'open', closed_at: null }] };
      }
      return { success: true, rows: [] };
    });
    const res = await openAccountingPeriod(COMPANY_ID, 2025);
    expect(res.success).toBe(true);
    expect(res.data?.status).toBe('open');
    expect(adapter.query).toHaveBeenCalled();
  });
});

describe('previewFiscalClose', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('splits revenue debits from expense credits and nets the year', async () => {
    mockDb(async (sql) => {
      if (sql.includes('FROM companies')) return { success: true, rows: [] };
      if (sql.includes('FROM accounts')) {
        return {
          success: true,
          rows: [
            { account_id: 'a-rev', code: '41101', name: 'مبيعات', type: 'revenue', rev_net: 1000, exp_net: 0 },
            { account_id: 'a-exp', code: '52101', name: 'رواتب', type: 'expense', rev_net: 0, exp_net: 400 },
          ],
        };
      }
      return { success: true, rows: [] };
    });
    const res = await previewFiscalClose(COMPANY_ID, 2024);
    expect(res.success).toBe(true);
    expect(res.data?.revenue).toBe(1000);
    expect(res.data?.expense).toBe(400);
    expect(res.data?.net).toBe(600);
    // Revenue closes Dr, expense closes Cr.
    expect(res.data?.lines.find((l) => l.code === '41101')).toMatchObject({ debit: 1000, credit: 0 });
    expect(res.data?.lines.find((l) => l.code === '52101')).toMatchObject({ debit: 0, credit: 400 });
  });

  it('flips contra balances instead of emitting negative legs', async () => {
    mockDb(async (sql) => {
      if (sql.includes('FROM companies')) return { success: true, rows: [] };
      if (sql.includes('FROM accounts')) {
        return {
          success: true,
          rows: [
            // Returns exceeded sales: revenue account carries a DEBIT balance.
            { account_id: 'a-rev', code: '41101', name: 'مبيعات', type: 'revenue', rev_net: -250, exp_net: 0 },
            { account_id: 'a-exp', code: '52101', name: 'رواتب', type: 'expense', rev_net: 0, exp_net: 400 },
          ],
        };
      }
      return { success: true, rows: [] };
    });
    const res = await previewFiscalClose(COMPANY_ID, 2024);
    expect(res.success).toBe(true);
    expect(res.data?.revenue).toBe(-250);
    expect(res.data?.expense).toBe(400);
    expect(res.data?.net).toBe(-650);
    // Revenue contra closes Cr 250 (never Dr −250); every leg stays ≥ 0.
    expect(res.data?.lines.find((l) => l.code === '41101')).toMatchObject({ debit: 0, credit: 250 });
    expect(res.data?.lines.every((l) => l.debit >= 0 && l.credit >= 0)).toBe(true);
  });
});

describe('getFiscalCloseChecklist', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports critical readiness with advisory warnings', async () => {
    mockDb(async (sql) => {
      if (sql.includes('FROM companies')) return { success: true, rows: [] };
      if (sql.includes('FROM journal_entries')) return { success: true, rows: [{ diff: 0 }] };
      if (sql.includes("status = 'draft'")) return { success: true, rows: [{ cnt: 2 }] };
      if (sql.includes("period_type <> 'annual'")) return { success: true, rows: [{ cnt: 0 }] };
      if (sql.includes('FROM fixed_assets')) return { success: true, rows: [] };
      if (sql.includes('FROM tax_periods')) return { success: true, rows: [{ cnt: 1 }] };
      if (sql.includes('FROM default_accounts')) return { success: true, rows: [{ account_id: 'a-retained' }] };
      return { success: true, rows: [] };
    });
    const res = await getFiscalCloseChecklist(COMPANY_ID, 2024);
    expect(res.success, res.success ? '' : (res as { error: string }).error).toBe(true);
    if (!res.success) return;
    expect(res.data?.ready).toBe(true);
    const byKey = Object.fromEntries(res.data!.items.map((i) => [i.key, i]));
    expect(byKey.trialBalance).toMatchObject({ ok: true, critical: true });
    expect(byKey.subPeriods).toMatchObject({ ok: true, critical: true });
    expect(byKey.depreciation).toMatchObject({ ok: true, critical: true, count: 0 });
    expect(byKey.retainedEarnings).toMatchObject({ ok: true, critical: true });
    expect(byKey.drafts).toMatchObject({ ok: false, critical: false, count: 2 });
    expect(byKey.taxPeriods).toMatchObject({ ok: false, critical: false, count: 1 });
  });

  it('uses typed RPC on desktop (core + assets channels, no raw checklist queries)', async () => {
    vi.mocked(isElectronPg).mockReturnValue(true);
    const closeChecklistCore = vi.fn(async () => ({
      success: true,
      rows: [{ diff: 0, draft_count: 0, sub_count: 1, tax_count: 0 }],
    }));
    const closeChecklistAssets = vi.fn(async () => ({
      success: true,
      rows: [{
        cost: 12000, salvage_value: 0, useful_life_months: 12, method: 'straight_line',
        purchase_date: '2023-01-01', accumulated_depreciation: 0,
      }],
    }));
    (window as unknown as Record<string, unknown>).electronDB = {
      accounting: { closeChecklistCore, closeChecklistAssets },
    };
    const { adapter } = mockDb(async (sql) => {
      if (sql.includes('FROM companies')) return { success: true, rows: [] };
      if (sql.includes('FROM default_accounts')) return { success: true, rows: [{ account_id: 'a-retained' }] };
      return { success: true, rows: [] };
    });
    try {
      const res = await getFiscalCloseChecklist(COMPANY_ID, 2024);
      expect(res.success, res.success ? '' : (res as { error: string }).error).toBe(true);
      if (!res.success) return;
      expect(closeChecklistCore).toHaveBeenCalledWith({ startDate: '2024-01-01', endDate: '2024-12-31', year: 2024 });
      expect(closeChecklistAssets).toHaveBeenCalledWith({ endDate: '2024-12-31' });
      const byKey = Object.fromEntries(res.data!.items.map((i) => [i.key, i]));
      expect(byKey.trialBalance).toMatchObject({ ok: true, critical: true });
      expect(byKey.subPeriods).toMatchObject({ ok: false, critical: true, count: 1 });
      // Asset bought 2023-01-01 with 12-month life: fully pending (12000).
      expect(byKey.depreciation).toMatchObject({ ok: false, critical: true, count: 1, amount: 12000 });
      expect(res.data?.ready).toBe(false);
      // The only adapter traffic is the fiscal-bounds company read.
      const sqls = adapter.query.mock.calls.map(([sql]) => String(sql));
      expect(sqls.some((s) => s.includes('FROM journal_entries'))).toBe(false);
      expect(sqls.some((s) => s.includes('FROM fixed_assets'))).toBe(false);
    } finally {
      vi.mocked(isElectronPg).mockReturnValue(false);
      delete (window as unknown as Record<string, unknown>).electronDB;
    }
  });
});

describe('closeFiscalYear', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function closeAdapter(o: { laterClosed?: boolean; alreadyClosed?: boolean; clsExists?: boolean }) {
    return mockDb(async (sql) => {
      if (sql.includes('FROM companies')) return { success: true, rows: [] };
      if (sql.includes('year >') && sql.includes("status = 'closed'")) {
        return { success: true, rows: o.laterClosed ? [{ year: 2026 }] : [] };
      }
      // The CLS reference travels as a bound param — match the query shape.
      if (sql.includes('FROM transactions')) {
        return { success: true, rows: o.clsExists ? [{ id: 't-cls' }] : [] };
      }
      if (sql.includes('FROM accounts')) {
        return {
          success: true,
          rows: [
            { account_id: 'a-rev', code: '41101', name: 'مبيعات', type: 'revenue', rev_net: 1000, exp_net: 0 },
            { account_id: 'a-exp', code: '52101', name: 'رواتب', type: 'expense', rev_net: 0, exp_net: 400 },
          ],
        };
      }
      if (sql.includes('FROM default_accounts')) {
        return { success: true, rows: [{ account_id: 'a-retained' }] };
      }
      if (sql.includes('FROM accounting_periods') && sql.includes('year =')) {
        return { success: true, rows: o.alreadyClosed ? [{ status: 'closed' }] : [] };
      }
      return { success: true, rows: [] };
    });
  }

  it('probes CLS existence/legs/refs through typed RPC on desktop', async () => {
    vi.mocked(isElectronPg).mockReturnValue(true);
    const txByReference = vi.fn(async () => ({ success: true, rows: [{ id: 't-cls' }] }));
    const clsLegs = vi.fn(async () => ({
      success: true,
      rows: [
        { account_id: 'a-rev', dr: 1000, cr: 0 },
        { account_id: 'a-retained', dr: 0, cr: 600 },
      ],
    }));
    const clsRefs = vi.fn(async () => ({ success: true, rows: [{ reference: 'CLS-2024' }] }));
    const annualPeriodStatus = vi.fn(async () => ({ success: true, rows: [{ status: 'open' }] }));
    (window as unknown as Record<string, unknown>).electronDB = {
      accounting: { txByReference, clsLegs, clsRefs, annualPeriodStatus },
      core: {
        getDefaultAccountId: vi.fn(async () => ({ success: true, rows: [{ account_id: 'a-retained' }] })),
        findAccountByCode: vi.fn(async () => ({ success: true, rows: [{ id: 'a-retained' }] })),
      },
    };
    const { tx } = mockDb(async (sql) => {
      if (sql.includes('FROM companies')) return { success: true, rows: [] };
      if (sql.includes('FROM accounts')) {
        return {
          success: true,
          rows: [
            { account_id: 'a-rev', code: '41101', name: 'مبيعات', type: 'revenue', rev_net: 1000, exp_net: 0 },
            { account_id: 'a-exp', code: '52101', name: 'رواتب', type: 'expense', rev_net: 0, exp_net: 400 },
          ],
        };
      }
      if (sql.includes('FROM default_accounts')) return { success: true, rows: [{ account_id: 'a-retained' }] };
      return { success: true, rows: [] };
    });
    try {
      const res = await closeFiscalYear(COMPANY_ID, 2024, 'user-1');
      expect(res.success, res.success ? '' : (res as { error: string }).error).toBe(true);
      expect(txByReference).toHaveBeenCalledWith({ reference: 'CLS-2024' });
      expect(clsLegs).toHaveBeenCalledWith({ reference: 'CLS-2024' });
      expect(clsRefs).toHaveBeenCalledWith({ reference: 'CLS-2024' });
      // Preview fully covered by the prior CLS except the 400 expense leg →
      // delta JE posts (Dr retained 400 / Cr expense 400): proves legs data
      // flowed through RPC, not the adapter fallback.
      const je = tx.find((q) => q.sql.includes('WITH new_tx'))!;
      const flat = je.params || [];
      const n = (flat.length - 6) / 4;
      const legs = Array.from({ length: n }, (_, i) => ({
        acc: String(flat[6 + i * 4]),
        debit: Number(flat[6 + i * 4 + 1]),
        credit: Number(flat[6 + i * 4 + 2]),
      }));
      expect(legs.find((l) => l.acc === 'a-exp')).toMatchObject({ debit: 0, credit: 400 });
      expect(legs.find((l) => l.acc === 'a-retained')).toMatchObject({ debit: 400, credit: 0 });
    } finally {
      vi.mocked(isElectronPg).mockReturnValue(false);
      delete (window as unknown as Record<string, unknown>).electronDB;
    }
  });

  it('refuses a year that has not ended yet', async () => {
    mockDb(async () => ({ success: true, rows: [] }));
    const res = await closeFiscalYear(COMPANY_ID, 2100, 'user-1');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/has not ended/);
  });

  it('refuses out-of-order close when a later year is closed', async () => {
    closeAdapter({ laterClosed: true });
    const res = await closeFiscalYear(COMPANY_ID, 2024, 'user-1');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/already closed/);
  });

  it('refuses a second close of an already-closed year', async () => {
    closeAdapter({ alreadyClosed: true, clsExists: true });
    const res = await closeFiscalYear(COMPANY_ID, 2024, 'user-1');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/already closed/);
  });

  it('posts a balanced CLS JE (Dr revenue / Cr expense / Cr retained) + flips the period', async () => {
    const { tx } = closeAdapter({});
    const res = await closeFiscalYear(COMPANY_ID, 2024, 'user-1');
    expect(res.success, res.error || '').toBe(true);
    expect(res.data?.reference).toBe('CLS-2024');
    expect(res.data?.net).toBe(600);
    const je = tx.find((q) => q.sql.includes('WITH new_tx'))!;
    expect(je).toBeDefined();
    const flat = je.params || [];
    const n = (flat.length - 6) / 4;
    const legs = Array.from({ length: n }, (_, i) => ({
      acc: String(flat[6 + i * 4]),
      debit: Number(flat[6 + i * 4 + 1]),
      credit: Number(flat[6 + i * 4 + 2]),
    }));
    expect(legs.find((l) => l.acc === 'a-rev')).toMatchObject({ debit: 1000, credit: 0 });
    expect(legs.find((l) => l.acc === 'a-exp')).toMatchObject({ debit: 0, credit: 400 });
    expect(legs.find((l) => l.acc === 'a-retained')).toMatchObject({ debit: 0, credit: 600 });
    const dr = legs.reduce((s, l) => s + l.debit, 0);
    const cr = legs.reduce((s, l) => s + l.credit, 0);
    expect(dr).toBe(cr);
    expect(dr).toBe(1000);
    const flip = tx.find((q) => q.sql.includes('accounting_periods') && q.sql.includes("'closed'"))!;
    expect(flip).toBeDefined();
  });

  it('heals an open period when the CLS JE already exists (no double JE)', async () => {
    const { tx } = closeAdapter({ clsExists: true });
    const res = await closeFiscalYear(COMPANY_ID, 2024, 'user-1');
    expect(res.success, res.error || '').toBe(true);
    expect(tx.some((q) => q.sql.includes('WITH new_tx'))).toBe(false);
    expect(tx.some((q) => q.sql.includes('accounting_periods'))).toBe(true);
  });

  it('re-close after reopen posts ONLY the delta since the first CLS (CLS-YYYY-2)', async () => {
    const { tx } = mockDb(async (sql) => {
      if (sql.includes('FROM companies')) return { success: true, rows: [] };
      if (sql.includes('year >')) return { success: true, rows: [] };
      if (sql.includes('year <')) return { success: true, rows: [] };
      if (sql.includes("period_type <> 'annual'")) return { success: true, rows: [] };
      if (sql.includes('FROM journal_entries')) {
        // Prior CLS closed revenue 600 of 1000, expenses fully, retained 200.
        return {
          success: true,
          rows: [
            { account_id: 'a-rev', dr: 600, cr: 0 },
            { account_id: 'a-exp', dr: 0, cr: 400 },
            { account_id: 'a-retained', dr: 0, cr: 200 },
          ],
        };
      }
      if (sql.includes('SELECT reference FROM transactions')) {
        return { success: true, rows: [{ reference: 'CLS-2024' }] };
      }
      if (sql.includes('FROM transactions')) return { success: true, rows: [{ id: 't-cls' }] };
      if (sql.includes('FROM accounts')) {
        return {
          success: true,
          rows: [
            { account_id: 'a-rev', code: '41101', name: 'مبيعات', type: 'revenue', rev_net: 1000, exp_net: 0 },
            { account_id: 'a-exp', code: '52101', name: 'رواتب', type: 'expense', rev_net: 0, exp_net: 400 },
          ],
        };
      }
      if (sql.includes('FROM default_accounts')) return { success: true, rows: [{ account_id: 'a-retained' }] };
      if (sql.includes('FROM accounting_periods') && sql.includes('year =')) return { success: true, rows: [] };
      return { success: true, rows: [] };
    });
    const res = await closeFiscalYear(COMPANY_ID, 2024, 'user-1');
    expect(res.success, res.success ? '' : (res as { error: string }).error).toBe(true);
    if (!res.success) return;
    expect(res.data?.reference).toBe('CLS-2024-2');
    expect(res.data?.net).toBe(400);
    const je = tx.find((q) => q.sql.includes('WITH new_tx'))!;
    expect(je).toBeDefined();
    const flat = je.params || [];
    const n = (flat.length - 6) / 4;
    const legs = Array.from({ length: n }, (_, i) => ({
      acc: String(flat[6 + i * 4]),
      debit: Number(flat[6 + i * 4 + 1]),
      credit: Number(flat[6 + i * 4 + 2]),
    }));
    // Delta only: Dr revenue 400 (the reopened-year activity) / Cr retained 400.
    expect(legs.find((l) => l.acc === 'a-rev')).toMatchObject({ debit: 400, credit: 0 });
    expect(legs.find((l) => l.acc === 'a-retained')).toMatchObject({ debit: 0, credit: 400 });
    expect(legs.find((l) => l.acc === 'a-exp')).toBeUndefined();
    const dr = legs.reduce((s, l) => s + l.debit, 0);
    expect(dr).toBe(legs.reduce((s, l) => s + l.credit, 0));
  });

  it('closes a zero-activity year with a flip and no JE', async () => {
    const { tx } = mockDb(async (sql) => {
      if (sql.includes('FROM companies')) return { success: true, rows: [] };
      if (sql.includes('year >')) return { success: true, rows: [] };
      if (sql.includes('FROM transactions')) return { success: true, rows: [] };
      if (sql.includes('FROM accounts')) return { success: true, rows: [] };
      if (sql.includes('FROM default_accounts')) return { success: true, rows: [{ account_id: 'a-retained' }] };
      if (sql.includes('FROM accounting_periods')) return { success: true, rows: [] };
      return { success: true, rows: [] };
    });
    const res = await closeFiscalYear(COMPANY_ID, 2024, 'user-1');
    expect(res.success, res.error || '').toBe(true);
    expect(tx.some((q) => q.sql.includes('WITH new_tx'))).toBe(false);
  });

  it('requires a configured retained-earnings account', async () => {
    mockDb(async (sql) => {
      if (sql.includes('FROM companies')) return { success: true, rows: [] };
      if (sql.includes('year >')) return { success: true, rows: [] };
      if (sql.includes('FROM transactions')) return { success: true, rows: [] };
      if (sql.includes('FROM accounts')) {
        return { success: true, rows: [{ account_id: 'a-rev', code: '41101', name: 'م', type: 'revenue', rev_net: 100, exp_net: 0 }] };
      }
      return { success: true, rows: [] };
    });
    const res = await closeFiscalYear(COMPANY_ID, 2024, 'user-1');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/retained/i);
  });
});

describe('soft-close guard + range precedence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('blocks soft_closed by default, allows with { allowSoft }', async () => {
    mockDb(async () => ({
      success: true,
      rows: [{ id: 'p1', company_id: COMPANY_ID, year: 2025, period_type: 'monthly', start_date: '2025-01-01', end_date: '2025-01-31', status: 'soft_closed', closed_at: null }],
    }));
    const blocked = await assertAccountingPeriodOpen(COMPANY_ID, '2025-01-15');
    expect(blocked.open).toBe(false);
    const allowed = await assertAccountingPeriodOpen(COMPANY_ID, '2025-01-15', undefined, { allowSoft: true });
    expect(allowed.open).toBe(true);
  });

  it('any closed covering period locks the date — open monthly cannot bypass closed annual', async () => {
    mockDb(async () => ({
      success: true,
      rows: [
        { id: 'pM', company_id: COMPANY_ID, year: 2025, period_type: 'monthly', start_date: '2025-01-01', end_date: '2025-01-31', status: 'open', closed_at: null },
        { id: 'pY', company_id: COMPANY_ID, year: 2025, period_type: 'annual', start_date: '2025-01-01', end_date: '2025-12-31', status: 'closed', closed_at: null },
      ],
    }));
    const res = await assertAccountingPeriodOpen(COMPANY_ID, '2025-01-15');
    expect(res.open).toBe(false);
    if (!res.open) expect(res.period.periodType).toBe('annual');
  });

  it('prefers the smallest covering range (month beats year)', async () => {
    const { adapter } = mockDb(async () => ({
      success: true,
      rows: [{ id: 'pM', company_id: COMPANY_ID, year: 2025, period_type: 'monthly', start_date: '2025-01-01', end_date: '2025-01-31', status: 'closed', closed_at: null }],
    }));
    const res = await assertAccountingPeriodOpen(COMPANY_ID, '2025-01-15');
    expect(res.open).toBe(false);
    const sql = String(adapter.query.mock.calls[0]?.[0] || '');
    expect(sql).toMatch(/end_date - start_date/);
  });
});

describe('generateSubPeriods', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('generates 12 contiguous monthly ranges for a calendar year', async () => {
    const seen: string[] = [];
    mockDb(async (sql, params) => {
      if (sql.includes('FROM companies')) return { success: true, rows: [] };
      if (sql.includes('INSERT INTO accounting_periods')) {
        seen.push(`${params?.[3]}..${params?.[4]}`);
        return { success: true, rows: [{ id: `p-${seen.length}`, company_id: COMPANY_ID, year: 2025, period_type: 'monthly', start_date: params?.[3], end_date: params?.[4], status: 'open', closed_at: null }] };
      }
      return { success: true, rows: [] };
    });
    const res = await generateSubPeriods(COMPANY_ID, 2025, 'monthly');
    expect(res.success).toBe(true);
    expect(res.data).toHaveLength(12);
    expect(seen[0]).toBe('2025-01-01..2025-01-31');
    expect(seen[1]).toBe('2025-02-01..2025-02-28');
    expect(seen[11]).toBe('2025-12-01..2025-12-31');
  });

  it('generates 4 quarters + honors a mid-year fiscal start', async () => {
    const seen: string[] = [];
    mockDb(async (sql, params) => {
      if (sql.includes('FROM companies')) return { success: true, rows: [{ fiscal_year_start: '2024-04-01' }] };
      if (sql.includes('INSERT INTO accounting_periods')) {
        seen.push(`${params?.[3]}..${params?.[4]}`);
        return { success: true, rows: [{ id: `p-${seen.length}`, company_id: COMPANY_ID, year: 2025, period_type: 'quarterly', start_date: params?.[3], end_date: params?.[4], status: 'open', closed_at: null }] };
      }
      return { success: true, rows: [] };
    });
    const res = await generateSubPeriods(COMPANY_ID, 2025, 'quarterly');
    expect(res.success).toBe(true);
    expect(res.data).toHaveLength(4);
    expect(seen[0]).toBe('2025-04-01..2025-06-30');
    expect(seen[3]).toBe('2026-01-01..2026-03-31');
  });
});

describe('close/reopen sequencing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refuses closing while an earlier period is open (oldest-first)', async () => {
    mockDb(async (sql) => {
      // 'end_date <' first: every period query contains 'company_id =' which
      // itself contains the substring 'id ='.
      if (sql.includes('end_date <')) return { success: true, rows: [{ end_date: '2025-02-28' }] };
      if (sql.includes('FROM accounting_periods') && sql.includes('id =')) {
        return { success: true, rows: [{ id: 'p3', year: 2025, period_type: 'monthly', start_date: '2025-03-01', end_date: '2025-03-31', status: 'open' }] };
      }
      return { success: true, rows: [] };
    });
    const res = await closeAccountingPeriod(COMPANY_ID, '12345678-2222-4333-8444-555555555555', 'user-1', 'final');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/oldest-first/);
  });

  it('refuses reopening while a later period is closed (newest-first)', async () => {
    mockDb(async (sql) => {
      if (sql.includes('end_date >')) return { success: true, rows: [{ end_date: '2025-03-31' }] };
      if (sql.includes('FROM accounting_periods') && sql.includes('id =')) {
        return { success: true, rows: [{ end_date: '2025-01-31', status: 'closed' }] };
      }
      return { success: true, rows: [] };
    });
    const res = await reopenAccountingPeriodById(COMPANY_ID, '12345678-2222-4333-8444-555555555555', 'user-1');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/newest-first/);
  });

  it('yearly reopen resolves the annual row then reopens by id', async () => {
    const queries: string[] = [];
    mockDb(async (sql) => {
      queries.push(sql);
      if (sql.includes('FROM companies')) return { success: true, rows: [] };
      // 'end_date >' before 'id =': every period query embeds 'company_id ='
      // which itself contains the substring 'id ='.
      if (sql.includes('end_date >')) return { success: true, rows: [] };
      if (sql.includes('start_date =')) {
        return { success: true, rows: [{ id: 'aaaaaaaa-2222-4333-8444-555555555555' }] };
      }
      if (sql.includes('FROM accounting_periods') && sql.includes('id =')) {
        return { success: true, rows: [{ end_date: '2024-12-31', status: 'closed' }] };
      }
      return { success: true, rows: [] };
    });
    const res = await reopenAccountingPeriod(COMPANY_ID, 2024, 'user-1');
    expect(res.success, res.error || '').toBe(true);
    expect(queries.some((q) => q.includes(`status = 'open'`) && q.includes('closed_at = NULL'))).toBe(true);
  });
});
