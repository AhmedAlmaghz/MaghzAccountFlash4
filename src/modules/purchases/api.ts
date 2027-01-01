import { z } from 'zod';
import { getDbAdapter, isElectronPg } from '@/core/database/adapters';
import { safeUserId, resolveExistingUserId } from '@/core/utils/userIdValidator';
import { validateDeleteReason } from '@/core/utils/softDelete';
import { splitPagedRpcRows } from '@/core/utils/pagedRpc';
import { validateInput, idCompanySchema, companyIdSchema, uuidSchema, createSupplierSchema, createPurchaseInvoiceSchema, createPurchaseOrderSchema, createPurchaseReturnSchema } from '@/core/utils/validation';
import { clampPageArgs, paginatedResult, type PaginatedQueryResult } from '@/core/utils/pagination';
import { readPageAggregates } from '@/core/utils/pageAggregates';
import { YER_CODE } from '@/core/utils/currencyConverter';
import { snapshotLineUnit } from '@/core/utils/unitConversion';
import { toDateString } from '@/core/utils/mapPgRow';
import { localToday } from '@/core/utils/date';
import { getNextDocumentNumber } from '@/core/api';
import { resolvePostingAccounts, getDefaultAccountId, buildPurchaseInvoicePostingStatements, buildPurchaseReturnPostingStatements, getCashBoxAccountId as getCashBoxGLAccountId } from '@/core/utils/journalEntryGenerator';
import type {
  Supplier,
  PurchaseInvoice,
  PurchaseInvoiceLine,
  PurchaseOrder,
  PurchaseOrderLine,
  PurchaseReturn,
  PurchaseReturnLine,
  SupplierStatementItem,
  ApAgingBucket,
} from './types';

// Typed RPC bridge for Purchases (AP mirror of the sales slice). In Electron
// the renderer sends a structured payload and the main process derives
// `company_id` from the authenticated session — the renderer can never touch
// another company's supplier ledger. The fallback path (PGlite / e2e) still
// uses `adapter.query` with explicit `company_id = $N` filters, and both
// paths issue byte-equivalent SQL so a tenant reads the same balances.
type RpcEnvelope = { success: boolean; rows?: Record<string, unknown>[]; error?: string };

