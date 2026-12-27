import { getDbAdapter, isElectronPg } from '@/core/database/adapters';
import {
  validateInput,
  companyIdSchema,
  idCompanySchema,
  createFixedAssetSchema,
  updateFixedAssetSchema,
  depreciationRunSchema,
  disposeFixedAssetSchema,
} from '@/core/utils/validation';
import { getDefaultAccountId, getCashBoxAccountId, resolvePostingAccounts } from '@/core/utils/journalEntryGenerator';

/** Resolve the GL accounts depreciation/disposal need (Phase-5 keys). */
export async function resolveDepreciationAccounts(companyId: string): Promise<{
  success: boolean;
  ids?: { fixedAssets: string; accumulated: string; expense: string };
  error?: string;
}> {
  const res = await resolvePostingAccounts(companyId, [
    'default_fixed_assets',
    'default_accumulated_depreciation',
    'default_depreciation_expense',
  ]);
  if (!res.success) return { success: false, error: res.error };
  return {
    success: true,
    ids: {
      fixedAssets: res.ids.default_fixed_assets,
      accumulated: res.ids.default_accumulated_depreciation,
      expense: res.ids.default_depreciation_expense,
    },
  };
}
import { buildJournalEntryStatement, runTransaction } from '@/core/database/tx';
import type { TxStatement } from '@/core/database/tx';
import { toDateString } from '@/core/utils/mapPgRow';
import { safeUserId } from '@/core/utils/userIdValidator';
import { logAudit } from '@/core/utils/auditLogger';
import { getNextDocumentNumber } from '@/core/api';

export type DepreciationMethod = 'straight_line' | 'declining_balance';

export interface FixedAsset {
  id: string;
  companyId: string;
  code: string;
  nameAr: string;
  nameEn?: string;
  category?: string;
  purchaseDate: string;
  cost: number;
  salvageValue: number;
  usefulLifeMonths: number;
  method: DepreciationMethod;
  accumulatedDepreciation: number;
  netBookValue: number;
  status: 'active' | 'disposed';
  disposedAt?: string;
  location?: string;
  custodian?: string;
  serialNumber?: string;
  warrantyExpiry?: string;
  notes?: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Full months from purchaseDate to asOf (floor; 0 when asOf precedes purchase). */
export function monthsElapsed(purchaseDate: string, asOfDate: string): number {
  const [py, pm, pd] = purchaseDate.split('-').map(Number);
  const [ay, am, ad] = asOfDate.split('-').map(Number);
  if ([py, pm, pd, ay, am, ad].some((n) => !Number.isFinite(n))) return 0;
  let months = (ay - py) * 12 + (am - pm);
  if (ad < pd) {
    // Month-end anchor: bought on the last day of a month (e.g. Jan 31), the
    // last day of a shorter month (Feb 28) IS the monthly anniversary —
    // without this a Jan-31 asset loses its February charge forever.
    const asOfMonthEnd = new Date(ay, am, 0).getDate();
    const purchaseMonthEnd = new Date(py, pm, 0).getDate();
    const isMonthEndAnniversary = ad === asOfMonthEnd && pd === purchaseMonthEnd;
    if (!isMonthEndAnniversary) months -= 1;
  }
  return Math.max(0, months);
}

export interface DepreciationBasis {
  cost: number;
  salvageValue: number;
  usefulLifeMonths: number;
  method: DepreciationMethod;
}

/**
 * Target accumulated depreciation as of a date (pure — the single source
 * of truth for both the monthly run and NBV displays).
 * - straight_line: (cost − salvage) / life per month, capped at cost − salvage.
 * - declining_balance: double-declining on NBV per month with the standard
 *   switch to straight-line on the remaining NBV over the remaining life
 *   (whichever charge is larger) — pure DDB asymptotes to salvage and never
 *   finishes inside the useful life, so the switch guarantees the asset
 *   reaches salvage exactly at the end of its life. Never below salvage.
 */
export function computeTargetAccumulated(basis: DepreciationBasis, purchaseDate: string, asOfDate: string): number {
  const cost = Math.max(0, Number(basis.cost) || 0);
  const salvage = Math.max(0, Math.min(Number(basis.salvageValue) || 0, cost));
  const life = Math.max(1, Math.floor(Number(basis.usefulLifeMonths) || 0));
  const elapsed = monthsElapsed(purchaseDate, asOfDate);
  if (elapsed <= 0 || cost <= salvage) return 0;
  if (basis.method === 'straight_line') {
    return round2(Math.min((elapsed * (cost - salvage)) / life, cost - salvage));
  }
  const annualRate = 2 / (life / 12);
  let nbv = cost;
  const months = Math.min(elapsed, life);
  for (let m = 0; m < months && nbv > salvage; m++) {
    const remaining = Math.max(1, life - m);
    const decliningCharge = (nbv * annualRate) / 12;
    const straightCharge = (nbv - salvage) / remaining;
    nbv -= Math.min(Math.max(decliningCharge, straightCharge), nbv - salvage);
  }
  return round2(Math.min(cost - nbv, cost - salvage));
}

/** This period's charge = target − already posted (never negative). */
export function periodDepreciation(
  asset: Pick<FixedAsset, 'cost' | 'salvageValue' | 'usefulLifeMonths' | 'method' | 'accumulatedDepreciation' | 'purchaseDate'>,
  asOfDate: string
): number {
  const target = computeTargetAccumulated(asset, asset.purchaseDate, asOfDate);
  return Math.max(0, round2(target - (Number(asset.accumulatedDepreciation) || 0)));
}

/** True once accumulated depreciation has consumed the depreciable base. */
export function isFullyDepreciated(
  asset: Pick<FixedAsset, 'cost' | 'salvageValue' | 'accumulatedDepreciation'>
): boolean {
  const base = (Number(asset.cost) || 0) - (Number(asset.salvageValue) || 0);
  return base > 0.005 && (Number(asset.accumulatedDepreciation) || 0) >= base - 0.005;
}

/** Months of useful life left at a date (0 once the life is exhausted). */
export function remainingLifeMonths(
  asset: Pick<FixedAsset, 'usefulLifeMonths' | 'purchaseDate'>,
  asOfDate: string
): number {
  const life = Math.max(1, Math.floor(Number(asset.usefulLifeMonths) || 0));
  return Math.max(0, life - monthsElapsed(asset.purchaseDate, asOfDate));
}

export interface DisposalPreview {
  /** Depreciation that must be posted up to the disposal date first. */
  catchUpDepreciation: number;
  accumulatedAtDisposal: number;
  /** NBV after the catch-up — the figure gain/loss is measured against. */
  netBookValueAtDisposal: number;
  gain: number;
  loss: number;
}

/**
 * What disposal MUST book on its date (pure): depreciation is charged up to
 * derecognition (IAS 16), so NBV at disposal includes every month since the
 * last run — disposing against the stale register accumulated overstates
 * NBV and misstates the gain/loss by exactly the unposted months.
 */
export function previewDisposal(
  asset: Pick<FixedAsset, 'cost' | 'salvageValue' | 'usefulLifeMonths' | 'method' | 'accumulatedDepreciation' | 'purchaseDate'>,
  disposalDate: string,
  proceeds: number
): DisposalPreview {
  const catchUpDepreciation = periodDepreciation(asset, disposalDate);
  const accumulatedAtDisposal = round2((Number(asset.accumulatedDepreciation) || 0) + catchUpDepreciation);
  const netBookValueAtDisposal = Math.max(0, round2((Number(asset.cost) || 0) - accumulatedAtDisposal));
  const diff = round2((Number(proceeds) || 0) - netBookValueAtDisposal);
  return {
    catchUpDepreciation,
    accumulatedAtDisposal,
    netBookValueAtDisposal,
    gain: diff > 0 ? diff : 0,
    loss: diff < 0 ? Math.abs(diff) : 0,
  };
}

/**
 * Catch-up the NEXT depreciation run will post if life/method/salvage are
 * re-estimated today (pure). The stored basis has no prospective-only
 * anchor, so a re-estimate recomputes the target from purchase — the UI
 * surfaces this number BEFORE saving so the lump is never a surprise.
 */
export function estimateCatchUpOnReestimate(
  asset: Pick<FixedAsset, 'cost' | 'salvageValue' | 'usefulLifeMonths' | 'method' | 'accumulatedDepreciation' | 'purchaseDate'>,
  changes: Partial<Pick<FixedAsset, 'salvageValue' | 'usefulLifeMonths' | 'method'>>,
  asOfDate: string
): number {
  const basis: DepreciationBasis = {
    cost: Number(asset.cost) || 0,
    salvageValue: changes.salvageValue !== undefined ? Number(changes.salvageValue) || 0 : Number(asset.salvageValue) || 0,
    usefulLifeMonths: changes.usefulLifeMonths !== undefined ? Number(changes.usefulLifeMonths) || 0 : Number(asset.usefulLifeMonths) || 0,
    method: changes.method !== undefined ? changes.method : asset.method,
  };
  const target = computeTargetAccumulated(basis, asset.purchaseDate, asOfDate);
  return round2(Math.max(0, target - (Number(asset.accumulatedDepreciation) || 0)));
}

export interface DepreciationForecastLine {
  /** Run month being forecast (YYYY-MM). */
  month: string;
  charge: number;
}

/**
 * Forward depreciation charges for the next N monthly runs (pure): each
 * asset's simulated accumulated advances month by month exactly as the
 * real run would compute it (target at the 1st of the following month),
 * so the forecast total per month equals what runDepreciation will post
 * if nothing changes. Feeds cash-flow/profit planning (IAS 16 estimates).
 */
export function forecastDepreciation(
  assets: Array<Pick<FixedAsset, 'cost' | 'salvageValue' | 'usefulLifeMonths' | 'method' | 'accumulatedDepreciation' | 'purchaseDate'>>,
  fromDate: string,
  months = 12
): DepreciationForecastLine[] {
  const n = Math.max(1, Math.min(36, Math.floor(Number(months) || 12)));
  const [fy, fm] = String(fromDate || '').split('-').map(Number);
  const base = new Date(Number.isFinite(fy) ? fy : 2026, (Number.isFinite(fm) ? fm : 1) - 1, 1);
  const simulated = assets.map((a) => ({ asset: a, acc: Number(a.accumulatedDepreciation) || 0 }));
  const lines: DepreciationForecastLine[] = [];
  const pad = (x: number) => String(x).padStart(2, '0');
  for (let step = 0; step < n; step++) {
    const runMonth = new Date(base.getFullYear(), base.getMonth() + step, 1);
    const targetAsOf = new Date(runMonth.getFullYear(), runMonth.getMonth() + 1, 1);
    const targetStr = `${targetAsOf.getFullYear()}-${pad(targetAsOf.getMonth() + 1)}-01`;
    let charge = 0;
    for (const s of simulated) {
      const target = computeTargetAccumulated(s.asset, s.asset.purchaseDate, targetStr);
      const c = Math.max(0, round2(target - s.acc));
      s.acc = round2(s.acc + c);
      charge = round2(charge + c);
    }
    lines.push({ month: `${runMonth.getFullYear()}-${pad(runMonth.getMonth() + 1)}`, charge });
  }
  return lines;
}

function mapAssetRow(r: Record<string, unknown>): FixedAsset {
  const cost = Number(r.cost) || 0;
  const acc = Number(r.accumulated_depreciation) || 0;
  const disposed = String(r.status) === 'disposed';
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    code: String(r.code || ''),
    nameAr: String(r.name_ar || ''),
    nameEn: r.name_en ? String(r.name_en) : undefined,
    category: r.category ? String(r.category) : undefined,
    purchaseDate: toDateString(r.purchase_date) || '',
    cost,
    salvageValue: Number(r.salvage_value) || 0,
    usefulLifeMonths: Number(r.useful_life_months) || 0,
    method: String(r.method) === 'declining_balance' ? 'declining_balance' : 'straight_line',
    accumulatedDepreciation: acc,
    // A disposed asset is derecognized: its GL cost/accumulated were cleared
    // by the disposal JE, so showing cost − acc would double-count a ghost.
    netBookValue: disposed ? 0 : Math.max(0, round2(cost - acc)),
    status: disposed ? 'disposed' : 'active',
    disposedAt: r.disposed_at ? toDateString(r.disposed_at) || undefined : undefined,
    location: r.location ? String(r.location) : undefined,
    custodian: r.custodian ? String(r.custodian) : undefined,
    serialNumber: r.serial_number ? String(r.serial_number) : undefined,
    warrantyExpiry: r.warranty_expiry ? toDateString(r.warranty_expiry) || undefined : undefined,
    notes: r.notes ? String(r.notes) : undefined,
  };
}

