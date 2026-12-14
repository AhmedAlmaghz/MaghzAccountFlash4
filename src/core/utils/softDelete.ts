/**
 * Soft delete for financial documents (migration 0018).
 *
 * The eight document tables — journal transactions (القيود), receipt/payment
 * vouchers (السندات), sales/purchase invoices and returns (الفواتير), and
 * work orders (أوامر الإنتاج) — are never physically deleted by the delete
 * flows. A delete stamps `deleted_at / deleted_by / deleted_reason` (reason
 * is mandatory at every layer: dialog → API → main-process RPC → DB CHECK),
 * and every default list/report query filters `deleted_at IS NULL`, so a
 * soft-deleted document:
 *
 *   1. disappears from registers and is excluded from all totals, and
 *   2. can still be listed on demand (`includeDeleted: true`) for review —
 *      the UI renders those rows in red with strikethrough — and restored
 *      from the deleted-documents register (`listDeletedDocuments` /
 *      `restoreSoftDeletedDocument` below).
 *
 * Only documents that were deletable before stay deletable (draft/unposted,
 * unpaid, unapplied); posted documents keep the reversal/cancel rule, which
 * is why soft-deleted rows can never carry posted financial effects.
 */
import { getDbAdapter, isElectronPg } from '@/core/database/adapters';
import { logAudit } from '@/core/utils/auditLogger';

export type SoftDeletableDocumentType =
  | 'transaction'
  | 'receipt_voucher'
  | 'payment_voucher'
  | 'sales_invoice'
  | 'purchase_invoice'
  | 'sales_return'
  | 'purchase_return'
  | 'work_order';

export interface SoftDeleteFields {
  deletedAt?: string | null;
  deletedBy?: string | null;
  deletedReason?: string | null;
}

/** A deletion (or restoration) must always say why, in words. */
export const DELETE_REASON_MIN_LENGTH = 3;

/** Returns an error string, or null when the reason is acceptable. */
export function validateDeleteReason(reason?: string | null): string | null {
  const trimmed = String(reason ?? '').trim();
  if (trimmed.length < DELETE_REASON_MIN_LENGTH) {
    return `سبب الحذف مطلوب (3 أحرف على الأقل) — Delete reason is required (at least ${DELETE_REASON_MIN_LENGTH} characters)`;
  }
  return null;
}

export function isSoftDeleted(row?: SoftDeleteFields | null): boolean {
  return Boolean(row?.deletedAt);
}

/**
 * Row styling for a soft-deleted document rendered on request: red text with
 * a strikethrough. Applied to `<tr>`/`<td>` by Table/DynamicTable via their
 * `rowClassName` prop (tail-merge lets the red win over the cell base color).
 */
export const SOFT_DELETED_ROW_CLASS = 'text-red-600 line-through opacity-70';

export function softDeletedRowClassName(row?: SoftDeleteFields | null): string | undefined {
  return isSoftDeleted(row) ? SOFT_DELETED_ROW_CLASS : undefined;
}

/** SQL predicate for the default (deleted-excluded) visibility of a table. */
export function notDeletedCondition(alias?: string): string {
  return alias ? `${alias}.deleted_at IS NULL` : 'deleted_at IS NULL';
}

/**
 * Static identifier map — the ONLY source of table/column names interpolated
 * into the fallback SQL below (mirrors the main-process allowlist in
 * `core.restoreDocument`). A payload can never name a table.
 */
export const SOFT_DELETE_META: Record<
  SoftDeletableDocumentType,
  { table: string; numberColumn: string; dateColumn: string; amountColumn: string }
> = {
  transaction: { table: 'transactions', numberColumn: 'reference', dateColumn: 'date', amountColumn: 'total_amount' },
  receipt_voucher: { table: 'receipt_vouchers', numberColumn: 'voucher_number', dateColumn: 'date', amountColumn: 'amount' },
  payment_voucher: { table: 'payment_vouchers', numberColumn: 'voucher_number', dateColumn: 'date', amountColumn: 'amount' },
  sales_invoice: { table: 'sales_invoices', numberColumn: 'invoice_number', dateColumn: 'date', amountColumn: 'total_amount' },
  purchase_invoice: { table: 'purchase_invoices', numberColumn: 'invoice_number', dateColumn: 'date', amountColumn: 'total_amount' },
  sales_return: { table: 'sales_returns', numberColumn: 'return_number', dateColumn: 'date', amountColumn: 'total_amount' },
  purchase_return: { table: 'purchase_returns', numberColumn: 'return_number', dateColumn: 'date', amountColumn: 'total_amount' },
  work_order: { table: 'work_orders', numberColumn: 'order_number', dateColumn: 'COALESCE(actual_start_date, planned_start_date, created_at::date)', amountColumn: 'total_cost' },
};

export interface DeletedDocument {
  id: string;
  documentType: SoftDeletableDocumentType;
  documentNumber: string;
  documentDate: string | null;
  amount: number | null;
  status: string | null;
  deletedAt: string | null;
  deletedBy: string | null;
  deletedReason: string | null;
  createdBy: string | null;
}

