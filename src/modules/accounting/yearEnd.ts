import { getDbAdapter, isElectronPg } from '@/core/database/adapters';
import type { DbAdapter } from '@/core/database/adapters/types';
import { validateInput, companyIdSchema, idCompanySchema } from '@/core/utils/validation';

type Queryable = Pick<DbAdapter, 'query'>;
import { getDefaultAccountId } from '@/core/utils/journalEntryGenerator';
import { buildJournalEntryStatement, runTransaction } from '@/core/database/tx';
import { toDateString } from '@/core/utils/mapPgRow';
import { safeUserId } from '@/core/utils/userIdValidator';
import { logAudit } from '@/core/utils/auditLogger';
import { periodDepreciation } from './assets';

export interface FiscalYearBounds {
  year: number;
  startDate: string;
  endDate: string;
}

export type AccountingPeriodType = 'annual' | 'half' | 'quarterly' | 'monthly' | 'custom';
export type AccountingPeriodStatus = 'open' | 'soft_closed' | 'closed';

export interface AccountingPeriod {
  id: string;
  companyId: string;
  year: number;
  periodType: AccountingPeriodType;
  startDate: string;
  endDate: string;
  status: AccountingPeriodStatus;
  closedAt: string | null;
}

type GateResult = { open: true } | { open: false; period: AccountingPeriod; error?: string };

function blockedPeriod(companyId: string, day: string, error: string): GateResult {
  return {
    open: false,
    period: {
      id: '',
      companyId,
      year: 0,
      periodType: 'custom',
      startDate: day,
      endDate: day,
      status: 'closed',
      closedAt: null,
    },
    error,
  };
}

function mapPeriodRow(r: Record<string, unknown>): AccountingPeriod {
  const pt = String(r.period_type || 'annual');
  const periodType: AccountingPeriodType =
    pt === 'half' || pt === 'quarterly' || pt === 'monthly' || pt === 'custom' ? pt : 'annual';
  const st = String(r.status);
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    year: Number(r.year),
    periodType,
    startDate: toDateString(r.start_date) || '',
    endDate: toDateString(r.end_date) || '',
    status: st === 'closed' ? 'closed' : st === 'soft_closed' ? 'soft_closed' : 'open',
    closedAt: r.closed_at ? String(r.closed_at) : null,
  };
}

/**
 * Typed-RPC reads AND mutations for the fiscal-period layer (fiscal
 * start, covering periods, period list, close preview, sequencing
 * guards, CLS probes, period upsert/status flips — Phase-56 completed
 * the migration). On desktop the SQL lives in the main process
 * (company from the session); the adapter fallback below serves
 * PGlite/e2e with identical statements. The CLS journal itself stays
 * on the guarded transaction channel by design.
 */
type PeriodRpcEnvelope = { success: boolean; rows?: Record<string, unknown>[]; error?: string };

function accountingRpc(): NonNullable<NonNullable<Window['electronDB']>['accounting']> | null {
  return (typeof window !== 'undefined' && window.electronDB?.accounting) || null;
}

function periodsRpcReady(...methods: Array<keyof NonNullable<NonNullable<Window['electronDB']>['accounting']>>): boolean {
  if (!isElectronPg()) return false;
  const rpc = accountingRpc();
  return !!rpc && methods.every((m) => typeof rpc[m] === 'function');
}

/** Sub-period sequencing probes keyed by end_date (RPC or fallback). */
async function probeSubperiodGuard(
  kind: 'earlierOpenByEnd' | 'laterClosedByEnd',
  companyId: string,
  endDate: string,
  adapter: Queryable
): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }> {
  if (isElectronPg() && periodsRpcReady('periodGuardByEnd')) {
    const res = (await accountingRpc()!.periodGuardByEnd!({ kind, endDate })) as PeriodRpcEnvelope;
    return { success: res.success, rows: res.rows || [], error: res.error };
  } else {
    const sql = kind === 'earlierOpenByEnd'
      ? `SELECT end_date FROM accounting_periods WHERE company_id = $1::uuid AND end_date < $2::date AND status = 'open' LIMIT 1`
      : `SELECT end_date FROM accounting_periods WHERE company_id = $1::uuid AND end_date > $2::date AND status = 'closed' LIMIT 1`;
    const res = await adapter.query(sql, [companyId, endDate]);
    return { success: res.success, rows: (res.rows || []) as Record<string, unknown>[], error: res.error };
  }
}

/** One later-closed / earlier-open / open-subperiod guard probe (RPC or fallback). */
async function probePeriodGuard(
  kind: 'laterClosed' | 'earlierOpen' | 'openSubperiod',
  companyId: string,
  year: number,
  adapter: Queryable
): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }> {
  if (isElectronPg() && periodsRpcReady('periodGuard')) {
    const res = (await accountingRpc()!.periodGuard!({ kind, year })) as PeriodRpcEnvelope;
    return { success: res.success, rows: res.rows || [], error: res.error };
  } else {
    const sql = kind === 'laterClosed'
      ? `SELECT year FROM accounting_periods WHERE company_id = $1::uuid AND year > $2 AND status = 'closed' LIMIT 1`
      : kind === 'earlierOpen'
        ? `SELECT year FROM accounting_periods WHERE company_id = $1::uuid AND year < $2 AND status <> 'closed' ORDER BY year ASC LIMIT 1`
        : `SELECT id, status FROM accounting_periods WHERE company_id = $1::uuid AND year = $2 AND period_type <> 'annual' AND status = 'open' LIMIT 1`;
    const res = await adapter.query(sql, [companyId, year]);
    return { success: res.success, rows: (res.rows || []) as Record<string, unknown>[], error: res.error };
  }
}

/** CLS existence probe (RPC or fallback) — drives the heal/delta branch. */
async function probeClsExists(
  companyId: string,
  reference: string,
  adapter: Queryable
): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }> {
  if (isElectronPg() && periodsRpcReady('txByReference')) {
    const res = (await accountingRpc()!.txByReference!({ reference })) as PeriodRpcEnvelope;
    return { success: res.success, rows: res.rows || [], error: res.error };
  } else {
    const res = await adapter.query(
      `SELECT id FROM transactions WHERE company_id = $1::uuid AND reference = $2 LIMIT 1`,
      [companyId, reference]
    );
    return { success: res.success, rows: (res.rows || []) as Record<string, unknown>[], error: res.error };
  }
}

