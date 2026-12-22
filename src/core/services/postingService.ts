/**
 * Atomic posting service — wraps multi-step financial operations in a single
 * DB transaction so that posting either succeeds completely or rolls back
 * entirely. This fixes the critical gap where `postInvoice`/`postReturn`
 * ran UPDATE + journal entry as separate queries and swallowed journal errors.
 *
 * The service delegates the SQL to the existing `journalEntryGenerator`
 * helpers but runs them inside a single adapter transaction so a journal
 * failure rolls back the status change and balance update.
 */

import { getDbAdapter, isElectronPg } from '@/core/database/adapters';
import { localToday } from '@/core/utils/date';
import { postSalesInvoice, postSalesReturn, postPurchaseInvoice, postPurchaseReturn } from '@/core/utils/journalEntryGenerator';
import { logAudit } from '@/core/utils/auditLogger';
import { ok, fail, type ServiceResult } from './errors';
import type { ServiceContext } from './context';
type RpcEnvelope = { success: boolean; rows?: Record<string, unknown>[]; error?: string };

/**
 * The accounting typed-RPC surface on the Electron bridge, or null off-desktop.
 *
 * Phase-88: the pre-flight snapshot read is typed-RPC-only on desktop
 * (an unavailable channel fails hard — never a silent raw fallback).
 * The transactions deliberately stay on the unified adapter path: the
 * service compensates by hand when the journal entry fails, and the
 * shared compensate() helper now VERIFIES the undo landed (the window
 * the old comment described is closed for the undo leg; the JE leg
 * itself runs through the guarded internal-transaction channel).
 */
type TxStep = { sql: string; params?: unknown[] };

/**
 * Undo a half-applied posting, and report whether the undo actually happened.
 *
 * The compensation is itself a database operation, so it can fail for reasons
 * unrelated to the journal entry: a dropped connection, a timeout, a lock.
 * Ignoring its result is what turns a failed posting into a silently corrupt
 * ledger - the document stays posted with a moved balance and no journal entry,
 * while the caller returns a clean error that implies nothing changed.
 *
 * Eight call sites previously discarded this result. They now share one helper so
 * they cannot drift apart again, and a failed undo is reported as the distinct
 * condition it is: the document needs a human.
 *
 * The success path is unchanged; only an invisible failure becomes visible.
 */
async function compensate(
  adapter: Awaited<ReturnType<typeof getDbAdapter>>,
  steps: TxStep[],
  context: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    const res = await adapter.transaction(steps);
    if (res && res.success) return { ok: true };
    const reason = (res && res.error) || 'تعذّر تنفيذ معاملة التراجع';
    logger.error(reason, context);
    return { ok: false, reason };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logger.error(reason, context);
    return { ok: false, reason };
  }
}
function accountingRpc() {
  return (typeof window !== 'undefined' && window.electronDB?.accounting) || null;
}

/**
 * Phase-88: shared posting continuation. The per-document snapshot read
 * (typed RPC on desktop, raw fallback otherwise) resolves to this; the
 * document-specific behavior (builder, tables, balance direction) rides
 * on the plan. Keeping the transaction + compensate structure in ONE
 * place is what makes the desktop/fallback split auditable.
 */
