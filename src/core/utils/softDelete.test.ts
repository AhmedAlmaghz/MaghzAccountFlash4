import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(),
  // The fallback (non-Electron) path is what these tests drive.
  isElectronPg: vi.fn(() => false),
}));

import { getDbAdapter } from '@/core/database/adapters';
import {
  validateDeleteReason,
  isSoftDeleted,
  notDeletedCondition,
  listDeletedDocuments,
  restoreSoftDeletedDocument,
  SOFT_DELETE_META,
} from './softDelete';

const COMPANY = '00000000-0000-4000-8000-000000000001';

function stubAdapter(impl: (sql: string, params: unknown[]) => { success: boolean; rows?: unknown[]; error?: string }) {
  return { query: vi.fn(async (sql: string, params: unknown[]) => impl(sql, params)) };
}

describe('validateDeleteReason', () => {
  it('rejects missing, blank and too-short reasons', () => {
    expect(validateDeleteReason(undefined)).toMatch(/reason is required/i);
    expect(validateDeleteReason('')).toMatch(/reason is required/i);
    expect(validateDeleteReason('   ')).toMatch(/reason is required/i);
    expect(validateDeleteReason('ab')).toMatch(/reason is required/i);
    expect(validateDeleteReason('  أب  ')).toMatch(/reason is required/i);
  });

  it('accepts a real reason (trimmed, Arabic included)', () => {
    expect(validateDeleteReason('خطأ إدخال')).toBeNull();
    expect(validateDeleteReason('  duplicate entry  ')).toBeNull();
    expect(validateDeleteReason('خطأ')).toBeNull();
  });
});

describe('isSoftDeleted / notDeletedCondition', () => {
  it('reads the deleted_at flag', () => {
    expect(isSoftDeleted({ deletedAt: '2026-12-14T00:00:00Z' })).toBe(true);
    expect(isSoftDeleted({ deletedAt: null })).toBe(false);
    expect(isSoftDeleted({})).toBe(false);
    expect(isSoftDeleted(null)).toBe(false);
    expect(isSoftDeleted(undefined)).toBe(false);
  });

  it('builds the default visibility predicate', () => {
    expect(notDeletedCondition()).toBe('deleted_at IS NULL');
    expect(notDeletedCondition('i')).toBe('i.deleted_at IS NULL');
  });
});

describe('listDeletedDocuments (fallback path)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reads all 8 document tables and merges newest deletion first', async () => {
    let n = 0;
    const adapter = stubAdapter(async (_sql) => {
      n += 1;
      return {
        success: true,
        rows: [{
          id: `id-${n}`,
          document_number: `DOC-${n}`,
          document_date: '2026-12-01',
          amount: '100',
          status: 'draft',
          deleted_at: `2026-12-${String(n).padStart(2, '0')}T00:00:00Z`,
          deleted_by: 'user-1',
          deleted_reason: 'سبب تجريبي',
          created_by: 'user-1',
        }],
      };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await listDeletedDocuments(COMPANY);
    expect(res.success).toBe(true);
    expect(adapter.query).toHaveBeenCalledTimes(8);
    for (const meta of Object.values(SOFT_DELETE_META)) {
      expect(adapter.query.mock.calls.some(([sql]) => String(sql).includes(`FROM ${meta.table}`))).toBe(true);
    }
    for (const [sql, params] of adapter.query.mock.calls) {
      expect(String(sql)).toContain('deleted_at IS NOT NULL');
      expect(params).toEqual([COMPANY]);
    }
    expect(res.data).toHaveLength(8);
    // Newest deletion first (the 8th table read carries the latest stamp).
    expect(res.data?.[0].deletedAt).toBe('2026-12-08T00:00:00Z');
    expect(res.data?.[0].amount).toBe(100);
  });

  it('filters by document type with a single static-table query', async () => {
    const adapter = stubAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await listDeletedDocuments(COMPANY, 'sales_invoice');
    expect(res.success).toBe(true);
    expect(adapter.query).toHaveBeenCalledTimes(1);
    expect(String(adapter.query.mock.calls[0][0])).toContain('FROM sales_invoices');
  });
});

describe('restoreSoftDeletedDocument (fallback path)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refuses to restore without a reason and never touches the DB', async () => {
    const adapter = stubAdapter(async () => ({ success: true, rows: [{ id: 'x' }] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await restoreSoftDeletedDocument(COMPANY, 'sales_invoice', 'inv-1', '  ');
    expect(res.success).toBe(false);
    expect(adapter.query).not.toHaveBeenCalled();
  });

  it('clears the flags on the allowlisted table only', async () => {
    const adapter = stubAdapter(async () => ({ success: true, rows: [{ id: 'inv-1' }] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await restoreSoftDeletedDocument(COMPANY, 'sales_invoice', 'inv-1', 'حذف بالخطأ', { userId: 'user-9' });
    expect(res.success).toBe(true);
    const [sql, params] = adapter.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('UPDATE sales_invoices');
    expect(sql).toContain('deleted_at = NULL');
    expect(sql).toContain('deleted_reason = NULL');
    expect(sql).toContain('deleted_at IS NOT NULL');
    expect(params).toEqual(['inv-1', COMPANY, 'user-9']);
  });

  it('reports honestly when the document is not deleted', async () => {
    const adapter = stubAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await restoreSoftDeletedDocument(COMPANY, 'transaction', 'tx-1', 'استعادة تجريبية');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/not found or not deleted/i);
  });
});