/** Prior CLS legs + references for the delta re-close (RPC or fallback). */
async function probeClsLegsAndRefs(
  companyId: string,
  reference: string,
  adapter: Queryable
): Promise<{
  success: boolean;
  legs?: Record<string, unknown>[];
  refs?: Record<string, unknown>[];
  error?: string;
}> {
  if (isElectronPg() && periodsRpcReady('clsLegs') && periodsRpcReady('clsRefs')) {
    const rpc = accountingRpc()!;
    const [legsRes, refsRes] = await Promise.all([
      rpc.clsLegs!({ reference }) as Promise<PeriodRpcEnvelope>,
      rpc.clsRefs!({ reference }) as Promise<PeriodRpcEnvelope>,
    ]);
    if (!legsRes.success) return { success: false, error: legsRes.error };
    if (!refsRes.success) return { success: false, error: refsRes.error };
    return {
      success: true,
      legs: (legsRes.rows || []) as Record<string, unknown>[],
      refs: (refsRes.rows || []) as Record<string, unknown>[],
    };
  } else {
    const legsRes = await adapter.query(
      `SELECT je.account_id, COALESCE(SUM(je.debit), 0) AS dr, COALESCE(SUM(je.credit), 0) AS cr
         FROM journal_entries je JOIN transactions t ON t.id = je.transaction_id
        WHERE je.company_id = $1::uuid AND t.company_id = $1::uuid AND t.status = 'posted'
          AND (t.reference = $2 OR t.reference LIKE $3)
        GROUP BY je.account_id`,
      [companyId, reference, `${reference}-%`]
    );
    if (!legsRes.success) return { success: false, error: legsRes.error };
    const refsRes = await adapter.query(
      `SELECT reference FROM transactions WHERE company_id = $1::uuid AND (reference = $2 OR reference LIKE $3)`,
      [companyId, reference, `${reference}-%`]
    );
    if (!refsRes.success) return { success: false, error: refsRes.error };
    return {
      success: true,
      legs: (legsRes.rows || []) as Record<string, unknown>[],
      refs: (refsRes.rows || []) as Record<string, unknown>[],
    };
  }
}

/** Annual-period status by year (RPC or fallback) — second-close guard. */
async function probeAnnualPeriodStatus(
  companyId: string,
  year: number,
  adapter: Queryable
): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }> {
  if (isElectronPg() && periodsRpcReady('annualPeriodStatus')) {
    const res = (await accountingRpc()!.annualPeriodStatus!({ year })) as PeriodRpcEnvelope;
    return { success: res.success, rows: res.rows || [], error: res.error };
  } else {
    const res = await adapter.query(
      `SELECT status FROM accounting_periods WHERE company_id = $1::uuid AND year = $2`,
      [companyId, year]
    );
    return { success: res.success, rows: (res.rows || []) as Record<string, unknown>[], error: res.error };
  }
}

/** Closed annual period id by exact bounds (RPC or fallback) — reopen lookup. */
async function probeClosedAnnualPeriodId(
  companyId: string,
  startDate: string,
  endDate: string,
  adapter: Queryable
): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }> {
  if (isElectronPg() && periodsRpcReady('closedAnnualPeriodId')) {
    const res = (await accountingRpc()!.closedAnnualPeriodId!({ startDate, endDate })) as PeriodRpcEnvelope;
    return { success: res.success, rows: res.rows || [], error: res.error };
  } else {
    const res = await adapter.query(
      `SELECT id FROM accounting_periods
        WHERE company_id = $1::uuid AND start_date = $2::date AND end_date = $3::date AND status = 'closed'`,
      [companyId, startDate, endDate]
    );
    return { success: res.success, rows: (res.rows || []) as Record<string, unknown>[], error: res.error };
  }
}

/** Fiscal-year start (MM-DD) from the company row (RPC or fallback). */
async function loadFiscalYearStartMd(companyId: string, adapter?: Queryable): Promise<string> {
  if (!adapter && isElectronPg() && periodsRpcReady('fiscalYearStart')) {
    const res = (await accountingRpc()!.fiscalYearStart!({})) as PeriodRpcEnvelope;
    const raw = res.success ? toDateString(res.rows?.[0]?.fiscal_year_start) : null;
    return raw && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw.slice(5) : '01-01';
  }
  const db = adapter || (await getDbAdapter());
  const res = await db.query(
    `SELECT fiscal_year_start FROM companies WHERE id = $1::uuid`,
    [companyId]
  );
  const raw = res.success ? toDateString((res.rows?.[0] as Record<string, unknown> | undefined)?.fiscal_year_start) : null;
  return raw && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw.slice(5) : '01-01';
}

/**
 * Fiscal-year bounds for a calendar year, honoring the company's
 * fiscal_year_start month/day (defaults to Jan 1 – Dec 31).
 */
export async function getFiscalYearBounds(
  companyId: string,
  year: number,
  adapter?: Queryable
): Promise<FiscalYearBounds> {
  let md = '01-01';
  try {
    md = await loadFiscalYearStartMd(companyId, adapter);
  } catch {
    // fall through to calendar year
  }
  const startDate = `${year}-${md}`;
  const [m, d] = md.split('-').map(Number);
  // End = day before next year's start (handles leap years via Date math).
  const end = new Date(year + 1, m - 1, d);
  end.setDate(end.getDate() - 1);
  const endDate = `${end.getFullYear()}-${String(end.getMonth() + 1).padStart(2, '0')}-${String(end.getDate()).padStart(2, '0')}`;
  return { year, startDate, endDate };
}

/**
 * Fiscal-lock guard: rejects postings dated inside a CLOSED accounting
 * period. Open-ended when no covering row exists (legacy data posts
 * freely) — mirrors the tax-period guard contract.
 *
 * Soft-closed periods reject too, unless the caller explicitly opts into
 * adjustment postings ({ allowSoft: true }) — the only callers that may do
 * so are manual journal adjustments, never operational documents.
 */