type Db = Awaited<ReturnType<typeof getDbAdapter>>;

/**
 * Tax-period lock for asset postings (capitalization, depreciation,
 * disposal): the fiscal gate alone let a cash-funded purchase post into a
 * filed VAT period — every GL posting path must pass BOTH gates.
 */
async function assertTaxPeriodOpenForAsset(
  companyId: string,
  date: string,
  adapter: Db
): Promise<{ open: true } | { open: false; error: string }> {
  const { assertPeriodOpen } = await import('@/modules/tax/engine');
  const gate = await assertPeriodOpen(companyId, date, adapter);
  if (gate.open) return { open: true };
  const p = gate.period;
  return {
    open: false,
    error: `الفترة الضريبية ${p.startDate} — ${p.endDate} مقفلة/مقدَّمة — لا يمكن الترحيل بتاريخ داخلها`,
  };
}

export interface FixedAssetSummary {
  totalCount: number;
  activeCount: number;
  disposedCount: number;
  fullyDepreciatedCount: number;
  warrantiesExpiringSoon: number;
  costTotal: number;
  accumulatedTotal: number;
  nbvTotal: number;
}

export interface DepreciationPreviewLine {
  assetId: string;
  code: string;
  nameAr: string;
  charge: number;
  targetAccumulated: number;
  accumulated: number;
  nbvAfter: number;
}

export interface DepreciationPreview {
  year: number;
  month: number;
  asOf: string;
  targetAsOf: string;
  lines: DepreciationPreviewLine[];
  total: number;
  skipped: number;
}

function depreciationPeriodParts(year: number, month: number): { asOf: string; targetAsOf: string } {
  const lastDay = new Date(year, month, 0);
  const asOf = `${lastDay.getFullYear()}-${String(lastDay.getMonth() + 1).padStart(2, '0')}-${String(lastDay.getDate()).padStart(2, '0')}`;
  // Target as of the 1st of NEXT month: with floor month-counting this
  // credits the run month itself exactly once (Jan purchase + Jan run = 1
  // month when bought on/before the 1st), while a mid-month purchase never
  // over-accrues. The JE is still dated the month-end above.
  const nextMonth = new Date(year, month, 1);
  const targetAsOf = `${nextMonth.getFullYear()}-${String(nextMonth.getMonth() + 1).padStart(2, '0')}-01`;
  return { asOf, targetAsOf };
}

