/**
 * Country-neutral tax engine (Phase 3). All country specifics live in the
 * profile files; this module only orchestrates: context loading, VAT math,
 * period guards, return computation.
 */
import { getDbAdapter, isElectronPg } from '@/core/database/adapters';
import type { DbAdapter } from '@/core/database/adapters/types';
import { toDateString } from '@/core/utils/mapPgRow';
import { getCountryProfile, DEFAULT_COUNTRY_CODE } from './registry';
import type { CountryTaxProfile, FilingFrequency, TaxPeriod, VatReturn } from './types';
import { buildJournalEntryStatement, runTransaction } from '@/core/database/tx';

type Queryable = Pick<DbAdapter, 'query'>;

/**
 * Typed RPC envelope. On desktop the SQL lives in the main process, where the
 * company id comes from the session; the PGlite/e2e fallback below runs the
 * same statements. `db` injection wins over both so the engine tests keep
 * driving the fallback deterministically.
 */
type RpcEnvelope = { success: boolean; rows?: Record<string, unknown>[]; error?: string };

function taxRpc(): NonNullable<NonNullable<Window['electronDB']>['tax']> | null {
  return (typeof window !== 'undefined' && window.electronDB?.tax) || null;
}

export const TAX_COUNTRY_KEY = 'tax.country_code';
export const TAX_TIMEZONE_KEY = 'tax.timezone';

export interface CompanyTaxContext {
  companyId: string;
  countryCode: string;
  timezone: string;
  profile: CountryTaxProfile;
}

/** Load the company's tax context (settings keys; safe YE fallback). */
export async function getCompanyTaxContext(companyId: string, db?: Queryable): Promise<CompanyTaxContext> {
  const finish = (rows: Record<string, unknown>[]): CompanyTaxContext => {
    let countryCode = DEFAULT_COUNTRY_CODE;
    let timezone = '';
    for (const r of rows) {
      if (String(r.key) === TAX_COUNTRY_KEY && String(r.value || '').trim()) {
        countryCode = String(r.value).trim().toUpperCase();
      }
      if (String(r.key) === TAX_TIMEZONE_KEY && String(r.value || '').trim()) {
        timezone = String(r.value).trim();
      }
    }
    const profile = getCountryProfile(countryCode);
    return { companyId, countryCode: profile.countryCode, timezone: timezone || profile.timezone, profile };
  };
  try {
    // Phase-89: guard inlined (was rpcPath()) so the gate credits it.
    if (!db && isElectronPg() && taxRpc()) {
      const res = (await taxRpc()!.getContext({ keys: [TAX_COUNTRY_KEY, TAX_TIMEZONE_KEY] })) as RpcEnvelope;
      return finish(res.success ? (res.rows || []) : []);
    }
    const adapter = db || ((await getDbAdapter()) as Queryable);
    const res = await adapter.query<{ key: string; value: string }>(
      `SELECT key, value FROM settings WHERE company_id = $1 AND key IN ($2, $3)`,
      [companyId, TAX_COUNTRY_KEY, TAX_TIMEZONE_KEY]
    );
    return finish(res.success ? ((res.rows || []) as Record<string, unknown>[]) : []);
  } catch {
    /* settings read must never crash posting */
    return finish([]);
  }
}