export async function assertAccountingPeriodOpen(
  companyId: string,
  date: string,
  adapter?: Queryable,
  opts?: { allowSoft?: boolean }
): Promise<GateResult> {
  try {
    const day = String(date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return blockedPeriod(companyId, day, 'Posting date is required');
    let rows: Record<string, unknown>[];
    if (isElectronPg() && periodsRpcReady('coveringPeriods')) {
      const res = (await accountingRpc()!.coveringPeriods!({ date: day })) as PeriodRpcEnvelope;
      if (!res.success) return blockedPeriod(companyId, day, 'Accounting period lookup failed');
      rows = (res.rows || []) as Record<string, unknown>[];
    } else {
      const db = adapter || (await getDbAdapter());
      const res = await db.query(
        `SELECT id, company_id, year, period_type, start_date, end_date, status, closed_at
           FROM accounting_periods
          WHERE company_id = $1::uuid AND start_date <= $2::date AND end_date >= $2::date
          ORDER BY (end_date - start_date) ASC, end_date DESC`,
        [companyId, day]
      );
      if (!res.success) return blockedPeriod(companyId, day, 'Accounting period lookup failed');
      rows = (res.rows || []) as Record<string, unknown>[];
    }
    if (!rows.length) return { open: true };
    // Hierarchy: ANY closed covering period locks the date — an open monthly
    // sub-period must never override a closed annual period covering it
    // (the old smallest-range-only check allowed exactly that bypass).
    const closedRow = rows.find((r) => String(r.status) === 'closed');
    if (closedRow) {
      const p = mapPeriodRow(closedRow);
      return {
        open: false,
        period: p,
        error: `الفترة مقفلة — لا يمكن الترحيل بتاريخ داخلها`,
      };
    }
    // No closed period covers the date. A soft-closed period at ANY level
    // blocks operational postings (an open monthly row must not bypass a
    // soft-closed annual one either); { allowSoft } opts into auditor
    // adjustments. Unknown statuses always fail closed.
    const unknown = rows.find((r) => {
      const s = String(r.status);
      return s !== 'open' && s !== 'soft_closed' && s !== 'closed';
    });
    if (unknown) {
      const p = mapPeriodRow(unknown);
      return { open: false, period: p, error: `حالة الفترة غير معروفة — لا يمكن الترحيل بتاريخ داخلها` };
    }
    if (!opts?.allowSoft) {
      const soft = rows.find((r) => String(r.status) === 'soft_closed');
      if (soft) {
        const p = mapPeriodRow(soft);
        return {
          open: false,
          period: p,
          error: `الفترة مغلقة مؤقتاً (مراجعة) — لا يمكن الترحيل بتاريخ داخلها`,
        };
      }
    }
    return { open: true };
  } catch (error) {
    return blockedPeriod(companyId, String(date || '').slice(0, 10), error instanceof Error ? error.message : 'Accounting period lookup failed');
  }
}

export async function getAccountingPeriods(
  companyId: string
): Promise<{ success: boolean; data?: AccountingPeriod[]; error?: string }> {
  try {
    const v = validateInput(companyIdSchema, companyId);
    if (!v.success) return { success: false, error: v.error };
    if (isElectronPg() && periodsRpcReady('periodList')) {
      const res = (await accountingRpc()!.periodList!({})) as PeriodRpcEnvelope;
      if (!res.success) return { success: false, error: res.error };
      return { success: true, data: (res.rows || []).map((r) => mapPeriodRow(r)) };
    }
    const adapter = await getDbAdapter();
    const res = await adapter.query(
      `SELECT id, company_id, year, period_type, start_date, end_date, status, closed_at
         FROM accounting_periods WHERE company_id = $1::uuid ORDER BY end_date DESC, year DESC`,
      [companyId]
    );
    if (!res.success) return { success: false, error: res.error };
    return { success: true, data: (res.rows || []).map((r) => mapPeriodRow(r as Record<string, unknown>)) };
  } catch (e) {
    return { success: false, error: String(e) };
  }
}

/** Create (or fetch) the OPEN annual period row for a year. */
export async function openAccountingPeriod(
  companyId: string,
  year: number
): Promise<{ success: boolean; data?: AccountingPeriod; error?: string }> {
  try {
    const v = validateInput(companyIdSchema, companyId);
    if (!v.success) return { success: false, error: v.error };
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return { success: false, error: 'Invalid fiscal year' };
    }
    const adapter = await getDbAdapter();
    const { startDate, endDate } = await getFiscalYearBounds(companyId, year, adapter);
    // Phase-56: typed-RPC upsert on desktop (fallback below for PGlite/e2e).
    if (isElectronPg() && periodsRpcReady('periodUpsert')) {
      const rpcRes = (await accountingRpc()!.periodUpsert!({ year, periodType: 'annual', startDate, endDate })) as PeriodRpcEnvelope;
      if (!rpcRes.success || !rpcRes.rows?.[0]) return { success: false, error: rpcRes.error || 'Could not open period' };
      const period = mapPeriodRow(rpcRes.rows[0]);
      if (period.status === 'closed') {
        return { success: false, error: `Fiscal year ${year} is closed — reopen it explicitly instead of opening` };
      }
      return { success: true, data: period };
    }
    const res = await adapter.query(
      `INSERT INTO accounting_periods (company_id, year, period_type, start_date, end_date, status)
       VALUES ($1::uuid, $2, 'annual', $3::date, $4::date, 'open')
       ON CONFLICT (company_id, start_date, end_date) DO UPDATE SET updated_at = NOW()
       RETURNING id, company_id, year, period_type, start_date, end_date, status, closed_at`,
      [companyId, year, startDate, endDate]
    );
    if (!res.success || !res.rows?.[0]) return { success: false, error: res.error || 'Could not open period' };
    const period = mapPeriodRow(res.rows[0] as Record<string, unknown>);
    // ON CONFLICT DO UPDATE only bumps updated_at — a closed row stays
    // closed. Reporting success there was a lie; reopen explicitly instead.
    if (period.status === 'closed') {
      return { success: false, error: `Fiscal year ${year} is closed — reopen it explicitly instead of opening` };
    }
    return { success: true, data: period };
  } catch (e) {
    return { success: false, error: String(e) };
  }
}

export type SubPeriodGranularity = 'monthly' | 'quarterly' | 'half';