function buildDepreciationPreview(
  rows: Record<string, unknown>[],
  existing: Set<string>,
  year: number,
  month: number,
  asOf: string,
  targetAsOf: string
): DepreciationPreview {
  const refOf = (code: string) => `DEP-${year}-${String(month).padStart(2, '0')}-${code}`;
  const lines: DepreciationPreviewLine[] = [];
  let skipped = 0;
  let total = 0;
  for (const r of rows) {
    const asset = mapAssetRow(r);
    const amount = periodDepreciation(asset, targetAsOf);
    if (amount < 0.005 || existing.has(refOf(asset.code))) {
      skipped++;
      continue;
    }
    const targetAccumulated = computeTargetAccumulated(asset, asset.purchaseDate, targetAsOf);
    lines.push({
      assetId: asset.id,
      code: asset.code,
      nameAr: asset.nameAr,
      charge: amount,
      targetAccumulated,
      accumulated: asset.accumulatedDepreciation,
      nbvAfter: Math.max(0, round2(asset.cost - targetAccumulated)),
    });
    total = round2(total + amount);
  }
  return { year, month, asOf, targetAsOf, lines, total, skipped };
}

/** Shared loader for the depreciation preview and the posting run. */
async function loadDepreciationPreview(
  companyId: string,
  year: number,
  month: number,
  adapter: Db
): Promise<{ success: boolean; data?: DepreciationPreview; error?: string }> {
  const v = validateInput(depreciationRunSchema, { companyId, year, month });
  if (!v.success) return { success: false, error: v.error };
  const { asOf, targetAsOf } = depreciationPeriodParts(year, month);
  if (asOf > todayStr()) return { success: false, error: 'Cannot depreciate a future month' };
  const refOf = (code: string) => `DEP-${year}-${String(month).padStart(2, '0')}-${code}`;
  if (isElectronPg() && assetsRpc()?.previewRows && assetsRpc()?.previewRefs) {
    const rpc = assetsRpc()!;
    const listRes = (await rpc.previewRows({ asOf })) as RpcEnvelope;
    if (!listRes.success) return { success: false, error: listRes.error };
    const rows = (listRes.rows || []) as Record<string, unknown>[];
    const refs = rows.map((r) => refOf(String(r.code || '')));
    const refsRes = (await rpc.previewRefs({ references: refs })) as RpcEnvelope;
    if (!refsRes.success) return { success: false, error: refsRes.error };
    const existing = new Set(((refsRes.rows || []) as Record<string, unknown>[]).map((r) => String(r.reference)));
    return { success: true, data: buildDepreciationPreview(rows, existing, year, month, asOf, targetAsOf) };
  } else {
    const list = await adapter.query(
      `SELECT * FROM fixed_assets WHERE company_id = $1::uuid AND status = 'active' AND purchase_date <= $2::date ORDER BY code`,
      [companyId, asOf]
    );
    if (!list.success) return { success: false, error: list.error };
    // One query for all existing refs of this month (N+1 per asset would
    // issue a round-trip per row — 500 assets = 500 queries pre-transaction).
    const codes = ((list.rows || []) as Record<string, unknown>[]).map((r) => String(r.code || ''));
    const refs = codes.map(refOf);
    const existRes = await adapter.query(
      `SELECT reference FROM transactions WHERE company_id = $1::uuid AND reference = ANY($2::text[])`,
      [companyId, refs]
    );
    if (!existRes.success) return { success: false, error: existRes.error };
    const existing = new Set(((existRes.rows || []) as Record<string, unknown>[]).map((r) => String(r.reference)));
    return {
      success: true,
      data: buildDepreciationPreview(
        (list.rows || []) as Record<string, unknown>[], existing, year, month, asOf, targetAsOf
      ),
    };
  }
}

/**
 * Typed-RPC surface for the register READ paths (list, by-id, paginated,
 * summary, reconciliation, forecast rows, depreciation-preview rows/refs).
 * On desktop the SQL lives in the main process and the company id comes
 * from the session; the adapter fallback below serves PGlite/e2e. Posting
 * paths (capitalize/depreciate/dispose) stay on the guarded transaction
 * channel by design.
 */
type RpcEnvelope = { success: boolean; rows?: Record<string, unknown>[]; error?: string };

type TxRefProbe = { success: boolean; rows?: Record<string, unknown>[]; error?: string };

/** Existence probe for a journal reference (RPC or fallback). */
async function probeTxByReference(
  companyId: string,
  reference: string,
  adapter: Db
): Promise<TxRefProbe> {
  if (isElectronPg() && assetsRpc()?.txByReference) {
    const res = (await assetsRpc()!.txByReference!({ reference })) as RpcEnvelope;
    return { success: res.success, rows: res.rows || [], error: res.error };
  } else {
    const res = await adapter.query(
      `SELECT id FROM transactions WHERE company_id = $1::uuid AND reference = $2 LIMIT 1`,
      [companyId, reference]
    );
    return { success: res.success, rows: (res.rows || []) as Record<string, unknown>[], error: res.error };
  }
}

/** Journal legs of one transaction (RPC or fallback) — delete-reversal source. */
async function probeTxLegs(
  companyId: string,
  transactionId: string,
  adapter: Db
): Promise<TxRefProbe> {
  if (isElectronPg() && assetsRpc()?.txLegs) {
    const res = (await assetsRpc()!.txLegs!({ transactionId })) as RpcEnvelope;
    return { success: res.success, rows: res.rows || [], error: res.error };
  } else {
    const res = await adapter.query(
      `SELECT account_id, debit, credit, memo FROM journal_entries WHERE transaction_id = $1::uuid AND company_id = $2::uuid ORDER BY debit DESC`,
      [transactionId, companyId]
    );
    return { success: res.success, rows: (res.rows || []) as Record<string, unknown>[], error: res.error };
  }
}

function assetsRpc(): NonNullable<NonNullable<Window['electronDB']>['assets']> | null {
  return (typeof window !== 'undefined' && window.electronDB?.assets) || null;
}

function mapSummaryRow(r: Record<string, unknown>): FixedAssetSummary {
  return {
    totalCount: Number(r.total_count) || 0,
    activeCount: Number(r.active_count) || 0,
    disposedCount: Number(r.disposed_count) || 0,
    fullyDepreciatedCount: Number(r.fully_count) || 0,
    warrantiesExpiringSoon: Number(r.warranty_soon) || 0,
    costTotal: round2(Number(r.cost_total) || 0),
    accumulatedTotal: round2(Number(r.acc_total) || 0),
    nbvTotal: round2(Number(r.nbv_total) || 0),
  };
}