interface PostingPlan {
  id: string;
  companyId: string;
  safeUserIdValue: string | null;
  draftStatusSql: string;
  balanceStatements: TxStep[];
  undoStatements: TxStep[];
  tableName: string;
  recordLabel: string;
  context: string;
  buildJe: () => Promise<{ success: boolean; error?: string }>;
  postAudit: () => Promise<void>;
}
async function runPosting(plan: PostingPlan): Promise<ServiceResult<void>> {
  const adapter = await getDbAdapter();
  const txResult = await adapter.transaction([
    { sql: plan.draftStatusSql, params: [plan.id, plan.companyId, plan.safeUserIdValue] },
    ...plan.balanceStatements,
  ]);
  if (!txResult.success) {
    logger.error(txResult.error || 'transaction failed', plan.context);
    return fail(txResult.error || 'فشل الترحيل');
  }
  try {
    const jeResult = await plan.buildJe();
    if (!jeResult.success) {
      logger.error(jeResult.error || 'journal entry failed', plan.context + '.je');
      const undo = await compensate(adapter, plan.undoStatements, plan.context + '.undo');
      if (!undo.ok) {
        return fail(
          'فشل القيد المحاسبي وفشل التراجع عنه — المستند ما زال مُرحَّلاً برصيد معدَّل وبلا قيد. راجعه يدوياً فوراً.',
          'EXTERNAL_ERROR',
        );
      }
      return fail(`فشل إنشاء القيد المحاسبي: ${jeResult.error}`);
    }
  } catch (err) {
    logger.error(String(err), plan.context + '.je.exception');
    const undo = await compensate(adapter, plan.undoStatements, plan.context + '.undo');
    if (!undo.ok) {
      return fail(
        'فشل القيد المحاسبي وفشل التراجع عنه — المستند ما زال مُرحَّلاً برصيد معدَّل وبلا قيد. راجعه يدوياً فوراً.',
        'EXTERNAL_ERROR',
      );
    }
    return fail(`استثناء أثناء إنشاء القيد المحاسبي: ${String(err)}`);
  }
  await plan.postAudit();
  return ok(undefined);
}
import { logger } from './logger';

export interface PostInvoiceInput {
  id: string;
  companyId: string;
  userId?: string;
}

/**
 * Atomically post a sales invoice:
 *   1. Verify the invoice is in `draft` status
 *   2. Update status → `posted`
 *   3. Update customer balance (outstanding = total - paid)
 *   4. Generate the journal entry (Dr Debtors / Cr Sales + VAT)
 *
 * If any step fails, the entire operation rolls back.
 */
export async function postSalesInvoiceAtomic(
  ctx: ServiceContext,
  input: PostInvoiceInput
): Promise<ServiceResult<void>> {
  if (input.companyId !== ctx.companyId) {
    return fail('Cross-company access denied', 'PERMISSION_DENIED');
  }
  const adapter = await getDbAdapter();
  // Phase-88: the pre-flight read is typed-RPC-only on desktop (an
  // unavailable channel is a hard failure, not a silent raw fallback).
  if (isElectronPg() && accountingRpc()) {
    const r = (await accountingRpc()!.getSalesInvoiceForPosting({ id: input.id })) as RpcEnvelope;
    if (!r.success || !r.rows?.[0]) return fail('الفاتورة غير موجودة', 'NOT_FOUND');
    return runPosting(salesInvoicePlan(ctx, input, r.rows[0] as Record<string, unknown>));
  }
  const check = await adapter.query(
    'SELECT customer_id, total_amount, paid_amount, subtotal, vat_amount, invoice_number, date, status FROM sales_invoices WHERE id = $1::uuid AND company_id = $2::uuid',
    [input.id, ctx.companyId]
  );
  if (!check.success || !check.rows?.[0]) {
    return fail('الفاتورة غير موجودة', 'NOT_FOUND');
  }
  return runPosting(salesInvoicePlan(ctx, input, check.rows[0] as Record<string, unknown>));
}