/**
 * Generate the OPEN sub-period rows of a fiscal year (IFRS practice: the year
 * is worked in months/quarters, each closable on its own). Idempotent —
 * existing rows survive via the range unique. Ranges honor the company's
 * fiscal_year_start, so off-calendar years split correctly.
 */
export async function generateSubPeriods(
  companyId: string,
  year: number,
  granularity: SubPeriodGranularity
): Promise<{ success: boolean; data?: AccountingPeriod[]; error?: string }> {
  try {
    const v = validateInput(companyIdSchema, companyId);
    if (!v.success) return { success: false, error: v.error };
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return { success: false, error: 'Invalid fiscal year' };
    }
    const adapter = await getDbAdapter();
    const { startDate, endDate } = await getFiscalYearBounds(companyId, year, adapter);
    const step = granularity === 'monthly' ? 1 : granularity === 'quarterly' ? 3 : 6;
    const periodType: AccountingPeriodType = granularity === 'monthly' ? 'monthly' : granularity === 'quarterly' ? 'quarterly' : 'half';
    const [sy, sm, sd] = startDate.split('-').map(Number);
    const [ey, em, ed] = endDate.split('-').map(Number);
    const ranges: Array<{ start: string; end: string }> = [];
    // Month-boundary spans from the FY start, contiguous and gapless, capped
    // at the FY end. `new Date(y, m, 0)` (day zero) can never overflow, so
    // short months need no special-casing.
    let cursor = new Date(sy, sm - 1, sd);
    const fyEnd = new Date(ey, em - 1, ed);
    const pad = (n: number) => String(n).padStart(2, '0');
    const fmt = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    let guard = 0;
    while (cursor <= fyEnd && guard++ < 36) {
      const spanEnd = new Date(cursor.getFullYear(), cursor.getMonth() + step, 0);
      const end = spanEnd > fyEnd ? fyEnd : spanEnd;
      ranges.push({ start: fmt(cursor), end: fmt(end) });
      cursor = new Date(end.getFullYear(), end.getMonth(), end.getDate() + 1);
    }
    const out: AccountingPeriod[] = [];
    // Phase-56: typed-RPC upsert per range on desktop.
    if (isElectronPg() && periodsRpcReady('periodUpsert')) {
      for (const r of ranges) {
        const rpcRes = (await accountingRpc()!.periodUpsert!({ year, periodType, startDate: r.start, endDate: r.end })) as PeriodRpcEnvelope;
        if (!rpcRes.success || !rpcRes.rows?.[0]) return { success: false, error: rpcRes.error };
        out.push(mapPeriodRow(rpcRes.rows[0]));
      }
      return { success: true, data: out };
    }
    for (const r of ranges) {
      const res = await adapter.query(
        `INSERT INTO accounting_periods (company_id, year, period_type, start_date, end_date, status)
         VALUES ($1::uuid, $2, $3, $4::date, $5::date, 'open')
         ON CONFLICT (company_id, start_date, end_date) DO UPDATE SET updated_at = NOW()
         RETURNING id, company_id, year, period_type, start_date, end_date, status, closed_at`,
        [companyId, year, periodType, r.start, r.end]
      );
      if (!res.success) return { success: false, error: res.error };
      if (res.rows?.[0]) out.push(mapPeriodRow(res.rows[0] as Record<string, unknown>));
    }
    return { success: true, data: out };
  } catch (e) {
    return { success: false, error: String(e) };
  }
}

export interface ClosePreviewLine {
  accountId: string;
  code: string;
  name: string;
  /** Natural closing direction family — needed to re-close deltas after a reopen. */
  type: 'revenue' | 'expense';
  debit: number;
  credit: number;
}

export interface ClosePreview {
  year: number;
  startDate: string;
  endDate: string;
  revenue: number;
  expense: number;
  net: number;
  lines: ClosePreviewLine[];
  retainedAccountId: string | null;
}

/** P&L movement per revenue/expense account inside the fiscal year. */
export async function previewFiscalClose(
  companyId: string,
  year: number
): Promise<{ success: boolean; data?: ClosePreview; error?: string }> {
  try {
    const v = validateInput(companyIdSchema, companyId);
    if (!v.success) return { success: false, error: v.error };
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return { success: false, error: 'Invalid fiscal year' };
    }
    const adapter = await getDbAdapter();
    const { startDate, endDate } = await getFiscalYearBounds(companyId, year, adapter);
    let pnlRows: Record<string, unknown>[];
    if (isElectronPg() && periodsRpcReady('closePreviewRows')) {
      const res = (await accountingRpc()!.closePreviewRows!({ startDate, endDate })) as PeriodRpcEnvelope;
      if (!res.success) return { success: false, error: res.error };
      pnlRows = (res.rows || []) as Record<string, unknown>[];
    } else {
      const res = await adapter.query(
        `SELECT a.id AS account_id, a.code, a.name_ar AS name, a.type,
                COALESCE(SUM(je.credit - je.debit), 0) AS rev_net,
                COALESCE(SUM(je.debit - je.credit), 0) AS exp_net
           FROM accounts a
           JOIN journal_entries je ON je.account_id = a.id AND je.company_id = $1::uuid
           JOIN transactions t ON t.id = je.transaction_id AND t.company_id = $1::uuid AND t.status = 'posted'
                                AND t.date >= $2::date AND t.date < ($3::date + INTERVAL '1 day')
                                AND t.reference NOT LIKE 'CLS-%'
          WHERE a.company_id = $1::uuid AND a.type IN ('revenue', 'expense')
          GROUP BY a.id, a.code, a.name_ar, a.type
         HAVING ABS(COALESCE(SUM(je.credit - je.debit), 0)) >= 0.005
             OR ABS(COALESCE(SUM(je.debit - je.credit), 0)) >= 0.005
          ORDER BY a.code`,
        [companyId, startDate, endDate]
      );
      if (!res.success) return { success: false, error: res.error };
      pnlRows = (res.rows || []) as Record<string, unknown>[];
    }
    const res = { rows: pnlRows };
    const lines: ClosePreviewLine[] = [];
    let revenue = 0;
    let expense = 0;
    for (const r of res.rows || []) {
      const row = r as Record<string, unknown>;
      const isRevenue = String(row.type) === 'revenue';
      // Revenue closes Dr revenue / Cr retained; expense closes Dr retained / Cr expense.
      // A contra balance (returns exceeding sales, refunds exceeding expense)
      // is NEGATIVE in its natural direction — flip it to the opposite leg
      // instead of emitting a negative debit/credit (which corrupts the JE).
      const amount = isRevenue ? Number(row.rev_net) || 0 : Number(row.exp_net) || 0;
      if (Math.abs(amount) < 0.005) continue;
      if (isRevenue) revenue += amount;
      else expense += amount;
      const abs = Math.round(Math.abs(amount) * 100) / 100;
      const debitNormal = isRevenue ? amount > 0 : amount < 0;
      lines.push({
        accountId: String(row.account_id),
        code: String(row.code),
        name: String(row.name || ''),
        type: isRevenue ? 'revenue' : 'expense',
        debit: debitNormal ? abs : 0,
        credit: debitNormal ? 0 : abs,
      });
    }
    revenue = Math.round(revenue * 100) / 100;
    expense = Math.round(expense * 100) / 100;
    const retainedAccountId = await getDefaultAccountId(companyId, 'default_retained_earnings');
    return {
      success: true,
      data: { year, startDate, endDate, revenue, expense, net: Math.round((revenue - expense) * 100) / 100, lines, retainedAccountId },
    };
  } catch (e) {
    return { success: false, error: String(e) };
  }
}