export const fixedAssetsApi = {
  async getFixedAssets(companyId: string): Promise<{ success: boolean; data?: FixedAsset[]; error?: string }> {
    try {
      const v = validateInput(companyIdSchema, companyId);
      if (!v.success) return { success: false, error: v.error };
      if (isElectronPg() && assetsRpc()?.listRows) {
        const res = (await assetsRpc()!.listRows({})) as RpcEnvelope;
        if (!res.success) return { success: false, error: res.error };
        return { success: true, data: (res.rows || []).map((r) => mapAssetRow(r)) };
      }
      const adapter = await getDbAdapter();
      const res = await adapter.query(
        `SELECT * FROM fixed_assets WHERE company_id = $1::uuid ORDER BY code`,
        [companyId]
      );
      if (!res.success) return { success: false, error: res.error };
      return { success: true, data: (res.rows || []).map((r) => mapAssetRow(r as Record<string, unknown>)) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getFixedAssetById(id: string, companyId: string): Promise<{ success: boolean; data?: FixedAsset; error?: string }> {
    try {
      const v = validateInput(idCompanySchema, { id, companyId });
      if (!v.success) return { success: false, error: v.error };
      if (isElectronPg() && assetsRpc()?.byId) {
        const res = (await assetsRpc()!.byId({ id })) as RpcEnvelope;
        if (!res.success) return { success: false, error: res.error };
        if (!res.rows?.[0]) return { success: false, error: 'Fixed asset not found' };
        return { success: true, data: mapAssetRow(res.rows[0]) };
      }
      const adapter = await getDbAdapter();
      const res = await adapter.query(
        `SELECT * FROM fixed_assets WHERE id = $1::uuid AND company_id = $2::uuid`,
        [id, companyId]
      );
      if (!res.success) return { success: false, error: res.error };
      if (!res.rows?.[0]) return { success: false, error: 'Fixed asset not found' };
      return { success: true, data: mapAssetRow(res.rows[0] as Record<string, unknown>) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /**
   * Server-side paginated register with search (code / names / custodian /
   * serial / location) and status filter — the full-list getFixedAssets stays
   * for small callers (depreciation run, AI tools).
   */
  async getFixedAssetsPaginated(
    companyId: string,
    page = 1,
    pageSize = 25,
    filters?: { search?: string; status?: 'active' | 'disposed' }
  ): Promise<{ success: boolean; data?: { items: FixedAsset[]; total: number; page: number; pageSize: number; totalPages: number }; error?: string }> {
    try {
      const v = validateInput(companyIdSchema, companyId);
      if (!v.success) return { success: false, error: v.error };
      const p = Math.max(1, Math.floor(Number(page) || 1));
      const ps = Math.max(1, Math.min(500, Math.floor(Number(pageSize) || 25)));
      const offset = (p - 1) * ps;
      if (isElectronPg() && assetsRpc()?.paginatedCount && assetsRpc()?.paginatedRows) {
        const rpc = assetsRpc()!;
        const filterPayload = {
          status: filters?.status || null,
          search: filters?.search?.trim() || null,
        };
        const [countRes, rowsRes] = await Promise.all([
          rpc.paginatedCount(filterPayload) as Promise<RpcEnvelope>,
          rpc.paginatedRows({ ...filterPayload, page: p, pageSize: ps }) as Promise<RpcEnvelope>,
        ]);
        if (!countRes.success) return { success: false, error: countRes.error };
        if (!rowsRes.success) return { success: false, error: rowsRes.error };
        const countTotal = Number((countRes.rows?.[0] as Record<string, unknown> | undefined)?.total || 0);
        // LATERAL contract: one row always carries total_count; an empty
        // page arrives as has_row=false with NULL asset columns — skip it.
        const rowTotal = Number(rowsRes.rows?.[0]?.total_count) || 0;
        const total = countTotal > 0 ? countTotal : rowTotal;
        const items = (rowsRes.rows || []).filter((r) => r.has_row !== false && r.id != null).map((r) => mapAssetRow(r));
        return { success: true, data: { items, total, page: p, pageSize: ps, totalPages: Math.max(1, Math.ceil(total / ps)) } };
      }
      const conditions = [`company_id = $1::uuid`];
      const params: unknown[] = [companyId];
      if (filters?.status) {
        params.push(filters.status);
        conditions.push(`status = $${params.length}`);
      }
      if (filters?.search?.trim()) {
        params.push(`%${filters.search.trim()}%`);
        const s = `$${params.length}`;
        conditions.push(`(code ILIKE ${s} OR name_ar ILIKE ${s} OR name_en ILIKE ${s} OR custodian ILIKE ${s} OR serial_number ILIKE ${s} OR location ILIKE ${s})`);
      }
      const where = conditions.join(' AND ');
      const adapter = await getDbAdapter();
      const countRes = await adapter.query(`SELECT COUNT(*)::int AS total FROM fixed_assets WHERE ${where}`, params);
      if (!countRes.success) return { success: false, error: countRes.error };
      const total = Number((countRes.rows?.[0] as Record<string, unknown> | undefined)?.total || 0);
      const dataRes = await adapter.query(
        `SELECT *, (COUNT(*) OVER())::int AS total_count FROM fixed_assets WHERE ${where} ORDER BY code LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, ps, offset]
      );
      if (!dataRes.success) return { success: false, error: dataRes.error };
      const items = (dataRes.rows || []).map((r) => mapAssetRow(r as Record<string, unknown>));
      return { success: true, data: { items, total, page: p, pageSize: ps, totalPages: Math.max(1, Math.ceil(total / ps)) } };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /**
   * Whole-register aggregates (the page KPI cards must NOT sum the visible
   * 25-row page — with >25 assets that understates cost/NBV silently).
   * Optional status narrows the set the same way the register filter does.
   */
  async getFixedAssetsSummary(
    companyId: string,
    status?: 'active' | 'disposed'
  ): Promise<{ success: boolean; data?: FixedAssetSummary; error?: string }> {
    try {
      const v = validateInput(companyIdSchema, companyId);
      if (!v.success) return { success: false, error: v.error };
      const in30Days = (() => {
        const d = new Date();
        d.setDate(d.getDate() + 30);
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      })();
      const today = todayStr();
      if (isElectronPg() && assetsRpc()?.summary) {
        const res = (await assetsRpc()!.summary({
          today,
          in30Days,
          status: status || null,
        })) as RpcEnvelope;
        if (!res.success) return { success: false, error: res.error };
        return { success: true, data: mapSummaryRow((res.rows?.[0] || {}) as Record<string, unknown>) };
      }
      const adapter = await getDbAdapter();
      const params: unknown[] = [companyId, today, in30Days];
      let statusClause = '';
      if (status) {
        params.push(status);
        statusClause = ` AND status = $${params.length}`;
      }
      const res = await adapter.query(
        `SELECT
           COUNT(*)::int AS total_count,
           COUNT(*) FILTER (WHERE status = 'active')::int AS active_count,
           COUNT(*) FILTER (WHERE status = 'disposed')::int AS disposed_count,
           COUNT(*) FILTER (WHERE status = 'active' AND cost - salvage_value > 0.005
                              AND accumulated_depreciation >= cost - salvage_value - 0.005)::int AS fully_count,
           COUNT(*) FILTER (WHERE status = 'active' AND warranty_expiry IS NOT NULL
                              AND warranty_expiry >= $2::date AND warranty_expiry <= $3::date)::int AS warranty_soon,
           COALESCE(SUM(cost), 0) AS cost_total,
           COALESCE(SUM(accumulated_depreciation), 0) AS acc_total,
           COALESCE(SUM(CASE WHEN status = 'disposed' THEN 0 ELSE cost - accumulated_depreciation END), 0) AS nbv_total
         FROM fixed_assets WHERE company_id = $1::uuid${statusClause}`,
        params
      );
      if (!res.success) return { success: false, error: res.error };
      const r = (res.rows?.[0] || {}) as Record<string, unknown>;
      return { success: true, data: mapSummaryRow(r) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /**
   * Register ↔ GL control reconciliation: the active register's cost and
   * accumulated must equal the 12101 / 12102 control balances. Drift means
   * a JE was posted (or deleted) outside this register — surfaced loudly
   * instead of letting the balance sheet disagree with the register.
   */
  async reconcileFixedAssets(
    companyId: string
  ): Promise<{
    success: boolean;
    data?: { registerCost: number; registerAccumulated: number; glCost: number; glAccumulated: number; costVariance: number; accumulatedVariance: number; balanced: boolean };
    error?: string;
  }> {
    try {
      const v = validateInput(companyIdSchema, companyId);
      if (!v.success) return { success: false, error: v.error };
      const accs = await resolveDepreciationAccounts(companyId);
      if (!accs.success || !accs.ids) return { success: false, error: accs.error };
      let regRow: Record<string, unknown>;
      let legRows: Record<string, unknown>[];
      if (isElectronPg() && assetsRpc()?.registerTotals && assetsRpc()?.controlLegs) {
        const rpc = assetsRpc()!;
        const [regRes, legsRes] = await Promise.all([
          rpc.registerTotals({}) as Promise<RpcEnvelope>,
          rpc.controlLegs({
            fixedAssetsAccountId: accs.ids.fixedAssets,
            accumulatedAccountId: accs.ids.accumulated,
          }) as Promise<RpcEnvelope>,
        ]);
        if (!regRes.success) return { success: false, error: regRes.error };
        if (!legsRes.success) return { success: false, error: legsRes.error };
        regRow = (regRes.rows?.[0] || {}) as Record<string, unknown>;
        legRows = (legsRes.rows || []) as Record<string, unknown>[];
      } else {
        const adapter = await getDbAdapter();
        const reg = await adapter.query(
          `SELECT COALESCE(SUM(cost), 0) AS cost_total, COALESCE(SUM(accumulated_depreciation), 0) AS acc_total
             FROM fixed_assets WHERE company_id = $1::uuid AND status = 'active'`,
          [companyId]
        );
        if (!reg.success) return { success: false, error: reg.error };
        const legs = await adapter.query(
          `SELECT je.account_id, COALESCE(SUM(je.debit), 0) AS dr, COALESCE(SUM(je.credit), 0) AS cr
             FROM journal_entries je JOIN transactions t ON t.id = je.transaction_id
            WHERE je.company_id = $1::uuid AND t.company_id = $1::uuid AND je.account_id IN ($2::uuid, $3::uuid) AND t.status = 'posted'
            GROUP BY je.account_id`,
          [companyId, accs.ids.fixedAssets, accs.ids.accumulated]
        );
        if (!legs.success) return { success: false, error: legs.error };
        regRow = (reg.rows?.[0] || {}) as Record<string, unknown>;
        legRows = (legs.rows || []) as Record<string, unknown>[];
      }
      const legOf = (accountId: string) =>
        legRows.find((r) => String(r.account_id) === String(accountId)) || {};
      const costLeg = legOf(accs.ids.fixedAssets);
      const accLeg = legOf(accs.ids.accumulated);
      const glCost = round2((Number(costLeg.dr) || 0) - (Number(costLeg.cr) || 0));
      const glAccumulated = round2((Number(accLeg.cr) || 0) - (Number(accLeg.dr) || 0));
      const registerCost = round2(Number(regRow.cost_total) || 0);
      const registerAccumulated = round2(Number(regRow.acc_total) || 0);
      const costVariance = round2(registerCost - glCost);
      const accumulatedVariance = round2(registerAccumulated - glAccumulated);
      return {
        success: true,
        data: {
          registerCost,
          registerAccumulated,
          glCost,
          glAccumulated,
          costVariance,
          accumulatedVariance,
          balanced: Math.abs(costVariance) < 0.01 && Math.abs(accumulatedVariance) < 0.01,
        },
      };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /** Read-only depreciation preview (what a run WOULD post) for the confirm UI. */
  async previewDepreciationRun(
    companyId: string,
    year: number,
    month: number
  ): Promise<{ success: boolean; data?: DepreciationPreview; error?: string }> {
    try {
      const v = validateInput(depreciationRunSchema, { companyId, year, month });
      if (!v.success) return { success: false, error: v.error };
      const adapter = await getDbAdapter();
      return loadDepreciationPreview(companyId, year, month, adapter);
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /** Forward depreciation forecast (next N monthly runs) for planning. */
  async getDepreciationForecast(
    companyId: string,
    months = 12
  ): Promise<{ success: boolean; data?: { lines: DepreciationForecastLine[]; total: number }; error?: string }> {
    try {
      const v = validateInput(companyIdSchema, companyId);
      if (!v.success) return { success: false, error: v.error };
      let assets: FixedAsset[];
      if (isElectronPg() && assetsRpc()?.forecastRows) {
        const res = (await assetsRpc()!.forecastRows({})) as RpcEnvelope;
        if (!res.success) return { success: false, error: res.error };
        assets = ((res.rows || []) as Record<string, unknown>[]).map((r) => mapAssetRow(r));
      } else {
        const adapter = await getDbAdapter();
        const list = await adapter.query(
          `SELECT cost, salvage_value, useful_life_months, method, purchase_date, accumulated_depreciation
             FROM fixed_assets WHERE company_id = $1::uuid AND status = 'active'`,
          [companyId]
        );
        if (!list.success) return { success: false, error: list.error };
        assets = ((list.rows || []) as Record<string, unknown>[]).map((r) => mapAssetRow(r));
      }
      const lines = forecastDepreciation(assets, todayStr(), months);
      return { success: true, data: { lines, total: round2(lines.reduce((s, l) => s + l.charge, 0)) } };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /**
   * Register an asset AND capitalize it (Dr 12101 / Cr treasury|payables|
   * opening-equity) — ONE atomic batch. The GL cost leg is what depreciation
   * and the balance sheet read; a register without its JE would understate
   * assets and hide capex from cash flow. Assets arriving via purchase
   * invoices live in inventory — transfer them with a manual JE instead.
   */
  async createFixedAsset(
    data: {
      companyId: string;
      code?: string;
      nameAr: string;
      nameEn?: string;
      category?: string;
      purchaseDate: string;
      cost: number;
      salvageValue?: number;
      usefulLifeMonths: number;
      method: DepreciationMethod;
      funding: { kind: 'cash' | 'payable' | 'opening'; cashBoxId?: string };
      location?: string;
      custodian?: string;
      serialNumber?: string;
      warrantyExpiry?: string;
      notes?: string;
    },
    userId?: string
  ): Promise<{ success: boolean; id?: string; code?: string; error?: string }> {
    try {
      const v = validateInput(createFixedAssetSchema, data);
      if (!v.success) return { success: false, error: v.error };
      if ((v.data.salvageValue || 0) >= v.data.cost) {
        return { success: false, error: 'Salvage value must be below cost' };
      }
      if (v.data.funding.kind === 'cash' && !v.data.funding.cashBoxId) {
        return { success: false, error: 'Cash box is required for cash-funded acquisition' };
      }
      if (v.data.purchaseDate > todayStr()) {
        return { success: false, error: 'Purchase date cannot be in the future' };
      }
      let code = (v.data.code || '').trim();
      if (!code) {
        const seq = await getNextDocumentNumber(v.data.companyId, 'fixed_asset', userId);
        code = (seq.success && seq.number) || `FA-${Date.now().toString(36).toUpperCase()}`;
      }
      const adapter = await getDbAdapter();
      const { assertAccountingPeriodOpen } = await import('@/modules/accounting/yearEnd');
      const gate = await assertAccountingPeriodOpen(v.data.companyId, v.data.purchaseDate, adapter);
      if (!gate.open) {
        return { success: false, error: `السنة المالية ${gate.period.year} مقفلة — لا يمكن الترحيل بتاريخ داخلها` };
      }
      const taxGate = await assertTaxPeriodOpenForAsset(v.data.companyId, v.data.purchaseDate, adapter);
      if (!taxGate.open) return { success: false, error: taxGate.error };
      const cost = round2(v.data.cost);
      const accs = await resolveDepreciationAccounts(v.data.companyId);
      if (!accs.success || !accs.ids) return { success: false, error: accs.error };
      let creditAccount: string | null = null;
      if (v.data.funding.kind === 'cash') {
        creditAccount = await getCashBoxAccountId(v.data.companyId, v.data.funding.cashBoxId || null);
        if (!creditAccount) return { success: false, error: 'Cash box has no GL account' };
      } else if (v.data.funding.kind === 'payable') {
        creditAccount = await getDefaultAccountId(v.data.companyId, 'default_creditors');
        if (!creditAccount) return { success: false, error: 'Creditors account not configured (21101)' };
      } else {
        creditAccount = await getDefaultAccountId(v.data.companyId, 'default_opening_balance');
        if (!creditAccount) return { success: false, error: 'Opening-balance account not configured (31201)' };
      }
      const assetId = crypto.randomUUID();
      const statements: TxStatement[] = [
        buildJournalEntryStatement(v.data.companyId, {
          reference: code,
          description: `رسملة أصل ثابت ${code} — ${v.data.nameAr}`,
          date: v.data.purchaseDate,
          totalAmount: cost,
          entries: [
            { accountId: accs.ids.fixedAssets, debit: cost, credit: 0, memo: `تكلفة ${code}` },
            { accountId: creditAccount, debit: 0, credit: cost, memo: `تمويل ${code}` },
          ],
        }),
        {
          sql: `INSERT INTO fixed_assets (id, company_id, code, name_ar, name_en, category, purchase_date, cost, salvage_value, useful_life_months, method, location, custodian, serial_number, warranty_expiry, notes, created_by, updated_by)
                VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::date, $8::numeric, $9::numeric, $10, $11, $12, $13, $14, $15::date, $16, $17::uuid, $18::uuid)`,
          params: [
            assetId, v.data.companyId, code, v.data.nameAr, v.data.nameEn || null, v.data.category || null,
            v.data.purchaseDate, cost, v.data.salvageValue ?? 0, v.data.usefulLifeMonths,
            v.data.method, v.data.location || null, v.data.custodian || null, v.data.serialNumber || null,
            v.data.warrantyExpiry || null, v.data.notes || null,
            safeUserId(userId), safeUserId(userId),
          ],
        },
      ];
      const result = await runTransaction(statements);
      if (!result.success) {
        if (/duplicate|unique|uq_fixed_assets_code/i.test(result.error || '')) {
          return { success: false, error: 'Asset code already exists' };
        }
        return { success: false, error: result.error };
      }
      await logAudit({
        companyId: v.data.companyId,
        userId: safeUserId(userId) || 'system',
        action: 'create',
        tableName: 'fixed_assets',
        recordId: assetId,
        newValues: { code, cost },
      }).catch(() => undefined);
      return { success: true, id: assetId, code };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async updateFixedAsset(
    id: string,
    companyId: string,
    data: { nameAr?: string; nameEn?: string; category?: string; purchaseDate?: string; salvageValue?: number; usefulLifeMonths?: number; method?: DepreciationMethod; location?: string; custodian?: string; serialNumber?: string; warrantyExpiry?: string | null; notes?: string },
    userId?: string
  ): Promise<{ success: boolean; error?: string; catchUpEstimate?: number }> {
    try {
      const idv = validateInput(idCompanySchema, { id, companyId });
      if (!idv.success) return { success: false, error: idv.error };
      const v = validateInput(updateFixedAssetSchema, data);
      if (!v.success) return { success: false, error: v.error };
      if (v.data.purchaseDate !== undefined && v.data.purchaseDate > todayStr()) {
        return { success: false, error: 'Purchase date cannot be in the future' };
      }
      const adapter = await getDbAdapter();
      let row: Record<string, unknown> | undefined;
      if (isElectronPg() && assetsRpc()?.byId) {
        const res = (await assetsRpc()!.byId!({ id })) as RpcEnvelope;
        if (!res.success) return { success: false, error: res.error };
        row = res.rows?.[0];
      } else {
        const cur = await adapter.query(
          `SELECT status, cost, salvage_value, useful_life_months, method, purchase_date, accumulated_depreciation FROM fixed_assets WHERE id = $1::uuid AND company_id = $2::uuid`,
          [id, companyId]
        );
        if (!cur.success) return { success: false, error: cur.error };
        row = cur.rows?.[0] as Record<string, unknown> | undefined;
      }
      if (!row) return { success: false, error: 'Fixed asset not found' };
      if (String(row.status) !== 'active') return { success: false, error: 'Disposed assets are terminal' };
      // Anchors (cost, purchase date) are immutable once depreciation posted.
      // Life/method/salvage are re-estimates: the next run recomputes the
      // target from purchase, so surface that catch-up explicitly instead
      // of letting it land as a silent lump (see estimateCatchUpOnReestimate).
      if ((Number(row.accumulated_depreciation) || 0) > 0 && v.data.purchaseDate !== undefined) {
        return { success: false, error: 'Purchase date is locked once depreciation is posted' };
      }
      // Salvage must stay below cost — otherwise computeTargetAccumulated
      // clamps to zero and depreciation silently stops.
      if (v.data.salvageValue !== undefined && Number(v.data.salvageValue) >= Number(row.cost || 0)) {
        return { success: false, error: 'Salvage value must be below cost' };
      }
      const fields: string[] = [];
      const values: unknown[] = [];
      let idx = 1;
      if (v.data.nameAr !== undefined) { fields.push(`name_ar = $${idx++}`); values.push(v.data.nameAr); }
      if (v.data.nameEn !== undefined) { fields.push(`name_en = $${idx++}`); values.push(v.data.nameEn || null); }
      if (v.data.category !== undefined) { fields.push(`category = $${idx++}`); values.push(v.data.category || null); }
      if (v.data.purchaseDate !== undefined) { fields.push(`purchase_date = $${idx++}::date`); values.push(v.data.purchaseDate); }
      if (v.data.salvageValue !== undefined) { fields.push(`salvage_value = $${idx++}::numeric`); values.push(v.data.salvageValue); }
      if (v.data.usefulLifeMonths !== undefined) { fields.push(`useful_life_months = $${idx++}`); values.push(v.data.usefulLifeMonths); }
      if (v.data.method !== undefined) { fields.push(`method = $${idx++}`); values.push(v.data.method); }
      if (v.data.location !== undefined) { fields.push(`location = $${idx++}`); values.push(v.data.location || null); }
      if (v.data.custodian !== undefined) { fields.push(`custodian = $${idx++}`); values.push(v.data.custodian || null); }
      if (v.data.serialNumber !== undefined) { fields.push(`serial_number = $${idx++}`); values.push(v.data.serialNumber || null); }
      if (v.data.warrantyExpiry !== undefined) { fields.push(`warranty_expiry = $${idx++}::date`); values.push(v.data.warrantyExpiry || null); }
      if (v.data.notes !== undefined) { fields.push(`notes = $${idx++}`); values.push(v.data.notes || null); }
      if (!fields.length) return { success: true };
      fields.push(`updated_at = NOW()`);
      fields.push(`updated_by = $${idx++}::uuid`); values.push(safeUserId(userId));
      values.push(id, companyId);
      // Phase-57: typed-RPC update on desktop (dynamic SET allow-list
      // lives in the main process; fallback below for PGlite/e2e).
      if (isElectronPg() && assetsRpc()?.updateFixedAsset) {
        const rpcRes = (await assetsRpc()!.updateFixedAsset!({ id, data: v.data as Record<string, unknown> })) as RpcEnvelope;
        if (!rpcRes.success) return { success: false, error: rpcRes.error };
      } else {
        const res = await adapter.query(
          `UPDATE fixed_assets SET ${fields.join(', ')} WHERE id = $${idx++}::uuid AND company_id = $${idx++}::uuid`,
          values
        );
        if (!res.success) return { success: false, error: res.error };
      }
      const reestimated =
        v.data.salvageValue !== undefined || v.data.usefulLifeMonths !== undefined || v.data.method !== undefined;
      if (reestimated && (Number(row.accumulated_depreciation) || 0) > 0) {
        const current = mapAssetRow(row);
        const catchUpEstimate = estimateCatchUpOnReestimate(current, {
          salvageValue: v.data.salvageValue,
          usefulLifeMonths: v.data.usefulLifeMonths,
          method: v.data.method,
        }, todayStr());
        if (catchUpEstimate >= 0.005) return { success: true, catchUpEstimate };
      }
      return { success: true };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /**
   * Delete a never-depreciated active asset AND reverse its capitalization
   * JE in the same transaction. Deleting the register row alone (the old
   * behavior) orphaned the Dr 12101 cost in the GL forever with no asset
   * behind it. The reversal keeps the full audit trail (original JE stays).
   */
  async deleteFixedAsset(id: string, companyId: string, userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idv = validateInput(idCompanySchema, { id, companyId });
      if (!idv.success) return { success: false, error: idv.error };
      const adapter = await getDbAdapter();
      let row: Record<string, unknown> | undefined;
      if (isElectronPg() && assetsRpc()?.byId) {
        const byIdRes = (await assetsRpc()!.byId!({ id })) as RpcEnvelope;
        if (!byIdRes.success) return { success: false, error: byIdRes.error };
        row = byIdRes.rows?.[0] as Record<string, unknown> | undefined;
      } else {
        const cur = await adapter.query(
          `SELECT status, accumulated_depreciation, code FROM fixed_assets WHERE id = $1::uuid AND company_id = $2::uuid`,
          [id, companyId]
        );
        if (!cur.success) return { success: false, error: cur.error };
        row = cur.rows?.[0] as Record<string, unknown> | undefined;
      }
      if (!row) return { success: false, error: 'Fixed asset not found' };
      if (String(row.status) !== 'active' || (Number(row.accumulated_depreciation) || 0) > 0) {
        return { success: false, error: 'Only never-depreciated active assets can be deleted — dispose the rest' };
      }
      const code = String(row.code || '');
      const statements: TxStatement[] = [];
      if (code) {
        const capTx = await probeTxByReference(companyId, code, adapter);
        if (!capTx.success) return { success: false, error: capTx.error };
        const capId = capTx.rows?.[0]?.id;
        if (capId) {
          const legsRes = await probeTxLegs(companyId, String(capId), adapter);
          if (!legsRes.success) return { success: false, error: legsRes.error };
          const legs = legsRes.rows || [];
          if (legs.length) {
            const reversalDate = todayStr();
            const { assertAccountingPeriodOpen } = await import('@/modules/accounting/yearEnd');
            const fiscalGate = await assertAccountingPeriodOpen(companyId, reversalDate, adapter);
            if (!fiscalGate.open) {
              return { success: false, error: `السنة المالية ${fiscalGate.period.year} مقفلة — لا يمكن عكس الرسملة بتاريخ اليوم` };
            }
            const taxGate = await assertTaxPeriodOpenForAsset(companyId, reversalDate, adapter);
            if (!taxGate.open) return { success: false, error: taxGate.error };
            const reversalRef = `REV-${code}`;
            const dup = await probeTxByReference(companyId, reversalRef, adapter);
            if (!dup.success) return { success: false, error: dup.error };
            if (dup.rows?.length) return { success: false, error: 'Capitalization already reversed — refresh and retry' };
            const entries = legs.map((l) => ({
              accountId: String(l.account_id),
              debit: Number(l.credit) || 0,
              credit: Number(l.debit) || 0,
              memo: `عكس رسملة ${code}`,
            }));
            statements.push(buildJournalEntryStatement(companyId, {
              reference: reversalRef,
              description: `عكس قيد رسملة أصل محذوف ${code}`,
              date: reversalDate,
              totalAmount: round2(entries.reduce((s, e) => s + e.debit, 0)),
              entries,
            }));
          }
        }
      }
      statements.push({
        sql: `DELETE FROM fixed_assets WHERE id = $1::uuid AND company_id = $2::uuid`,
        params: [id, companyId],
      });
      if (statements.length === 1) {
        if (isElectronPg() && assetsRpc()?.deleteFixedAsset) {
          const rpcRes = (await assetsRpc()!.deleteFixedAsset!({ id })) as RpcEnvelope;
          if (!rpcRes.success) return { success: false, error: rpcRes.error };
        } else {
          const res = await adapter.query(statements[0].sql, statements[0].params);
          if (!res.success) return { success: false, error: res.error };
        }
      } else {
        const result = await runTransaction(statements);
        if (!result.success) return { success: false, error: result.error };
        await logAudit({
          companyId,
          userId: safeUserId(userId) || 'system',
          action: 'delete',
          tableName: 'fixed_assets',
          recordId: id,
          newValues: { code, reversedCapitalization: true },
        }).catch(() => undefined);
      }
      return { success: true };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /**
   * Monthly depreciation run: per-asset JEs (Dr 52601 / Cr 12102,
   * reference DEP-YYYY-MM-<code>) + accumulated bumps — ONE transaction.
   * Idempotent per asset-month (existing reference skips). Refuses future
   * months and closed fiscal years.
   */
  async runDepreciation(
    companyId: string,
    year: number,
    month: number,
    userId?: string
  ): Promise<{ success: boolean; data?: { posted: number; skipped: number; total: number }; error?: string }> {
    try {
      const v = validateInput(depreciationRunSchema, { companyId, year, month });
      if (!v.success) return { success: false, error: v.error };
      const adapter = await getDbAdapter();
      const preview = await loadDepreciationPreview(companyId, year, month, adapter);
      if (!preview.success || !preview.data) return { success: false, error: preview.error };
      const { asOf, lines, skipped, total } = preview.data;
      const { assertAccountingPeriodOpen } = await import('@/modules/accounting/yearEnd');
      const gate = await assertAccountingPeriodOpen(companyId, asOf, adapter);
      if (!gate.open) {
        return { success: false, error: `السنة المالية ${gate.period.year} مقفلة — لا يمكن الترحيل بتاريخ داخلها` };
      }
      const taxGate = await assertTaxPeriodOpenForAsset(companyId, asOf, adapter);
      if (!taxGate.open) return { success: false, error: taxGate.error };
      const accs = await resolveDepreciationAccounts(companyId);
      if (!accs.success || !accs.ids) return { success: false, error: accs.error };
      const statements: TxStatement[] = [];
      let posted = 0;
      for (const line of lines) {
        const amount = line.charge;
        const ref = `DEP-${year}-${String(month).padStart(2, '0')}-${line.code}`;
        statements.push(
          buildJournalEntryStatement(companyId, {
            reference: ref,
            description: `إهلاك ${line.nameAr} — ${year}/${String(month).padStart(2, '0')}`,
            date: asOf,
            totalAmount: amount,
            entries: [
              { accountId: accs.ids.expense, debit: amount, credit: 0, memo: `إهلاك ${line.code}` },
              { accountId: accs.ids.accumulated, debit: 0, credit: amount, memo: `مجمع إهلاك ${line.code}` },
            ],
          })
        );
        statements.push({
          sql: `UPDATE fixed_assets SET accumulated_depreciation = COALESCE(accumulated_depreciation, 0) + $1::numeric, updated_by = $4::uuid, updated_at = NOW()
                WHERE id = $2::uuid AND company_id = $3::uuid AND status = 'active'`,
          params: [amount, line.assetId, companyId, safeUserId(userId)],
        });
        posted++;
      }
      if (!statements.length) return { success: true, data: { posted: 0, skipped, total: 0 } };
      const result = await runTransaction(statements);
      if (!result.success) return { success: false, error: result.error };
      await logAudit({
        companyId,
        userId: safeUserId(userId) || 'system',
        action: 'post',
        tableName: 'fixed_assets',
        recordId: `${year}-${String(month).padStart(2, '0')}`,
        newValues: { posted, skipped, total },
      }).catch(() => undefined);
      return { success: true, data: { posted, skipped, total } };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /**
   * Dispose an active asset: clear cost + accumulated, book proceeds to the
   * cash box, plug gain/loss — ONE atomic JE + terminal flip.
   * Gain → Cr 41902 (disposal gains); loss → Dr 52301 misc expenses.
   */
  async disposeFixedAsset(
    companyId: string,
    id: string,
    input: { date?: string; proceeds?: number; cashBoxId?: string; reason: string },
    userId?: string
  ): Promise<{ success: boolean; data?: { reference: string; gain: number; loss: number; catchUpDepreciation: number }; error?: string }> {
    try {
      const v = validateInput(disposeFixedAssetSchema, { companyId, id, ...input });
      if (!v.success) return { success: false, error: v.error };
      const date = v.data.date || todayStr();
      const proceeds = round2(Number(v.data.proceeds) || 0);
      if (date > todayStr()) {
        return { success: false, error: 'Disposal date cannot be in the future' };
      }
      if (proceeds > 0 && !v.data.cashBoxId) {
        return { success: false, error: 'Cash box is required when disposal has proceeds' };
      }
      const adapter = await getDbAdapter();
      let row: Record<string, unknown> | undefined;
      if (isElectronPg() && assetsRpc()?.byId) {
        const res = (await assetsRpc()!.byId!({ id })) as RpcEnvelope;
        if (!res.success) return { success: false, error: res.error };
        row = res.rows?.[0] as Record<string, unknown> | undefined;
      } else {
        const res = await adapter.query(
          `SELECT * FROM fixed_assets WHERE id = $1::uuid AND company_id = $2::uuid`,
          [id, companyId]
        );
        if (!res.success) return { success: false, error: res.error };
        row = res.rows?.[0] as Record<string, unknown> | undefined;
      }
      if (!row) return { success: false, error: 'Fixed asset not found' };
      const asset = mapAssetRow(row);
      if (asset.status !== 'active') return { success: false, error: 'Asset already disposed' };
      if (date < asset.purchaseDate) {
        return { success: false, error: 'Disposal date cannot be before the purchase date' };
      }
      const { assertAccountingPeriodOpen } = await import('@/modules/accounting/yearEnd');
      const gate = await assertAccountingPeriodOpen(companyId, date, adapter);
      if (!gate.open) {
        return { success: false, error: `السنة المالية ${gate.period.year} مقفلة — لا يمكن الترحيل بتاريخ داخلها` };
      }
      const taxGate = await assertTaxPeriodOpenForAsset(companyId, date, adapter);
      if (!taxGate.open) return { success: false, error: taxGate.error };
      // Depreciation is charged up to derecognition: catch up every month
      // since the last run inside this same JE, then measure gain/loss
      // against the disposal-date NBV (not the stale register figure).
      const preview = previewDisposal(asset, date, proceeds);
      const { gain, loss } = preview;
      const accs = await resolveDepreciationAccounts(companyId);
      if (!accs.success || !accs.ids) return { success: false, error: accs.error };
      let cashAcc: string | null = null;
      if (proceeds > 0) {
        cashAcc = await getCashBoxAccountId(companyId, v.data.cashBoxId || null);
        if (!cashAcc) return { success: false, error: 'Cash box has no GL account' };
      }
      const misc = await getDefaultAccountId(companyId, 'default_misc_expense');
      const surplus = (await getDefaultAccountId(companyId, 'default_asset_disposal_gain'))
        || await getDefaultAccountId(companyId, 'default_inventory_surplus');
      if (loss > 0 && !misc) return { success: false, error: 'Misc-expense account not configured (52301)' };
      if (gain > 0 && !surplus) return { success: false, error: 'Disposal-gains account not configured (41902)' };
      const reference = `DSP-${asset.code}`;
      const dup = await probeTxByReference(companyId, reference, adapter);
      if (!dup.success) return { success: false, error: dup.error };
      if (dup.rows?.length) return { success: false, error: `Disposal journal ${reference} already exists — the asset may need a page refresh` };
      const entries: Array<{ accountId: string; debit: number; credit: number; memo: string }> = [];
      if (preview.catchUpDepreciation > 0.005) {
        entries.push(
          { accountId: accs.ids.expense, debit: preview.catchUpDepreciation, credit: 0, memo: `إهلاك حتى الاستبعاد ${asset.code}` },
          { accountId: accs.ids.accumulated, debit: 0, credit: preview.catchUpDepreciation, memo: `مجمع إهلاك حتى الاستبعاد ${asset.code}` },
        );
      }
      entries.push(
        { accountId: accs.ids.accumulated, debit: preview.accumulatedAtDisposal, credit: 0, memo: `تصفية مجمع إهلاك ${asset.code}` },
      );
      if (proceeds > 0 && cashAcc) {
        entries.push({ accountId: cashAcc, debit: proceeds, credit: 0, memo: `متحصلات استبعاد ${asset.code}` });
      }
      if (loss > 0 && misc) {
        entries.push({ accountId: misc, debit: loss, credit: 0, memo: `خسائر استبعاد أصل — ${v.data.reason}` });
      }
      entries.push({ accountId: accs.ids.fixedAssets, debit: 0, credit: asset.cost, memo: `استبعاد تكلفة ${asset.code}` });
      if (gain > 0 && surplus) {
        entries.push({ accountId: surplus, debit: 0, credit: gain, memo: `أرباح استبعاد أصل — ${v.data.reason}` });
      }
      const dr = round2(entries.reduce((s, e) => s + e.debit, 0));
      const cr = round2(entries.reduce((s, e) => s + e.credit, 0));
      if (Math.abs(dr - cr) > 0.01) return { success: false, error: 'Disposal entry out of balance' };
      const statements: TxStatement[] = [
        buildJournalEntryStatement(companyId, {
          reference,
          description: `استبعاد أصل ثابت ${asset.code} — ${v.data.reason}`,
          date,
          totalAmount: dr,
          entries: entries.map((e) => ({ ...e, memo: e.memo })),
        }),
        {
          sql: `UPDATE fixed_assets SET status = 'disposed', disposed_at = $3::date, accumulated_depreciation = $5::numeric, updated_by = $4::uuid, updated_at = NOW()
                WHERE id = $1::uuid AND company_id = $2::uuid AND status = 'active' RETURNING id`,
          params: [id, companyId, date, safeUserId(userId), preview.accumulatedAtDisposal],
        },
      ];
      const result = await runTransaction(statements);
      if (!result.success) return { success: false, error: result.error };
      await logAudit({
        companyId,
        userId: safeUserId(userId) || 'system',
        action: 'post',
        tableName: 'fixed_assets',
        recordId: id,
        newValues: { reference, gain, loss, catchUpDepreciation: preview.catchUpDepreciation },
      }).catch(() => undefined);
      return { success: true, data: { reference, gain, loss, catchUpDepreciation: preview.catchUpDepreciation } };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },
};

function todayStr(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