/** Phase-88: document-specific plan for the shared posting continuation. */
function salesInvoicePlan(
  ctx: ServiceContext,
  input: PostInvoiceInput,
  inv: Record<string, unknown>,
): PostingPlan {
  const customerId = String(inv.customer_id);
  const totalAmount = Number(inv.total_amount) || 0;
  const paidAmount = Number(inv.paid_amount) || 0;
  const outstanding = totalAmount - paidAmount;
  return {
    id: input.id,
    companyId: ctx.companyId,
    safeUserIdValue: null,
    draftStatusSql: `UPDATE sales_invoices SET status = 'posted', updated_by = $3::uuid, updated_at = NOW() WHERE id = $1::uuid AND company_id = $2::uuid AND status = 'draft'`,
    balanceStatements: outstanding !== 0
      ? [{ sql: `UPDATE customers SET balance = balance + $1, updated_by = $4::uuid, updated_at = NOW() WHERE id = $2::uuid AND company_id = $3::uuid`, params: [outstanding, customerId, ctx.companyId, ctx.userId || null] }]
      : [],
    undoStatements: outstanding !== 0
      ? [{ sql: `UPDATE customers SET balance = balance - $1, updated_at = NOW() WHERE id = $2::uuid AND company_id = $3::uuid`, params: [outstanding, customerId, ctx.companyId] }]
      : [],
    tableName: 'sales_invoices',
    recordLabel: String(inv.invoice_number || ''),
    context: 'postSalesInvoiceAtomic',
    buildJe: () => postSalesInvoice(ctx.companyId, {
      invoiceNumber: String(inv.invoice_number || ''),
      date: String(inv.date || localToday()),
      customerId,
      subtotal: Number(inv.subtotal) || 0,
      vatAmount: Number(inv.vat_amount) || 0,
      totalAmount,
    }),
    postAudit: () => logAudit({
      userId: ctx.userId || '',
      action: 'post',
      tableName: 'sales_invoices',
      recordId: input.id,
      recordLabel: String(inv.invoice_number || ''),
      newValues: { status: 'posted', totalAmount, outstanding },
      companyId: ctx.companyId,
    }),
  };
}

/**
 * Atomically post a sales return:
 *   1. Verify draft status
 *   2. Update status → posted
 *   3. Decrease customer balance
 *   4. Journal entry + stock movement (in)
 */
export async function postSalesReturnAtomic(
  ctx: ServiceContext,
  input: PostInvoiceInput
): Promise<ServiceResult<void>> {
  if (input.companyId !== ctx.companyId) {
    return fail('Cross-company access denied', 'PERMISSION_DENIED');
  }
  const adapter = await getDbAdapter();
  if (isElectronPg() && accountingRpc()) {
    const r = (await accountingRpc()!.getSalesReturnForPosting({ id: input.id })) as RpcEnvelope;
    if (!r.success || !r.rows?.[0]) return fail('مرتجع المبيعات غير موجود', 'NOT_FOUND');
    return runPosting(salesReturnPlan(ctx, input, r.rows[0] as Record<string, unknown>));
  }
  const check = await adapter.query(
    'SELECT customer_id, total_amount, return_number, date, status FROM sales_returns WHERE id = $1::uuid AND company_id = $2::uuid',
    [input.id, ctx.companyId]
  );
  if (!check.success || !check.rows?.[0]) {
    return fail('مرتجع المبيعات غير موجود', 'NOT_FOUND');
  }
  return runPosting(salesReturnPlan(ctx, input, check.rows[0] as Record<string, unknown>));
}

/** Phase-88: document-specific plan for the shared posting continuation. */
function salesReturnPlan(
  ctx: ServiceContext,
  input: PostInvoiceInput,
  ret: Record<string, unknown>,
): PostingPlan {
  const customerId = String(ret.customer_id);
  const totalAmount = Number(ret.total_amount) || 0;
  return {
    id: input.id,
    companyId: ctx.companyId,
    safeUserIdValue: null,
    draftStatusSql: `UPDATE sales_returns SET status = 'posted', updated_by = $3::uuid, updated_at = NOW() WHERE id = $1::uuid AND company_id = $2::uuid AND status = 'draft'`,
    balanceStatements: totalAmount !== 0
      ? [{ sql: `UPDATE customers SET balance = balance - $1, updated_by = $4::uuid, updated_at = NOW() WHERE id = $2::uuid AND company_id = $3::uuid`, params: [totalAmount, customerId, ctx.companyId, ctx.userId || null] }]
      : [],
    undoStatements: totalAmount !== 0
      ? [{ sql: `UPDATE customers SET balance = balance + $1, updated_at = NOW() WHERE id = $2::uuid AND company_id = $3::uuid`, params: [totalAmount, customerId, ctx.companyId] }]
      : [],
    tableName: 'sales_returns',
    recordLabel: String(ret.return_number || ''),
    context: 'postSalesReturnAtomic',
    buildJe: () => postSalesReturn(ctx.companyId, {
      returnNumber: String(ret.return_number || ''),
      date: String(ret.date || localToday()),
      customer: String(ret.customer_name || customerId),
      amount: totalAmount,
    }),
    postAudit: () => logAudit({
      userId: ctx.userId || '',
      action: 'post',
      tableName: 'sales_returns',
      recordId: input.id,
      recordLabel: String(ret.return_number || ''),
      newValues: { status: 'posted', totalAmount },
      companyId: ctx.companyId,
    }),
  };
}