export interface FiscalCloseChecklistItem {
  key: 'trialBalance' | 'drafts' | 'subPeriods' | 'depreciation' | 'taxPeriods' | 'retainedEarnings';
  ok: boolean;
  critical: boolean;
  count?: number;
  amount?: number;
}

export interface FiscalCloseChecklist {
  year: number;
  startDate: string;
  endDate: string;
  ready: boolean;
  items: FiscalCloseChecklistItem[];
}

type ChecklistRpcEnvelope = PeriodRpcEnvelope;

function checklistTargetAsOf(endDate: string): string {
  const d = new Date(`${endDate}T00:00:00`);
  d.setDate(d.getDate() + 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Count assets whose depreciation target at targetAsOf exceeds what is posted. */
function countPendingDepreciation(rows: Record<string, unknown>[], targetAsOf: string): { count: number; amount: number } {
  let count = 0;
  let amount = 0;
  for (const r of rows) {
    const charge = periodDepreciation({
      cost: Number(r.cost) || 0,
      salvageValue: Number(r.salvage_value) || 0,
      usefulLifeMonths: Number(r.useful_life_months) || 0,
      method: String(r.method) === 'declining_balance' ? 'declining_balance' : 'straight_line',
      accumulatedDepreciation: Number(r.accumulated_depreciation) || 0,
      purchaseDate: toDateString(r.purchase_date) || '',
    }, targetAsOf);
    if (charge >= 0.005) {
      count++;
      amount = Math.round((amount + charge) * 100) / 100;
    }
  }
  return { count, amount };
}

/**
 * Pre-close readiness checklist (smart gate for the UI): trial-balance
 * equilibrium, unposted drafts, open sub-periods, unposted depreciation
 * (which could never post into the year once closed), open tax periods
 * overlapping the year, and the retained-earnings account mapping.
 * Critical items block the close button; warnings are advisory.
 */
export async function getFiscalCloseChecklist(
  companyId: string,
  year: number
): Promise<{ success: boolean; data?: FiscalCloseChecklist; error?: string }> {
  try {
    const v = validateInput(companyIdSchema, companyId);
    if (!v.success) return { success: false, error: v.error };
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return { success: false, error: 'Invalid fiscal year' };
    }
    const adapter = await getDbAdapter();
    const { startDate, endDate } = await getFiscalYearBounds(companyId, year, adapter);
    const targetAsOf = checklistTargetAsOf(endDate);
    if (isElectronPg() && accountingRpc()?.closeChecklistCore && accountingRpc()?.closeChecklistAssets) {
      const rpc = accountingRpc()!;
      const [coreRes, assetsRes] = await Promise.all([
        rpc.closeChecklistCore({ startDate, endDate, year }) as Promise<ChecklistRpcEnvelope>,
        rpc.closeChecklistAssets({ endDate }) as Promise<ChecklistRpcEnvelope>,
      ]);
      if (!coreRes.success) return { success: false, error: coreRes.error };
      if (!assetsRes.success) return { success: false, error: assetsRes.error };
      const core = (coreRes.rows?.[0] || {}) as Record<string, unknown>;
      const diff = Math.abs(Number(core.diff) || 0);
      const draftCount = Number(core.draft_count) || 0;
      const subCount = Number(core.sub_count) || 0;
      const taxCount = Number(core.tax_count) || 0;
      const pending = countPendingDepreciation(
        (assetsRes.rows || []) as Record<string, unknown>[], targetAsOf
      );
      const retainedAccountId = await getDefaultAccountId(companyId, 'default_retained_earnings');
      const items: FiscalCloseChecklistItem[] = [
        { key: 'trialBalance', ok: diff < 0.01, critical: true, amount: Math.round(diff * 100) / 100 },
        { key: 'drafts', ok: draftCount === 0, critical: false, count: draftCount },
        { key: 'subPeriods', ok: subCount === 0, critical: true, count: subCount },
        { key: 'depreciation', ok: pending.count === 0, critical: true, count: pending.count, amount: pending.amount },
        { key: 'taxPeriods', ok: taxCount === 0, critical: false, count: taxCount },
        { key: 'retainedEarnings', ok: !!retainedAccountId, critical: true },
      ];
      return {
        success: true,
        data: { year, startDate, endDate, ready: items.filter((i) => i.critical).every((i) => i.ok), items },
      };
    }
    const items: FiscalCloseChecklistItem[] = [];

    const trial = await adapter.query(
      `SELECT COALESCE(SUM(je.debit - je.credit), 0) AS diff
         FROM journal_entries je JOIN transactions t ON t.id = je.transaction_id
        WHERE je.company_id = $1::uuid AND t.company_id = $1::uuid AND t.status = 'posted'
          AND t.date >= $2::date AND t.date < ($3::date + INTERVAL '1 day')`,
      [companyId, startDate, endDate]
    );
    const diff = trial.success ? Math.abs(Number((trial.rows?.[0] as Record<string, unknown> | undefined)?.diff) || 0) : Number.NaN;
    items.push({ key: 'trialBalance', ok: trial.success && diff < 0.01, critical: true, amount: Number.isNaN(diff) ? 0 : Math.round(diff * 100) / 100 });

    const drafts = await adapter.query(
      `SELECT COUNT(*)::int AS cnt FROM transactions
        WHERE company_id = $1::uuid AND status = 'draft'
          AND date >= $2::date AND date < ($3::date + INTERVAL '1 day')`,
      [companyId, startDate, endDate]
    );
    const draftCount = drafts.success ? Number((drafts.rows?.[0] as Record<string, unknown> | undefined)?.cnt) || 0 : 0;
    items.push({ key: 'drafts', ok: drafts.success && draftCount === 0, critical: false, count: draftCount });

    const subs = await adapter.query(
      `SELECT COUNT(*)::int AS cnt FROM accounting_periods
        WHERE company_id = $1::uuid AND year = $2 AND period_type <> 'annual' AND status <> 'closed'`,
      [companyId, year]
    );
    const subCount = subs.success ? Number((subs.rows?.[0] as Record<string, unknown> | undefined)?.cnt) || 0 : 0;
    items.push({ key: 'subPeriods', ok: subs.success && subCount === 0, critical: true, count: subCount });

    const assets = await adapter.query(
      `SELECT cost, salvage_value, useful_life_months, method, purchase_date, accumulated_depreciation
         FROM fixed_assets WHERE company_id = $1::uuid AND status = 'active' AND purchase_date <= $2::date`,
      [companyId, endDate]
    );
    const pending = assets.success
      ? countPendingDepreciation((assets.rows || []) as Record<string, unknown>[], targetAsOf)
      : { count: 0, amount: 0 };
    const pendingDepreciation = pending.count;
    const pendingAmount = pending.amount;
    items.push({ key: 'depreciation', ok: assets.success && pendingDepreciation === 0, critical: true, count: pendingDepreciation, amount: pendingAmount });

    const tax = await adapter.query(
      `SELECT COUNT(*)::int AS cnt FROM tax_periods
        WHERE company_id = $1::uuid AND start_date <= $2::date AND end_date >= $3::date AND status = 'open'`,
      [companyId, endDate, startDate]
    );
    const taxCount = tax.success ? Number((tax.rows?.[0] as Record<string, unknown> | undefined)?.cnt) || 0 : 0;
    items.push({ key: 'taxPeriods', ok: tax.success && taxCount === 0, critical: false, count: taxCount });

    const retainedAccountId = await getDefaultAccountId(companyId, 'default_retained_earnings');
    items.push({ key: 'retainedEarnings', ok: !!retainedAccountId, critical: true });

    return {
      success: true,
      data: { year, startDate, endDate, ready: items.filter((i) => i.critical).every((i) => i.ok), items },
    };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'Checklist failed' };
  }
}