type CoreSurface = {
  listDeletedDocuments?: (payload: { documentType?: string | null }) => Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
  restoreDocument?: (payload: { documentType: string; id: string; reason: string }) => Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
};

function electronCore(): CoreSurface | null {
  if (typeof window === 'undefined' || !isElectronPg()) return null;
  const core = (window as { electronDB?: { core?: CoreSurface } }).electronDB?.core;
  return core ?? null;
}

/**
 * The deleted-documents register (review/control): every soft-deleted
 * document of the company, newest deletion first. On Electron+PG the query
 * is composed in the main process; elsewhere the eight tables are read with
 * the static identifier map above and merged here.
 */
export async function listDeletedDocuments(
  companyId: string,
  documentType?: SoftDeletableDocumentType | null,
): Promise<{ success: boolean; data?: DeletedDocument[]; error?: string }> {
  try {
    const core = electronCore();
    if (core?.listDeletedDocuments) {
      const res = await core.listDeletedDocuments({ documentType: documentType ?? null });
      if (!res.success) return { success: false, error: res.error };
      return { success: true, data: (res.rows || []) as unknown as DeletedDocument[] };
    }
    const adapter = await getDbAdapter();
    const types = (
      documentType ? [documentType] : (Object.keys(SOFT_DELETE_META) as SoftDeletableDocumentType[])
    ) as SoftDeletableDocumentType[];
    const merged: DeletedDocument[] = [];
    for (const type of types) {
      const meta = SOFT_DELETE_META[type];
      const res = await adapter.query(
        `SELECT id::text AS id, COALESCE(${meta.numberColumn}::text, '') AS document_number,
                ${meta.dateColumn}::text AS document_date, ${meta.amountColumn}::numeric AS amount,
                status::text AS status, deleted_at::text AS deleted_at, deleted_by::text AS deleted_by,
                deleted_reason, created_by::text AS created_by
           FROM ${meta.table}
          WHERE company_id = $1 AND deleted_at IS NOT NULL
          ORDER BY deleted_at DESC LIMIT 500`,
        [companyId],
      );
      if (!res.success) return { success: false, error: res.error };
      for (const row of (res.rows || []) as Record<string, unknown>[]) {
        merged.push({
          id: String(row.id),
          documentType: type,
          documentNumber: String(row.document_number ?? ''),
          documentDate: (row.document_date as string | null) ?? null,
          amount: row.amount === null || row.amount === undefined ? null : Number(row.amount),
          status: (row.status as string | null) ?? null,
          deletedAt: (row.deleted_at as string | null) ?? null,
          deletedBy: (row.deleted_by as string | null) ?? null,
          deletedReason: (row.deleted_reason as string | null) ?? null,
          createdBy: (row.created_by as string | null) ?? null,
        });
      }
    }
    merged.sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)));
    return { success: true, data: merged };
  } catch (e) {
    return { success: false, error: String(e) };
  }
}

/**
 * Restore a soft-deleted document (clears deleted_at/by/reason). The restore
 * reason is required and written to the audit log. On Electron+PG the main
 * process stamps the restoring user from the session; elsewhere the caller
 * passes `actor.userId` (from the auth store) explicitly.
 */
export async function restoreSoftDeletedDocument(
  companyId: string,
  documentType: SoftDeletableDocumentType,
  id: string,
  reason: string,
  actor?: { userId?: string | null; username?: string | null },
): Promise<{ success: boolean; error?: string }> {
  const reasonError = validateDeleteReason(reason);
  if (reasonError) return { success: false, error: reasonError };
  try {
    const meta = SOFT_DELETE_META[documentType];
    if (!meta) return { success: false, error: 'Unknown document type' };
    const core = electronCore();
    let ok = false;
    let error: string | undefined;
    if (core?.restoreDocument) {
      const res = await core.restoreDocument({ documentType, id, reason: String(reason).trim() });
      ok = res.success;
      error = res.error;
    } else {
      const adapter = await getDbAdapter();
      const res = await adapter.query(
        `UPDATE ${meta.table}
            SET deleted_at = NULL, deleted_by = NULL, deleted_reason = NULL,
                updated_by = $3, updated_at = NOW()
          WHERE id = $1 AND company_id = $2 AND deleted_at IS NOT NULL
          RETURNING id`,
        [id, companyId, actor?.userId ?? null],
      );
      ok = Boolean(res.success && res.rows && res.rows.length > 0);
      error = res.success ? (ok ? undefined : 'Document not found or not deleted') : res.error;
    }
    if (ok) {
      await logAudit({
        userId: actor?.userId || 'system',
        username: actor?.username ?? undefined,
        action: 'update',
        tableName: meta.table,
        recordId: id,
        recordLabel: `restore:${documentType}`,
        newValues: { restored: true, restoreReason: String(reason).trim() },
        companyId,
      });
    }
    return { success: ok, error };
  } catch (e) {
    return { success: false, error: String(e) };
  }
}