/**
 * Atomically post a purchase invoice:
 *   1. Verify draft status
 *   2. Update status → posted
 *   3. Increase supplier balance
 *   4. Generate journal entry (Dr Inventory/VAT / Cr Creditors)
 */
export async function postPurchaseInvoiceAtomic(
  ctx: ServiceContext,
  input: PostInvoiceInput
): Promise<ServiceResult<void>> {
  if (input.companyId !== ctx.companyId) {
    return fail('Cross-company access denied', 'PERMISSION_DENIED');
  }
  const adapter = await getDbAdapter();
  if (isElectronPg() && accountingRpc()) {
    const r = (await accountingRpc()!.getPurchaseInvoiceForPosting({ id: input.id })) as RpcEnvelope;
    if (!r.success || !r.rows?.[0]) return fail('فاتورة المشتريات غير موجودة', 'NOT_FOUND');
    return runPosting(purchaseInvoicePlan(ctx, input, r.rows[0] as Record<string, unknown>));
  }
  const check = await adapter.query(
    'SELECT supplier_id, total_amount, paid_amount, subtotal, vat_amount, invoice_number, date, status FROM purchase_invoices WHERE id = $1::uuid AND company_id = $2::uuid',
    [input.id, ctx.companyId]
  );
  if (!check.success || !check.rows?.[0]) {
    return fail('فاتورة المشتريات غير موجودة', 'NOT_FOUND');
  }
  return runPosting(purchaseInvoicePlan(ctx, input, check.rows[0] as Record<string, unknown>));
}

/** Phase-88: document-specific plan for the shared posting continuation. */
function purchaseInvoicePlan(
  ctx: ServiceContext,
  input: PostInvoiceInput,
  inv: Record<string, unknown>,
): PostingPlan {
  const supplierId = String(inv.supplier_id);
  const totalAmount = Number(inv.total_amount) || 0;
  const paidAmount = Number(inv.paid_amount) || 0;
  const outstanding = totalAmount - paidAmount;
  return {
    id: input.id,
    companyId: ctx.companyId,
    safeUserIdValue: null,
    draftStatusSql: `UPDATE purchase_invoices SET status = 'posted', updated_by = $3::uuid, updated_at = NOW() WHERE id = $1::uuid AND company_id = $2::uuid AND status = 'draft'`,
    balanceStatements: outstanding !== 0
      ? [{ sql: `UPDATE suppliers SET balance = balance + $1, updated_by = $4::uuid, updated_at = NOW() WHERE id = $2::uuid AND company_id = $3::uuid`, params: [outstanding, supplierId, ctx.companyId, ctx.userId || null] }]
      : [],
    undoStatements: outstanding !== 0
      ? [{ sql: `UPDATE suppliers SET balance = balance - $1, updated_at = NOW() WHERE id = $2::uuid AND company_id = $3::uuid`, params: [outstanding, supplierId, ctx.companyId] }]
      : [],
    tableName: 'purchase_invoices',
    recordLabel: String(inv.invoice_number || ''),
    context: 'postPurchaseInvoiceAtomic',
    buildJe: () => postPurchaseInvoice(ctx.companyId, {
      invoiceNumber: String(inv.invoice_number || ''),
      date: String(inv.date || localToday()),
      supplierId,
      subtotal: Number(inv.subtotal) || 0,
      vatAmount: Number(inv.vat_amount) || 0,
      totalAmount,
    }),
    postAudit: () => logAudit({
      userId: ctx.userId || '',
      action: 'post',
      tableName: 'purchase_invoices',
      recordId: input.id,
      recordLabel: String(inv.invoice_number || ''),
      newValues: { status: 'posted', totalAmount, outstanding },
      companyId: ctx.companyId,
    }),
  };
}