/**
 * Close a fiscal year: post the CLS-YYYY closing JE (revenue/expense →
 * retained earnings) and flip the period to closed — atomically.
 * Idempotent-ish: an existing CLS reference heals an open period; a
 * closed period refuses a second close.
 */
export async function closeFiscalYear(
  companyId: string,
  year: number,
  userId: string
): Promise<{ success: boolean; data?: { reference: string; net: number }; error?: string }> {
  try {
    const v = validateInput(companyIdSchema, companyId);
    if (!v.success) return { success: false, error: v.error };
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return { success: false, error: 'Invalid fiscal year' };
    }
    const adapter = await getDbAdapter();
    const { startDate, endDate } = await getFiscalYearBounds(companyId, year, adapter);
    const today = toDateString(new Date()) || '';
    if (endDate > today) {
      return { success: false, error: 'Cannot close a fiscal year that has not ended yet' };
    }
    // Out-of-order guard: no later closed year may exist.
    const later = await probePeriodGuard('laterClosed', companyId, year, adapter);
    if (!later.success) return { success: false, error: later.error };
    if (later.rows?.length) {
      return { success: false, error: `Cannot close ${year} — fiscal year ${String(later.rows[0].year)} is already closed` };
    }
    // Sequential guard: no earlier OPEN year may remain — closes run oldest-first.
    const earlier = await probePeriodGuard('earlierOpen', companyId, year, adapter);
    if (!earlier.success) return { success: false, error: earlier.error };
    if (earlier.rows?.length) {
      return { success: false, error: `Cannot close ${year} — fiscal year ${String(earlier.rows[0].year)} is still open. Close years oldest-first` };
    }
    // Sub-period discipline: if this year was broken into months/quarters,
    // they must be finally closed first (oldest-first) — the annual flip
    // alone would leave open sub-rows that look postable in the UI.
    const openSubs = await probePeriodGuard('openSubperiod', companyId, year, adapter);
    if (!openSubs.success) return { success: false, error: openSubs.error };
    if (openSubs.rows?.length && String(openSubs.rows[0].status) === 'open') {
      return { success: false, error: `Cannot close ${year} — sub-periods of this year are still open. Close them oldest-first` };
    }
    const reference = `CLS-${year}`;
    const existing = await probeClsExists(companyId, reference, adapter);
    if (!existing.success) return { success: false, error: existing.error };
    const preview = await previewFiscalClose(companyId, year);
    if (!preview.success || !preview.data) return { success: false, error: preview.error };
    const { net, lines, retainedAccountId } = preview.data;
    if (!retainedAccountId) {
      return { success: false, error: 'Retained-earnings account is not configured (default_retained_earnings)' };
    }
    // Re-close after a reopen: a CLS JE already exists, but postings made
    // while the year was reopened are NOT in it — healing that case with a
    // bare flip would leave the new P&L activity unclosed forever. Compute
    // the delta between the full preview and what prior CLS journals
    // already closed, and post ONLY the delta (CLS-YYYY-2, …). Legacy data
    // whose CLS legs cannot be read falls back to the heal-only flip.
    let closingReference = reference;
    let closingLines = lines;
    let closingNet = net;
    let healOnly = false;
    if (existing.rows?.length) {
      const clsProbe = await probeClsLegsAndRefs(companyId, reference, adapter);
      if (!clsProbe.success) return { success: false, error: clsProbe.error };
      const legs = new Map<string, { dr: number; cr: number }>();
      for (const r of clsProbe.legs || []) {
        legs.set(String(r.account_id), { dr: Number(r.dr) || 0, cr: Number(r.cr) || 0 });
      }
      if (!legs.size) {
        healOnly = true;
      } else {
        const deltaLines: ClosePreviewLine[] = [];
        let deltaNet = 0;
        for (const l of lines) {
          const signed = l.type === 'revenue' ? l.debit - l.credit : l.credit - l.debit;
          const leg = legs.get(l.accountId);
          const closedSigned = leg ? (l.type === 'revenue' ? leg.dr - leg.cr : leg.cr - leg.dr) : 0;
          const delta = Math.round((signed - closedSigned) * 100) / 100;
          if (Math.abs(delta) < 0.005) continue;
          if (l.type === 'revenue') deltaNet += delta;
          else deltaNet -= delta;
          const debitNormal = l.type === 'revenue' ? delta > 0 : delta < 0;
          deltaLines.push({
            ...l,
            debit: debitNormal ? Math.abs(delta) : 0,
            credit: debitNormal ? 0 : Math.abs(delta),
          });
        }
        if (!deltaLines.length) {
          healOnly = true;
        } else {
          const seq = (clsProbe.refs || []).filter((r) => String(r.reference || '')).length + 1;
          closingReference = `${reference}-${Math.max(2, seq)}`;
          closingLines = deltaLines;
          closingNet = Math.round(deltaNet * 100) / 100;
        }
      }
    }
    const statements: Array<{ sql: string; params?: unknown[] }> = [];
    // Serialize concurrent closers of the same year: ensure the row exists,
    // then lock it — a second closer blocks here until the first commits,
    // then sees the flipped status via the already-closed check above on
    // retry. (The pre-transaction check alone races.)
    statements.push({
      sql: `INSERT INTO accounting_periods (company_id, year, start_date, end_date, status)
            VALUES ($1::uuid, $2, $3::date, $4::date, 'open')
            ON CONFLICT (company_id, year) DO NOTHING`,
      params: [companyId, year, startDate, endDate],
    });
    statements.push({
      sql: `SELECT id FROM accounting_periods WHERE company_id = $1::uuid AND year = $2 FOR UPDATE`,
      params: [companyId, year],
    });
    if (healOnly) {
      // Heal: the closing JE fully covers the preview (or its legs are
      // unreadable legacy data) but the period never flipped.
      statements.push({
        sql: `UPDATE accounting_periods SET status = 'closed', closed_at = NOW(), updated_at = NOW()
              WHERE company_id = $1::uuid AND year = $2 AND status = 'open'`,
        params: [companyId, year],
      });
    } else if (closingLines.length > 0) {
      const entries = [
        ...closingLines.map((l) => ({
          accountId: l.accountId,
          debit: l.debit,
          credit: l.credit,
          memo: `إقفال ${year} - ${l.code}`,
        })),
        // Retained leg = the plug that balances the entry (Cr on profit).
        // Skipped when net is exactly zero (revenue == expense balances alone).
        ...(closingNet !== 0
          ? [{
              accountId: retainedAccountId,
              debit: closingNet < 0 ? Math.abs(closingNet) : 0,
              credit: closingNet > 0 ? closingNet : 0,
              memo: `صافي نتيجة ${year}`,
            }]
          : []),
      ];
      const total = Math.round(entries.reduce((s, e) => s + e.debit, 0) * 100) / 100;
      statements.push(
        buildJournalEntryStatement(companyId, {
          reference: closingReference,
          description: `قيد إقفال السنة المالية ${year}`,
          date: endDate,
          totalAmount: total,
          entries,
        })
      );
      statements.push({
        sql: `INSERT INTO accounting_periods (company_id, year, period_type, start_date, end_date, status, closed_at)
              VALUES ($1::uuid, $2, 'annual', $3::date, $4::date, 'closed', NOW())
              ON CONFLICT (company_id, start_date, end_date) DO UPDATE SET status = 'closed', closed_at = NOW(), updated_at = NOW()`,
        params: [companyId, year, startDate, endDate],
      });
    } else {
      // Zero-activity year: flip without a JE.
      statements.push({
        sql: `INSERT INTO accounting_periods (company_id, year, period_type, start_date, end_date, status, closed_at)
              VALUES ($1::uuid, $2, 'annual', $3::date, $4::date, 'closed', NOW())
              ON CONFLICT (company_id, start_date, end_date) DO UPDATE SET status = 'closed', closed_at = NOW(), updated_at = NOW()`,
        params: [companyId, year, startDate, endDate],
      });
    }
    // Already closed with its JE → refuse a second close.
    const period = await probeAnnualPeriodStatus(companyId, year, adapter);
    if (period.success && period.rows?.[0] && String(period.rows[0].status) === 'closed' && existing.rows?.length) {
      return { success: false, error: `Fiscal year ${year} is already closed` };
    }
    const result = await runTransaction(statements);
    if (!result.success) return { success: false, error: result.error };
    await logAudit({
      companyId,
      userId: safeUserId(userId) || 'system',
      action: 'post',
      tableName: 'accounting_periods',
      recordId: `${year}`,
      newValues: { year, reference: closingReference, net: closingNet },
    });
    return { success: true, data: { reference: closingReference, net: closingNet } };
  } catch (e) {
    return { success: false, error: String(e) };
  }
}