async function invokePurchasesRpc(method: string, payload: Record<string, unknown> = {}): Promise<RpcEnvelope> {
  const purchases = (typeof window !== 'undefined' && window.electronDB?.purchases) as
    | Record<string, ((p: Record<string, unknown>) => Promise<RpcEnvelope>) | undefined>
    | undefined;
  const fn = purchases?.[method];
  if (!fn) return { success: false, error: 'RPC unavailable' };
  try {
    // `call(purchases, ...)` preserves the surface object as `this` so the e2e
    // shim handlers (which call `this._cid()`) resolve the company id.
    return await fn.call(purchases, payload);
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function mapSupplierRows(rows: Record<string, unknown>[] | undefined): Supplier[] {
  return (rows || []).map((r) => {
    const mapped = mapSupplier(r);
    if (r.computed_balance !== undefined) mapped.balance = Number(r.computed_balance) || 0;
    return mapped;
  });
}

// The typed channels fold a document's lines into one `lines` json array (one
// round-trip instead of two). node-postgres may hand it back parsed or as a
// string depending on the driver path, so accept both.
function parseJsonLines(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value as Record<string, unknown>[];
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function firstId(rows?: Record<string, unknown>[]): string | undefined {
  const first = rows && rows.length > 0 ? rows[0] : undefined;
  return first && 'id' in first && first.id != null ? String(first.id) : undefined;
}

// Aging bucketing lives here (not in the SQL) because the bucket boundaries
// depend on "today" in the caller's clock. Both backends hand the same leg
// rows to it — invoice dues, opening balance, posted payments, posted returns
// — so a bucket never depends on which backend answered the query.
function bucketAgingLegs(rows: Record<string, unknown>[]): ApAgingBucket[] {
  const buckets: Record<string, number> = { '0-30': 0, '31-60': 0, '61-90': 0, '91+': 0 };
  const now = new Date();

  for (const row of rows) {
    const dueRaw = (row.aging_date as string) || (row.due_date as string) || (row.date as string);
    if (!dueRaw) continue;
    const due = new Date(dueRaw as string);
    if (isNaN(due.getTime())) continue;
    const remaining = Number((row.due_amount as number) ?? 0);
    if (remaining === 0) continue;
    const diffDays = Math.floor((now.getTime() - due.getTime()) / (1000 * 60 * 60 * 24));
    // Negative credits (payments/returns) reduce the bucket they fall in.
    if (diffDays <= 30) buckets['0-30'] += remaining;
    else if (diffDays <= 60) buckets['31-60'] += remaining;
    else if (diffDays <= 90) buckets['61-90'] += remaining;
    else buckets['91+'] += remaining;
  }

  return Object.entries(buckets).map(([bucket, amount]) => ({
    bucket,
    amount,
    count: amount > 0 ? 1 : 0,
  }));
}

function toNum(v: unknown): number {
  const n = Number(v);
  return isNaN(n) ? 0 : n;
}

// ─── Caller totals are never trusted ─────────────────────────────────────────
// Posting books HEADER amounts (subtotal/discount/VAT/total) while stock
// moves by LINE quantities — a caller-supplied lineTotal or header total that
// disagrees with Σ(qty×price) silently diverged JE vs stock vs payable.
// Every create/update below recomputes line totals from qty×price (2dp, the
// editor convention) and re-derives the header from them. Stored invoice
// subtotal is NET of the header discount (postInvoice recovers gross =
// net + discount) — preserved here.
type PurchaseLineLike = { quantity?: unknown; unitPrice?: unknown; lineTotal?: unknown };
const round2P = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;
function recomputeLineTotals<T extends PurchaseLineLike>(lines: readonly T[] | undefined): T[] {
  if (!lines) return lines as unknown as T[];
  return lines.map((l) => ({ ...l, lineTotal: round2P((Number(l.quantity) || 0) * (Number(l.unitPrice) || 0)) })) as T[];
}
function sumLineTotals(lines: readonly PurchaseLineLike[] | undefined): number {
  return round2P((lines || []).reduce((s, l) => s + (Number(l.lineTotal) || 0), 0));
}

// Web-path tenant-reference validation: the web line inserts JOIN products
// on company_id, so a missing/foreign product silently dropped its line
// while the header claimed the full total (desktop throws + rolls back).
// Validate every reference up front and fail loudly instead.
async function assertTenantReferences(
  companyId: string,
  refs: { supplierId?: string | null; cashBoxId?: string | null; lines?: readonly PurchaseLineLike[] },
): Promise<string | null> {
  const adapter = await getDbAdapter();
  if (refs.supplierId) {
    const r = await adapter.query('SELECT id FROM suppliers WHERE id = $1::uuid AND company_id = $2::uuid', [refs.supplierId, companyId]);
    if (!r.success || !r.rows?.length) return 'Supplier not found in company';
  }
  if (refs.cashBoxId) {
    const r = await adapter.query('SELECT id FROM cash_boxes WHERE id = $1::uuid AND company_id = $2::uuid', [refs.cashBoxId, companyId]);
    if (!r.success || !r.rows?.length) return 'Cash box not found in company';
  }
  const productIds = [...new Set((refs.lines || []).map((l) => String((l as { productId?: unknown }).productId || '')).filter(Boolean))];
  if (productIds.length) {
    const r = await adapter.query('SELECT id FROM products WHERE company_id = $1::uuid AND id = ANY($2::uuid[])', [companyId, productIds]);
    if (!r.success || (r.rows || []).length !== productIds.length) return 'Product not found in company';
  }
  return null;
}

function mapSupplier(row: Record<string, unknown>): Supplier {
  return {
    id: String(row.id),
    companyId: String(row.company_id || row.companyId),
    code: row.code ? String(row.code) : undefined,
    name: String(row.name),
    phone: row.phone ? String(row.phone) : undefined,
    email: row.email ? String(row.email) : undefined,
    address: row.address ? String(row.address) : undefined,
    taxNumber: row.tax_number ? String(row.tax_number) : undefined,
    balance: toNum(row.balance),
    isActive: row.is_active !== undefined ? Boolean(row.is_active) : true,
    createdAt: row.created_at ? String(row.created_at) : undefined,
    updatedAt: row.updated_at ? String(row.updated_at) : undefined,
  };
}

// Mirror of sales/api.ts: the DB rejects duplicate document numbers (0005
// uniques); on a 23505 the caller re-allocates a fresh number and retries
// instead of surfacing a raw constraint error to a second concurrent user.
const isDuplicateKeyError = (err: string | undefined): boolean =>
  !!err && /23505|duplicate key|unique constraint/i.test(err);
const OCC_CONFLICT_MESSAGE_P = 'Document was modified by another user — reload the form';
// Same guarded-write pattern as sales/api.ts: the version predicate runs
// INSIDE the transaction that also replaces the lines (FOR UPDATE serializes
// rivals; 1/0 aborts the whole tx on a stale save so the loser's lines never
// land behind a rival's edit).
const occGuardSqlP = (table: string): string =>
  `WITH guard AS (SELECT id FROM ${table} WHERE id = $1::uuid AND company_id = $2::uuid AND doc_version = $3::int FOR UPDATE) SELECT 1 / (SELECT COUNT(*) FROM guard) AS ok`;
const isOccConflictErrorP = (err: string | undefined): boolean => !!err && /division by zero/i.test(err);

function mapInvoice(row: Record<string, unknown>): PurchaseInvoice {
  return {
    id: String(row.id),
    companyId: String(row.company_id || row.companyId),
    invoiceNumber: String(row.invoice_number || row.invoiceNumber || ''),
    reference: row.reference ? String(row.reference) : undefined,
    supplierId: String(row.supplier_id || row.supplierId),
    supplier: row.supplier_name
      ? { id: String(row.supplier_id || row.supplierId), companyId: String(row.company_id || row.companyId), name: String(row.supplier_name), balance: 0, isActive: true }
      : undefined,
    purchaseOrderId: row.purchase_order_id ? String(row.purchase_order_id) : undefined,
    date: row.date ? (toDateString(row.date) ?? '') : '',
    dueDate: row.due_date ? (toDateString(row.due_date) ?? undefined) : undefined,
    subtotal: toNum(row.subtotal),
    discountAmount: toNum(row.discount_amount || row.discountAmount),
    vatAmount: toNum(row.vat_amount || row.vatAmount),
    totalAmount: toNum(row.total_amount || row.totalAmount),
    paidAmount: toNum(row.paid_amount || row.paidAmount),
    currencyCode: row.currency_code ? String(row.currency_code) : YER_CODE,
    exchangeRate: row.exchange_rate !== undefined ? toNum(row.exchange_rate) : 1,
    baseCurrencyAmount: row.base_currency_amount !== undefined ? toNum(row.base_currency_amount) : 0,
    baseCurrencyPaid: row.base_currency_paid !== undefined ? toNum(row.base_currency_paid) : 0,
    paymentType: String(row.payment_type || 'credit'),
    cashBoxId: row.cash_box_id ? String(row.cash_box_id) : undefined,
    status: (row.status as PurchaseInvoice["status"]) || 'draft',
    notes: row.notes ? String(row.notes) : undefined,
    createdAt: row.created_at ? String(row.created_at) : undefined,
    updatedAt: row.updated_at ? String(row.updated_at) : undefined,
    docVersion: row.doc_version !== undefined && row.doc_version !== null ? toNum(row.doc_version) : 1,
    // Soft delete (0018).
    deletedAt: row.deleted_at ? String(row.deleted_at) : row.deletedAt ? String(row.deletedAt) : null,
    deletedBy: row.deleted_by ? String(row.deleted_by) : row.deletedBy ? String(row.deletedBy) : null,
    deletedReason: row.deleted_reason ? String(row.deleted_reason) : row.deletedReason ? String(row.deletedReason) : null,
    lines: [],
  };
}

function mapInvoiceLine(row: Record<string, unknown>): PurchaseInvoiceLine {
  return {
    id: row.id ? String(row.id) : undefined,
    invoiceId: row.invoice_id ? String(row.invoice_id) : undefined,
    productId: row.product_id ? String(row.product_id) : undefined,
    productName: row.product_name ? String(row.product_name) : undefined,
    productCode: row.product_code ? String(row.product_code) : undefined,
    barcode: row.barcode ? String(row.barcode) : undefined,
    sku: row.sku ? String(row.sku) : undefined,
    unit: row.unit ? String(row.unit) : undefined,
    unitId: row.unit_id ? String(row.unit_id) : undefined,
    unitFactor: row.unit_factor !== undefined && row.unit_factor !== null ? toNum(row.unit_factor) : 1,
    baseQuantity: row.base_quantity !== undefined && row.base_quantity !== null ? toNum(row.base_quantity) : toNum(row.quantity),
    unitName: row.unit_name ? String(row.unit_name) : undefined,
    description: row.description ? String(row.description) : undefined,
    quantity: toNum(row.quantity),
    unitPrice: toNum(row.unit_price || row.unitPrice),
    // Per-line discount/VAT removed from purchase_invoice_lines (0007) —
    // discount/VAT now live on the invoice head only.
    lineTotal: toNum(row.line_total || row.lineTotal),
    discountPercent: 0,
    vatPercent: 0,
    currencyCode: row.currency_code ? String(row.currency_code) : YER_CODE,
    exchangeRate: row.exchange_rate !== undefined ? toNum(row.exchange_rate) : 1,
    baseCurrencyLineTotal: row.base_currency_line_total !== undefined ? toNum(row.base_currency_line_total) : 0,
  };
}

function mapOrder(row: Record<string, unknown>): PurchaseOrder {
  return {
    id: String(row.id),
    companyId: String(row.company_id || row.companyId),
    orderNumber: String(row.order_number || row.orderNumber || ''),
    reference: row.reference ? String(row.reference) : undefined,
    supplierId: String(row.supplier_id || row.supplierId),
    supplier: row.supplier_name
      ? { id: String(row.supplier_id || row.supplierId), companyId: String(row.company_id || row.companyId), name: String(row.supplier_name), balance: 0, isActive: true }
      : undefined,
    date: row.date ? (toDateString(row.date) ?? '') : '',
    expectedDate: row.expected_date ? (toDateString(row.expected_date) ?? undefined) : undefined,
    totalAmount: toNum(row.total_amount || row.totalAmount),
    paymentType: String(row.payment_type || 'credit'),
    cashBoxId: row.cash_box_id ? String(row.cash_box_id) : undefined,
    status: (row.status as PurchaseOrder["status"]) || 'draft',
    notes: row.notes ? String(row.notes) : undefined,
    createdAt: row.created_at ? String(row.created_at) : undefined,
    updatedAt: row.updated_at ? String(row.updated_at) : undefined,
    docVersion: row.doc_version !== undefined && row.doc_version !== null ? toNum(row.doc_version) : 1,
    lines: [],
  };
}

function mapOrderLine(row: Record<string, unknown>): PurchaseOrderLine {
  return {
    id: row.id ? String(row.id) : undefined,
    orderId: row.order_id ? String(row.order_id) : undefined,
    productId: row.product_id ? String(row.product_id) : undefined,
    productName: row.product_name ? String(row.product_name) : undefined,
    productCode: row.product_code ? String(row.product_code) : undefined,
    barcode: row.barcode ? String(row.barcode) : undefined,
    sku: row.sku ? String(row.sku) : undefined,
    unit: row.unit ? String(row.unit) : undefined,
    unitId: row.unit_id ? String(row.unit_id) : undefined,
    unitFactor: row.unit_factor !== undefined && row.unit_factor !== null ? toNum(row.unit_factor) : 1,
    baseQuantity: row.base_quantity !== undefined && row.base_quantity !== null ? toNum(row.base_quantity) : toNum(row.quantity),
    unitName: row.unit_name ? String(row.unit_name) : undefined,
    description: row.description ? String(row.description) : undefined,
    quantity: toNum(row.quantity),
    unitPrice: toNum(row.unit_price || row.unitPrice),
    lineTotal: toNum(row.line_total || row.lineTotal),
    receivedQuantity: row.received_quantity ? toNum(row.received_quantity) : undefined,
  };
}

function mapReturn(row: Record<string, unknown>): PurchaseReturn {
  return {
    id: String(row.id),
    companyId: String(row.company_id || row.companyId),
    returnNumber: String(row.return_number || row.returnNumber || ''),
    reference: row.reference ? String(row.reference) : undefined,
    invoiceId: row.invoice_id ? String(row.invoice_id) : undefined,
    invoiceNumber: row.invoice_number ? String(row.invoice_number) : undefined,
    supplierId: String(row.supplier_id || row.supplierId),
    supplier: row.supplier_name
      ? { id: String(row.supplier_id || row.supplierId), companyId: String(row.company_id || row.companyId), name: String(row.supplier_name), balance: 0, isActive: true }
      : undefined,
    date: row.date ? (toDateString(row.date) ?? '') : '',
    subtotal: toNum(row.subtotal),
    vatAmount: toNum(row.vat_amount || row.vatAmount),
    totalAmount: toNum(row.total_amount || row.totalAmount),
    currencyCode: row.currency_code ? String(row.currency_code) : undefined,
    exchangeRate: row.exchange_rate !== undefined && row.exchange_rate !== null ? toNum(row.exchange_rate) : undefined,
    baseCurrencyAmount: row.base_currency_amount !== undefined && row.base_currency_amount !== null ? toNum(row.base_currency_amount) : undefined,
    paymentType: String(row.payment_type || 'credit'),
    cashBoxId: row.cash_box_id ? String(row.cash_box_id) : undefined,
    status: (row.status as PurchaseReturn["status"]) || 'draft',
    notes: row.notes ? String(row.notes) : undefined,
    reason: row.reason ? String(row.reason) : undefined,
    createdAt: row.created_at ? String(row.created_at) : undefined,
    updatedAt: row.updated_at ? String(row.updated_at) : undefined,
    docVersion: row.doc_version !== undefined && row.doc_version !== null ? toNum(row.doc_version) : 1,
    // Soft delete (0018).
    deletedAt: row.deleted_at ? String(row.deleted_at) : row.deletedAt ? String(row.deletedAt) : null,
    deletedBy: row.deleted_by ? String(row.deleted_by) : row.deletedBy ? String(row.deletedBy) : null,
    deletedReason: row.deleted_reason ? String(row.deleted_reason) : row.deletedReason ? String(row.deletedReason) : null,
    lines: [],
  };
}

function mapReturnLine(row: Record<string, unknown>): PurchaseReturnLine {
  return {
    id: row.id ? String(row.id) : undefined,
    returnId: row.return_id ? String(row.return_id) : undefined,
    productId: row.product_id ? String(row.product_id) : undefined,
    productName: row.product_name ? String(row.product_name) : undefined,
    productCode: row.product_code ? String(row.product_code) : undefined,
    barcode: row.barcode ? String(row.barcode) : undefined,
    sku: row.sku ? String(row.sku) : undefined,
    unit: row.unit ? String(row.unit) : undefined,
    unitId: row.unit_id ? String(row.unit_id) : undefined,
    unitFactor: row.unit_factor !== undefined && row.unit_factor !== null ? toNum(row.unit_factor) : 1,
    baseQuantity: row.base_quantity !== undefined && row.base_quantity !== null ? toNum(row.base_quantity) : toNum(row.quantity),
    unitName: row.unit_name ? String(row.unit_name) : undefined,
    description: row.description ? String(row.description) : undefined,
    quantity: toNum(row.quantity),
    unitPrice: toNum(row.unit_price || row.unitPrice),
    lineTotal: toNum(row.line_total || row.lineTotal),
  };
}

export const purchasesApi = {
  // ─── Suppliers ────────────────────────────────────────────────────────────
  async getSuppliers(companyId: string): Promise<{ success: boolean; data?: Supplier[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (isElectronPg()) {
        const result = await invokePurchasesRpc('getSuppliers', { companyId });
        return result.success
          ? { success: true, data: mapSupplierRows(result.rows) }
          : { success: false, error: result.error };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `SELECT s.*,
                (COALESCE(s.opening_balance,0)
                  + COALESCE((SELECT SUM(COALESCE(pi.base_currency_amount, pi.total_amount)) FROM purchase_invoices pi WHERE pi.supplier_id = s.id AND pi.company_id = s.company_id AND pi.status IN ('posted', 'partially_paid', 'paid') AND pi.deleted_at IS NULL AND COALESCE(pi.payment_type, 'credit') <> 'cash'),0)
                 - COALESCE((SELECT SUM(COALESCE(pv.base_currency_amount, pv.amount)) FROM payment_vouchers pv WHERE pv.supplier_id = s.id AND pv.company_id = s.company_id AND pv.status = 'posted' AND pv.deleted_at IS NULL),0)
                  - COALESCE((SELECT SUM(COALESCE(NULLIF(pr.base_currency_amount, 0), pr.total_amount)) FROM purchase_returns pr WHERE pr.supplier_id = s.id AND pr.company_id = s.company_id AND pr.status = 'posted' AND pr.deleted_at IS NULL),0)
                ) AS computed_balance
         FROM suppliers s WHERE s.company_id = $1 AND s.is_active = true ORDER BY s.name`,
        [companyId]
      );
      if (result.success) {
        const rows = (result.rows || []).map((r: Record<string, unknown>) => {
          const mapped = mapSupplier(r);
          if (r.computed_balance !== undefined) mapped.balance = Number(r.computed_balance) || 0;
          return mapped;
        });
        return { success: true, data: rows };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getSuppliersPaginated(
    companyId: string,
    page: number,
    pageSize: number,
    filters?: { isActive?: boolean; search?: string }
  ): Promise<PaginatedQueryResult<Supplier>> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      const { page: p, pageSize: ps, offset } = clampPageArgs(page, pageSize);
      if (isElectronPg()) {
        const result = await invokePurchasesRpc('getSuppliersPaginated', {
          companyId,
          page: p,
          pageSize: ps,
          isActive: filters?.isActive ?? null,
          search: filters?.search ?? null,
        });
        if (!result.success) return { success: false, error: result.error };
        const { rows, total, aggregates } = splitPagedRpcRows(result.rows);
                return { success: true, data: paginatedResult(mapSupplierRows(rows), total, p, ps, aggregates) };
      }
      const adapter = await getDbAdapter();

      const conditions: string[] = ['company_id = $1'];
      const params: unknown[] = [companyId];
      if (filters?.isActive !== undefined) {
        params.push(filters.isActive);
        conditions.push(`is_active = $${params.length}`);
      }
      if (filters?.search) {
        params.push(`%${filters.search}%`);
        conditions.push(`name ILIKE $${params.length}`);
      }
      const where = conditions.join(' AND ');

      // Payable balance per supplier — one definition shared by the page
      // query and the card aggregates (all rows, not only this page).
      const balanceExpr = `(COALESCE(s.opening_balance,0)
                  + COALESCE((SELECT SUM(COALESCE(pi.base_currency_amount, pi.total_amount)) FROM purchase_invoices pi WHERE pi.supplier_id = s.id AND pi.company_id = s.company_id AND pi.status IN ('posted', 'partially_paid', 'paid') AND pi.deleted_at IS NULL AND COALESCE(pi.payment_type, 'credit') <> 'cash'),0)
                 - COALESCE((SELECT SUM(COALESCE(pv.base_currency_amount, pv.amount)) FROM payment_vouchers pv WHERE pv.supplier_id = s.id AND pv.company_id = s.company_id AND pv.status = 'posted' AND pv.deleted_at IS NULL),0)
                  - COALESCE((SELECT SUM(COALESCE(NULLIF(pr.base_currency_amount, 0), pr.total_amount)) FROM purchase_returns pr WHERE pr.supplier_id = s.id AND pr.company_id = s.company_id AND pr.status = 'posted' AND pr.deleted_at IS NULL),0)
                )`;

      const countResult = await adapter.query(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE cb.is_active)::int AS agg_active_count,
                COALESCE(SUM(cb.bal), 0) AS agg_total_balance,
                COALESCE(SUM(GREATEST(cb.bal, 0)), 0) AS agg_payable_total,
                COALESCE(SUM(ABS(LEAST(cb.bal, 0))), 0) AS agg_credit_total
         FROM (SELECT s.is_active, ${balanceExpr} AS bal FROM suppliers s WHERE ${where}) cb`,
        params
      );
      const total = Number(countResult.rows?.[0]?.total || 0);
      const aggregates = readPageAggregates(countResult.rows?.[0]);

      params.push(ps);
      params.push(offset);
      const limitIdx = params.length - 1;
      const offsetIdx = params.length;

      const dataResult = await adapter.query(
        `SELECT s.*, ${balanceExpr} AS computed_balance
         FROM suppliers s WHERE ${where} ORDER BY s.name LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        params
      );
      if (!dataResult.success) return { success: false, error: dataResult.error };

      const items = (dataResult.rows || []).map((r: Record<string, unknown>) => {
        const mapped = mapSupplier(r);
        if (r.computed_balance !== undefined) mapped.balance = Number(r.computed_balance) || 0;
        return mapped;
      });
      return { success: true, data: paginatedResult(items, total, p, ps, aggregates) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getSupplierById(id: string, companyId: string): Promise<{ success: boolean; data?: Supplier; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const result = await invokePurchasesRpc('getSupplierById', { id });
        if (!result.success) return { success: false, error: result.error };
        const row = result.rows?.[0];
        if (!row) return { success: false, error: 'Supplier not found' };
        const mapped = mapSupplier(row);
        if (row.computed_balance !== undefined) mapped.balance = Number(row.computed_balance) || 0;
        return { success: true, data: mapped };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `SELECT s.*,
                (COALESCE(s.opening_balance,0)
                  + COALESCE((SELECT SUM(COALESCE(pi.base_currency_amount, pi.total_amount)) FROM purchase_invoices pi WHERE pi.supplier_id = s.id AND pi.company_id = s.company_id AND pi.status IN ('posted', 'partially_paid', 'paid') AND pi.deleted_at IS NULL AND COALESCE(pi.payment_type, 'credit') <> 'cash'),0)
                 - COALESCE((SELECT SUM(COALESCE(pv.base_currency_amount, pv.amount)) FROM payment_vouchers pv WHERE pv.supplier_id = s.id AND pv.company_id = s.company_id AND pv.status = 'posted' AND pv.deleted_at IS NULL),0)
                  - COALESCE((SELECT SUM(COALESCE(NULLIF(pr.base_currency_amount, 0), pr.total_amount)) FROM purchase_returns pr WHERE pr.supplier_id = s.id AND pr.company_id = s.company_id AND pr.status = 'posted' AND pr.deleted_at IS NULL),0)
                ) AS computed_balance
         FROM suppliers s WHERE s.id = $1 AND s.company_id = $2 LIMIT 1`,
        [id, companyId]
      );
      if (result.success && result.rows?.[0]) {
        const mapped = mapSupplier(result.rows[0] as Record<string, unknown>);
        if ((result.rows[0] as Record<string, unknown>).computed_balance !== undefined) mapped.balance = Number((result.rows[0] as Record<string, unknown>).computed_balance) || 0;
        return { success: true, data: mapped };
      }
      return { success: false, error: result.error || 'Supplier not found' };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async createSupplier(data: Omit<Supplier, 'id'>, _userId?: string): Promise<{ success: boolean; id?: string; error?: string; warning?: string }> {
    try {
      const validation = validateInput(createSupplierSchema, data);
      if (!validation.success) return { success: false, error: validation.error };
      // Document-number generation stays here (document_sequences) so the main
      // process never owns the sequence table — one implementation only.
      // validation.data carries Zod defaults (isActive=true, balance=0) — raw
      // `data` would send undefined → NOT NULL violation on is_active.
      // Defensive: a {success:true} without data (partial mocks, future
      // validators) must not crash code reads below — fall back to the
      // caller's payload, which is what the defaults were filling anyway.
      let supplierData = validation.data ?? data;
      if (!supplierData.code) {
        const seq = await getNextDocumentNumber(supplierData.companyId, 'supplier');
        if (seq.success && seq.number) {
          supplierData = { ...supplierData, code: seq.number };
        }
      }
      let result;
      if (isElectronPg()) {
        const rpc = await invokePurchasesRpc('createSupplier', {
          code: String(supplierData.code || ''),
          name: String(supplierData.name || ''),
          phone: supplierData.phone ?? null,
          email: supplierData.email ?? null,
          address: supplierData.address ?? null,
          taxNumber: supplierData.taxNumber ?? null,
          balance: Number(supplierData.balance) || 0,
          isActive: supplierData.isActive,
        });
        result = { success: rpc.success, rows: rpc.rows, error: rpc.error };
        // Phase-83: fail fast here (the shared tail only runs on success).
        if (!rpc.success) return { success: false, error: rpc.error };
      } else {
        const adapter = await getDbAdapter();
        result = await adapter.query(
          `INSERT INTO suppliers (company_id, code, name, phone, email, address, tax_number, balance, is_active, created_by, updated_by)
          VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10::uuid, $11::uuid) RETURNING id`,
          [supplierData.companyId, supplierData.code, supplierData.name, supplierData.phone ?? null, supplierData.email ?? null, supplierData.address ?? null, supplierData.taxNumber ?? null, Number(supplierData.balance) || 0, supplierData.isActive ?? true, safeUserId(_userId), safeUserId(_userId)]
        );
      }
      if (result.success && result.rows?.[0]) {
        const supplierId = String(result.rows[0].id);
        // Opening balance: post a balanced JE (Dr Opening Equity / Cr AP).
        // The posting result was DISCARDED — a failed opening entry left a
        // supplier whose statement balances and whose ledger does not, with
        // the caller told everything worked. Reported as a warning instead.
        const opening = Number(supplierData.openingBalance) || 0;
        if (opening > 0 && !supplierData.openingBalancePosted) {
          const { postSupplierOpening } = await import('@/core/utils/openingBalance');
          const posted = await postSupplierOpening(supplierData.companyId, { id: supplierId, name: supplierData.name, amount: opening, openingDate: supplierData.openingDate });
          if (posted && posted.success === false) {
            return { success: true, id: supplierId, warning: `تعذّر ترحيل الرصيد الافتتاحي: ${posted.error || 'سبب غير معروف'}` };
          }
        }
        return { success: true, id: supplierId };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async updateSupplier(id: string, companyId: string, data: Partial<Supplier>, _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const rpc = await invokePurchasesRpc('updateSupplier', { id, ...data });
        return { success: rpc.success, error: rpc.error };
      }
      const adapter = await getDbAdapter();
      const fields: string[] = [];
      const values: unknown[] = [];
      let idx = 1;

      if (data.name !== undefined) { fields.push(`name = $${idx++}`); values.push(data.name); }
      if (data.code !== undefined) { fields.push(`code = $${idx++}`); values.push(data.code); }
      if (data.phone !== undefined) { fields.push(`phone = $${idx++}`); values.push(data.phone); }
      if (data.email !== undefined) { fields.push(`email = $${idx++}`); values.push(data.email); }
      if (data.address !== undefined) { fields.push(`address = $${idx++}`); values.push(data.address); }
      if (data.taxNumber !== undefined) { fields.push(`tax_number = $${idx++}`); values.push(data.taxNumber); }
      if (data.balance !== undefined) { fields.push(`balance = $${idx++}`); values.push(data.balance); }
      if (data.isActive !== undefined) { fields.push(`is_active = $${idx++}`); values.push(data.isActive); }

      fields.push(`updated_by = $${idx++}::uuid`);
      values.push(safeUserId(_userId));
      fields.push('updated_at = NOW()');

      if (fields.length === 2) return { success: true };
      values.push(id);
      values.push(companyId);

      const result = await adapter.query(
        `UPDATE suppliers SET ${fields.join(', ')} WHERE id = $${idx}::uuid AND company_id = $${idx + 1}::uuid`,
        values
      );
      return { success: result.success, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async deleteSupplier(id: string, companyId: string, _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const rpc = await invokePurchasesRpc('deleteSupplier', { id });
        return { success: rpc.success, error: rpc.error };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        'UPDATE suppliers SET is_active = false, updated_by = $1::uuid, updated_at = NOW() WHERE id = $2::uuid AND company_id = $3::uuid',
        [safeUserId(_userId), id, companyId]
      );
      return { success: result.success, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getSupplierStatement(supplierId: string, companyId: string): Promise<{ success: boolean; data?: SupplierStatementItem[]; error?: string }> {
    try {
      const idValidation = validateInput(z.object({ supplierId: uuidSchema, companyId: companyIdSchema }), { supplierId, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const rpc = await invokePurchasesRpc('getSupplierStatement', { supplierId });
        if (!rpc.success) return { success: false, error: rpc.error };
        const items: SupplierStatementItem[] = (rpc.rows || []).map((row) => ({
          id: String(row.id),
          date: toDateString(row.date) || String(row.date),
          type: (row.type === 'opening' || row.type === 'invoice' || row.type === 'payment' || row.type === 'return' || row.type === 'journal' ? row.type : 'invoice') as SupplierStatementItem['type'],
          documentNumber: String(row.document_number || ''),
          description: String(row.description || ''),
          debit: Number(row.debit) || 0,
          credit: Number(row.credit) || 0,
          balance: Number(row.balance) || 0,
        }));
        return { success: true, data: items };
      }
      const adapter = await getDbAdapter();
      // Unified statement (opening + invoices + payments) in ONE query with a
      // running balance — the last row's balance is the supplier's FULL
      // balance. For suppliers, credit = we owe them (purchases), debit = we
      // paid / returned, mirroring the supplier (AP) account nature.
      const result = await adapter.query(
        `WITH entries AS (
          SELECT gen_random_uuid() AS id, COALESCE(s.opening_date, DATE '1900-01-01') AS date,
                 'opening' AS type, 'OPENING' AS doc_number, 'رصيد افتتاحي' AS description,
                 CASE WHEN s.opening_balance < 0 THEN -s.opening_balance ELSE 0 END AS debit,
                 CASE WHEN s.opening_balance >= 0 THEN s.opening_balance ELSE 0 END AS credit,
                 0 AS sort_type
          FROM suppliers s
          WHERE s.id = $1::uuid AND s.company_id = $2::uuid AND s.opening_balance <> 0
          UNION ALL
          SELECT id, date, 'invoice' AS type, invoice_number AS doc_number, ('فاتورة مشتريات' || CASE WHEN COALESCE(notes,'') <> '' THEN ' - ' || notes ELSE '' END) AS description,
                 0::numeric AS debit, total_amount AS credit, 1 AS sort_type
          FROM purchase_invoices
          WHERE supplier_id = $1::uuid AND company_id = $2::uuid AND status IN ('posted', 'partially_paid', 'paid') AND deleted_at IS NULL AND COALESCE(payment_type, 'credit') <> 'cash'
          UNION ALL
          SELECT id, date, 'return' AS type, return_number AS doc_number, ('مردود مشتريات' || CASE WHEN COALESCE(NULLIF(notes,''), reason, '') <> '' THEN ' - ' || COALESCE(NULLIF(notes,''), reason) ELSE '' END) AS description,
                 total_amount AS debit, 0::numeric AS credit, 1 AS sort_type
          FROM purchase_returns
          WHERE supplier_id = $1::uuid AND company_id = $2::uuid AND status = 'posted' AND deleted_at IS NULL
          UNION ALL
          SELECT id, date, 'payment' AS type, voucher_number AS doc_number, ('سند صرف' || CASE WHEN COALESCE(notes,'') <> '' THEN ' - ' || notes ELSE '' END) AS description,
                 amount AS debit, 0::numeric AS credit, 2 AS sort_type
          FROM payment_vouchers
          WHERE supplier_id = $1::uuid AND company_id = $2::uuid AND status = 'posted' AND deleted_at IS NULL
          UNION ALL
          -- Manual journal entries tagged to this supplier (posted only):
          -- balance-sheet legs only (creditors control &c.); system JEs
          -- excluded — the document legs above already carry them.
          SELECT je.id, t.date, 'journal' AS type, COALESCE(NULLIF(t.reference,''),'JE') AS doc_number, COALESCE(NULLIF(t.description,''),'قيد يومي') AS description,
                 je.debit, je.credit, 3 AS sort_type
          FROM journal_entries je
          JOIN transactions t ON t.id = je.transaction_id
          JOIN accounts a ON a.id = je.account_id AND a.company_id = $2::uuid AND a.type IN ('asset','liability')
          WHERE je.party_type = 'supplier' AND je.party_id = $1::uuid AND je.company_id = $2::uuid
            AND t.company_id = $2::uuid AND t.status = 'posted' AND t.deleted_at IS NULL
            AND (t.source_type IS NULL OR t.source_type = 'manual_journal')
            AND (je.debit <> 0 OR je.credit <> 0)
        )
        SELECT id::text AS id, date, type, doc_number AS document_number, description, debit, credit,
               SUM(credit - debit) OVER (ORDER BY date, sort_type, doc_number) AS balance
        FROM entries
        ORDER BY date, sort_type, doc_number`,
        [supplierId, companyId]
      );

      if (!result.success) {
        return { success: false, error: result.error };
      }

      const items: SupplierStatementItem[] = (result.rows || []).map((row) => ({
        id: String(row.id),
        date: toDateString(row.date) || String(row.date),
        type: (row.type === 'opening' || row.type === 'invoice' || row.type === 'payment' || row.type === 'return' || row.type === 'journal' ? row.type : 'invoice') as SupplierStatementItem['type'],
        documentNumber: String(row.document_number || ''),
        description: String(row.description || ''),
        debit: Number(row.debit) || 0,
        credit: Number(row.credit) || 0,
        balance: Number(row.balance) || 0,
      }));

      return { success: true, data: items };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getApAging(supplierId: string, companyId: string): Promise<{ success: boolean; data?: ApAgingBucket[]; error?: string }> {
    try {
      const idValidation = validateInput(z.object({ supplierId: uuidSchema, companyId: companyIdSchema }), { supplierId, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const rpc = await invokePurchasesRpc('getApAging', { supplierId });
        if (!rpc.success) return { success: false, error: rpc.error };
        return { success: true, data: bucketAgingLegs(rpc.rows || []) };
      }
      const adapter = await getDbAdapter();
      // Aging = opening + outstanding invoices - posted payments - posted returns.
      const result = await adapter.query(
        // Canonical non-double-counted aging (PGlite-verified, purchase mirror):
        // invoice base - paid [incl applied + paidAmount-init] + NOT-cash +
        // -ON-ACCOUNT payment (amount - applied) + -return(base) + opening; no
        // NULL; status; no '>0'. 
        `SELECT COALESCE(due_date, date) AS aging_date, (COALESCE(base_currency_amount, total_amount) - COALESCE(base_currency_paid, paid_amount, 0)) AS due_amount
        FROM purchase_invoices
        WHERE supplier_id = $1 AND company_id = $2 AND status IN ('posted', 'partially_paid', 'paid') AND COALESCE(payment_type, 'credit') <> 'cash' AND deleted_at IS NULL
        UNION ALL
        SELECT COALESCE(opening_date, DATE '1900-01-01') AS aging_date, COALESCE(opening_balance, 0) AS due_amount
        FROM suppliers WHERE id = $1 AND company_id = $2 AND COALESCE(opening_balance, 0) > 0
        UNION ALL
        SELECT date AS aging_date, -GREATEST(COALESCE(base_currency_amount, amount, 0) - COALESCE(base_currency_applied, amount_applied, 0), 0) AS due_amount
        FROM payment_vouchers WHERE supplier_id = $1 AND company_id = $2 AND status = 'posted' AND deleted_at IS NULL
        UNION ALL
        SELECT date AS aging_date, -COALESCE(NULLIF(base_currency_amount, 0), total_amount, 0) AS due_amount
        FROM purchase_returns WHERE supplier_id = $1 AND company_id = $2 AND status = 'posted' AND deleted_at IS NULL
        UNION ALL
        SELECT t.date AS aging_date, (je.credit - je.debit) AS due_amount
        FROM journal_entries je
        JOIN transactions t ON t.id = je.transaction_id AND t.company_id = $2 AND t.status = 'posted' AND t.deleted_at IS NULL AND (t.source_type IS NULL OR t.source_type = 'manual_journal')
        JOIN accounts a ON a.id = je.account_id AND a.company_id = $2 AND a.type IN ('asset','liability')
        WHERE je.party_type = 'supplier' AND je.party_id = $1 AND je.company_id = $2 AND (je.debit <> 0 OR je.credit <> 0)`,
        [supplierId, companyId]
      );
      if (!result.success) return { success: false, error: result.error };

      return { success: true, data: bucketAgingLegs((result.rows || []) as Record<string, unknown>[]) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getApAgingTotal(companyId: string): Promise<{ success: boolean; total?: number; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (isElectronPg()) {
        const rpc = await invokePurchasesRpc('getApAgingTotal', { companyId });
        if (!rpc.success) return { success: false, error: rpc.error };
        const total = (rpc.rows || []).reduce((s: number, r) => s + Number(Object.values(r)[0] || 0), 0);
        return { success: true, total: Math.max(0, total) };
      }
      const adapter = await getDbAdapter();
      // Full AP = opening + outstanding invoices - posted payments - posted returns.
      const result = await adapter.query(
        `SELECT COALESCE(SUM(COALESCE(base_currency_amount, total_amount) - COALESCE(base_currency_paid, paid_amount, 0)), 0) AS outstanding FROM purchase_invoices WHERE company_id = $1 AND status IN ('posted', 'partially_paid', 'paid') AND COALESCE(payment_type, 'credit') <> 'cash' AND deleted_at IS NULL
         UNION ALL SELECT COALESCE(SUM(COALESCE(opening_balance,0)),0) FROM suppliers WHERE company_id = $1 AND COALESCE(opening_balance, 0) > 0
         UNION ALL SELECT -COALESCE(SUM(GREATEST(COALESCE(base_currency_amount, amount, 0) - COALESCE(base_currency_applied, amount_applied, 0), 0)),0) FROM payment_vouchers WHERE company_id = $1 AND status = 'posted' AND deleted_at IS NULL
         UNION ALL SELECT -COALESCE(SUM(COALESCE(NULLIF(base_currency_amount, 0), total_amount, 0)),0) FROM purchase_returns WHERE company_id = $1 AND status = 'posted' AND deleted_at IS NULL
         UNION ALL SELECT COALESCE(SUM(je.credit - je.debit),0) FROM journal_entries je JOIN transactions t ON t.id = je.transaction_id AND t.company_id = $1 AND t.status = 'posted' AND t.deleted_at IS NULL AND (t.source_type IS NULL OR t.source_type = 'manual_journal') JOIN accounts a ON a.id = je.account_id AND a.company_id = $1 AND a.type IN ('asset','liability') WHERE je.party_type = 'supplier' AND je.company_id = $1 AND (je.debit <> 0 OR je.credit <> 0)`,
        [companyId, companyId, companyId, companyId]
      );
      if (!result.success) return { success: false, error: result.error };
      const total = (result.rows || []).reduce((s: number, r: Record<string, unknown>) => s + Number(Object.values(r)[0] || 0), 0);
      return { success: true, total: Math.max(0, total) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Purchase Invoices ────────────────────────────────────────────────────
  async getInvoices(companyId: string, opts?: { includeDeleted?: boolean }): Promise<{ success: boolean; data?: PurchaseInvoice[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (isElectronPg()) {
        const result = await invokePurchasesRpc('getInvoices', { companyId, includeDeleted: opts?.includeDeleted === true });
        return result.success
          ? { success: true, data: (result.rows || []).map((r) => mapInvoice(r)) }
          : { success: false, error: result.error };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `SELECT i.*, s.name as supplier_name, s.id as supplier_id
        FROM purchase_invoices i
        LEFT JOIN suppliers s ON i.supplier_id = s.id
        WHERE i.company_id = $1${opts?.includeDeleted ? '' : ' AND i.deleted_at IS NULL'}
        ORDER BY i.date DESC`,
        [companyId]
      );
      if (result.success) {
        return { success: true, data: (result.rows || []).map(mapInvoice) };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getOutstandingInvoicesForSupplier(companyId: string, supplierId: string): Promise<{ success: boolean; data?: PurchaseInvoice[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      const suValidation = validateInput(uuidSchema, supplierId);
      if (!suValidation.success) return { success: false, error: suValidation.error };
      if (isElectronPg()) {
        const result = await invokePurchasesRpc('getOutstandingInvoicesForSupplier', { supplierId });
        return result.success
          ? { success: true, data: (result.rows || []).map((r) => mapInvoice(r)) }
          : { success: false, error: result.error };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `SELECT i.*, s.name as supplier_name
         FROM purchase_invoices i
         LEFT JOIN suppliers s ON i.supplier_id = s.id
         WHERE i.company_id = $1::uuid
           AND i.supplier_id = $2::uuid
           AND i.status IN ('posted', 'partially_paid')
           AND i.deleted_at IS NULL
           AND (i.total_amount - COALESCE(i.paid_amount, 0)) > 0
         ORDER BY i.date ASC`,
        [companyId, supplierId]
      );
      if (!result.success) return { success: false, error: result.error };
      const items = (result.rows || []).map((row: Record<string, unknown>) => mapInvoice(row));
      return { success: true, data: items };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getInvoicesPaginated(
    companyId: string,
    page: number,
    pageSize: number,
    filters?: { status?: string; supplierId?: string; invoiceNumber?: string; includeDeleted?: boolean }
  ): Promise<PaginatedQueryResult<PurchaseInvoice>> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      const { page: p, pageSize: ps, offset } = clampPageArgs(page, pageSize);
      if (isElectronPg()) {
        const result = await invokePurchasesRpc('getInvoicesPaginated', {
          companyId,
          page: p,
          pageSize: ps,
          status: filters?.status || null,
          supplierId: filters?.supplierId || null,
          invoiceNumber: filters?.invoiceNumber || null,
          includeDeleted: filters?.includeDeleted === true,
        });
        if (!result.success) return { success: false, error: result.error };
        const { rows, total, aggregates } = splitPagedRpcRows(result.rows);
                return { success: true, data: paginatedResult(rows.map((r) => mapInvoice(r)), total, p, ps, aggregates) };
      }
      const adapter = await getDbAdapter();

      const conditions: string[] = ['i.company_id = $1'];
      const params: unknown[] = [companyId];
      // Soft delete (0018): hide deleted invoices unless explicitly requested.
      if (!filters?.includeDeleted) conditions.push('i.deleted_at IS NULL');
      if (filters?.status) {
        params.push(filters.status);
        conditions.push(`i.status = $${params.length}`);
      }
      if (filters?.supplierId) {
        params.push(filters.supplierId);
        conditions.push(`i.supplier_id = $${params.length}`);
      }
      // P2: server-side document-number search (mirrors sales) — ASCII
      // codes need no Arabic normalization; ILIKE is exact here.
      if (filters?.invoiceNumber) {
        params.push(filters.invoiceNumber);
        conditions.push(`(i.invoice_number ILIKE '%' || $${params.length} || '%' OR i.reference ILIKE '%' || $${params.length} || '%')`);
      }
      const where = conditions.join(' AND ');

      // Aggregates cover EVERY filtered row (all pages) — the top cards read
      // these; the table footer sums only the visible page rows.
      const countResult = await adapter.query(
        `SELECT COUNT(*)::int AS total,
                COALESCE(SUM(CASE WHEN i.status IN ('posted', 'partially_paid', 'paid') AND i.deleted_at IS NULL THEN i.total_amount ELSE 0 END), 0) AS agg_posted_total,
                COUNT(*) FILTER (WHERE i.status = 'draft' AND i.deleted_at IS NULL)::int AS agg_draft_count,
                COALESCE(SUM(CASE WHEN i.status IN ('posted', 'partially_paid', 'paid') AND i.deleted_at IS NULL THEN GREATEST(COALESCE(i.total_amount, 0) - COALESCE(i.paid_amount, 0), 0) ELSE 0 END), 0) AS agg_outstanding_amount
         FROM purchase_invoices i WHERE ${where}`,
        params
      );
      const total = Number(countResult.rows?.[0]?.total || 0);
      const aggregates = readPageAggregates(countResult.rows?.[0]);

      params.push(ps);
      params.push(offset);
      const limitIdx = params.length - 1;
      const offsetIdx = params.length;

      const dataResult = await adapter.query(
        `SELECT i.*, s.name as supplier_name, s.id as supplier_id
         FROM purchase_invoices i
         LEFT JOIN suppliers s ON i.supplier_id = s.id
         WHERE ${where}
         ORDER BY i.date DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        params
      );
      if (!dataResult.success) return { success: false, error: dataResult.error };

      const items = (dataResult.rows || []).map((row: Record<string, unknown>) => mapInvoice(row));
      return { success: true, data: paginatedResult(items, total, p, ps, aggregates) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getInvoiceById(id: string, companyId: string): Promise<{ success: boolean; data?: PurchaseInvoice; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const result = await invokePurchasesRpc('getInvoiceById', { id });
        if (!result.success) return { success: false, error: result.error };
        if (!result.rows?.[0]) return { success: false, error: 'Not found' };
        const invoice = mapInvoice(result.rows[0]);
        invoice.lines = parseJsonLines(result.rows[0].lines).map((r) => mapInvoiceLine(r));
        return { success: true, data: invoice };
      }
      const adapter = await getDbAdapter();
      const inv = await adapter.query(
        `SELECT i.*, s.name as supplier_name FROM purchase_invoices i
        LEFT JOIN suppliers s ON i.supplier_id = s.id WHERE i.id = $1 AND i.company_id = $2 AND i.deleted_at IS NULL LIMIT 1`,
        [id, companyId]
      );
      if (!inv.success || !inv.rows?.[0]) return { success: false, error: inv.error || 'Not found' };

      const lines = await adapter.query(
        `SELECT l.*, p.name_ar as product_name, p.code as product_code, p.barcode, p.sku, p.unit FROM purchase_invoice_lines l LEFT JOIN products p ON l.product_id = p.id AND p.company_id = $2::uuid WHERE l.invoice_id = $1`,
        [id, companyId]
      );

      const invoice = mapInvoice(inv.rows[0]);
      invoice.lines = (lines.rows || []).map(mapInvoiceLine);
      return { success: true, data: invoice };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async createInvoice(data: Omit<PurchaseInvoice, 'id'>, _userId?: string): Promise<{ success: boolean; id?: string; error?: string }> {
    try {
      const validation = validateInput(createPurchaseInvoiceSchema, data);
      if (!validation.success) return { success: false, error: validation.error };
      if (data.status && data.status !== 'draft') {
        return { success: false, error: 'Purchase invoices must be created as drafts.' };
      }
      // Recompute from lines (see recomputeLineTotals): the payload's
      // subtotal/total/base are derived, never trusted as sent.
      if (data.lines?.length) {
        data.lines = recomputeLineTotals(data.lines);
        data.subtotal = round2P(sumLineTotals(data.lines) - (Number(data.discountAmount) || 0));
        data.totalAmount = round2P(data.subtotal + (Number(data.vatAmount) || 0));
        data.baseCurrencyAmount = round2P(data.totalAmount * (data.exchangeRate ?? 1));
      }
      // Phase 0 fix: parity with sales.createInvoice — overpayment and
      // non-positive rates are rejected up front instead of entering the books.
      if ((data.paidAmount ?? 0) > data.totalAmount) {
        return { success: false, error: 'Paid amount cannot exceed total amount.' };
      }
      // A preset paid amount on a credit draft is an unrecorded payment:
      // posting credits the FULL total to Creditors while only the
      // outstanding reaches suppliers.balance (GL/subledger divergence).
      if ((data.paidAmount ?? 0) > 0 && data.paymentType !== 'cash') {
        return { success: false, error: 'Paid amount cannot be preset on a credit purchase — record it through a payment voucher after posting.' };
      }
      if (data.exchangeRate !== undefined && data.exchangeRate <= 0) {
        return { success: false, error: 'Exchange rate must be positive.' };
      }
      const currencyCode = data.currencyCode || YER_CODE;
      const exchangeRate = data.exchangeRate ?? 1;
      const baseCurrencyAmount = data.baseCurrencyAmount ?? (data.totalAmount * exchangeRate);
      const baseCurrencyPaid = data.baseCurrencyPaid ?? ((data.paidAmount ?? 0) * exchangeRate);
      if (isElectronPg()) {
        let result = await invokePurchasesRpc('createInvoice', {
          ...data,
          currencyCode,
          exchangeRate,
          baseCurrencyAmount,
          baseCurrencyPaid,
        });
        // Sales parity: retry with a freshly allocated number on a unique
        // conflict (two users creating invoices in the same second).
        let attempts = 0;
        while (!result.success && attempts < 4 && isDuplicateKeyError(result.error)) {
          const num = await getNextDocumentNumber(data.companyId, 'purchase_invoice');
          if (!num.success || !num.number) break;
          data.invoiceNumber = num.number;
          result = await invokePurchasesRpc('createInvoice', {
            ...data,
            currencyCode,
            exchangeRate,
            baseCurrencyAmount,
            baseCurrencyPaid,
          });
          attempts++;
        }
        return result.success
          ? { success: true, id: firstId(result.rows) }
          : { success: false, error: result.error };
      }
      const refError0 = await assertTenantReferences(data.companyId, { supplierId: data.supplierId, cashBoxId: data.cashBoxId || null, lines: data.lines });
      if (refError0) return { success: false, error: refError0 };
      const adapter = await getDbAdapter();
      const invoiceId = crypto.randomUUID();
      // Phase-1 idempotency (0013, parity with sales): when the caller
      // supplies a key, the partial unique index arbitrates retries —
      // ON CONFLICT must repeat the WHERE predicate to be inferable.
      const idemKey = data.idempotencyKey || null;
      const idemCol = idemKey ? ',idempotency_key' : '';
      const idemVal = idemKey ? ',$24::varchar' : '';
      const idemConflict = idemKey
        ? ' ON CONFLICT (company_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING'
        : '';
      const params: unknown[] = [invoiceId, data.companyId, data.invoiceNumber, data.supplierId, data.purchaseOrderId || null, data.date, data.dueDate, data.subtotal, data.discountAmount, data.vatAmount, data.totalAmount, data.paidAmount, currencyCode, exchangeRate, baseCurrencyAmount, baseCurrencyPaid, data.status, data.paymentType || 'credit', data.cashBoxId || null, data.notes, safeUserId(_userId), safeUserId(_userId), data.reference || null, ...(idemKey ? [idemKey] : [])];
      let sql = `WITH inv AS (INSERT INTO purchase_invoices (id,company_id,invoice_number,supplier_id,purchase_order_id,date,due_date,subtotal,discount_amount,vat_amount,total_amount,paid_amount,currency_code,exchange_rate,base_currency_amount,base_currency_paid,status,payment_type,cash_box_id,notes,created_by,updated_by,reference${idemCol}) VALUES ($1::uuid,$2::uuid,$3,$4::uuid,$5::uuid,$6::date,$7::date,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::uuid,$20,$21::uuid,$22::uuid,$23${idemVal})${idemConflict} RETURNING id)`;
      if (data.lines?.length) {
        const lineValues: string[] = [];
        for (const line of data.lines) {
          const lc = line.currencyCode || currencyCode;
          const lr = line.exchangeRate ?? exchangeRate;
          const lb = line.baseCurrencyLineTotal ?? (line.lineTotal * lr);
          const usnap = snapshotLineUnit(line);
          const off = params.length;
          lineValues.push(`($${off + 1}::uuid,$${off + 2}::uuid,$${off + 3}::numeric,$${off + 4}::numeric,$${off + 5}::numeric,$${off + 6}::varchar,$${off + 7}::numeric,$${off + 8}::numeric,$${off + 9}::uuid,$${off + 10}::numeric,$${off + 11}::numeric,$${off + 12}::text)`);
          params.push(
            invoiceId,
            line.productId,
            line.quantity,
            line.unitPrice,
            line.lineTotal,
            lc,
            lr,
            lb,
            usnap.unitId,
            usnap.unitFactor,
            usnap.baseQuantity,
            line.description ?? null,
          );
        }
        sql += `,lines_ins AS (INSERT INTO purchase_invoice_lines (invoice_id,product_id,quantity,unit_price,line_total,currency_code,exchange_rate,base_currency_line_total,unit_id,unit_factor,base_quantity,description) SELECT v.invoice_id,v.product_id,v.quantity,v.unit_price,v.line_total,v.currency_code,v.exchange_rate,v.base_currency_line_total,v.unit_id,v.unit_factor,v.base_quantity,v.description FROM inv JOIN (VALUES ${lineValues.join(',')}) v(invoice_id,product_id,quantity,unit_price,line_total,currency_code,exchange_rate,base_currency_line_total,unit_id,unit_factor,base_quantity,description) ON true)`;
      }
      sql += ' SELECT id FROM inv';
      let result = await adapter.query(sql, params);
      // Sales parity: re-allocate + retry on a unique-number conflict.
      // Invoice number is $3 in params; the idempotency arbiter (when a key
      // is present) still wins first via ON CONFLICT DO NOTHING above.
      let attempts = 0;
      while (!result.success && isDuplicateKeyError(result.error) && attempts < 4) {
        const num = await getNextDocumentNumber(data.companyId, 'purchase_invoice');
        if (!num.success || !num.number) break;
        data.invoiceNumber = num.number;
        (params as unknown[])[2] = num.number;
        result = await adapter.query(sql, params);
        attempts++;
      }
      if (result.success && result.rows?.[0]) {
        return { success: true, id: result.rows[0].id as string };
      }
      // ON CONFLICT DO NOTHING skipped the insert — an idempotent retry:
      // return the EXISTING invoice id instead of an error (sales parity).
      if (idemKey) {
        const existing = await adapter.query(
          'SELECT id FROM purchase_invoices WHERE idempotency_key = $1::varchar AND company_id = $2::uuid',
          [idemKey, data.companyId]
        );
        if (existing.success && existing.rows?.[0]) {
          return { success: true, id: String(existing.rows[0].id) };
        }
      }
      // Surface the PG error verbatim so the UI toast can show it
      // (constraint name, column name, etc.). Without this, the user only
      // sees a generic "common.error" string and has no clue what failed.
      const pgError = (result as { error?: string; rows?: unknown[] }).error
        || `Query failed (rows: ${result.rows?.length ?? 0})`;
      return { success: false, error: pgError };
    } catch (e) {
      return { success: false, error: `createInvoice threw: ${e instanceof Error ? e.message : String(e)}` };
    }
  },

  async updateInvoice(id: string, companyId: string, data: Partial<PurchaseInvoice> & { expectedVersion?: number }, _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      // Recompute from lines when present (see recomputeLineTotals). Header
      // totals re-derive only when the caller also sends discount+VAT (the
      // editor always sends all three); line totals always normalize.
      if (data.lines !== undefined) {
        data.lines = recomputeLineTotals(data.lines);
        if (data.discountAmount !== undefined && data.vatAmount !== undefined) {
          data.subtotal = round2P(sumLineTotals(data.lines) - (Number(data.discountAmount) || 0));
          data.totalAmount = round2P(data.subtotal + (Number(data.vatAmount) || 0));
          if (data.exchangeRate !== undefined) {
            data.baseCurrencyAmount = round2P(data.totalAmount * Number(data.exchangeRate));
          }
        }
      }
      if (isElectronPg()) {
        const result = await invokePurchasesRpc('updateInvoice', { data: { id, ...data } });
        return result.success ? { success: true } : { success: false, error: result.error };
      }
      const adapter = await getDbAdapter();
      // Phase 0 fix: parity with sales.updateInvoice — a posted invoice
      // already moved JE + stock + supplier balance. Its lines are frozen and
      // paid_amount belongs to the payment workflow (same rules as the desktop
      // purchases.updateInvoice RPC): only drafts are editable through here,
      // and status changes go exclusively through postInvoice.
      const check = await adapter.query(
        'SELECT status, paid_amount, base_currency_paid FROM purchase_invoices WHERE id = $1::uuid AND company_id = $2::uuid AND deleted_at IS NULL',
        [id, companyId]
      );
      if (!check.success || !check.rows?.[0]) {
        return { success: false, error: 'Invoice not found' };
      }
      const inv = check.rows[0] as Record<string, unknown>;
      const status = String(inv.status);
      const paidAmount = Number(inv.paid_amount) || 0;
      const basePaid = Number(inv.base_currency_paid) || 0;
      if (status !== 'draft' && (data as { lines?: unknown }).lines !== undefined) {
        return { success: false, error: 'Cannot modify lines of posted invoice. Cancel it first.' };
      }
      if (status !== 'draft' && data.paidAmount !== undefined && Number(data.paidAmount) !== paidAmount) {
        return { success: false, error: 'Use the payment workflow to change paid amount' };
      }
      if (status !== 'draft' && data.baseCurrencyPaid !== undefined && Number(data.baseCurrencyPaid) !== basePaid) {
        return { success: false, error: 'Use the payment workflow to change base paid amount' };
      }
      if (data.status !== undefined && data.status !== 'draft') {
        return { success: false, error: 'Use the invoice posting method to change status' };
      }
      if (status !== 'draft') {
        return { success: false, error: 'Only draft invoices can be updated' };
      }
      // Desktop parity (dbHandler purchases.updateInvoice): paid amounts are
      // immutable through update even on drafts — the payment workflow owns
      // them. (The web path previously allowed silent draft paid edits.)
      if (data.paidAmount !== undefined && Number(data.paidAmount) !== paidAmount) {
        return { success: false, error: 'Use the payment workflow to change paid amount' };
      }
      if (data.baseCurrencyPaid !== undefined && Number(data.baseCurrencyPaid) !== basePaid) {
        return { success: false, error: 'Use the payment workflow to change base paid amount' };
      }
      const refError1 = await assertTenantReferences(companyId, {
        supplierId: data.supplierId, cashBoxId: data.cashBoxId || null,
        lines: data.lines !== undefined ? data.lines : undefined,
      });
      if (refError1) return { success: false, error: refError1 };
      const fields: string[] = [];
      const values: unknown[] = [];
      let idx = 1;

      if (data.supplierId !== undefined) { fields.push(`supplier_id = $${idx++}`); values.push(data.supplierId); }
      if (data.purchaseOrderId !== undefined) { fields.push(`purchase_order_id = $${idx++}`); values.push(data.purchaseOrderId); }
      if (data.date !== undefined) { fields.push(`date = $${idx++}`); values.push(data.date); }
      if (data.dueDate !== undefined) { fields.push(`due_date = $${idx++}`); values.push(data.dueDate); }
      if (data.subtotal !== undefined) { fields.push(`subtotal = $${idx++}`); values.push(data.subtotal); }
      if (data.discountAmount !== undefined) { fields.push(`discount_amount = $${idx++}`); values.push(data.discountAmount); }
      if (data.vatAmount !== undefined) { fields.push(`vat_amount = $${idx++}`); values.push(data.vatAmount); }
      if (data.totalAmount !== undefined) { fields.push(`total_amount = $${idx++}`); values.push(data.totalAmount); }
      if (data.paidAmount !== undefined) { fields.push(`paid_amount = $${idx++}`); values.push(data.paidAmount); }
      if (data.currencyCode !== undefined) { fields.push(`currency_code = $${idx++}`); values.push(data.currencyCode); }
      if (data.exchangeRate !== undefined) { fields.push(`exchange_rate = $${idx++}`); values.push(data.exchangeRate); }
      if (data.baseCurrencyAmount !== undefined) { fields.push(`base_currency_amount = $${idx++}`); values.push(data.baseCurrencyAmount); }
      if (data.baseCurrencyPaid !== undefined) { fields.push(`base_currency_paid = $${idx++}`); values.push(data.baseCurrencyPaid); }
      if (data.status !== undefined) { fields.push(`status = $${idx++}`); values.push(data.status); }
      if (data.paymentType !== undefined) { fields.push(`payment_type = $${idx++}`); values.push(data.paymentType); }
      if (data.cashBoxId !== undefined) { fields.push(`cash_box_id = $${idx++}::uuid`); values.push(data.cashBoxId || null); }
      if (data.reference !== undefined) { fields.push(`reference = $${idx++}`); values.push(data.reference || null); }
      if (data.notes !== undefined) { fields.push(`notes = $${idx++}`); values.push(data.notes); }

      fields.push(`updated_by = $${idx++}::uuid`);
      values.push(safeUserId(_userId));
      fields.push('updated_at = NOW()');

      const expectedVersion = (data as { expectedVersion?: number }).expectedVersion ?? null;
      fields.push('doc_version = COALESCE(doc_version, 1) + 1');
      values.push(id);
      values.push(companyId);
      values.push(expectedVersion);
      // Header + line replacement travel in ONE transaction (parity with the
      // desktop channel). Previously the web path never touched
      // purchase_invoice_lines at all, so edited quantities/prices/products
      // were silently discarded while the header totals changed.
      const tx: Array<{ sql: string; params?: unknown[] }> = [];
      if (expectedVersion !== null) {
        tx.push({ sql: occGuardSqlP('purchase_invoices'), params: [id, companyId, expectedVersion] });
      }
      tx.push({
        sql: `UPDATE purchase_invoices SET ${fields.join(', ')} WHERE id = $${idx}::uuid AND company_id = $${idx + 1}::uuid AND ($${idx + 2}::int IS NULL OR doc_version = $${idx + 2}::int) RETURNING id`,
        params: values,
      });
      if (data.lines !== undefined) {
        if (!Array.isArray(data.lines) || data.lines.length === 0) {
          return { success: false, error: 'At least one line is required.' };
        }
        tx.push({
          sql: 'DELETE FROM purchase_invoice_lines WHERE invoice_id = $1::uuid AND $2::uuid = (SELECT company_id FROM purchase_invoices WHERE id = $1)',
          params: [id, companyId],
        });
        const lineCurrency = data.currencyCode || YER_CODE;
        const defaultRate = Number(data.exchangeRate) > 0 ? Number(data.exchangeRate) : 1;
        // Every parameter carries its cast: a bare $N in INSERT … SELECT …
        // FROM (VALUES …) is typed text by PostgreSQL and rejects numeric
        // columns ("column \"quantity\" is of type numeric but expression is
        // of type text").
        const lineValues = data.lines.map((_line: PurchaseInvoiceLine, i: number) => {
          const off = i * 12;
          return `($${off + 1}::uuid, $${off + 2}::uuid, $${off + 3}::numeric, $${off + 4}::numeric, $${off + 5}::numeric, $${off + 6}::varchar, $${off + 7}::numeric, $${off + 8}::numeric, $${off + 9}::uuid, $${off + 10}::numeric, $${off + 11}::numeric, $${off + 12}::text)`;
        }).join(', ');
        const lineParams = data.lines.flatMap((line: PurchaseInvoiceLine) => {
          const lineRate = line.exchangeRate !== undefined && line.exchangeRate !== null ? Number(line.exchangeRate) : defaultRate;
          const lineBase = line.baseCurrencyLineTotal !== undefined && line.baseCurrencyLineTotal !== null
            ? Number(line.baseCurrencyLineTotal)
            : (Number(line.lineTotal) || 0) * lineRate;
          const usnap = snapshotLineUnit(line);
          return [id, line.productId, line.quantity, line.unitPrice, line.lineTotal, line.currencyCode || lineCurrency, lineRate, lineBase, usnap.unitId, usnap.unitFactor, usnap.baseQuantity, line.description ?? null];
        });
        lineParams.push(companyId);
        tx.push({
          sql: `INSERT INTO purchase_invoice_lines (invoice_id, product_id, quantity, unit_price, line_total, currency_code, exchange_rate, base_currency_line_total, unit_id, unit_factor, base_quantity, description) SELECT v.* FROM (VALUES ${lineValues}) v(invoice_id, product_id, quantity, unit_price, line_total, currency_code, exchange_rate, base_currency_line_total, unit_id, unit_factor, base_quantity, description) JOIN products p ON p.id = v.product_id AND p.company_id = $${lineParams.length}::uuid`,
          params: lineParams,
        });
      }
      const result = await adapter.transaction(tx);
      if (!result.success) {
        if (isOccConflictErrorP(result.error)) return { success: false, error: OCC_CONFLICT_MESSAGE_P };
        // On PGlite the guard's division-by-zero arrives as a localized
        // generic DB error (no SQLSTATE mapping for 22012), so the regex
        // above cannot see it. The row itself still tells the truth: if its
        // doc_version moved past the version this save was based on, it is
        // a stale-version conflict, not a random failure.
        const existsErr = await adapter.query('SELECT doc_version FROM purchase_invoices WHERE id = $1::uuid AND company_id = $2::uuid', [id, companyId]);
        if (!existsErr.success || !existsErr.rows?.length) return { success: false, error: 'Invoice not found' };
        if (expectedVersion !== null && Number((existsErr.rows[0] as Record<string, unknown>).doc_version) !== expectedVersion) {
          return { success: false, error: OCC_CONFLICT_MESSAGE_P };
        }
        return { success: false, error: result.error || 'Failed to save changes' };
      }
      return { success: true };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async deleteInvoice(id: string, companyId: string, reason?: string, userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      // Soft delete (0018): a reason is mandatory — it is persisted on the row.
      const reasonError = validateDeleteReason(reason);
      if (reasonError) return { success: false, error: reasonError };
      if (isElectronPg()) {
        const result = await invokePurchasesRpc('deleteInvoice', { id, reason: String(reason).trim() });
        if (!result.success) return { success: false, error: result.error };
        const row = result.rows?.[0];
        if (!row) return { success: false, error: 'Invoice not found' };
        if (!row.id) {
          if (row.deleted_at) return { success: false, error: 'This invoice is already deleted' };
          if (String(row.status) !== 'draft') {
            return { success: false, error: 'Cannot delete posted invoice. Cancel it first.' };
          }
          if (Number(row.paid_amount) > 0) {
            return { success: false, error: 'Cannot delete invoice with payments. Refund the payment first.' };
          }
          return { success: false, error: 'Invoice not found' };
        }
        return { success: true };
      }
      const adapter = await getDbAdapter();
      // Phase 0 fix: parity with sales.deleteInvoice — deleting a posted or
      // paid invoice would orphan its JE + stock moves + supplier balance.
      // Soft delete (0018) keeps the same draft+unpaid guard; lines stay
      // attached to the flagged header for audit/review.
      const check = await adapter.query(
        'SELECT status, paid_amount, deleted_at FROM purchase_invoices WHERE id = $1::uuid AND company_id = $2::uuid',
        [id, companyId]
      );
      if (!check.success || !check.rows?.[0]) {
        return { success: false, error: 'Invoice not found' };
      }
      const inv = check.rows[0] as Record<string, unknown>;
      if (inv.deleted_at) {
        return { success: false, error: 'This invoice is already deleted' };
      }
      if (String(inv.status) !== 'draft') {
        return { success: false, error: 'Cannot delete posted invoice. Cancel it first.' };
      }
      if (Number(inv.paid_amount) > 0) {
        return { success: false, error: 'Cannot delete invoice with payments. Refund the payment first.' };
      }
      const result = await adapter.query<{ id: string }>(
        `UPDATE purchase_invoices
            SET deleted_at = NOW(), deleted_by = $3, deleted_reason = $4, updated_by = $3, updated_at = NOW()
          WHERE id = $1::uuid AND company_id = $2::uuid AND deleted_at IS NULL
          RETURNING id`,
        [id, companyId, safeUserId(userId), String(reason).trim()]
      );
      if (!result.success) return { success: false, error: result.error };
      if (!result.rows || result.rows.length === 0) return { success: false, error: 'Invoice not found' };
      return { success: true };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async postInvoice(id: string, companyId: string, _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      const adapter = await getDbAdapter();
      // Phase-83: draft snapshot via existing getInvoiceById RPC on desktop.
      let inv: Record<string, unknown>;
      if (isElectronPg()) {
        const r = await invokePurchasesRpc('getInvoiceById', { id });
        if (!r.success) {
          return { success: false, error: r.error || 'Invoice not found or not in draft status' };
        }
        const row = r.rows?.[0];
        if (!row || String(row.status) !== 'draft') {
          return { success: false, error: 'Invoice not found or not in draft status' };
        }
        inv = row as Record<string, unknown>;
      } else {
        const check = await adapter.query(
          'SELECT supplier_id, total_amount, paid_amount, subtotal, discount_amount, vat_amount, invoice_number, date, payment_type, cash_box_id, base_currency_amount, exchange_rate, purchase_order_id FROM purchase_invoices WHERE id = $1::uuid AND company_id = $2::uuid AND status = $3 AND deleted_at IS NULL',
          [id, companyId, 'draft']
        );
        if (!check.success || !check.rows?.[0]) {
          return { success: false, error: 'Invoice not found or not in draft status' };
        }
        inv = check.rows[0] as Record<string, unknown>;
      }
      // Phase 3: closed/filing tax periods are immutable (see sales/api.ts).
      const { assertPeriodOpen } = await import('@/modules/tax/engine');
      const periodGate = await assertPeriodOpen(companyId, toDateString(inv.date) || '', adapter);
      if (!periodGate.open) {
        return { success: false, error: `الفترة الضريبية مغلقة (${periodGate.period.startDate} – ${periodGate.period.endDate}) — لا يمكن الترحيل بتاريخ داخلها` };
      }
      // Phase 5: a closed fiscal year locks its dates for every posting path.
      const { assertAccountingPeriodOpen: assertFiscalOpen } = await import('@/modules/accounting/yearEnd');
      const fiscalGate = await assertFiscalOpen(companyId, toDateString(inv.date) || '', adapter);
      if (!fiscalGate.open) {
        return { success: false, error: `السنة المالية ${fiscalGate.period.year} مقفلة — لا يمكن الترحيل بتاريخ داخلها` };
      }
      const supplierId = String(inv.supplier_id);
      const totalAmount = Number(inv.total_amount) || 0;
      const paymentType = String(inv.payment_type || 'credit');
      const cashBoxId = inv.cash_box_id ? String(inv.cash_box_id) : null;
      // A CASH purchase is fully paid at purchase time (Cr treasury instead of
      // Creditors) — it never touches the supplier balance.
      const paidAmount = paymentType === 'cash' ? totalAmount : (Number(inv.paid_amount) || 0);
      const outstanding = paymentType === 'cash' ? 0 : (totalAmount - paidAmount);

      // ── Phase 1 (IAS 2): perpetual valuation on receipt.
      // moving_average → re-blend products.cost_price (weighted, base units)
      // fifo           → open a cost layer per line (first warehouse rule)
      // standard       → book inventory at frozen standard; the actual-vs-
      //                  standard gap hits PPV, never inventory value.
      const {
        getValuationMethod, computePurchaseAverages, buildAverageUpdateStatements,
        buildPurchaseLayerStatements, resolveFirstWarehouse, getProductCostMap, roundMoney, splitBaseTotal,
      } = await import('@/core/utils/valuation');
      // Phase 4: inbound receipts land in the default warehouse when set
      // (else the historical first warehouse). Validated + active-checked.
      const { resolveDefaultWarehouse: resolveRecvWh } = await import('@/core/utils/stockPolicy');
      const recvWh = (await resolveRecvWh(companyId, 'issue', adapter))
        || await resolveFirstWarehouse(companyId, adapter);
      // Phase 2 (IAS 21): ledger legs in base (stored base wins, else rate;
      // unknown rate means base already — a zero JE is never right).
      const pinvRate = Number(inv.exchange_rate) || 1;
      const pinvStoredBase = Number(inv.base_currency_amount) || 0;
      const pinvBase = splitBaseTotal(
        pinvStoredBase > 0 ? pinvStoredBase : totalAmount * pinvRate,
        Number(inv.vat_amount) || 0,
        totalAmount
      );
      const method = await getValuationMethod(companyId, adapter);
      // Phase-83: posting lines via typed RPC on desktop.
      let purchRows: Array<Record<string, unknown>>;
      if (isElectronPg()) {
        const r = await invokePurchasesRpc('getInvoiceLinesForPosting', { id });
        if (!r.success) return { success: false, error: r.error };
        purchRows = r.rows || [];
      } else {
        const purchLinesRes = await adapter.query(
          `SELECT product_id, COALESCE(NULLIF(base_quantity, 0), quantity) AS bq, line_total
             FROM purchase_invoice_lines WHERE invoice_id = $1`,
          [id]
        );
        if (!purchLinesRes.success) return { success: false, error: purchLinesRes.error };
        purchRows = (purchLinesRes.rows || []) as Array<Record<string, unknown>>;
      }
      const purchItems = purchRows.map((r) => ({
        productId: String(r.product_id),
        baseQty: Number(r.bq) || 0,
        lineTotal: Number(r.line_total) || 0,
      })).filter((l) => l.baseQty > 0);
      const avgUpdates: Array<{ productId: string; newCost: number }> = [];
      const fifoLayerStmts: Array<{ sql: string; params: unknown[] }> = [];
      let standardBooking: { inventoryAmount: number; varianceAmount: number; varianceAccount: string } | undefined;
      // toDateString (never String()): node-postgres returns DATE columns as
      // JS Date objects whose locale format PG rejects (Phase 45 trap).
      const invDate = toDateString(inv.date) || localToday();
      if (method === 'moving_average' && purchItems.length > 0) {
        const avg = await computePurchaseAverages(companyId, purchItems, adapter);
        if (!avg.success) return { success: false, error: avg.error };
        avgUpdates.push(...avg.updates);
      } else if (method === 'fifo' && purchItems.length > 0) {
        // No warehouse at all → no layers (the stock-ensure below degrades
        // the same way); FIFO costing then falls back per line at sale time.
        const firstWh = recvWh;
        if (firstWh) {
          fifoLayerStmts.push(
            ...buildPurchaseLayerStatements(companyId, purchItems.map((l) => ({
              productId: l.productId,
              warehouseId: firstWh,
              baseQty: l.baseQty,
              lineTotal: l.lineTotal,
              receivedDate: invDate,
              sourceRef: String(inv.invoice_number || ''),
            }))).map((s) => ({ sql: s.sql, params: (s.params ?? []) as unknown[] }))
          );
        }
      } else if (method === 'standard' && purchItems.length > 0) {
        const costs = await getProductCostMap(companyId, purchItems.map((l) => l.productId), adapter);
        let stdTotal = 0;
        for (const l of purchItems) {
          const std = costs.get(l.productId)?.standardCost ?? costs.get(l.productId)?.costPrice ?? 0;
          stdTotal = roundMoney(stdTotal + l.baseQty * std);
        }
        // Phase 2: the variance is measured in BASE (standards are base),
        // against the GROSS base subtotal (net + earned discount) — the JE
        // debits inventory at gross, so variance must plug to that leg.
        const pinvDiscountBase = Math.round(((Number(inv.discount_amount) || 0) * (totalAmount > 0 ? pinvBase.total / totalAmount : pinvRate)) * 100) / 100;
        standardBooking = {
          inventoryAmount: stdTotal,
          varianceAmount: roundMoney(pinvBase.sub + pinvDiscountBase - stdTotal),
          varianceAccount: '',
        };
      }

      // ── Phase 4: cash purchases drain the treasury — same floor as payments.
      if (paymentType === 'cash') {
        const {
          getStockPolicies: getCashPurPolicies, getCashBoxGlBalance: getCashPurBox, auditOverride: auditCashPur,
        } = await import('@/core/utils/stockPolicy');
        const cashPurPolicies = await getCashPurPolicies(companyId, adapter);
        const cashPurBalance = await getCashPurBox(companyId, cashBoxId, adapter);
        if (cashPurBalance !== null && cashPurBalance - pinvBase.total < 0) {
          const msg = `رصيد الخزينة لا يكفي للشراء النقدي (المتاح ${cashPurBalance} — المطلوب ${pinvBase.total})`;
          if (!cashPurPolicies.allowNegativeCashbox) {
            return { success: false, error: msg };
          }
          await auditCashPur({
            companyId, userId: safeUserId(_userId) ?? undefined, kind: 'negative-cashbox',
            recordId: id, label: `فاتورة مشتريات نقدية ${String(inv.invoice_number || '')}`,
            detail: { balance: cashPurBalance, amount: pinvBase.total },
          });
        }
      }

      // ── Unified atomic contract: JE statements + status flip + supplier
      // balance all commit together in ONE transaction — no orphan JE ever.
      // Explicit discount (gross method): gross recovered from the lines,
      // mirroring sales postInvoice.
      const subtotal = Number(inv.subtotal) || 0;
      const discountAmount = Math.round((Number(inv.discount_amount) || 0) * 100) / 100;
      // The editor stores the NET subtotal (after the header discount; line
      // discounts already reduce line_total), so gross = net + header
      // discount and inventory is debited at gross — the old
      // `gross = subtotal` left the entry short by the header discount.
      const grossSubtotal = Math.round((subtotal + (discountAmount > 0 ? discountAmount : 0)) * 100) / 100;

      // Resolve discount account if needed
      let discountId: string | undefined;
      if (discountAmount > 0) {
        discountId = await getDefaultAccountId(companyId, 'default_discount_received') || undefined;
        if (!discountId) {
          return { success: false, error: 'حساب الخصم المكتسب غير مضبوط — اربطه في الإعدادات ← الحسابات الافتراضية' };
        }
      }
      // Resolve posting accounts (inventory/creditors/VAT + optional variance)
      const accountKeys = ['default_inventory', 'default_creditors', 'default_vat_input'] as const;
      const accounts = await resolvePostingAccounts(
        companyId,
        standardBooking ? [...accountKeys, 'default_price_variance'] : [...accountKeys]
      );
      if (!accounts.success) {
        return { success: false, error: accounts.error };
      }
      if (standardBooking) standardBooking.varianceAccount = accounts.ids.default_price_variance;
      // CASH purchase: the treasury account (selected cash box, or default
      // cash) replaces Creditors on the credit side — we owe the supplier nothing.
      const cashSubstitute = paymentType === 'cash' ? (await getCashBoxGLAccountId(companyId, cashBoxId)) : undefined;
      const postingStmts = buildPurchaseInvoicePostingStatements(companyId, {
        supplierId,
        invoiceNumber: String(inv.invoice_number || ''),
        date: invDate,
        subtotal,
        vatAmount: Number(inv.vat_amount) || 0,
        totalAmount,
        paymentType,
        cashAccountSubstitute: cashSubstitute,
        discountAmount,
        grossSubtotal,
      }, { inventory: accounts.ids.default_inventory, creditors: accounts.ids.default_creditors, vat: accounts.ids.default_vat_input, discount: discountId },
      standardBooking,
      { subtotal: pinvBase.sub, vatAmount: pinvBase.vat, totalAmount: pinvBase.total });

      const posterUserId = await resolveExistingUserId(adapter, _userId, companyId);
      const txQueries: { sql: string; params: unknown[] }[] = [
        // Atomic draft gate FIRST: flip draft→posted in the same statement as
        // a sentinel insert that fails (NULL transaction_id) when the flip
        // matched nothing — a concurrent poster/deleter between snapshot and
        // batch then aborts the WHOLE batch instead of committing orphan
        // JE/stock/supplier effects on a non-draft (plain UPDATE rowCount is
        // never inspected). Data-modifying CTEs execute atomically here.
        {
          sql: `WITH flip AS (UPDATE purchase_invoices pi SET status = 'posted', updated_by = $3::uuid, updated_at = NOW() WHERE pi.id = $1::uuid AND pi.company_id = $2::uuid AND pi.status = 'draft' AND pi.deleted_at IS NULL RETURNING pi.id), sentinel AS (INSERT INTO journal_entries (transaction_id, account_id, debit, credit, company_id) SELECT NULL::uuid, $4::uuid, 0, 0, $2::uuid WHERE NOT EXISTS (SELECT 1 FROM flip) RETURNING id) SELECT COUNT(*)::int AS flipped FROM flip`,
          params: [id, companyId, posterUserId, accounts.ids.default_inventory],
        },
        ...postingStmts.map((s) => ({ sql: s.sql, params: (s.params ?? []) as unknown[] })),
        // Phase 1: re-blended moving averages + FIFO receipt layers ride the
        // same atomic batch as the JE + stock.
        ...buildAverageUpdateStatements(companyId, avgUpdates).map((s) => ({ sql: s.sql, params: (s.params ?? []) as unknown[] })),
        ...fifoLayerStmts,
        // Ensure stock rows exist for all products in the invoice
        {
          sql: `INSERT INTO stock (company_id, product_id, warehouse_id, quantity)
                SELECT $2::uuid, pil.product_id, w.warehouse_id, 0
                  FROM purchase_invoices pi
                  JOIN purchase_invoice_lines pil ON pil.invoice_id = pi.id
                  CROSS JOIN (SELECT $3::uuid AS warehouse_id) w
                  LEFT JOIN stock s ON s.company_id = $2::uuid AND s.product_id = pil.product_id AND s.warehouse_id = w.warehouse_id
                 WHERE pi.id = $1::uuid AND pi.company_id = $2::uuid AND w.warehouse_id IS NOT NULL AND s.id IS NULL
                 GROUP BY pil.product_id, w.warehouse_id`,
          params: [id, companyId, recvWh],
        },
        // Stock movements (in) for each line
        {
          sql: `INSERT INTO stock_movements (company_id, product_id, warehouse_id, type, quantity, reference, notes, created_at)
                SELECT pi.company_id, pil.product_id, w.warehouse_id, 'in', COALESCE(NULLIF(pil.base_quantity, 0), pil.quantity), pi.invoice_number, 'فاتورة مشتريات', NOW()
                  FROM purchase_invoices pi
                  JOIN purchase_invoice_lines pil ON pil.invoice_id = pi.id
                  CROSS JOIN (SELECT $3::uuid AS warehouse_id) w
                 WHERE pi.id = $1::uuid AND pi.company_id = $2::uuid AND w.warehouse_id IS NOT NULL`,
          params: [id, companyId, recvWh],
        },
        // Increment stock quantities
        {
          sql: `UPDATE stock s SET quantity = s.quantity + sub.qty, updated_at = NOW()
                  FROM (
                    SELECT pil.product_id, w.warehouse_id, SUM(COALESCE(NULLIF(pil.base_quantity, 0), pil.quantity)) AS qty
                      FROM purchase_invoices pi
                      JOIN purchase_invoice_lines pil ON pil.invoice_id = pi.id
                      CROSS JOIN (SELECT $3::uuid AS warehouse_id) w
                     WHERE pi.id = $1::uuid AND pi.company_id = $2::uuid AND w.warehouse_id IS NOT NULL
                     GROUP BY pil.product_id, w.warehouse_id
                  ) sub
                 WHERE s.company_id = $2::uuid AND s.product_id = sub.product_id AND s.warehouse_id = sub.warehouse_id`,
          params: [id, companyId, recvWh],
        },
      ];
      // Linked purchase order: this receipt advances received_quantity
      // (document units, matched by product+unit) and the order status —
      // fully received stays 'invoiced', otherwise 'partially_received' so
      // the remainder can be converted by a second invoice. (Conversion
      // already invoices only the remaining quantity.)
      const linkedOrderId = inv.purchase_order_id ? String(inv.purchase_order_id) : null;
      if (linkedOrderId) {
        txQueries.push({
          sql: `UPDATE purchase_order_lines pol SET received_quantity = COALESCE(pol.received_quantity, 0) + sub.qty FROM (SELECT pil.product_id, pil.unit_id, SUM(pil.quantity) AS qty FROM purchase_invoice_lines pil WHERE pil.invoice_id = $1::uuid GROUP BY pil.product_id, pil.unit_id) sub WHERE pol.order_id = $2::uuid AND pol.product_id = sub.product_id AND pol.unit_id IS NOT DISTINCT FROM sub.unit_id AND $3::uuid = (SELECT company_id FROM purchase_orders WHERE id = $2)`,
          params: [id, linkedOrderId, companyId],
        });
        txQueries.push({
          sql: `UPDATE purchase_orders SET status = CASE WHEN NOT EXISTS (SELECT 1 FROM purchase_order_lines WHERE order_id = $1::uuid AND COALESCE(received_quantity, 0) < quantity) THEN 'invoiced' ELSE 'partially_received' END, updated_by = $3::uuid, updated_at = NOW() WHERE id = $1::uuid AND company_id = $2::uuid AND status IN ('invoiced', 'partially_received', 'sent', 'draft', 'received')`,
          params: [linkedOrderId, companyId, posterUserId],
        });
      }
      if (paymentType === 'cash') {
        // Cash purchase: record it as fully paid so registers and paid badges
        // stay truthful (paid_amount + status flip in the same transaction;
        // the gate above already flipped draft→posted atomically).
        txQueries.push({
          sql: `UPDATE purchase_invoices SET paid_amount = total_amount, base_currency_paid = base_currency_amount, status = 'paid', updated_by = $3::uuid, updated_at = NOW() WHERE id = $1::uuid AND company_id = $2::uuid`,
          params: [id, companyId, posterUserId],
        });
      }
      if (outstanding !== 0) {
        txQueries.push({
          sql: `UPDATE suppliers SET balance = balance + $1, updated_at = NOW() WHERE id = $2::uuid AND company_id = $3::uuid`,
          params: [outstanding, supplierId, companyId],
        });
      }
      const txResult = await adapter.transaction(txQueries);
      if (!txResult.success) {
        return { success: false, error: txResult.error };
      }
      return { success: true };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Purchase Orders ──────────────────────────────────────────────────────
  async getOrders(companyId: string): Promise<{ success: boolean; data?: PurchaseOrder[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (isElectronPg()) {
        const result = await invokePurchasesRpc('getOrders', { companyId });
        return result.success
          ? { success: true, data: (result.rows || []).map((r) => mapOrder(r)) }
          : { success: false, error: result.error };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `SELECT po.*, s.name as supplier_name, s.id as supplier_id
        FROM purchase_orders po
        LEFT JOIN suppliers s ON po.supplier_id = s.id
        WHERE po.company_id = $1
        ORDER BY po.date DESC`,
        [companyId]
      );
      if (result.success) {
        return { success: true, data: (result.rows || []).map(mapOrder) };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getOrdersPaginated(
    companyId: string,
    page: number,
    pageSize: number,
    // Phase-45: orderNumber server ILIKE pass (PO-… ASCII) for AI number
    // lookups beyond the newest-200 window.
    filters?: { status?: string; supplierId?: string; orderNumber?: string }
  ): Promise<PaginatedQueryResult<PurchaseOrder>> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      const { page: p, pageSize: ps, offset } = clampPageArgs(page, pageSize);
      if (isElectronPg()) {
        const result = await invokePurchasesRpc('getOrdersPaginated', {
          companyId,
          page: p,
          pageSize: ps,
          status: filters?.status || null,
          supplierId: filters?.supplierId || null,
          orderNumber: filters?.orderNumber || null,
        });
        if (!result.success) return { success: false, error: result.error };
        const { rows, total } = splitPagedRpcRows(result.rows);
                return { success: true, data: paginatedResult(rows.map((r) => mapOrder(r)), total, p, ps) };
      }
      const adapter = await getDbAdapter();

      const conditions: string[] = ['po.company_id = $1'];
      const params: unknown[] = [companyId];
      if (filters?.status) {
        params.push(filters.status);
        conditions.push(`po.status = $${params.length}`);
      }
      if (filters?.supplierId) {
        params.push(filters.supplierId);
        conditions.push(`po.supplier_id = $${params.length}`);
      }
      if (filters?.orderNumber) {
        params.push(`%${filters.orderNumber}%`);
        conditions.push(`(po.order_number ILIKE $${params.length} OR po.reference ILIKE $${params.length})`);
      }
      const where = conditions.join(' AND ');

      const countResult = await adapter.query(
        `SELECT COUNT(*)::int AS total FROM purchase_orders po WHERE ${where}`,
        params
      );
      const total = Number(countResult.rows?.[0]?.total || 0);

      params.push(ps);
      params.push(offset);
      const limitIdx = params.length - 1;
      const offsetIdx = params.length;

      const dataResult = await adapter.query(
        `SELECT po.*, s.name as supplier_name, s.id as supplier_id
         FROM purchase_orders po
         LEFT JOIN suppliers s ON po.supplier_id = s.id
         WHERE ${where}
         ORDER BY po.date DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        params
      );
      if (!dataResult.success) return { success: false, error: dataResult.error };

      const items = (dataResult.rows || []).map((row: Record<string, unknown>) => mapOrder(row));
      return { success: true, data: paginatedResult(items, total, p, ps) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getOrderById(id: string, companyId: string): Promise<{ success: boolean; data?: PurchaseOrder; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const result = await invokePurchasesRpc('getOrderById', { id });
        if (!result.success) return { success: false, error: result.error };
        if (!result.rows?.[0]) return { success: false, error: 'Not found' };
        const order = mapOrder(result.rows[0]);
        order.lines = parseJsonLines(result.rows[0].lines).map((r) => mapOrderLine(r));
        return { success: true, data: order };
      }
      const adapter = await getDbAdapter();
      const order = await adapter.query(
        `SELECT po.*, s.name as supplier_name FROM purchase_orders po
        LEFT JOIN suppliers s ON po.supplier_id = s.id WHERE po.id = $1::uuid AND po.company_id = $2::uuid LIMIT 1`,
        [id, companyId]
      );
      if (!order.success || !order.rows?.[0]) return { success: false, error: order.error || 'Not found' };

      const lines = await adapter.query(
        `SELECT l.*, p.name_ar as product_name, p.code as product_code, p.barcode, p.sku, p.unit FROM purchase_order_lines l LEFT JOIN products p ON l.product_id = p.id AND p.company_id = $2::uuid WHERE l.order_id = $1::uuid`,
        [id, companyId]
      );

      const mapped = mapOrder(order.rows[0]);
      mapped.lines = (lines.rows || []).map(mapOrderLine);
      return { success: true, data: mapped };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async createOrder(data: Omit<PurchaseOrder, 'id'>, _userId?: string): Promise<{ success: boolean; id?: string; error?: string }> {
    try {
      const validation = validateInput(createPurchaseOrderSchema, data);
      if (!validation.success) return { success: false, error: validation.error };
      if (data.status && data.status !== 'draft') {
        return { success: false, error: 'Purchase orders must be created as drafts.' };
      }
      // Recompute from lines (see recomputeLineTotals). Orders carry no
      // subtotal/VAT columns — totalAmount is VAT-inclusive, so preserve the
      // caller's implied margin (total − Σ payload lines) over the
      // recomputed line sum instead of trusting either figure as sent.
      if (data.lines?.length) {
        const impliedMargin = round2P((Number(data.totalAmount) || 0) - sumLineTotals(data.lines));
        data.lines = recomputeLineTotals(data.lines);
        data.totalAmount = round2P(sumLineTotals(data.lines) + impliedMargin);
      }
      const adapter = await getDbAdapter();
      const orderId = crypto.randomUUID();
      // Phase-83: typed atomic creation on desktop (header + lines).
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.purchases : undefined;
        if (!surface?.createOrder) return { success: false, error: 'RPC unavailable' };
        const res = await surface.createOrder({
          id: orderId,
          userId: safeUserId(_userId),
          header: {
            orderNumber: data.orderNumber, supplierId: data.supplierId, date: data.date,
            expectedDate: data.expectedDate, totalAmount: data.totalAmount, status: data.status,
            paymentType: data.paymentType || 'credit', cashBoxId: data.cashBoxId || null,
            notes: data.notes, reference: data.reference || null,
          },
          lines: (data.lines || []).map((line) => {
            const usnap = snapshotLineUnit(line);
            return {
              productId: line.productId, description: line.description ?? null, quantity: line.quantity, unitPrice: line.unitPrice,
              lineTotal: line.lineTotal, unitId: usnap.unitId, unitFactor: usnap.unitFactor, baseQuantity: usnap.baseQuantity,
            };
          }),
        });
        if (!res.success || !res.rows?.[0]) return { success: false, error: res.error };
        return { success: true, id: String(res.rows[0].id) };
      }
      const refError2 = await assertTenantReferences(data.companyId, { supplierId: data.supplierId, cashBoxId: data.cashBoxId || null, lines: data.lines });
      if (refError2) return { success: false, error: refError2 };
      const params: unknown[] = [orderId, data.companyId, data.orderNumber, data.supplierId, data.date, data.expectedDate, data.totalAmount, data.status, data.paymentType || 'credit', data.cashBoxId || null, data.notes, safeUserId(_userId), safeUserId(_userId), data.reference || null];
      let sql = `WITH ord AS (INSERT INTO purchase_orders (id,company_id,order_number,supplier_id,date,expected_date,total_amount,status,payment_type,cash_box_id,notes,created_by,updated_by,reference) VALUES ($1::uuid,$2::uuid,$3,$4::uuid,$5::date,$6::date,$7::numeric,$8::varchar,$9,$10::uuid,$11,$12::uuid,$13::uuid,$14) RETURNING id)`;
      if (data.lines?.length) {
        const lineValues: string[] = [];
        for (const line of data.lines) {
          const off = params.length;
          const usnap = snapshotLineUnit(line);
          lineValues.push(`($${off + 1}::uuid,$${off + 2}::uuid,$${off + 3}::numeric,$${off + 4}::numeric,$${off + 5}::numeric,$${off + 6}::uuid,$${off + 7}::numeric,$${off + 8}::numeric,$${off + 9}::text)`);
          params.push(orderId, line.productId, line.quantity, line.unitPrice, line.lineTotal, usnap.unitId, usnap.unitFactor, usnap.baseQuantity, line.description ?? null);
        }
        sql += `,lines_ins AS (INSERT INTO purchase_order_lines (order_id,product_id,quantity,unit_price,line_total,unit_id,unit_factor,base_quantity,description) SELECT v.order_id,v.product_id,v.quantity,v.unit_price,v.line_total,v.unit_id,v.unit_factor,v.base_quantity,v.description FROM ord JOIN (VALUES ${lineValues.join(',')}) v(order_id,product_id,quantity,unit_price,line_total,unit_id,unit_factor,base_quantity,description) ON true)`;
      }
      sql += ' SELECT id FROM ord';
      const result = await adapter.query(sql, params);
      if (result.success && result.rows?.[0]) {
        return { success: true, id: result.rows[0].id as string };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async updateOrder(id: string, companyId: string, data: Partial<PurchaseOrder> & { expectedVersion?: number }, _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      // Only the canonical lifecycle values are accepted; 'confirmed' and
      // 'posted' were never real order statuses. 'invoiced' is set
      // exclusively by convertOrderToInvoice's atomic claim.
      if (data.status !== undefined && !(['draft', 'sent', 'partially_received', 'received', 'invoiced', 'cancelled'] as string[]).includes(String(data.status))) {
        return { success: false, error: `Invalid purchase order status: ${String(data.status)}` };
      }
      // 'invoiced' is exclusively set by convertOrderToInvoice's claim —
      // accepting it here let any caller reset invoiced→sent and convert the
      // same order a second time (double payable + double stock).
      if (data.status === 'invoiced') {
        return { success: false, error: `Purchase order status 'invoiced' is set only by converting the order` };
      }
      // Recompute from lines (see recomputeLineTotals); preserve the
      // caller's implied VAT margin over the recomputed sum.
      if (data.lines !== undefined) {
        const impliedMargin = data.totalAmount !== undefined
          ? round2P((Number(data.totalAmount) || 0) - sumLineTotals(data.lines))
          : 0;
        data.lines = recomputeLineTotals(data.lines);
        if (data.totalAmount !== undefined) {
          data.totalAmount = round2P(sumLineTotals(data.lines) + impliedMargin);
        }
      }
      // Phase-83: typed OCC update on desktop (no-op when nothing changed).
      if (isElectronPg()) {
        const hasChanges = data.supplierId !== undefined || data.date !== undefined || data.expectedDate !== undefined
          || data.totalAmount !== undefined || data.status !== undefined || data.paymentType !== undefined
          || data.cashBoxId !== undefined || data.reference !== undefined || data.notes !== undefined
          || data.lines !== undefined;
        if (!hasChanges) return { success: true };
        const surface = typeof window !== 'undefined' ? window.electronDB?.purchases : undefined;
        if (!surface?.updateOrder) return { success: false, error: 'RPC unavailable' };
        const fields: Record<string, unknown> = {};
        if (data.supplierId !== undefined) fields.supplierId = data.supplierId;
        if (data.date !== undefined) fields.date = data.date;
        if (data.expectedDate !== undefined) fields.expectedDate = data.expectedDate;
        if (data.totalAmount !== undefined) fields.totalAmount = data.totalAmount;
        if (data.status !== undefined) fields.status = data.status;
        if (data.paymentType !== undefined) fields.paymentType = data.paymentType;
        if (data.cashBoxId !== undefined) fields.cashBoxId = data.cashBoxId || null;
        if (data.reference !== undefined) fields.reference = data.reference || null;
        if (data.notes !== undefined) fields.notes = data.notes;
        const payload: Record<string, unknown> = {
          id, fields, updatedBy: safeUserId(_userId),
          expectedVersion: (data as { expectedVersion?: number }).expectedVersion ?? null,
        };
        // Line replacement travels with the header update (one transaction in
        // the main process). Before, data.lines was never forwarded and the
        // RPC had no line block, so edited order lines vanished on save.
        if (data.lines !== undefined) {
          payload.lines = (data.lines || []).map((line) => {
            const usnap = snapshotLineUnit(line);
            return {
              productId: line.productId, description: line.description ?? null, quantity: line.quantity, unitPrice: line.unitPrice,
              lineTotal: line.lineTotal, unitId: usnap.unitId, unitFactor: usnap.unitFactor, baseQuantity: usnap.baseQuantity,
            };
          });
        }
        const res = await surface.updateOrder(payload);
        if (!res.success) return { success: false, error: res.error };
        if (res.rows?.length) return { success: true };
        const existsRes = await invokePurchasesRpc('getOrderById', { id });
        return existsRes.success && existsRes.rows?.length
          ? { success: false, error: OCC_CONFLICT_MESSAGE_P }
          : { success: false, error: 'Order not found' };
      }
      const adapter = await getDbAdapter();
      const fields: string[] = [];
      const values: unknown[] = [];
      let idx = 1;

      if (data.supplierId !== undefined) { fields.push(`supplier_id = $${idx++}::uuid`); values.push(data.supplierId); }
      if (data.date !== undefined) { fields.push(`date = $${idx++}::date`); values.push(data.date); }
      if (data.expectedDate !== undefined) { fields.push(`expected_date = $${idx++}::date`); values.push(data.expectedDate); }
      if (data.totalAmount !== undefined) { fields.push(`total_amount = $${idx++}::numeric`); values.push(data.totalAmount); }
      if (data.status !== undefined) { fields.push(`status = $${idx++}::varchar`); values.push(data.status); }
      if (data.paymentType !== undefined) { fields.push(`payment_type = $${idx++}`); values.push(data.paymentType); }
      if (data.cashBoxId !== undefined) { fields.push(`cash_box_id = $${idx++}::uuid`); values.push(data.cashBoxId || null); }
      if (data.reference !== undefined) { fields.push(`reference = $${idx++}`); values.push(data.reference || null); }
      if (data.notes !== undefined) { fields.push(`notes = $${idx++}`); values.push(data.notes); }
      fields.push(`updated_by = $${idx++}::uuid`);
      values.push(safeUserId(_userId));
      fields.push('updated_at = NOW()');

      // 0004 OCC — same guarded-transaction pattern as updateInvoice above,
      // now including the child-line replacement (previously the web path
      // never touched purchase_order_lines).
      const expectedVersion = (data as { expectedVersion?: number }).expectedVersion ?? null;
      fields.push('doc_version = COALESCE(doc_version, 1) + 1');
      values.push(id);
      values.push(companyId);
      values.push(expectedVersion);

      // Current-status guard (the desktop handler enforces the same):
      // content edits require a draft; invoiced/received/cancelled orders are
      // locked against free-form updates. Status-only transitions
      // (draft→sent, *→cancelled) remain allowed.
      {
        const cur = await adapter.query<{ status: string }>(
          'SELECT status FROM purchase_orders WHERE id = $1::uuid AND company_id = $2::uuid',
          [id, companyId],
        );
        if (!cur.success || !cur.rows?.[0]) return { success: false, error: 'Order not found' };
        const curStatus = String(cur.rows[0].status || 'draft');
        const touchesContent = data.lines !== undefined || data.supplierId !== undefined || data.date !== undefined
          || data.expectedDate !== undefined || data.totalAmount !== undefined || data.paymentType !== undefined
          || data.cashBoxId !== undefined || data.reference !== undefined || data.notes !== undefined;
        if ((touchesContent && curStatus !== 'draft') || ['invoiced', 'received', 'cancelled'].includes(curStatus)) {
          return { success: false, error: `Purchase order in status '${curStatus}' cannot be modified this way` };
        }
      }
      if (data.lines !== undefined || data.supplierId !== undefined || data.cashBoxId !== undefined) {
        const refError3 = await assertTenantReferences(companyId, { supplierId: data.supplierId, cashBoxId: data.cashBoxId || null, lines: data.lines });
        if (refError3) return { success: false, error: refError3 };
      }
      const tx: Array<{ sql: string; params?: unknown[] }> = [];
      if (expectedVersion !== null) {
        tx.push({ sql: occGuardSqlP('purchase_orders'), params: [id, companyId, expectedVersion] });
      }
      tx.push({
        sql: `UPDATE purchase_orders SET ${fields.join(', ')} WHERE id = $${idx}::uuid AND company_id = $${idx + 1}::uuid AND ($${idx + 2}::int IS NULL OR doc_version = $${idx + 2}::int) RETURNING id`,
        params: values,
      });
      if (data.lines !== undefined) {
        if (!Array.isArray(data.lines) || data.lines.length === 0) {
          return { success: false, error: 'At least one line is required.' };
        }
        tx.push({
          sql: 'DELETE FROM purchase_order_lines WHERE order_id = $1::uuid AND $2::uuid = (SELECT company_id FROM purchase_orders WHERE id = $1)',
          params: [id, companyId],
        });
        const lineValues = data.lines.map((_line: PurchaseOrderLine, i: number) => {
          const off = i * 9;
          return `($${off + 1}::uuid, $${off + 2}::uuid, $${off + 3}::numeric, $${off + 4}::numeric, $${off + 5}::numeric, $${off + 6}::uuid, $${off + 7}::numeric, $${off + 8}::numeric, $${off + 9}::text)`;
        }).join(', ');
        const lineParams = data.lines.flatMap((line: PurchaseOrderLine) => {
          const usnap = snapshotLineUnit(line);
          return [id, line.productId, line.quantity, line.unitPrice, line.lineTotal, usnap.unitId, usnap.unitFactor, usnap.baseQuantity, line.description ?? null];
        });
        lineParams.push(companyId);
        tx.push({
          sql: `INSERT INTO purchase_order_lines (order_id, product_id, quantity, unit_price, line_total, unit_id, unit_factor, base_quantity, description) SELECT v.* FROM (VALUES ${lineValues}) v(order_id, product_id, quantity, unit_price, line_total, unit_id, unit_factor, base_quantity, description) JOIN products p ON p.id = v.product_id AND p.company_id = $${lineParams.length}::uuid`,
          params: lineParams,
        });
      }
      const result = await adapter.transaction(tx);
      if (!result.success) {
        if (isOccConflictErrorP(result.error)) return { success: false, error: OCC_CONFLICT_MESSAGE_P };
        const existsErr = await adapter.query('SELECT doc_version FROM purchase_orders WHERE id = $1::uuid AND company_id = $2::uuid', [id, companyId]);
        if (!existsErr.success || !existsErr.rows?.length) return { success: false, error: 'Order not found' };
        if (expectedVersion !== null && Number((existsErr.rows[0] as Record<string, unknown>).doc_version) !== expectedVersion) {
          return { success: false, error: OCC_CONFLICT_MESSAGE_P };
        }
        return { success: false, error: result.error || 'Failed to save changes' };
      }
      return { success: true };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async deleteOrder(id: string, companyId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      // Phase-83: typed transaction on desktop.
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.purchases : undefined;
        if (!surface?.deleteOrder) return { success: false, error: 'RPC unavailable' };
        const res = await surface.deleteOrder({ id });
        return { success: res.success, error: res.error };
      }
      const adapter = await getDbAdapter();
      // Only drafts may be hard-deleted: a sent / converted order is a business
      // record (and an invoice may still point at its purchase_order_id).
      const curOrder = await adapter.query<{ status: string }>(
        'SELECT status FROM purchase_orders WHERE id = $1::uuid AND company_id = $2::uuid',
        [id, companyId]
      );
      if (!curOrder.success) return { success: false, error: curOrder.error };
      if (!curOrder.rows?.[0]) return { success: false, error: 'Order not found' };
      if (String(curOrder.rows[0].status) !== 'draft') return { success: false, error: 'Only draft purchase orders can be deleted' };
      const result = await adapter.transaction([
        { sql: 'DELETE FROM purchase_order_lines WHERE order_id = $1::uuid AND $2::uuid = (SELECT company_id FROM purchase_orders WHERE id = $1)', params: [id, companyId] },
        { sql: 'DELETE FROM purchase_orders WHERE id = $1::uuid AND company_id = $2::uuid', params: [id, companyId] },
      ]);
      return { success: result.success, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async convertOrderToInvoice(orderId: string, companyId: string, _userId?: string): Promise<{ success: boolean; id?: string; error?: string }> {
    // Hoisted so the catch can still release a claimed order (block-scoped
    // lets inside try{} are invisible to catch{}).
    let claimPending = false;
    let claimPreviousStatus: string = 'draft';
    try {
      const idValidation = validateInput(z.object({ orderId: uuidSchema, companyId: companyIdSchema }), { orderId, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      const adapter = await getDbAdapter();
      const order = await purchasesApi.getOrderById(orderId, companyId);
      if (!order.success || !order.data) return { success: false, error: 'Order not found' };
      // An order may only become an invoice while it is still open. Before,
      // ANY status converted — a cancelled order produced a live payable, and
      // an already-invoiced one produced a second invoice (double payable +
      // double stock once posted), each burning a document number.
      const CONVERTIBLE: ReadonlyArray<PurchaseOrder['status']> = ['draft', 'sent', 'partially_received', 'received'];
      if (!CONVERTIBLE.includes(order.data.status)) {
        return { success: false, error: `أمر الشراء ${order.data.orderNumber} في حالة «${order.data.status}» — لا يمكن تحويله إلى فاتورة` };
      }
      const previousStatus = order.data.status;
      claimPreviousStatus = previousStatus;

      // Claim the order BEFORE consuming a document number. The conditional
      // UPDATE ... RETURNING is the mutual exclusion: a second conversion
      // finds status='invoiced' and gets zero rows.
      // Phase-83: claim via typed RPC on desktop.
      let claim: { success: boolean; rows?: Array<{ id: string }>; error?: string };
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.purchases : undefined;
        if (!surface?.claimOrderForConversion) return { success: false, error: 'RPC unavailable' };
        claim = await surface.claimOrderForConversion({
          id: orderId, updatedBy: safeUserId(_userId), statuses: [...CONVERTIBLE],
        }) as { success: boolean; rows?: Array<{ id: string }>; error?: string };
      } else {
        claim = await adapter.query<{ id: string }>(
          `UPDATE purchase_orders SET status = 'invoiced', updated_by = $3::uuid, updated_at = NOW()
            WHERE id = $1::uuid AND company_id = $2::uuid AND status = ANY($4::text[])
            RETURNING id`,
          [orderId, companyId, safeUserId(_userId), [...CONVERTIBLE]]
        );
      }
      if (!claim.success || !claim.rows || claim.rows.length === 0) {
        return { success: false, error: `تعذّر حجز أمر الشراء ${order.data.orderNumber} — قد يكون محوّلاً بالفعل أو معدّلاً بالتزامن` };
      }
      claimPending = true;

      // Release the claim so the operator can retry. The ORIGINAL status is
      // restored (not a guessed one), and NOT EXISTS makes the rollback safe
      // when the create actually committed but timed out on the way back —
      // an order is never un-claimed behind a real invoice. RETURNING id
      // makes a 0-row release visible (envelope success alone is true even
      // when the guard updated nothing). Any failure to release is reported,
      // never swallowed: the order would stay 'invoiced' with no invoice.
      const releaseClaim = async (): Promise<boolean> => {
        try {
          if (isElectronPg()) {
            const surface = typeof window !== 'undefined' ? window.electronDB?.purchases : undefined;
            if (!surface?.releaseOrderClaim) return false;
            const rel = await surface.releaseOrderClaim({ id: orderId, previousStatus }) as { success: boolean; rows?: Array<{ id: string }>; error?: string };
            return !!rel.success && (rel.rows?.length ?? 0) > 0;
          }
          const rel = await adapter.query<{ id: string }>(
            `UPDATE purchase_orders SET status = $3, updated_by = $4::uuid, updated_at = NOW()
              WHERE id = $1::uuid AND company_id = $2::uuid AND status = 'invoiced'
                AND NOT EXISTS (SELECT 1 FROM purchase_invoices WHERE purchase_order_id = $1::uuid AND company_id = $2::uuid)
              RETURNING id`,
            [orderId, companyId, previousStatus, safeUserId(_userId)]
          );
          return !!rel.success && (rel.rows?.length ?? 0) > 0;
        } catch {
          return false;
        }
      };

      const today = localToday();
      const seq = await getNextDocumentNumber(companyId, 'purchase_invoice');
      if (!seq.success || !seq.number) {
        // The claim is already held — release it before failing, otherwise
        // the order wedges in 'invoiced' with no invoice behind it forever.
        const released = await releaseClaim();
        claimPending = !released;
        return {
          success: false,
          error: released
            ? (seq.error || 'Failed to generate invoice number')
            : `${seq.error || 'Failed to generate invoice number'} — تعذّر تحرير أمر الشراء من حالة «محوّل»؛ راجع حالته يدوياً قبل إعادة المحاولة.`,
        };
      }

      // Order totals are VAT-INCLUSIVE and the order schema has no
      // subtotal/vat columns, so derive the split from the lines: subtotal =
      // Σ remaining line totals, VAT = the order's implied VAT share
      // (total − Σ full line totals), prorated to the remaining quantity.
      // (Received quantities are not yet maintained by any writer — normally
      // zero — but the remaining-qty formula stays correct once they are.)
      const convLines = (order.data.lines || []).map(l => {
        const remainingQty = Math.max(0, (Number(l.quantity) || 0) - (Number(l.receivedQuantity) || 0));
        return {
          productId: l.productId,
          description: l.description,
          quantity: remainingQty,
          unitId: l.unitId,
          unitFactor: l.unitFactor,
          baseQuantity: l.baseQuantity,
          unitPrice: l.unitPrice,
          lineTotal: Math.round(remainingQty * (Number(l.unitPrice) || 0) * 10000) / 10000,
        };
      });
      const convSubtotal = Math.round(convLines.reduce((s, l) => s + l.lineTotal, 0) * 100) / 100;
      const convFullSubtotal = Math.round((order.data.lines || []).reduce((s, l) => s + (Number(l.lineTotal) || 0), 0) * 100) / 100;
      const convFullVat = Math.max(0, Math.round(((Number(order.data.totalAmount) || 0) - convFullSubtotal) * 100) / 100);
      const convVat = convFullSubtotal > 0 ? Math.round(convFullVat * (convSubtotal / convFullSubtotal) * 100) / 100 : 0;

      const invData: Omit<PurchaseInvoice, 'id'> = {
        companyId,
        invoiceNumber: seq.number,
        supplierId: order.data.supplierId,
        purchaseOrderId: orderId,
        date: today,
        dueDate: order.data.expectedDate || today,
        subtotal: convSubtotal,
        discountAmount: 0,
        vatAmount: convVat,
        totalAmount: Math.round((convSubtotal + convVat) * 100) / 100,
        paidAmount: 0,
        status: 'draft',
        paymentType: order.data.paymentType || 'credit',
        cashBoxId: order.data.cashBoxId || undefined,
        notes: `تم التحويل من أمر الشراء ${order.data.orderNumber}`,
        lines: convLines,
      };

      const createResult = await purchasesApi.createInvoice(invData, _userId);
      if (!createResult.success) {
        const released = await releaseClaim();
        claimPending = !released;
        if (!released) {
          return { success: false, error: `${createResult.error || 'تعذّر إنشاء فاتورة الشراء'} — تعذّر تحرير أمر الشراء من حالة «محوّل»؛ راجع حالته يدوياً قبل إعادة المحاولة.` };
        }
        return createResult;
      }
      claimPending = false;
      return createResult;
    } catch (e) {
      // Any post-claim exception (numbering, create, mapping) must not wedge
      // the order in 'invoiced': best-effort release, original error kept.
      if (claimPending) {
        try {
          if (isElectronPg()) {
            const surface = typeof window !== 'undefined' ? window.electronDB?.purchases : undefined;
            await surface?.releaseOrderClaim({ id: orderId, previousStatus: claimPreviousStatus });
          } else {
            const adapter2 = await getDbAdapter();
            await adapter2.query(
              `UPDATE purchase_orders SET status = $3, updated_by = $4::uuid, updated_at = NOW()
                WHERE id = $1::uuid AND company_id = $2::uuid AND status = 'invoiced'
                  AND NOT EXISTS (SELECT 1 FROM purchase_invoices WHERE purchase_order_id = $1::uuid AND company_id = $2::uuid)
                RETURNING id`,
              [orderId, companyId, claimPreviousStatus, safeUserId(_userId)],
            );
          }
        } catch { /* best effort — original error is reported below */ }
      }
      return { success: false, error: String(e) };
    }
  },

  // ─── Purchase Returns ─────────────────────────────────────────────────────
  async getReturns(companyId: string, opts?: { includeDeleted?: boolean }): Promise<{ success: boolean; data?: PurchaseReturn[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (isElectronPg()) {
        const result = await invokePurchasesRpc('getReturns', { companyId, includeDeleted: opts?.includeDeleted === true });
        return result.success
          ? { success: true, data: (result.rows || []).map((r) => mapReturn(r)) }
          : { success: false, error: result.error };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `SELECT r.*, s.name as supplier_name, s.id as supplier_id
        FROM purchase_returns r
        LEFT JOIN suppliers s ON r.supplier_id = s.id
        WHERE r.company_id = $1${opts?.includeDeleted ? '' : ' AND r.deleted_at IS NULL'}
        ORDER BY r.date DESC`,
        [companyId]
      );
      if (result.success) {
        return { success: true, data: (result.rows || []).map(mapReturn) };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getReturnsPaginated(
    companyId: string,
    page: number,
    pageSize: number,
    // Phase-45: returnNumber server ILIKE pass (PRT-… ASCII).
    filters?: { status?: string; supplierId?: string; includeDeleted?: boolean; returnNumber?: string }
  ): Promise<PaginatedQueryResult<PurchaseReturn>> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      const { page: p, pageSize: ps, offset } = clampPageArgs(page, pageSize);
      if (isElectronPg()) {
        const result = await invokePurchasesRpc('getReturnsPaginated', {
          companyId,
          page: p,
          pageSize: ps,
          status: filters?.status || null,
          supplierId: filters?.supplierId || null,
          includeDeleted: filters?.includeDeleted === true,
          returnNumber: filters?.returnNumber || null,
        });
        if (!result.success) return { success: false, error: result.error };
        const { rows, total } = splitPagedRpcRows(result.rows);
                return { success: true, data: paginatedResult(rows.map((r) => mapReturn(r)), total, p, ps) };
      }
      const adapter = await getDbAdapter();

      const conditions: string[] = ['r.company_id = $1'];
      const params: unknown[] = [companyId];
      // Soft delete (0018): hide deleted returns unless explicitly requested.
      if (!filters?.includeDeleted) conditions.push('r.deleted_at IS NULL');
      if (filters?.status) {
        params.push(filters.status);
        conditions.push(`r.status = $${params.length}`);
      }
      if (filters?.supplierId) {
        params.push(filters.supplierId);
        conditions.push(`r.supplier_id = $${params.length}`);
      }
      if (filters?.returnNumber) {
        params.push(`%${filters.returnNumber}%`);
        conditions.push(`(r.return_number ILIKE $${params.length} OR r.reference ILIKE $${params.length})`);
      }
      const where = conditions.join(' AND ');

      const countResult = await adapter.query(
        `SELECT COUNT(*)::int AS total FROM purchase_returns r WHERE ${where}`,
        params
      );
      const total = Number(countResult.rows?.[0]?.total || 0);

      params.push(ps);
      params.push(offset);
      const limitIdx = params.length - 1;
      const offsetIdx = params.length;

      const dataResult = await adapter.query(
        `SELECT r.*, s.name as supplier_name, s.id as supplier_id
         FROM purchase_returns r
         LEFT JOIN suppliers s ON r.supplier_id = s.id
         WHERE ${where}
         ORDER BY r.date DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        params
      );
      if (!dataResult.success) return { success: false, error: dataResult.error };

      const items = (dataResult.rows || []).map((row: Record<string, unknown>) => mapReturn(row));
      return { success: true, data: paginatedResult(items, total, p, ps) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getReturnById(id: string, companyId: string): Promise<{ success: boolean; data?: PurchaseReturn; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const result = await invokePurchasesRpc('getReturnById', { id });
        if (!result.success) return { success: false, error: result.error };
        if (!result.rows?.[0]) return { success: false, error: 'Not found' };
        const purchaseReturn = mapReturn(result.rows[0]);
        purchaseReturn.lines = parseJsonLines(result.rows[0].lines).map((r) => mapReturnLine(r));
        return { success: true, data: purchaseReturn };
      }
      const adapter = await getDbAdapter();
      const ret = await adapter.query(
        `SELECT r.*, s.name as supplier_name FROM purchase_returns r
        LEFT JOIN suppliers s ON r.supplier_id = s.id WHERE r.id = $1 AND r.company_id = $2 AND r.deleted_at IS NULL LIMIT 1`,
        [id, companyId]
      );
      if (!ret.success || !ret.rows?.[0]) return { success: false, error: ret.error || 'Not found' };

      const lines = await adapter.query(
        `SELECT l.*, p.name_ar as product_name, p.code as product_code, p.barcode, p.sku, p.unit FROM purchase_return_lines l LEFT JOIN products p ON l.product_id = p.id AND p.company_id = $2::uuid WHERE l.return_id = $1`,
        [id, companyId]
      );

      const mapped = mapReturn(ret.rows[0]);
      mapped.lines = (lines.rows || []).map(mapReturnLine);
      return { success: true, data: mapped };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async createReturn(data: Omit<PurchaseReturn, 'id'>, _userId?: string): Promise<{ success: boolean; id?: string; error?: string }> {
    try {
      const validation = validateInput(createPurchaseReturnSchema, data);
      if (!validation.success) return { success: false, error: validation.error };
      if (data.status && data.status !== 'draft') {
        return { success: false, error: 'Purchase returns must be created as drafts.' };
      }
      // Recompute from lines (see recomputeLineTotals).
      if (data.lines?.length) {
        data.lines = recomputeLineTotals(data.lines);
        data.subtotal = sumLineTotals(data.lines);
        data.totalAmount = round2P(data.subtotal + (Number(data.vatAmount) || 0));
      }
      const adapter = await getDbAdapter();
      const returnId = crypto.randomUUID();
      // Phase-84: typed atomic creation on desktop.
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.purchases : undefined;
        if (!surface?.createReturn) return { success: false, error: 'RPC unavailable' };
        const prRateD = Number(data.exchangeRate) > 0 ? Number(data.exchangeRate) : 1;
        const prBaseD = data.baseCurrencyAmount !== undefined ? Number(data.baseCurrencyAmount) : Number(data.totalAmount) * prRateD;
        const res = await surface.createReturn({
          id: returnId,
          userId: safeUserId(_userId),
          header: {
            returnNumber: data.returnNumber, invoiceId: data.invoiceId || null, supplierId: data.supplierId,
            date: data.date, subtotal: data.subtotal, vatAmount: data.vatAmount, totalAmount: data.totalAmount,
            status: data.status, paymentType: data.paymentType || 'credit', cashBoxId: data.cashBoxId || null,
            notes: data.notes, reason: data.reason, reference: data.reference || null,
            currencyCode: data.currencyCode || 'YER', exchangeRate: prRateD, baseCurrencyAmount: prBaseD,
          },
          lines: (data.lines || []).map((line) => {
            const usnap = snapshotLineUnit(line);
            return {
              productId: line.productId, description: line.description ?? null, quantity: line.quantity,
              unitPrice: line.unitPrice, lineTotal: line.lineTotal,
              unitId: usnap.unitId, unitFactor: usnap.unitFactor, baseQuantity: usnap.baseQuantity,
            };
          }),
        });
        if (!res.success || !res.rows?.[0]) return { success: false, error: res.error };
        return { success: true, id: String(res.rows[0].id) };
      }
      const refError4 = await assertTenantReferences(data.companyId, { supplierId: data.supplierId, cashBoxId: data.cashBoxId || null, lines: data.lines });
      if (refError4) return { success: false, error: refError4 };
      const prRate = Number(data.exchangeRate) > 0 ? Number(data.exchangeRate) : 1;
      const prBase = data.baseCurrencyAmount !== undefined ? Number(data.baseCurrencyAmount) : Number(data.totalAmount) * prRate;
      const params: unknown[] = [returnId, data.companyId, data.returnNumber, data.invoiceId || null, data.supplierId, data.date, data.subtotal, data.vatAmount, data.totalAmount, data.status, data.paymentType || 'credit', data.cashBoxId || null, data.notes, data.reason, safeUserId(_userId), safeUserId(_userId), data.reference || null, data.currencyCode || 'YER', prRate, prBase];
      let sql = `WITH ret AS (INSERT INTO purchase_returns (id,company_id,return_number,invoice_id,supplier_id,date,subtotal,vat_amount,total_amount,status,payment_type,cash_box_id,notes,reason,created_by,updated_by,reference,currency_code,exchange_rate,base_currency_amount) VALUES ($1::uuid,$2::uuid,$3,$4::uuid,$5::uuid,$6::date,$7,$8,$9,$10,$11,$12::uuid,$13,$14,$15::uuid,$16::uuid,$17,$18,$19::numeric,$20::numeric) RETURNING id)`;
      if (data.lines?.length) {
        const lineValues: string[] = [];
        for (const line of data.lines) {
          const off = params.length;
          const usnap = snapshotLineUnit(line);
          lineValues.push(`($${off + 1}::uuid,$${off + 2}::uuid,$${off + 3}::varchar,$${off + 4}::numeric,$${off + 5}::numeric,$${off + 6}::numeric,$${off + 7}::uuid,$${off + 8}::numeric,$${off + 9}::numeric)`);
          params.push(returnId, line.productId, line.description ?? null, line.quantity, line.unitPrice, line.lineTotal, usnap.unitId, usnap.unitFactor, usnap.baseQuantity);
        }
        sql += `,lines_ins AS (INSERT INTO purchase_return_lines (return_id,product_id,description,quantity,unit_price,line_total,unit_id,unit_factor,base_quantity) SELECT v.return_id,v.product_id,v.description,v.quantity,v.unit_price,v.line_total,v.unit_id,v.unit_factor,v.base_quantity FROM ret JOIN (VALUES ${lineValues.join(',')}) v(return_id,product_id,description,quantity,unit_price,line_total,unit_id,unit_factor,base_quantity) ON true)`;
      }
      sql += ' SELECT id FROM ret';
      const result = await adapter.query(sql, params);
      if (result.success && result.rows?.[0]) {
        return { success: true, id: result.rows[0].id as string };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async updateReturn(id: string, companyId: string, data: Partial<PurchaseReturn> & { expectedVersion?: number }, _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      // Recompute from lines (see recomputeLineTotals).
      if (data.lines !== undefined) {
        data.lines = recomputeLineTotals(data.lines);
        if (data.vatAmount !== undefined) {
          data.subtotal = sumLineTotals(data.lines);
          data.totalAmount = round2P(data.subtotal + (Number(data.vatAmount) || 0));
        }
      }
      const adapter = await getDbAdapter();
      // P2 fix: posted returns already moved stock + JE + party balance —
      // flipping status (e.g. posted → cancelled) while those effects stand
      // corrupts the books. Draft edits only (posting goes via postReturn).
      // Phase 0: extended from status-only to lines + amounts (parity with
      // sales.updateReturn) — editing money on a posted return corrupts the
      // standing JE/stock/balance just as badly as flipping its status.
      if (data.status !== undefined && data.status !== 'draft') {
        return { success: false, error: 'Use the return posting method to change status' };
      }
      // Draft-only for EVERY field (parity with the desktop handler): a
      // posted return's JE/stock/balance stand, so even supplier/invoice/
      // date/payment edits must not rewrite it.
      const returnHasChanges = data.supplierId !== undefined || data.invoiceId !== undefined || data.date !== undefined
        || data.subtotal !== undefined || data.vatAmount !== undefined || data.totalAmount !== undefined
        || data.status !== undefined || data.paymentType !== undefined || data.cashBoxId !== undefined
        || data.reference !== undefined || data.notes !== undefined || data.reason !== undefined
        || (data as { lines?: unknown }).lines !== undefined;
      if (returnHasChanges) {
        // Phase-83: status guard read via existing getReturnById RPC on desktop.
        let curStatus = '';
        if (isElectronPg()) {
          const r = await invokePurchasesRpc('getReturnById', { id });
          if (!r.success) return { success: false, error: r.error };
          curStatus = String(r.rows?.[0]?.status ?? '');
        } else {
          const cur = await adapter.query<{ status: string }>(
            `SELECT status FROM purchase_returns WHERE id = $1::uuid AND company_id = $2::uuid`,
            [id, companyId]
          );
          if (!cur.success) return { success: false, error: cur.error };
          curStatus = String(cur.rows?.[0]?.status ?? '');
        }
        if (!curStatus) return { success: false, error: 'Return not found' };
        if (curStatus !== 'draft') {
          return { success: false, error: 'Cannot modify a posted return.' };
        }
      }
      // Phase-83: typed OCC update on desktop (no-op when nothing changed).
      if (isElectronPg()) {
        const hasChanges = data.supplierId !== undefined || data.invoiceId !== undefined || data.date !== undefined
          || data.subtotal !== undefined || data.vatAmount !== undefined || data.totalAmount !== undefined
          || data.status !== undefined || data.paymentType !== undefined || data.cashBoxId !== undefined
          || data.reference !== undefined || data.notes !== undefined || data.reason !== undefined
          || data.lines !== undefined;
        if (!hasChanges) return { success: true };
        const surface = typeof window !== 'undefined' ? window.electronDB?.purchases : undefined;
        if (!surface?.updateReturn) return { success: false, error: 'RPC unavailable' };
        const fields: Record<string, unknown> = {};
        if (data.supplierId !== undefined) fields.supplierId = data.supplierId;
        if (data.invoiceId !== undefined) fields.invoiceId = data.invoiceId;
        if (data.date !== undefined) fields.date = data.date;
        if (data.subtotal !== undefined) fields.subtotal = data.subtotal;
        if (data.vatAmount !== undefined) fields.vatAmount = data.vatAmount;
        if (data.totalAmount !== undefined) fields.totalAmount = data.totalAmount;
        if (data.status !== undefined) fields.status = data.status;
        if (data.paymentType !== undefined) fields.paymentType = data.paymentType;
        if (data.cashBoxId !== undefined) fields.cashBoxId = data.cashBoxId || null;
        if (data.reference !== undefined) fields.reference = data.reference || null;
        if (data.notes !== undefined) fields.notes = data.notes;
        if (data.reason !== undefined) fields.reason = data.reason;
        const payload: Record<string, unknown> = {
          id, fields, updatedBy: safeUserId(_userId),
          expectedVersion: (data as { expectedVersion?: number }).expectedVersion ?? null,
        };
        // Line replacement travels with the header (one transaction in main).
        if (data.lines !== undefined) {
          payload.lines = (data.lines || []).map((line) => {
            const usnap = snapshotLineUnit(line);
            return {
              productId: line.productId, description: line.description ?? null, quantity: line.quantity,
              unitPrice: line.unitPrice, lineTotal: line.lineTotal,
              unitId: usnap.unitId, unitFactor: usnap.unitFactor, baseQuantity: usnap.baseQuantity,
            };
          });
        }
        const res = await surface.updateReturn(payload);
        if (!res.success) return { success: false, error: res.error };
        if (res.rows?.length) return { success: true };
        const existsRes = await invokePurchasesRpc('getReturnById', { id });
        return existsRes.success && existsRes.rows?.length
          ? { success: false, error: OCC_CONFLICT_MESSAGE_P }
          : { success: false, error: 'Return not found' };
      }
      if (data.supplierId !== undefined || data.cashBoxId !== undefined || data.lines !== undefined) {
        const refError5 = await assertTenantReferences(companyId, { supplierId: data.supplierId, cashBoxId: data.cashBoxId || null, lines: data.lines });
        if (refError5) return { success: false, error: refError5 };
      }
      const fields: string[] = [];
      const values: unknown[] = [];
      let idx = 1;

      if (data.supplierId !== undefined) { fields.push(`supplier_id = $${idx++}`); values.push(data.supplierId); }
      if (data.invoiceId !== undefined) { fields.push(`invoice_id = $${idx++}`); values.push(data.invoiceId); }
      if (data.date !== undefined) { fields.push(`date = $${idx++}`); values.push(data.date); }
      if (data.subtotal !== undefined) { fields.push(`subtotal = $${idx++}`); values.push(data.subtotal); }
      if (data.vatAmount !== undefined) { fields.push(`vat_amount = $${idx++}`); values.push(data.vatAmount); }
      if (data.totalAmount !== undefined) { fields.push(`total_amount = $${idx++}`); values.push(data.totalAmount); }
      if (data.status !== undefined) { fields.push(`status = $${idx++}`); values.push(data.status); }
      if (data.paymentType !== undefined) { fields.push(`payment_type = $${idx++}`); values.push(data.paymentType); }
      if (data.cashBoxId !== undefined) { fields.push(`cash_box_id = $${idx++}::uuid`); values.push(data.cashBoxId || null); }
      if (data.reference !== undefined) { fields.push(`reference = $${idx++}`); values.push(data.reference || null); }
      if (data.notes !== undefined) { fields.push(`notes = $${idx++}`); values.push(data.notes); }
      if (data.reason !== undefined) { fields.push(`reason = $${idx++}`); values.push(data.reason); }

      fields.push(`updated_by = $${idx++}::uuid`);
      values.push(safeUserId(_userId));
      fields.push('updated_at = NOW()');

      // 0004 OCC — guarded transaction mirroring updateInvoice above, now
      // replacing purchase_return_lines as well.
      const expectedVersion = (data as { expectedVersion?: number }).expectedVersion ?? null;
      fields.push('doc_version = COALESCE(doc_version, 1) + 1');
      values.push(id);
      values.push(companyId);
      values.push(expectedVersion);

      const tx: Array<{ sql: string; params?: unknown[] }> = [];
      if (expectedVersion !== null) {
        tx.push({ sql: occGuardSqlP('purchase_returns'), params: [id, companyId, expectedVersion] });
      }
      tx.push({
        sql: `UPDATE purchase_returns SET ${fields.join(', ')} WHERE id = $${idx}::uuid AND company_id = $${idx + 1}::uuid AND status = 'draft' AND deleted_at IS NULL AND ($${idx + 2}::int IS NULL OR doc_version = $${idx + 2}::int) RETURNING id`,
        params: values,
      });
      if (data.lines !== undefined) {
        if (!Array.isArray(data.lines) || data.lines.length === 0) {
          return { success: false, error: 'At least one line is required.' };
        }
        tx.push({
          sql: 'DELETE FROM purchase_return_lines WHERE return_id = $1::uuid AND $2::uuid = (SELECT company_id FROM purchase_returns WHERE id = $1)',
          params: [id, companyId],
        });
        const lineValues = data.lines.map((_line: PurchaseReturnLine, i: number) => {
          const off = i * 9;
          return `($${off + 1}::uuid, $${off + 2}::uuid, $${off + 3}::text, $${off + 4}::numeric, $${off + 5}::numeric, $${off + 6}::numeric, $${off + 7}::uuid, $${off + 8}::numeric, $${off + 9}::numeric)`;
        }).join(', ');
        const lineParams = data.lines.flatMap((line: PurchaseReturnLine) => {
          const usnap = snapshotLineUnit(line);
          return [id, line.productId, line.description ?? null, line.quantity, line.unitPrice, line.lineTotal, usnap.unitId, usnap.unitFactor, usnap.baseQuantity];
        });
        lineParams.push(companyId);
        tx.push({
          sql: `INSERT INTO purchase_return_lines (return_id, product_id, description, quantity, unit_price, line_total, unit_id, unit_factor, base_quantity) SELECT v.* FROM (VALUES ${lineValues}) v(return_id, product_id, description, quantity, unit_price, line_total, unit_id, unit_factor, base_quantity) JOIN products p ON p.id = v.product_id AND p.company_id = $${lineParams.length}::uuid`,
          params: lineParams,
        });
      }
      const result = await adapter.transaction(tx);
      if (!result.success) {
        if (isOccConflictErrorP(result.error)) return { success: false, error: OCC_CONFLICT_MESSAGE_P };
        const existsErr = await adapter.query('SELECT doc_version FROM purchase_returns WHERE id = $1::uuid AND company_id = $2::uuid', [id, companyId]);
        if (!existsErr.success || !existsErr.rows?.length) return { success: false, error: 'Return not found' };
        if (expectedVersion !== null && Number((existsErr.rows[0] as Record<string, unknown>).doc_version) !== expectedVersion) {
          return { success: false, error: OCC_CONFLICT_MESSAGE_P };
        }
        return { success: false, error: result.error || 'Failed to save changes' };
      }
      return { success: true };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async deleteReturn(id: string, companyId: string, reason?: string, userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      // Soft delete (0018): a reason is mandatory — it is persisted on the row.
      const reasonError = validateDeleteReason(reason);
      if (reasonError) return { success: false, error: reasonError };
      const adapter = await getDbAdapter();
      // Phase 0 fix: parity with sales.deleteReturn — a posted return
      // already moved stock + JE + supplier balance; it is reversed,
      // never deleted.
      // Phase-83: guard snapshot via existing getReturnById RPC on desktop.
      let retRow: Record<string, unknown>;
      if (isElectronPg()) {
        const r = await invokePurchasesRpc('getReturnById', { id });
        if (!r.success || !r.rows?.[0]) {
          return { success: false, error: 'Return not found' };
        }
        retRow = r.rows[0] as Record<string, unknown>;
      } else {
        const check = await adapter.query(
          'SELECT status, deleted_at FROM purchase_returns WHERE id = $1::uuid AND company_id = $2::uuid',
          [id, companyId]
        );
        if (!check.success || !check.rows?.[0]) {
          return { success: false, error: 'Return not found' };
        }
        retRow = check.rows[0] as Record<string, unknown>;
      }
      if (retRow.deleted_at) {
        return { success: false, error: 'This return is already deleted' };
      }
      if (String(retRow.status) !== 'draft') {
        return { success: false, error: 'Cannot delete posted return. Cancel it first.' };
      }
      // Phase-83: guarded soft-delete via typed RPC on desktop.
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.purchases : undefined;
        if (!surface?.deleteReturn) return { success: false, error: 'RPC unavailable' };
        const res = await surface.deleteReturn({
          id, reason: String(reason).trim(), userId: safeUserId(userId),
        });
        if (!res.success) return { success: false, error: res.error };
        const row = (res.rows?.[0] || {}) as Record<string, unknown>;
        if (Number(row.deleted) === 0) return { success: false, error: 'Return not found' };
        return { success: true };
      }
      const result = await adapter.query<{ id: string }>(
        `UPDATE purchase_returns
            SET deleted_at = NOW(), deleted_by = $3, deleted_reason = $4, updated_by = $3, updated_at = NOW()
          WHERE id = $1::uuid AND company_id = $2::uuid AND deleted_at IS NULL
          RETURNING id`,
        [id, companyId, safeUserId(userId), String(reason).trim()]
      );
      if (!result.success) return { success: false, error: result.error };
      if (!result.rows || result.rows.length === 0) return { success: false, error: 'Return not found' };
      return { success: true };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async postReturn(id: string, companyId: string, _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      const adapter = await getDbAdapter();
      // Phase-84: draft snapshot via typed RPC on desktop.
      let ret: Record<string, unknown>;
      if (isElectronPg()) {
        const r = await invokePurchasesRpc('getReturnForPosting', { id });
        if (!r.success) {
          return { success: false, error: r.error || 'Return not found or not in draft status' };
        }
        if (!r.rows?.[0]) {
          return { success: false, error: 'Return not found or not in draft status' };
        }
        ret = r.rows[0] as Record<string, unknown>;
      } else {
        const check = await adapter.query(
          'SELECT pr.supplier_id, pr.total_amount, pr.subtotal, pr.vat_amount, pr.invoice_id, pr.return_number, pr.date, pr.payment_type, pr.cash_box_id, s.name as supplier_name FROM purchase_returns pr LEFT JOIN suppliers s ON pr.supplier_id = s.id WHERE pr.id = $1::uuid AND pr.company_id = $2::uuid AND pr.status = $3 AND pr.deleted_at IS NULL',
          [id, companyId, 'draft']
        );
        if (!check.success || !check.rows?.[0]) {
          return { success: false, error: 'Return not found or not in draft status' };
        }
        ret = check.rows[0] as Record<string, unknown>;
      }
      const { assertPeriodOpen: assertPReturnPeriod } = await import('@/modules/tax/engine');
      const pretGate = await assertPReturnPeriod(companyId, toDateString(ret.date) || '', adapter);
      if (!pretGate.open) {
        return { success: false, error: `الفترة الضريبية مغلقة (${pretGate.period.startDate} – ${pretGate.period.endDate}) — لا يمكن الترحيل بتاريخ داخلها` };
      }
      // Phase 5: a closed fiscal year locks its dates for every posting path.
      const { assertAccountingPeriodOpen: assertFiscalPReturnOpen } = await import('@/modules/accounting/yearEnd');
      const fiscalPretGate = await assertFiscalPReturnOpen(companyId, toDateString(ret.date) || '', adapter);
      if (!fiscalPretGate.open) {
        return { success: false, error: `السنة المالية ${fiscalPretGate.period.year} مقفلة — لا يمكن الترحيل بتاريخ داخلها` };
      }
      const supplierId = String(ret.supplier_id);
      const totalAmount = Number(ret.total_amount) || 0;
      const pretSubtotal = Number(ret.subtotal ?? totalAmount) || 0;
      const pretVat = Number(ret.vat_amount ?? Math.max(0, totalAmount - pretSubtotal)) || 0;

      // ── Phase 1 (IAS 2): inventory leaves at COST basis, input VAT on its
      // own leg, price gap to PPV. FIFO consumes oldest layers as an outflow.
      const {
        getValuationMethod: getMethod2, resolveSaleUnitCosts: resolveCosts2,
        allocateFifoOutflow: allocFifo2, buildFifoConsumeStatements: consumeStmts2, roundMoney: round2, splitBaseTotal: splitBase2,
      } = await import('@/core/utils/valuation');
      // Phase 4: preferred source warehouse for the removed stock.
      const { resolveDefaultWarehouse: resolvePRetWh } = await import('@/core/utils/stockPolicy');
      const pretPreferredWh = await resolvePRetWh(companyId, 'issue', adapter);
      // Phase 2 (IAS 21): creditor/VAT legs in base at the source invoice
      // rate; without a linked invoice the return is assumed base already.
      let pretBase = { sub: pretSubtotal, vat: pretVat, total: pretSubtotal + pretVat };
      const pretSrcId = ret.invoice_id ? String(ret.invoice_id) : null;
      let pretSrcHeadRow: Record<string, unknown> | null = null;
      if (pretSrcId) {
        // Phase-84: source-invoice head via existing getInvoiceById RPC on desktop.
        const srcHead = isElectronPg()
          ? await invokePurchasesRpc('getInvoiceById', { id: pretSrcId })
          : await adapter.query(
              `SELECT total_amount, exchange_rate, base_currency_amount, supplier_id, status FROM purchase_invoices WHERE id = $1::uuid AND company_id = $2::uuid AND deleted_at IS NULL`,
              [pretSrcId, companyId]
            );
        // A linked return must point at a real, posted invoice of the SAME
        // supplier — otherwise posting books VAT/stock/balance against a
        // phantom or another supplier's payable.
        if (!srcHead.success || !srcHead.rows?.[0]) {
          return { success: false, error: 'الفاتورة الأصلية المرتبطة بالمردود غير موجودة — اربط المردود بفاتورة مشتريات صحيحة قبل الترحيل' };
        }
        pretSrcHeadRow = srcHead.rows[0] as Record<string, unknown>;
        if (String(pretSrcHeadRow.supplier_id || '') !== supplierId) {
          return { success: false, error: 'المورد لا يطابق مورد الفاتورة الأصلية المرتبطة بالمردود' };
        }
        if (!['posted', 'partially_paid', 'paid'].includes(String(pretSrcHeadRow.status || ''))) {
          return { success: false, error: 'لا يمكن ترحيل مردود مرتبط بفاتورة غير مرحّلة' };
        }
        if (srcHead.success && srcHead.rows?.[0]) {
          const sh = srcHead.rows[0] as Record<string, unknown>;
          const srcTotal = Number(sh.total_amount) || 0;
          const srcBase = Number(sh.base_currency_amount) || 0;
          const rate = srcTotal > 0 && srcBase > 0 ? srcBase / srcTotal : (Number(sh.exchange_rate) || 1);
          pretBase = splitBase2(
            round2((pretSubtotal + pretVat) * rate),
            pretVat,
            pretSubtotal + pretVat
          );
        }
      }
      // Phase-84: posting lines via typed RPC on desktop.
      let pretRows: Array<Record<string, unknown>>;
      if (isElectronPg()) {
        const r = await invokePurchasesRpc('getReturnLinesForPosting', { id });
        if (!r.success) return { success: false, error: r.error };
        pretRows = r.rows || [];
      } else {
        const pretLinesRes = await adapter.query(
          `SELECT product_id, COALESCE(NULLIF(base_quantity, 0), quantity) AS bq
             FROM purchase_return_lines WHERE return_id = $1`,
          [id]
        );
        if (!pretLinesRes.success) return { success: false, error: pretLinesRes.error };
        pretRows = (pretLinesRes.rows || []) as Array<Record<string, unknown>>;
      }
      const pretItems = pretRows.map((r) => ({
        productId: String(r.product_id),
        baseQty: Number(r.bq) || 0,
      })).filter((l) => l.baseQty > 0);
      // Linked-invoice quantity guard: this return + already-posted returns
      // must never exceed what the source invoice actually received, per
      // product (base units). Free-standing returns (no invoice link) stay
      // bounded only by the global stock floor below.
      if (pretSrcId && pretSrcHeadRow) {
        const invoicedQty = new Map<string, number>();
        const lineRows = isElectronPg()
          ? (await invokePurchasesRpc('getInvoiceLinesForPosting', { id: pretSrcId })).rows || []
          : ((await adapter.query(
              `SELECT product_id, COALESCE(NULLIF(base_quantity, 0), quantity) AS bq FROM purchase_invoice_lines WHERE invoice_id = $1`,
              [pretSrcId],
            )).rows || []) as Array<Record<string, unknown>>;
        for (const r of lineRows as Array<Record<string, unknown>>) {
          const pid = String(r.product_id);
          invoicedQty.set(pid, (invoicedQty.get(pid) || 0) + (Number(r.bq) || 0));
        }
        const alreadyReturned = new Map<string, number>();
        const retRows = isElectronPg()
          ? (await invokePurchasesRpc('getReturnedQuantities', { invoiceId: pretSrcId })).rows || []
          : ((await adapter.query(
              `SELECT prl.product_id, COALESCE(SUM(COALESCE(NULLIF(prl.base_quantity, 0), prl.quantity)), 0) AS qty
                 FROM purchase_return_lines prl
                 JOIN purchase_returns pr ON pr.id = prl.return_id
                WHERE pr.invoice_id = $1::uuid AND pr.company_id = $2::uuid AND pr.status = 'posted' AND pr.deleted_at IS NULL
                GROUP BY prl.product_id`,
              [pretSrcId, companyId],
            )).rows || []) as Array<Record<string, unknown>>;
        for (const r of retRows as Array<Record<string, unknown>>) {
          alreadyReturned.set(String(r.product_id), Number(r.qty) || 0);
        }
        const thisReturnQty = new Map<string, number>();
        for (const it of pretItems) thisReturnQty.set(it.productId, (thisReturnQty.get(it.productId) || 0) + it.baseQty);
        for (const [pid, qty] of thisReturnQty) {
          const available = (invoicedQty.get(pid) || 0) - (alreadyReturned.get(pid) || 0);
          if (qty > available + 1e-9) {
            return { success: false, error: `كمية المردود تتجاوز الكمية المستلمة في الفاتورة الأصلية لهذا الصنف (المتاح ${available} — المطلوب إرجاع ${qty})` };
          }
        }
      }
      const pretMethod = await getMethod2(companyId, adapter);
      // ── Phase 4: a purchase return is an OUTFLOW — same floor as sales.
      const { getStockPolicies: getPRetPolicies, checkStockSufficiency: checkPRetStock, formatShortages: fmtPRetShort, auditOverride: auditPRet } =
        await import('@/core/utils/stockPolicy');
      const pretPolicies = await getPRetPolicies(companyId, adapter);
      const pretStockGate = await checkPRetStock(companyId, pretItems, adapter);
      if (!pretStockGate.ok && !pretPolicies.allowNegativePurchaseReturn) {
        return { success: false, error: `المخزون لا يكفي للمردود (${fmtPRetShort(pretStockGate.shortages)})` };
      }
      if (!pretStockGate.ok && pretPolicies.allowNegativePurchaseReturn) {
        await auditPRet({
          companyId, userId: safeUserId(_userId) ?? undefined, kind: 'negative-stock',
          recordId: id, label: `مردود مشتريات ${String(ret.return_number || '')}`,
          detail: { shortages: pretStockGate.shortages },
        });
      }
      // No lines resolvable (shouldn't happen — returns require lines):
      // fall back to the return price itself so the JE stays sane.
      let pretCostBasis = pretSubtotal;
      const pretConsume: Array<{ sql: string; params: unknown[] }> = [];
      if (pretItems.length === 0) {
        pretCostBasis = pretSubtotal;
      } else if (pretMethod === 'fifo') {
        const alloc = await allocFifo2(companyId, pretItems, adapter);
        if (!alloc.success) return { success: false, error: alloc.error };
        pretCostBasis = alloc.total;
        pretConsume.push(
          ...consumeStmts2(companyId, alloc.consumptions).map((s) => ({ sql: s.sql, params: (s.params ?? []) as unknown[] }))
        );
      } else {
        const resolved = await resolveCosts2(companyId, pretItems, adapter);
        if (!resolved.success) return { success: false, error: resolved.error };
        pretCostBasis = 0;
        for (const it of pretItems) {
          pretCostBasis = round2(pretCostBasis + it.baseQty * (resolved.costs.get(it.productId) || 0));
        }
      }

      // ── Unified atomic contract: JE + stock movements + status flip +
      // supplier balance all commit together in ONE transaction.
      // Cash return: refund comes from the treasury, never the payable.
      const pretPaymentType = String(ret.payment_type || 'credit');
      const pretIsCash = pretPaymentType === 'cash';
      const pretCashBoxId = ret.cash_box_id ? String(ret.cash_box_id) : null;
      const pretCashSubstitute = pretIsCash ? (await getCashBoxGLAccountId(companyId, pretCashBoxId)) : undefined;
      const posting = await buildPurchaseReturnPostingStatements(companyId, {
        id: id,
        supplierId,
        returnNumber: String(ret.return_number || ''),
        date: toDateString(ret.date) || localToday(),
        supplier: String(ret.supplier_name || ''),
        amount: totalAmount,
        discountAmount: 0,
        grossAmount: pretSubtotal,
        paymentType: pretPaymentType,
        cashAccountSubstitute: pretCashSubstitute,
      }, {
        subtotal: pretSubtotal,
        vatAmount: pretVat,
        costBasis: pretCostBasis,
      }, {
        subtotal: pretBase.sub,
        vatAmount: pretBase.vat,
        totalAmount: pretBase.total,
      }, pretPreferredWh);
      if (!posting.success) {
        return { success: false, error: posting.error };
      }

      const resolvedUserId = await resolveExistingUserId(adapter, _userId, companyId);
      const pretSentinelAccount = (await getDefaultAccountId(companyId, 'default_creditors').catch(() => undefined)) || resolvedUserId;
      const txQueries: { sql: string; params: unknown[] }[] = [
        // Atomic draft gate FIRST (same sentinel pattern as postInvoice): a
        // concurrent poster/deleter makes the flip match 0 rows and the
        // sentinel's NULL transaction_id aborts the whole batch.
        {
          sql: `WITH flip AS (UPDATE purchase_returns pr SET status = 'posted', updated_by = $3::uuid, updated_at = NOW() WHERE pr.id = $1::uuid AND pr.company_id = $2::uuid AND pr.status = 'draft' AND pr.deleted_at IS NULL RETURNING pr.id), sentinel AS (INSERT INTO journal_entries (transaction_id, account_id, debit, credit, company_id) SELECT NULL::uuid, $4::uuid, 0, 0, $2::uuid WHERE NOT EXISTS (SELECT 1 FROM flip) RETURNING id) SELECT COUNT(*)::int AS flipped FROM flip`,
          params: [id, companyId, resolvedUserId, pretSentinelAccount],
        },
        ...posting.statements.map((s) => ({ sql: s.sql, params: (s.params ?? []) as unknown[] })),
        // FIFO layer consumption rides the same atomic batch.
        ...pretConsume,
      ];
      if (totalAmount !== 0 && !pretIsCash) {
        txQueries.push({
          sql: `UPDATE suppliers SET balance = balance - $1, updated_at = NOW() WHERE id = $2::uuid AND company_id = $3::uuid`,
          params: [totalAmount, supplierId, companyId],
        });
      }
      const txResult = await adapter.transaction(txQueries);
      if (!txResult.success) {
        return { success: false, error: txResult.error };
      }
      return { success: true };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Dashboard KPIs ────────────────────────────────────────────────────────────
  async getPurchasesKpis(companyId: string): Promise<{
    success: boolean;
    data?: {
      totalOrders: number;
      pendingOrders: number;
      totalInvoicesValue: number;
      apOutstanding: number;
    };
    error?: string;
  }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (isElectronPg()) {
        const result = await invokePurchasesRpc('getPurchasesKpis', { companyId });
        if (!result.success) return { success: false, error: result.error };
        const row = result.rows?.[0] || {};
        return {
          success: true,
          data: {
            totalOrders: toNum(row.total_orders),
            pendingOrders: toNum(row.pending_orders),
            totalInvoicesValue: toNum(row.total_invoices_value),
            apOutstanding: toNum(row.ap_outstanding),
          },
        };
      }
      const adapter = await getDbAdapter();
      const [ordersResult, pendingResult, invoicesResult, apResult] = await Promise.all([
        adapter.query<{ cnt: string | number }>(
          `SELECT COUNT(*)::int AS cnt FROM purchase_orders WHERE company_id = $1`,
          [companyId],
        ),
        adapter.query<{ cnt: string | number }>(
          `SELECT COUNT(*)::int AS cnt FROM purchase_orders WHERE company_id = $1 AND status IN ('sent', 'partially_received')`,
          [companyId],
        ),
        adapter.query<{ total: string | number }>(
          `SELECT COALESCE(SUM(total_amount), 0) AS total FROM purchase_invoices WHERE company_id = $1 AND status != 'cancelled' AND deleted_at IS NULL`,
          [companyId],
        ),
        adapter.query<{ total: string | number }>(
          `SELECT COALESCE(SUM(total_amount - paid_amount), 0) AS total FROM purchase_invoices WHERE company_id = $1 AND status IN ('posted', 'partially_paid') AND deleted_at IS NULL`,
          [companyId],
        ),
      ]);
      return {
        success: true,
        data: {
          totalOrders: toNum(ordersResult.rows?.[0]?.cnt),
          pendingOrders: toNum(pendingResult.rows?.[0]?.cnt),
          totalInvoicesValue: toNum(invoicesResult.rows?.[0]?.total),
          apOutstanding: toNum(apResult.rows?.[0]?.total),
        },
      };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },
};