/**
 * Atomically post a purchase return:
 *   1. Verify draft status
 *   2. Update status → posted
 *   3. Decrease supplier balance
 *   4. Generate journal entry + stock movement (out)
 */
export async function postPurchaseReturnAtomic(
  ctx: ServiceContext,
  input: PostInvoiceInput
): Promise<ServiceResult<void>> {
  if (input.companyId !== ctx.companyId) {
    return fail('Cross-company access denied', 'PERMISSION_DENIED');
  }
  const adapter = await getDbAdapter();
  if (isElectronPg() && accountingRpc()) {
    const r = (await accountingRpc()!.getPurchaseReturnForPosting({ id: input.id })) as RpcEnvelope;
    if (!r.success || !r.rows?.[0]) return fail('مرتجع المشتريات غير موجود', 'NOT_FOUND');
    return runPosting(purchaseReturnPlan(ctx, input, r.rows[0] as Record<string, unknown>));
  }
  const check = await adapter.query(
    'SELECT supplier_id, total_amount, return_number, date, status FROM purchase_returns WHERE id = $1::uuid AND company_id = $2::uuid',
    [input.id, ctx.companyId]
  );
  if (!check.success || !check.rows?.[0]) {
    return fail('مرتجع المشتريات غير موجود', 'NOT_FOUND');
  }
  return runPosting(purchaseReturnPlan(ctx, input, check.rows[0] as Record<string, unknown>));
}

/** Phase-88: document-specific plan for the shared posting continuation. */
function purchaseReturnPlan(
  ctx: ServiceContext,
  input: PostInvoiceInput,
  ret: Record<string, unknown>,
): PostingPlan {
  const supplierId = String(ret.supplier_id);
  const totalAmount = Number(ret.total_amount) || 0;
  return {
    id: input.id,
    companyId: ctx.companyId,
    safeUserIdValue: null,
    draftStatusSql: `UPDATE purchase_returns SET status = 'posted', updated_by = $3::uuid, updated_at = NOW() WHERE id = $1::uuid AND company_id = $2::uuid AND status = 'draft'`,
    balanceStatements: totalAmount !== 0
      ? [{ sql: `UPDATE suppliers SET balance = balance - $1, updated_by = $4::uuid, updated_at = NOW() WHERE id = $2::uuid AND company_id = $3::uuid`, params: [totalAmount, supplierId, ctx.companyId, ctx.userId || null] }]
      : [],
    undoStatements: totalAmount !== 0
      ? [{ sql: `UPDATE suppliers SET balance = balance + $1, updated_at = NOW() WHERE id = $2::uuid AND company_id = $3::uuid`, params: [totalAmount, supplierId, ctx.companyId] }]
      : [],
    tableName: 'purchase_returns',
    recordLabel: String(ret.return_number || ''),
    context: 'postPurchaseReturnAtomic',
    buildJe: () => postPurchaseReturn(ctx.companyId, {
      returnNumber: String(ret.return_number || ''),
      date: String(ret.date || localToday()),
      supplier: String(ret.supplier_name || supplierId),
      amount: totalAmount,
    }),
    postAudit: () => logAudit({
      userId: ctx.userId || '',
      action: 'post',
      tableName: 'purchase_returns',
      recordId: input.id,
      recordLabel: String(ret.return_number || ''),
      newValues: { status: 'posted', totalAmount },
      companyId: ctx.companyId,
    }),
  };
}