/**
 * Reopen a closed fiscal year (audited, terminal reversal of closeFiscalYear).
 * The CLS-YYYY journal entry is NOT deleted — it stays in the ledger as the
 * audit trail; postings dated inside the year become allowed again. Reopening
 * a year while a LATER year is closed is refused (would silently unbalance
 * retained-earnings sequencing).
 */
export async function reopenAccountingPeriod(
  companyId: string,
  year: number,
  userId: string,
  reason?: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const v = validateInput(companyIdSchema, companyId);
    if (!v.success) return { success: false, error: v.error };
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return { success: false, error: 'Invalid fiscal year' };
    }
    const adapter = await getDbAdapter();
    const { startDate, endDate } = await getFiscalYearBounds(companyId, year, adapter);
    const row = await probeClosedAnnualPeriodId(companyId, startDate, endDate, adapter);
    if (!row.success) return { success: false, error: row.error };
    const id = row.rows?.[0]?.id;
    if (!id) return { success: false, error: `Fiscal year ${year} is not closed` };
    return reopenAccountingPeriodById(companyId, String(id), userId, reason);
  } catch (e) {
    return { success: false, error: String(e) };
  }
}

/**
 * Close one sub-period (monthly / quarterly / half) — soft or final.
 * Annual + final delegates to closeFiscalYear (the CLS journal path).
 * Sequential both ways: no earlier OPEN period may remain, and reopening
 * refuses while a LATER period is closed (newest-first).
 */