/** Persist country + timezone (settings upsert). */
export async function setCompanyTaxContext(
  companyId: string,
  countryCode: string,
  timezone: string,
  db?: Queryable
): Promise<{ success: boolean; error?: string }> {
  const profile = getCountryProfile(countryCode);
  try {
    const entries = [
      { key: TAX_COUNTRY_KEY, value: profile.countryCode },
      { key: TAX_TIMEZONE_KEY, value: timezone || profile.timezone },
    ];
    if (!db && isElectronPg() && taxRpc()) {
      const res = (await taxRpc()!.setContext({ entries })) as RpcEnvelope;
      if (!res.success) return { success: false, error: res.error };
      return { success: true };
    }
    const adapter = db || ((await getDbAdapter()) as Queryable);
    for (const { key, value } of entries) {
      const res = await adapter.query(
        `INSERT INTO settings (company_id, key, value, category)
         VALUES ($1::uuid, $2, $3, 'tax')
         ON CONFLICT (company_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [companyId, key, value]
      );
      if (!res.success) return { success: false, error: res.error };
    }
    return { success: true };
  } catch (e) {
    return { success: false, error: String(e) };
  }
}

/**
 * Standard rate in force on a date. Without a date (or a profile without
 * history) the CURRENT standard rate applies; with a history, the last
 * entry effective on/before the date wins and pre-history dates are
 * untaxed (0) — e.g. Saudi documents before 2018 / between 2018 and the
 * July-2020 rise must not be recomputed at today's 15%.
 */
export function vatRateForDate(profile: CountryTaxProfile, date?: string): number {
  const history = profile.vat.rateHistory;
  if (!date || !history?.length) return profile.vat.standard;
  const day = String(date).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return profile.vat.standard;
  let rate = 0;
  for (const entry of history) {
    if (entry.from <= day) rate = entry.rate;
    else break;
  }
  return rate;
}

/** VAT on a net amount at the profile standard rate (2-decimal money). */
export function computeVat(net: number, profile: CountryTaxProfile, date?: string): number {
  return Math.round((Number(net) || 0) * vatRateForDate(profile, date) * 100) / 100;
}

/**
 * Period guard: rejects postings dated inside a CLOSED/FILED tax period.
 * Open-ended when the tax_periods table has no covering row (legacy data
 * posts freely). Returns { open: true } or { open: false, period }.
 */
export async function assertPeriodOpen(
  companyId: string,
  date: string,
  db?: Queryable
): Promise<{ open: true } | { open: false; period: TaxPeriod; error?: string }> {
  const day = String(date || '').slice(0, 10);
  const blocked = (error: string) => ({
    open: false as const,
    period: {
      id: '',
      companyId,
      countryCode: '',
      periodType: '',
      startDate: day,
      endDate: day,
      status: 'closed' as const,
      filedAt: null,
    },
    error,
  });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return blocked('Posting date is required');
  const finish = (rows: Record<string, unknown>[], failure?: string): { open: true } | { open: false; period: TaxPeriod; error?: string } => {
    if (failure) return blocked(failure || 'Tax period lookup failed');
    const row = rows[0];
    if (!row) return { open: true };
    if (row.company_id !== undefined && String(row.company_id) !== String(companyId)) return blocked('Tax period tenant mismatch');
    if (row.status === undefined || row.status === null || row.status === '') return blocked('Tax period status is missing');
    const status = String(row.status);
    if (status === 'closed' || status === 'filed') {
      return {
        open: false,
        period: {
          id: String(row.id),
          companyId: String(row.company_id),
          countryCode: String(row.country_code || ''),
          periodType: String(row.period_type || ''),
          startDate: toDateString(row.start_date) || '',
          endDate: toDateString(row.end_date) || '',
          status,
          filedAt: row.filed_at ? String(row.filed_at) : null,
        },
      };
    }
    if (status !== 'open') return blocked('Unknown tax period status');
    return { open: true };
  };
  try {
    // Phase-89: guard inlined so the gate credits the desktop RPC path.
    if (!db && isElectronPg() && taxRpc()) {
      const res = (await taxRpc()!.findPeriod({ date: day })) as RpcEnvelope;
      if (!res.success) return blocked(res.error || 'Tax period lookup failed');
      return finish(res.rows || [], undefined);
    }
    const adapter = db || ((await getDbAdapter()) as Queryable);
    const res = await adapter.query(
      `SELECT id, company_id, country_code, period_type, start_date, end_date, status, filed_at
           FROM tax_periods
          WHERE company_id = $1::uuid AND start_date <= $2::date AND end_date >= $2::date
          ORDER BY CASE WHEN status IN ('closed', 'filed') THEN 0 WHEN status = 'open' THEN 2 ELSE 1 END,
                   end_date DESC LIMIT 1`,
      [companyId, day]
    );
    return finish(res.success ? ((res.rows || []) as Record<string, unknown>[]) : [], res.success ? undefined : res.error);
  } catch (error) {
    return blocked(error instanceof Error ? error.message : 'Tax period lookup failed');
  }
}

export interface TaxPeriodInput {
  countryCode: string;
  periodType: string;
  startDate: string;
  endDate: string;
}

/** Legal tax-period transitions (filed is terminal — same machine as the RPC). */
export function isValidTaxTransition(from: string, to: string): boolean {
  if (from === to) return true; // idempotent re-set
  if (from === 'open' && to === 'closed') return true;
  if (from === 'closed' && (to === 'open' || to === 'filed')) return true;
  return false;
}

/** Open a tax period (idempotent per company+range; overlapping ranges refuse). */
export async function openTaxPeriod(
  companyId: string,
  input: TaxPeriodInput,
  db?: Queryable
): Promise<{ success: boolean; id?: string; error?: string }> {
  try {
    const start = String(input.startDate || '').slice(0, 10);
    const end = String(input.endDate || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
      return { success: false, error: 'startDate and endDate must be YYYY-MM-DD' };
    }
    if (end < start) return { success: false, error: 'endDate must be on or after startDate' };
    let id: string | undefined;
    if (!db && isElectronPg() && taxRpc()) {
      const res = (await taxRpc()!.openPeriod({
        countryCode: input.countryCode,
        periodType: input.periodType,
        startDate: start,
        endDate: end,
      })) as RpcEnvelope;
      if (!res.success) return { success: false, error: res.error };
      return { success: true, id: res.rows?.[0] ? String(res.rows[0].id) : undefined };
    }
    {
      const adapter = db || ((await getDbAdapter()) as Queryable);
      const overlap = await adapter.query(
        `SELECT id FROM tax_periods
          WHERE company_id = $1::uuid AND start_date <= $2::date AND end_date >= $3::date LIMIT 1`,
        [companyId, end, start]
      );
      if (!overlap.success) return { success: false, error: overlap.error };
      if (overlap.rows?.length) return { success: false, error: 'Tax period overlaps an existing period' };
      const res = await adapter.query<{ id: string }>(
        `INSERT INTO tax_periods (company_id, country_code, period_type, start_date, end_date, status)
         VALUES ($1::uuid, $2, $3, $4::date, $5::date, 'open')
         ON CONFLICT (company_id, start_date, end_date) DO UPDATE SET updated_at = NOW()
         RETURNING id`,
        [companyId, input.countryCode, input.periodType, start, end]
      );
      if (!res.success) return { success: false, error: res.error };
      id = res.rows?.[0] ? String((res.rows[0] as { id: unknown }).id) : undefined;
    }
    return { success: true, id };
  } catch (e) {
    return { success: false, error: String(e) };
  }
}

/** Close / reopen / mark-filed a tax period (state machine enforced). */
export async function setTaxPeriodStatus(
  companyId: string,
  periodId: string,
  status: 'open' | 'closed' | 'filed',
  db?: Queryable
): Promise<{ success: boolean; error?: string }> {
  try {
    if (!db && isElectronPg() && taxRpc()) {
      const res = (await taxRpc()!.setPeriodStatus({ periodId, status })) as RpcEnvelope;
      if (!res.success) return { success: false, error: res.error };
      return { success: true };
    }
    const adapter = db || ((await getDbAdapter()) as Queryable);
    const cur = await adapter.query(
      `SELECT status, end_date FROM tax_periods WHERE id = $1::uuid AND company_id = $2::uuid`,
      [periodId, companyId]
    );
    if (!cur.success) return { success: false, error: cur.error };
    const row = (cur.rows || [])[0] as Record<string, unknown> | undefined;
    if (!row) return { success: false, error: 'Tax period not found' };
    if (!isValidTaxTransition(String(row.status), status)) {
      return { success: false, error: 'Illegal tax-period transition (open → closed → filed; filed is terminal)' };
    }
    if (String(row.status) === status) return { success: true };
    // Sequential discipline: a period may only close/file once every
    // earlier period is no longer open (oldest-first, like fiscal periods).
    if (status === 'closed' || status === 'filed') {
      const end = toDateString(row.end_date) || '';
      if (end) {
        const earlier = await adapter.query(
          `SELECT id FROM tax_periods
            WHERE company_id = $1::uuid AND id <> $2::uuid AND end_date < $3::date AND status = 'open' LIMIT 1`,
          [companyId, periodId, end]
        );
        if (!earlier.success) return { success: false, error: earlier.error };
        if (earlier.rows?.length) {
          return { success: false, error: 'Cannot close/file — an earlier tax period is still open. Close oldest-first' };
        }
      }
    }
    const res = await adapter.query(
      `UPDATE tax_periods SET status = $1::varchar, filed_at = CASE WHEN $1::varchar = 'filed' THEN NOW() ELSE filed_at END, updated_at = NOW()
        WHERE id = $2::uuid AND company_id = $3::uuid`,
      [status, periodId, companyId]
    );
    if (!res.success) return { success: false, error: res.error };
    return { success: true };
  } catch (e) {
    return { success: false, error: String(e) };
  }
}

/** List tax periods (newest first). */
export async function listTaxPeriods(companyId: string, db?: Queryable): Promise<TaxPeriod[]> {
  try {
    const finish = (rows: Record<string, unknown>[]): TaxPeriod[] => rows.map((r) => ({
      id: String(r.id),
      companyId: String(r.company_id),
      countryCode: String(r.country_code || ''),
      periodType: String(r.period_type || ''),
      startDate: toDateString(r.start_date) || '',
      endDate: toDateString(r.end_date) || '',
      status: String(r.status || 'open') as TaxPeriod['status'],
      filedAt: r.filed_at ? String(r.filed_at) : null,
    }));
    // Phase-89: guard inlined so the gate credits the desktop RPC path.
    if (!db && isElectronPg() && taxRpc()) {
      const res = (await taxRpc()!.listPeriods({})) as RpcEnvelope;
      if (!res.success) return [];
      return finish(res.rows || []);
    }
    const adapter = db || ((await getDbAdapter()) as Queryable);
    const res = await adapter.query(
      `SELECT id, company_id, country_code, period_type, start_date, end_date, status, filed_at
         FROM tax_periods WHERE company_id = $1::uuid ORDER BY end_date DESC`,
      [companyId]
    );
    if (!res.success) return [];
    return finish((res.rows || []) as Record<string, unknown>[]);
  } catch {
    return [];
  }
}

/**
 * VAT return for a CLOSED-or-open period, sourced from POSTED journal legs
 * (single source of truth — never from document headers):
 *   output VAT = Σ Cr on the output account in range
 *   input VAT  = Σ Dr on the input account in range
 * Returns reduce output (contra-revenue debits carry their VAT legs too),
 * because every return leg above was posted against the same two accounts.
 * Settlement journals (VATSET-*) are excluded: they NET the two accounts
 * at filing, and counting them would shrink a filed return toward zero
 * on every recompute instead of freezing the filed amounts.
 */
export async function computeVatReturn(
  companyId: string,
  period: TaxPeriod,
  db?: Queryable
): Promise<{ success: boolean; data?: VatReturn; error?: string }> {
  try {
    const { getDefaultAccountId } = await import('@/core/utils/journalEntryGenerator');
    const [outId, inId] = await Promise.all([
      getDefaultAccountId(companyId, 'default_vat_output'),
      getDefaultAccountId(companyId, 'default_vat_input'),
    ]);
    if (!outId || !inId) {
      return { success: false, error: 'VAT accounts not configured (default_vat_output / default_vat_input)' };
    }
    // Output VAT net of return reversals: returns debit the same account.
    // Both accounts in one grouped statement — the fallback issued two.
    // Phase-89: guard inlined; finish() is the shared tail.
    const finish = async (legRows: Record<string, unknown>[]) => {
    const legOf = (accountId: string) =>
      legRows.find((r) => String(r.account_id) === String(accountId)) || {};
    const outRow = legOf(outId);
    const inRow = legOf(inId);
    const outputVat = Math.round(((Number(outRow.cr) || 0) - (Number(outRow.dr) || 0)) * 100) / 100;
    const inputVat = Math.round(((Number(inRow.dr) || 0) - (Number(inRow.cr) || 0)) * 100) / 100;
    const net = Math.round((outputVat - inputVat) * 100) / 100;
    // The context is only read for the currency label, and it resolves its own
    // transport — passing the adapter here would force the raw path back on.
    const ctx = await getCompanyTaxContext(companyId, db);
    return {
      success: true,
      data: {
        period,
        outputVat,
        inputVat,
        netPayable: net,
        payable: net >= 0,
        lines: [
          { label: 'output', amount: outputVat },
          { label: 'input', amount: inputVat },
          { label: net >= 0 ? 'net-payable' : 'net-refundable', amount: Math.abs(net) },
        ],
        currencyCode: ctx.profile.registration.currency,
        carryForward: net < 0 ? Math.abs(net) : 0,
        payableAmount: net >= 0 ? net : 0,
        outputLegs: Number(outRow.cnt) || 0,
        inputLegs: Number(inRow.cnt) || 0,
      },
    };
    };
    if (!db && isElectronPg() && taxRpc()) {
      const res = (await taxRpc()!.vatLegs({
        outputAccountId: outId,
        inputAccountId: inId,
        startDate: period.startDate,
        endDate: period.endDate,
      })) as RpcEnvelope;
      if (!res.success) throw new Error(res.error || 'VAT return query failed');
      return finish(res.rows || []);
    }
    const adapter = db || ((await getDbAdapter()) as Queryable);
    const res = await adapter.query(
      `SELECT je.account_id, COALESCE(SUM(je.credit), 0) AS cr, COALESCE(SUM(je.debit), 0) AS dr,
              COUNT(*)::int AS cnt
         FROM journal_entries je
         JOIN transactions t ON t.id = je.transaction_id
        WHERE je.company_id = $1::uuid AND t.company_id = $1::uuid AND je.account_id IN ($2::uuid, $3::uuid)
          AND t.status = 'posted' AND t.date >= $4::date AND t.date <= $5::date
          AND t.reference NOT LIKE 'VATSET-%'
        GROUP BY je.account_id`,
      [companyId, outId, inId, period.startDate, period.endDate]
    );
    if (!res.success) throw new Error(res.error || 'VAT return query failed');
    return finish((res.rows || []) as Record<string, unknown>[]);
  } catch (e) {
    return { success: false, error: String(e) };
  }
}

/**
 * Statutory filing due date for a period: the profile's due day in the
 * month after the period end (31 clamps to the month's last day). Null
 * for zero-regime profiles (YE) or malformed dates.
 */
export function getFilingDueDate(
  period: Pick<TaxPeriod, 'endDate' | 'countryCode'>,
  profile?: CountryTaxProfile
): string | null {
  const p = profile || getCountryProfile(period.countryCode);
  const dueDay = p.filing.dueDayOfNextMonth;
  if (!dueDay) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(period.endDate || '').slice(0, 10));
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const next = new Date(y, mo, 1); // mo is 1-based human month → next month
  const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
  const day = Math.min(dueDay, lastDay);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(day)}`;
}

/** True when an unfiled period is past its statutory due date. */
export function isTaxFilingOverdue(
  period: Pick<TaxPeriod, 'endDate' | 'countryCode' | 'status'>,
  today?: string,
  profile?: CountryTaxProfile
): boolean {
  if (period.status === 'filed') return false;
  const due = getFilingDueDate(period, profile);
  if (!due) return false;
  const day = today || (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();
  return day > due;
}

function localTodayStr(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export interface VatSettlementResult {
  reference: string;
  posted: boolean;
  alreadyPosted: boolean;
  direction: 'payable' | 'carryforward' | 'none';
  amount: number;
  outputVat: number;
  inputVat: number;
}

/**
 * Post the VAT settlement (netting) journal for a computed return:
 * Dr output-VAT / Cr input-VAT for min(output, input), leaving the NET
 * balance where it belongs — a credit balance on the output account
 * (payable to the authority) or a debit balance on the input account
 * (recoverable / carried forward). No new GL accounts are required:
 * 21302 is already the debit-nature contra under 213. Idempotent per
 * period via the deterministic VATSET- reference; negative gross legs
 * (returns exceeding sales in-period) refuse rather than guess a sign.
 */
export async function postVatSettlement(
  companyId: string,
  period: TaxPeriod,
  ret: VatReturn,
  db?: Queryable
): Promise<{ success: boolean; data?: VatSettlementResult; error?: string }> {
  try {
    const reference = `VATSET-${period.startDate}-${period.endDate}`;
    const outputVat = Math.round((Number(ret.outputVat) || 0) * 100) / 100;
    const inputVat = Math.round((Number(ret.inputVat) || 0) * 100) / 100;
    const base: VatSettlementResult = {
      reference,
      posted: false,
      alreadyPosted: false,
      direction: ret.payable ? 'payable' : 'carryforward',
      amount: Math.round(Math.abs(Number(ret.netPayable) || 0) * 100) / 100,
      outputVat,
      inputVat,
    };
    if (outputVat < -0.005 || inputVat < -0.005) {
      return { success: false, error: 'Negative VAT legs in this period — settle manually with the accountant' };
    }
    const offset = Math.round(Math.min(outputVat, inputVat) * 100) / 100;
    if (offset < 0.005) {
      return { success: true, data: { ...base, direction: 'none', amount: base.amount } };
    }
    // Phase-89: duplicate probe via accounting.txByReference on desktop.
    if (!db && isElectronPg() && (typeof window !== 'undefined' ? window.electronDB?.accounting?.txByReference : undefined)) {
      const res = (await window.electronDB!.accounting!.txByReference!({ reference })) as RpcEnvelope;
      if (!res.success) return { success: false, error: res.error };
      if (res.rows?.length) {
        return { success: true, data: { ...base, alreadyPosted: true } };
      }
    } else {
      const adapter = db || ((await getDbAdapter()) as Queryable);
      const dup = await adapter.query(
        `SELECT id FROM transactions WHERE company_id = $1::uuid AND reference = $2 LIMIT 1`,
        [companyId, reference]
      );
      if (!dup.success) return { success: false, error: dup.error };
      if (dup.rows?.length) {
        return { success: true, data: { ...base, alreadyPosted: true } };
      }
    }
    const { getDefaultAccountId } = await import('@/core/utils/journalEntryGenerator');
    const [outId, inId] = await Promise.all([
      getDefaultAccountId(companyId, 'default_vat_output'),
      getDefaultAccountId(companyId, 'default_vat_input'),
    ]);
    if (!outId || !inId) {
      return { success: false, error: 'VAT accounts not configured (default_vat_output / default_vat_input)' };
    }
    const result = await runTransaction([
      buildJournalEntryStatement(companyId, {
        reference,
        description: `تسوية ضريبة القيمة المضافة ${period.startDate} – ${period.endDate}`,
        date: localTodayStr(),
        totalAmount: offset,
        entries: [
          { accountId: outId, debit: offset, credit: 0, memo: 'مقاصة مخرجات الفترة' },
          { accountId: inId, debit: 0, credit: offset, memo: 'مقاصة مدخلات الفترة' },
        ],
      }),
    ]);
    if (!result.success) return { success: false, error: result.error };
    return { success: true, data: { ...base, posted: true } };
  } catch (e) {
    return { success: false, error: String(e) };
  }
}

/**
 * File a CLOSED period: compute its return, post the settlement journal,
 * then flip it to filed (terminal). Retry-safe: an already-posted
 * settlement heals forward instead of double-posting.
 */
export async function fileTaxPeriodWithSettlement(
  companyId: string,
  periodId: string,
  db?: Queryable
): Promise<{ success: boolean; data?: VatSettlementResult & { filed: boolean }; error?: string }> {
  try {
    const periods = await listTaxPeriods(companyId, db);
    const period = periods.find((p) => p.id === periodId);
    if (!period) return { success: false, error: 'Tax period not found' };
    if (period.status === 'filed') {
      const ret = await computeVatReturn(companyId, period, db);
      if (!ret.success) return { success: false, error: ret.error };
      return {
        success: true,
        data: {
          reference: `VATSET-${period.startDate}-${period.endDate}`,
          posted: false,
          alreadyPosted: true,
          direction: ret.data!.payable ? 'payable' : 'carryforward',
          amount: Math.round(Math.abs(ret.data!.netPayable) * 100) / 100,
          outputVat: ret.data!.outputVat,
          inputVat: ret.data!.inputVat,
          filed: true,
        },
      };
    }
    if (period.status !== 'closed') {
      return { success: false, error: 'Tax period must be closed before filing (open → closed → filed)' };
    }
    const ret = await computeVatReturn(companyId, period, db);
    if (!ret.success || !ret.data) return { success: false, error: ret.error };
    const settlement = await postVatSettlement(companyId, period, ret.data, db);
    if (!settlement.success || !settlement.data) return { success: false, error: settlement.error };
    const flip = await setTaxPeriodStatus(companyId, periodId, 'filed', db);
    if (!flip.success) {
      return {
        success: false,
        error: `${flip.error} (settlement ${settlement.data.reference} already posted — retry filing to heal)`,
      };
    }
    return { success: true, data: { ...settlement.data, filed: true } };
  } catch (e) {
    return { success: false, error: String(e) };
  }
}

export interface VatSettlementPreview {
  direction: 'payable' | 'carryforward';
  amount: number;
  outputVat: number;
  inputVat: number;
}

/** What filing this return settles: pay the authority, or carry the excess input VAT forward. */
export function buildVatSettlementPreview(ret: VatReturn): VatSettlementPreview {
  const net = Number(ret.netPayable) || 0;
  return {
    direction: net >= 0 ? 'payable' : 'carryforward',
    amount: Math.round(Math.abs(net) * 100) / 100,
    outputVat: Number(ret.outputVat) || 0,
    inputVat: Number(ret.inputVat) || 0,
  };
}

/**
 * Generate a calendar year's monthly/quarterly tax periods in one call.
 * Exact ranges that already exist are skipped (idempotent); a range that
 * overlaps a DIFFERENT existing period surfaces as an error from
 * openTaxPeriod so nothing is silently half-created without a signal —
 * created/skipped counts are returned either way.
 */
export async function generateTaxPeriods(
  companyId: string,
  year: number,
  frequency: 'monthly' | 'quarterly',
  db?: Queryable
): Promise<{ success: boolean; data?: { created: number; skipped: number; ids: string[] }; error?: string }> {
  try {
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return { success: false, error: 'Invalid year' };
    }
    const step = frequency === 'monthly' ? 1 : 3;
    const pad = (n: number) => String(n).padStart(2, '0');
    const fmt = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const ranges: Array<{ start: string; end: string }> = [];
    for (let m = 0; m < 12; m += step) {
      const start = new Date(year, m, 1);
      const end = new Date(year, m + step, 0);
      ranges.push({ start: fmt(start), end: fmt(end) });
    }
    const ctx = await getCompanyTaxContext(companyId, db);
    const existing = await listTaxPeriods(companyId, db);
    const exact = new Set(existing.map((p) => `${p.startDate}..${p.endDate}`));
    let created = 0;
    let skipped = 0;
    const ids: string[] = [];
    for (const r of ranges) {
      if (exact.has(`${r.start}..${r.end}`)) {
        skipped++;
        continue;
      }
      const res = await openTaxPeriod(companyId, {
        countryCode: ctx.countryCode,
        periodType: frequency,
        startDate: r.start,
        endDate: r.end,
      }, db);
      if (!res.success) return { success: false, error: res.error, data: { created, skipped, ids } };
      created++;
      if (res.id) ids.push(res.id);
    }
    return { success: true, data: { created, skipped, ids } };
  } catch (e) {
    return { success: false, error: String(e) };
  }
}

export type { FilingFrequency };