export async function closeAccountingPeriod(
  companyId: string,
  periodId: string,
  userId: string,
  mode: 'soft' | 'final' = 'final'
): Promise<{ success: boolean; error?: string }> {
  try {
    const idv = validateInput(idCompanySchema, { id: periodId, companyId });
    if (!idv.success) return { success: false, error: idv.error };
    const adapter = await getDbAdapter();
    // Phase-56: typed-RPC reads/flips on desktop (fallbacks below).
    let row: Record<string, unknown> | undefined;
    if (isElectronPg() && periodsRpcReady('periodById')) {
      const byIdRes = (await accountingRpc()!.periodById!({ id: periodId })) as PeriodRpcEnvelope;
      if (!byIdRes.success) return { success: false, error: byIdRes.error };
      row = byIdRes.rows?.[0] as Record<string, unknown> | undefined;
    } else {
      const cur = await adapter.query(
        `SELECT id, year, period_type, start_date, end_date, status
           FROM accounting_periods WHERE id = $1::uuid AND company_id = $2::uuid`,
        [periodId, companyId]
      );
      if (!cur.success) return { success: false, error: cur.error };
      row = cur.rows?.[0] as Record<string, unknown> | undefined;
    }
    if (!row) return { success: false, error: 'Accounting period not found' };
    const target: AccountingPeriodStatus = mode === 'soft' ? 'soft_closed' : 'closed';
    if (String(row.status) === target) return { success: true };
    if (String(row.status) === 'closed') return { success: false, error: 'Period is already finally closed' };
    if (String(row.period_type || 'annual') === 'annual' && mode === 'final') {
      return closeFiscalYear(companyId, Number(row.year), userId);
    }
    const end = toDateString(row.end_date) || '';
    const earlier = await probeSubperiodGuard('earlierOpenByEnd', companyId, end, adapter);
    if (!earlier.success) return { success: false, error: earlier.error };
    if (earlier.rows?.length) {
      return { success: false, error: 'Cannot close — an earlier period is still open. Close oldest-first' };
    }
    // soft_closed → closed (final) is a legal promotion: the old
    // `status = 'open'` guard matched zero rows yet reported success.
    if (isElectronPg() && periodsRpcReady('setPeriodStatus')) {
      const updRes = (await accountingRpc()!.setPeriodStatus!({ id: periodId, status: target })) as PeriodRpcEnvelope;
      if (!updRes.success) return { success: false, error: updRes.error };
    } else {
      const res = await adapter.query(
        `UPDATE accounting_periods SET status = $1, closed_at = NOW(), updated_at = NOW()
          WHERE id = $2::uuid AND company_id = $3::uuid
            AND (status = 'open' OR (status = 'soft_closed' AND $1 = 'closed'))`,
        [target, periodId, companyId]
      );
      if (!res.success) return { success: false, error: res.error };
    }
    await logAudit({
      companyId,
      userId: safeUserId(userId) || 'system',
      action: 'post',
      tableName: 'accounting_periods',
      recordId: periodId,
      newValues: { periodId, status: target, mode },
    });
    return { success: true };
  } catch (e) {
    return { success: false, error: String(e) };
  }
}

/**
 * Reopen one period by id (soft or final). Newest-first: a LATER closed
 * period blocks the reopen. The closing journal (if any) is never deleted.
 */
export async function reopenAccountingPeriodById(
  companyId: string,
  periodId: string,
  userId: string,
  reason?: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const idv = validateInput(idCompanySchema, { id: periodId, companyId });
    if (!idv.success) return { success: false, error: idv.error };
    const adapter = await getDbAdapter();
    let row: Record<string, unknown> | undefined;
    if (isElectronPg() && periodsRpcReady('periodById')) {
      const byIdRes = (await accountingRpc()!.periodById!({ id: periodId })) as PeriodRpcEnvelope;
      if (!byIdRes.success) return { success: false, error: byIdRes.error };
      row = byIdRes.rows?.[0] as Record<string, unknown> | undefined;
    } else {
      const cur = await adapter.query(
        `SELECT end_date, status FROM accounting_periods WHERE id = $1::uuid AND company_id = $2::uuid`,
        [periodId, companyId]
      );
      if (!cur.success) return { success: false, error: cur.error };
      row = cur.rows?.[0] as Record<string, unknown> | undefined;
    }
    if (!row) return { success: false, error: 'Accounting period not found' };
    if (String(row.status) === 'open') return { success: true };
    const end = toDateString(row.end_date) || '';
    const wasFinal = String(row.status) === 'closed';
    const later = await probeSubperiodGuard('laterClosedByEnd', companyId, end, adapter);
    if (!later.success) return { success: false, error: later.error };
    if (later.rows?.length) {
      return { success: false, error: 'Cannot reopen — a later period is closed. Reopen newest-first' };
    }
    if (isElectronPg() && periodsRpcReady('reopenPeriodStatus')) {
      const updRes = (await accountingRpc()!.reopenPeriodStatus!({ id: periodId })) as PeriodRpcEnvelope;
      if (!updRes.success) return { success: false, error: updRes.error };
    } else {
      const res = await adapter.query(
        `UPDATE accounting_periods SET status = 'open', closed_at = NULL, updated_at = NOW()
          WHERE id = $1::uuid AND company_id = $2::uuid AND status <> 'open'`,
        [periodId, companyId]
      );
      if (!res.success) return { success: false, error: res.error };
    }
    await logAudit({
      companyId,
      userId: safeUserId(userId) || 'system',
      action: 'update',
      tableName: 'accounting_periods',
      recordId: periodId,
      newValues: { periodId, status: 'open', reopened: true, wasFinal, reason: (reason || '').trim() || undefined },
    });
    return { success: true };
  } catch (e) {
    return { success: false, error: String(e) };
  }
}
